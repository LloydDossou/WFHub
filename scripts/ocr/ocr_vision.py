#!/usr/bin/env python3
"""
Apple Vision OCR for Warframe reward screen.
Reads prefilter.png, splits into 4 parts, OCRs each via Vision Framework,
then fuzzy-matches against prices.json.

Usage:
  python3 ocr_vision.py [path/to/prefilter.png]   # single-shot
  python3 ocr_vision.py --daemon                   # daemon mode: reads paths from stdin, writes JSON to stdout
"""

import datetime as dt
import importlib
import json
import os
import subprocess
import sys
from pathlib import Path
from typing import Optional


def _ensure(package, import_name=None):
    import_name = import_name or package
    try:
        importlib.import_module(import_name)
    except ImportError:
        print(f"Installing {package}...")
        subprocess.check_call(
            [sys.executable, "-m", "pip", "install", package, "--break-system-packages"],
            stdout=subprocess.DEVNULL,
        )


_ensure("pyobjc-framework-Vision", "Vision")
_ensure("pyobjc-framework-Quartz", "Quartz")
_ensure("Pillow", "PIL")
_ensure("numpy")

import numpy as np  # noqa: E402
import Quartz  # noqa: E402
import Vision  # noqa: E402
from PIL import Image  # noqa: E402


def _pil_to_cgimage(img: Image.Image):
    img = img.convert("RGB")
    width, height = img.size
    raw = img.tobytes()
    provider = Quartz.CGDataProviderCreateWithData(None, raw, len(raw), None)
    color_space = Quartz.CGColorSpaceCreateDeviceRGB()
    return Quartz.CGImageCreate(
        width,
        height,
        8,
        24,
        width * 3,
        color_space,
        Quartz.kCGBitmapByteOrderDefault | Quartz.kCGImageAlphaNone,
        provider,
        None,
        False,
        Quartz.kCGRenderingIntentDefault,
    )


def vision_ocr(img: Image.Image) -> list[str]:
    cg_image = _pil_to_cgimage(img)
    handler = Vision.VNImageRequestHandler.alloc().initWithCGImage_options_(cg_image, {})
    request = Vision.VNRecognizeTextRequest.alloc().init()
    request.setRecognitionLevel_(0)
    request.setUsesLanguageCorrection_(True)
    handler.performRequests_error_([request], None)

    texts = []
    for observation in request.results() or []:
        candidates = observation.topCandidates_(1)
        if candidates:
            texts.append(str(candidates[0].string()))
    return texts


def _normalize(text: str) -> str:
    return "".join(char for char in text if char.isascii() and char.isalpha())


def _levenshtein(a: str, b: str) -> int:
    if len(a) < len(b):
        a, b = b, a
    if not b:
        return len(a)

    previous = list(range(len(b) + 1))
    for left in a:
        current = [previous[0] + 1]
        for index, right in enumerate(b):
            current.append(
                min(current[index] + 1, previous[index + 1] + 1, previous[index] + (left != right))
            )
        previous = current
    return previous[-1]


def find_item(needle: str, prices: list) -> Optional[tuple]:
    needle_norm = _normalize(needle)
    if not needle_norm:
        return None

    best = min(
        (price for price in prices if not price["name"].endswith(" Set")),
        key=lambda price: _levenshtein(price["name"].replace(" ", ""), needle_norm),
        default=None,
    )
    if best is None:
        return None

    stripped = best["name"].replace(" ", "")
    distance = _levenshtein(stripped, needle_norm)
    threshold = len(stripped) // 3
    if distance <= threshold:
        return best["name"], float(best.get("custom_avg", 0))
    return None


def _find_file(*candidates: str) -> Optional[str]:
    for path in candidates:
        if os.path.exists(path):
            return path
    return None


def _resolve_prices_path(script_path: Path) -> Optional[str]:
    env_path = os.environ.get("WFHUB_PRICES_PATH")
    candidates: list[Path] = []

    if env_path:
        candidates.append(Path(env_path).expanduser())

    # Current repo layout: WFHub/scripts/ocr/ocr_vision.py -> WFHub/data/prices.json
    candidates.append(script_path.parents[2] / "data" / "prices.json")
    # Additional local fallbacks around scripts/
    candidates.append(script_path.parents[1] / "data" / "prices.json")
    candidates.append(script_path.parent / "data" / "prices.json")
    candidates.append(script_path.parent / "prices.json")
    candidates.append(script_path.parent / "wfinfo-ng" / "prices.json")
    candidates.append(Path.home() / "prices.json")

    for candidate in candidates:
        if candidate.exists():
            return str(candidate)
    return None


