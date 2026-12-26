import {useEffect, useState} from "react";
import {invoke} from "@tauri-apps/api/core";

export interface HotkeyConfig {
    toggle: string;
    scan: string;
    scan_type: "mods" | "arcanes" | "prime_parts";
}

const KEY_LABELS: Record<string, string> = {
    Backslash: "\\",
    BracketLeft: "[",
    BracketRight: "]",
    Backquote: "`",
    Comma: ",",
    Period: ".",
    Slash: "/",
    Semicolon: ";",
    Quote: "'",
    Equal: "=",
    Minus: "-",
    Space: "Space",
    Enter: "Return",
    Escape: "Esc",
    ArrowUp: "↑",
    ArrowDown: "↓",
    ArrowLeft: "←",
    ArrowRight: "→",
};

const MOD_LABELS: Record<string, string> = {
    Cmd: "⌘",
    CmdOrCtrl: "⌘",
    Command: "⌘",
    Super: "⌘",
    Ctrl: "⌃",
    Control: "⌃",
    Alt: "⌥",
    Option: "⌥",
    Shift: "⇧",
};

/** "Shift+Backslash" -> "⇧ \" */
export function hotkeyLabel(s: string | undefined | null): string {
    if (!s) return "off";
    return s
        .split("+")
        .map((t) => {
            if (MOD_LABELS[t]) return MOD_LABELS[t];
            if (KEY_LABELS[t]) return KEY_LABELS[t];
            if (/^Key[A-Z]$/.test(t)) return t.slice(3);
            if (/^Digit\d$/.test(t)) return t.slice(5);
            if (/^Numpad\d$/.test(t)) return `Num ${t.slice(6)}`;
            return t;
        })
        .join(" ");
}

const ALLOWED_CODE =
    /^(Key[A-Z]|Digit\d|F([1-9]|1[0-9]|2[0-4])|Numpad\d|Backquote|Backslash|BracketLeft|BracketRight|Comma|Equal|Minus|Period|Quote|Semicolon|Slash|Space|Enter|Tab|Escape|Home|End|PageUp|PageDown|Arrow(Up|Down|Left|Right))$/;

/** Turn a keydown into a shortcut string the backend understands, or an error. */
export function shortcutFromEvent(e: KeyboardEvent): {value?: string; error?: string; pending?: boolean} {
    if (["Shift", "Control", "Alt", "Meta"].includes(e.key)) return {pending: true};
    if (!ALLOWED_CODE.test(e.code)) {
        return {error: `That key (${e.code || e.key}) can't be used as a global hotkey. Try another one.`};
    }
    const mods: string[] = [];
    if (e.metaKey) mods.push("Cmd");
    if (e.ctrlKey) mods.push("Ctrl");
    if (e.altKey) mods.push("Alt");
    if (e.shiftKey) mods.push("Shift");
    return {value: [...mods, e.code].join("+")};
}

export function isBareTypingKey(s: string): boolean {
    return !s.includes("+") && /^(Key[A-Z]|Digit\d|Space|Enter|Tab)$/.test(s);
}

export function useHotkeys() {
    const [cfg, setCfg] = useState<HotkeyConfig | null>(null);
    useEffect(() => {
        invoke<HotkeyConfig>("get_hotkeys").then(setCfg).catch(() => {});
    }, []);
    return cfg;
}
