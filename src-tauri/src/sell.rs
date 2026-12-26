//! Data for the Sell page: set requirements + everything the page needs in one call.

use std::fs;

use tauri::AppHandle;

use crate::{data_dir, data_path, log_to_file, python_binary, resource_path};

fn read_json_or_null(name: &str) -> serde_json::Value {
    fs::read_to_string(data_path(name))
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or(serde_json::Value::Null)
}

/// data/set_components.json: { "Akarius Prime": { set_name, set_slug, parts: [{name, slug, qty, ducats}] } }
#[tauri::command]
pub fn read_set_components() -> Result<String, String> {
    let path = data_path("set_components.json");
    if !path.exists() {
        return Ok("null".to_string());
    }
    fs::read_to_string(path).map_err(|e| e.to_string())
}

/// Everything the Sell page needs, read fresh from disk.
#[tauri::command]
pub fn read_sell_snapshot() -> Result<String, String> {
    let snapshot = serde_json::json!({
        "inventory": read_json_or_null("inventory.json"),
        "sets": read_json_or_null("set_components.json"),
        "prices": read_json_or_null("items_prices.json"),
        "ducats": read_json_or_null("ducat_values.json"),
        "items": read_json_or_null("items_list.json"),
        "vault": read_json_or_null("prime_vault.json"),
    });
    serde_json::to_string(&snapshot).map_err(|e| e.to_string())
}

/// Download which parts (and how many of each) every prime set needs.
/// Slow the first time (one request per set, rate limited), quick afterwards.
#[tauri::command]
pub async fn build_set_components(app: AppHandle, full: Option<bool>) -> Result<String, String> {
    let script = resource_path(&app, "scripts/data/build_set_components.py");
    if !script.exists() {
        return Err(format!("Script not found: {}", script.display()));
    }
    let mut cmd = tokio::process::Command::new(python_binary(&app));
    cmd.arg(&script);
    if full.unwrap_or(false) {
        cmd.arg("--full");
    }
    cmd.env("WFHUB_DATA_DIR", data_dir());
    let out = cmd.output().await.map_err(|e| e.to_string())?;
    let stdout = String::from_utf8_lossy(&out.stdout).to_string();
    let stderr = String::from_utf8_lossy(&out.stderr).to_string();
    log_to_file(&format!("[sell] build_set_components:\n{}\n{}", stdout.trim(), stderr.trim()));
    if !out.status.success() {
        return Err(format!(
            "Set data download failed: {}",
            stderr.lines().last().unwrap_or("unknown error")
        ));
    }
    Ok(stdout.lines().last().unwrap_or("done").to_string())
}

/// On startup: if the set recipes (how many of each part a set needs) are
/// missing, download them in the background. Without them sets that need two
/// of a part (Akarius Prime: 2 Barrels, 2 Receivers) look complete too early.
pub fn ensure_set_components(app: AppHandle) {
    std::thread::spawn(move || {
        if data_path("set_components.json").exists() {
            return;
        }
        let script = resource_path(&app, "scripts/data/build_set_components.py");
        if !script.exists() {
            return;
        }
        log_to_file("[sell] set recipes missing, downloading in the background");
        let out = std::process::Command::new(python_binary(&app))
            .arg(&script)
            .env("WFHUB_DATA_DIR", data_dir())
            .output();
        match out {
            Ok(o) if o.status.success() => {
                log_to_file("[sell] set recipes downloaded");
                use tauri::Emitter;
                let _ = app.emit("inventory-changed", ());
            }
            Ok(o) => log_to_file(&format!("[sell] set recipe download failed: {}", String::from_utf8_lossy(&o.stderr))),
            Err(e) => log_to_file(&format!("[sell] set recipe download failed: {e}")),
        }
    });
}
