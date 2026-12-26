import {useEffect, useState} from "react";
import {invoke} from "@tauri-apps/api/core";
import {Keyboard, TriangleAlert} from "lucide-react";
import {HotkeyConfig, hotkeyLabel, isBareTypingKey, shortcutFromEvent} from "../lib/hotkeys";

type Slot = "toggle" | "scan";

const SLOT_TEXT: Record<Slot, {title: string; hint: string}> = {
    toggle: {title: "Show / hide WFHub", hint: "Works everywhere, including in game."},
    scan: {title: "Scan inventory", hint: "Press in game with the inventory open. Press again to stop."},
};

export default function HotkeySettings() {
    const [cfg, setCfg] = useState<HotkeyConfig | null>(null);
    const [recording, setRecording] = useState<Slot | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [saved, setSaved] = useState(false);
    const [mini, setMini] = useState(true);

    useEffect(() => {
        invoke<{mini_panel?: boolean}>("get_ui_prefs").then((p) => setMini(p.mini_panel !== false)).catch(() => {});
    }, []);

    function toggleMini() {
        const next = !mini;
        setMini(next);
        invoke("set_ui_pref", {key: "mini_panel", value: next}).catch(() => {});
    }

    useEffect(() => {
        invoke<HotkeyConfig>("get_hotkeys").then(setCfg).catch((e) => setError(String(e)));
    }, []);

    async function save(next: HotkeyConfig) {
        setError(null);
        setSaved(false);
        try {
            const res = await invoke<HotkeyConfig>("set_hotkeys", {
                toggle: next.toggle,
                scan: next.scan,
                scanType: next.scan_type,
            });
            setCfg(res);
            setSaved(true);
        } catch (e) {
            setError(String(e));
        }
    }

    async function startRecording(slot: Slot) {
        setError(null);
        setSaved(false);
        // Release the current keys so pressing them doesn't hide the window.
        await invoke("pause_hotkeys", {paused: true}).catch(() => {});
        setRecording(slot);
    }

    async function stopRecording() {
        setRecording(null);
        await invoke("pause_hotkeys", {paused: false}).catch(() => {});
    }

    useEffect(() => {
        if (!recording || !cfg) return;
        function onKey(e: KeyboardEvent) {
            e.preventDefault();
            e.stopPropagation();
            if (e.key === "Escape" && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey) {
                stopRecording();
                return;
            }
            const r = shortcutFromEvent(e);
            if (r.pending) return;
            if (r.error) {
                setError(r.error);
                return;
            }
            const next = {...cfg!, [recording!]: r.value!};
            setRecording(null);
            save(next); // re-registers everything, which also ends the pause
        }
        window.addEventListener("keydown", onKey, true);
        return () => window.removeEventListener("keydown", onKey, true);
    }, [recording, cfg]); // eslint-disable-line react-hooks/exhaustive-deps

    if (!cfg) {
        return (
            <div className="wf-card p-5 text-xs text-slate-500">
                {error ? `Hotkeys unavailable: ${error}` : "Loading hotkeys..."}
            </div>
        );
    }

    return (
        <div className="wf-card flex flex-col gap-4 p-5">
            <div className="flex items-center gap-2">
                <Keyboard size={16} className="text-cyan-400" />
                <h3 className="text-sm font-semibold text-slate-100">Hotkeys</h3>
            </div>

            {(["toggle", "scan"] as Slot[]).map((slot) => {
                const value = cfg[slot];
                const isRec = recording === slot;
                return (
                    <div key={slot} className="flex items-center justify-between gap-4">
                        <div>
                            <div className="text-xs font-semibold text-slate-200">{SLOT_TEXT[slot].title}</div>
                            <div className="text-[11px] text-slate-500">{SLOT_TEXT[slot].hint}</div>
                            {value && isBareTypingKey(value) && (
                                <div className="mt-1 flex items-center gap-1 text-[10px] text-amber-400">
                                    <TriangleAlert size={10} /> You won't be able to type this key anywhere while WFHub runs.
                                </div>
                            )}
                        </div>
                        <div className="flex shrink-0 items-center gap-2">
                            <button
                                onClick={() => (isRec ? stopRecording() : startRecording(slot))}
                                className={`min-w-[110px] rounded-lg border px-3 py-2 font-mono text-sm font-bold ${
                                    isRec
                                        ? "animate-pulse border-cyan-500 bg-cyan-950/50 text-cyan-300"
                                        : "border-slate-700 bg-slate-950 text-slate-100 hover:border-slate-500"
                                }`}
                                title="Click, then press the key (or combo) you want"
                            >
                                {isRec ? "Press a key..." : hotkeyLabel(value)}
                            </button>
                            {slot === "scan" && value && !isRec && (
                                <button
                                    onClick={() => save({...cfg, scan: ""})}
                                    className="text-[11px] text-slate-500 hover:text-slate-300"
                                >
                                    Turn off
                                </button>
                            )}
                        </div>
                    </div>
                );
            })}

            <div className="flex items-center justify-between gap-4">
                <div>
                    <div className="text-xs font-semibold text-slate-200">Scan hotkey scans</div>
                    <div className="text-[11px] text-slate-500">Which inventory tab the scan hotkey reads.</div>
                </div>
                <select
                    value={cfg.scan_type}
                    onChange={(e) => save({...cfg, scan_type: e.target.value as HotkeyConfig["scan_type"]})}
                    className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-slate-100"
                >
                    <option value="prime_parts">Prime parts</option>
                    <option value="mods">Mods</option>
                    <option value="arcanes">Arcanes</option>
                </select>
            </div>

            <div className="flex items-center justify-between gap-4">
                <div>
                    <div className="text-xs font-semibold text-slate-200">Mini panel over the game</div>
                    <div className="text-[11px] text-slate-500">Status and today's sales while Warframe runs. Drag it where you like.</div>
                </div>
                <button
                    onClick={toggleMini}
                    className={`h-5 w-9 rounded-full p-0.5 transition-colors ${mini ? "bg-emerald-500" : "bg-slate-700"}`}
                >
                    <span className={`block h-4 w-4 rounded-full bg-white transition-transform ${mini ? "translate-x-4" : ""}`} />
                </button>
            </div>

            <div className="flex items-center justify-between">
                <button
                    onClick={() => save({toggle: "Backslash", scan: "Shift+Backslash", scan_type: cfg.scan_type})}
                    className="text-[11px] text-slate-500 underline hover:text-slate-300"
                >
                    Reset to defaults (\ and ⇧ \)
                </button>
                {saved && <span className="text-[11px] text-emerald-400">Saved</span>}
            </div>
            {recording && <p className="text-[11px] text-slate-400">Press the key now. Esc cancels.</p>}
            {error && <p className="text-[11px] text-rose-400">{error}</p>}
        </div>
    );
}
