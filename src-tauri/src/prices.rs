//! Keeps the prices of everything you own in line with the live market.
//!
//! Every so often (default 30 min, and shortly after startup) it asks
//! warframe.market for the cheapest online seller and best online buyer of each
//! item in your inventory (prime parts, the sets they belong to, arcanes) and
//! writes them into items_prices.json in one go. About 3 requests per second,
//! so a few hundred items take a minute or two.

use std::collections::{BTreeMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use tauri::{AppHandle, Emitter};

use crate::{data_path, log_to_file};

const DELAY: Duration = Duration::from_millis(350);
const FIRST_RUN_AFTER: Duration = Duration::from_secs(45);
const DEFAULT_EVERY_MIN: u64 = 30;

#[derive(Clone, serde::Serialize, Default)]
pub struct RefreshStatus {
    pub running: bool,
    pub done: usize,
    pub total: usize,
    /// ISO time of the last finished run
    pub last_run: Option<String>,
    pub updated: usize,
    pub every_min: u64,
}

static STATUS: Mutex<Option<RefreshStatus>> = Mutex::new(None);
static RUNNING: AtomicBool = AtomicBool::new(false);
static KICK: AtomicBool = AtomicBool::new(false);

fn status() -> RefreshStatus {
    STATUS.lock().ok().and_then(|s| s.clone()).unwrap_or_default()
}

fn set_status(f: impl FnOnce(&mut RefreshStatus)) {
    if let Ok(mut g) = STATUS.lock() {
        let s = g.get_or_insert_with(RefreshStatus::default);
        f(s);
    }
}

fn every_min() -> u64 {
    crate::mini::read_prefs()["price_refresh_min"]
        .as_u64()
        .filter(|m| *m >= 5)
        .unwrap_or(DEFAULT_EVERY_MIN)
}

fn read_json(name: &str) -> serde_json::Value {
    std::fs::read_to_string(data_path(name))
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or(serde_json::Value::Null)
}

/// (name, slug) of everything worth pricing.
fn targets() -> Vec<(String, String)> {
    let inv = read_json("inventory.json");
    let items = read_json("items_list.json");
    let sets = read_json("set_components.json");

    let mut slug_by_name = std::collections::HashMap::new();
    if let Some(arr) = items.as_array() {
        for it in arr {
            if let (Some(n), Some(s)) = (it["name"].as_str(), it["slug"].as_str()) {
                slug_by_name.insert(n.to_string(), s.to_string());
            }
        }
    }

    let owned_parts: HashSet<String> = inv["prime_parts"]
        .as_array()
        .map(|a| a.iter().filter_map(|v| v.as_str().map(String::from)).collect())
        .unwrap_or_default();

    let mut out: BTreeMap<String, String> = BTreeMap::new();
    fn add(
        out: &mut BTreeMap<String, String>,
        slug_by_name: &std::collections::HashMap<String, String>,
        name: &str,
        slug: Option<&str>,
    ) {
        let slug = slug.map(String::from).or_else(|| slug_by_name.get(name).cloned());
        if let Some(slug) = slug {
            if !slug.is_empty() && !name.is_empty() {
                out.insert(name.to_string(), slug);
            }
        }
    }

    // Sets you own any part of: the set itself and all its parts (so missing
    // parts have a "buy it for" price too).
    if let Some(obj) = sets.as_object() {
        for def in obj.values() {
            let parts = def["parts"].as_array().cloned().unwrap_or_default();
            let owns_any = parts.iter().any(|p| {
                let n = p["name"].as_str().unwrap_or("");
                owned_parts.contains(n)
                    || n.strip_suffix(" Blueprint").map(|b| owned_parts.contains(b)).unwrap_or(false)
            });
            if !owns_any {
                continue;
            }
            add(&mut out, &slug_by_name, def["set_name"].as_str().unwrap_or(""), def["set_slug"].as_str());
            for p in &parts {
                add(&mut out, &slug_by_name, p["name"].as_str().unwrap_or(""), p["slug"].as_str());
            }
        }
    }
    // Owned parts not covered above (no recipe data yet).
    for n in &owned_parts {
        if !out.contains_key(n) {
            add(&mut out, &slug_by_name, n, None);
        }
    }
    let mut owned_arcanes: HashSet<String> = HashSet::new();
    if let Some(arr) = inv["arcanes"].as_array() {
        for v in arr {
            if let Some(n) = v.as_str() {
                add(&mut out, &slug_by_name, n, None);
                owned_arcanes.insert(n.to_string());
            }
        }
    }
    // What you can sell right now goes first (owned parts, arcanes, sets),
    // the "buy the missing part" prices last, so the numbers you list with
    // are fresh within the first minute or two.
    let mut list: Vec<(String, String)> = out.into_iter().collect();
    list.sort_by_key(|(n, _)| {
        let owned = owned_parts.contains(n)
            || n.strip_suffix(" Blueprint").map(|b| owned_parts.contains(b)).unwrap_or(false)
            || owned_arcanes.contains(n);
        if owned { 0 } else if n.ends_with(" Set") { 1 } else { 2 }
    });
    list
}

/// Cheapest believable seller. Bait listings far below everyone else (say one
/// at 10p when the rest sell at 50p) are skipped: anything under 60% of the
/// median of the 5 cheapest online sellers doesn't count.
pub fn fair_low(sorted_asc: &[u64]) -> Option<u64> {
    if sorted_asc.is_empty() {
        return None;
    }
    let top: Vec<u64> = sorted_asc.iter().take(5).copied().collect();
    let mid = top.len() / 2;
    let median = if top.len() % 2 == 1 { top[mid] as f64 } else { (top[mid - 1] + top[mid]) as f64 / 2.0 };
    sorted_asc
        .iter()
        .copied()
        .find(|p| *p as f64 >= median * 0.6)
        .or(Some(median.round() as u64))
}

async fn fetch_one(name: String, slug: String) -> Option<(String, Option<u64>, Option<u64>)> {
    let rank = if name.starts_with("Arcane ") { Some(0) } else { None };
    let raw = crate::fetch_market_top(slug, rank).await.ok()?;
    let v = serde_json::from_str::<serde_json::Value>(&raw).ok()?;
    let sells: Vec<u64> = v
        .pointer("/data/sell")
        .and_then(|x| x.as_array())
        .map(|a| a.iter().filter_map(|o| o["platinum"].as_u64()).collect())
        .unwrap_or_default();
    let sell = fair_low(&sells);
    let buy = v.pointer("/data/buy/0/platinum").and_then(|x| x.as_u64());
    if sell.is_some() || buy.is_some() {
        Some((name, sell, buy))
    } else {
        None
    }
}

fn save_prices(batch: &[(String, Option<u64>, Option<u64>)]) {
    if batch.is_empty() {
        return;
    }
    let path = data_path("items_prices.json");
    let mut map: serde_json::Map<String, serde_json::Value> = std::fs::read_to_string(&path)
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default();
    let now = chrono::Utc::now().format("%Y-%m-%dT%H:%M:%SZ").to_string();
    for (name, sell, buy) in batch {
        let e = map
            .entry(name.clone())
            .or_insert_with(|| serde_json::json!({"avg": null, "buy": null, "sell": null, "ducats": null}));
        if let Some(o) = e.as_object_mut() {
            // A missing side means nobody online right now: clear it, so an old
            // price doesn't hang around.
            o.insert("sell".into(), serde_json::json!(sell));
            o.insert("buy".into(), serde_json::json!(buy));
            o.insert("updated_at".into(), serde_json::json!(now));
        }
    }
    if let Ok(body) = serde_json::to_string_pretty(&map) {
        let tmp = path.with_extension("json.tmp");
        if std::fs::write(&tmp, body).is_ok() {
            let _ = std::fs::rename(&tmp, &path);
        }
    }
}

async fn run_once(app: &AppHandle) {
    if RUNNING.swap(true, Ordering::SeqCst) {
        return;
    }
    let list = targets();
    let total = list.len();
    set_status(|s| {
        s.running = true;
        s.done = 0;
        s.total = total;
    });
    let _ = app.emit("prices-progress", status());
    log_to_file(&format!("[prices] refreshing {total} items"));

    // warframe.market allows ~3 requests a second. Keep up to 3 requests in
    // flight, started ~0.34 s apart, instead of one at a time (each one also
    // waits ~0.3 s for the answer): about twice as fast. Save and show the new
    // prices every 40 items instead of only at the very end.
    let mut fresh: Vec<(String, Option<u64>, Option<u64>)> = Vec::new();
    let mut pending: std::collections::VecDeque<tauri::async_runtime::JoinHandle<Option<(String, Option<u64>, Option<u64>)>>> =
        std::collections::VecDeque::new();
    let mut done = 0usize;
    let mut saved = 0usize;
    for (name, slug) in list.iter() {
        // Pause while a relic reward screen is open (it needs the CPU).
        let mut paused = 0;
        while crate::rewards::busy() && paused < 120 {
            tokio::time::sleep(Duration::from_millis(500)).await;
            paused += 1;
        }
        pending.push_back(tauri::async_runtime::spawn(fetch_one(name.clone(), slug.clone())));
        if pending.len() >= 3 {
            if let Some(h) = pending.pop_front() {
                if let Ok(Some(r)) = h.await {
                    fresh.push(r);
                }
                done += 1;
                set_status(|s| s.done = done);
            }
        }
        if fresh.len() >= saved + 40 {
            save_prices(&fresh[saved..]);
            saved = fresh.len();
            let _ = app.emit("prices-progress", status());
            let _ = app.emit("prices-updated", status());
        }
        tokio::time::sleep(DELAY).await;
    }
    while let Some(h) = pending.pop_front() {
        if let Ok(Some(r)) = h.await {
            fresh.push(r);
        }
        done += 1;
        set_status(|s| s.done = done);
    }
    save_prices(&fresh[saved..]);
    let now = chrono::Utc::now().format("%Y-%m-%dT%H:%M:%SZ").to_string();

    let updated = fresh.len();
    set_status(|s| {
        s.running = false;
        s.done = total;
        s.updated = updated;
        s.last_run = Some(now.clone());
    });
    RUNNING.store(false, Ordering::SeqCst);
    log_to_file(&format!("[prices] updated {updated}/{total}"));
    let _ = app.emit("prices-updated", status());
}

pub fn start(app: AppHandle) {
    set_status(|s| s.every_min = every_min());
    tauri::async_runtime::spawn(async move {
        // First run shortly after startup (sooner if "Update now" is pressed).
        let mut waited = Duration::ZERO;
        while waited < FIRST_RUN_AFTER && !KICK.swap(false, Ordering::SeqCst) {
            tokio::time::sleep(Duration::from_secs(1)).await;
            waited += Duration::from_secs(1);
        }
        loop {
            run_once(&app).await;
            let wait = Duration::from_secs(every_min() * 60);
            set_status(|s| s.every_min = every_min());
            // Sleep in small steps so "Update now" can cut the wait short.
            let mut waited = Duration::ZERO;
            while waited < wait {
                if KICK.swap(false, Ordering::SeqCst) {
                    break;
                }
                tokio::time::sleep(Duration::from_secs(2)).await;
                waited += Duration::from_secs(2);
            }
        }
    });
}

#[tauri::command]
pub fn get_price_refresh() -> Result<RefreshStatus, String> {
    let mut s = status();
    s.every_min = every_min();
    Ok(s)
}

/// Start a refresh now (the background loop picks it up within 2 seconds).
#[tauri::command]
pub fn refresh_prices_now() -> Result<(), String> {
    if !RUNNING.load(Ordering::SeqCst) {
        KICK.store(true, Ordering::SeqCst);
    }
    Ok(())
}
