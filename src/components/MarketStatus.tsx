import {useEffect, useRef, useState} from "react";
import {invoke} from "@tauri-apps/api/core";

export type PresenceMode = "auto" | "online" | "ingame" | "invisible";

export interface Presence {
    mode: PresenceMode;
    desired: "online" | "ingame" | "invisible";
    actual: string;
    connected: boolean;
    game_running: boolean;
    logged_in: boolean;
    error: string | null;
}

const MODES: {value: PresenceMode; label: string; hint: string}[] = [
    {value: "auto", label: "Auto", hint: "In game while Warframe is running, invisible when it's closed"},
    {value: "ingame", label: "In game", hint: "Always show as in game"},
    {value: "online", label: "Online", hint: "Always show as online"},
    {value: "invisible", label: "Invisible", hint: "Hide from buyers"},
];

function statusLook(p: Presence | null): {dot: string; text: string; label: string} {
    if (!p || !p.logged_in) return {dot: "bg-slate-600", text: "text-slate-500", label: "Not connected"};
    switch (p.actual) {
        case "ingame":
            return {dot: "bg-violet-400 shadow-[0_0_8px_rgba(167,139,250,0.8)]", text: "text-violet-300", label: "In game"};
        case "online":
            return {dot: "bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.8)]", text: "text-emerald-300", label: "Online"};
        case "connecting":
            return {dot: "bg-amber-400 animate-pulse", text: "text-amber-300", label: "Connecting..."};
        case "invisible":
            return {dot: "bg-slate-500", text: "text-slate-400", label: "Invisible"};
        default:
            return {dot: "bg-rose-500", text: "text-rose-300", label: "Offline"};
    }
}

export function usePresence(pollMs = 3000) {
    const [presence, setPresence] = useState<Presence | null>(null);
    useEffect(() => {
        let alive = true;
        const tick = () =>
            invoke<Presence>("wfmarket_get_presence")
                .then((p) => alive && setPresence(p))
                .catch(() => {});
        tick();
        const id = window.setInterval(tick, pollMs);
        return () => {
            alive = false;
            window.clearInterval(id);
        };
    }, [pollMs]);

    async function setMode(mode: PresenceMode) {
        const p = await invoke<Presence>("wfmarket_set_presence_mode", {mode});
        setPresence(p);
    }
    return {presence, setMode};
}

/** warframe.market status: a pill that opens a mode picker. */
export default function MarketStatus({compact = false, dropUp = true}: {compact?: boolean; dropUp?: boolean}) {
    const {presence, setMode} = usePresence();
    const [open, setOpen] = useState(false);
    const [busy, setBusy] = useState(false);
    const ref = useRef<HTMLDivElement>(null);
    const look = statusLook(presence);

    useEffect(() => {
        function onDown(e: MouseEvent) {
            if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
        }
        document.addEventListener("mousedown", onDown);
        return () => document.removeEventListener("mousedown", onDown);
    }, []);

    async function choose(mode: PresenceMode) {
        setBusy(true);
        try {
            await setMode(mode);
        } finally {
            setBusy(false);
            setOpen(false);
        }
    }

    const title = presence?.error
        ? presence.error
        : presence?.logged_in
          ? `warframe.market: ${look.label} (mode: ${presence.mode})`
          : "Connect warframe.market in Settings to sell";

    return (
        <div ref={ref} className="relative">
            <button
                onClick={() => presence?.logged_in && setOpen((o) => !o)}
                title={title}
                className={`flex w-full items-center gap-2.5 rounded-lg bg-white/[0.03] text-left transition-colors hover:bg-white/[0.06] ${
                    compact ? "justify-center p-2.5" : "px-3 py-2"
                }`}
            >
                <span className={`h-2.5 w-2.5 shrink-0 rounded-full ${look.dot}`} />
                {!compact && (
                    <span className="flex min-w-0 flex-col">
                        <span className={`text-xs font-semibold ${look.text}`}>{look.label}</span>
                        <span className="truncate text-[10px] text-slate-500">
                            {presence?.logged_in
                                ? `${presence.mode === "auto" ? "Auto" : "Manual"}${presence.game_running ? " · game running" : ""}`
                                : "warframe.market"}
                        </span>
                    </span>
                )}
            </button>
            {presence?.error && !compact && (
                <p className="mt-1 line-clamp-2 text-[10px] text-rose-400/80">{presence.error}</p>
            )}
            {open && (
                <div
                    className={`absolute z-50 w-60 rounded-xl border border-white/10 bg-[#111116] p-1.5 shadow-2xl ${
                        compact ? "bottom-0 left-14" : dropUp ? "bottom-full left-0 mb-2" : "right-0 top-full mt-2"
                    }`}
                >
                    {MODES.map((m) => (
                        <button
                            key={m.value}
                            disabled={busy}
                            onClick={() => choose(m.value)}
                            className={`flex w-full flex-col rounded-md px-3 py-2 text-left transition-colors disabled:opacity-50 ${
                                presence?.mode === m.value ? "bg-cyan-950/40 text-cyan-300" : "text-slate-300 hover:bg-slate-900"
                            }`}
                        >
                            <span className="text-xs font-semibold">{m.label}</span>
                            <span className="text-[10px] text-slate-500">{m.hint}</span>
                        </button>
                    ))}
                </div>
            )}
        </div>
    );
}
