import ReactDOM from "react-dom/client";
import {getCurrentWindow} from "@tauri-apps/api/window";
import RewardOverlay from "./components/RewardOverlay";
import TradeSuccessOverlay from "./components/TradeSuccessOverlay";
import MiniPanel from "./components/MiniPanel";
import "./index.css";

// Both overlay windows load this page; the window label decides what shows.
for (const el of [document.documentElement, document.body]) {
    el.style.background = "transparent";
    el.style.border = "none";
}

const isMini = getCurrentWindow().label === "mini";

ReactDOM.createRoot(document.getElementById("overlay-root")!).render(
    isMini ? (
        <div className="h-screen w-screen p-[2px]">
            <MiniPanel />
        </div>
    ) : (
        <>
            <RewardOverlay />
            <TradeSuccessOverlay />
        </>
    ),
);
