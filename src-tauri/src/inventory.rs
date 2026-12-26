use std::{
    collections::{HashMap, HashSet},
    fs,
    process::Command,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    thread,
    time::Duration,
};

use image::{DynamicImage, imageops::FilterType};
use tauri::{AppHandle, Emitter, Manager, State};
use xcap::Window as CaptureWindow;

const VALID_SCAN_TYPES: [&str; 3] = ["mods", "arcanes", "prime_parts"];

use crate::{data_path, log_to_file, python_binary, resource_path, save_debug_image};

// ─── Managed state ────────────────────────────────────────────────────────────

pub struct InventoryState {
    pub running: Arc<AtomicBool>,
    pub items: Arc<Mutex<HashSet<String>>>,
    pub counts: Arc<Mutex<HashMap<String, u32>>>,
    pub scan_type: Arc<Mutex<String>>,
}

impl Default for InventoryState {
    fn default() -> Self {
        Self {
            running: Arc::new(AtomicBool::new(false)),
            items: Arc::new(Mutex::new(HashSet::new())),
            counts: Arc::new(Mutex::new(HashMap::new())),
            scan_type: Arc::new(Mutex::new(String::new())),
        }
    }
}

// ─── Progress event payload ───────────────────────────────────────────────────

#[derive(serde::Serialize, Clone)]
struct ProgressPayload {
    count: usize,
    phase: &'static str, // "capturing" | "processing" | "done"
}

// ─── Commands ─────────────────────────────────────────────────────────────────

