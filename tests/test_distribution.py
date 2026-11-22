import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent.parent


def load_module(name, path):
    spec = importlib.util.spec_from_file_location(name, ROOT / path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


validator = load_module("validator", "scripts/data/validate_json.py")
prices = load_module("prices", "scripts/data/build_items_prices.py")


class DistributionTests(unittest.TestCase):
    def test_dataset_transforms(self):
        item = {"slug": "test", "i18n": {"en": {"name": "Test"}}}
        self.assertEqual(validator.transform({"data": [item]}, "items"),
                         [{"slug": "test", "name": "Test"}])
        mods = [{"name": "Test", "fusionLimit": 0}, {"name": "Other"}]
        self.assertEqual(validator.transform(mods, "names"), ["Test", "Other"])
        self.assertEqual(validator.transform(mods, "ranks"), {"Test": 0})
        for invalid in ({"error": "unavailable"}, [], None, "HTML"):
            with self.assertRaises(ValueError):
                validator.transform(invalid, "identity")
        with self.assertRaises(ValueError):
            validator.transform({}, "array")

    def test_market_request_has_timeout_and_handles_empty_orders(self):
        with patch.object(prices.urllib.request, "urlopen") as request:
            request.return_value.__enter__.return_value = io.BytesIO(
                b'{"data":{"buy":[],"sell":[{"platinum":12}]}}')
            self.assertEqual(prices.fetch_market_top("test"), (None, 12))
            self.assertEqual(request.call_args.kwargs["timeout"], 15)

    def test_price_update_preserves_existing_file_on_invalid_download(self):
        # A fake curl makes this deterministic and requires no network or jq.
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp)
            curl = directory / "curl"
            curl.write_text('#!/bin/sh\nprintf \'{"error":"upstream"}\' > "$3"\nprintf 200\n')
            curl.chmod(0o755)
            destination = directory / "data with spaces"
            destination.mkdir()
            target = destination / "prices.json"
            target.write_text('[{"name":"existing"}]')
            env = dict(os.environ, PATH=f"{directory}:/usr/bin:/bin",
                       WFHUB_DATA_DIR=str(destination),
                       WFHUB_PYTHON=str(ROOT / "python/bin/python3"))
            result = subprocess.run(["/bin/sh", str(ROOT / "update_prices.sh")],
                                    env=env, capture_output=True, text=True)
            self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
            self.assertEqual(json.loads(target.read_text()), [{"name": "existing"}])
            curl.write_text('#!/bin/sh\nprintf \'[{"name":"new"}]\' > "$3"\nprintf 200\n')
            result = subprocess.run(["/bin/sh", str(ROOT / "update_prices.sh")],
                                    env=env, capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            self.assertEqual(json.loads(target.read_text()), [{"name": "new"}])


if __name__ == "__main__":
    unittest.main()
