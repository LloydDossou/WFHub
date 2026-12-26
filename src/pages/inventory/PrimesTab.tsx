import {useMemo, useState} from "react";
import {invoke} from "@tauri-apps/api/core";
import {open} from "@tauri-apps/plugin-shell";
import {Check, ChevronDown, ChevronRight, ExternalLink, LoaderCircle, Minus, Plus, Star} from "lucide-react";
import {fmt, InventoryData, PartState, SetAnalysis} from "../../lib/inventoryData";
import {DucatIcon, PlatIcon, useListing} from "../../lib/listing";

type Filter = "all" | "complete" | "almost" | "wishlist" | "spare";

export default function PrimesTab({data, search, wishlist, toggleWish}: {
    data: InventoryData;
    search: string;
    wishlist: string[];
    toggleWish: (base: string) => void;
}) {
    const l = useListing();
    const [filter, setFilter] = useState<Filter>("all");
    const [expanded, setExpanded] = useState<Set<string>>(new Set());
    const [setsBusy, setSetsBusy] = useState(false);
    const [setsMsg, setSetsMsg] = useState<string | null>(null);

    const price = (name: string) => l.priceOf(name, data.cachedPrice(name));
    const q = search.trim().toLowerCase();

    const all = data.analyses;
    const wishSet = new Set(wishlist);
    const complete = all.filter((a) => a.complete > 0);
    const almost = all.filter((a) => a.missingUnits === 1 && a.parts.some((p) => p.left > 0));

    // Sets on the wishlist you don't own any parts of yet still show up there.
    const wishOnly = useMemo<SetAnalysis[]>(() => {
        const have = new Set(all.map((a) => a.base));
        return wishlist
            .filter((b) => !have.has(b) && data.setDefs[b])
            .map((b) => {
                const def = data.setDefs[b];
                const parts = def.parts.map((p) => ({...p, ducats: p.ducats || 0, owned: 0, left: 0}));
                return {base: b, def, parts, complete: 0, missing: parts, missingUnits: parts.reduce((s, p) => s + p.qty, 0), ownedParts: 0, vaulted: null, category: null};
            });
    }, [all, wishlist, data.setDefs]);

    const spare = useMemo(() => {
        const seen = new Set<string>();
        const rows: (PartState & {setBase: string})[] = [];
        for (const a of all) for (const p of a.parts) {
            if (p.left <= 0 || seen.has(p.name)) continue;
            seen.add(p.name);
            rows.push({...p, setBase: a.base});
        }
        return rows.sort((a, b) => (price(b.name) ?? -1) - (price(a.name) ?? -1));
    }, [all, l.live, data]); // eslint-disable-line react-hooks/exhaustive-deps

    let rows: SetAnalysis[] =
        filter === "complete" ? complete
        : filter === "almost" ? almost
        : filter === "wishlist" ? [...all.filter((a) => wishSet.has(a.base)), ...wishOnly]
        : all;
    if (q) rows = rows.filter((a) => a.base.toLowerCase().includes(q) || a.parts.some((p) => p.name.toLowerCase().includes(q)));
    // Most useful first: complete sets, then almost, then the rest.
    rows = [...rows].sort((a, b) => {
        const rank = (x: SetAnalysis) => (x.complete > 0 ? 0 : x.missingUnits === 1 ? 1 : 2);
        return rank(a) - rank(b) || a.base.localeCompare(b.base);
    });

    const spareShown = q ? spare.filter((r) => r.name.toLowerCase().includes(q)) : spare;
    const setsValue = complete.reduce((s, a) => s + (price(a.def.set_name) ?? 0) * a.complete, 0);
    const spareValue = spare.reduce((s, r) => s + (price(r.name) ?? 0) * r.left, 0);

    async function downloadSets() {
        setSetsBusy(true);
        setSetsMsg("Downloading set data (about a minute the first time)...");
        try {
            setSetsMsg(await invoke<string>("build_set_components", {full: false}));
            await data.load();
        } catch (e) {
            setSetsMsg(String(e));
        } finally {
            setSetsBusy(false);
        }
    }

    function toggleExpand(base: string) {
        setExpanded((prev) => {
            const n = new Set(prev);
            n.has(base) ? n.delete(base) : n.add(base);
            return n;
        });
    }

    const pickSet = (a: SetAnalysis) =>
        l.toggle({key: `set:${a.base}`, kind: "set", name: a.def.set_name, slug: data.slugOf(a.def.set_name, a.def.set_slug), max: a.complete, price: price(a.def.set_name)});

    const pickPart = (p: PartState, max: number) =>
        l.toggle({key: `part:${p.name}`, kind: "part", name: p.name, slug: data.slugOf(p.name, p.slug), max: Math.max(1, max), price: price(p.name)});

    const FILTERS: [Filter, string, number][] = [
        ["all", "All sets", all.length],
        ["complete", "Complete", complete.length],
        ["almost", "One part away", almost.length],
        ["wishlist", "Wishlist", wishlist.length],
        ["spare", "Spare parts", spare.length],
    ];

    return (
        <div className="space-y-5">
            <p className="text-xs text-slate-500">
                <span className="text-slate-300">{complete.reduce((s, a) => s + a.complete, 0)} complete sets</span> worth <PlatIcon /> {fmt(setsValue)}
                <span className="mx-2 text-slate-700">·</span>
                <span className="text-slate-300">{almost.length}</span> one part away
                <span className="mx-2 text-slate-700">·</span>
                <span className="text-slate-300">{spare.reduce((s, r) => s + r.left, 0)} spare parts</span> worth <PlatIcon /> {fmt(spareValue)}
            </p>

            {!data.exactSets && (
                <p className="text-xs text-amber-300/90">
                    Set recipes are still downloading (this happens once), so "complete" can be wrong for sets that need 2 of a part.{" "}
                    <button onClick={downloadSets} disabled={setsBusy} className="inline-flex items-center gap-1 underline disabled:opacity-50">
                        {setsBusy && <LoaderCircle size={11} className="animate-spin" />} Download now
                    </button>
                </p>
            )}
            {setsMsg && <p className="text-[11px] text-slate-500">{setsMsg}</p>}

            <div className="flex flex-wrap gap-1">
                {FILTERS.map(([k, label, n]) => (
                    <button
                        key={k}
                        onClick={() => setFilter(k)}
                        className={`rounded-full px-3 py-1 text-xs ${filter === k ? "bg-white/10 text-white" : "text-slate-500 hover:text-slate-200"}`}
                    >
                        {label} <span className="text-slate-500">{n}</span>
                    </button>
                ))}
            </div>

            {filter === "spare" ? (
                <SpareList rows={spareShown} data={data} price={price} pickPart={pickPart} />
            ) : rows.length === 0 ? (
                <Empty text={all.length === 0 ? "No prime parts yet. Open your inventory in Warframe and press Scan." : "Nothing here."} />
            ) : (
                <div className="divide-y divide-white/5">
                    {rows.map((a) => {
                        const open_ = expanded.has(a.base) || (q.length > 0 && !a.base.toLowerCase().includes(q));
                        const setPrice = price(a.def.set_name);
                        const partsSum = a.parts.reduce((s, p) => s + (price(p.name) ?? 0) * p.qty, 0);
                        const total = a.parts.length;
                        const picked = !!l.picks[`set:${a.base}`];
                        const wished = wishSet.has(a.base);
                        return (
                            <div key={a.base}>
                                <div className="group flex items-center gap-3 py-2.5">
                                    <button onClick={() => toggleWish(a.base)} title={wished ? "On your wishlist" : "Add to wishlist (highlighted in the relic overlay)"}>
                                        <Star size={14} className={wished ? "fill-amber-400 text-amber-400" : "text-slate-700 group-hover:text-slate-500"} />
                                    </button>
                                    <button onClick={() => toggleExpand(a.base)} className="flex min-w-0 flex-1 items-center gap-2 text-left">
                                        {open_ ? <ChevronDown size={13} className="text-slate-600" /> : <ChevronRight size={13} className="text-slate-600" />}
                                        <span className="truncate text-sm text-slate-100">{a.base}</span>
                                        {a.vaulted && <span className="text-[10px] uppercase tracking-wider text-violet-400/80">vaulted</span>}
                                    </button>
                                    <Progress have={a.parts.filter((p) => p.left >= p.qty || a.complete > 0).length} total={total} parts={a.parts} />
                                    <div className="w-40 text-right text-xs">
                                        {a.complete > 0 ? (
                                            data.exactSets ? (
                                                <span className="text-emerald-400">Complete{a.complete > 1 ? ` ×${a.complete}` : ""}</span>
                                            ) : (
                                                <span className="text-amber-300/80" title="Not sure yet: set recipes haven't downloaded">Complete?</span>
                                            )
                                        ) : a.missingUnits === 1 ? (
                                            <span className="text-amber-300">Need {a.missing[0].name.replace(a.base + " ", "")}</span>
                                        ) : (
                                            <span className="text-slate-600">{a.ownedParts}/{total} parts</span>
                                        )}
                                    </div>
                                    <ListedTag slug={data.slugOf(a.def.set_name, a.def.set_slug)} />
                                    <div className="w-16 text-right text-xs text-slate-300" title={`Parts add up to ${fmt(partsSum)}p`}>
                                        <PlatIcon /> {fmt(setPrice)}
                                    </div>
                                    <div className="w-20 text-right">
                                        {a.complete > 0 ? (
                                            <SelectBtn picked={picked} onClick={() => pickSet(a)} label={a.complete > 1 ? `Sell ×${a.complete}` : "Sell set"} />
                                        ) : a.missingUnits === 1 ? (
                                            <button
                                                onClick={() => open(`https://warframe.market/items/${data.slugOf(a.missing[0].name, a.missing[0].slug)}`)}
                                                className="inline-flex items-center gap-1 text-[11px] text-slate-500 hover:text-white"
                                            >
                                                Buy part <ExternalLink size={10} />
                                            </button>
                                        ) : null}
                                    </div>
                                </div>
                                {open_ && (
                                    <div className="mb-3 ml-10 space-y-0.5">
                                        {a.parts.map((p) => {
                                            const spareN = p.left;
                                            const partPicked = !!l.picks[`part:${p.name}`];
                                            return (
                                                <div key={p.name} className="flex items-center gap-3 py-1 text-xs">
                                                    <span className={`min-w-0 flex-1 truncate ${p.owned < p.qty ? "text-amber-300/90" : "text-slate-400"}`}>
                                                        {p.name.replace(a.base + " ", "")}
                                                        {p.qty > 1 && <span className="ml-1 text-slate-600">needs {p.qty}</span>}
                                                    </span>
                                                    <Counter value={p.owned} onChange={(n) => data.setCount("prime_parts", p.name, n)} />
                                                    <ListedTag slug={data.slugOf(p.name, p.slug)} />
                                                    <span className="w-12 text-right text-slate-500"><PlatIcon size={10} /> {fmt(price(p.name))}</span>
                                                    <span className="w-12 text-right text-slate-600"><DucatIcon size={10} /> {p.ducats || "-"}</span>
                                                    <span className="w-20 text-right">
                                                        {p.owned > 0 && (
                                                            <SelectBtn
                                                                small
                                                                picked={partPicked}
                                                                onClick={() => pickPart(p, a.complete > 0 ? p.owned : spareN || p.owned)}
                                                                label={spareN > 0 && a.complete > 0 ? `Sell ${spareN} spare` : "Sell part"}
                                                            />
                                                        )}
                                                    </span>
                                                </div>
                                            );
                                        })}
                                        {a.complete > 0 && setPrice !== null && partsSum > setPrice * 1.1 && (
                                            <p className="pt-1 text-[11px] text-amber-300">Parts sell for more than the set ({fmt(partsSum)}p vs {fmt(setPrice)}p).</p>
                                        )}
                                    </div>
                                )}
                            </div>
                        );
                    })}
                </div>
            )}
        </div>
    );
}