#[tauri::command]
pub fn start_inventory_scan(
    state: State<'_, InventoryState>,
    app: AppHandle,
    scan_type: String,
) -> Result<(), String> {
    if state.running.load(Ordering::SeqCst) {
        return Err("Scan already running".into());
    }
    if !VALID_SCAN_TYPES.contains(&scan_type.as_str()) {
        return Err(format!("Invalid scan_type: {scan_type}"));
    }

    state.running.store(true, Ordering::SeqCst);
    {
        let mut items = state.items.lock().map_err(|e| e.to_string())?;
        items.clear();
        if let Ok(mut c) = state.counts.lock() { c.clear(); }
        *state.scan_type.lock().map_err(|e| e.to_string())? = scan_type.clone();
    }

    // Clean up leftover frame files from previous runs
    let mut i = 0;
    loop {
        let p = std::path::PathBuf::from(format!("/tmp/wfhub_inv_{i}.png"));
        if p.exists() { let _ = fs::remove_file(&p); i += 1; } else { break; }
    }

    let running   = Arc::clone(&state.running);
    let items_arc = Arc::clone(&state.items);
    let counts_arc = Arc::clone(&state.counts);
    let scan_type_arc = Arc::clone(&state.scan_type);

    thread::spawn(move || {
        let mut scan_type = scan_type;
        let ranks_out: Arc<Mutex<Option<serde_json::Value>>> = Arc::new(Mutex::new(None));
        let scroll_script = resource_path(&app, "scripts/automation/inventory_scroll.py");
        let ocr_script    = resource_path(&app, "scripts/automation/inventory_ocr.py");

        // Get WFHub out of the way: if its window covers the game, scroll
        // events land on WFHub instead and only the first page gets read.
        if let Some(win) = app.get_webview_window("main") {
            let _ = win.hide();
        }
        let _ = fs::remove_file("/tmp/wfhub_scroll_point.json");

        // Focus Warframe once before loop. Wine only takes scroll input while
        // the game is the active app.
        let focused = Command::new(python_binary(&app))
            .arg(&scroll_script)
            .arg("--focus")
            .status()
            .map(|s| s.success())
            .unwrap_or(false);
        if !focused {
            log_to_file("[inventory] couldn't activate the Warframe window directly, trying System Events");
            focus_wine();
        }
        thread::sleep(Duration::from_millis(600));

        // ── Phase 1: fast capture loop ────────────────────────────────────────
        log_to_file(&format!("[inventory] fase 1: capturando ({scan_type})"));
        let mut frame_idx: usize = 0;
        let mut prev_pixels: Option<Vec<u8>> = None;
        let mut still_frames: u32 = 0;
        let mut reached_end = false;
        // The list sometimes pauses for a frame or two (focus, slow scroll),
        // so wait for a few still frames before calling it the end.
        const STILL_THRESHOLD: u32 = 5;
        const DIFF_THRESHOLD:  f64 = 4.0;
        const CROP_TOP_PCT:    f64 = 0.20;
        const CROP_BOT_PCT:    f64 = 0.80;

        loop {
            if !running.load(Ordering::SeqCst) {
                break;
            }

            let frame = CaptureWindow::all()
                .ok()
                .and_then(|ws| ws.into_iter().find(|w| w.title() == "Warframe"))
                .and_then(|w| w.capture_image().ok());

            let Some(frame) = frame else {
                log_to_file("[inventory] janela Warframe não encontrada");
                thread::sleep(Duration::from_millis(200));
                continue;
            };

            let image = DynamicImage::ImageRgba8(frame)
                .resize(1920, 1080, FilterType::Triangle);
            let pixels = image.to_rgb8().into_raw();

            if let Some(ref prev) = prev_pixels {
                let h = 1080usize;
                let w = 1920usize;
                let row_start = (h as f64 * CROP_TOP_PCT) as usize;
                let row_end   = (h as f64 * CROP_BOT_PCT) as usize;
                let stride    = w * 3;
                let step      = 16;

                let mut total_diff = 0.0f64;
                let mut count      = 0usize;
                for row in (row_start..row_end).step_by(step) {
                    let base = row * stride;
                    // Only the item grid (left side): the details panel on
                    // the right never moves and hides real scrolling.
                    for col in (0..(w * 62 / 100)).step_by(step) {
                        let idx = base + col * 3;
                        if idx + 2 < prev.len() && idx + 2 < pixels.len() {
                            for c in 0..3 {
                                total_diff += (prev[idx + c] as i32 - pixels[idx + c] as i32)
                                    .unsigned_abs() as f64;
                            }
                            count += 1;
                        }
                    }
                }
                let mean_diff = if count > 0 { total_diff / (count * 3) as f64 } else { 0.0 };

                if mean_diff < DIFF_THRESHOLD {
                    still_frames += 1;
                    log_to_file(&format!("[inventory] frame estático {still_frames}/{STILL_THRESHOLD} (diff={mean_diff:.2})"));
                    if still_frames == 2 {
                        // Maybe the game lost focus: grab it again and keep going.
                        let _ = Command::new(python_binary(&app))
                            .arg(&scroll_script)
                            .arg("--focus")
                            .status();
                    }
                    if still_frames >= STILL_THRESHOLD {
                        log_to_file("[inventory] fim do inventário detectado, parando captura");
                        reached_end = true;
                        running.store(false, Ordering::SeqCst);
                        if let Some(win) = app.get_webview_window("main") {
                            if !win.is_visible().unwrap_or(true) {
                                let _ = win.show();
                            }
                            let _ = win.set_focus();
                        }
                        break;
                    }
                } else {
                    still_frames = 0;
                }
            }
            prev_pixels = Some(pixels);

            let path = format!("/tmp/wfhub_inv_{frame_idx}.png");
            save_debug_image(&image, &path);
            if image.save(&path).is_err() {
                log_to_file(&format!("[inventory] falha ao salvar frame {frame_idx}"));
                thread::sleep(Duration::from_millis(150));
                continue;
            }

            frame_idx += 1;

            if let Some(win) = app.get_webview_window("main") {
                let _ = win.emit("inventory-progress", ProgressPayload {
                    count: frame_idx,
                    phase: "capturing",
                });
            }

            let _ = Command::new(python_binary(&app))
                .arg(&scroll_script)
                .arg(&scan_type)
                .output();

            thread::sleep(Duration::from_millis(50));
        }

        log_to_file(&format!("[inventory] fase 1 concluída: {frame_idx} frames"));

        // ── Phase 2: single-call batch OCR ───────────────────────────────────
        log_to_file(&format!("[inventory] fase 2: OCR batch em {frame_idx} frames"));

        let ocr_running = Arc::new(AtomicBool::new(true));
        {
            let app_ka = app.clone();
            let ocr_running_ka = Arc::clone(&ocr_running);
            thread::spawn(move || {
                for _ in 0..60 {
                    thread::sleep(Duration::from_secs(5));
                    if !ocr_running_ka.load(Ordering::SeqCst) { break; }
                    if let Some(win) = app_ka.get_webview_window("main") {
                        let _ = win.emit("inventory-progress", ProgressPayload {
                            count: 0,
                            phase: "processing",
                        });
                    }
                }
            });
        }

        let mut ocr_cmd = Command::new(python_binary(&app));
        ocr_cmd.env("WFHUB_DATA_DIR", crate::data_dir());
        ocr_cmd.arg(&ocr_script)
            .arg("--batch")
            .arg(frame_idx.to_string())
            .arg(&scan_type);
        let out = ocr_cmd.output();

        ocr_running.store(false, Ordering::SeqCst);

        for i in 0..frame_idx {
            let _ = fs::remove_file(format!("/tmp/wfhub_inv_{i}.png"));
        }

        match out {
            Err(e) => log_to_file(&format!("[inventory] OCR falhou: {e}")),
            Ok(o) if !o.status.success() => {
                log_to_file(&format!(
                    "[inventory] OCR erro: {}",
                    String::from_utf8_lossy(&o.stderr).trim()
                ));
            }
            Ok(o) => {
                let stderr = String::from_utf8_lossy(&o.stderr);
                if !stderr.trim().is_empty() {
                    log_to_file(&format!("[inventory] OCR log:\n{}", stderr.trim()));
                }
                let stdout = String::from_utf8_lossy(&o.stdout);
                if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(stdout.trim()) {
                    // The OCR checks which screen was open (hotkey scans have a fixed type).
                    if let Some(t) = parsed["scan_type"].as_str() {
                        if t != scan_type && VALID_SCAN_TYPES.contains(&t) {
                            log_to_file(&format!("[inventory] screen was {t}, not {scan_type}"));
                            scan_type = t.to_string();
                            if let Ok(mut st) = scan_type_arc.lock() { *st = scan_type.clone(); }
                        }
                    }
                    if let Some(r) = parsed["ranks"].as_object() {
                        if !r.is_empty() {
                            *ranks_out.lock().unwrap() = Some(serde_json::Value::Object(r.clone()));
                        }
                    }
                    if let Some(arr) = parsed["items"].as_array() {
                        let mut items = items_arc.lock().unwrap();
                        for val in arr {
                            if let Some(s) = val.as_str() {
                                items.insert(s.to_string());
                            }
                        }
                    }
                    // Stack counts read from the number badge on each card.
                    if let Some(obj) = parsed["counts"].as_object() {
                        let mut counts = counts_arc.lock().unwrap();
                        for (name, n) in obj {
                            if let Some(n) = n.as_u64() {
                                let n = n.clamp(1, 9999) as u32;
                                let e = counts.entry(name.clone()).or_insert(1);
                                *e = (*e).max(n);
                            }
                        }
                    }
                }
            }
        }

        let final_count = items_arc.lock().unwrap().len();
        log_to_file(&format!("[inventory] fase 2 concluída: {final_count} itens únicos"));

        // Save here (not only from the Inventory page) so scans started by the
        // hotkey or from other pages are kept too. A scan stopped before the end
        // of the list only adds/updates items instead of replacing the list.
        let summary = {
            let items = items_arc.lock().unwrap().clone();
            let counts = counts_arc.lock().unwrap().clone();
            save_with_summary(&scan_type, &items, &counts, reached_end)
        };
        // Arcane ranks read from the lit diamonds: {name: {"0": 2, "5": 1}}
        if scan_type == "arcanes" {
            if let Some(serde_json::Value::Object(found)) = ranks_out.lock().unwrap().take() {
                let mut data = read_inventory_value();
                let mut merged = if reached_end {
                    serde_json::Map::new()
                } else {
                    data["arcane_ranks"].as_object().cloned().unwrap_or_default()
                };
                for (k, v) in found { merged.insert(k, v); }
                data["arcane_ranks"] = serde_json::Value::Object(merged);
                let _ = write_inventory_value(&data);
            }
        }
        let _ = app.emit("inventory-scan-finished", summary);
        if let Some(win) = app.get_webview_window("main") {
            let _ = win.show();
        }

        if let Some(win) = app.get_webview_window("main") {
            let _ = win.emit("inventory-progress", ProgressPayload {
                count: final_count,
                phase: "done",
            });
        }
    });

    Ok(())
}

