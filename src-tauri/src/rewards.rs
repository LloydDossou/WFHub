//! Adds the relic reward you end up with to your inventory automatically.
//!
//! Just before the countdown ends we take one screenshot and look for the card
//! with the bright "selected" frame. Clicking a card in the WFHub overlay
//! overrides that. If neither tells us, the overlay asks which one you took and
//! falls back to your own relic's reward ("local player gets reward ..." in
//! EE.log), which is what the game gives you when you don't pick.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use std::thread;
use std::time::Duration;

use image::{DynamicImage, GenericImageView};
use tauri::{AppHandle, Emitter, Manager};

use crate::{call_ocr_daemon, data_path, log_to_file, warframe_window};

static ACTIVE: AtomicBool = AtomicBool::new(false);
static GENERATION: AtomicU64 = AtomicU64::new(0);
/// Set when the game logs "ProjectionRewardChoice.lua: Got rewards": the
/// reward cards are on screen from then on.
pub static CARDS_SHOWN: AtomicBool = AtomicBool::new(false);
/// True while the reward screen is being read for the overlay.
pub static DETECTING: AtomicBool = AtomicBool::new(false);

/// Reward screen work in progress: other background jobs (price refresh)
/// wait so the screen reading gets the CPU.
pub fn busy() -> bool {
    DETECTING.load(Ordering::SeqCst)
}
/// Newest screenshot that showed a selected card, with when it was taken.
static LAST_FRAME: Mutex<Option<(std::time::Instant, DynamicImage)>> = Mutex::new(None);
static EARLY_FRAME: Mutex<Option<DynamicImage>> = Mutex::new(None);
static OWN_REWARD: Mutex<Option<String>> = Mutex::new(None);
static MANUAL_PICK: Mutex<Option<String>> = Mutex::new(None);

pub fn is_open() -> bool {
    ACTIVE.load(Ordering::SeqCst)
}

pub fn generation() -> u64 {
    GENERATION.load(Ordering::SeqCst)
}

/// Reward screen opened. We take two screenshots near the end of the countdown
/// (17.5 s and 19.1 s after the screen opens) to see which card is selected.
/// It used to grab the whole game window every 0.7 s, which made the game lag.
pub fn screen_opened() {
    *OWN_REWARD.lock().unwrap() = None;
    *MANUAL_PICK.lock().unwrap() = None;
    *LAST_FRAME.lock().unwrap() = None;
    *EARLY_FRAME.lock().unwrap() = None;
    let gen = GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
    CARDS_SHOWN.store(false, Ordering::SeqCst);
    ACTIVE.store(true, Ordering::SeqCst);
    // Warframe writes EE.log in bursts, so "countdown done" can reach us
    // seconds late (or after the screen closed early because everyone picked).
    // So don't time the screenshot off the log: look about once a second while
    // the screen is up and keep the newest picture that shows a selected card.
    thread::spawn(move || {
        let start = std::time::Instant::now();
        let mut saved = 0usize;
        while start.elapsed() < Duration::from_secs(35) {
            thread::sleep(Duration::from_millis(900));
            if GENERATION.load(Ordering::SeqCst) != gen || !ACTIVE.load(Ordering::SeqCst) {
                return;
            }
            if MANUAL_PICK.lock().unwrap().is_some() {
                return; // you already told us
            }
            let Ok(w) = warframe_window() else { continue };
            let Ok(img) = w.capture_image() else { continue };
            let img = DynamicImage::ImageRgba8(img);
            if selected_card_x_quiet(&img).is_some() {
                if saved < 2 {
                    save_debug_frame(&img, saved);
                    saved += 1;
                }
                // The screen may have closed while we were capturing: then
                // this picture belongs to nothing, drop it.
                if ACTIVE.load(Ordering::SeqCst) && GENERATION.load(Ordering::SeqCst) == gen {
                    *LAST_FRAME.lock().unwrap() = Some((std::time::Instant::now(), img));
                }
            }
        }
    });
}

/// Keep the last relic's two screenshots (small JPEGs in data/reward_debug) so
/// the selection detection can be checked against what WFHub actually saw.
fn save_debug_frame(img: &DynamicImage, i: usize) {
    let dir = data_path("reward_debug");
    let _ = std::fs::create_dir_all(&dir);
    let small = img.resize(1470, 1470, image::imageops::FilterType::Triangle).to_rgb8();
    let _ = small.save(dir.join(format!("frame_{i}.jpg")));
    let _ = std::fs::write(dir.join(format!("frame_{i}.txt")), format!("{}x{}", img.width(), img.height()));
}

/// "VoidProjections: local player gets reward /Lotus/.../QuassusPrimeBlade"
pub fn own_reward_line(line: &str) {
    if let Some(i) = line.find("local player gets reward ") {
        let path = line[i + "local player gets reward ".len()..].trim();
        if let Some(last) = path.rsplit('/').next() {
            *OWN_REWARD.lock().unwrap() = Some(last.to_string());
        }
    }
}

