//! warframe.market presence (Online / In game / Invisible).
//!
//! warframe.market ties your status to an open WebSocket session: when the
//! socket closes, you drop back to offline. The old code opened a socket, set
//! the status and closed it straight away, so the status never stuck.
//!
//! This module keeps ONE socket open in the background for as long as the app
//! runs, re-sends the status periodically, pings to keep the link alive and
//! reconnects with backoff when it drops.
//!
//! Modes:
//!   auto      -> "ingame" while Warframe is running, "invisible" otherwise
//!   online    -> always "online"
//!   ingame    -> always "ingame"
//!   invisible -> socket closed, you look offline

use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use tokio::sync::watch;
use tokio_tungstenite::tungstenite::Message;

use crate::{data_path, log_to_file, read_wfmarket_auth_file};

pub type WfmSocket =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

const VALID_MODES: [&str; 4] = ["auto", "online", "ingame", "invisible"];
const GAME_POLL: Duration = Duration::from_secs(10);
const PING_EVERY: Duration = Duration::from_secs(25);
const RESEND_EVERY: Duration = Duration::from_secs(60 * 60);
const STATUS_DURATION_SECS: u64 = 6 * 60 * 60;

#[derive(Clone, serde::Serialize)]
pub struct PresenceState {
    /// auto | online | ingame | invisible (what the user picked)
    pub mode: String,
    /// online | ingame | invisible (what we are trying to show)
    pub desired: String,
    /// what warframe.market confirmed: online | ingame | invisible | offline | connecting
    pub actual: String,
    pub connected: bool,
    pub game_running: bool,
    pub logged_in: bool,
    pub error: Option<String>,
}

static STATE: Mutex<PresenceState> = Mutex::new(PresenceState {
    mode: String::new(),
    desired: String::new(),
    actual: String::new(),
    connected: false,
    game_running: false,
    logged_in: false,
    error: None,
});

static DESIRED_TX: OnceLock<watch::Sender<String>> = OnceLock::new();

fn update_state(f: impl FnOnce(&mut PresenceState)) {
    if let Ok(mut s) = STATE.lock() {
        f(&mut s);
    }
}

fn snapshot() -> PresenceState {
    STATE.lock().map(|s| s.clone()).unwrap_or(PresenceState {
        mode: "auto".into(),
        desired: "invisible".into(),
        actual: "offline".into(),
        connected: false,
        game_running: false,
        logged_in: false,
        error: Some("state lock poisoned".into()),
    })
}

fn desired_for(mode: &str, game_running: bool) -> String {
    match mode {
        "online" => "online".into(),
        "ingame" => "ingame".into(),
        "invisible" => "invisible".into(),
        _ => {
            if game_running {
                "ingame".into()
            } else {
                "invisible".into()
            }
        }
    }
}

// ─── Persisted mode ───────────────────────────────────────────────────────────

fn mode_path() -> std::path::PathBuf {
    data_path("wfm_presence.json")
}

fn load_mode() -> String {
    std::fs::read_to_string(mode_path())
        .ok()
        .and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok())
        .and_then(|v| v.get("mode").and_then(|m| m.as_str()).map(|s| s.to_string()))
        .filter(|m| VALID_MODES.contains(&m.as_str()))
        .unwrap_or_else(|| "auto".to_string())
}

fn save_mode(mode: &str) {
    let body = serde_json::json!({ "mode": mode }).to_string();
    if let Err(e) = std::fs::write(mode_path(), body) {
        log_to_file(&format!("[presence] failed to save mode: {e}"));
    }
}

/// Recompute the desired status from mode + game state and wake the socket task.
fn push_desired() {
    let (mode, game) = {
        let s = snapshot();
        (s.mode, s.game_running)
    };
    let desired = desired_for(&mode, game);
    update_state(|s| s.desired = desired.clone());
    if let Some(tx) = DESIRED_TX.get() {
        tx.send_if_modified(|cur| {
            if *cur != desired {
                *cur = desired.clone();
                true
            } else {
                false
            }
        });
    }
}

// ─── Game detection ───────────────────────────────────────────────────────────

fn detect_game_running() -> bool {
    // Under CrossOver the game runs as a wine process whose command line
    // contains Warframe.x64.exe. (No window listing here: reading some
    // windows' titles can crash the thread.)
    std::process::Command::new("pgrep")
        .args(["-if", "warframe.x64.exe"])
        .output()
        .map(|o| o.status.success() && !o.stdout.is_empty())
        .unwrap_or(false)
}

// ─── Socket helpers ───────────────────────────────────────────────────────────

const BROWSER_UA: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

/// Which warframe.market socket we ended up on.
#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Proto {
    /// wss://ws.warframe.market/socket (v2, sign in with a message)
    V2,
    /// wss://warframe.market/socket?platform=pc (old one, signed in via the JWT cookie)
    Legacy,
}

