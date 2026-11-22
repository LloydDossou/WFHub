# Contributing to WFHub

Thanks for your interest. A few things to know before contributing.

## Platform

WFHub is **macOS only**. It depends on Apple Vision Framework for OCR and macOS-native APIs for window capture. The distributable package currently supports **Apple Silicon (arm64)**.
Feel free to fork and adapt for other platforms, but PRs must be macOS-compatible to be accepted.

## Setup

Follow the [initial setup in the README](README.md#initial-setup). The key steps that are easy to miss:

- Set your local `EE.log` path in Settings, or copy `data/config.json.example` to `data/config.json` and edit it
- Run `./scripts/prepare_python.sh` to prepare the bundled Python runtime and OCR dependencies
- Run `./update.sh` to populate the `data/` folder — the app won't work without it
- Run `python/bin/python3 scripts/data/build_riven_weapon_rules.py` to generate the riven rules required for packaging

## Before submitting a PR

- The project must compile without errors: `source ~/.cargo/env && cargo build --workspace`
- The app must run: `source ~/.cargo/env && npm run tauri dev`
- For changes to dataset updates or packaging, run `python/bin/python3 -B -m unittest discover -s tests -v`
- For release changes, verify `source ~/.cargo/env && npm run package:mac` and test the resulting app

## Things to be careful about

**`xcap-patch/`** — this is a local fork of the `xcap` crate with macOS-specific patches. Do not update it without testing that screen capture still works. A broken xcap means the reward overlay stops working entirely.

**Python scripts** — use the bundled runtime at `python/bin/python3`. Backend code must resolve it through `python_binary()` so packaged apps use their included interpreter. Keep runtime dependencies in `scripts/prepare_python.sh`; users should not need to install Python or packages themselves.

**Hardcoded paths** — avoid hardcoding any local paths (user names, volume names, disk identifiers). Configuration belongs in `data/config.json`.

**`data/` files** — `inventory.json`, `builds.json`, `build_images/`, `hub_state.json`, `config.json`, and `wfmarket_auth.json` are user data and must never be committed or bundled. The `.gitignore` already covers them. Packaged apps store writable data under `~/Library/Application Support/com.wfhub.app/data`; use `data_path()` in backend code and `WFHUB_DATA_DIR` in scripts.

## Scope

This is a personal project built for a specific setup (macOS + Warframe via Wine/CrossOver).
Bug fixes, UI improvements, and new game data integrations are welcome.
