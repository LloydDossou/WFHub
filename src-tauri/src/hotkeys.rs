//! Configurable global hotkeys.
//!
//! - toggle: show / hide the WFHub window (default: the key above Return, "Backslash")
//! - scan:   start (or stop) an inventory scan from inside the game (default: Shift + Backslash)
//!
//! Stored in data/hotkeys.json. A single key without modifiers works, but that
//! key is then reserved system-wide while WFHub runs (you can't type it elsewhere).

use std::str::FromStr;
use std::sync::Mutex;

use tauri::{AppHandle, Manager};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut};

use crate::{data_path, log_to_file};

const DEFAULT_TOGGLE: &str = "Backslash";
const DEFAULT_SCAN: &str = "Shift+Backslash";
const FALLBACK_TOGGLE: &str = "CmdOrCtrl+Shift+W";

#[derive(Clone, serde::Serialize, serde::Deserialize)]
pub struct HotkeyConfig {
    pub toggle: String,
    /// Empty = disabled
    pub scan: String,
    /// mods | arcanes | prime_parts
    pub scan_type: String,
}

impl Default for HotkeyConfig {
    fn default() -> Self {
        Self {
            toggle: DEFAULT_TOGGLE.into(),
            scan: DEFAULT_SCAN.into(),
            scan_type: "prime_parts".into(),
        }
    }
}

#[derive(Default, Clone, Copy)]
struct Ids {
    toggle: Option<u32>,
    scan: Option<u32>,
}

static IDS: Mutex<Ids> = Mutex::new(Ids { toggle: None, scan: None });
static CONFIG: Mutex<Option<HotkeyConfig>> = Mutex::new(None);

pub enum Action {
    Toggle,
    Scan(String),
}

/// Which action (if any) a pressed shortcut id belongs to.
pub fn action_for(id: u32) -> Option<Action> {
    let ids = *IDS.lock().ok()?;
    if ids.toggle == Some(id) {
        return Some(Action::Toggle);
    }
    if ids.scan == Some(id) {
        let scan_type = CONFIG
            .lock()
            .ok()
            .and_then(|c| c.as_ref().map(|c| c.scan_type.clone()))
            .unwrap_or_else(|| "prime_parts".into());
        return Some(Action::Scan(scan_type));
    }
    None
}

fn load() -> HotkeyConfig {
    std::fs::read_to_string(data_path("hotkeys.json"))
        .ok()
        .and_then(|t| serde_json::from_str::<HotkeyConfig>(&t).ok())
        .unwrap_or_default()
}

fn save(cfg: &HotkeyConfig) -> Result<(), String> {
    let body = serde_json::to_string_pretty(cfg).map_err(|e| e.to_string())?;
    std::fs::write(data_path("hotkeys.json"), body).map_err(|e| e.to_string())
}

fn parse(s: &str) -> Result<Shortcut, String> {
    Shortcut::from_str(s).map_err(|e| format!("\"{s}\" is not a valid shortcut: {e}"))
}

/// Unregister everything and register the given config. Returns the ids.
fn apply(app: &AppHandle, cfg: &HotkeyConfig) -> Result<Ids, String> {
    let gs = app.global_shortcut();
    let _ = gs.unregister_all();

    let toggle = parse(&cfg.toggle)?;
    gs.register(toggle)
        .map_err(|e| format!("Couldn't use {} (another app may own it): {e}", cfg.toggle))?;
    let mut ids = Ids { toggle: Some(toggle.id()), scan: None };

    if !cfg.scan.trim().is_empty() {
        let scan = parse(&cfg.scan)?;
        if scan.id() == toggle.id() {
            return Err("The scan hotkey must differ from the show/hide hotkey".into());
        }
        gs.register(scan)
            .map_err(|e| format!("Couldn't use {} (another app may own it): {e}", cfg.scan))?;
        ids.scan = Some(scan.id());
    }
    Ok(ids)
}

/// Called once from setup. Falls back to Cmd+Shift+W if the saved keys fail.
pub fn init(app: &AppHandle) {
    let cfg = load();
    let ids = match apply(app, &cfg) {
        Ok(ids) => ids,
        Err(e) => {
            log_to_file(&format!("[hotkeys] {e}; falling back to {FALLBACK_TOGGLE}"));
            let fb = HotkeyConfig {
                toggle: FALLBACK_TOGGLE.into(),
                scan: String::new(),
                scan_type: cfg.scan_type.clone(),
            };
            apply(app, &fb).unwrap_or_default()
        }
    };
    log_to_file(&format!("[hotkeys] toggle={} scan={}", cfg.toggle, cfg.scan));
    *IDS.lock().unwrap() = ids;
    *CONFIG.lock().unwrap() = Some(cfg);
}

#[tauri::command]
pub fn get_hotkeys() -> Result<HotkeyConfig, String> {
    Ok(CONFIG.lock().map_err(|e| e.to_string())?.clone().unwrap_or_else(load))
}

#[tauri::command]
pub fn set_hotkeys(app: AppHandle, toggle: String, scan: String, scan_type: String) -> Result<HotkeyConfig, String> {
    if !["mods", "arcanes", "prime_parts"].contains(&scan_type.as_str()) {
        return Err(format!("Invalid scan type: {scan_type}"));
    }
    let cfg = HotkeyConfig { toggle, scan, scan_type };
    match apply(&app, &cfg) {
        Ok(ids) => {
            save(&cfg)?;
            *IDS.lock().map_err(|e| e.to_string())? = ids;
            *CONFIG.lock().map_err(|e| e.to_string())? = Some(cfg.clone());
            Ok(cfg)
        }
        Err(e) => {
            // Put the previous working keys back.
            if let Some(prev) = CONFIG.lock().ok().and_then(|c| c.clone()) {
                if let Ok(ids) = apply(&app, &prev) {
                    if let Ok(mut g) = IDS.lock() {
                        *g = ids;
                    }
                }
            }
            Err(e)
        }
    }
}

/// Start a scan, or stop the running one.
pub fn toggle_scan(app: &AppHandle, scan_type: String) {
    let state = app.state::<crate::inventory::InventoryState>();
    if state.running.load(std::sync::atomic::Ordering::SeqCst) {
        state.running.store(false, std::sync::atomic::Ordering::SeqCst);
        log_to_file("[hotkeys] scan stopped by hotkey");
        return;
    }
    if let Err(e) = crate::inventory::start_inventory_scan(state, app.clone(), scan_type) {
        log_to_file(&format!("[hotkeys] scan failed to start: {e}"));
    }
}

/// Temporarily release all hotkeys (while the user records a new one in Settings,
/// so pressing the current key doesn't hide the window).
#[tauri::command]
pub fn pause_hotkeys(app: AppHandle, paused: bool) -> Result<(), String> {
    if paused {
        app.global_shortcut().unregister_all().map_err(|e| e.to_string())
    } else {
        let cfg = CONFIG.lock().map_err(|e| e.to_string())?.clone().unwrap_or_else(load);
        let ids = apply(&app, &cfg)?;
        *IDS.lock().map_err(|e| e.to_string())? = ids;
        Ok(())
    }
}