#[tauri::command]
pub fn set_reward_pick(name: String) -> Result<(), String> {
    *MANUAL_PICK.lock().unwrap() = Some(name);
    Ok(())
}

/// "QuassusPrimeBlade" -> matching prime part name, via prime_parts.json.
fn name_from_store_id(id: &str) -> Option<String> {
    let want: String = id.chars().filter(|c| c.is_ascii_alphanumeric()).collect::<String>().to_lowercase();
    let list: Vec<String> = std::fs::read_to_string(data_path("prime_parts.json"))
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default();
    list.into_iter().find(|n| {
        n.chars().filter(|c| c.is_ascii_alphanumeric()).collect::<String>().to_lowercase() == want
    })
}

/// Which reward card is selected: (card centre x, scale, vertical offset px).
///
/// Tuned on a real reward screen: the selected card has a white triangle in
/// its top-right corner (80% of that patch is > 200 brightness, 0-13% on the
/// other cards) and light frame lines left and right (~125-145 vs ~40-85).
/// Cards are 236 wide on a 241 pitch (at 1080p), centred, 1 to 4 of them, top
/// edge 316 px above the screen centre. A small vertical search absorbs a
/// title bar or other offset in the captured window.
fn selected_card_x_quiet(img: &DynamicImage) -> Option<(u32, f32, i32)> {
    selected_card_x_inner(img, false)
}

fn selected_card_x(img: &DynamicImage) -> Option<(u32, f32, i32)> {
    selected_card_x_inner(img, true)
}

fn selected_card_x_inner(img: &DynamicImage, log: bool) -> Option<(u32, f32, i32)> {
    let g = img.to_luma8();
    let (w, h) = g.dimensions();
    let (wf, hf) = (w as f32, h as f32);
    let s = if w * 9 > h * 16 { hf / 1080.0 } else { wf / 1920.0 };
    let pitch = 241.0 * s;
    let cw = 236.0 * s;
    let top = hf / 2.0 - 316.0 * s;
    let bot = hf / 2.0 - 81.0 * s;
    let px = |x: f32, y: f32| -> u8 {
        let x = x.max(0.0).min(wf - 1.0) as u32;
        let y = y.max(0.0).min(hf - 1.0) as u32;
        g.get_pixel(x, y).0[0]
    };
    let corner = |x1: f32, dy: f32| -> f32 {
        let (mut lit, mut all) = (0u32, 0u32);
        let mut y = top + dy + 3.0 * s;
        while y < top + dy + 19.0 * s {
            let mut x = x1 - 20.0 * s;
            while x < x1 - 4.0 * s {
                if px(x, y) > 200 { lit += 1; }
                all += 1;
                x += 1.0;
            }
            y += 1.0;
        }
        if all == 0 { 0.0 } else { lit as f32 / all as f32 }
    };
    // Brightest "line" near x: the median brightness of a column, best of ±7.
    let edge = |xc: f32, dy: f32| -> u8 {
        let (ya, yb) = (top + dy + 40.0 * s, bot + dy - 40.0 * s);
        let mut best = 0u8;
        let mut x = xc - 7.0 * s;
        while x <= xc + 7.0 * s {
            let mut col: Vec<u8> = Vec::new();
            let mut y = ya;
            while y < yb {
                col.push(px(x, y));
                y += 2.0;
            }
            if !col.is_empty() {
                col.sort_unstable();
                best = best.max(col[col.len() / 2]);
            }
            x += 1.0;
        }
        best
    };

    // (corner score, cx, dy, left edge, right edge)
    let mut cands: Vec<(f32, f32, f32, u8, u8)> = Vec::new();
    for n in 1..=4 {
        for i in 0..n {
            let x0 = wf / 2.0 - n as f32 * pitch / 2.0 + i as f32 * pitch + (pitch - cw) / 2.0;
            let x1 = x0 + cw;
            let mut best = (0.0f32, 0.0f32);
            let mut d = -24;
            while d <= 24 {
                let dy = d as f32 * s;
                let c = corner(x1, dy);
                if c > best.0 { best = (c, dy); }
                d += 3;
            }
            let (c, dy) = best;
            if c > 0.0 {
                cands.push((c, (x0 + x1) / 2.0, dy, edge(x0, dy), edge(x1, dy)));
            }
        }
    }
    cands.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));
    // Rank by corner first; frame lines must be clearly there too (art can
    // have white bits). Lines are thinner/dimmer in a 1x capture, so the bar
    // is lower than on the Retina screenshot (125-140 there, 40-85 elsewhere).
    let edges_ok = |c: &(f32, f32, f32, u8, u8)| c.3.min(c.4) >= 85 || (c.3.max(c.4) >= 100 && c.3.min(c.4) >= 70);
    let best = cands.iter().filter(|c| edges_ok(c)).copied().next();
    let first = cands.first().copied();
    let Some(top_c) = best else {
        if log {
            log_to_file(&format!(
                "[rewards] selection check ({w}x{h}): no selected card (best corner {:?})",
                first.map(|c| (format!("{:.2}", c.0), c.1 as i32, c.3, c.4))
            ));
        }
        return None;
    };
    // Runner-up at a different card position.
    let runner = cands
        .iter()
        .filter(|c| edges_ok(c) && (c.1 - top_c.1).abs() > pitch / 2.0)
        .map(|c| c.0)
        .next()
        .unwrap_or(0.0);
    if log {
        log_to_file(&format!(
            "[rewards] selection check ({w}x{h}): corner {:.2} at x={:.0} (edges {} / {}), next best {:.2}",
            top_c.0, top_c.1, top_c.3, top_c.4, runner
        ));
    }
    if top_c.0 >= 0.40 && runner < 0.30 {
        Some((top_c.1 as u32, s, top_c.2 as i32))
    } else {
        None
    }
}

