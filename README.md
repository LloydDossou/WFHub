# WFHub (Mac / CrossOver fork)

macOS desktop app with utilities for Warframe. Combines a React frontend with a Tauri/Rust backend to capture the game window, read `EE.log`, run OCR via Apple Vision, and display real-time game data.


> **Fork note:** this is a fork of [AdrianBerrs/WFHub](https://github.com/AdrianBerrs/WFHub) (MIT), tuned for playing Warframe on Apple Silicon Macs through **CrossOver**. Contributions from other Mac players are welcome.

## What this fork adds

- **Relic reward overlay that keeps up:** reward detection runs on its own thread and polls the reward screen, so the overlay shows reliably even when `EE.log` is written late. It auto-hides and stays above full-screen games.
- **Auto-tracks your relic pick:** detects which reward card you selected (corner/frame detection) and adds that prime part to your inventory. No "which one did you take" prompt.
- **Trades sync to warframe.market:** after a trade, the matching listings (or the whole set listing) are closed on warframe.market automatically.
- **Foundry builds deduct parts:** confirmed builds subtract the components from your inventory.
- **Accurate inventory scans:** card-based parsing of the prime parts screen with count-badge reading (OCR + template match), plus arcane screen auto-detection with **rank** counts.
- **Better prices:** sell prices use in-game sellers, filter bait listings, refresh concurrently with priority for items you own, and pause during relic screens.
- **Cybertruck-style UI** (brushed steel, sharp chamfered corners, Rajdhani font). Rivens and Builds pages are hidden from the sidebar (code still present).
- **Fast launcher:** `./wfhub.sh` runs an optimized prebuilt copy and rebuilds automatically when the code changes.

### Quick start (Mac + CrossOver)

```bash
./update.sh          # download game data
./wfhub.sh           # build (first time takes a few minutes) and run
```

Point WFHub at your CrossOver `EE.log` in Settings, usually:
`~/Library/Application Support/CrossOver/Bottles/<bottle>/drive_c/users/crossover/AppData/Local/Warframe/EE.log`

Tested on a MacBook Air M2 at 1080p-class resolutions. Overlay/scan geometry scales with resolution but other aspect ratios are less tested, so issues and PRs are welcome.

## Features

- **World State**: live game cycles (Cetus, Vallis, Cambion, Zariman), sortie of the day, active invasions, arbitrations with next 3 upcoming slots, Void Trader, alerts — auto-refresh
- **Weekly**: Duviri Circuit weekly rotation and rewards
- **Market Prices**: fuzzy search with autocomplete and top orders from `warframe.market`
- **My Orders**: view and manage your warframe.market orders (close, edit, delete) and set your market status (online / in game / offline); auto-detects trades from EE.log and closes matching orders on warframe.market
- **Farm Advisor**: drop sources grouped by type, with drop chance and run estimates
- **Build Analyzer**: OCR of build screenshots to identify mods (accessed from Builds & Mods)
- **Builds & Mods**: storage and management of saved builds grouped by Warframe / Weapon / Other, with optional linked entity
- **Inventory**: automated scan of mods, arcanes, and prime parts; filter mods by polarity/type, arcanes by class, primes by category and vault status; sell panel integrated with warframe.market
- **Riven**: riven advisor with roll evaluation and Kuva/Tenet progenitor tutorial
- **Arbitration Schedule**: full arbitration rotation list
- **Void Trader Inventory**: Baro Ki'Teer's current inventory
- **Settings**: app configuration and utility actions

## Stack

- Tauri 2 + Rust
- React 18 + TypeScript + Vite
- Tailwind CSS 4
- Python 3 + Apple Vision Framework (pyobjc)
- xcap (local fork in `xcap-patch/`)
- reqwest

## Structure

```text
WFHub/
├── src/                              # React frontend
│   ├── App.tsx                       # collapsible sidebar + routing (MemoryRouter)
│   ├── main.tsx
│   ├── overlay.tsx                   # HUD window entry point
│   ├── index.css
│   ├── components/
│   │   ├── RewardOverlay.tsx         # reward HUD component
│   │   └── TradeSuccessOverlay.tsx   # trade confirmation overlay
│   ├── pages/
│   │   ├── HubPage.tsx
│   │   ├── MarketPage.tsx
│   │   ├── MyOrdersPage.tsx
│   │   ├── FarmAdvisorPage.tsx
│   │   ├── BuildAnalyzerPage.tsx
│   │   ├── BuildTrackerPage.tsx
│   │   ├── InventoryPage.tsx
│   │   ├── RivenAdvisorPage.tsx
│   │   ├── ArbitrationSchedulePage.tsx
│   │   ├── VoidTraderInventoryPage.tsx
│   │   └── SettingsPage.tsx
│   └── lib/
│       ├── search.ts
│       └── modSpecialSources.ts
├── src-tauri/                        # Tauri/Rust backend
│   └── src/
│       ├── lib.rs                    # entry point: tray, hotkey, reward monitor, commands
│       ├── ocr.rs                    # reward screen image preprocessing
│       ├── inventory.rs              # inventory scan
│       └── theme.rs                  # game visual theme detection
├── scripts/
│   ├── ocr/
│   │   ├── ocr_vision.py             # reward screen OCR (daemon mode)
│   │   ├── ocr_vision_build.py       # build screenshot OCR
│   │   ├── ocr_vision_riven.py       # riven OCR
│   │   └── ocr_item_name.py          # item name OCR
│   ├── automation/
│   │   ├── inventory_ocr.py          # batch inventory OCR
│   │   ├── inventory_scroll.py       # automated inventory scrolling
│   │   └── forja_click.py            # automated Foundry clicks
│   └── data/
│       ├── build_enemy_locations.py  # generates enemyLocations.json
│       ├── build_riven_weapon_rules.py # generates rivenWeaponRules.json
│       ├── build_ducat_values.py     # generates ducat_values.json
│       ├── build_items_prices.py     # generates items_prices.json
│       ├── build_circuit_images.py   # generates circuit_images.json
│       ├── generate_prime_parts.py   # prime parts generation helper
│       └── update_prime_parts.py     # updates prime_parts.json
├── data/                             # game datasets (gitignored — see below)
│   └── rivenWeaponRulesSource_*.csv  # riven CSV sources (versioned)
├── python/                           # bundled CPython + pyobjc (generated, gitignored)
├── xcap-patch/                       # local xcap fork with macOS patches
├── scripts/prepare_python.sh         # downloads the bundled Python + OCR deps
├── update.sh                         # main dataset update script
└── update_prices.sh
```

## Main pipelines

### Reward overlay

```
EE.log → lib.rs (thread polling every 200ms)
  → single trigger: "VoidProjections: OpenVoidProjectionRewardScreen"
      (matches both the host variant and the "...RMI" client variant)
  → 10s cooldown; waits 3.5s before capture
  → captures "Warframe" window via xcap
  → ocr.rs: detect_theme() + extract_parts() → /tmp/wfinfo_prefilter.png
  → lib.rs: calls pre-warmed OCR daemon (~1-2s)
  → scripts/ocr/ocr_vision.py (daemon mode):
      → detects gold peaks to find the cards' start/end
      → always splits into 4 equal cards (fissures are 4 players)
      → Apple Vision OCR per card + fuzzy match against prices.json
  → lib.rs: show_overlay()
  → RewardOverlay.tsx: displays HUD for 15s
```

### Inventory scan

```
InventoryPage → start_inventory_scan
  → inventory.rs: captures frames + auto-scroll
  → scripts/automation/inventory_ocr.py --batch
  → merges into data/inventory.json
```

### Trade detection

```
EE.log → lib.rs (thread polling every 200ms, circular buffer of 200 lines)
  → detects "The trade was successful!"
  → parses previous "Are you sure..." dialog lines for items, buyer, platinum
  → deduces set (multiple prime parts) vs single part
  → TradeSuccessOverlay.tsx: confirmation card at bottom-right
  → user confirms → wfmarket_confirm_trade:
      GET /v2/orders/my → filter sell+visible → resolve itemId via GET /v2/item/{id}
      → fuzzy match by name/slug → PATCH /v2/order/{id}/close
```

### Build Analyzer

```
BuildTrackerPage → "Build Analyze" button → BuildAnalyzerPage
  → screenshot or upload
  → scripts/ocr/ocr_vision_build.py
  → list of identified mods
  → optionally saved to data/builds.json
```

## Hotkeys

| Hotkey | Action |
|---|---|
| `CmdOrCtrl+Shift+W` | Toggle main window |

## Data in `data/`

The `data/` folder is gitignored (except the riven CSVs). After cloning, run `./update.sh` to populate it.

In a **bundled app** (`.dmg`), the datasets ship inside the app bundle and are seeded into the writable app-data directory (`~/Library/Application Support/com.wfhub.app/data`) on first run. The "Update datasets" button writes there too, so updates work without re-installing.

**Game datasets** (generated by `update.sh`):

| File | Source |
|---|---|
| `prices.json` | warframestat.us |
| `items_list.json` | warframe.market API v2 |
| `mods_all.json`, `modLocations.json` | WFCD / drops.warframestat.us |
| `enemyModTables.json`, `transientRewards.json` | drops.warframestat.us |
| `missionRewards.json`, `cetusBountyRewards.json`, `solarisBountyRewards.json`, `zarimanRewards.json`, `relics.json` | drops.warframestat.us |
| `prime_parts.json`, `enemyLocations.json` | generated by scripts |
| `prime_vault.json` | generated manually via WFCD — vault status per prime set |
| `mod_meta.json` | generated via WFCD Mods.json — polarity + type per mod |
| `mod_images.json`, `arcane_images.json` | warframestat.us CDN — thumbnails and metadata |
| `rivenStats.json`, `rivenWeaponRules.json` | generated by scripts |
| `Export*.json`, `dict.en.json` | browse.wf (public export) |

**User data** (never versioned):

- `inventory.json` — inventory scan results (mods, arcanes, prime\_parts)
- `builds.json` + `build_images/` — saved builds
- `hub_state.json` — internal hub state cache
- `wfmarket_auth.json` — warframe.market JWT token

## Requirements

- macOS
- Node.js + npm (dev only)
- Rust + cargo (dev only)
- Python for OCR (bundled in the `.dmg`, so end users need nothing here; for the
  terminal/dev route use `scripts/prepare_python.sh` or a system python with
  pyobjc)
- macOS permissions: screen recording and accessibility (for mouse automation)

## Initial setup

```bash
# 1. install Node dependencies
npm install

# 2. prepare the bundled Python (downloads a relocatable CPython + pyobjc/numpy/Pillow)
./scripts/prepare_python.sh

# 3. populate game datasets
./update.sh

# 4. configure the EE.log path
#    Either set it from the app (Settings → Warframe → EE.log path, with an
#    auto-detect button), or edit data/config.json manually:
cp data/config.json.example data/config.json
# edit data/config.json with the correct EE.log path for your machine
```

## Development

```bash
# full app (frontend + backend)
source ~/.cargo/env && npm run tauri dev

# frontend only
npm run dev

# build frontend
npm run build

# build Rust workspace
source ~/.cargo/env && cargo build --workspace

# debug mode with intermediate files written to /tmp/
WFHUB_DEBUG_FILES=1 npm run tauri dev

# monitor OCR daemon logs
tail -f /tmp/wfhub_debug.log
```

## Building a distributable app (.dmg)

```bash
# ensure datasets are present (bundling requires them)
./update.sh

# prepare the bundled Python (skip if already done; the .dmg ships it so end
# users don't need to install anything)
./scripts/prepare_python.sh

# build and bundle .app + .dmg
source ~/.cargo/env && npm run package:mac
```

Output goes to `target/release/bundle/macos/WFHub.app` and `target/release/bundle/dmg/WFHub_0.2.3_aarch64.dmg`. The bundle ships the datasets (`data/`), all scripts, `update.sh`, and a self-contained CPython with pyobjc/numpy/Pillow, so end users only need macOS and the screen-recording/accessibility permissions — no Node, Rust, or Python install required.

## Distribution status and verification

The current package supports **Apple Silicon (arm64) only**. Intel and universal
builds need a matching Python runtime and native Python wheels; changing only the
Rust target is insufficient. `npm run package:mac` checks the bundled runtime,
OCR imports and required JSON resources before building `.app` and `.dmg`.

Dataset updates use the bundled Python standard library and macOS `curl`.
Users do not need Homebrew, `jq`, `requests`, Node or Rust. Release builds always
use packaged scripts/Python and writable Application Support data, even when the
original source checkout still exists. OCR reads updated prices and inventory
reference files from that writable directory.

After cloning, prepare Python and datasets as above. Also generate riven rules:

```bash
python/bin/python3 scripts/data/build_riven_weapon_rules.py
python/bin/python3 -B -m unittest discover -s tests -v
npm run package:mac
```

### Signing and notarization

A local build without an Apple certificate is a test package, not a notarized
public release. For normal Gatekeeper installation, use a Developer ID
Application certificate and Apple notarization credentials. Never commit
certificates, passwords or API keys. Follow the
[Tauri macOS signing guide](https://v2.tauri.app/distribute/sign/macos/), including
signing embedded executable code (the Python interpreter, libraries and native
extensions). Validate the final signed artifact before publishing:

```bash
codesign --verify --deep --strict --verbose=2 target/release/bundle/macos/WFHub.app
spctl --assess --type execute --verbose=2 target/release/bundle/macos/WFHub.app
xcrun stapler validate target/release/bundle/macos/WFHub.app
```

### Test on a clean Mac before publishing

1. Download the DMG through a browser, drag the app to Applications and launch it
   without the source checkout or development tools installed.
2. Confirm the menu-bar icon appears; closing the window should keep it running.
3. Grant Screen Recording and Accessibility permissions in System Settings;
   relaunch if macOS requests it. Verify the configured/detected `EE.log` path.
4. Test reward OCR/overlay, inventory scanning, build OCR and dataset updates.
5. Restart and confirm settings, inventory and builds persist under
   `~/Library/Application Support/com.wfhub.app/data`.
6. Confirm a fresh account starts without another user's settings, inventory,
   builds or market credentials. Verify Gatekeeper and notarization checks above.

The preflight and automated tests do not replace this manual installation test.

## Credits

- [warframe.market](https://warframe.market) — market price data
- [WFCD / warframestat.us](https://warframestat.us) — drop tables and item data
- [browse.wf](https://browse.wf) — Warframe public export data
- [Warframe](https://warframe.com) — game data © Digital Extremes

## Notes

- Python scripts run via the bundled CPython (`scripts/prepare_python.sh`) when present, falling back to `/usr/bin/python3`; `update.sh` uses `$PYTHON`/`WFHUB_PYTHON`
- Do not update the `xcap` crate without validating the fork in `xcap-patch/`
- The app uses a tray icon with `ActivationPolicy::Accessory` (no Dock icon); closing the window hides it, does not quit
- Changes to `scripts/ocr/ocr_vision.py` take effect on app restart (no Rust rebuild needed); changes to `lib.rs` require `npm run tauri build`
