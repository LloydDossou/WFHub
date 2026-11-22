#!/usr/bin/env python3
"""Validate and transform downloaded datasets without requiring jq."""

import json
import sys


def transform(data, mode):
    if mode == "items":
        data = [{"slug": item["slug"], "name": item["i18n"]["en"]["name"]}
                for item in data["data"]]
    elif mode == "names":
        data = [item["name"] for item in data]
    elif mode == "ranks":
        data = {item["name"]: item["fusionLimit"] for item in data
                if item.get("fusionLimit") is not None}
    elif mode not in ("identity", "array"):
        raise ValueError(f"Unknown dataset transform: {mode}")
    if not ((isinstance(data, list) and len(data) > 0)
            or (mode != "array" and isinstance(data, dict) and "error" not in data)):
        raise ValueError("Expected a dataset array or object without an error")
    return data


if __name__ == "__main__":
    try:
        with open(sys.argv[1], encoding="utf-8") as source:
            data = transform(json.load(source), sys.argv[2])
        if len(sys.argv) > 3:
            with open(sys.argv[3], "w", encoding="utf-8") as target:
                json.dump(data, target, ensure_ascii=False)
    except (OSError, ValueError, KeyError, TypeError) as error:
        print(f"Invalid dataset: {error}", file=sys.stderr)
        sys.exit(1)
