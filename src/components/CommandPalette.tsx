import {useEffect, useMemo, useRef, useState} from "react";
import {useNavigate} from "react-router-dom";
import {invoke} from "@tauri-apps/api/core";
import {CornerDownLeft, Search} from "lucide-react";

interface Entry {
    id: string;
    label: string;
    hint: string;
    run: () => void;
}

const PAGES: [string, string, object?][] = [
    ["Inventory · Prime parts", "/inventory", {tab: "primes"}],
    ["Inventory · Arcanes", "/inventory", {tab: "arcanes"}],
    ["Inventory · Trade", "/inventory", {tab: "trade"}],
    ["Market", "/market"],
    ["World State", "/hub"],
    ["Weekly", "/weekly"],
    ["Farm Advisor", "/farm"],
    ["Settings", "/settings"],
];

/** ⌘K: jump to a page, or look up any item (your inventory or a market price check). */
export default function CommandPalette({open, onClose}: {open: boolean; onClose: () => void}) {
    const navigate = useNavigate();
    const [q, setQ] = useState("");
    const [sel, setSel] = useState(0);
    const [items, setItems] = useState<{name: string; slug: string}[]>([]);
    const [owned, setOwned] = useState<{primes: Set<string>; arcanes: Set<string>}>({primes: new Set(), arcanes: new Set()});
    const inputRef = useRef<HTMLInputElement>(null);

    useEffect(() => {
        if (!open) return;
        setQ("");
        setSel(0);
        setTimeout(() => inputRef.current?.focus(), 0);
        if (items.length === 0) invoke<string>("read_items_list").then((r) => setItems(JSON.parse(r))).catch(() => {});
        invoke<string>("read_inventory")
            .then((r) => {
                const inv = JSON.parse(r);
                setOwned({primes: new Set(inv.prime_parts ?? []), arcanes: new Set(inv.arcanes ?? [])});
            })
            .catch(() => {});
    }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

    const entries = useMemo<Entry[]>(() => {
        const t = q.trim().toLowerCase();
        const go = (path: string, state?: object) => () => {
            navigate(path, {state});
            onClose();
        };
        const pages = PAGES.filter(([l]) => !t || l.toLowerCase().includes(t)).map(([label, path, state]) => ({
            id: `p:${label}`,
            label,
            hint: "Page",
            run: go(path, state),
        }));
        if (t.length < 2) return pages;

        const words = t.split(/\s+/);
        const matches = items
            .filter((i) => words.every((w) => i.name.toLowerCase().includes(w)))
            .sort((a, b) => a.name.length - b.name.length)
            .slice(0, 8);
        const out: Entry[] = [];
        for (const i of matches) {
            const isArcane = owned.arcanes.has(i.name) || /^(Arcane|Molt|Residual|Virtuos|Magus|Exodia|Theorem|Eternal|Cascadia|Primary|Secondary|Melee) /.test(i.name);
            const isPrime = i.name.includes(" Prime");
            const base = i.name.replace(/ Set$/, "").match(/^(.+? Prime)/)?.[1];
            if (isPrime || owned.arcanes.has(i.name)) {
                const mine = owned.primes.has(i.name) || owned.arcanes.has(i.name);
                out.push({
                    id: `i:${i.slug}`,
                    label: i.name,
                    hint: mine ? "In your inventory" : "Show in inventory",
                    run: go("/inventory", {tab: isArcane && !isPrime ? "arcanes" : "primes", q: isPrime && base ? base : i.name}),
                });
            }
            out.push({id: `m:${i.slug}`, label: i.name, hint: "Price check", run: go("/market", {autoSearch: i.name})});
        }
        return [...pages, ...out].slice(0, 12);
    }, [q, items, owned, navigate, onClose]);

    useEffect(() => setSel(0), [q]);

    if (!open) return null;

    return (
        <div className="fixed inset-0 z-[70] flex items-start justify-center bg-black/50 pt-[14vh]" onMouseDown={onClose}>
            <div className="w-[560px] overflow-hidden rounded-2xl border border-white/10 bg-[#111116] shadow-2xl" onMouseDown={(e) => e.stopPropagation()}>
                <div className="flex items-center gap-3 px-4 py-3">
                    <Search size={15} className="text-slate-500" />
                    <input
                        ref={inputRef}
                        value={q}
                        onChange={(e) => setQ(e.target.value)}
                        onKeyDown={(e) => {
                            if (e.key === "Escape") onClose();
                            else if (e.key === "ArrowDown") {
                                e.preventDefault();
                                setSel((s) => Math.min(s + 1, entries.length - 1));
                            } else if (e.key === "ArrowUp") {
                                e.preventDefault();
                                setSel((s) => Math.max(s - 1, 0));
                            } else if (e.key === "Enter") entries[sel]?.run();
                        }}
                        placeholder="Search items or pages"
                        className="flex-1 bg-transparent text-sm text-white outline-none placeholder:text-slate-600"
                    />
                    <kbd className="text-[10px] text-slate-600">esc</kbd>
                </div>
                {entries.length > 0 && (
                    <div className="custom-scrollbar max-h-[50vh] overflow-y-auto border-t border-white/5 p-1.5">
                        {entries.map((e, i) => (
                            <button
                                key={e.id}
                                onMouseEnter={() => setSel(i)}
                                onClick={e.run}
                                className={`flex w-full items-center justify-between rounded-lg px-3 py-2 text-left text-sm ${i === sel ? "bg-white/10 text-white" : "text-slate-300"}`}
                            >
                                <span className="truncate">{e.label}</span>
                                <span className="flex shrink-0 items-center gap-1.5 text-[11px] text-slate-500">
                                    {e.hint}
                                    {i === sel && <CornerDownLeft size={11} />}
                                </span>
                            </button>
                        ))}
                    </div>
                )}
            </div>
        </div>
    );
}
