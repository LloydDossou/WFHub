#!/usr/bin/env python3
"""
Scroll the Warframe inventory grid.

Assumes Wine/Warframe is already focused (focus is set once at scan start).
No osascript here — avoids multi-process focus conflicts when called rapidly.

Usage: /usr/bin/python3 inventory_scroll.py <mods|arcanes>
"""

import json
import os
import subprocess
import sys

import Quartz
from Quartz import (
    CGEventCreateScrollWheelEvent,
    CGEventCreateMouseEvent,
    CGEventSetLocation,
    CGEventPost,
    kCGHIDEventTap,
    kCGEventMouseMoved,
    kCGMouseButtonLeft,
    kCGWindowListOptionOnScreenOnly,
    kCGNullWindowID,
)
from Quartz.CoreGraphics import CGPointMake

kCGSessionEventTap = 1
DELTA_MODS = -14
DELTA_FINE = -5   # arcanes


POINT_FILE = "/tmp/wfhub_scroll_point.json"


def wine_pid():
    # Newer CrossOver runs the game as a process whose command line holds
    # Warframe.x64.exe; older setups show up as plain "wine".
    for args in (["pgrep", "-if", "warframe.x64.exe"], ["pgrep", "-x", "wine64-preloader"], ["pgrep", "-x", "wine"]):
        result = subprocess.run(args, capture_output=True, text=True)
        pids = result.stdout.strip().split()
        if pids:
            return int(pids[0])
    return None


def scroll_point(ox, oy, win_w, win_h):
    """Where to put the cursor for scrolling. Decided once per scan.

    The item grid is on the left of the screen; the right side is the details /
    sell panel, and scrolling there does nothing. If the cursor is already over
    the left part of the game (e.g. you pressed the scan hotkey in game), use
    that spot; otherwise use a point well inside the grid.
    """
    try:
        with open(POINT_FILE) as f:
            p = json.load(f)
            return p["x"], p["y"]
    except (OSError, ValueError, KeyError):
        pass
    cur = Quartz.CGEventGetLocation(Quartz.CGEventCreate(None))
    inside = ox + win_w * 0.03 < cur.x < ox + win_w * 0.65 and oy + win_h * 0.2 < cur.y < oy + win_h * 0.92
    if inside:
        x, y = cur.x, cur.y
    else:
        x, y = ox + win_w * 0.33, oy + win_h * 0.6
    try:
        with open(POINT_FILE, "w") as f:
            json.dump({"x": x, "y": y}, f)
    except OSError:
        pass
    return x, y


def warframe_window():
    wins = Quartz.CGWindowListCopyWindowInfo(kCGWindowListOptionOnScreenOnly, kCGNullWindowID)
    for w in wins:
        if w.get("kCGWindowName") == "Warframe":
            return w.get("kCGWindowBounds", {}), w.get("kCGWindowOwnerPID")
    return {}, None


def warframe_window_bounds():
    return warframe_window()[0]


def focus_game() -> bool:
    """Bring Warframe to the front. Wine only takes scroll input while it's
    the active app, so a scan started from the WFHub window needs this."""
    _, pid = warframe_window()
    if not pid:
        return False
    try:
        from AppKit import NSRunningApplication, NSApplicationActivateIgnoringOtherApps
        app = NSRunningApplication.runningApplicationWithProcessIdentifier_(pid)
        if app is None:
            return False
        return bool(app.activateWithOptions_(NSApplicationActivateIgnoringOtherApps))
    except Exception:
        return False


def scroll(scan_type: str) -> None:
    b = warframe_window_bounds()
    mode = Quartz.CGDisplayCopyDisplayMode(Quartz.CGMainDisplayID())
    win_w = b.get("Width",  Quartz.CGDisplayModeGetWidth(mode))
    win_h = b.get("Height", Quartz.CGDisplayModeGetHeight(mode))
    ox    = b.get("X", 0)
    oy    = b.get("Y", 0)

    # The cursor must be over the item grid for the game to scroll it.
    cursor_x, cursor_y = scroll_point(ox, oy, win_w, win_h)
    cursor_pt = CGPointMake(cursor_x, cursor_y)

    delta = DELTA_MODS if scan_type == "mods" else DELTA_FINE

    # Move physical cursor to safe zone (Wine needs cursor inside its window)
    move = CGEventCreateMouseEvent(None, kCGEventMouseMoved, cursor_pt, kCGMouseButtonLeft)
    CGEventPost(kCGHIDEventTap, move)

    # Post scroll event
    event = CGEventCreateScrollWheelEvent(None, 1, 1, delta)
    CGEventSetLocation(event, cursor_pt)
    CGEventPost(kCGSessionEventTap, event)

    pid = warframe_window()[1] or wine_pid()
    if pid:
        try:
            Quartz.CGEventPostToPid(pid, event)
        except Exception:
            pass

    # Move the cursor off the cards right after scrolling, so the item
    # tooltip doesn't pop up and cover names in the next screenshot.
    import time
    time.sleep(0.08)
    # Top right corner of the game: no cards there in any inventory layout.
    for fx, fy in ((0.985, 0.06), (0.99, 0.065)):
        safe = CGPointMake(ox + win_w * fx, oy + win_h * fy)
        away = CGEventCreateMouseEvent(None, kCGEventMouseMoved, safe, kCGMouseButtonLeft)
        CGEventPost(kCGHIDEventTap, away)
        time.sleep(0.03)
    # Give the popup time to fade before the next screenshot.
    time.sleep(0.25)


if __name__ == "__main__":
    if len(sys.argv) > 1 and sys.argv[1] == "--focus":
        sys.exit(0 if focus_game() else 1)
    scan_type = sys.argv[1] if len(sys.argv) > 1 else "arcanes"
    scroll(scan_type)