#[tauri::command]
pub fn stop_inventory_scan(state: State<'_, InventoryState>) -> Result<usize, String> {
    state.running.store(false, Ordering::SeqCst);
    Ok(0)
}

#[tauri::command]
pub fn save_inventory_result(state: State<'_, InventoryState>) -> Result<usize, String> {
    let items     = state.items.lock().map_err(|e| e.to_string())?;
    let counts    = state.counts.lock().map_err(|e| e.to_string())?;
    let scan_type = state.scan_type.lock().map_err(|e| e.to_string())?;
    let count     = items.len();
    if !scan_type.is_empty() && count > 0 {
        // Already saved by the scan thread; re-merging adds nothing new.
        merge_inventory_json(&scan_type, &items, &counts, false)?;
        log_to_file(&format!("[inventory] salvo: {count} itens ({scan_type})"));
    }
    Ok(count)
}

#[tauri::command]
pub fn read_inventory() -> Result<String, String> {
    let path = data_path("inventory.json");
    if !path.exists() {
        return Ok(r#"{"mods":[],"arcanes":[],"prime_parts":[]}"#.to_string());
    }
    fs::read_to_string(&path).map_err(|e| e.to_string())
}

/// Capture one frame of the Warframe window and run the debug OCR script on it.
/// Returns raw JSON: { scan_type, raw_lines, matched }
#[tauri::command]
pub fn debug_inventory_ocr(app: AppHandle, scan_type: String) -> Result<String, String> {
    if !VALID_SCAN_TYPES.contains(&scan_type.as_str()) {
        return Err(format!("Invalid scan_type: {scan_type}"));
    }

    let frame = xcap::Window::all()
        .map_err(|e| e.to_string())?
        .into_iter()
        .find(|w| w.title() == "Warframe")
        .ok_or_else(|| "Janela Warframe não encontrada. Abra o jogo e tente novamente.".to_string())?
        .capture_image()
        .map_err(|e| e.to_string())?;

    let image = image::DynamicImage::ImageRgba8(frame)
        .resize(1920, 1080, image::imageops::FilterType::Triangle);

    let tmp_path = "/tmp/wfhub_inv_debug.png";
    image.save(tmp_path).map_err(|e| e.to_string())?;
    // Persistent copy for manual re-runs (survives the cleanup below)
    let _ = fs::copy(tmp_path, "/tmp/wfhub_inv_debug_last.png");

    let script = resource_path(&app, "scripts/automation/inventory_ocr_debug.py");
    let out = Command::new(python_binary(&app))
        .arg(&script)
        .arg(tmp_path)
        .arg(&scan_type)
        .output()
        .map_err(|e| e.to_string())?;

    let _ = fs::remove_file(tmp_path);

    let stderr = String::from_utf8_lossy(&out.stderr);
    if !stderr.trim().is_empty() {
        log_to_file(&format!("[inventory_debug] OCR log:\n{}", stderr.trim()));
    }

    if !out.status.success() {
        return Err(format!(
            "OCR falhou (exit {}): {}",
            out.status.code().unwrap_or(-1),
            stderr.trim()
        ));
    }

    let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
    Ok(stdout)
}

#[tauri::command]
pub fn save_prime_parts(parts: Vec<String>) -> Result<(), String> {
    let path = data_path("inventory.json");

    let mut data: serde_json::Value = if path.exists() {
        let content = fs::read_to_string(&path).unwrap_or_default();
        serde_json::from_str(&content).unwrap_or(serde_json::json!({}))
    } else {
        serde_json::json!({})
    };

    if data["mods"].is_null()    { data["mods"]    = serde_json::json!([]); }
    if data["arcanes"].is_null() { data["arcanes"]  = serde_json::json!([]); }

    let mut sorted = parts.clone();
    sorted.sort();
    sorted.dedup();
    data["prime_parts"] = serde_json::json!(sorted);
    prune_counts(&mut data, "prime_parts", &sorted);

    let content = serde_json::to_string_pretty(&data).map_err(|e| e.to_string())?;
    fs::write(&path, content).map_err(|e| e.to_string())
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

fn focus_wine() {
    // The game's process name depends on the CrossOver version, so try all
    // known names in one go.
    let script = r#"tell application "System Events"
            set names to {"Warframe.x64.exe", "Warframe", "wine64-preloader", "wine64", "wine"}
            repeat with proc in every process
                if names contains (name of proc as text) then
                    set frontmost of proc to true
                    exit repeat
                end if
            end repeat
        end tell"#;
    let _ = Command::new("osascript").arg("-e").arg(script).output();
}

fn read_inventory_value() -> serde_json::Value {
    let path = data_path("inventory.json");
    let mut data: serde_json::Value = if path.exists() {
        let content = fs::read_to_string(&path).unwrap_or_default();
        serde_json::from_str(&content).unwrap_or(serde_json::json!({}))
    } else {
        serde_json::json!({})
    };
    if !data.is_object() { data = serde_json::json!({}); }
    for key in VALID_SCAN_TYPES {
        if !data[key].is_array() { data[key] = serde_json::json!([]); }
    }
    if !data["counts"].is_object() { data["counts"] = serde_json::json!({}); }
    data
}

fn write_inventory_value(data: &serde_json::Value) -> Result<(), String> {
    let content = serde_json::to_string_pretty(data).map_err(|e| e.to_string())?;
    fs::write(data_path("inventory.json"), content).map_err(|e| e.to_string())
}

/// Drop count entries for names that are no longer in the list.
fn prune_counts(data: &mut serde_json::Value, scan_type: &str, names: &[String]) {
    if !data["counts"].is_object() { data["counts"] = serde_json::json!({}); }
    let keep: HashSet<&String> = names.iter().collect();
    if let Some(map) = data["counts"][scan_type].as_object_mut() {
        map.retain(|k, _| keep.contains(k));
    }
}

/// Set how many of an item you own. 0 removes it from the inventory.
#[tauri::command]
pub fn set_inventory_count(scan_type: String, name: String, count: u32) -> Result<String, String> {
    if !VALID_SCAN_TYPES.contains(&scan_type.as_str()) {
        return Err(format!("Invalid scan_type: {scan_type}"));
    }
    let mut data = read_inventory_value();
    let mut list: Vec<String> = data[&scan_type]
        .as_array()
        .map(|a| a.iter().filter_map(|v| v.as_str().map(String::from)).collect())
        .unwrap_or_default();
    list.retain(|n| n != &name);
    if !data["counts"][&scan_type].is_object() {
        data["counts"][&scan_type] = serde_json::json!({});
    }
    if count > 0 {
        list.push(name.clone());
        data["counts"][&scan_type][&name] = serde_json::json!(count.min(9999));
    } else if let Some(map) = data["counts"][&scan_type].as_object_mut() {
        map.remove(&name);
    }
    list.sort();
    list.dedup();
    data[&scan_type] = serde_json::json!(list);
    write_inventory_value(&data)?;
    serde_json::to_string(&data).map_err(|e| e.to_string())
}

#[derive(serde::Serialize, Clone)]
pub struct ScanSummary {
    scan_type: String,
    saved: bool,
    complete: bool,
    total: usize,
    added: Vec<String>,
    removed: Vec<String>,
    /// (name, old count, new count)
    changed: Vec<(String, u32, u32)>,
}

fn counts_of(data: &serde_json::Value, scan_type: &str) -> HashMap<String, u32> {
    let mut out = HashMap::new();
    if let Some(arr) = data[scan_type].as_array() {
        for v in arr {
            if let Some(n) = v.as_str() {
                let c = data["counts"][scan_type][n].as_u64().unwrap_or(1) as u32;
                out.insert(n.to_string(), c.max(1));
            }
        }
    }
    out
}

fn save_with_summary(
    scan_type: &str,
    items: &HashSet<String>,
    counts: &HashMap<String, u32>,
    complete: bool,
) -> ScanSummary {
    let before = counts_of(&read_inventory_value(), scan_type);
    let mut summary = ScanSummary {
        scan_type: scan_type.to_string(),
        saved: false,
        complete,
        total: items.len(),
        added: vec![],
        removed: vec![],
        changed: vec![],
    };
    if items.is_empty() {
        return summary;
    }
    if let Err(e) = merge_inventory_json(scan_type, items, counts, complete) {
        log_to_file(&format!("[inventory] save failed: {e}"));
        return summary;
    }
    summary.saved = true;
    let after = counts_of(&read_inventory_value(), scan_type);
    summary.total = after.len();
    for (name, n) in &after {
        match before.get(name) {
            None => summary.added.push(name.clone()),
            Some(old) if old != n => summary.changed.push((name.clone(), *old, *n)),
            _ => {}
        }
    }
    for name in before.keys() {
        if !after.contains_key(name) {
            summary.removed.push(name.clone());
        }
    }
    summary.added.sort();
    summary.removed.sort();
    summary.changed.sort();
    log_to_file(&format!(
        "[inventory] saved {} ({}): +{} -{} ~{}",
        summary.total, if complete { "full" } else { "partial" },
        summary.added.len(), summary.removed.len(), summary.changed.len()
    ));
    summary
}

/// replace = true: the scan saw the whole list, so it replaces what was stored.
/// replace = false: add new items and raise counts, keep everything else.
fn merge_inventory_json(
    scan_type: &str,
    items: &HashSet<String>,
    counts: &HashMap<String, u32>,
    replace: bool,
) -> Result<(), String> {
    let path = data_path("inventory.json");

    let mut data: serde_json::Value = if path.exists() {
        let content = fs::read_to_string(&path).unwrap_or_default();
        serde_json::from_str(&content).unwrap_or(serde_json::json!({}))
    } else {
        serde_json::json!({})
    };

    let mut sorted: Vec<String> = items.iter().cloned().collect();
    let mut counts = counts.clone();
    if !replace {
        let existing = counts_of(&data, scan_type);
        for (name, n) in existing {
            let e = counts.entry(name.clone()).or_insert(n);
            if !items.contains(&name) {
                *e = n;
            }
            if !sorted.contains(&name) {
                sorted.push(name);
            }
        }
    }
    sorted.sort();

    if data["mods"].is_null()        { data["mods"]        = serde_json::json!([]); }
    if data["arcanes"].is_null()     { data["arcanes"]      = serde_json::json!([]); }
    if data["prime_parts"].is_null() { data["prime_parts"]  = serde_json::json!([]); }
    data[scan_type] = serde_json::json!(sorted);
    data["scanned_at"] = serde_json::json!(utc_iso_now());

    // A fresh scan replaces the counts for this tab. Items without a visible
    // number badge are stacks of 1.
    if !data["counts"].is_object() { data["counts"] = serde_json::json!({}); }
    let mut map = serde_json::Map::new();
    for name in &sorted {
        let n = counts.get(name).copied().unwrap_or(1).max(1);
        map.insert(name.clone(), serde_json::json!(n));
    }
    data["counts"][scan_type] = serde_json::Value::Object(map);

    let content = serde_json::to_string_pretty(&data).map_err(|e| e.to_string())?;
    fs::write(&path, content).map_err(|e| e.to_string())
}

pub fn utc_iso_now_pub() -> String { utc_iso_now() }

fn utc_iso_now() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    let (y, mo, d, h, mi, s) = epoch_to_ymd_hms(secs);
    format!("{y:04}-{mo:02}-{d:02}T{h:02}:{mi:02}:{s:02}Z")
}

fn epoch_to_ymd_hms(secs: u64) -> (u64, u64, u64, u64, u64, u64) {
    let s = secs % 60;
    let total_min = secs / 60;
    let mi = total_min % 60;
    let total_hr = total_min / 60;
    let h = total_hr % 24;
    let total_days = total_hr / 24;

    let mut year = 1970u64;
    let mut days = total_days;
    loop {
        let days_in_year = if is_leap(year) { 366 } else { 365 };
        if days < days_in_year { break; }
        days -= days_in_year;
        year += 1;
    }

    let mut month = 1u64;
    loop {
        let dim = days_in_month(month, year);
        if days < dim { break; }
        days -= dim;
        month += 1;
    }

    (year, month, days + 1, h, mi, s)
}

fn is_leap(y: u64) -> bool {
    (y % 4 == 0 && y % 100 != 0) || (y % 400 == 0)
}

fn days_in_month(m: u64, y: u64) -> u64 {
    match m {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => if is_leap(y) { 29 } else { 28 },
        _ => 30,
    }
}

// ─── Trades: take sold items out of the inventory ─────────────────────────────

#[derive(serde::Serialize, serde::Deserialize, Clone)]
pub struct RemovedItem {
    pub scan_type: String,
    pub name: String,
    pub before: u32,
    pub after: u32,
}

#[derive(serde::Serialize, serde::Deserialize, Clone)]
pub struct TradeRecord {
    pub id: String,
    pub at: String,
    pub buyer: String,
    pub platinum: u32,
    pub items: Vec<(String, u32)>,
    pub removed: Vec<RemovedItem>,
    #[serde(default)]
    pub undone: bool,
}

const TRADE_HISTORY_FILE: &str = "trade_history.json";
const MAX_TRADES: usize = 500;

/// "Arcane Energize (LEGENDARY RANK 5)" -> "Arcane Energize"
fn clean_trade_name(raw: &str) -> String {
    let mut s = raw.trim().to_string();
    if let Some(i) = s.rfind(" (") {
        if s.ends_with(')') {
            s.truncate(i);
        }
    }
    s.trim().to_string()
}

fn find_in_list(data: &serde_json::Value, scan_type: &str, name: &str) -> Option<String> {
    let arr = data[scan_type].as_array()?;
    let lower = name.to_lowercase();
    arr.iter()
        .filter_map(|v| v.as_str())
        .find(|n| n.to_lowercase() == lower)
        .map(String::from)
}

fn read_trades() -> Vec<TradeRecord> {
    fs::read_to_string(data_path(TRADE_HISTORY_FILE))
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default()
}

fn write_trades(list: &[TradeRecord]) {
    if let Ok(body) = serde_json::to_string_pretty(list) {
        let _ = fs::write(data_path(TRADE_HISTORY_FILE), body);
    }
}

/// Remove what you gave away in a trade from inventory.json and log the trade.
pub fn apply_trade(buyer: &str, platinum: u32, items: &[(String, u32)]) -> TradeRecord {
    let mut data = read_inventory_value();
    let mut removed = Vec::new();

    for (raw, qty) in items {
        let name = clean_trade_name(raw);
        // Warframe component blueprints may be stored under the crafted-looking name.
        let mut candidates = vec![name.clone()];
        if let Some(base) = name.strip_suffix(" Blueprint") {
            if ["Chassis", "Neuroptics", "Systems", "Harness", "Wings"].iter().any(|s| base.ends_with(s)) {
                candidates.push(base.to_string());
            }
        }
        let mut hit: Option<(&str, String)> = None;
        'outer: for scan_type in ["prime_parts", "arcanes", "mods"] {
            for c in &candidates {
                if let Some(found) = find_in_list(&data, scan_type, c) {
                    hit = Some((scan_type, found));
                    break 'outer;
                }
            }
        }
        let Some((scan_type, found)) = hit else { continue };
        let before = data["counts"][scan_type][&found].as_u64().unwrap_or(1) as u32;
        let after = before.saturating_sub(*qty);
        if !data["counts"][scan_type].is_object() {
            data["counts"][scan_type] = serde_json::json!({});
        }
        if after == 0 {
            if let Some(map) = data["counts"][scan_type].as_object_mut() {
                map.remove(&found);
            }
            if let Some(arr) = data[scan_type].as_array_mut() {
                arr.retain(|v| v.as_str() != Some(found.as_str()));
            }
        } else {
            data["counts"][scan_type][&found] = serde_json::json!(after);
        }
        removed.push(RemovedItem { scan_type: scan_type.to_string(), name: found, before, after });
    }

    if !removed.is_empty() {
        if let Err(e) = write_inventory_value(&data) {
            log_to_file(&format!("[trade] couldn't update inventory: {e}"));
        }
    }

    let now = utc_iso_now();
    let record = TradeRecord {
        id: format!("{now}-{}", buyer),
        at: now,
        buyer: buyer.to_string(),
        platinum,
        items: items.to_vec(),
        removed,
        undone: false,
    };
    let mut list = read_trades();
    list.insert(0, record.clone());
    list.truncate(MAX_TRADES);
    write_trades(&list);
    log_to_file(&format!(
        "[trade] {} plat from {}: removed {} item(s) from inventory",
        platinum, buyer, record.removed.len()
    ));
    record
}

