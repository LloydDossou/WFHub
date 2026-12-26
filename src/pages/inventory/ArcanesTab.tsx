import {fmt, InventoryData} from "../../lib/inventoryData";
import {PlatIcon, useListing} from "../../lib/listing";
import {Counter, Empty, ListedTag, SelectBtn} from "./PrimesTab";

type RankRow = {rank: number | null; n: number};

export default function ArcanesTab({data, search}: {data: InventoryData; search: string}) {
    const l = useListing();
    const names = data.snap?.inventory?.arcanes ?? [];
    const rankMap = data.snap?.inventory?.arcane_ranks ?? {};
    const q = search.trim().toLowerCase();
    const price = (name: string) => l.priceOf(name, data.cachedPrice(name), 0);

    const ranksOf = (name: string): RankRow[] =>
        Object.entries(rankMap[name] ?? {})
            .map(([r, n]) => ({rank: r === "?" ? null : Number(r), n}))
            .sort((a, b) => (b.rank ?? -1) - (a.rank ?? -1));

    const rows = names
        .filter((n) => !q || n.toLowerCase().includes(q))
        .map((n) => ({name: n, owned: data.rawOwned("arcanes", n), ranks: ranksOf(n)}))
        .sort((a, b) => (price(b.name) ?? -1) - (price(a.name) ?? -1));

    const total = rows.reduce((s, r) => s + (price(r.name) ?? 0) * r.owned, 0);
    const anyRanks = rows.some((r) => r.ranks.length > 0);

    const keyOf = (name: string, rank: number) => `arcane:${name}:${rank}`;
    function pick(name: string, rank: number, max: number) {
        l.toggle({key: keyOf(name, rank), kind: "arcane", name, slug: data.slugOf(name), max, rank, price: price(name)});
    }

    if (names.length === 0) {
        return <Empty text="No arcanes yet. Open Inventory > Arcanes in Warframe and press Scan." />;
    }

    return (
        <div className="space-y-4">
            <p className="text-xs text-slate-500">
                <span className="text-slate-300">{rows.reduce((s, r) => s + r.owned, 0)} arcanes</span> worth about <PlatIcon /> {fmt(total)} at rank 0.
                {anyRanks ? " Ranks come from the diamonds on each card. Pick the rank you want to sell." : " Scan again to read ranks."}
            </p>
            <div className="divide-y divide-white/5">
                {rows.map((r) => {
                    const known = r.ranks.filter((x) => x.rank !== null) as {rank: number; n: number}[];
                    return (
                        <div key={r.name} className="flex items-center gap-3 py-2 text-xs">
                            <span className="min-w-0 flex-1 truncate text-slate-200">{r.name}</span>
                            <span className="flex shrink-0 gap-1">
                                {known.map((x) => (
                                    <button
                                        key={x.rank}
                                        onClick={() => pick(r.name, x.rank, x.n)}
                                        title={`Sell rank ${x.rank}`}
                                        className={`rounded px-1.5 py-0.5 text-[10px] ${
                                            l.picks[keyOf(r.name, x.rank)]
                                                ? "bg-emerald-500/20 text-emerald-300"
                                                : x.rank >= 5 ? "bg-amber-400/10 text-amber-300 hover:bg-amber-400/20" : "bg-white/5 text-slate-400 hover:bg-white/10"
                                        }`}
                                    >
                                        R{x.rank}{x.n > 1 ? ` ×${x.n}` : ""}
                                    </button>
                                ))}
                            </span>
                            <Counter value={r.owned} onChange={(n) => data.setCount("arcanes", r.name, n)} />
                            <ListedTag slug={data.slugOf(r.name)} />
                            <span className="w-16 text-right text-slate-300"><PlatIcon size={10} /> {fmt(price(r.name))}</span>
                            <span className="w-20 text-right">
                                {known.length <= 1 && (
                                    <SelectBtn
                                        small
                                        picked={!!l.picks[keyOf(r.name, known[0]?.rank ?? 0)]}
                                        onClick={() => pick(r.name, known[0]?.rank ?? 0, known[0]?.n ?? r.owned)}
                                        label={(known[0]?.n ?? r.owned) > 1 ? `Sell ${known[0]?.n ?? r.owned}` : "Sell"}
                                    />
                                )}
                            </span>
                        </div>
                    );
                })}
            </div>
        </div>
    );
}
