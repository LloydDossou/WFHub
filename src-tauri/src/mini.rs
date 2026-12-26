//! Small always-on-top panel shown over the game while Warframe runs:
//! market status, today's sales and scan progress. Draggable; remembers position.

use std::{thread, time::Duration};

use tauri::{AppHandle, Manager, WebviewWindow};

use crate::{data_path, log_to_file};

const PREFS_FILE: &str = "ui_prefs.json";
const POS_FILE: &str = "mini_panel.json";
const PANEL_W: f64 = 320.0;

pub fn read_prefs() -> serde_json::Value {
    let mut v: serde_json::Value = std::fs::read_to_string(data_path(PREFS_FILE))
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_else(|| serde_json::json!({}));
    if !v.is_object() {
        v = serde_json::json!({});
    }
    if v.get("mini_panel").is_none() {
        v["mini_panel"] = serde_json::json!(true);
    }
    v
}

fn enabled() -> bool {
    read_prefs()["mini_panel"].as_bool().unwrap_or(true)
}

fn place(w: &WebviewWindow) {
    let saved = std::fs::read_to_string(data_path(POS_FILE))
        .ok()
        .and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok());
    if let Some(p) = saved {
        if let (Some(x), Some(y)) = (p["x"].as_f64(), p["y"].as_f64()) {
            let _ = w.set_position(tauri::LogicalPosition::new(x, y));
            return;
        }
    }
    // Default: top right of the widest screen, just under the menu bar.
    if let Some(m) = w
        .available_monitors()
        .ok()
        .and_then(|ms| ms.into_iter().max_by_key(|m| m.size().width))
    {
        let s = m.scale_factor();
        let x = m.position().x as f64 / s + m.size().width as f64 / s - PANEL_W - 16.0;
        let y = m.position().y as f64 / s + 36.0;
        let _ = w.set_position(tauri::LogicalPosition::new(x, y));
    }
}

fn raise(w: &WebviewWindow) {
    #[cfg(target_os = "macos")]
    {
        let wm = w.clone();
        let _ = w.run_on_main_thread(move || crate::set_overlay_window_level(&wm));
    }
}

pub fn start(app: AppHandle) {
    if let Some(w) = app.get_webview_window("mini") {
        let w2 = w.clone();
        w.on_window_event(move |e| {
            if let tauri::WindowEvent::Moved(pos) = e {
                let s = w2.scale_factor().unwrap_or(1.0);
                let body = serde_json::json!({ "x": pos.x as f64 / s, "y": pos.y as f64 / s }).to_string();
                let _ = std::fs::write(data_path(POS_FILE), body);
            }
        });
    }

    thread::spawn(move || {
        let mut shown = false;
        let mut placed = false;
        loop {
            thread::sleep(Duration::from_secs(3));
            let want = enabled() && crate::presence::game_running();
            if want == shown {
                continue;
            }
            let Some(w) = app.get_webview_window("mini") else { continue };
            if want {
                if !placed {
                    place(&w);
                    placed = true;
                }
                let _ = w.show();
                raise(&w);
            } else {
                let _ = w.hide();
            }
            shown = want;
            log_to_file(&format!("[mini] panel {}", if want { "shown" } else { "hidden" }));
        }
    });
}

#[tauri::command]
pub fn get_ui_prefs() -> Result<serde_json::Value, String> {
    Ok(read_prefs())
}

#[tauri::command]
pub fn set_ui_pref(key: String, value: serde_json::Value) -> Result<serde_json::Value, String> {
    let mut v = read_prefs();
    v[&key] = value;
    std::fs::write(data_path(PREFS_FILE), serde_json::to_string_pretty(&v).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    Ok(v)
}

#[tauri::command]
pub fn show_main_window(app: AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.set_focus();
    }
}

/// Small JSON files the UI owns (wishlist etc.).
const USER_FILES: [&str; 1] = ["wishlist.json"];

#[tauri::command]
pub fn read_user_json(name: String) -> Result<String, String> {
    if !USER_FILES.contains(&name.as_str()) {
        return Err(format!("Not allowed: {name}"));
    }
    Ok(std::fs::read_to_string(data_path(&name)).unwrap_or_else(|_| "null".into()))
}

#[tauri::command]
pub fn write_user_json(name: String, content: String) -> Result<(), String> {
    if !USER_FILES.contains(&name.as_str()) {
        return Err(format!("Not allowed: {name}"));
    }
    serde_json::from_str::<serde_json::Value>(&content).map_err(|e| e.to_string())?;
    std::fs::write(data_path(&name), content).map_err(|e| e.to_string())
}
