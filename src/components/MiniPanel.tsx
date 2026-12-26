import {useEffect, useState} from "react";
import {invoke} from "@tauri-apps/api/core";
import {listen} from "@tauri-apps/api/event";
import {usePresence} from "./MarketStatus";

// Small strip over the game: market status, today's sales, scan progress.
// Drag it anywhere; it remembers where you put it.

const LOOK: Record<string, {dot: string; label: string}> = {
    ingame: {dot: "bg-violet-400", label: "In game"},
    online: {dot: "bg-emerald-400", label: "Online"},
    connecting: {dot: "bg-amber-400 animate-pulse", label: "Connecting"},
    invisible: {dot: "bg-slate-500", label: "Invisible"},
};

export default function MiniPanel() {
    const {presence, setMode} = usePresence(3000);
    const [today, setToday] = useState(0);
    const [scan, setScan] = useState<string | null>(null);
    const [picked, setPicked] = useState<string | null>(null);

    useEffect(() => {
        const load = () =>
            invoke<{at: string; platinum: number; undone: boolean}[]>("read_trade_history")
                .then((list) => {
                    const d = new Date().toDateString();
                    setToday(list.filter((t) => !t.undone && new Date(t.at).toDateString() === d).reduce((s, t) => s + t.platinum, 0));
                })
                .catch(() => {});
        load();
        const id = window.setInterval(load, 60000);
        const offs = [
            listen("inventory-changed", load),
            listen<{count: number; phase: string}>("inventory-progress", (e) =>
                setScan(e.payload.phase === "done" ? null : e.payload.phase === "capturing" ? `Scanning ${e.payload.count}` : "Reading..."),
            ),
            listen("inventory-scan-finished", () => setScan(null)),
            listen<{name: string}>("reward-picked", (e) => {
                setPicked(e.payload.name);
                window.setTimeout(() => setPicked(null), 8000);
            }),
        ];
        return () => {
            window.clearInterval(id);
            offs.forEach((p) => p.then((f) => f()));
        };
    }, []);

    const look = presence?.logged_in ? LOOK[presence.actual] ?? {dot: "bg-rose-500", label: "Offline"} : {dot: "bg-slate-600", label: "Not connected"};
    const isLive = presence?.actual === "ingame" || presence?.actual === "online";

    return (
        <div
            data-tauri-drag-region
            className="flex h-full w-full cursor-grab select-none items-center gap-3 rounded-full bg-[#0b0b0f]/95 px-4 text-[12px] text-slate-300 ring-1 ring-white/10"
        >
            <button
                onClick={() => presence?.logged_in && setMode(isLive ? "invisible" : "auto")}
                title={isLive ? "Click to go invisible" : "Click to go back to Auto"}
                className="flex items-center gap-2"
            >
                <span className={`h-2 w-2 rounded-full ${look.dot}`} />
                <span className="text-white">{look.label}</span>
            </button>
            <span data-tauri-drag-region className="text-slate-600">·</span>
            <span data-tauri-drag-region className="flex items-center gap-1">
                <span className="text-emerald-400">+{today}</span>
                <img src="/icons/PlatinumLarge.webp" alt="p" className="h-3 w-3 object-contain" /> today
            </span>
            {picked && !scan && (
                <>
                    <span className="text-slate-600">·</span>
                    <span className="truncate text-emerald-300" title="Added to your inventory">+ {picked}</span>
                </>
            )}
            {scan && (
                <>
                    <span className="text-slate-600">·</span>
                    <span className="text-cyan-300">{scan}</span>
                </>
            )}
            <button
                onClick={() => invoke("show_main_window").catch(() => {})}
                className="ml-auto rounded-full px-2 py-0.5 text-[10px] font-bold text-slate-400 hover:bg-white/10 hover:text-white"
                title="Open WFHub"
            >
                WF
            </button>
        </div>
    );
}