#[tauri::command]
pub fn read_trade_history() -> Result<Vec<TradeRecord>, String> {
    Ok(read_trades())
}

/// Put the items of a trade back into the inventory.
#[tauri::command]
pub fn undo_trade(id: String) -> Result<TradeRecord, String> {
    let mut list = read_trades();
    let rec = list.iter_mut().find(|r| r.id == id).ok_or("Trade not found")?;
    if rec.undone {
        return Err("Already undone".into());
    }
    let mut data = read_inventory_value();
    for r in &rec.removed {
        let current = data["counts"][&r.scan_type][&r.name]
            .as_u64()
            .map(|n| n as u32)
            .unwrap_or_else(|| {
                let in_list = data[&r.scan_type]
                    .as_array()
                    .map(|a| a.iter().any(|v| v.as_str() == Some(r.name.as_str())))
                    .unwrap_or(false);
                if in_list { 1 } else { 0 }
            });
        let restored = current + (r.before - r.after);
        if !data["counts"][&r.scan_type].is_object() {
            data["counts"][&r.scan_type] = serde_json::json!({});
        }
        data["counts"][&r.scan_type][&r.name] = serde_json::json!(restored);
        if let Some(arr) = data[&r.scan_type].as_array_mut() {
            if !arr.iter().any(|v| v.as_str() == Some(r.name.as_str())) {
                arr.push(serde_json::json!(r.name));
            }
        }
    }
    write_inventory_value(&data)?;
    rec.undone = true;
    let out = rec.clone();
    write_trades(&list);
    Ok(out)
}

