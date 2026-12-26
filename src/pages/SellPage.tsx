import {useCallback, useEffect, useMemo, useState} from "react";
import {useNavigate} from "react-router-dom";
import {invoke} from "@tauri-apps/api/core";
import {open} from "@tauri-apps/plugin-shell";
import {
    Check,
    CircleCheck,
    CircleX,
    Coins,
    Download,
    ExternalLink,
    Layers,
    LoaderCircle,
    Minus,
    Package,
    Plus,
    RefreshCw,
    Search,
    ShoppingCart,
    Sparkles,
    TriangleAlert,
    X,
} from "lucide-react";
import {usePresence} from "../components/MarketStatus";
import {listen} from "@tauri-apps/api/event";
import {hotkeyLabel, useHotkeys} from "../lib/hotkeys";

// ─── Types ────────────────────────────────────────────────────────────────────

interface SetPart {
    name: string;
    slug: string;
    qty: number;
    ducats: number;
}

interface SetDef {
    set_name: string;
    set_slug: string;
    parts: SetPart[];
}

interface PriceInfo {
    avg?: number | null;
    buy?: number | null;
    sell?: number | null;
    ducats?: number | null;
}

interface Snapshot {
    inventory: {prime_parts?: string[]; counts?: {prime_parts?: Record<string, number>}} | null;
    sets: Record<string, SetDef> | null;
    prices: Record<string, PriceInfo> | null;
    ducats: Record<string, number> | null;
    items: {name: string; slug: string}[] | null;
    vault: Record<string, {category: string; vaulted: boolean}> | null;
}

interface LivePrice {
    sell: number | null; // cheapest online seller
    buy: number | null; // best online buyer
    sellers: number;
}

interface PartState extends SetPart {
    owned: number;
    left: number; // owned minus what complete sets use
}

interface SetAnalysis {
    base: string;
    def: SetDef;
    parts: PartState[];
    complete: number;
    missing: PartState[]; // parts short for the next set
    missingUnits: number;
    hasAny: boolean;
    vaulted: boolean | null;
    category: string | null;
}

interface Pick {
    key: string;
    kind: "set" | "part";
    name: string;
    slug: string;
    max: number;
    qty: number;
    price: number | null;
}

interface ExistingOrder {
    id: string;
    platinum: number;
    quantity: number;
}

type Section = "all" | "sets" | "near" | "loose";
type LooseSort = "price" | "ducats" | "name";
type RowResult = {state: "ok" | "error"; message: string};

// ─── Helpers ──────────────────────────────────────────────────────────────────

const WF_SUB_BP = /\b(Chassis|Neuroptics|Systems|Harness|Wings) Blueprint$/;
const API_DELAY_MS = 350; // warframe.market allows ~3 requests per second

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function PlatIcon({size = 13}: {size?: number}) {
    return <img src="/PlatinumLarge.webp" alt="plat" style={{width: size, height: size}} className="inline-block object-contain" />;
}

function DucatIcon({size = 13}: {size?: number}) {
    return <img src="/OrokinDucats.png" alt="ducats" style={{width: size, height: size}} className="inline-block object-contain" />;
}

function fmt(n: number | null | undefined): string {
    if (n === null || n === undefined || !isFinite(n)) return "?";
    return Math.round(n).toString();
}

/** Fallback when set_components.json is missing: group market items by set name (1 of each). */
function setsFromItemsList(items: {name: string; slug: string}[], ducats: Record<string, number>): Record<string, SetDef> {
    const out: Record<string, SetDef> = {};
    const setItems = items.filter((i) => i.name.endsWith(" Set") && i.name.includes(" Prime"));
    const byPrefix = [...items].sort((a, b) => a.name.localeCompare(b.name));
    for (const s of setItems) {
        const base = s.name.slice(0, -" Set".length);
        const parts = byPrefix
            .filter((i) => i.name.startsWith(base + " ") && !i.name.endsWith(" Set"))
            .map((i) => ({name: i.name, slug: i.slug, qty: 1, ducats: ducats[i.name] ?? 0}));
        if (parts.length > 0) out[base] = {set_name: s.name, set_slug: s.slug, parts};
    }
    return out;
}

// ─── Page ─────────────────────────────────────────────────────────────────────

