import {createContext, useCallback, useContext, useEffect, useState} from "react";
import {invoke} from "@tauri-apps/api/core";
import {Check, CircleCheck, CircleX, LoaderCircle, X} from "lucide-react";
import {fmt} from "./inventoryData";

// Selecting items to sell, fetching live prices and posting orders. Shared by
// the Prime parts and Arcanes tabs so one review covers both.

export interface Pick {
    key: string;
    kind: "set" | "part" | "arcane";
    name: string;
    slug: string;
    max: number;
    qty: number;
    price: number | null;
    /** arcanes only */
    rank: number | null;
}

export interface LivePrice {
    sell: number | null; // cheapest believable online seller (bait listings skipped)
    buy: number | null; // best online buyer
    sellers: number;
    /** the real cheapest listing, when it was skipped as bait */
    bait: number | null;
    /** typical price: median of the 5 cheapest sellers */
    typical: number | null;
}

/** Cheapest seller, ignoring bait listings far below everyone else (anything
 *  under 60% of the median of the 5 cheapest online sellers). */
export function fairLow(sortedAsc: number[]): {price: number | null; bait: number | null; typical: number | null} {
    if (sortedAsc.length === 0) return {price: null, bait: null, typical: null};
    const top = sortedAsc.slice(0, 5);
    const m = Math.floor(top.length / 2);
    const median = top.length % 2 ? top[m] : (top[m - 1] + top[m]) / 2;
    const price = sortedAsc.find((p) => p >= median * 0.6) ?? Math.round(median);
    return {price, bait: price !== sortedAsc[0] ? sortedAsc[0] : null, typical: Math.round(median)};
}

interface ExistingOrder {
    id: string;
    platinum: number;
    quantity: number;
    rank: number | null;
}

type RowResult = {state: "ok" | "error"; message: string};

const API_DELAY_MS = 350; // warframe.market allows ~3 requests per second
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const liveKey = (name: string, rank: number | null) => (rank === null ? name : `${name}|r${rank}`);

export function PlatIcon({size = 12}: {size?: number}) {
    return <img src="/PlatinumLarge.webp" alt="p" style={{width: size, height: size}} className="inline-block object-contain align-[-2px]" />;
}

export function DucatIcon({size = 12}: {size?: number}) {
    return <img src="/OrokinDucats.png" alt="d" style={{width: size, height: size}} className="inline-block object-contain align-[-2px]" />;
}