/// TCP + TLS + WebSocket handshake with browser-like headers. Cloudflare in
/// front of warframe.market answers 403 to handshakes without them.
async fn open_ws(
    url: &str,
    host: &str,
    cookie_jwt: Option<&str>,
    subprotocol: Option<&str>,
) -> Result<WfmSocket, String> {
    let key = tokio_tungstenite::tungstenite::handshake::client::generate_key();
    let mut builder = http::Request::builder()
        .uri(url)
        .header("Host", host)
        .header("Connection", "Upgrade")
        .header("Upgrade", "websocket")
        .header("Sec-WebSocket-Version", "13")
        .header("Sec-WebSocket-Key", key)
        .header("User-Agent", BROWSER_UA)
        .header("Origin", "https://warframe.market")
        .header("Accept-Language", "en-US,en;q=0.9")
        .header("Cache-Control", "no-cache")
        .header("Pragma", "no-cache");
    if let Some(p) = subprotocol {
        builder = builder.header("Sec-WebSocket-Protocol", p);
    }
    if let Some(jwt) = cookie_jwt {
        builder = builder.header("Cookie", format!("JWT={jwt}"));
    }
    let request = builder.body(()).map_err(|e| e.to_string())?;

    let addrs = tokio::net::lookup_host((host, 443))
        .await
        .map_err(|e| format!("DNS lookup failed: {e}"))?
        .collect::<Vec<_>>();
    let mut candidates: Vec<_> = addrs.iter().filter(|a| a.is_ipv4()).cloned().collect();
    if candidates.is_empty() {
        candidates = addrs.clone();
    }

    let mut last_err = String::from("no addresses resolved");
    for addr in candidates {
        let tcp = match tokio::time::timeout(
            Duration::from_secs(5),
            tokio::net::TcpStream::connect(addr),
        )
        .await
        {
            Ok(Ok(t)) => t,
            Ok(Err(e)) => {
                last_err = format!("TCP connect to {addr} failed: {e}");
                continue;
            }
            Err(_) => {
                last_err = format!("TCP connect to {addr} timed out");
                continue;
            }
        };
        match tokio::time::timeout(
            Duration::from_secs(8),
            tokio_tungstenite::client_async_tls(request.clone(), tcp),
        )
        .await
        {
            Ok(Ok((socket, _))) => return Ok(socket),
            Ok(Err(e)) => last_err = format!("{host} handshake failed: {e}"),
            Err(_) => last_err = format!("{host} handshake timed out"),
        }
    }
    Err(last_err)
}

async fn connect_v2(jwt: &str) -> Result<WfmSocket, String> {
    let mut ws = open_ws("wss://ws.warframe.market/socket", "ws.warframe.market", Some(jwt), Some("wfm")).await?;

    let auth_msg = serde_json::json!({
        "route": "@wfm|cmd/auth/signIn",
        "id": "auth",
        "payload": { "token": jwt }
    })
    .to_string();
    ws.send(Message::Text(auth_msg))
        .await
        .map_err(|e| e.to_string())?;

    let auth = tokio::time::timeout(Duration::from_secs(8), async {
        while let Some(msg) = ws.next().await {
            let msg = msg.map_err(|e| e.to_string())?;
            if let Message::Text(txt) = msg {
                let v: serde_json::Value = serde_json::from_str(&txt).unwrap_or_default();
                let route = v["route"].as_str().unwrap_or("");
                if route == "@wfm|cmd/auth/signIn:ok" {
                    return Ok(());
                }
                if route.starts_with("@wfm|cmd/auth/signIn") && route.ends_with(":error") {
                    return Err(format!(
                        "warframe.market rejected the login token ({}). Reconnect it in Settings.",
                        v["payload"]
                    ));
                }
            }
        }
        Err("WebSocket closed before auth response".to_string())
    })
    .await
    .map_err(|_| "Auth response timed out".to_string())?;
    auth?;
    Ok(ws)
}

async fn connect_legacy(jwt: &str) -> Result<WfmSocket, String> {
    open_ws("wss://warframe.market/socket?platform=pc", "warframe.market", Some(jwt), None).await
}

/// Open a socket to warframe.market and sign in. Tries the v2 socket first and
/// falls back to the old one (cookie login) if v2 is refused.
pub async fn connect_and_auth(jwt: &str) -> Result<(WfmSocket, Proto), String> {
    match connect_v2(jwt).await {
        Ok(ws) => Ok((ws, Proto::V2)),
        Err(e2) => {
            log_to_file(&format!("[presence] v2 socket failed: {e2}; trying legacy socket"));
            match connect_legacy(jwt).await {
                Ok(ws) => Ok((ws, Proto::Legacy)),
                Err(e1) => Err(format!("{e2} | legacy: {e1}")),
            }
        }
    }
}

