import {useEffect, useState} from "react";
import {useNavigate} from "react-router-dom";
import {invoke} from "@tauri-apps/api/core";
import {listen} from "@tauri-apps/api/event";
import {CircleCheck, LoaderCircle, ScanLine, Square, X} from "lucide-react";
import {hotkeyLabel, useHotkeys} from "../lib/hotkeys";

interface Progress {
    count: number;
    phase: "capturing" | "processing" | "done";
}

interface Summary {
    scan_type: string;
    saved: boolean;
    complete: boolean;
    total: number;
    added: string[];
    removed: string[];
    changed: [string, number, number][];
}

const TYPE_LABEL: Record<string, string> = {mods: "mods", arcanes: "arcanes", prime_parts: "prime parts"};

/** App-wide scan status: progress while scanning, a result card when done. */
export default function ScanToast() {
    const navigate = useNavigate();
    const hotkeys = useHotkeys();
    const [progress, setProgress] = useState<Progress | null>(null);
    const [summary, setSummary] = useState<Summary | null>(null);
    const [showDetails, setShowDetails] = useState(false);

    useEffect(() => {
        const offs: Promise<() => void>[] = [
            listen<Progress>("inventory-progress", (e) => {
                if (e.payload.phase === "done") setProgress(null);
                else {
                    setSummary(null);
                    setProgress(e.payload);
                }
            }),
            listen<Summary>("inventory-scan-finished", (e) => {
                setProgress(null);
                setSummary(e.payload);
                setShowDetails(false);
            }),
        ];
        return () => offs.forEach((p) => p.then((off) => off()));
    }, []);

    useEffect(() => {
        if (!summary || showDetails) return;
        const id = window.setTimeout(() => setSummary(null), 20000);
        return () => window.clearTimeout(id);
    }, [summary, showDetails]);

    if (progress) {
        return (
            <div className="fixed bottom-4 right-4 z-[60] flex w-80 items-center gap-3 rounded-xl border border-cyan-500/30 bg-[#0d0d12]/95 p-4 shadow-2xl backdrop-blur">
                <LoaderCircle size={18} className="shrink-0 animate-spin text-cyan-400" />
                <div className="min-w-0 flex-1">
                    <div className="text-xs font-semibold text-slate-100">
                        {progress.phase === "capturing" ? "Scanning inventory..." : "Reading item names..."}
                    </div>
                    <div className="text-[11px] text-slate-400">
                        {progress.phase === "capturing"
                            ? `${progress.count} screens captured. Don't touch the mouse.`
                            : "Almost done."}
                    </div>
                    {hotkeys?.scan && progress.phase === "capturing" && (
                        <div className="text-[10px] text-slate-500">Press {hotkeyLabel(hotkeys.scan)} to stop</div>
                    )}
                </div>
                {progress.phase === "capturing" && (
                    <button
                        onClick={() => invoke("stop_inventory_scan").catch(() => {})}
                        className="flex items-center gap-1 rounded-md border border-slate-700 px-2 py-1 text-[11px] font-semibold text-slate-300 hover:text-white"
                    >
                        <Square size={10} /> Stop
                    </button>
                )}
            </div>
        );
    }

    if (!summary) return null;

    const label = TYPE_LABEL[summary.scan_type] ?? summary.scan_type;
    const nothing = summary.added.length + summary.removed.length + summary.changed.length === 0;

    return (
        <div className="fixed bottom-4 right-4 z-[60] w-96 rounded-xl border border-emerald-500/30 bg-[#0d0d12]/95 p-4 shadow-2xl backdrop-blur">
            <div className="flex items-start gap-3">
                {summary.saved ? (
                    <CircleCheck size={18} className="mt-0.5 shrink-0 text-emerald-400" />
                ) : (
                    <ScanLine size={18} className="mt-0.5 shrink-0 text-amber-400" />
                )}
                <div className="min-w-0 flex-1">
                    <div className="text-xs font-semibold text-slate-100">
                        {summary.saved ? `Scan saved: ${summary.total} ${label}` : "Scan found nothing"}
                    </div>
                    {summary.saved ? (
                        <div className="mt-0.5 text-[11px] text-slate-400">
                            {nothing
                                ? "No changes since last scan."
                                : [
                                      summary.added.length ? `${summary.added.length} new` : null,
                                      summary.changed.length ? `${summary.changed.length} counts changed` : null,
                                      summary.removed.length ? `${summary.removed.length} gone` : null,
                                  ]
                                      .filter(Boolean)
                                      .join(" · ")}
                            {!summary.complete && " (stopped early, so nothing was removed)"}
                        </div>
                    ) : (
                        <div className="mt-0.5 text-[11px] text-slate-400">
                            Open the in-game inventory on the right tab first, then scan again.
                        </div>
                    )}
                </div>
                <button onClick={() => setSummary(null)} className="text-slate-500 hover:text-white">
                    <X size={14} />
                </button>
            </div>

            {showDetails && !nothing && (
                <div className="custom-scrollbar mt-3 max-h-48 space-y-0.5 overflow-y-auto rounded-md bg-slate-950/60 p-2 text-[11px]">
                    {summary.added.map((n) => (
                        <div key={`a${n}`} className="text-emerald-300">+ {n}</div>
                    ))}
                    {summary.changed.map(([n, a, b]) => (
                        <div key={`c${n}`} className="text-cyan-300">
                            {n}: {a} → {b}
                        </div>
                    ))}
                    {summary.removed.map((n) => (
                        <div key={`r${n}`} className="text-rose-300">- {n}</div>
                    ))}
                </div>
            )}

            {summary.saved && (
                <div className="mt-3 flex gap-2">
                    {!nothing && (
                        <button
                            onClick={() => setShowDetails((s) => !s)}
                            className="rounded-md border border-slate-700 px-2.5 py-1 text-[11px] font-semibold text-slate-300 hover:text-white"
                        >
                            {showDetails ? "Hide changes" : "Show changes"}
                        </button>
                    )}
                    {summary.scan_type === "prime_parts" && (
                        <button
                            onClick={() => {
                                setSummary(null);
                                navigate("/inventory");
                            }}
                            className="rounded-md bg-emerald-600 px-2.5 py-1 text-[11px] font-bold text-white hover:bg-emerald-500"
                        >
                            Open Inventory
                        </button>
                    )}
                </div>
            )}
        </div>
    );
}