def vision_ocr_boxes(img: Image.Image) -> list[dict]:
    """Text lines with their boxes in pixels (top-left origin)."""
    cg_image = _pil_to_cgimage(img)
    width, height = img.size
    handler = Vision.VNImageRequestHandler.alloc().initWithCGImage_options_(cg_image, {})
    request = Vision.VNRecognizeTextRequest.alloc().init()
    request.setRecognitionLevel_(0)
    request.setUsesLanguageCorrection_(False)
    handler.performRequests_error_([request], None)
    out = []
    for observation in request.results() or []:
        candidates = observation.topCandidates_(1)
        if not candidates:
            continue
        bb = observation.boundingBox()
        x0 = bb.origin.x * width
        x1 = (bb.origin.x + bb.size.width) * width
        y0 = (1.0 - (bb.origin.y + bb.size.height)) * height
        out.append({"text": str(candidates[0].string()).strip(), "cx": (x0 + x1) / 2, "y": y0, "x0": x0, "x1": x1})
    return out


def _match_with_distance(needle: str, prices: list):
    """Best price entry and how far off it is (0 = exact), or None."""
    needle_norm = _normalize(needle)
    if len(needle_norm) < 4:
        return None
    best, best_d = None, 10**9
    for price in prices:
        name = price["name"]
        if name.endswith(" Set"):
            continue
        d = _levenshtein(name.replace(" ", ""), needle_norm)
        if d < best_d:
            best, best_d = price, d
    if best is None:
        return None
    stripped = best["name"].replace(" ", "")
    if best_d > len(stripped) // 3:
        return None
    return best["name"], float(best.get("custom_avg", 0)), best_d / max(1, len(stripped))


def _split_merged(text: str, prices: list) -> Optional[list]:
    """'A Prime Blueprint B Prime Blade' -> ['A Prime Blueprint', 'B Prime Blade']
    when both halves are real item names (up to 3 names in one line)."""
    words = text.split()
    best = None
    for i in range(1, len(words)):
        left, right = " ".join(words[:i]), " ".join(words[i:])
        ml = _match_with_distance(left, prices) if "forma" not in left.lower() else ("Forma Blueprint", 0.0, 0)
        if not ml:
            continue
        mr = _match_with_distance(right, prices) if "forma" not in right.lower() else ("Forma Blueprint", 0.0, 0)
        if mr:
            cand = ([left, right], ml[2] + mr[2])
        else:
            rest = _split_merged(right, prices) if len(words) - i >= 4 else None
            if not rest:
                continue
            cand = ([left] + rest, ml[2] + 1)
        if best is None or cand[1] < best[1]:
            best = cand
    return best[0] if best else None


