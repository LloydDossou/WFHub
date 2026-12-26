#!/usr/bin/env python3
"""
Apple Vision OCR for Warframe inventory (mods or arcanes).

Usage: /usr/bin/python3 inventory_ocr.py <screenshot_path> <scan_type>
  scan_type: "mods" | "arcanes"

Output (stdout): {"items": ["Serration", ...]}
"""

import importlib
import json
import re
import os
import subprocess
import sys
from typing import Optional


def _ensure(package, import_name=None):
    import_name = import_name or package
    try:
        importlib.import_module(import_name)
    except ImportError:
        print(f"Installing {package}...", file=sys.stderr)
        subprocess.check_call(
            [sys.executable, "-m", "pip", "install", package, "--break-system-packages"],
            stdout=subprocess.DEVNULL,
        )


_ensure("pyobjc-framework-Vision", "Vision")
_ensure("pyobjc-framework-Quartz", "Quartz")
_ensure("Pillow", "PIL")
_ensure("numpy")

import numpy as np  # noqa: E402
import Quartz      # noqa: E402
import Vision      # noqa: E402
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
    request.setRecognitionLevel_(0)  # accurate
    request.setUsesLanguageCorrection_(True)
    handler.performRequests_error_([request], None)

    texts = []
    for observation in request.results() or []:
        candidates = observation.topCandidates_(1)
        if candidates:
            texts.append(str(candidates[0].string()))
    return texts


def vision_ocr_boxes(img: Image.Image, correction: bool = True) -> list[dict]:
    """Like vision_ocr, but keeps each line's box in pixels (top-left origin)."""
    cg_image = _pil_to_cgimage(img)
    width, height = img.size
    handler = Vision.VNImageRequestHandler.alloc().initWithCGImage_options_(cg_image, {})
    request = Vision.VNRecognizeTextRequest.alloc().init()
    request.setRecognitionLevel_(0)  # accurate
    request.setUsesLanguageCorrection_(correction)
    if not correction:
        try:
            request.setMinimumTextHeight_(0.0)
        except Exception:
            pass
    handler.performRequests_error_([request], None)

    out = []
    for observation in request.results() or []:
        candidates = observation.topCandidates_(1)
        if not candidates:
            continue
        bb = observation.boundingBox()  # normalized, bottom-left origin
        x0 = bb.origin.x * width
        x1 = (bb.origin.x + bb.size.width) * width
        y0 = (1.0 - (bb.origin.y + bb.size.height)) * height
        y1 = (1.0 - bb.origin.y) * height
        out.append({
            "text": str(candidates[0].string()),
            "x0": x0, "x1": x1, "y0": y0, "y1": y1,
            "cx": (x0 + x1) / 2, "cy": (y0 + y1) / 2,
        })
    return out


# Stack-count badge on an inventory card. In game it's a check-mark icon plus a
# number ("✓2"); OCR may read the icon as a symbol or a look-alike letter, so
# accept "2", "x2", "2x", "✓2", "© 2", "@2", "O2", "Q 2"...
_COUNT_RE = re.compile(r"^[^\w]{0,3}\s*(?:[©@ØOoQ]\s*)?[xX×]?\s*(\d{1,4})\s*[xX×]?\s*$")
# Max distance (px at 1080p) between the badge and the top of the card name.
_COUNT_MAX_GAP = 260
# Max horizontal offset between badge centre and name centre (same card).
_COUNT_MAX_DX = 115


def _union(boxes: list[dict]) -> dict:
    x0 = min(b["x0"] for b in boxes)
    x1 = max(b["x1"] for b in boxes)
    y0 = min(b["y0"] for b in boxes)
    y1 = max(b["y1"] for b in boxes)
    return {"x0": x0, "x1": x1, "y0": y0, "y1": y1, "cx": (x0 + x1) / 2, "cy": (y0 + y1) / 2}


