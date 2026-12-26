import {useEffect, useMemo, useRef, useState} from "react";
import {listen} from "@tauri-apps/api/event";
import {invoke} from "@tauri-apps/api/core";
import {useInventoryData, useWishlist} from "../lib/inventoryData";

// Relic reward overlay: price, ducats and what each reward means for your sets
// (completes a set, on your wishlist, already have it). Click the one you pick
// to add it to your inventory.

interface RewardItem {
    name: string;
    platinum: number;
    is_best: boolean;
}

interface RewardPayload {
    timestamp: string;
    items: RewardItem[];
}

type Quote = {status: "pending"} | {status: "live"; platinum: number} | {status: "fallback"};

const PRICE_WAIT_MS = 300;

function toSlug(name: string): string {
    return name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
}

function median5(orders: {platinum: number}[]): number | null {
    const p = orders.map((o) => o.platinum).filter((x) => x > 0).sort((a, b) => a - b).slice(0, 5);
    if (p.length === 0) return null;
    const m = Math.floor(p.length / 2);
    return p.length % 2 ? p[m] : (p[m - 1] + p[m]) / 2;
}

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

interface Context {
    marketName: string;
    base: string | null;
    owned: number;
    need: number;
    /** parts of the set you'd have after picking this, e.g. 3 of 4 */
    after: {have: number; total: number} | null;
    /** complete sets you already have before picking */
    setsBefore: number;
    completes: boolean;
    wished: boolean;
    spare: boolean;
}

