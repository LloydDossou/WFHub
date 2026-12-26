//! After a trade, take what you sold off your warframe.market listings.
//!
//! For every item you gave away we find your sell order for exactly that item
//! (by slug, not a fuzzy name match) and "close" that many units on
//! warframe.market (POST /v2/order/{id}/close). That counts them as sold and
//! lowers the quantity; at 0 the order disappears. If you traded a whole set
//! and you have a listing for the set, the set listing is closed instead of
//! the separate parts.

use std::collections::HashMap;
use std::sync::Mutex;

use serde::Serialize;

use crate::{data_path, http_client, log_to_file, read_wfmarket_auth_file};

#[derive(Serialize, Clone, Default)]
pub struct SyncResult {
    /// "Soma Prime Barrel ×1" lines for every listing that was lowered/removed.
    pub closed: Vec<String>,
    /// Items you traded that had no listing (nothing to do).
    pub not_listed: Vec<String>,
    pub error: Option<String>,
}

static ID_TO_SLUG: Mutex<Option<HashMap<String, String>>> = Mutex::new(None);

fn read_json(name: &str) -> serde_json::Value {
    std::fs::read_to_string(data_path(name))
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or(serde_json::Value::Null)
}

/// Game name -> market slug, via items_list.json (exact names, with the
/// usual Blueprint / rank-suffix differences tolerated).
fn slug_for(name: &str, by_name: &HashMap<String, String>) -> Option<String> {
    let mut n = name.trim().to_string();
    // "Arcane Energize (LEGENDARY RANK 5)" -> "Arcane Energize"
    if let Some(open) = n.rfind(" (") {
        if n.ends_with(')') {
            n.truncate(open);
        }
    }
    let lower = n.to_lowercase();
    let mut tries = vec![lower.clone(), format!("{lower} blueprint")];
    if let Some(base) = lower.strip_suffix(" blueprint") {
        tries.push(base.to_string());
    }
    tries.into_iter().find_map(|t| by_name.get(&t).cloned())
}

async fn auth_get(url: &str, jwt: &str) -> Result<serde_json::Value, String> {
    let resp = http_client()
        .get(url)
        .header("Accept", "application/json")
        .header("Authorization", format!("Bearer {jwt}"))
        .header("Platform", "pc")
        .header("Language", "en")
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let status = resp.status();
    let text = resp.text().await.map_err(|e| e.to_string())?;
    if !status.is_success() {
        return Err(format!("HTTP {status}: {}", &text[..text.len().min(200)]));
    }
    serde_json::from_str(&text).map_err(|e| e.to_string())
}

/// itemId -> slug for every market item. One request, then cached on disk.
async fn id_to_slug(ids: &[String], jwt: &str) -> HashMap<String, String> {
    let mut map = ID_TO_SLUG.lock().unwrap().clone().unwrap_or_else(|| {
        read_json("wfm_item_ids.json")
            .as_object()
            .map(|o| o.iter().filter_map(|(k, v)| Some((k.clone(), v.as_str()?.to_string()))).collect())
            .unwrap_or_default()
    });
    if ids.iter().any(|id| !map.contains_key(id)) {
        if let Ok(v) = auth_get("https://api.warframe.market/v2/items", jwt).await {
            if let Some(arr) = v["data"].as_array() {
                for it in arr {
                    if let (Some(id), Some(slug)) = (it["id"].as_str(), it["slug"].as_str()) {
                        map.insert(id.to_string(), slug.to_string());
                    }
                }
                let _ = std::fs::write(
                    data_path("wfm_item_ids.json"),
                    serde_json::to_string(&map).unwrap_or_default(),
                );
            }
        }
    }
    *ID_TO_SLUG.lock().unwrap() = Some(map.clone());
    map
}

struct MyOrder {
    id: String,
    slug: String,
    quantity: u32,
    visible: bool,
}

async fn close(id: &str, qty: u32) -> Result<(), String> {
    crate::wfmarket_close_order(id.to_string(), qty).await.map(|_| ())
}