function SpareList({rows, data, price, pickPart}: {
    rows: (PartState & {setBase: string})[];
    data: InventoryData;
    price: (n: string) => number | null;
    pickPart: (p: PartState, max: number) => void;
}) {
    const l = useListing();
    if (rows.length === 0) return <Empty text="No spare parts. Everything you own is part of a complete set." />;
    function selectAll() {
        l.add(rows.map((r) => ({key: `part:${r.name}`, kind: "part" as const, name: r.name, slug: data.slugOf(r.name, r.slug), max: r.left, qty: r.left, price: price(r.name)})));
    }
    return (
        <div>
            <div className="flex items-center justify-between pb-2 text-[10px] uppercase tracking-wider text-slate-600">
                <span>Part</span>
                <button onClick={selectAll} className="normal-case tracking-normal text-slate-500 hover:text-white">Select all</button>
            </div>
            <div className="divide-y divide-white/5">
                {rows.map((r) => {
                    const p = price(r.name);
                    const ratio = p && r.ducats ? r.ducats / p : null;
                    return (
                        <div key={r.name} className="flex items-center gap-3 py-2 text-xs">
                            <span className="min-w-0 flex-1 truncate text-slate-200">{r.name}</span>
                            <Counter value={r.owned} onChange={(n) => data.setCount("prime_parts", r.name, n)} />
                            <ListedTag slug={data.slugOf(r.name, r.slug)} />
                            <span className="w-14 text-right text-slate-300"><PlatIcon size={10} /> {fmt(p)}</span>
                            <span className={`w-20 text-right ${ratio !== null && ratio >= 10 ? "text-amber-300" : "text-slate-600"}`} title="Ducats per platinum: 10+ is usually better kept for Baro">
                                <DucatIcon size={10} /> {r.ducats || "-"}{ratio !== null && ratio >= 10 ? " · Baro" : ""}
                            </span>
                            <span className="w-20 text-right">
                                <SelectBtn small picked={!!l.picks[`part:${r.name}`]} onClick={() => pickPart(r, r.left)} label={r.left > 1 ? `Sell ${r.left}` : "Sell"} />
                            </span>
                        </div>
                    );
                })}
            </div>
        </div>
    );
}