/// Read the name under the selected card.
fn read_selected(app: &AppHandle, img: &DynamicImage) -> Option<String> {
    let (cx, s, dy) = selected_card_x(img)?;
    let (w, h) = img.dimensions();
    let top = (h as f32 / 2.0 - 129.0 * s + dy as f32).max(0.0) as u32;
    let bot = (h as f32 / 2.0 - 74.0 * s + dy as f32) as u32;
    let half = (115.0 * s) as u32;
    let left = cx.saturating_sub(half);
    let width = (half * 2).min(w - left);
    let crop = img.crop_imm(left, top, width, bot.saturating_sub(top).max(1));
    let path = "/tmp/wfhub_pick.png";
    crop.save(path).ok()?;
    let raw = call_ocr_daemon(path, app).ok()?;
    let v: serde_json::Value = serde_json::from_str(raw.trim()).ok()?;
    let name = v.pointer("/items/0/name")?.as_str()?.to_string();
    log_to_file(&format!("[rewards] selected card at x={cx} reads \"{name}\""));
    Some(name)
}

fn hide_overlay(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("overlay") {
        let _ = w.emit("hide-overlay", ());
        let _ = w.hide();
    }
}

fn add_reward(app: &AppHandle, name: &str, source: &str) {
    if name.to_lowercase().contains("forma") || !name.contains(" Prime") {
        log_to_file(&format!("[rewards] got {name} (not a prime part, not added)"));
        return;
    }
    match crate::inventory::add_one_prime_part(name) {
        Ok(stored) => {
            log_to_file(&format!("[rewards] added {stored} ({source})"));
            let _ = app.emit("reward-picked", serde_json::json!({ "name": stored, "source": source }));
            let _ = app.emit("inventory-changed", ());
        }
        Err(e) => log_to_file(&format!("[rewards] couldn't add {name}: {e}")),
    }
}

/// Countdown done: work out what you got and add it.
///
/// 1. You clicked a card in the overlay -> that one.
/// 2. The last screenshot shows which card was selected -> that one.
/// 3. Otherwise the overlay stays up and asks "Which one did you take?" for
///    12 s. No answer -> your own relic's reward (what the game gives you when
///    you don't pick), if it's a prime part.
pub fn screen_closing(app: &AppHandle) {
    ACTIVE.store(false, Ordering::SeqCst);
    let manual = MANUAL_PICK.lock().unwrap().take();
    // Only a picture from this reward screen counts: one left over from an
    // earlier relic (e.g. when the game's log delayed or skipped a line) is
    // ignored, otherwise the same pick would be added twice.
    let frame = LAST_FRAME
        .lock()
        .unwrap()
        .take()
        .filter(|(at, _)| at.elapsed() < Duration::from_secs(30))
        .map(|(_, img)| img);
    let own_id = OWN_REWARD.lock().unwrap().take();
    let own = own_id.as_deref().and_then(name_from_store_id);

    if let Some(m) = manual {
        hide_overlay(app);
        add_reward(app, &m, "overlay click");
        return;
    }
    let early = EARLY_FRAME.lock().unwrap().take();
    if frame.is_none() && early.is_none() {
        log_to_file("[rewards] no screenshot of the reward screen was taken");
    }
    let picked = frame
        .as_ref()
        .and_then(|f| read_selected(app, f))
        .or_else(|| early.as_ref().and_then(|f| read_selected(app, f)));
    if let Some(n) = picked {
        hide_overlay(app);
        add_reward(app, &n, "selected card");
        return;
    }

    // Not sure: the game gives you your own relic's reward when you don't
    // pick, so that's the best guess.
    hide_overlay(app);
    match own {
        Some(n) => add_reward(app, &n, "no selection seen, your relic's reward"),
        None => log_to_file(&format!(
            "[rewards] no selection seen and your own reward isn't a prime part ({:?}), nothing added",
            own_id
        )),
    }
}
