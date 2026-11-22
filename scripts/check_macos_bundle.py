#!/usr/bin/env python3
"""Fail before bundling if the self-contained macOS runtime is incomplete."""

import json
import platform
import subprocess
from pathlib import Path


def main():
    root = Path(__file__).resolve().parent.parent
    if platform.system() != "Darwin" or platform.machine() != "arm64":
        raise SystemExit("This package supports Apple Silicon Macs only (arm64).")
    config = json.loads((root / "src-tauri/tauri.conf.json").read_text())
    for resource in config["bundle"]["resources"]:
        path = root / "src-tauri" / resource
        if not path.exists():
            raise SystemExit(f"Missing bundle resource: {path}. See README build setup.")
        if path.suffix == ".json":
            json.loads(path.read_text())
    subprocess.run([
        str(root / "python/bin/python3"), "-B", "-c",
        "import platform, Vision, Quartz, numpy, PIL; "
        "assert platform.machine() == 'arm64', 'Bundled Python must be arm64'",
    ], check=True)
    print("Apple Silicon runtime, OCR imports and bundled datasets OK.")


if __name__ == "__main__":
    main()