export default function RewardOverlay() {
    const data = useInventoryData();
    const {wishlist} = useWishlist();
    const [payload, setPayload] = useState<RewardPayload | null>(null);
    const [visible, setVisible] = useState(false);
    const [picked, setPicked] = useState<string | null>(null);
    const [quotes, setQuotes] = useState<Map<string, Quote>>(new Map());
    const req = useRef(0);

    const [ask, setAsk] = useState<{suggest: string | null; left: number} | null>(null);
    useEffect(() => {
        if (!ask || ask.left <= 0 || picked) return;
        const t = setTimeout(() => setAsk((a) => (a ? {...a, left: a.left - 1} : a)), 1000);
        return () => clearTimeout(t);
    }, [ask, picked]);

    // part name -> set base
    const partIndex = useMemo(() => {
        const m = new Map<string, string>();
        for (const [base, def] of Object.entries(data.setDefs)) for (const p of def.parts) m.set(p.name, base);
        return m;
    }, [data.setDefs]);

    useEffect(() => {
        const un = listen<RewardPayload>("reward-detected", async (e) => {
            const id = ++req.current;
            setPicked(null);
            setAsk(null);
            const names = [...new Set(e.payload.items.map((i) => i.name))];
            setQuotes(new Map(names.map((n) => [n, {status: "pending"} as Quote])));
            const reload = data.load(); // fresh counts for this fissure
            const requests = names.map(async (name) => {
                let q: Quote = {status: "fallback"};
                try {
                    const raw = await invoke<string>("fetch_market_top", {slug: toSlug(name), rank: null});
                    const p = median5(JSON.parse(raw)?.data?.sell ?? []);
                    if (p !== null) q = {status: "live", platinum: p};
                } catch {
                    /* fallback */
                }
                if (req.current !== id) return;
                setQuotes((prev) => new Map(prev).set(name, q));
            });
            await Promise.race([Promise.allSettled([...requests, reload]), wait(PRICE_WAIT_MS)]);
            if (req.current !== id) return;
            setPayload(e.payload);
            setVisible(true);
        });
        const unHide = listen("hide-overlay", () => {
            req.current += 1;
            setVisible(false);
            setAsk(null);
        });
        // Countdown ended and WFHub couldn't see which card you took.
        const unAsk = listen<{suggest: string | null; seconds: number}>("reward-ask", (e) => {
            setAsk({suggest: e.payload.suggest, left: e.payload.seconds});
            setVisible(true);
        });
        return () => {
            un.then((f) => f());
            unHide.then((f) => f());
            unAsk.then((f) => f());
        };
    }, []); // eslint-disable-line react-hooks/exhaustive-deps

    function contextOf(name: string): Context {
        // OCR names warframe component blueprints without "Blueprint".
        let marketName = name;
        if (!partIndex.has(name) && partIndex.has(`${name} Blueprint`)) marketName = `${name} Blueprint`;
        const base = partIndex.get(marketName) ?? null;
        const owned = data.ownedPart(marketName);
        if (!base) return {marketName, base: null, owned, need: 1, after: null, setsBefore: 0, completes: false, wished: false, spare: false};
        const def = data.setDefs[base];
        const part = def.parts.find((p) => p.name === marketName)!;
        const counts = def.parts.map((p) => ({p, owned: data.ownedPart(p.name) + (p.name === marketName ? 1 : 0)}));
        const completeBefore = Math.min(...def.parts.map((p) => Math.floor(data.ownedPart(p.name) / p.qty)));
        const completeAfter = Math.min(...counts.map((c) => Math.floor(c.owned / c.p.qty)));
        // Progress toward the next set after picking.
        const nextSet = completeAfter + (completeAfter > completeBefore ? 0 : 1);
        const have = counts.filter((c) => c.owned >= c.p.qty * Math.max(1, nextSet)).length;
        return {
            marketName,
            base,
            owned,
            need: part.qty,
            after: {have, total: def.parts.length},
            setsBefore: completeBefore,
            completes: completeAfter > completeBefore,
            wished: wishlist.includes(base),
            spare: owned >= part.qty && completeAfter === completeBefore,
        };
    }

    const priceOf = (item: RewardItem): number => {
        const q = quotes.get(item.name);
        return q?.status === "live" ? q.platinum : q?.status === "fallback" ? item.platinum : 0;
    };

    const best = useMemo(() => {
        if (!payload) return null;
        let b: string | null = null;
        let bp = 0;
        for (const i of payload.items) {
            const p = priceOf(i);
            if (p > bp) {
                bp = p;
                b = i.name;
            }
        }
        return b;
    }, [payload, quotes]); // eslint-disable-line react-hooks/exhaustive-deps

    async function pick(item: RewardItem) {
        if (picked) return;
        setPicked(item.name);
        // WFHub adds your reward by itself when the countdown ends (it reads which
        // card is selected in game). Clicking here just tells it for certain.
        const c = contextOf(item.name);
        await invoke("set_reward_pick", {name: c.marketName}).catch(() => {});
    }

    if (!visible || !payload) return null;

    return (
        <div className="flex h-full w-full flex-col p-3">
            {ask && (
                <div className="mb-2 flex items-center justify-center gap-2 rounded-xl bg-amber-400 px-3 py-1.5 text-[12px] font-semibold text-black">
                    {picked
                        ? `Got it: ${picked}`
                        : `Which one did you take? Click it${ask.suggest ? ` (no answer in ${ask.left}s = ${ask.suggest})` : ` (${ask.left}s)`}`}
                </div>
            )}
        <div className="flex min-h-0 w-full flex-1 items-stretch justify-center gap-2.5">
            {payload.items.map((item, i) => {
                const c = contextOf(item.name);
                const price = priceOf(item);
                const q = quotes.get(item.name);
                const ducats = data.snap?.ducats?.[c.marketName] ?? data.snap?.ducats?.[item.name] ?? 0;
                const isPicked = picked === item.name;
                const dim = picked !== null && !isPicked;
                const isBest = best === item.name;
                const tag = c.completes
                    ? {text: "Completes set", cls: "bg-emerald-400 text-black"}
                    : c.wished
                      ? {text: "Wishlist", cls: "bg-amber-400 text-black"}
                      : c.spare
                        ? {text: `Have ${c.owned}`, cls: "bg-white/10 text-slate-300"}
                        : null;
                return (
                    <button
                        key={i}
                        onClick={() => pick(item)}
                        disabled={picked !== null}
                        className={[
                            "relative flex min-w-0 flex-1 flex-col rounded-2xl p-3.5 text-left transition-all",
                            "bg-[#0b0b0f]/95 ring-1",
                            isPicked ? "ring-2 ring-emerald-400" : c.completes ? "ring-emerald-400/60" : isBest ? "ring-white/40" : "ring-white/10",
                            dim ? "opacity-35" : "hover:bg-[#15151b]/90",
                        ].join(" ")}
                    >
                        <div className="flex min-h-[20px] items-center gap-1.5">
                            {isBest && !isPicked && <span className="rounded-full bg-white px-1.5 py-0.5 text-[9px] font-bold text-black">BEST PRICE</span>}
                            {tag && <span className={`rounded-full px-1.5 py-0.5 text-[9px] font-bold ${tag.cls}`}>{tag.text.toUpperCase()}</span>}
                            {isPicked && <span className="rounded-full bg-emerald-400 px-1.5 py-0.5 text-[9px] font-bold text-black">YOUR PICK</span>}
                        </div>

                        <p className="mt-1.5 line-clamp-2 min-h-[2.4rem] text-[13px] font-medium leading-tight text-white">{item.name}</p>

                        <div className="mt-2 flex items-baseline gap-4">
                            <span className="flex items-center gap-1 text-2xl font-semibold text-white">
                                {price > 0 ? Math.round(price) : "-"}
                                <img src="/icons/PlatinumLarge.webp" alt="p" className="h-4 w-4 object-contain" />
                            </span>
                            <span className="flex items-center gap-1 text-sm text-slate-400">
                                {ducats || "-"}
                                <img src="/icons/OrokinDucats.png" alt="d" className="h-3.5 w-3.5 object-contain" />
                            </span>
                        </div>
                        <span className={`text-[9px] ${q?.status === "live" ? "text-emerald-400/80" : "text-slate-600"}`}>
                            {q?.status === "live" ? "live price" : q?.status === "fallback" ? "average price" : " "}
                        </span>

                        {c.after && c.base && (
                            <div className="mt-auto pt-2">
                                <div className="flex gap-1">
                                    {Array.from({length: c.after.total}).map((_, k) => (
                                        <span key={k} className={`h-1 flex-1 rounded-full ${k < c.after!.have ? "bg-emerald-400/80" : "bg-white/10"}`} />
                                    ))}
                                </div>
                                <p className="mt-1 truncate text-[10px] text-slate-500" title={c.need > 1 ? `The set needs ${c.need} of this part` : undefined}>
                                    {c.completes
                                        ? `${c.base} set done`
                                        : c.setsBefore > 0
                                          ? `${c.base}: ${c.setsBefore} set${c.setsBefore > 1 ? "s" : ""} done, ${c.after.have}/${c.after.total} toward another`
                                          : `${c.base}: ${c.after.have}/${c.after.total} parts with this`}
                                    {c.need > 1 && !c.completes && ` (needs ${c.need})`}
                                </p>
                            </div>
                        )}
                    </button>
                );
            })}
        </div>
        </div>
    );
}
