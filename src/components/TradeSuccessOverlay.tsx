import { useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";

interface TradeItem {
  name: string;
  quantity: number;
}

interface TradePayload {
  items: TradeItem[];
  buyer: string;
  platinum: number;
  record?: {id: string; removed: {name: string; before: number; after: number}[]} | null;
}

function deduceSetName(items: TradeItem[]): string | null {
  if (items.length === 1) return null;

  for (const part of items) {
    const name = part.name;
    const suffixes = [" Neuroptics Blueprint", " Chassis Blueprint", " Systems Blueprint", " Harness Blueprint", " Carapace Blueprint"];
    for (const suffix of suffixes) {
      if (name.endsWith(suffix)) {
        const base = name.slice(0, -suffix.length).trim();
        if (items.some((p) => p.name.includes(base) && p.name !== name)) {
          return `${base} Set`;
        }
      }
    }
  }

  const firstBP = items[0].name.replace(" Blueprint", "");
  const warframeSuffixes = [" Neuroptics", " Chassis", " Systems", " Harness", " Carapace"];
  let base = firstBP;
  for (const s of warframeSuffixes) {
    if (firstBP.endsWith(s)) {
      base = firstBP.slice(0, -s.length).trim();
      break;
    }
  }
  if (base !== firstBP && items.every((p) => p.name.includes(base))) {
    return `${base} Set`;
  }

  return null;
}

// O EE.log lista cada unidade de um item como linha separada (ex.: 2 mods iguais
// aparecem como duas linhas "Ubri-Kaneph (RARE RANK 5)"). Junta entradas com o
// mesmo nome somando a quantidade, para que N cópias do mesmo item não sejam
// confundidas com um set.
function aggregateItems(items: TradeItem[]): TradeItem[] {
  const byName = new Map<string, number>();
  for (const item of items) {
    const qty = Math.max(1, item.quantity || 1);
    byName.set(item.name, (byName.get(item.name) || 0) + qty);
  }
  return Array.from(byName, ([name, quantity]) => ({ name, quantity }));
}

export default function TradeSuccessOverlay() {
  const [payload, setPayload] = useState<TradePayload | null>(null);
  const [busy, setBusy] = useState(false);
  const [orderState, setOrderState] = useState<"idle" | "closed" | "error">("idle");
  const [market, setMarket] = useState<{closed: string[]; not_listed: string[]; error: string | null} | null>(null);
  const [undone, setUndone] = useState(false);
  const wasVisible = useRef(false);

  useEffect(() => {
    const unlisten = listen<TradePayload>("trade-success", (event) => {
      wasVisible.current = true;
      setPayload(event.payload);
      setOrderState("idle");
      setMarket(null);
      setUndone(false);
      setBusy(false);
    });
    // WFHub takes sold items off your warframe.market listings by itself.
    const unMarket = listen<{closed: string[]; not_listed: string[]; error: string | null}>("market-synced", (e) => {
      setMarket(e.payload);
      if (e.payload.closed.length > 0) setOrderState("closed");
    });
    return () => {
      unlisten.then((f) => f());
      unMarket.then((f) => f());
    };
  }, []);

  // Hide the transparent window when the card goes away, or it keeps
  // catching mouse clicks over the game.
  useEffect(() => {
    if (payload === null && wasVisible.current) {
      wasVisible.current = false;
      invoke("hide_overlay_window").catch(() => {});
    }
  }, [payload]);

  useEffect(() => {
    if (!payload) return;
    const t = setTimeout(() => setPayload(null), 15000);
    return () => clearTimeout(t);
  }, [payload]);

  if (!payload) return null;

  const aggregated = aggregateItems(payload.items);
  const setName = deduceSetName(aggregated);
  const qty = aggregated[0].quantity || 1;
  const label = setName ?? (qty > 1 ? `${qty}× ${aggregated[0].name}` : aggregated[0].name);
  const removed = payload.record?.removed ?? [];

  async function closeOrder() {
    if (!payload) return;
    setBusy(true);
    try {
      await invoke("wfmarket_confirm_trade", { itemName: setName ?? aggregated[0].name, quantity: qty });
      setOrderState("closed");
      setTimeout(() => setPayload(null), 1500);
    } catch {
      setOrderState("error");
    } finally {
      setBusy(false);
    }
  }

  async function undo() {
    if (!payload?.record) return;
    try {
      await invoke("undo_trade", { id: payload.record.id });
      setUndone(true);
    } catch {
      /* ignore */
    }
  }

  return (
    <div className="pointer-events-none flex h-full w-full items-end justify-end p-3">
      <div className="pointer-events-auto w-full max-w-md rounded-2xl bg-[#0b0b0f]/95 px-4 py-3 shadow-2xl ring-1 ring-emerald-400/30">
        <div className="flex items-center gap-2">
          <span className="truncate text-sm font-medium text-white">{label}</span>
          <span className="ml-auto flex shrink-0 items-center gap-1 text-sm font-semibold text-emerald-400">
            +{payload.platinum}
            <img src="/icons/PlatinumLarge.webp" alt="p" className="h-3.5 w-3.5 object-contain" />
          </span>
        </div>
        <p className="mt-0.5 text-[11px] text-slate-500">
          to {payload.buyer}
          {removed.length > 0 && !undone && <> · removed {removed.length} item{removed.length > 1 ? "s" : ""} from your inventory</>}
          {undone && <> · put back in your inventory</>}
        </p>
        <div className="mt-2.5 flex items-center gap-2">
          <span className="min-w-0 truncate text-[11px]" title={market?.closed.join(", ")}>
            {market === null && orderState === "idle" && <span className="text-slate-500">Updating warframe.market...</span>}
            {market !== null && market.closed.length > 0 && <span className="text-emerald-400">Market: {market.closed.join(", ")}</span>}
            {market !== null && market.closed.length === 0 && !market.error && <span className="text-slate-500">Wasn't listed on warframe.market</span>}
            {market?.error && <span className="text-rose-400">Market update failed: {market.error}</span>}
            {orderState === "error" && <span className="text-rose-400">No matching order found</span>}
          </span>
          <div className="ml-auto flex items-center gap-1.5">
            {removed.length > 0 && !undone && (
              <button onClick={undo} className="rounded-full px-2.5 py-1 text-[11px] text-slate-400 hover:text-white">
                Undo
              </button>
            )}
            <button onClick={() => setPayload(null)} className="rounded-full px-2.5 py-1 text-[11px] text-slate-400 hover:text-white">
              Close
            </button>
            {market?.error && orderState !== "closed" && (
              <button
                onClick={closeOrder}
                disabled={busy}
                className="rounded-full bg-emerald-500 px-3 py-1 text-[11px] font-semibold text-black hover:bg-emerald-400 disabled:opacity-50"
              >
                {busy ? "..." : "Mark sold on market"}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