async fn send_status(ws: &mut WfmSocket, proto: Proto, status: &str) -> Result<(), String> {
    let msg = match proto {
        Proto::V2 => serde_json::json!({
            "route": "@wfm|cmd/status/set",
            "id": format!("status-{status}"),
            "payload": { "status": status, "duration": STATUS_DURATION_SECS }
        }),
        Proto::Legacy => serde_json::json!({
            "type": "@WS/USER/SET_STATUS",
            "payload": status
        }),
    }
    .to_string();
    ws.send(Message::Text(msg)).await.map_err(|e| e.to_string())?;
    if proto == Proto::Legacy {
        // The old socket doesn't always echo; the status applies while it's open.
        update_state(|s| {
            s.actual = status.to_string();
            s.error = None;
        });
    }
    Ok(())
}

/// One-shot: open a socket, set a status, wait for the ack, close.
/// Used on quit to flip to invisible.
pub async fn set_status_once(status: &str) -> Result<(), String> {
    let jwt = read_wfmarket_auth_file().jwt;
    if jwt.is_empty() {
        return Err("Not logged in to warframe.market".to_string());
    }
    let (mut ws, proto) = connect_and_auth(&jwt).await?;
    send_status(&mut ws, proto, status).await?;
    let res = tokio::time::timeout(Duration::from_secs(8), async {
        while let Some(msg) = ws.next().await {
            let msg = msg.map_err(|e| e.to_string())?;
            if let Message::Text(txt) = msg {
                let v: serde_json::Value = serde_json::from_str(&txt).unwrap_or_default();
                let route = v["route"].as_str().unwrap_or("");
                if route == "@wfm|cmd/status/set:ok" || v["type"].as_str() == Some("@WS/USER/SET_STATUS") {
                    return Ok(());
                }
                if route.ends_with(":error") || v["type"].as_str() == Some("@WS/ERROR") {
                    return Err(format!("Status error: {}", v["payload"]));
                }
            }
        }
        Err("WebSocket closed before status response".to_string())
    })
    .await
    .map_err(|_| "Status response timed out".to_string())?;
    ws.close(None).await.ok();
    res
}

/// Wait until the desired status changes or `dur` passes.
async fn wait_change_or(rx: &mut watch::Receiver<String>, dur: Duration) {
    let _ = tokio::time::timeout(dur, rx.changed()).await;
}

fn handle_text(txt: &str, pending: &mut Option<String>) {
    let v: serde_json::Value = serde_json::from_str(txt).unwrap_or_default();
    let route = v["route"].as_str().unwrap_or("");
    // Old socket: the server echoes the status it applied.
    if v["type"].as_str() == Some("@WS/USER/SET_STATUS") {
        if let Some(st) = v["payload"].as_str() {
            pending.take();
            log_to_file(&format!("[presence] status confirmed (legacy): {st}"));
            update_state(|s| {
                s.actual = st.to_string();
                s.error = None;
            });
        }
        return;
    }
    if v["type"].as_str() == Some("@WS/ERROR") {
        let err = format!("warframe.market error: {}", v["payload"]);
        log_to_file(&format!("[presence] {err}"));
        update_state(|s| s.error = Some(err));
        return;
    }
    if route == "@wfm|cmd/status/set:ok" {
        if let Some(st) = pending.take() {
            log_to_file(&format!("[presence] status confirmed: {st}"));
            update_state(|s| {
                s.actual = st;
                s.error = None;
            });
        }
    } else if route.starts_with("@wfm|cmd/status/set") && route.ends_with(":error") {
        let err = format!("warframe.market refused the status: {}", v["payload"]);
        log_to_file(&format!("[presence] {err}"));
        update_state(|s| s.error = Some(err));
    } else if route.contains("status") {
        // Server-pushed status updates (e.g. after an expiry).
        if let Some(st) = v.pointer("/payload/status").and_then(|x| x.as_str()) {
            update_state(|s| s.actual = st.to_string());
        }
    }
}

