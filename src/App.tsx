import {useEffect, useState} from "react";
import {MemoryRouter, Navigate, NavLink, Route, Routes} from "react-router-dom";
import {
    CalendarDays,
    ChevronsLeft,
    ChevronsRight,
    Compass,
    DollarSign,
    Package,
    Search,
    Settings,
    Sprout,
} from "lucide-react";
import MarketPage from "./pages/MarketPage";
import FarmAdvisorPage from "./pages/FarmAdvisorPage";
import SettingsPage from "./pages/SettingsPage";
import HubPage from "./pages/HubPage";
import ArbitrationSchedulePage from "./pages/ArbitrationSchedulePage";
import VoidTraderInventoryPage from "./pages/VoidTraderInventoryPage";
import WeeklyPage from "./pages/WeeklyPage";
import InventoryHub from "./pages/InventoryHub";
import MarketStatus from "./components/MarketStatus";
import ScanToast from "./components/ScanToast";
import CommandPalette from "./components/CommandPalette";
import {hotkeyLabel, useHotkeys} from "./lib/hotkeys";

type NavItem = {to: string; icon: typeof Compass; label: string};

const GROUPS: {title: string; items: NavItem[]}[] = [
    {
        title: "Trade",
        items: [
            {to: "/inventory", icon: Package, label: "Inventory"},
            {to: "/market", icon: DollarSign, label: "Market"},
        ],
    },
    {
        title: "Game",
        items: [
            {to: "/hub", icon: Compass, label: "World State"},
            {to: "/weekly", icon: CalendarDays, label: "Weekly"},
            {to: "/farm", icon: Sprout, label: "Farm"},
        ],
    },
];

function AppContent() {
    const [open, setOpen] = useState(true);
    const [palette, setPalette] = useState(false);
    const hotkeys = useHotkeys();

    useEffect(() => {
        function onKey(e: KeyboardEvent) {
            if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
                e.preventDefault();
                setPalette((p) => !p);
            }
        }
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, []);

    const linkCls = ({isActive}: {isActive: boolean}) =>
        `flex items-center gap-3 rounded-lg py-2 text-[13px] transition-colors ${open ? "px-3" : "justify-center px-0"} ${
            isActive ? "bg-white/[0.07] text-white" : "text-slate-500 hover:text-slate-200"
        }`;

    return (
        <div className="flex h-screen w-screen overflow-hidden bg-[#09090c] font-sans text-slate-200 antialiased">
            <aside className="flex h-screen shrink-0 flex-col border-r border-white/5 transition-[width] duration-200" style={{width: open ? 216 : 64}}>
                <div className={`flex items-center gap-2.5 pb-4 pt-5 ${open ? "px-5" : "justify-center"}`}>
                    <div className="flex h-7 w-7 items-center justify-center rounded-md bg-gradient-to-b from-slate-100 to-slate-400 font-display text-[12px] font-bold text-black">WF</div>
                    {open && <span className="font-display text-[15px] font-bold uppercase tracking-[0.18em] text-white">WFHub</span>}
                </div>

                <div className="px-3">
                    <button
                        onClick={() => setPalette(true)}
                        title="Search (⌘K)"
                        className={`flex w-full items-center gap-2 rounded-lg bg-white/5 py-2 text-xs text-slate-500 hover:text-slate-300 ${open ? "px-3" : "justify-center"}`}
                    >
                        <Search size={13} />
                        {open && (
                            <>
                                <span className="flex-1 text-left">Search</span>
                                <kbd className="text-[10px] text-slate-600">⌘K</kbd>
                            </>
                        )}
                    </button>
                </div>

                <nav className="custom-scrollbar mt-4 flex-1 space-y-5 overflow-y-auto px-3">
                    {GROUPS.map((g) => (
                        <div key={g.title}>
                            {open && <div className="mb-1 px-3 text-[10px] font-medium uppercase tracking-widest text-slate-700">{g.title}</div>}
                            <div className="space-y-0.5">
                                {g.items.map(({to, icon: Icon, label}) => (
                                    <NavLink key={to} to={to} title={open ? undefined : label} className={linkCls}>
                                        <Icon size={16} strokeWidth={1.75} className="shrink-0" />
                                        {open && <span>{label}</span>}
                                    </NavLink>
                                ))}
                            </div>
                        </div>
                    ))}
                </nav>

                <div className="space-y-2 p-3">
                    <MarketStatus compact={!open} />
                    {open && hotkeys && (
                        <div className="flex flex-wrap gap-x-3 px-1 text-[10px] text-slate-600">
                            <span><kbd className="font-mono text-slate-400">{hotkeyLabel(hotkeys.toggle)}</kbd> show/hide</span>
                            {hotkeys.scan && <span><kbd className="font-mono text-slate-400">{hotkeyLabel(hotkeys.scan)}</kbd> scan</span>}
                        </div>
                    )}
                    <div className={`flex items-center ${open ? "justify-between" : "flex-col gap-2"}`}>
                        <NavLink to="/settings" title="Settings" className={({isActive}) => `rounded-md p-2 ${isActive ? "text-white" : "text-slate-600 hover:text-slate-300"}`}>
                            <Settings size={15} />
                        </NavLink>
                        <button onClick={() => setOpen((o) => !o)} className="rounded-md p-2 text-slate-600 hover:text-slate-300" title={open ? "Collapse" : "Expand"}>
                            {open ? <ChevronsLeft size={15} /> : <ChevronsRight size={15} />}
                        </button>
                    </div>
                </div>
            </aside>

            <main className="custom-scrollbar min-h-0 min-w-0 flex-1 overflow-y-auto">
                <Routes>
                    <Route path="/hub" element={<HubPage />} />
                    <Route path="/weekly" element={<WeeklyPage />} />
                    <Route path="/market" element={<MarketPage />} />
                    <Route path="/inventory" element={<InventoryHub />} />
                    <Route path="/sell" element={<Navigate to="/inventory" replace />} />
                    <Route path="/my-orders" element={<Navigate to="/inventory" replace state={{tab: "trade"}} />} />
                    <Route path="/farm" element={<FarmAdvisorPage />} />
                    <Route path="/settings" element={<SettingsPage />} />
                    <Route path="/hub/arbitrations" element={<ArbitrationSchedulePage />} />
                    <Route path="/hub/void-trader" element={<VoidTraderInventoryPage />} />
                    <Route path="*" element={<Navigate to="/inventory" replace />} />
                </Routes>
            </main>

            <ScanToast />
            <CommandPalette open={palette} onClose={() => setPalette(false)} />
        </div>
    );
}

export default function App() {
    return (
        <MemoryRouter initialEntries={["/inventory"]}>
            <AppContent />
        </MemoryRouter>
    );
}