/// Add one of a prime part (a relic reward). Warframe component blueprints can
/// be stored as "X Chassis" or "X Chassis Blueprint"; bump whichever exists.
pub fn add_one_prime_part(name: &str) -> Result<String, String> {
    const COMPS: [&str; 5] = ["Chassis", "Neuroptics", "Systems", "Harness", "Wings"];
    let mut candidates = vec![name.to_string()];
    if COMPS.iter().any(|c| name.ends_with(c)) {
        candidates.insert(0, format!("{name} Blueprint"));
    } else if let Some(base) = name.strip_suffix(" Blueprint") {
        if COMPS.iter().any(|c| base.ends_with(c)) {
            candidates.push(base.to_string());
        }
    }
    let mut data = read_inventory_value();
    let count_of = |data: &serde_json::Value, n: &str| -> Option<u32> {
        let listed = data["prime_parts"]
            .as_array()
            .map(|a| a.iter().any(|v| v.as_str() == Some(n)))
            .unwrap_or(false);
        if !listed {
            return None;
        }
        Some(data["counts"]["prime_parts"][n].as_u64().unwrap_or(1) as u32)
    };
    let existing = candidates
        .iter()
        .filter_map(|c| count_of(&data, c).map(|n| (c.clone(), n)))
        .max_by_key(|(_, n)| *n);
    let (target, current) = existing.unwrap_or_else(|| (candidates[0].clone(), 0));

    if !data["counts"]["prime_parts"].is_object() {
        data["counts"]["prime_parts"] = serde_json::json!({});
    }
    data["counts"]["prime_parts"][&target] = serde_json::json!(current + 1);
    if current == 0 {
        if let Some(arr) = data["prime_parts"].as_array_mut() {
            arr.push(serde_json::json!(target));
        }
    }
    write_inventory_value(&data)?;
    Ok(target)
}