def find_counts(name_boxes: list[tuple[str, dict]], numbers: list[tuple[int, dict]]) -> dict[str, int]:
    """Pair each matched card name with the nearest count badge above it.

    A badge belongs to a card when it sits above the name, within the card's
    width, and no other card name lies between them (otherwise it belongs to
    the card in the row above).
    """
    result: dict[str, int] = {}
    for name, nb in name_boxes:
        best = None
        best_gap = float("inf")
        for value, num in numbers:
            if num["cy"] >= nb["y0"]:
                continue
            gap = nb["y0"] - num["y1"]
            if gap < -4 or gap > _COUNT_MAX_GAP:
                continue
            if abs(num["cx"] - nb["cx"]) > _COUNT_MAX_DX:
                continue
            blocked = False
            for other_name, ob in name_boxes:
                if ob is nb:
                    continue
                if abs(ob["cx"] - nb["cx"]) <= _COUNT_MAX_DX and num["cy"] < ob["cy"] < nb["y0"]:
                    blocked = True
                    break
            if blocked:
                continue
            if gap < best_gap:
                best_gap = gap
                best = value
        if best is not None and best >= 2:
            result[name] = max(result.get(name, 1), best)
    return result


def diamond_rank(gray, box, W, H):
    """Rank of an arcane card from the lit diamonds under its name.

    Lit diamonds are bright (~150), unlit ones are dim outlines (~40).
    Returns None when the row of diamonds can't be found.
    """
    sx, sy = W / 1920.0, H / 1080.0
    x0 = int(max(0, box["cx"] - 82 * sx)); x1 = int(min(W, box["cx"] + 82 * sx))
    y0 = int(box["y1"] + 3 * sy); y1 = int(min(H, box["y1"] + 34 * sy))
    if x1 - x0 < 20 or y1 - y0 < 5:
        return None
    px = gray.load()
    width = x1 - x0
    rows = []
    for y in range(y0, y1):
        on = sum(1 for x in range(x0, x1) if px[x, y] >= 22)
        if on < 0.6 * width:          # skip the card's bottom edge / plain rows
            rows.append(y)
    if not rows:
        return None
    cols = [max(px[x, y] for y in rows) for x in range(x0, x1)]
    runs, cur = [], []
    for v in cols + [0, 0]:
        if v >= 22:
            cur.append(v)
        elif cur:
            runs.append(cur); cur = []
    min_w = max(4, int(6 * sx))
    diamonds = [r for r in runs if len(r) >= min_w]
    if not (3 <= len(diamonds) <= 6):
        return None
    lit = sum(1 for r in diamonds if sorted(r)[(len(r) * 3) // 4] >= 85)
    return min(lit, 5)


def vision_ocr_plain(img: Image.Image) -> list[str]:
    """OCR for tiny crops: no language correction (it turns "x2" into words)."""
    cg_image = _pil_to_cgimage(img)
    handler = Vision.VNImageRequestHandler.alloc().initWithCGImage_options_(cg_image, {})
    request = Vision.VNRecognizeTextRequest.alloc().init()
    request.setRecognitionLevel_(0)
    request.setUsesLanguageCorrection_(False)
    try:
        request.setMinimumTextHeight_(0.0)
    except Exception:
        pass
    handler.performRequests_error_([request], None)
    out = []
    for observation in request.results() or []:
        candidates = observation.topCandidates_(1)
        if candidates:
            out.append(str(candidates[0].string()))
    return out


_BADGE_TEXT_RE = re.compile(r"[xX×]\s*(\d{1,4})|^\D{0,2}(\d{1,4})\D{0,1}$")


def badge_from_crop(image: Image.Image, box: dict) -> Optional[int]:
    """Read the "x2" stack badge in the top left corner of a card.

    The badge sits about 70-115 px (at 1080p) above the top of the name and
    20-95 px left of its centre. Zoom that corner in and OCR only it.
    """
    W, H = image.size
    sx, sy = W / 1920.0, H / 1080.0
    x0 = int(max(0, box["cx"] - 100 * sx)); x1 = int(max(0, box["cx"] - 15 * sx))
    y0 = int(max(0, box["y0"] - 125 * sy)); y1 = int(max(0, box["y0"] - 40 * sy))
    if x1 - x0 < 10 or y1 - y0 < 10:
        return None
    crop = image.crop((x0, y0, x1, y1)).convert("L")
    crop = crop.resize((crop.width * 4, crop.height * 4), Image.LANCZOS)
    # Light text on a dark card: invert so it's dark text on light, like paper.
    crop = crop.point(lambda v: 255 - v)
    best = None
    for text in vision_ocr_plain(crop.convert("RGB")):
        m = _BADGE_TEXT_RE.search(text.strip())
        if m:
            n = int(m.group(1) or m.group(2))
            if 2 <= n <= 999:
                best = max(best or 0, n)
    return best



_BADGE_RE = re.compile(r"^[^\w]{0,3}\s*(?:[©@ØOoQ]\s*)?[xX×]?\s*(\d{1,4})\s*[xX×]?\s*$")


def _badge_value(text: str):
    """'02' / 'O3' / '✓4' / '4' -> count. The check mark is read as 0/O/@."""
    t = text.strip()
    m = _BADGE_RE.match(t)
    if not m:
        return None
    digits = m.group(1)
    # The check mark in front of the number often comes out as a leading 0.
    if len(digits) >= 2 and digits[0] == "0":
        digits = digits[1:]
    try:
        n = int(digits)
    except ValueError:
        return None
    return n if 1 <= n <= 9999 else None


def group_card_names(boxes, W, H):
    """Group OCR lines that belong to the same card name (centred, stacked)."""
    s = H / 1080.0
    lines = [b for b in boxes
             if b["cx"] < 0.70 * W and 0.20 * H < b["cy"] < 0.97 * H
             and any(c.isalpha() for c in b["text"])
             and _badge_value(b["text"]) is None]
    n = len(lines)
    parent = list(range(n))

    def find(i):
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    def union(i, j):
        a, b = find(i), find(j)
        if a != b:
            parent[a] = b

    for i in range(n):
        a = lines[i]
        for j in range(i + 1, n):
            b = lines[j]
            # Same text line split in two boxes.
            if abs(a["cy"] - b["cy"]) < 8 * s:
                gap = max(a["x0"], b["x0"]) - min(a["x1"], b["x1"])
                span = max(a["x1"], b["x1"]) - min(a["x0"], b["x0"])
                # Neighbouring cards' names can be only ~20 px apart, so only
                # join pieces that are close AND still fit on one card.
                if gap < 12 * s and span <= 172 * s:
                    union(i, j)
                continue
            # Stacked lines of the same name: overlapping, centred, close.
            top, bot = (a, b) if a["cy"] < b["cy"] else (b, a)
            vgap = bot["y0"] - top["y1"]
            overlap = min(a["x1"], b["x1"]) - max(a["x0"], b["x0"])
            shorter = min(a["x1"] - a["x0"], b["x1"] - b["x0"])
            if -8 * s <= vgap <= 14 * s and overlap >= 0.5 * shorter and abs(a["cx"] - b["cx"]) < 30 * s:
                union(i, j)

    groups = {}
    for i in range(n):
        groups.setdefault(find(i), []).append(lines[i])
    out = []
    for g in groups.values():
        g.sort(key=lambda b: (round(b["cy"] / (8 * s)), b["x0"]))
        x0 = min(b["x0"] for b in g); x1 = max(b["x1"] for b in g)
        y0 = min(b["y0"] for b in g); y1 = max(b["y1"] for b in g)
        out.append({"lines": [b["text"].strip() for b in g],
                    "x0": x0, "x1": x1, "y0": y0, "y1": y1,
                    "cx": (x0 + x1) / 2, "cy": (y0 + y1) / 2})
    return out


def match_group(lines, match):
    """Best item name for a group of lines (full text first)."""
    tries = [" ".join(lines)]
    if len(lines) >= 2:
        tries += [" ".join(lines[1:]), " ".join(lines[:-1])]
    for t in tries:
        name = match(t)
        if name:
            return name
    return None


def parse_prime_frame(boxes, W, H, match, grid_top_frac=0.225):
    """Return [(name, badge or None, badge_area_visible)] for every card."""
    s = H / 1080.0
    badges = []
    for b in boxes:
        if b["cx"] > 0.70 * W or b["cy"] < grid_top_frac * H:
            continue
        v = _badge_value(b["text"])
        if v is not None and (b["y1"] - b["y0"]) < 40 * s:
            badges.append((v, b))
    cards = []
    for g in group_card_names(boxes, W, H):
        name = match_group(g["lines"], match)
        if name:
            cards.append((name, g))
    # Badge sits in the card's top-left corner: ~75 px left of the name's
    # centre and ~155 px above the bottom of the name.
    claims = {}
    for bi, (v, b) in enumerate(badges):
        best, best_d = None, None
        for ci, (name, g) in enumerate(cards):
            dx = g["cx"] - b["x0"]
            dy = g["y1"] - b["y0"]
            if 35 * s <= dx <= 125 * s and 110 * s <= dy <= 200 * s:
                d = abs(dx - 75 * s) + abs(dy - 157 * s)
                if best_d is None or d < best_d:
                    best, best_d = ci, d
        if best is not None:
            prev = claims.get(best)
            if prev is None or prev[1] > best_d:
                claims[best] = (v, best_d)
    out = []
    for ci, (name, g) in enumerate(cards):
        badge_top = g["y1"] - 160 * s
        visible = badge_top >= grid_top_frac * H
        v = claims.get(ci, (None,))[0]
        out.append((name, v, visible or v is not None))
    return out


def merge_counts(observations):
    """observations: {name: [badge values read]} -> count (mode, ties -> max)."""
    result = {}
    for name, vals in observations.items():
        vals = [v for v in vals if v]
        if not vals:
            continue
        freq = {}
        for v in vals:
            freq[v] = freq.get(v, 0) + 1
        best = max(freq.items(), key=lambda kv: (kv[1], kv[0]))[0]
        if best >= 2:
            result[name] = best
    return result


# ── Prime parts: card-by-card reading ────────────────────────────────────────
# Tested against a real scan (22 frames): names are grouped per card, and the
# "✓N" badge in each card's top-left corner is found with a template of the
# check-mark icon (score >= 0.92 on badges, <= 0.41 elsewhere), then its digits
# are read from a tight crop when the full-screen OCR missed them.

_BADGE_TEMPLATE = None


def _badge_template(scale: float):
    global _BADGE_TEMPLATE
    if _BADGE_TEMPLATE is None:
        path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "badge_check.png")
        _BADGE_TEMPLATE = Image.open(path).convert("L")
    t = _BADGE_TEMPLATE
    if abs(scale - 1.0) > 0.03:
        t = t.resize((max(8, round(t.width * scale)), max(8, round(t.height * scale))), Image.LANCZOS)
    a = np.asarray(t, dtype=np.float32)
    return (a - a.mean()) / (a.std() + 1e-6)


def find_badge_icon(gray: np.ndarray, x0: int, y0: int, x1: int, y1: int, tmpl: np.ndarray):
    """Best normalized cross-correlation of the check icon inside a window."""
    th, tw = tmpl.shape
    H, W = gray.shape
    x0, y0 = max(0, x0), max(0, y0)
    x1, y1 = min(W, x1), min(H, y1)
    best = (-1.0, 0, 0)
    n = th * tw
    for y in range(y0, y1 - th + 1):
        for x in range(x0, x1 - tw + 1):
            w = gray[y:y + th, x:x + tw]
            sd = w.std()
            if sd < 1:
                continue
            v = float(((w - w.mean()) * tmpl).sum() / (sd * n))
            if v > best[0]:
                best = (v, x, y)
    return best


def read_badge_digits(image: Image.Image, x: int, y: int, tw: int, th: int):
    """OCR just the number right of the check icon."""
    s = image.size[1] / 1080.0
    crop = image.crop((x + tw, int(y - 3 * s), int(x + tw + 32 * s), int(y + th + 3 * s))).convert("L")
    crop = crop.resize((crop.width * 4, crop.height * 4), Image.LANCZOS).point(lambda v: 255 - v)
    for text in vision_ocr_plain(crop.convert("RGB")):
        digits = "".join(c for c in text if c.isdigit())
        if digits:
            n = int(digits[:4])
            if 1 <= n <= 9999:
                return n
    return None


def prime_cards_in_frame(image: Image.Image, boxes: list, match) -> list:
    """[(name, count or None, badge_seen)] for every fully named card."""
    W, H = image.size
    s = H / 1080.0
    out = []
    tmpl = None
    gray = None
    groups = {}
    for g in group_card_names(boxes, W, H):
        name = match_group(g["lines"], match)
        if name:
            groups.setdefault(name, g)
    for name, count, _ in parse_prime_frame(boxes, W, H, match):
        g = groups.get(name)
        if g is None:
            continue
        if count is not None:
            out.append((name, count, True))
            continue
        # Is the badge corner on screen at all?
        if g["y1"] - 157 * s < 0.226 * H:
            out.append((name, None, False))
            continue
        if tmpl is None:
            tmpl = _badge_template(s)
            gray = np.asarray(image.convert("L"), dtype=np.float32)
        cx, y1 = int(g["cx"]), int(g["y1"])
        score, x, y = find_badge_icon(gray, int(cx - 85 * s), int(y1 - 172 * s), int(cx - 45 * s), int(y1 - 128 * s), tmpl)
        if score >= 0.75:
            th, tw = tmpl.shape
            out.append((name, read_badge_digits(image, x, y, tw, th) or 0, True))
        else:
            out.append((name, 1, True))
    return out


_FRACTION_RE = re.compile(r"^\s*\d+\s*/\s*[\d,.]+\s*$")
_TOOLTIP_ANCHORS = ("can be exchanged", "preview", "fashioned from", "credits")


def drop_tooltip(boxes: list[dict]) -> list[dict]:
    """Remove the item description popup that appears when the mouse hovers a
    card. It lists the parts the recipe needs ("Venato Prime Blade 0/1"), which
    would otherwise be read as parts you own."""
    anchors = [b for b in boxes if any(k in b["text"].lower() for k in _TOOLTIP_ANCHORS)]
    rects = []
    for a in anchors:
        # Popup is ~560 px wide and ~850 px tall at 1080p; the anchors sit in its
        # left part, between the title and the bottom.
        rects.append((a["x0"] - 60, a["y0"] - 520, a["x0"] + 600, a["y0"] + 520))

    def in_rect(b):
        return any(x0 <= b["cx"] <= x1 and y0 <= b["cy"] <= y1 for x0, y0, x1, y1 in rects)

    kept = []
    for i, b in enumerate(boxes):
        if rects and in_rect(b):
            continue
        # "Some Prime Part" followed by "0/1": a recipe line, not an owned card.
        nxt = boxes[i + 1]["text"] if i + 1 < len(boxes) else ""
        if _FRACTION_RE.match(nxt) or _FRACTION_RE.match(b["text"]):
            continue
        kept.append(b)
    if len(kept) != len(boxes):
        print(f"[ocr]   ignored {len(boxes) - len(kept)} lines from an item popup", file=sys.stderr, flush=True)
    return kept


def _normalize(text: str) -> str:
    return "".join(ch for ch in text if ch.isascii() and ch.isalpha())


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


def fuzzy_match(needle: str, reference: list[str]) -> Optional[str]:
    needle_norm = _normalize(needle)
    if not needle_norm or len(needle_norm) < 3:
        return None

    best_name = None
    best_dist = float("inf")
    for name in reference:
        name_norm = _normalize(name)
        dist = _levenshtein(name_norm, needle_norm)
        if dist < best_dist:
            best_dist = dist
            best_name = name

    if best_name is None:
        return None

    threshold = len(_normalize(best_name)) // 3
    if best_dist > threshold:
        return None
    # Reject when the candidate is significantly shorter than the matched
    # name — otherwise partial single-line OCR like "Akbolto Prime" matches
    # the longer "Akbolto Prime Link" variant by adding the missing suffix.
    if len(needle_norm) < len(_normalize(best_name)) - 3:
        return None
    return best_name


def load_reference(scan_type: str, project_root: str) -> list[str]:
    data_root = os.environ.get("WFHUB_DATA_DIR", os.path.join(project_root, "data"))
    if scan_type == "mods":
        path = os.path.join(data_root, "mods_all.json")
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
        if isinstance(data, list):
            return [str(x) for x in data if x]
        return [x["name"] for x in data if isinstance(x, dict) and "name" in x]
    elif scan_type == "prime_parts":
        path = os.path.join(data_root, "prime_parts.json")
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
        return [str(x) for x in data if x]
    else:
        # arcanes: arcane_images.json has every arcane (lower case), use the
        # proper names from items_list.json when available.
        results = []
        proper = {}
        try:
            with open(os.path.join(data_root, "items_list.json"), encoding="utf-8") as f:
                for item in json.load(f):
                    if isinstance(item, dict) and item.get("name"):
                        proper[item["name"].lower()] = item["name"]
        except Exception:
            pass
        try:
            with open(os.path.join(data_root, "arcane_images.json"), encoding="utf-8") as f:
                for key in json.load(f):
                    k = str(key).strip().lower()
                    if k:
                        results.append(proper.get(k, k.title()))
        except Exception:
            pass
        if len(results) > 50:
            return sorted(set(results))
        ARCANE_PREFIXES = (
            "arcane", "molt", "residual", "virtuos",
            "magus", "exodia", "theorem", "eternal", "cascadia",
        )
        path = os.path.join(data_root, "items_list.json")
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
        results = []
        for item in data:
            if isinstance(item, dict):
                slug = item.get("slug", "")
                name = item.get("name", "")
            elif isinstance(item, str):
                slug = item.lower()
                name = item
            else:
                continue
            slug_l = slug.lower()
            name_l = name.lower()
            if any(slug_l.startswith(p) or name_l.startswith(p) for p in ARCANE_PREFIXES):
                results.append(name)
        return results


def main():
    # Modes:
    #   single:  inventory_ocr.py <screenshot_path> <scan_type>
    #   batch:   inventory_ocr.py --batch <frame_count> <scan_type>
    #            processes /tmp/wfhub_inv_0.png … /tmp/wfhub_inv_{N-1}.png

    if len(sys.argv) < 3:
        sys.exit("Usage: inventory_ocr.py <path> <scan_type>  |  --batch <count> <scan_type>")

    project_root = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

    if sys.argv[1] == "--batch":
        frame_count = int(sys.argv[2])
        scan_type   = sys.argv[3]
        paths = [f"/tmp/wfhub_inv_{i}.png" for i in range(frame_count)]
    else:
        paths     = [sys.argv[1]]
        scan_type = sys.argv[2]

    # ── Which screen is this? ────────────────────────────────────────────────
    # The hotkey scan has one fixed type, so check the first frame: the arcane
    # screen has an "ARCANES" title and "COLLECTED x/y  UPGRADED x/y".
    if scan_type in ("prime_parts", "arcanes"):
        for path in paths[:2]:
            if not os.path.exists(path):
                continue
            try:
                first = vision_ocr_boxes(Image.open(path))
            except Exception:
                break
            joined = " ".join(b["text"] for b in first).upper()
            squashed = joined.replace(" ", "")
            arcane_screen = "ARCANES" in squashed or ("COLLECTED" in joined and "UPGRADED" in joined)
            prime_words = sum(1 for b in first if "PRIME" in b["text"].upper())
            detected = scan_type
            if arcane_screen:
                detected = "arcanes"
            elif prime_words >= 4:
                detected = "prime_parts"
            if detected != scan_type:
                print(f"[ocr] screen looks like {detected}, not {scan_type}; switching", file=sys.stderr, flush=True)
                scan_type = detected
            break

    # ── Apple Vision path ─────────────────────────────────────────────────────
    reference = load_reference(scan_type, project_root)
    if not reference:
        sys.exit(f"Reference list is empty for scan_type={scan_type}")

    matched: set[str] = set()
    counts: dict[str, int] = {}
    is_primes = scan_type == "prime_parts"
    is_arcanes = scan_type == "arcanes"
    arcane_ranks: dict[str, dict[str, int]] = {}
    badge_tries: dict[str, int] = {}
    prime_obs: dict[str, list] = {}

    def cached_match(text: str):
        if text not in tested:
            tested[text] = fuzzy_match(text, reference)
        return tested[text]
    # Dedupe candidates across frames — same text shows up in adjacent scroll
    # frames, no point re-fuzzy-matching it. For 1700-item reference, repeat
    # work was the bottleneck.
    tested: dict[str, str | None] = {}
    unmatched_prime: list[str] = []

    # Suffix words that appear as the LAST line of a prime-part card. A
    # multi-line candidate starting with one of these is almost certainly a
    # cross-card merge (the previous card's tail leaked into this one's head).
    CARD_SUFFIXES = {
        "barrel", "receiver", "stock", "grip", "handle", "blade", "hilt",
        "chain", "pouch", "link", "boot", "band", "ornament", "limb",
        "string", "blueprint", "neuroptics", "chassis", "systems",
        "harness", "wings",
    }

    def _is_cross_card(text: str) -> bool:
        toks = text.strip().split()
        if len(toks) < 2:
            return False
        # 2+ "Prime" tokens means the candidate spans two card names
        if sum(1 for t in toks if t.lower() == "prime") >= 2:
            return True
        # Starts with a card-suffix word: this is the tail of the previous
        # card spilling into the current candidate
        if toks[0].lower() in CARD_SUFFIXES:
            return True
        return False

    # Debug dump of this scan (frames + everything OCR read) so the badge
    # reading can be checked against real screens. Only the last scan is kept.
    # Only when data/scan_debug.on exists (create that file to turn it on):
    # saving every frame and a second OCR pass makes scans slower.
    data_root_dir = os.environ.get("WFHUB_DATA_DIR", os.path.join(project_root, "data"))
    dump_dir = os.path.join(data_root_dir, "scan_debug")
    if os.path.exists(os.path.join(data_root_dir, "scan_debug.on")):
        try:
            import shutil
            shutil.rmtree(dump_dir, ignore_errors=True)
            os.makedirs(dump_dir, exist_ok=True)
        except Exception:
            dump_dir = None
    else:
        dump_dir = None

    for frame_no, path in enumerate(paths):
        if not os.path.exists(path):
            continue
        image = Image.open(path)
        raw_boxes = vision_ocr_boxes(image)
        plain = vision_ocr_boxes(image, correction=False) if (is_primes or dump_dir) else []
        if dump_dir:
            try:
                image.convert("RGB").save(os.path.join(dump_dir, f"frame_{frame_no:02d}.jpg"), quality=88)
                with open(os.path.join(dump_dir, f"frame_{frame_no:02d}.json"), "w") as f:
                    json.dump({"size": image.size, "scan_type": scan_type,
                               "corrected": raw_boxes, "plain": plain}, f)
            except Exception as e:
                print(f"[ocr] debug dump failed: {e}", file=sys.stderr, flush=True)
        if is_primes:
            # Second OCR pass without language correction: it reads badges the
            # first pass drops ("✓3" -> "O3").
            plain_boxes = plain
            badge_extra = [b for b in plain_boxes if _badge_value(b["text"]) is not None
                           and not any(abs(b["cx"] - o["cx"]) < 10 and abs(b["cy"] - o["cy"]) < 10 for o in raw_boxes)]
            seen_here = prime_cards_in_frame(image, raw_boxes + badge_extra, cached_match)
            for name, count, ok in seen_here:
                matched.add(name)
                if ok:
                    prime_obs.setdefault(name, []).append(count)
            print(f"[ocr] {os.path.basename(path)}: {len(seen_here)} cards "
                  f"{[(n, c) for n, c, ok in seen_here if c and c != 1]}", file=sys.stderr, flush=True)
            continue

        ocr_boxes = drop_tooltip(raw_boxes)
        ocr_lines = [b["text"] for b in ocr_boxes]
        numbers = []
        for b in ocr_boxes:
            m = _COUNT_RE.match(b["text"])
            if m:
                numbers.append((int(m.group(1)), b))
        frame_names: list[tuple[str, dict]] = []
        print(f"[ocr] {os.path.basename(path)}: {len(ocr_lines)} linhas lidas", file=sys.stderr, flush=True)
        if is_primes:
            print(f"[ocr]   raw_lines: {ocr_lines}", file=sys.stderr, flush=True)
        shorts = [t for t in ocr_lines if len(t.strip()) <= 5 and any(c.isdigit() for c in t)]
        if shorts:
            print(f"[ocr]   short number lines: {shorts}", file=sys.stderr, flush=True)

        # Build candidates: single lines + consecutive pairs (+ trios for prime_parts)
        # (text, indexes of the OCR lines it was built from)
        cand_spans: list[tuple[str, list[int]]] = [(t, [i]) for i, t in enumerate(ocr_lines)]
        for i in range(len(ocr_lines) - 1):
            cand_spans.append((f"{ocr_lines[i].strip()} {ocr_lines[i+1].strip()}", [i, i + 1]))
        if is_primes:
            for i in range(len(ocr_lines) - 2):
                cand_spans.append((
                    f"{ocr_lines[i].strip()} {ocr_lines[i+1].strip()} {ocr_lines[i+2].strip()}",
                    [i, i + 1, i + 2],
                ))

        for line, span in cand_spans:
            key = line.strip()
            # Drop cross-card merges before they hit fuzzy match — they
            # produce confident-looking false positives.
            if is_primes and _is_cross_card(key):
                continue
            if key in tested:
                name = tested[key]
            else:
                name = fuzzy_match(line, reference)
                tested[key] = name
                if is_primes and name is None and "Prime" in key and len(unmatched_prime) < 20:
                    unmatched_prime.append(key)
            if name is None:
                continue
            span_boxes = [ocr_boxes[i] for i in span]
            # Lines far apart horizontally are two different cards: keep the
            # name match (old behaviour) but don't use it to place a badge.
            if max(b["cx"] for b in span_boxes) - min(b["cx"] for b in span_boxes) < 120:
                frame_names.append((name, _union(span_boxes)))
            if is_primes and name not in matched:
                print(f"[ocr]   match: {line!r:50s} -> {name}", file=sys.stderr, flush=True)
            matched.add(name)

        if is_arcanes:
            # Arcanes: the same name can be on two cards (different ranks), so
            # group boxes by position instead of by name.
            cards: list[tuple[str, dict]] = []
            for nm, bx in frame_names:
                for i, (cn, cb) in enumerate(cards):
                    if cn == nm and abs(cb["cx"] - bx["cx"]) < 90 and abs(cb["cy"] - bx["cy"]) < 70:
                        cards[i] = (cn, _union([cb, bx]))
                        break
                else:
                    cards.append((nm, bx))
            keyed = [(f"{i}|{nm}", bx) for i, (nm, bx) in enumerate(cards)]
            badge = find_counts(keyed, numbers)
            gray = image.convert("L")
            W, H = image.size
            for i, (nm, bx) in enumerate(cards):
                n = badge.get(f"{i}|{nm}")
                if n is None:
                    n = badge_from_crop(image, bx) or 1
                r = diamond_rank(gray, bx, W, H)
                key = "?" if r is None else str(r)
                per = arcane_ranks.setdefault(nm, {})
                per[key] = max(per.get(key, 0), n)
            continue

        # One card per item, so every box matched to the same name in this
        # frame is the same card: merge them to get the top of the name.
        best_box: dict[str, dict] = {}
        for nm, bx in frame_names:
            cur = best_box.get(nm)
            best_box[nm] = bx if cur is None else _union([cur, bx])
        found_here = find_counts(list(best_box.items()), numbers)
        for nm, n in found_here.items():
            counts[nm] = max(counts.get(nm, 1), n)
        # Second pass: zoom into the badge corner of cards with no count yet.
        # Each card is tried in up to 2 frames; no badge there means 1.
        for nm, bx in best_box.items():
            if nm in found_here or counts.get(nm, 1) >= 2 or badge_tries.get(nm, 0) >= 2:
                continue
            badge_tries[nm] = badge_tries.get(nm, 0) + 1
            n = badge_from_crop(image, bx)
            if n:
                counts[nm] = max(counts.get(nm, 1), n)

    if is_primes:
        # Per part: the most common badge reading across frames (ties -> the
        # higher). 1 = seen without a badge, 0 = badge seen but digits unread.
        for name, vals in prime_obs.items():
            read = [v for v in vals if v and v >= 2]
            if read:
                freq: dict[int, int] = {}
                for v in read:
                    freq[v] = freq.get(v, 0) + 1
                counts[name] = max(freq.items(), key=lambda kv: (kv[1], kv[0]))[0]
            elif any(v == 0 for v in vals):
                counts[name] = 2
        print(f"[ocr] counts (x2 or more): {counts}", file=sys.stderr, flush=True)
        print(f"[ocr] unmatched 'Prime' candidates ({len(unmatched_prime)}): {unmatched_prime}", file=sys.stderr, flush=True)
        print(f"[ocr] candidates testados (dedupe): {len(tested)}", file=sys.stderr, flush=True)

    if is_arcanes:
        for nm, per in arcane_ranks.items():
            # A card whose diamonds couldn't be read is most likely one of the
            # ranks we did read; only keep "?" when nothing else was found.
            if "?" in per and len(per) > 1:
                per.pop("?")
            total = sum(per.values())
            if total >= 2:
                counts[nm] = total
        print(f"[ocr] arcane ranks: {arcane_ranks}", file=sys.stderr, flush=True)

    if dump_dir:
        try:
            with open(os.path.join(dump_dir, "result.json"), "w") as f:
                json.dump({"items": sorted(matched), "counts": counts, "ranks": arcane_ranks}, f, indent=1)
        except Exception:
            pass

    print(f"[ocr] {scan_type} total matched: {sorted(matched)}", file=sys.stderr, flush=True)
    print(json.dumps({
        "scan_type": scan_type,
        "items": sorted(matched),
        "counts": {k: v for k, v in counts.items() if k in matched},
        "ranks": {k: v for k, v in arcane_ranks.items() if k in matched},
    }))


if __name__ == "__main__":
    main()
