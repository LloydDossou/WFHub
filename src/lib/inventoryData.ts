import {useCallback, useEffect, useMemo, useState} from "react";
import {invoke} from "@tauri-apps/api/core";
import {listen} from "@tauri-apps/api/event";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface SetPart {
    name: string;
    slug: string;
    qty: number;
    ducats: number;
}

export interface SetDef {
    set_name: string;
    set_slug: string;
    parts: SetPart[];
}

export interface PriceInfo {
    avg?: number | null;
    buy?: number | null;
    sell?: number | null;
    ducats?: number | null;
}

export interface InventoryFile {
    prime_parts?: string[];
    arcanes?: string[];
    mods?: string[];
    counts?: Record<string, Record<string, number>>;
    /** Arcane ranks read from the card diamonds: {name: {"5": 1, "0": 2}} ("?" = unread) */
    arcane_ranks?: Record<string, Record<string, number>>;
    scanned_at?: string;
}

export interface Snapshot {
    inventory: InventoryFile | null;
    sets: Record<string, SetDef> | null;
    prices: Record<string, PriceInfo> | null;
    ducats: Record<string, number> | null;
    items: {name: string; slug: string}[] | null;
    vault: Record<string, {category: string; vaulted: boolean}> | null;
}

export interface PartState extends SetPart {
    owned: number;
    /** owned minus what complete sets use */
    left: number;
}

export interface SetAnalysis {
    base: string;
    def: SetDef;
    parts: PartState[];
    complete: number;
    /** parts short for the next set */
    missing: PartState[];
    missingUnits: number;
    ownedParts: number;
    vaulted: boolean | null;
    category: string | null;
}

export const WF_SUB_BP = /\b(Chassis|Neuroptics|Systems|Harness|Wings) Blueprint$/;

/** Fallback when set_components.json is missing: group market items by set name (1 of each). */
function setsFromItemsList(items: {name: string; slug: string}[], ducats: Record<string, number>): Record<string, SetDef> {
    const out: Record<string, SetDef> = {};
    const sorted = [...items].sort((a, b) => a.name.localeCompare(b.name));
    for (const s of items) {
        if (!s.name.endsWith(" Set") || !s.name.includes(" Prime")) continue;
        const base = s.name.slice(0, -" Set".length);
        const parts = sorted
            .filter((i) => i.name.startsWith(base + " ") && !i.name.endsWith(" Set"))
            .map((i) => ({name: i.name, slug: i.slug, qty: 1, ducats: ducats[i.name] ?? 0}));
        if (parts.length > 0) out[base] = {set_name: s.name, set_slug: s.slug, parts};
    }
    return out;
}

// ─── Hook: everything about the inventory, kept fresh ────────────────────────

export function useInventoryData() {
    const [snap, setSnap] = useState<Snapshot | null>(null);
    const [error, setError] = useState<string | null>(null);

    const load = useCallback(async () => {
        try {
            setSnap(JSON.parse(await invoke<string>("read_sell_snapshot")));
            setError(null);
        } catch (e) {
            setError(String(e));
        }
    }, []);

    useEffect(() => {
        load();
        const offs = [
            listen("inventory-scan-finished", () => load()),
            listen("inventory-changed", () => load()),
            listen("prices-updated", () => load()),
        ];
        return () => offs.forEach((p) => p.then((f) => f()));
    }, [load]);

    // Exact recipes (set_components.json) where downloaded, a 1-of-each guess
    // for the rest. "exactSets" is true once nearly every set has a recipe.
    const setDefs = useMemo<Record<string, SetDef>>(() => {
        if (!snap) return {};
        const guess = setsFromItemsList(snap.items ?? [], snap.ducats ?? {});
        return {...guess, ...(snap.sets ?? {})};
    }, [snap]);
    const exactCount = snap?.sets ? Object.keys(snap.sets).length : 0;
    const exactSets = exactCount > 0 && exactCount >= Object.keys(setDefs).length * 0.9;

    const slugByName = useMemo(() => {
        const m = new Map<string, string>();
        for (const i of snap?.items ?? []) m.set(i.name, i.slug);
        return m;
    }, [snap]);

    const rawOwned = useCallback(
        (type: string, name: string): number => {
            const inv = snap?.inventory;
            const c = inv?.counts?.[type]?.[name];
            if (c !== undefined) return c;
            const list = (inv?.[type as keyof InventoryFile] as string[] | undefined) ?? [];
            return list.includes(name) ? 1 : 0;
        },
        [snap],
    );

    /** Owned count for a market part name. Warframe component blueprints can be
     *  stored as "X Chassis" or "X Chassis Blueprint" by the scan: same item. */
    const ownedPart = useCallback(
        (marketName: string): number => {
            const direct = rawOwned("prime_parts", marketName);
            if (WF_SUB_BP.test(marketName)) {
                return Math.max(direct, rawOwned("prime_parts", marketName.slice(0, -" Blueprint".length)));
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
                owned: ownedPart(p.name),
                left: 0,
            }));
            const ownedParts = parts.filter((p) => p.owned > 0).length;
            if (ownedParts === 0) continue;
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
                ownedParts,
                vaulted: meta ? meta.vaulted : null,
                category: meta ? meta.category : null,
            });
        }
        return out.sort((a, b) => a.base.localeCompare(b.base));
    }, [setDefs, ownedPart, snap]);

    const cachedPrice = useCallback(
        (name: string): number | null => {
            const p = snap?.prices?.[name];
            const v = p?.sell ?? p?.avg ?? null;
            return v === null || v === undefined ? null : Math.round(v);
        },
        [snap],
    );

    const slugOf = useCallback((name: string, fallback?: string) => fallback || slugByName.get(name) || "", [slugByName]);

    async function setCount(type: string, name: string, next: number) {
        const n = Math.max(0, Math.min(9999, next));
        await invoke("set_inventory_count", {scanType: type, name, count: n});
        // The scan may also have stored the crafted-looking name of a warframe
        // component blueprint. Fold it into the market name so it isn't counted twice.
        if (type === "prime_parts" && WF_SUB_BP.test(name)) {
            const alt = name.slice(0, -" Blueprint".length);
            if (rawOwned("prime_parts", alt) > 0) {
                await invoke("set_inventory_count", {scanType: type, name: alt, count: 0});
            }
        }
        await load();
    }

    return {snap, error, load, exactSets, setDefs, analyses, rawOwned, ownedPart, cachedPrice, slugOf, setCount};
}

export type InventoryData = ReturnType<typeof useInventoryData>;

// ─── Wishlist (sets you want to build) ────────────────────────────────────────

export function useWishlist() {
    const [list, setList] = useState<string[]>([]);
    useEffect(() => {
        invoke<string>("read_user_json", {name: "wishlist.json"})
            .then((raw) => {
                const v = JSON.parse(raw);
                if (Array.isArray(v)) setList(v);
            })
            .catch(() => {});
    }, []);
    function toggle(base: string) {
        setList((prev) => {
            const next = prev.includes(base) ? prev.filter((b) => b !== base) : [...prev, base].sort();
            invoke("write_user_json", {name: "wishlist.json", content: JSON.stringify(next)}).catch(() => {});
            return next;
        });
    }
    return {wishlist: list, toggleWish: toggle};
}

export function fmt(n: number | null | undefined): string {
    if (n === null || n === undefined || !isFinite(n)) return "-";
    return Math.round(n).toString();
}
