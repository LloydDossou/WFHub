import {useEffect, useState} from "react";
import {useLocation, useNavigate} from "react-router-dom";
import {invoke} from "@tauri-apps/api/core";
import {LoaderCircle, RefreshCw, ScanLine, Search, X} from "lucide-react";
import {usePresence} from "../components/MarketStatus";
import {hotkeyLabel, useHotkeys} from "../lib/hotkeys";
import {useInventoryData, useWishlist} from "../lib/inventoryData";
import {ListingProvider, ReviewModal, SelectionBar} from "../lib/listing";
import PrimesTab from "./inventory/PrimesTab";
import ArcanesTab from "./inventory/ArcanesTab";
import TradeTab from "./inventory/TradeTab";

export type HubTab = "primes" | "arcanes" | "trade";

const TABS: [HubTab, string][] = [
    ["primes", "Prime parts"],
    ["arcanes", "Arcanes"],
    ["trade", "Trade"],
];

export default function InventoryHub() {
    return (
        <ListingProvider>
            <Hub />
        </ListingProvider>
    );
}

function Hub() {
    const location = useLocation();
    const navigate = useNavigate();
    const nav = (location.state ?? {}) as {tab?: HubTab; q?: string};
    const [tab, setTab] = useState<HubTab>(nav.tab ?? "primes");
    const [search, setSearch] = useState(nav.q ?? "");
    const data = useInventoryData();
    const {wishlist, toggleWish} = useWishlist();
    const {presence} = usePresence(5000);
    const hotkeys = useHotkeys();
    const [scanErr, setScanErr] = useState<string | null>(null);

    // Arriving from the search palette.
    useEffect(() => {
        if (nav.tab) setTab(nav.tab);
        if (nav.q !== undefined) setSearch(nav.q);
    }, [location.key]); // eslint-disable-line react-hooks/exhaustive-deps

    const loggedIn = presence?.logged_in ?? false;
    const visible = presence?.actual === "online" || presence?.actual === "ingame";
    const scanType = tab === "arcanes" ? "arcanes" : "prime_parts";

    async function scan() {
        setScanErr(null);
        try {
            await invoke("start_inventory_scan", {scanType});
        } catch (e) {
            setScanErr(String(e));
        }
    }

    // Background price refresh (runs every 30 min by itself).
    const [pr, setPr] = useState<{running: boolean; done: number; total: number; last_run: string | null; updated: number} | null>(null);
    useEffect(() => {
        const tick = () => invoke<typeof pr>("get_price_refresh").then(setPr).catch(() => {});
        tick();
        const id = window.setInterval(tick, 3000);
        return () => window.clearInterval(id);
    }, []);
    function ago(iso: string | null): string {
        if (!iso) return "not yet";
        const m = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
        return m < 1 ? "just now" : m < 60 ? `${m} min ago` : `${Math.round(m / 60)} h ago`;
    }

    const scanHotkey = hotkeys?.scan && hotkeys.scan_type === scanType ? hotkeyLabel(hotkeys.scan) : null;

    return (
        <div className="mx-auto max-w-5xl px-8 pb-28 pt-8">
            <div className="flex items-end justify-between gap-6">
                <div className="flex items-end gap-6">
                    {TABS.map(([k, label]) => (
                        <button
                            key={k}
                            onClick={() => setTab(k)}
                            className={`border-b-2 pb-2 text-sm transition-colors ${tab === k ? "border-emerald-400 text-white" : "border-transparent text-slate-500 hover:text-slate-300"}`}
                        >
                            {label}
                        </button>
                    ))}
                </div>
                {tab !== "trade" && (
                    <div className="flex items-center gap-2 pb-1.5">
                        <div className="relative">
                            <Search size={12} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-600" />
                            <input
                                value={search}
                                onChange={(e) => setSearch(e.target.value)}
                                placeholder="Filter"
                                className="w-44 rounded-full bg-white/5 py-1.5 pl-7 pr-7 text-xs text-slate-200 outline-none placeholder:text-slate-600 focus:bg-white/10"
                            />
                            {search && (
                                <button onClick={() => setSearch("")} className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-600 hover:text-white">
                                    <X size={12} />
                                </button>
                            )}
                        </div>
                        <button
                            onClick={() => invoke("refresh_prices_now").catch(() => {})}
                            disabled={pr?.running}
                            title={`Prices of everything you own update from warframe.market every 30 minutes. Last update: ${ago(pr?.last_run ?? null)}. Click to update now.`}
                            className="flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs text-slate-400 hover:bg-white/5 hover:text-white disabled:opacity-60"
                        >
                            {pr?.running ? <LoaderCircle size={12} className="animate-spin" /> : <RefreshCw size={12} />}
                            {pr?.running ? `Prices ${pr.done}/${pr.total}` : `Prices ${ago(pr?.last_run ?? null)}`}
                        </button>
                        <button
                            onClick={scan}
                            title={`Open ${tab === "arcanes" ? "Inventory > Arcanes" : "Inventory > Prime parts"} in Warframe first`}
                            className="flex items-center gap-1.5 rounded-full bg-white/10 px-3 py-1.5 text-xs text-white hover:bg-white/15"
                        >
                            <ScanLine size={12} /> Scan
                            {scanHotkey && <kbd className="font-mono text-[10px] text-slate-400">{scanHotkey}</kbd>}
                        </button>
                    </div>
                )}
            </div>
            <div className="h-px bg-white/5" />

            <div className="mt-4 space-y-1 text-xs">
                {scanErr && <p className="text-rose-400">{scanErr}</p>}
                {data.error && <p className="text-rose-400">{data.error}</p>}
                {!loggedIn && (
                    <p className="text-amber-300/90">
                        Connect warframe.market in{" "}
                        <button className="underline" onClick={() => navigate("/settings")}>Settings</button> to list items.
                    </p>
                )}
                {loggedIn && !visible && tab !== "trade" && (
                    <p className="text-amber-300/90">Buyers can't see your listings while you're {presence?.actual ?? "offline"}. Use the status button in the sidebar.</p>
                )}
            </div>

            <div className="mt-4">
                {!data.snap ? (
                    <p className="flex items-center gap-2 py-10 text-xs text-slate-500"><LoaderCircle size={12} className="animate-spin" /> Loading...</p>
                ) : tab === "primes" ? (
                    <PrimesTab data={data} search={search} wishlist={wishlist} toggleWish={toggleWish} />
                ) : tab === "arcanes" ? (
                    <ArcanesTab data={data} search={search} />
                ) : (
                    <TradeTab loggedIn={loggedIn} />
                )}
            </div>

            <SelectionBar canList={loggedIn} />
            <ReviewModal />
        </div>
    );
}
