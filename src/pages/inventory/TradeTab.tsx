import {useCallback, useEffect, useState} from "react";
import {invoke} from "@tauri-apps/api/core";
import {listen} from "@tauri-apps/api/event";
import {Eye, EyeOff, LoaderCircle, Minus, Plus, RefreshCw, Trash2, Undo2} from "lucide-react";
import {PlatIcon} from "../../lib/listing";
import {Empty} from "./PrimesTab";

interface Order {
    id: string;
    type: string;
    platinum: number;
    quantity: number;
    visible: boolean;
    rank: number | null;
    item?: {name: string; slug: string};
}

interface TradeRecord {
    id: string;
    at: string;
    buyer: string;
    platinum: number;
    items: [string, number][];
    removed: {scan_type: string; name: string; before: number; after: number}[];
    undone: boolean;
}

function when(iso: string): string {
    const d = new Date(iso);
    if (isNaN(d.getTime())) return "";
    const today = new Date();
    const sameDay = d.toDateString() === today.toDateString();
    return sameDay
        ? d.toLocaleTimeString(undefined, {hour: "2-digit", minute: "2-digit"})
        : d.toLocaleDateString(undefined, {month: "short", day: "numeric"});
}

/** Group "Akarius Prime Barrel, Akarius Prime Link ..." into a readable line. */
function itemsLine(items: [string, number][]): string {
    const counts = new Map<string, number>();
    for (const [n, q] of items) counts.set(n, (counts.get(n) ?? 0) + q);
    return [...counts].map(([n, q]) => (q > 1 ? `${q}× ${n}` : n)).join(", ");
}