export default function SellPage() {
    const navigate = useNavigate();
    const {presence} = usePresence(5000);
    const [snap, setSnap] = useState<Snapshot | null>(null);
    const [loadError, setLoadError] = useState<string | null>(null);
    const [setsBusy, setSetsBusy] = useState(false);
    const [setsMsg, setSetsMsg] = useState<string | null>(null);

    const [section, setSection] = useState<Section>("all");
    const [search, setSearch] = useState("");
    const [looseSort, setLooseSort] = useState<LooseSort>("price");

    const [live, setLive] = useState<Record<string, LivePrice>>({});
    const [fetching, setFetching] = useState<{done: number; total: number} | null>(null);
    const [undercut, setUndercut] = useState(true);

    const [picks, setPicks] = useState<Record<string, Pick>>({});
    const [reviewOpen, setReviewOpen] = useState(false);
    const [existing, setExisting] = useState<Record<string, ExistingOrder> | null>(null);
    const [existingErr, setExistingErr] = useState<string | null>(null);
    const [posting, setPosting] = useState(false);
    const [results, setResults] = useState<Record<string, RowResult>>({});

    const load = useCallback(async () => {
        try {
            const raw = await invoke<string>("read_sell_snapshot");
            setSnap(JSON.parse(raw));
            setLoadError(null);
        } catch (e) {
            setLoadError(String(e));
        }
    }, []);

    useEffect(() => {
        load();
        // Reload when a scan (from anywhere, including the in-game hotkey) finishes.
        const off = listen("inventory-scan-finished", () => load());
        return () => {
            off.then((f) => f());
        };
    }, [load]);

    const hotkeys = useHotkeys();
    const [scanError, setScanError] = useState<string | null>(null);
    async function startScan() {
        setScanError(null);
        try {
            await invoke("start_inventory_scan", {scanType: "prime_parts"});
        } catch (e) {
            setScanError(String(e));
        }
    }

    // ── Derived data ──────────────────────────────────────────────────────────

    const slugByName = useMemo(() => {
        const m = new Map<string, string>();
        for (const i of snap?.items ?? []) m.set(i.name, i.slug);
        return m;
    }, [snap]);

    const exactSets = !!snap?.sets && Object.keys(snap.sets).length > 0;

    const setDefs = useMemo<Record<string, SetDef>>(() => {
        if (!snap) return {};
        if (exactSets) return snap.sets as Record<string, SetDef>;
        return setsFromItemsList(snap.items ?? [], snap.ducats ?? {});
    }, [snap, exactSets]);

    const rawOwned = useCallback(
        (name: string): number => {
            const list = snap?.inventory?.prime_parts ?? [];
            const counts = snap?.inventory?.counts?.prime_parts ?? {};
            if (counts[name] !== undefined) return counts[name];
            return list.includes(name) ? 1 : 0;
        },
        [snap],
    );

    /** Owned count for a market part name. Warframe component blueprints can be
     *  stored as "X Chassis" or "X Chassis Blueprint" by the scan: same item. */
    const ownedOf = useCallback(
        (marketName: string): number => {
            const direct = rawOwned(marketName);
            if (WF_SUB_BP.test(marketName)) {
                return Math.max(direct, rawOwned(marketName.slice(0, -" Blueprint".length)));
            }
            return direct;
        },
        [rawOwned],
    );

    const analyses = useMemo<SetAnalysis[]>(() => {
        const out: SetAnalysis[] = [];
        for (const [base, def] of Object.entries(setDefs)) {
            const parts: PartState[] = def.parts.map((p) => ({
                ...p,
                ducats: p.ducats || snap?.ducats?.[p.name] || 0,
                owned: ownedOf(p.name),
                left: 0,
            }));
            if (parts.every((p) => p.owned === 0)) continue;
            const complete = Math.min(...parts.map((p) => Math.floor(p.owned / Math.max(1, p.qty))));
            for (const p of parts) p.left = p.owned - complete * p.qty;
            const missing = parts.filter((p) => p.left < p.qty);
            const missingUnits = missing.reduce((s, p) => s + (p.qty - p.left), 0);
            const meta = snap?.vault?.[base] ?? snap?.vault?.[def.set_name] ?? null;
            out.push({
                base,
                def,
                parts,
                complete,
                missing,
                missingUnits,
                hasAny: parts.some((p) => p.left > 0),
                vaulted: meta ? meta.vaulted : null,
                category: meta ? meta.category : null,
            });
        }
        return out.sort((a, b) => a.base.localeCompare(b.base));
    }, [setDefs, ownedOf, snap]);

    const priceOf = useCallback(
        (name: string): number | null => {
            const l = live[name];
            if (l && l.sell !== null) return l.sell;
            const p = snap?.prices?.[name];
            const v = p?.sell ?? p?.avg ?? null;
            return v === null || v === undefined ? null : Math.round(v);
        },
        [live, snap],
    );

    const slugOf = useCallback(
        (name: string, fallback?: string) => fallback || slugByName.get(name) || "",
        [slugByName],
    );

    const q = search.trim().toLowerCase();
    const matchQ = (s: string) => !q || s.toLowerCase().includes(q);

    const completeSets = analyses.filter((a) => a.complete > 0 && matchQ(a.base));
    const nearSets = analyses.filter((a) => a.hasAny && a.missingUnits === 1 && matchQ(a.base));

    const loose = useMemo(() => {
        const seen = new Set<string>();
        const rows: (PartState & {setBase: string; nearSet: boolean})[] = [];
        for (const a of analyses) {
            for (const p of a.parts) {
                if (p.left <= 0 || seen.has(p.name)) continue;
                seen.add(p.name);
                rows.push({...p, setBase: a.base, nearSet: a.missingUnits === 1});
            }
        }
        return rows;
    }, [analyses]);

    const looseShown = loose
        .filter((r) => matchQ(r.name))
        .sort((a, b) => {
            if (looseSort === "name") return a.name.localeCompare(b.name);
            if (looseSort === "ducats") return b.ducats - a.ducats;
            return (priceOf(b.name) ?? -1) - (priceOf(a.name) ?? -1);
        });

    const totals = useMemo(() => {
        let setsValue = 0;
        let setsCount = 0;
        for (const a of analyses) {
            if (a.complete <= 0) continue;
            setsCount += a.complete;
            setsValue += (priceOf(a.def.set_name) ?? 0) * a.complete;
        }
        let looseValue = 0;
        let looseDucats = 0;
        let looseCount = 0;
        for (const r of loose) {
            looseCount += r.left;
            looseValue += (priceOf(r.name) ?? 0) * r.left;
            looseDucats += r.ducats * r.left;
        }
        return {setsValue, setsCount, looseValue, looseCount, looseDucats};
    }, [analyses, loose, priceOf]);

    const inventoryEmpty = (snap?.inventory?.prime_parts ?? []).length === 0;

    // ── Actions ───────────────────────────────────────────────────────────────

    async function downloadSets(full = false) {
        setSetsBusy(true);
        setSetsMsg("Downloading set data from warframe.market (about a minute the first time)...");
        try {
            const msg = await invoke<string>("build_set_components", {full});
            setSetsMsg(msg);
            await load();
        } catch (e) {
            setSetsMsg(String(e));
        } finally {
            setSetsBusy(false);
        }
    }

    async function changeCount(marketName: string, next: number) {
        const n = Math.max(0, Math.min(9999, next));
        try {
            await invoke("set_inventory_count", {scanType: "prime_parts", name: marketName, count: n});
            // The scan may also have stored the crafted-looking name of a warframe
            // component blueprint. Fold it into the market name so it isn't counted twice.
            if (WF_SUB_BP.test(marketName)) {
                const alt = marketName.slice(0, -" Blueprint".length);
                if (rawOwned(alt) > 0) {
                    await invoke("set_inventory_count", {scanType: "prime_parts", name: alt, count: 0});
                }
            }
            await load();
        } catch (e) {
            setLoadError(String(e));
        }
    }

    function togglePick(p: Omit<Pick, "qty" | "price"> & {qty?: number}) {
        setPicks((prev) => {
            const next = {...prev};
            if (next[p.key]) {
                delete next[p.key];
            } else {
                const price = priceOf(p.name);
                next[p.key] = {...p, qty: p.qty ?? p.max, price: price === null ? null : suggested(price)};
            }
            return next;
        });
    }

    function suggested(lowest: number): number {
        return Math.max(1, undercut ? lowest - 1 : lowest);
    }

    function pickSet(a: SetAnalysis) {
        togglePick({key: `set:${a.base}`, kind: "set", name: a.def.set_name, slug: slugOf(a.def.set_name, a.def.set_slug), max: a.complete});
    }

    function pickPartsInstead(a: SetAnalysis) {
        setPicks((prev) => {
            const next = {...prev};
            delete next[`set:${a.base}`];
            for (const p of a.parts) {
                if (p.owned <= 0) continue;
                const price = priceOf(p.name);
                next[`part:${p.name}`] = {
                    key: `part:${p.name}`,
                    kind: "part",
                    name: p.name,
                    slug: slugOf(p.name, p.slug),
                    max: p.owned,
                    qty: p.owned,
                    price: price === null ? null : suggested(price),
                };
            }
            return next;
        });
    }

    function pickLoose(r: PartState) {
        togglePick({key: `part:${r.name}`, kind: "part", name: r.name, slug: slugOf(r.name, r.slug), max: r.left});
    }

    function selectAllLoose() {
        setPicks((prev) => {
            const next = {...prev};
            for (const r of looseShown) {
                const key = `part:${r.name}`;
                if (next[key]) continue;
                const price = priceOf(r.name);
                next[key] = {key, kind: "part", name: r.name, slug: slugOf(r.name, r.slug), max: r.left, qty: r.left, price: price === null ? null : suggested(price)};
            }
            return next;
        });
    }

    function selectAllSets() {
        setPicks((prev) => {
            const next = {...prev};
            for (const a of completeSets) {
                const key = `set:${a.base}`;
                if (next[key]) continue;
                const price = priceOf(a.def.set_name);
                next[key] = {key, kind: "set", name: a.def.set_name, slug: slugOf(a.def.set_name, a.def.set_slug), max: a.complete, qty: a.complete, price: price === null ? null : suggested(price)};
            }
            return next;
        });
    }

    /** Fetch live prices for the given items, one at a time (API rate limit). */
    async function fetchLive(targets: {name: string; slug: string}[], applyToPicks: boolean) {
        const list = targets.filter((t) => t.slug);
        if (list.length === 0) return;
        setFetching({done: 0, total: list.length});
        const got: Record<string, LivePrice> = {};
        for (let i = 0; i < list.length; i++) {
            const t = list[i];
            try {
                const raw = await invoke<string>("fetch_market_top", {slug: t.slug, rank: null});
                const data = JSON.parse(raw)?.data;
                const sell: {platinum: number}[] = data?.sell ?? [];
                const buy: {platinum: number}[] = data?.buy ?? [];
                const lp: LivePrice = {sell: sell[0]?.platinum ?? null, buy: buy[0]?.platinum ?? null, sellers: sell.length};
                got[t.name] = lp;
                setLive((prev) => ({...prev, [t.name]: lp}));
                if (lp.sell !== null || lp.buy !== null) {
                    invoke("save_item_price", {name: t.name, buy: lp.buy, sell: lp.sell}).catch(() => {});
                }
            } catch {
                /* keep cached price */
            }
            setFetching({done: i + 1, total: list.length});
            if (i < list.length - 1) await sleep(API_DELAY_MS);
        }
        if (applyToPicks) {
            setPicks((prev) => {
                const next = {...prev};
                for (const k of Object.keys(next)) {
                    const lp = got[next[k].name];
                    if (lp?.sell != null) next[k] = {...next[k], price: suggested(lp.sell)};
                    else if (lp && lp.sell === null && lp.buy != null && next[k].price === null) {
                        // Nobody online is selling: start a bit above the best buyer.
                        next[k] = {...next[k], price: Math.max(1, lp.buy + 2)};
                    }
                }
                return next;
            });
        }
        setFetching(null);
    }

    async function openReview() {
        setReviewOpen(true);
        setResults({});
        setExisting(null);
        setExistingErr(null);
        // Small batches: get fresh prices for everything. Big batches would take
        // a while (about 3 items per second), so only fill in what has no price.
        const all = Object.values(picks);
        const targets = all.length <= 40 ? all : all.filter((p) => p.price === null);
        if (targets.length > 0) {
            await fetchLive(targets.map((p) => ({name: p.name, slug: p.slug})), true);
        }
        try {
            const raw = await invoke<string>("wfmarket_get_orders");
            const list: {id: string; type: string; platinum: number; quantity: number; item?: {slug: string}}[] =
                JSON.parse(raw)?.data ?? [];
            const map: Record<string, ExistingOrder> = {};
            for (const o of list) {
                if (o.type === "sell" && o.item?.slug) map[o.item.slug] = {id: o.id, platinum: o.platinum, quantity: o.quantity};
            }
            setExisting(map);
        } catch (e) {
            setExisting({});
            setExistingErr(String(e));
        }
    }

    async function postAll() {
        setPosting(true);
        const rows = Object.values(picks);
        for (let i = 0; i < rows.length; i++) {
            const p = rows[i];
            if (results[p.key]?.state === "ok") continue;
            if (!p.slug || !p.price || p.qty <= 0) {
                setResults((r) => ({...r, [p.key]: {state: "error", message: !p.slug ? "No market item found" : "Set a price first"}}));
                continue;
            }
            const ex = existing?.[p.slug];
            try {
                if (ex) {
                    await invoke("wfmarket_update_order", {id: ex.id, platinum: p.price, quantity: p.qty, visible: true, rank: null});
                    setResults((r) => ({...r, [p.key]: {state: "ok", message: `Updated (was ${ex.quantity} at ${ex.platinum}p)`}}));
                } else {
                    await invoke("wfmarket_create_sell_order", {itemSlug: p.slug, platinum: p.price, quantity: p.qty, rank: null});
                    setResults((r) => ({...r, [p.key]: {state: "ok", message: "Listed"}}));
                }
            } catch (e) {
                setResults((r) => ({...r, [p.key]: {state: "error", message: String(e).slice(0, 160)}}));
            }
            if (i < rows.length - 1) await sleep(API_DELAY_MS);
        }
        setPosting(false);
    }

    function closeReview() {
        // Clear what was listed successfully; keep failures so they can be retried.
        setPicks((prev) => {
            const next = {...prev};
            for (const [k, r] of Object.entries(results)) if (r.state === "ok") delete next[k];
            return next;
        });
        setReviewOpen(false);
    }

    const pickList = Object.values(picks);
    const pickTotal = pickList.reduce((s, p) => s + (p.price ?? 0) * p.qty, 0);
    const loggedIn = presence?.logged_in ?? false;
    const sellingVisible = presence?.actual === "online" || presence?.actual === "ingame";

    // ── Render ────────────────────────────────────────────────────────────────

    if (loadError && !snap) {
        return <div className="p-6 text-sm text-rose-400">Could not load data: {loadError}</div>;
    }
    if (!snap) {
        return (
            <div className="flex items-center gap-2 p-6 text-sm text-slate-400">
                <LoaderCircle size={16} className="animate-spin" /> Loading...
            </div>
        );
    }

    const showSets = section === "all" || section === "sets";
    const showNear = section === "all" || section === "near";
    const showLoose = section === "all" || section === "loose";

    return (
        <div className="wf-page space-y-5 p-6 pb-28">
            {/* Header */}
            <div className="flex flex-wrap items-start justify-between gap-4 rounded-xl border border-[#1e1e2d] bg-gradient-to-r from-[#111119] to-[#12121e] p-5">
                <div>
                    <h1 className="flex items-center gap-2 text-xl font-bold tracking-tight text-slate-100">
                        <ShoppingCart size={20} className="text-emerald-400" />
                        Sell Primes
                    </h1>
                    <p className="mt-1 text-xs text-slate-400">
                        Your scanned prime parts, grouped into complete sets, sets one part away, and loose parts.
                    </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                    <button
                        onClick={startScan}
                        title="Open Inventory > Prime parts in Warframe first. WFHub switches to the game, scrolls through the list and comes back with the results."
                        className="flex items-center gap-2 rounded-lg border border-cyan-500/30 bg-cyan-950/40 px-3 py-2 text-xs font-semibold text-cyan-300 hover:bg-cyan-900/40"
                    >
                        <Package size={13} /> Scan primes
                        {hotkeys?.scan && hotkeys.scan_type === "prime_parts" && (
                            <kbd className="rounded border border-cyan-500/30 px-1 font-mono text-[10px]">{hotkeyLabel(hotkeys.scan)}</kbd>
                        )}
                    </button>
                    <button
                        onClick={() => fetchLive(
                            [
                                ...completeSets.map((a) => ({name: a.def.set_name, slug: slugOf(a.def.set_name, a.def.set_slug)})),
                                ...nearSets.flatMap((a) => a.missing.map((m) => ({name: m.name, slug: slugOf(m.name, m.slug)}))),
                                ...looseShown.map((r) => ({name: r.name, slug: slugOf(r.name, r.slug)})),
                            ],
                            true,
                        )}
                        disabled={!!fetching}
                        title="Asks warframe.market for the cheapest online seller of every item on this page. About 3 items per second."
                        className="flex items-center gap-2 rounded-lg border border-emerald-500/30 bg-emerald-950/40 px-3 py-2 text-xs font-semibold text-emerald-300 hover:bg-emerald-900/40 disabled:opacity-50"
                    >
                        <RefreshCw size={13} className={fetching ? "animate-spin" : ""} />
                        {fetching ? `Prices ${fetching.done}/${fetching.total}` : "Live prices"}
                    </button>
                </div>
            </div>

            {scanError && <Banner tone="amber">{scanError}</Banner>}

            {/* Warnings */}
            {!loggedIn && (
                <Banner tone="amber">
                    Connect your warframe.market account in{" "}
                    <button className="underline" onClick={() => navigate("/settings")}>Settings</button> to list items.
                </Banner>
            )}
            {loggedIn && !sellingVisible && (
                <Banner tone="amber">
                    Buyers can't see your orders while you show as {presence?.actual ?? "offline"}. Set your status to Auto,
                    In game or Online with the status button in the sidebar.
                </Banner>
            )}
            {!exactSets && (
                <Banner tone="amber">
                    <span>
                        Set data isn't downloaded yet, so every part counts as 1 per set. Some sets need 2 of a part, so
                        download it for exact results.
                    </span>
                    <button
                        onClick={() => downloadSets(false)}
                        disabled={setsBusy}
                        className="ml-3 inline-flex items-center gap-1.5 rounded-md border border-amber-500/40 px-2.5 py-1 font-semibold hover:bg-amber-900/30 disabled:opacity-50"
                    >
                        {setsBusy ? <LoaderCircle size={12} className="animate-spin" /> : <Download size={12} />}
                        Download set data
                    </button>
                </Banner>
            )}
            {setsMsg && <p className="text-[11px] text-slate-500">{setsMsg}</p>}
            {inventoryEmpty && (
                <Banner tone="slate">
                    No prime parts scanned yet. Open the{" "}
                    <button className="underline" onClick={() => navigate("/inventory")}>Inventory</button> page, pick
                    Primes, and run a scan with Warframe's inventory open.
                </Banner>
            )}

            {/* Stats */}
            <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
                <Stat label="Complete sets" value={totals.setsCount.toString()} sub={<><PlatIcon /> ~{fmt(totals.setsValue)}</>} />
                <Stat label="One part away" value={nearSets.length.toString()} sub="sets you could finish" />
                <Stat label="Loose parts" value={totals.looseCount.toString()} sub={<><PlatIcon /> ~{fmt(totals.looseValue)}</>} />
                <Stat label="Loose as ducats" value={fmt(totals.looseDucats)} sub={<><DucatIcon /> at Baro</>} />
            </div>

            {/* Toolbar */}
            <div className="flex flex-wrap items-center gap-2">
                {([
                    ["all", "Everything"],
                    ["sets", `Complete sets (${completeSets.length})`],
                    ["near", `One part away (${nearSets.length})`],
                    ["loose", `Loose parts (${looseShown.length})`],
                ] as [Section, string][]).map(([k, label]) => (
                    <button
                        key={k}
                        onClick={() => setSection(k)}
                        className={`rounded-md border px-3 py-1.5 text-xs font-semibold ${
                            section === k ? "border-cyan-500/30 bg-cyan-950/40 text-cyan-300" : "border-slate-800 text-slate-400 hover:text-slate-200"
                        }`}
                    >
                        {label}
                    </button>
                ))}
                <div className="relative ml-auto">
                    <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-500" />
                    <input
                        value={search}
                        onChange={(e) => setSearch(e.target.value)}
                        placeholder="Search..."
                        className="w-52 rounded-md border border-slate-800 bg-slate-950 py-1.5 pl-8 pr-2 text-xs text-slate-200 outline-none focus:border-cyan-600"
                    />
                </div>
            </div>

            {/* Complete sets */}
            {showSets && (
                <SectionBox
                    icon={<Layers size={15} className="text-emerald-400" />}
                    title="Complete sets"
                    hint="Sell as a set, or as separate parts when the parts add up to more."
                    action={completeSets.length > 0 ? <SmallBtn onClick={selectAllSets}>Select all sets</SmallBtn> : null}
                    empty={completeSets.length === 0 ? "No complete sets." : null}
                >
                    <div className="grid grid-cols-1 gap-3 xl:grid-cols-2">
                        {completeSets.map((a) => {
                            const setPrice = priceOf(a.def.set_name);
                            const partsSum = a.parts.reduce((s, p) => s + (priceOf(p.name) ?? 0) * p.qty, 0);
                            const partsBetter = setPrice !== null && partsSum > setPrice * 1.1;
                            const picked = !!picks[`set:${a.base}`];
                            return (
                                <div
                                    key={a.base}
                                    className={`rounded-lg border p-3 ${picked ? "border-emerald-500/40 bg-emerald-950/20" : "border-[#1e1e2d] bg-[#0d0d12]"}`}
                                >
                                    <div className="flex items-start justify-between gap-3">
                                        <div className="min-w-0">
                                            <div className="flex items-center gap-2">
                                                <span className="truncate text-sm font-semibold text-slate-100">{a.def.set_name}</span>
                                                {a.complete > 1 && <span className="rounded bg-emerald-900/50 px-1.5 text-[10px] font-bold text-emerald-300">×{a.complete}</span>}
                                                <VaultBadge vaulted={a.vaulted} />
                                            </div>
                                            <div className="mt-1 flex flex-wrap items-center gap-3 text-[11px] text-slate-400">
                                                <span>Set <PlatIcon /> <b className="text-slate-200">{fmt(setPrice)}</b></span>
                                                <span>Parts <PlatIcon /> <b className={partsBetter ? "text-amber-300" : "text-slate-300"}>{fmt(partsSum)}</b></span>
                                            </div>
                                        </div>
                                        <PickBtn picked={picked} onClick={() => pickSet(a)} label={`List set${a.complete > 1 ? ` ×${a.complete}` : ""}`} />
                                    </div>
                                    <PartList parts={a.parts} priceOf={priceOf} onCount={changeCount} />
                                    {partsBetter && (
                                        <button onClick={() => pickPartsInstead(a)} className="mt-2 flex items-center gap-1.5 text-[11px] font-semibold text-amber-300 hover:underline">
                                            <Sparkles size={12} /> Parts are worth more: list the parts instead
                                        </button>
                                    )}
                                </div>
                            );
                        })}
                    </div>
                </SectionBox>
            )}

            {/* One part away */}
            {showNear && (
                <SectionBox
                    icon={<TriangleAlert size={15} className="text-amber-400" />}
                    title="One part away"
                    hint="Buy the missing part to finish the set, or sell what you have as loose parts."
                    empty={nearSets.length === 0 ? "No sets one part away." : null}
                >
                    <div className="grid grid-cols-1 gap-3 xl:grid-cols-2">
                        {nearSets.map((a) => {
                            const miss = a.missing[0];
                            const missCost = priceOf(miss.name);
                            const setPrice = priceOf(a.def.set_name);
                            const haveSum = a.parts.reduce((s, p) => s + (priceOf(p.name) ?? 0) * Math.min(p.left, p.qty), 0);
                            const worth = setPrice !== null && missCost !== null ? setPrice - missCost : null;
                            return (
                                <div key={a.base} className="rounded-lg border border-[#1e1e2d] bg-[#0d0d12] p-3">
                                    <div className="flex items-start justify-between gap-3">
                                        <div className="min-w-0">
                                            <div className="flex items-center gap-2">
                                                <span className="truncate text-sm font-semibold text-slate-100">{a.def.set_name}</span>
                                                <VaultBadge vaulted={a.vaulted} />
                                            </div>
                                            <p className="mt-1 text-[11px] text-slate-400">
                                                Missing <b className="text-amber-300">{miss.name.replace(a.base + " ", "")}</b>
                                                {miss.qty > 1 && <> (need {miss.qty}, have {miss.left})</>} · buy for <PlatIcon /> {fmt(missCost)}
                                            </p>
                                            {worth !== null && (
                                                <p className="text-[11px] text-slate-500">
                                                    Finished set {fmt(setPrice)}p minus the part = <b className={worth > haveSum ? "text-emerald-300" : "text-slate-300"}>{fmt(worth)}p</b>
                                                    {" "}vs {fmt(haveSum)}p selling your parts loose
                                                </p>
                                            )}
                                        </div>
                                        <button
                                            onClick={() => open(`https://warframe.market/items/${slugOf(miss.name, miss.slug)}`)}
                                            className="flex shrink-0 items-center gap-1.5 rounded-md border border-slate-800 px-2.5 py-1.5 text-[11px] font-semibold text-slate-300 hover:text-white"
                                        >
                                            Buy part <ExternalLink size={11} />
                                        </button>
                                    </div>
                                    <PartList parts={a.parts} priceOf={priceOf} onCount={changeCount} highlight={new Set(a.missing.map((m) => m.name))} />
                                </div>
                            );
                        })}
                    </div>
                </SectionBox>
            )}

            {/* Loose parts */}
            {showLoose && (
                <SectionBox
                    icon={<Coins size={15} className="text-cyan-400" />}
                    title="Loose parts"
                    hint="Parts not used by a complete set. Cheap parts with high ducats are often better at Baro."
                    action={
                        <div className="flex items-center gap-2">
                            <select
                                value={looseSort}
                                onChange={(e) => setLooseSort(e.target.value as LooseSort)}
                                className="rounded-md border border-slate-800 bg-slate-950 px-2 py-1 text-[11px] text-slate-300"
                            >
                                <option value="price">Sort: price</option>
                                <option value="ducats">Sort: ducats</option>
                                <option value="name">Sort: name</option>
                            </select>
                            {looseShown.length > 0 && <SmallBtn onClick={selectAllLoose}>Select all</SmallBtn>}
                        </div>
                    }
                    empty={looseShown.length === 0 ? "No loose parts." : null}
                >
                    <div className="overflow-hidden rounded-lg border border-[#1e1e2d]">
                        <table className="w-full text-left text-xs">
                            <thead className="bg-[#0d0d12] text-[10px] uppercase tracking-wider text-slate-500">
                                <tr>
                                    <th className="w-8 px-3 py-2" />
                                    <th className="px-3 py-2">Part</th>
                                    <th className="px-3 py-2 text-center">Owned</th>
                                    <th className="px-3 py-2 text-right">Price</th>
                                    <th className="px-3 py-2 text-right">Ducats</th>
                                    <th className="px-3 py-2 text-right">Ducats per plat</th>
                                </tr>
                            </thead>
                            <tbody>
                                {looseShown.map((r) => {
                                    const key = `part:${r.name}`;
                                    const picked = !!picks[key];
                                    const price = priceOf(r.name);
                                    const ratio = price && r.ducats ? r.ducats / price : null;
                                    return (
                                        <tr key={r.name} className={`border-t border-[#1e1e2d] ${picked ? "bg-emerald-950/20" : "hover:bg-slate-900/30"}`}>
                                            <td className="px-3 py-2">
                                                <Checkbox checked={picked} onClick={() => pickLoose(r)} />
                                            </td>
                                            <td className="px-3 py-2">
                                                <span className="text-slate-200">{r.name}</span>
                                                {r.nearSet ? (
                                                    <span className="ml-2 rounded bg-amber-900/40 px-1.5 py-0.5 text-[9px] font-bold text-amber-300">SET NEARLY DONE</span>
                                                ) : null}
                                            </td>
                                            <td className="px-3 py-2">
                                                <Counter value={r.owned} sub={r.left !== r.owned ? `${r.left} spare` : undefined} onChange={(n) => changeCount(r.name, n)} />
                                            </td>
                                            <td className="px-3 py-2 text-right text-slate-200">
                                                <PlatIcon /> {fmt(price)}
                                                {live[r.name] && <span className="ml-1 text-[9px] text-emerald-400">live</span>}
                                            </td>
                                            <td className="px-3 py-2 text-right text-slate-300">
                                                <DucatIcon /> {r.ducats || "?"}
                                            </td>
                                            <td className={`px-3 py-2 text-right ${ratio !== null && ratio >= 10 ? "font-semibold text-amber-300" : "text-slate-500"}`}>
                                                {ratio === null ? "-" : ratio.toFixed(1)}
                                            </td>
                                        </tr>
                                    );
                                })}
                            </tbody>
                        </table>
                    </div>
                </SectionBox>
            )}

            {exactSets && (
                <p className="text-[11px] text-slate-600">
                    Set data from warframe.market.{" "}
                    <button className="underline hover:text-slate-400" onClick={() => downloadSets(false)} disabled={setsBusy}>
                        Check for new sets
                    </button>
                </p>
            )}

            {/* Selection bar */}
            {pickList.length > 0 && !reviewOpen && (
                <div className="fixed bottom-4 left-1/2 z-40 flex -translate-x-1/2 items-center gap-4 rounded-xl border border-emerald-500/30 bg-[#0d0d12]/95 px-5 py-3 shadow-2xl backdrop-blur">
                    <span className="text-xs text-slate-300">
                        <b className="text-slate-100">{pickList.length}</b> selected · <PlatIcon /> ~{fmt(pickTotal)}
                    </span>
                    <label className="flex cursor-pointer items-center gap-1.5 text-[11px] text-slate-400">
                        <input type="checkbox" checked={undercut} onChange={(e) => setUndercut(e.target.checked)} />
                        Undercut by 1
                    </label>
                    <SmallBtn onClick={() => setPicks({})}>Clear</SmallBtn>
                    <button
                        onClick={openReview}
                        disabled={!loggedIn}
                        title={loggedIn ? "" : "Connect warframe.market in Settings first"}
                        className="flex items-center gap-2 rounded-lg bg-emerald-600 px-4 py-2 text-xs font-bold text-white hover:bg-emerald-500 disabled:opacity-40"
                    >
                        <ShoppingCart size={13} /> Review and list
                    </button>
                </div>
            )}

            {/* Review modal */}
            {reviewOpen && (
                <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-6">
                    <div className="flex max-h-full w-full max-w-3xl flex-col rounded-xl border border-slate-800 bg-[#0d0d12] shadow-2xl">
                        <div className="flex items-center justify-between border-b border-slate-800 px-5 py-4">
                            <div>
                                <h2 className="text-sm font-bold text-slate-100">Review your listings</h2>
                                <p className="text-[11px] text-slate-500">
                                    Check each price and quantity. Items you already sell get their order updated instead of a duplicate.
                                </p>
                            </div>
                            <button onClick={closeReview} disabled={posting} className="text-slate-500 hover:text-white disabled:opacity-40">
                                <X size={16} />
                            </button>
                        </div>
                        <div className="custom-scrollbar flex-1 overflow-y-auto px-5 py-3">
                            {fetching && (
                                <p className="mb-2 flex items-center gap-2 text-[11px] text-slate-400">
                                    <LoaderCircle size={12} className="animate-spin" /> Getting live prices {fetching.done}/{fetching.total}
                                </p>
                            )}
                            {existing === null && (
                                <p className="mb-2 flex items-center gap-2 text-[11px] text-slate-400">
                                    <LoaderCircle size={12} className="animate-spin" /> Checking your current orders...
                                </p>
                            )}
                            {existingErr && <p className="mb-2 text-[11px] text-amber-400">Couldn't read your current orders ({existingErr}). New orders will be created.</p>}
                            <table className="w-full text-left text-xs">
                                <thead className="text-[10px] uppercase tracking-wider text-slate-500">
                                    <tr>
                                        <th className="py-2">Item</th>
                                        <th className="py-2 text-center">Qty</th>
                                        <th className="py-2 text-center">Price each</th>
                                        <th className="py-2 text-right">Cheapest online</th>
                                        <th className="py-2 text-right">Status</th>
                                        <th className="w-6" />
                                    </tr>
                                </thead>
                                <tbody>
                                    {pickList.map((p) => {
                                        const lp = live[p.name];
                                        const ex = existing?.[p.slug];
                                        const res = results[p.key];
                                        const low = lp?.sell ?? null;
                                        const tooHigh = low !== null && p.price !== null && p.price > low * 1.5;
                                        const tooLow = low !== null && p.price !== null && p.price < low * 0.6;
                                        return (
                                            <tr key={p.key} className="border-t border-slate-800/70">
                                                <td className="py-2 pr-2">
                                                    <div className="text-slate-200">{p.name}</div>
                                                    {!p.slug && <div className="text-[10px] text-rose-400">Not found on warframe.market</div>}
                                                </td>
                                                <td className="py-2 text-center">
                                                    <NumInput
                                                        value={p.qty}
                                                        min={1}
                                                        max={Math.max(p.max, 1)}
                                                        onChange={(v) => setPicks((prev) => ({...prev, [p.key]: {...prev[p.key], qty: v}}))}
                                                    />
                                                    <div className="text-[9px] text-slate-600">of {p.max}</div>
                                                </td>
                                                <td className="py-2 text-center">
                                                    <NumInput
                                                        value={p.price ?? 0}
                                                        min={1}
                                                        max={99999}
                                                        warn={tooHigh || tooLow || p.price === null}
                                                        onChange={(v) => setPicks((prev) => ({...prev, [p.key]: {...prev[p.key], price: v}}))}
                                                    />
                                                    {(tooHigh || tooLow) && (
                                                        <div className="text-[9px] text-amber-400">{tooHigh ? "well above market" : "well below market"}</div>
                                                    )}
                                                </td>
                                                <td className="py-2 text-right text-slate-400">
                                                    {low !== null ? <><PlatIcon /> {low}</> : lp ? "nobody online" : "?"}
                                                    {lp && <div className="text-[9px] text-slate-600">{lp.sellers} sellers online</div>}
                                                </td>
                                                <td className="py-2 text-right">
                                                    {res ? (
                                                        <span className={`inline-flex items-center gap-1 text-[11px] ${res.state === "ok" ? "text-emerald-400" : "text-rose-400"}`} title={res.message}>
                                                            {res.state === "ok" ? <CircleCheck size={12} /> : <CircleX size={12} />}
                                                            <span className="max-w-[160px] truncate">{res.message}</span>
                                                        </span>
                                                    ) : ex ? (
                                                        <span className="text-[11px] text-cyan-400">update order ({ex.quantity} at {ex.platinum}p)</span>
                                                    ) : (
                                                        <span className="text-[11px] text-slate-500">new order</span>
                                                    )}
                                                </td>
                                                <td className="py-2 text-right">
                                                    <button
                                                        disabled={posting}
                                                        onClick={() => setPicks((prev) => { const n = {...prev}; delete n[p.key]; return n; })}
                                                        className="text-slate-600 hover:text-rose-400 disabled:opacity-40"
                                                    >
                                                        <X size={13} />
                                                    </button>
                                                </td>
                                            </tr>
                                        );
                                    })}
                                </tbody>
                            </table>
                        </div>
                        <div className="flex items-center justify-between border-t border-slate-800 px-5 py-4">
                            <span className="text-xs text-slate-400">
                                Total <PlatIcon /> <b className="text-slate-100">{fmt(pickTotal)}</b> for {pickList.reduce((s, p) => s + p.qty, 0)} items
                            </span>
                            <div className="flex items-center gap-2">
                                <SmallBtn onClick={() => fetchLive(pickList.map((p) => ({name: p.name, slug: p.slug})), true)} disabled={!!fetching || posting}>
                                    Refresh prices
                                </SmallBtn>
                                {Object.values(results).length > 0 && !posting ? (
                                    <button onClick={closeReview} className="rounded-lg bg-slate-700 px-4 py-2 text-xs font-bold text-white hover:bg-slate-600">
                                        Done
                                    </button>
                                ) : null}
                                <button
                                    onClick={postAll}
                                    disabled={posting || existing === null || !!fetching || pickList.length === 0 || pickList.every((p) => results[p.key]?.state === "ok")}
                                    className="flex items-center gap-2 rounded-lg bg-emerald-600 px-4 py-2 text-xs font-bold text-white hover:bg-emerald-500 disabled:opacity-40"
                                >
                                    {posting ? <LoaderCircle size={13} className="animate-spin" /> : <Check size={13} />}
                                    {Object.values(results).some((r) => r.state === "error") ? "Retry failed" : `List ${pickList.length} on warframe.market`}
                                </button>
                            </div>
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
}

// ─── Small components ─────────────────────────────────────────────────────────

function Banner({tone, children}: {tone: "amber" | "slate"; children: React.ReactNode}) {
    const cls = tone === "amber" ? "border-amber-500/25 bg-amber-950/30 text-amber-200" : "border-slate-800 bg-slate-900/40 text-slate-300";
    return <div className={`flex flex-wrap items-center rounded-lg border px-4 py-2.5 text-xs ${cls}`}>{children}</div>;
}

function Stat({label, value, sub}: {label: string; value: string; sub: React.ReactNode}) {
    return (
        <div className="rounded-lg border border-[#1e1e2d] bg-[#0d0d12] p-3">
            <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500">{label}</div>
            <div className="mt-1 text-xl font-bold text-slate-100">{value}</div>
            <div className="text-[11px] text-slate-400">{sub}</div>
        </div>
    );
}

function SectionBox({icon, title, hint, action, empty, children}: {
    icon: React.ReactNode;
    title: string;
    hint: string;
    action?: React.ReactNode;
    empty: string | null;
    children: React.ReactNode;
}) {
    return (
        <section className="space-y-3">
            <div className="flex flex-wrap items-end justify-between gap-2">
                <div>
                    <h2 className="flex items-center gap-2 text-sm font-bold text-slate-100">{icon}{title}</h2>
                    <p className="text-[11px] text-slate-500">{hint}</p>
                </div>
                {action}
            </div>
            {empty ? <p className="rounded-lg border border-dashed border-slate-800 p-4 text-center text-xs text-slate-600">{empty}</p> : children}
        </section>
    );
}

function SmallBtn({onClick, children, disabled}: {onClick: () => void; children: React.ReactNode; disabled?: boolean}) {
    return (
        <button
            onClick={onClick}
            disabled={disabled}
            className="rounded-md border border-slate-800 px-2.5 py-1 text-[11px] font-semibold text-slate-300 hover:border-slate-700 hover:text-white disabled:opacity-40"
        >
            {children}
        </button>
    );
}

function PickBtn({picked, onClick, label}: {picked: boolean; onClick: () => void; label: string}) {
    return (
        <button
            onClick={onClick}
            className={`flex shrink-0 items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-[11px] font-semibold ${
                picked ? "border-emerald-500/50 bg-emerald-900/40 text-emerald-300" : "border-slate-700 text-slate-300 hover:border-emerald-600 hover:text-white"
            }`}
        >
            {picked ? <Check size={12} /> : <Plus size={12} />}
            {picked ? "Selected" : label}
        </button>
    );
}

function Checkbox({checked, onClick}: {checked: boolean; onClick: () => void}) {
    return (
        <button
            onClick={onClick}
            className={`flex h-4 w-4 items-center justify-center rounded border ${checked ? "border-emerald-500 bg-emerald-600" : "border-slate-600 hover:border-slate-400"}`}
        >
            {checked && <Check size={11} className="text-white" />}
        </button>
    );
}

function VaultBadge({vaulted}: {vaulted: boolean | null}) {
    if (vaulted === null) return null;
    return vaulted ? (
        <span className="rounded bg-violet-900/40 px-1.5 py-0.5 text-[9px] font-bold text-violet-300">VAULTED</span>
    ) : (
        <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[9px] font-bold text-slate-400">UNVAULTED</span>
    );
}

function Counter({value, sub, onChange}: {value: number; sub?: string; onChange: (n: number) => void}) {
    return (
        <div className="flex flex-col items-center">
            <div className="flex items-center gap-1">
                <button onClick={() => onChange(value - 1)} className="rounded p-0.5 text-slate-500 hover:bg-slate-800 hover:text-white" title="I have one less">
                    <Minus size={11} />
                </button>
                <span className="w-6 text-center font-semibold text-slate-200">{value}</span>
                <button onClick={() => onChange(value + 1)} className="rounded p-0.5 text-slate-500 hover:bg-slate-800 hover:text-white" title="I have one more">
                    <Plus size={11} />
                </button>
            </div>
            {sub && <span className="text-[9px] text-slate-600">{sub}</span>}
        </div>
    );
}

function PartList({parts, priceOf, onCount, highlight}: {
    parts: PartState[];
    priceOf: (n: string) => number | null;
    onCount: (name: string, n: number) => void;
    highlight?: Set<string>;
}) {
    return (
        <div className="mt-2.5 space-y-1">
            {parts.map((p) => {
                const short = p.owned < p.qty;
                const hl = highlight?.has(p.name);
                return (
                    <div
                        key={p.name}
                        className={`flex items-center justify-between rounded px-2 py-1 text-[11px] ${hl ? "bg-amber-950/30" : "bg-slate-900/30"}`}
                    >
                        <span className={`truncate ${short ? "text-amber-300" : "text-slate-300"}`}>
                            {p.name}
                            {p.qty > 1 && <span className="ml-1 text-slate-500">(set needs {p.qty})</span>}
                        </span>
                        <div className="flex shrink-0 items-center gap-3">
                            <span className="text-slate-500"><PlatIcon size={11} /> {fmt(priceOf(p.name))}</span>
                            <span className="text-slate-500"><DucatIcon size={11} /> {p.ducats || "?"}</span>
                            <Counter value={p.owned} onChange={(n) => onCount(p.name, n)} />
                        </div>
                    </div>
                );
            })}
        </div>
    );
}

function NumInput({value, min, max, warn, onChange}: {value: number; min: number; max: number; warn?: boolean; onChange: (v: number) => void}) {
    return (
        <input
            type="number"
            value={value || ""}
            min={min}
            max={max}
            onChange={(e) => {
                const v = parseInt(e.target.value, 10);
                onChange(isNaN(v) ? 0 : Math.max(min, Math.min(max, v)));
            }}
            className={`w-16 rounded border bg-slate-950 px-2 py-1 text-center text-xs text-slate-100 outline-none ${
                warn ? "border-amber-500/60" : "border-slate-700 focus:border-cyan-600"
            }`}
        />
    );
}