function Progress({parts}: {have: number; total: number; parts: PartState[]}) {
    return (
        <div className="hidden items-center gap-1 sm:flex" title={parts.map((p) => `${p.name}: ${p.owned}/${p.qty}`).join("\n")}>
            {parts.map((p) => (
                <span key={p.name} className={`h-1.5 w-4 rounded-full ${p.owned >= p.qty ? "bg-emerald-500/80" : p.owned > 0 ? "bg-amber-400/70" : "bg-white/10"}`} />
            ))}
        </div>
    );
}

export function Counter({value, onChange}: {value: number; onChange: (n: number) => void}) {
    return (
        <span className="flex items-center gap-0.5">
            <button onClick={() => onChange(value - 1)} className="rounded p-0.5 text-slate-600 hover:text-white" title="One less">
                <Minus size={11} />
            </button>
            <span className="w-5 text-center tabular-nums text-slate-200">{value}</span>
            <button onClick={() => onChange(value + 1)} className="rounded p-0.5 text-slate-600 hover:text-white" title="One more">
                <Plus size={11} />
            </button>
        </span>
    );
}

export function SelectBtn({picked, onClick, label, small}: {picked: boolean; onClick: () => void; label: string; small?: boolean}) {
    return (
        <button
            onClick={onClick}
            className={`inline-flex items-center gap-1 rounded-full ${small ? "px-2 py-0.5 text-[10px]" : "px-2.5 py-1 text-[11px]"} ${
                picked ? "bg-emerald-500 font-semibold text-black" : "text-slate-400 ring-1 ring-white/10 hover:text-white hover:ring-white/25"
            }`}
        >
            {picked && <Check size={11} />}
            {picked ? "Selected" : label}
        </button>
    );
}

/** Small "listed 20p ×2" tag when you already have a sell order for this item. */
export function ListedTag({slug}: {slug: string}) {
    const l = useListing();
    const o = slug ? l.listed[slug] : undefined;
    if (!o) return null;
    return (
        <span className="text-[10px] text-cyan-400" title="You already have a sell order for this. Selecting it again updates that order instead of making a second one.">
            listed {o.platinum}p{o.quantity > 1 ? ` ×${o.quantity}` : ""}
        </span>
    );
}

export function Empty({text}: {text: string}) {
    return <p className="py-10 text-center text-xs text-slate-600">{text}</p>;
}