pub async fn sync_after_trade(given: Vec<(String, u32)>) -> SyncResult {
    let mut out = SyncResult::default();
    let auth = read_wfmarket_auth_file();
    if auth.jwt.is_empty() {
        out.error = Some("not logged in to warframe.market".into());
        return out;
    }

    // Traded items as slug -> quantity.
    let items = read_json("items_list.json");
    let mut by_name: HashMap<String, String> = HashMap::new();
    let mut slug_name: HashMap<String, String> = HashMap::new();
    if let Some(arr) = items.as_array() {
        for it in arr {
            if let (Some(n), Some(s)) = (it["name"].as_str(), it["slug"].as_str()) {
                by_name.insert(n.to_lowercase(), s.to_string());
                slug_name.insert(s.to_string(), n.to_string());
            }
        }
    }
    let mut traded: HashMap<String, u32> = HashMap::new();
    for (name, qty) in &given {
        match slug_for(name, &by_name) {
            Some(slug) => *traded.entry(slug).or_insert(0) += (*qty).max(1),
            None => out.not_listed.push(format!("{name} (unknown item)")),
        }
    }
    if traded.is_empty() {
        return out;
    }

    // Your sell orders.
    let v = match auth_get("https://api.warframe.market/v2/orders/my", &auth.jwt).await {
        Ok(v) => v,
        Err(e) => {
            out.error = Some(e);
            return out;
        }
    };
    let raw: Vec<serde_json::Value> = v["data"].as_array().cloned().unwrap_or_default();
    let ids: Vec<String> = raw.iter().filter_map(|o| o["itemId"].as_str().map(String::from)).collect();
    let id_map = id_to_slug(&ids, &auth.jwt).await;
    let mut orders: Vec<MyOrder> = raw
        .iter()
        .filter(|o| o["type"].as_str() == Some("sell"))
        .filter_map(|o| {
            let slug = o["item"]["slug"]
                .as_str()
                .map(String::from)
                .or_else(|| id_map.get(o["itemId"].as_str()?).cloned())?;
            Some(MyOrder {
                id: o["id"].as_str()?.to_string(),
                slug,
                quantity: o["quantity"].as_u64().unwrap_or(1) as u32,
                visible: o["visible"].as_bool().unwrap_or(true),
            })
        })
        .collect();
    // Visible listings first (those are the ones buyers keep messaging about).
    orders.sort_by_key(|o| !o.visible);

    let name_of = |slug: &str| slug_name.get(slug).cloned().unwrap_or_else(|| slug.replace('_', " "));

    // Whole sets traded + a set listing -> close the set listing.
    let sets = read_json("set_components.json");
    if let Some(obj) = sets.as_object() {
        for def in obj.values() {
            let Some(set_slug) = def["set_slug"].as_str() else { continue };
            let Some(parts) = def["parts"].as_array() else { continue };
            if parts.is_empty() || !orders.iter().any(|o| o.slug == set_slug) {
                continue;
            }
            let n_sets = parts
                .iter()
                .map(|p| {
                    let need = p["qty"].as_u64().unwrap_or(1).max(1) as u32;
                    traded.get(p["slug"].as_str().unwrap_or("")).copied().unwrap_or(0) / need
                })
                .min()
                .unwrap_or(0);
            if n_sets == 0 {
                continue;
            }
            for p in parts {
                let need = p["qty"].as_u64().unwrap_or(1).max(1) as u32;
                if let Some(q) = traded.get_mut(p["slug"].as_str().unwrap_or("")) {
                    *q = q.saturating_sub(need * n_sets);
                }
            }
            *traded.entry(set_slug.to_string()).or_insert(0) += n_sets;
        }
    }

    for (slug, mut qty) in traded {
        if qty == 0 {
            continue;
        }
        let mut found = false;
        for o in orders.iter_mut().filter(|o| o.slug == slug && o.quantity > 0) {
            if qty == 0 {
                break;
            }
            found = true;
            let n = qty.min(o.quantity);
            match close(&o.id, n).await {
                Ok(()) => {
                    o.quantity -= n;
                    qty -= n;
                    let left = if o.quantity == 0 { "listing removed".to_string() } else { format!("{} left", o.quantity) };
                    log_to_file(&format!("[market] closed {n}× {slug} ({left})"));
                    out.closed.push(format!("{} ×{n} ({left})", name_of(&slug)));
                }
                Err(e) => {
                    log_to_file(&format!("[market] couldn't close {slug}: {e}"));
                    out.error = Some(format!("{}: {e}", name_of(&slug)));
                    break;
                }
            }
        }
        if !found {
            out.not_listed.push(name_of(&slug));
        }
    }
    out
}