function useListingState() {
    const [picks, setPicks] = useState<Record<string, Pick>>({});
    const [live, setLive] = useState<Record<string, LivePrice>>({});
    const [fetching, setFetching] = useState<{done: number; total: number} | null>(null);
    const [undercut, setUndercut] = useState(true);
    const [reviewOpen, setReviewOpen] = useState(false);
    const [existing, setExisting] = useState<Record<string, ExistingOrder> | null>(null);
    // Your current sell orders by slug, so rows can show "listed" and you
    // don't list the same thing twice.
    const [listed, setListed] = useState<Record<string, ExistingOrder>>({});

    const loadListed = useCallback(async () => {
        try {
            const raw = await invoke<string>("wfmarket_get_orders");
            const list: {id: string; type: string; platinum: number; quantity: number; visible?: boolean; rank?: number; item?: {slug: string}}[] =
                JSON.parse(raw)?.data ?? [];
            const map: Record<string, ExistingOrder> = {};
            for (const o of list) {
                if (o.type !== "sell" || !o.item?.slug || o.visible === false) continue;
                map[o.item.slug] = {id: o.id, platinum: o.platinum, quantity: o.quantity, rank: o.rank ?? null};
            }
            setListed(map);
        } catch {
            /* not logged in */
        }
    }, []);

    useEffect(() => {
        loadListed();
    }, [loadListed]);
    const [existingErr, setExistingErr] = useState<string | null>(null);
    const [posting, setPosting] = useState(false);
    const [results, setResults] = useState<Record<string, RowResult>>({});

    const suggested = useCallback((lowest: number) => Math.max(1, undercut ? lowest - 1 : lowest), [undercut]);

    const liveOf = useCallback((name: string, rank: number | null = null) => live[liveKey(name, rank)], [live]);

    /** Live price if fetched, else the cached one. */
    const priceOf = useCallback(
        (name: string, cached: number | null, rank: number | null = null): number | null => {
            const l = live[liveKey(name, rank)];
            if (l && l.sell !== null) return l.sell;
            return cached;
        },
        [live],
    );

    function toggle(p: Omit<Pick, "qty" | "price" | "rank"> & {qty?: number; rank?: number | null; price: number | null}) {
        setPicks((prev) => {
            const next = {...prev};
            if (next[p.key]) delete next[p.key];
            else next[p.key] = {...p, qty: p.qty ?? p.max, rank: p.rank ?? null, price: p.price === null ? null : suggested(p.price)};
            return next;
        });
    }

    function add(list: (Omit<Pick, "price" | "rank"> & {rank?: number | null; price: number | null})[], replace = false) {
        setPicks((prev) => {
            const next = {...prev};
            for (const p of list) {
                if (next[p.key] && !replace) continue;
                next[p.key] = {...p, rank: p.rank ?? null, price: p.price === null ? null : suggested(p.price)};
            }
            return next;
        });
    }

    function remove(keys: string[]) {
        setPicks((prev) => {
            const next = {...prev};
            for (const k of keys) delete next[k];
            return next;
        });
    }

    function update(key: string, patch: Partial<Pick>) {
        setPicks((prev) => (prev[key] ? {...prev, [key]: {...prev[key], ...patch}} : prev));
    }

    /** Fetch live prices one at a time (API rate limit). */
    async function fetchLive(targets: {name: string; slug: string; rank?: number | null}[], applyToPicks: boolean) {
        const list = targets.filter((t) => t.slug);
        if (list.length === 0) return;
        setFetching({done: 0, total: list.length});
        const got: Record<string, LivePrice> = {};
        for (let i = 0; i < list.length; i++) {
            const t = list[i];
            const rank = t.rank ?? null;
            try {
                const raw = await invoke<string>("fetch_market_top", {slug: t.slug, rank});
                const data = JSON.parse(raw)?.data;
                const sell: {platinum: number}[] = data?.sell ?? [];
                const buy: {platinum: number}[] = data?.buy ?? [];
                const fair = fairLow(sell.map((o) => o.platinum).filter((p) => p > 0));
                const lp: LivePrice = {sell: fair.price, buy: buy[0]?.platinum ?? null, sellers: sell.length, bait: fair.bait, typical: fair.typical};
                const k = liveKey(t.name, rank);
                got[k] = lp;
                setLive((prev) => ({...prev, [k]: lp}));
                if (rank === null && (lp.sell !== null || lp.buy !== null)) {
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
                    const lp = got[liveKey(next[k].name, next[k].rank)];
                    if (lp?.sell != null) next[k] = {...next[k], price: suggested(lp.sell)};
                    else if (lp && lp.buy != null && next[k].price === null) next[k] = {...next[k], price: Math.max(1, lp.buy + 2)};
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
        const all = Object.values(picks);
        // Small batches get fresh prices for everything; big ones only fill gaps.
        const targets = all.length <= 40 ? all : all.filter((p) => p.price === null);
        if (targets.length > 0) await fetchLive(targets, true);
        try {
            const raw = await invoke<string>("wfmarket_get_orders");
            const list: {id: string; type: string; platinum: number; quantity: number; rank?: number; item?: {slug: string}}[] =
                JSON.parse(raw)?.data ?? [];
            const map: Record<string, ExistingOrder> = {};
            for (const o of list) {
                if (o.type !== "sell" || !o.item?.slug) continue;
                map[`${o.item.slug}|${o.rank ?? ""}`] = {id: o.id, platinum: o.platinum, quantity: o.quantity, rank: o.rank ?? null};
            }
            setExisting(map);
            const bySlug: Record<string, ExistingOrder> = {};
            for (const [k, v] of Object.entries(map)) bySlug[k.split("|")[0]] = v;
            setListed(bySlug);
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
                setResults((r) => ({...r, [p.key]: {state: "error", message: !p.slug ? "Not on warframe.market" : "Set a price"}}));
                continue;
            }
            const ex = existing?.[`${p.slug}|${p.rank ?? ""}`];
            try {
                if (ex) {
                    await invoke("wfmarket_update_order", {id: ex.id, platinum: p.price, quantity: p.qty, visible: true, rank: p.rank});
                    setResults((r) => ({...r, [p.key]: {state: "ok", message: `Updated (was ${ex.quantity} at ${ex.platinum}p)`}}));
                } else {
                    await invoke("wfmarket_create_sell_order", {itemSlug: p.slug, platinum: p.price, quantity: p.qty, rank: p.rank});
                    setResults((r) => ({...r, [p.key]: {state: "ok", message: "Listed"}}));
                }
            } catch (e) {
                setResults((r) => ({...r, [p.key]: {state: "error", message: String(e).slice(0, 160)}}));
            }
            if (i < rows.length - 1) await sleep(API_DELAY_MS);
        }
        setPosting(false);
        loadListed();
    }

    function closeReview() {
        setPicks((prev) => {
            const next = {...prev};
            for (const [k, r] of Object.entries(results)) if (r.state === "ok") delete next[k];
            return next;
        });
        setReviewOpen(false);
    }

    return {
        picks, setPicks, live, liveOf, priceOf, fetching, listed, loadListed, undercut, setUndercut, toggle, add, remove, update, fetchLive,
        reviewOpen, openReview, closeReview, existing, existingErr, posting, postAll, results,
    };
}

type Listing = ReturnType<typeof useListingState>;
const Ctx = createContext<Listing | null>(null);

export function ListingProvider({children}: {children: React.ReactNode}) {
    const value = useListingState();
    return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useListing(): Listing {
    const v = useContext(Ctx);
    if (!v) throw new Error("useListing outside ListingProvider");
    return v;
}

// ─── UI ───────────────────────────────────────────────────────────────────────

export function SelectionBar({canList}: {canList: boolean}) {
    const l = useListing();
    const list = Object.values(l.picks);
    if (list.length === 0 || l.reviewOpen) return null;
    const total = list.reduce((s, p) => s + (p.price ?? 0) * p.qty, 0);
    return (
        <div className="fixed bottom-5 left-1/2 z-40 flex -translate-x-1/2 items-center gap-4 rounded-full border border-white/10 bg-[#111116]/95 py-2 pl-5 pr-2 shadow-2xl backdrop-blur">
            <span className="text-xs text-slate-300">
                <b className="text-white">{list.length}</b> selected · <PlatIcon /> {fmt(total)}
            </span>
            <label className="flex cursor-pointer items-center gap-1.5 text-[11px] text-slate-400">
                <input type="checkbox" checked={l.undercut} onChange={(e) => l.setUndercut(e.target.checked)} className="accent-emerald-500" />
                Undercut 1p
            </label>
            <button onClick={() => l.setPicks({})} className="text-[11px] text-slate-500 hover:text-white">
                Clear
            </button>
            <button
                onClick={l.openReview}
                disabled={!canList}
                title={canList ? "" : "Connect warframe.market in Settings first"}
                className="rounded-full bg-emerald-500 px-4 py-1.5 text-xs font-bold text-black hover:bg-emerald-400 disabled:opacity-40"
            >
                Review & list
            </button>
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
            className={`w-14 rounded-md border bg-transparent px-1.5 py-1 text-center text-xs text-white outline-none ${
                warn ? "border-amber-500/60" : "border-white/10 focus:border-emerald-500/60"
            }`}
        />
    );
}

export function ReviewModal() {
    const l = useListing();
    if (!l.reviewOpen) return null;
    const list = Object.values(l.picks);
    const total = list.reduce((s, p) => s + (p.price ?? 0) * p.qty, 0);
    const hasRanks = list.some((p) => p.kind === "arcane");
    const done = list.length > 0 && list.every((p) => l.results[p.key]?.state === "ok");
    const anyResults = Object.keys(l.results).length > 0;

    return (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-6">
            <div className="flex max-h-full w-full max-w-3xl flex-col rounded-2xl border border-white/10 bg-[#0e0e12] shadow-2xl">
                <div className="flex items-center justify-between px-6 pb-3 pt-5">
                    <div>
                        <h2 className="text-sm font-semibold text-white">Review listings</h2>
                        <p className="text-[11px] text-slate-500">Items you already sell get their order updated, not duplicated.</p>
                    </div>
                    <button onClick={l.closeReview} disabled={l.posting} className="text-slate-500 hover:text-white disabled:opacity-40">
                        <X size={16} />
                    </button>
                </div>
                <div className="custom-scrollbar flex-1 overflow-y-auto px-6">
                    {l.fetching && (
                        <p className="mb-2 flex items-center gap-2 text-[11px] text-slate-400">
                            <LoaderCircle size={12} className="animate-spin" /> Live prices {l.fetching.done}/{l.fetching.total}
                        </p>
                    )}
                    {l.existing === null && (
                        <p className="mb-2 flex items-center gap-2 text-[11px] text-slate-400">
                            <LoaderCircle size={12} className="animate-spin" /> Checking your current orders...
                        </p>
                    )}
                    {l.existingErr && <p className="mb-2 text-[11px] text-amber-400">Couldn't read your orders, so new ones will be created.</p>}
                    <table className="w-full text-left text-xs">
                        <thead className="text-[10px] uppercase tracking-wider text-slate-600">
                            <tr>
                                <th className="py-2 font-medium">Item</th>
                                {hasRanks && <th className="py-2 text-center font-medium">Rank</th>}
                                <th className="py-2 text-center font-medium">Qty</th>
                                <th className="py-2 text-center font-medium">Price</th>
                                <th className="py-2 text-right font-medium">Lowest online</th>
                                <th className="py-2 text-right font-medium">Status</th>
                                <th className="w-6" />
                            </tr>
                        </thead>
                        <tbody>
                            {list.map((p) => {
                                const lp = l.liveOf(p.name, p.rank);
                                const low = lp?.sell ?? null;
                                const ex = l.existing?.[`${p.slug}|${p.rank ?? ""}`];
                                const res = l.results[p.key];
                                const off = low !== null && p.price !== null && (p.price > low * 1.5 || p.price < low * 0.6);
                                return (
                                    <tr key={p.key} className="border-t border-white/5">
                                        <td className="py-2 pr-2 text-slate-200">
                                            {p.name}
                                            {!p.slug && <div className="text-[10px] text-rose-400">Not on warframe.market</div>}
                                        </td>
                                        {hasRanks && (
                                            <td className="py-2 text-center">
                                                {p.kind === "arcane" ? (
                                                    <NumInput value={p.rank ?? 0} min={0} max={5} onChange={(v) => l.update(p.key, {rank: v})} />
                                                ) : null}
                                            </td>
                                        )}
                                        <td className="py-2 text-center">
                                            <NumInput value={p.qty} min={1} max={Math.max(p.max, 1)} onChange={(v) => l.update(p.key, {qty: v})} />
                                        </td>
                                        <td className="py-2 text-center">
                                            <NumInput value={p.price ?? 0} min={1} max={99999} warn={off || !p.price} onChange={(v) => l.update(p.key, {price: v})} />
                                        </td>
                                        <td className="py-2 text-right text-slate-400">
                                            {low !== null ? <><PlatIcon /> {low}</> : lp ? "none online" : "-"}
                                            {lp?.bait != null && (
                                                <div className="text-[10px] text-amber-400" title="One listing is far below everyone else, probably bait, so it's ignored">
                                                    skipped a {lp.bait}p bait listing
                                                </div>
                                            )}
                                            {off && <div className="text-[10px] text-amber-400">your price is far off</div>}
                                        </td>
                                        <td className="py-2 text-right">
                                            {res ? (
                                                <span className={`inline-flex items-center gap-1 text-[11px] ${res.state === "ok" ? "text-emerald-400" : "text-rose-400"}`} title={res.message}>
                                                    {res.state === "ok" ? <CircleCheck size={12} /> : <CircleX size={12} />}
                                                    <span className="max-w-[150px] truncate">{res.message}</span>
                                                </span>
                                            ) : ex ? (
                                                <span className="text-[11px] text-cyan-400">update ({ex.quantity} at {ex.platinum}p)</span>
                                            ) : (
                                                <span className="text-[11px] text-slate-600">new</span>
                                            )}
                                        </td>
                                        <td className="py-2 text-right">
                                            <button disabled={l.posting} onClick={() => l.remove([p.key])} className="text-slate-600 hover:text-rose-400 disabled:opacity-40">
                                                <X size={13} />
                                            </button>
                                        </td>
                                    </tr>
                                );
                            })}
                        </tbody>
                    </table>
                </div>
                <div className="flex items-center justify-between px-6 py-4">
                    <span className="text-xs text-slate-400">
                        <PlatIcon /> <b className="text-white">{fmt(total)}</b> · {list.reduce((s, p) => s + p.qty, 0)} items
                    </span>
                    <div className="flex items-center gap-3">
                        <button
                            onClick={() => l.fetchLive(list, true)}
                            disabled={!!l.fetching || l.posting}
                            className="text-[11px] text-slate-400 hover:text-white disabled:opacity-40"
                        >
                            Refresh prices
                        </button>
                        {anyResults && !l.posting && (
                            <button onClick={l.closeReview} className="rounded-full border border-white/10 px-4 py-1.5 text-xs text-slate-200 hover:bg-white/5">
                                Done
                            </button>
                        )}
                        {!done && (
                            <button
                                onClick={l.postAll}
                                disabled={l.posting || l.existing === null || !!l.fetching || list.length === 0}
                                className="flex items-center gap-1.5 rounded-full bg-emerald-500 px-4 py-1.5 text-xs font-bold text-black hover:bg-emerald-400 disabled:opacity-40"
                            >
                                {l.posting ? <LoaderCircle size={13} className="animate-spin" /> : <Check size={13} />}
                                {Object.values(l.results).some((r) => r.state === "error") ? "Retry failed" : `List ${list.length}`}
                            </button>
                        )}
                    </div>
                </div>
            </div>
        </div>
    );
}
