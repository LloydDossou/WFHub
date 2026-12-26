#!/usr/bin/env python3
"""
Builds data/set_components.json: which parts each prime set needs, and how many.

Some sets need two of the same part (several dual weapons), so counting a set as
complete just because you own one of each part name is wrong. This file fixes that.

Output:
{
  "Akarius Prime": {
    "set_name": "Akarius Prime Set",
    "set_slug": "akarius_prime_set",
    "parts": [{"name": "Akarius Prime Barrel", "slug": "...", "qty": 1, "ducats": 45}, ...]
  },
  ...
}

Sets already in the file are skipped (they don't change). Pass --full to redo all.
Usage: python3 scripts/data/build_set_components.py [--full]
"""
import json
import os
import pathlib
import sys
import time
import urllib.error
import urllib.request

ROOT = pathlib.Path(__file__).resolve().parent.parent.parent
DATA = pathlib.Path(os.environ.get("WFHUB_DATA_DIR", ROOT / "data"))
OUT = DATA / "set_components.json"
DELAY = 0.35  # warframe.market allows ~3 requests per second
HEADERS = {
    "Accept": "application/json",
    "User-Agent": "Mozilla/5.0 (WFHub)",
    "Platform": "pc",
    "Language": "en",
}


def get_json(url: str):
    for attempt in range(4):
        req = urllib.request.Request(url, headers=HEADERS)
        try:
            with urllib.request.urlopen(req, timeout=20) as resp:
                return json.loads(resp.read().decode("utf-8", errors="replace"))
        except urllib.error.HTTPError as e:
            if e.code == 429:
                time.sleep(2 + attempt * 2)
                continue
            if e.code == 404:
                return None
            raise
        except (urllib.error.URLError, TimeoutError):
            time.sleep(1 + attempt)
    return None


def parse_v2(data) -> list[dict] | None:
    if not isinstance(data, dict):
        return None
    d = data.get("data")
    items = d.get("items") if isinstance(d, dict) else d if isinstance(d, list) else None
    if not isinstance(items, list) or not items:
        return None
    parts = []
    for it in items:
        if it.get("setRoot"):
            continue
        name = (((it.get("i18n") or {}).get("en") or {}).get("name") or "").strip()
        if not name:
            continue
        parts.append({
            "name": name,
            "slug": it.get("slug", ""),
            "qty": int(it.get("quantityInSet") or 1),
            "ducats": it.get("ducats") or 0,
        })
    return parts or None


def parse_v1(data) -> list[dict] | None:
    try:
        items = data["payload"]["item"]["items_in_set"]
    except (KeyError, TypeError):
        return None
    parts = []
    for it in items:
        if it.get("set_root"):
            continue
        name = ((it.get("en") or {}).get("item_name") or "").strip()
        if not name:
            continue
        parts.append({
            "name": name,
            "slug": it.get("url_name", ""),
            "qty": int(it.get("quantity_for_set") or 1),
            "ducats": it.get("ducats") or 0,
        })
    return parts or None


def main():
    full = "--full" in sys.argv
    items = json.loads((DATA / "items_list.json").read_text())
    sets = [
        (it["name"], it["slug"])
        for it in items
        if isinstance(it, dict)
        and it.get("name", "").endswith(" Set")
        and " Prime" in it.get("name", "")
    ]
    sets.sort()

    existing = {}
    if OUT.exists() and not full:
        try:
            existing = json.loads(OUT.read_text())
        except json.JSONDecodeError:
            existing = {}

    result = dict(existing)
    todo = [(n, s) for n, s in sets if n[: -len(" Set")] not in existing]
    print(f"{len(sets)} prime sets, {len(todo)} to download", flush=True)

    failed = 0
    for i, (set_name, slug) in enumerate(todo, 1):
        parts = parse_v2(get_json(f"https://api.warframe.market/v2/item/{slug}/set"))
        if parts is None:
            time.sleep(DELAY)
            parts = parse_v1(get_json(f"https://api.warframe.market/v1/items/{slug}"))
        if parts is None:
            failed += 1
            print(f"  skip {set_name}: no set data", file=sys.stderr, flush=True)
        else:
            result[set_name[: -len(" Set")]] = {
                "set_name": set_name,
                "set_slug": slug,
                "parts": sorted(parts, key=lambda p: p["name"]),
            }
        if i % 20 == 0:
            OUT.write_text(json.dumps(result, indent=1, ensure_ascii=False, sort_keys=True))
            print(f"  {i}/{len(todo)}", flush=True)
        time.sleep(DELAY)

    OUT.write_text(json.dumps(result, indent=1, ensure_ascii=False, sort_keys=True))
    multi = sum(1 for v in result.values() if any(p["qty"] > 1 for p in v["parts"]))
    print(f"Wrote {len(result)} sets ({multi} need 2+ of a part, {failed} failed) -> {OUT}")


if __name__ == "__main__":
    main()