export default function TradeTab({loggedIn}: {loggedIn: boolean}) {
    const [orders, setOrders] = useState<Order[] | null>(null);
    const [ordersErr, setOrdersErr] = useState<string | null>(null);
    const [busy, setBusy] = useState<string | null>(null);
    const [trades, setTrades] = useState<TradeRecord[]>([]);

    const loadOrders = useCallback(async () => {
        if (!loggedIn) return;
        setOrdersErr(null);
        try {
            const raw = await invoke<string>("wfmarket_get_orders");
            const list: Order[] = JSON.parse(raw)?.data ?? [];
            setOrders(list.filter((o) => o.type === "sell").sort((a, b) => (a.item?.name ?? "").localeCompare(b.item?.name ?? "")));
        } catch (e) {
            setOrdersErr(String(e));
            setOrders([]);
        }
    }, [loggedIn]);

    const loadTrades = useCallback(() => {
        invoke<TradeRecord[]>("read_trade_history").then(setTrades).catch(() => {});
    }, []);

    useEffect(() => {
        loadOrders();
        loadTrades();
        const off = listen("inventory-changed", () => {
            loadTrades();
            loadOrders();
        });
        return () => {
            off.then((f) => f());
        };
    }, [loadOrders, loadTrades]);

    async function act(o: Order, kind: "price-" | "price+" | "visible" | "sold" | "delete") {
        setBusy(o.id + kind);
        try {
            if (kind === "delete") {
                await invoke("wfmarket_delete_order", {id: o.id});
            } else if (kind === "sold") {
                await invoke("wfmarket_close_order", {id: o.id, quantity: 1});
            } else {
                const platinum = kind === "price-" ? Math.max(1, o.platinum - 1) : kind === "price+" ? o.platinum + 1 : o.platinum;
                const visible = kind === "visible" ? !o.visible : o.visible;
                await invoke("wfmarket_update_order", {id: o.id, platinum, quantity: o.quantity, visible, rank: o.rank ?? null});
                setOrders((prev) => prev?.map((x) => (x.id === o.id ? {...x, platinum, visible} : x)) ?? null);
                setBusy(null);
                return;
            }
            await loadOrders();
        } catch (e) {
            setOrdersErr(String(e));
        }
        setBusy(null);
    }

    async function undo(t: TradeRecord) {
        try {
            await invoke("undo_trade", {id: t.id});
            loadTrades();
        } catch (e) {
            setOrdersErr(String(e));
        }
    }

    const today = new Date().toDateString();
    const todayPlat = trades.filter((t) => !t.undone && new Date(t.at).toDateString() === today).reduce((s, t) => s + t.platinum, 0);
    const listedValue = (orders ?? []).filter((o) => o.visible).reduce((s, o) => s + o.platinum * o.quantity, 0);

    return (
        <div className="space-y-8">
            <p className="text-xs text-slate-500">
                Sold today <span className="text-emerald-400"><PlatIcon /> {todayPlat}</span>
                <span className="mx-2 text-slate-700">·</span>
                Listed <span className="text-slate-300"><PlatIcon /> {listedValue}</span>
                <span className="mx-2 text-slate-700">·</span>
                Trades and Foundry builds are taken out of your inventory automatically.
            </p>

            <section>
                <div className="mb-2 flex items-center justify-between">
                    <h3 className="text-[11px] font-medium uppercase tracking-wider text-slate-500">Your listings</h3>
                    {loggedIn && (
                        <button onClick={loadOrders} className="text-slate-500 hover:text-white" title="Refresh">
                            <RefreshCw size={12} />
                        </button>
                    )}
                </div>
                {!loggedIn ? (
                    <Empty text="Connect warframe.market in Settings to see your listings." />
                ) : orders === null ? (
                    <p className="flex items-center gap-2 py-6 text-xs text-slate-500"><LoaderCircle size={12} className="animate-spin" /> Loading...</p>
                ) : orders.length === 0 ? (
                    <Empty text="No listings. Pick items in Prime parts or Arcanes to sell." />
                ) : (
                    <div className="divide-y divide-white/5">
                        {orders.map((o) => (
                            <div key={o.id} className={`flex items-center gap-3 py-2 text-xs ${o.visible ? "" : "opacity-50"}`}>
                                <span className="min-w-0 flex-1 truncate text-slate-200">
                                    {o.item?.name ?? "Unknown item"}
                                    {o.rank !== null && o.rank !== undefined && <span className="ml-1.5 text-slate-600">R{o.rank}</span>}
                                </span>
                                <span className="w-10 text-right text-slate-500">×{o.quantity}</span>
                                <span className="flex items-center gap-1">
                                    <button onClick={() => act(o, "price-")} disabled={!!busy} className="p-0.5 text-slate-600 hover:text-white disabled:opacity-40"><Minus size={11} /></button>
                                    <span className="w-12 text-center tabular-nums text-slate-100"><PlatIcon size={10} /> {o.platinum}</span>
                                    <button onClick={() => act(o, "price+")} disabled={!!busy} className="p-0.5 text-slate-600 hover:text-white disabled:opacity-40"><Plus size={11} /></button>
                                </span>
                                <button onClick={() => act(o, "visible")} disabled={!!busy} title={o.visible ? "Hide listing" : "Show listing"} className="text-slate-600 hover:text-white disabled:opacity-40">
                                    {o.visible ? <Eye size={13} /> : <EyeOff size={13} />}
                                </button>
                                <button onClick={() => act(o, "sold")} disabled={!!busy} className="rounded-full px-2 py-0.5 text-[10px] text-slate-400 ring-1 ring-white/10 hover:text-white disabled:opacity-40" title="Sold one outside the app">
                                    Sold 1
                                </button>
                                <button onClick={() => act(o, "delete")} disabled={!!busy} title="Remove listing" className="text-slate-700 hover:text-rose-400 disabled:opacity-40">
                                    <Trash2 size={13} />
                                </button>
                            </div>
                        ))}
                    </div>
                )}
                {ordersErr && <p className="mt-2 text-[11px] text-rose-400">{ordersErr}</p>}
            </section>

            <section>
                <h3 className="mb-2 text-[11px] font-medium uppercase tracking-wider text-slate-500">Trades and builds</h3>
                {trades.length === 0 ? (
                    <Empty text="Trades you make in game show up here." />
                ) : (
                    <div className="divide-y divide-white/5">
                        {trades.slice(0, 100).map((t) => (
                            <div key={t.id} className={`flex items-center gap-3 py-2 text-xs ${t.undone ? "opacity-40" : ""}`}>
                                <span className="w-12 shrink-0 text-slate-600">{when(t.at)}</span>
                                <span className="min-w-0 flex-1 truncate text-slate-300" title={itemsLine(t.items)}>{itemsLine(t.items)}</span>
                                <span className="truncate text-slate-600">{t.buyer}</span>
                                <span className={`w-14 text-right ${t.buyer === "Foundry" ? "text-slate-500" : "text-emerald-400"}`}>{t.buyer === "Foundry" ? "built" : `+${t.platinum}`}</span>
                                <span className="w-16 text-right">
                                    {!t.undone && t.removed.length > 0 && (
                                        <button onClick={() => undo(t)} title="Put the items back in your inventory" className="inline-flex items-center gap-1 text-[10px] text-slate-500 hover:text-white">
                                            <Undo2 size={11} /> Undo
                                        </button>
                                    )}
                                </span>
                            </div>
                        ))}
                    </div>
                )}
            </section>
        </div>
    );
}