// ─── Foundry: take used parts out when you build something ────────────────────

/// Subtract `qty` of a prime part, trying the market name and the
/// crafted-looking alias the scan may have stored. Returns what changed.
fn subtract_part(data: &mut serde_json::Value, name: &str, qty: u32) -> Vec<RemovedItem> {
    const COMPS: [&str; 5] = ["Chassis", "Neuroptics", "Systems", "Harness", "Wings"];
    let mut names = vec![name.to_string()];
    if let Some(base) = name.strip_suffix(" Blueprint") {
        if COMPS.iter().any(|c| base.ends_with(c)) {
            names.push(base.to_string());
        }
    }
    let mut out = Vec::new();
    for n in names {
        let Some(found) = find_in_list(data, "prime_parts", &n) else { continue };
        let before = data["counts"]["prime_parts"][&found].as_u64().unwrap_or(1) as u32;
        let after = before.saturating_sub(qty);
        if !data["counts"]["prime_parts"].is_object() {
            data["counts"]["prime_parts"] = serde_json::json!({});
        }
        if after == 0 {
            if let Some(m) = data["counts"]["prime_parts"].as_object_mut() {
                m.remove(&found);
            }
            if let Some(arr) = data["prime_parts"].as_array_mut() {
                arr.retain(|v| v.as_str() != Some(found.as_str()));
            }
        } else {
            data["counts"]["prime_parts"][&found] = serde_json::json!(after);
        }
        out.push(RemovedItem { scan_type: "prime_parts".into(), name: found, before, after });
    }
    out
}