async fn presence_loop(mut rx: watch::Receiver<String>) {
    let mut backoff = 5u64;
    loop {
        let desired = rx.borrow_and_update().clone();
        let jwt = read_wfmarket_auth_file().jwt;

        if jwt.is_empty() {
            update_state(|s| {
                s.logged_in = false;
                s.connected = false;
                s.actual = "offline".into();
            });
            wait_change_or(&mut rx, Duration::from_secs(10)).await;
            continue;
        }
        update_state(|s| s.logged_in = true);

        if desired == "invisible" {
            update_state(|s| {
                s.connected = false;
                s.actual = "invisible".into();
            });
            wait_change_or(&mut rx, Duration::from_secs(30)).await;
            continue;
        }

        update_state(|s| s.actual = "connecting".into());
        let (mut ws, proto) = match connect_and_auth(&jwt).await {
            Ok(x) => x,
            Err(e) => {
                log_to_file(&format!("[presence] connect failed: {e} (retry in {backoff}s)"));
                update_state(|s| {
                    s.connected = false;
                    s.actual = "offline".into();
                    s.error = Some(e);
                });
                wait_change_or(&mut rx, Duration::from_secs(backoff)).await;
                backoff = (backoff * 2).min(120);
                continue;
            }
        };
        backoff = 5;
        log_to_file(&format!("[presence] connected ({proto:?})"));
        update_state(|s| {
            s.connected = true;
            s.error = None;
        });

        let mut current = desired.clone();
        let mut pending: Option<String> = Some(current.clone());
        if let Err(e) = send_status(&mut ws, proto, &current).await {
            log_to_file(&format!("[presence] send failed: {e}"));
            continue;
        }

        let start = tokio::time::Instant::now();
        let mut ping = tokio::time::interval_at(start + PING_EVERY, PING_EVERY);
        let mut resend = tokio::time::interval_at(start + RESEND_EVERY, RESEND_EVERY);

        loop {
            tokio::select! {
                changed = rx.changed() => {
                    if changed.is_err() {
                        return;
                    }
                    let next = rx.borrow_and_update().clone();
                    if next == current {
                        continue;
                    }
                    if next == "invisible" {
                        let _ = send_status(&mut ws, proto, "invisible").await;
                        let _ = ws.close(None).await;
                        log_to_file("[presence] switched to invisible, socket closed");
                        break;
                    }
                    current = next;
                    pending = Some(current.clone());
                    if send_status(&mut ws, proto, &current).await.is_err() {
                        break;
                    }
                }
                _ = ping.tick() => {
                    // Logged out or token changed: reconnect with the new state.
                    if read_wfmarket_auth_file().jwt != jwt {
                        let _ = ws.close(None).await;
                        break;
                    }
                    if ws.send(Message::Ping(Vec::new())).await.is_err() {
                        break;
                    }
                }
                _ = resend.tick() => {
                    pending = Some(current.clone());
                    if send_status(&mut ws, proto, &current).await.is_err() {
                        break;
                    }
                }
                msg = ws.next() => {
                    match msg {
                        None => break,
                        Some(Err(e)) => {
                            log_to_file(&format!("[presence] socket error: {e}"));
                            break;
                        }
                        Some(Ok(Message::Text(t))) => handle_text(&t, &mut pending),
                        Some(Ok(Message::Close(_))) => break,
                        Some(Ok(_)) => {}
                    }
                }
            }
        }

        update_state(|s| {
            s.connected = false;
            if s.actual != "invisible" {
                s.actual = "offline".into();
            }
        });
        log_to_file("[presence] socket closed, will reconnect if needed");
        wait_change_or(&mut rx, Duration::from_secs(3)).await;
    }
}

/// Start the background presence task. Call once from setup.
pub fn start() {
    let mode = load_mode();
    let game = detect_game_running();
    let desired = desired_for(&mode, game);
    update_state(|s| {
        s.mode = mode.clone();
        s.game_running = game;
        s.desired = desired.clone();
        s.actual = "offline".into();
    });

    let (tx, rx) = watch::channel(desired);
    let _ = DESIRED_TX.set(tx);

    tauri::async_runtime::spawn(presence_loop(rx));

    std::thread::spawn(|| loop {
        std::thread::sleep(GAME_POLL);
        let running = detect_game_running();
        let changed = {
            let s = snapshot();
            s.game_running != running
        };
        if changed {
            log_to_file(&format!("[presence] game running: {running}"));
            update_state(|s| s.game_running = running);
            push_desired();
        }
    });
}

pub fn game_running() -> bool {
    snapshot().game_running
}

// ─── Commands ─────────────────────────────────────────────────────────────────

#[tauri::command]
pub fn wfmarket_get_presence() -> Result<PresenceState, String> {
    let logged_in = !read_wfmarket_auth_file().jwt.is_empty();
    update_state(|s| s.logged_in = logged_in);
    Ok(snapshot())
}

#[tauri::command]
pub fn wfmarket_set_presence_mode(mode: String) -> Result<PresenceState, String> {
    if !VALID_MODES.contains(&mode.as_str()) {
        return Err(format!("Invalid mode: {mode}"));
    }
    save_mode(&mode);
    update_state(|s| {
        s.mode = mode.clone();
        s.error = None;
    });
    push_desired();
    Ok(snapshot())
}

/// Kept for older callers: an explicit status becomes a fixed mode.
pub fn set_mode_from_status(status: &str) -> Result<(), String> {
    let mode = match status {
        "online" | "ingame" | "invisible" => status,
        _ => return Err(format!("Invalid status: {status}")),
    };
    wfmarket_set_presence_mode(mode.to_string()).map(|_| ())
}