def process_image(image_path: str, prices: list) -> Optional[dict]:
    """
    Read the reward names. OCR the whole strip once, group the text lines into
    cards by their horizontal position (names are centred under each card, long
    names wrap onto a second line), then match each card's text.

    The old approach cut the strip into 4 equal slices; when the slices didn't
    line up with the cards, names got cut in half ("ne Stock", "Gyre Pri").
    """
    image = Image.open(image_path)
    width, height = image.size
    print(f"[ocr] {image_path} {width}x{height}", file=sys.stderr)

    lines = [
        b for b in vision_ocr_boxes(image)
        if len(_normalize(b["text"])) >= 3 and "owned" not in b["text"].lower()
    ]
    print(f"[ocr] lines: {[(round(b['cx']), b['text']) for b in lines]}", file=sys.stderr)
    if not lines:
        return None

    # The strip is 4 card widths wide. Two neighbouring names on the same
    # baseline can come back as ONE line ("Perigale Prime Blueprint Dual Zoren
    # Prime Blade"); split those back into one line per card.
    pitch = width / 4.0
    split_lines = []
    for b in lines:
        bw = b.get("x1", b["cx"]) - b.get("x0", b["cx"])
        parts = _split_merged(b["text"], prices) if bw > pitch * 0.95 else None
        if not parts:
            split_lines.append(b)
            continue
        total = sum(len(t) for t in parts) + len(parts) - 1
        pos = 0
        for t in parts:
            frac_mid = (pos + len(t) / 2.0) / max(1, total)
            nb = dict(b)
            nb["text"] = t
            nb["cx"] = b["x0"] + bw * frac_mid
            split_lines.append(nb)
            pos += len(t) + 1
        print(f"[ocr] split merged line {b['text']!r} -> {parts}", file=sys.stderr)
    lines = split_lines

    # Group by centre x. Cards are ~25% of the strip apart; lines of one card
    # are centred on the same x.
    gap = max(40.0, width * 0.08)
    lines.sort(key=lambda b: b["cx"])
    clusters: list[list[dict]] = []
    for b in lines:
        if clusters and b["cx"] - clusters[-1][-1]["cx"] <= gap:
            clusters[-1].append(b)
        else:
            clusters.append([b])

    results = []
    for cluster in clusters:
        cluster.sort(key=lambda b: b["y"])
        texts = [b["text"] for b in cluster]
        tries = [" ".join(texts)] + texts + [f"{a} {b}" for a, b in zip(texts, texts[1:])]
        best = None
        for t in tries:
            if "forma" in t.lower():
                best = ("Forma Blueprint", 0.0, 0.0)
                break
            m = _match_with_distance(t, prices)
            if m and (best is None or m[2] < best[2]):
                best = m
        combined = " ".join(texts)
        if best:
            results.append((combined, best[0], best[1]))
            print(f'[ocr] card "{combined}" -> {best[0]} ({best[1]:.1f}p)', file=sys.stderr)
        elif len(_normalize(combined)) >= 6:
            results.append((combined, None, 0.0))
            print(f'[ocr] card "{combined}" -> no match', file=sys.stderr)

    if not results:
        return None
    best_value = max((r[2] for r in results), default=0.0)
    items = []
    for text, name, plat in results[:4]:
        items.append({
            "name": name or text,
            "platinum": float(plat),
            "is_best": best_value > 0 and plat == best_value,
        })
    return {"timestamp": dt.datetime.now().isoformat(), "items": items}


def main():
    script_path = Path(__file__).resolve()
    project = str(script_path.parent)
    legacy_project = os.path.join(project, "wfinfo-ng")
    home = os.path.expanduser("~")

    if len(sys.argv) > 1:
        image_path = sys.argv[1]
        if not os.path.exists(image_path):
            sys.exit(f"Image not found: {image_path}")
    else:
        image_path = _find_file(
            "/tmp/wfinfo_prefilter.png",
            os.path.join(project, "prefilter.png"),
            os.path.join(legacy_project, "prefilter.png"),
            os.path.join(home, "prefilter.png"),
        )
        if image_path is None:
            sys.exit(
                "prefilter.png not found. Run the WFHub reward detection first or pass the path as an argument."
            )

    prices_path = _resolve_prices_path(script_path)
    if prices_path is None:
        sys.exit(
            "prices.json not found. Expected WFHub/data/prices.json (or set WFHUB_PRICES_PATH)."
        )

    print(f"Image : {image_path}")
    print(f"Prices: {prices_path}")

    with open(prices_path) as handle:
        prices = json.load(handle)
    if not isinstance(prices, list):
        print(f"ERROR: prices.json is invalid (got {type(prices).__name__}, expected list). Run ./update_prices.sh to refresh.")
        sys.exit(1)

    payload = process_image(image_path, prices)
    print("=" * 60)

    if payload:
        with open("/tmp/wfhub_reward.json", "w") as handle:
            json.dump(payload, handle)


def daemon_mode():
    script_path = Path(__file__).resolve()
    prices_path = _resolve_prices_path(script_path)
    if prices_path is None:
        print(json.dumps({"items": [], "error": "prices.json not found"}), flush=True)
        sys.exit(1)

    with open(prices_path) as f:
        prices = json.load(f)
    if not isinstance(prices, list):
        print(json.dumps({"items": [], "error": "prices.json invalid"}), flush=True)
        sys.exit(1)

    print("READY", flush=True)

    for line in sys.stdin:
        image_path = line.strip()
        if not image_path:
            continue
        try:
            payload = process_image(image_path, prices)
            result = payload if payload else {"items": []}
            print(json.dumps(result), flush=True)
        except Exception as e:
            print(json.dumps({"items": [], "error": str(e)}), flush=True)


if __name__ == "__main__":
    if "--daemon" in sys.argv:
        daemon_mode()
    else:
        main()