/// "GYRE PRIME CHASSIS" -> "Gyre Prime Chassis"
fn title_case(s: &str) -> String {
    s.split_whitespace()
        .map(|w| {
            let mut c = w.chars();
            match c.next() {
                Some(f) => f.to_uppercase().collect::<String>() + &c.as_str().to_lowercase(),
                None => String::new(),
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

/// You started building `product` in the Foundry: remove the prime parts it uses.
/// Logged in the trade history as "Foundry" so it can be undone.
pub fn apply_build(product_raw: &str) -> Option<TradeRecord> {
    const COMPS: [&str; 5] = ["Chassis", "Neuroptics", "Systems", "Harness", "Wings"];
    let product = title_case(product_raw);
    if !product.contains(" Prime") {
        return None;
    }
    let mut data = read_inventory_value();
    let mut removed = Vec::new();
    let mut used: Vec<(String, u32)> = Vec::new();

    if COMPS.iter().any(|c| product.ends_with(c)) {
        // A warframe component uses its own blueprint.
        let bp = format!("{product} Blueprint");
        removed.extend(subtract_part(&mut data, &bp, 1));
        used.push((bp, 1));
    } else {
        // A whole warframe / weapon uses the main blueprint. Weapons also use
        // their parts (from the set recipe); a warframe's components were
        // already used when you built them.
        let bp = format!("{product} Blueprint");
        removed.extend(subtract_part(&mut data, &bp, 1));
        used.push((bp.clone(), 1));
        let sets: serde_json::Value = fs::read_to_string(data_path("set_components.json"))
            .ok()
            .and_then(|t| serde_json::from_str(&t).ok())
            .unwrap_or(serde_json::Value::Null);
        if let Some(parts) = sets[&product]["parts"].as_array() {
            let is_warframe = parts.iter().any(|p| {
                let n = p["name"].as_str().unwrap_or("");
                COMPS.iter().any(|c| n.ends_with(&format!("{c} Blueprint")))
            });
            if !is_warframe {
                for p in parts {
                    let n = p["name"].as_str().unwrap_or("");
                    if n.is_empty() || n == bp {
                        continue;
                    }
                    let q = p["qty"].as_u64().unwrap_or(1) as u32;
                    removed.extend(subtract_part(&mut data, n, q));
                    used.push((n.to_string(), q));
                }
            }
        }
    }

    if removed.is_empty() {
        log_to_file(&format!("[build] {product}: none of its parts were in your inventory"));
        return None;
    }
    if let Err(e) = write_inventory_value(&data) {
        log_to_file(&format!("[build] couldn't update inventory: {e}"));
        return None;
    }
    let now = utc_iso_now();
    let record = TradeRecord {
        id: format!("{now}-build-{product}"),
        at: now,
        buyer: "Foundry".into(),
        platinum: 0,
        items: used,
        removed,
        undone: false,
    };
    let mut list = read_trades();
    list.insert(0, record.clone());
    list.truncate(MAX_TRADES);
    write_trades(&list);
    log_to_file(&format!("[build] {product}: removed {} part(s)", record.removed.len()));
    Some(record)
}
