"""Unpack an "Export training data" file from the app into a folder the trainer reads.

    python scripts/import_training_export.py account-scanner-training-2026-12-19.json data/training/real/export1

Writes OUTDIR/<n>.png and OUTDIR/labels.csv (file, value, ocr_text, item), the same
layout as scripts/amount_crops.py. Then train the personal model with
    python -m training.train ... --finetune-real data/training/real/export1
Keep OUTDIR under data/ (private, never published).
"""
from __future__ import annotations

import argparse
import base64
import csv
import json
from pathlib import Path


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("export", type=Path)
    ap.add_argument("out", type=Path)
    a = ap.parse_args()
    d = json.loads(a.export.read_text(encoding="utf-8"))
    if d.get("kind") != "account-scanner-training":
        raise SystemExit("not an Account Scanner training export")
    a.out.mkdir(parents=True, exist_ok=True)
    rows = []
    for i, c in enumerate(d["crops"]):
        head, _, data = c["image"].partition(",")
        ext = "png" if "png" in head else "jpg"
        name = f"{i:05d}.{ext}"
        (a.out / name).write_bytes(base64.b64decode(data))
        rows.append({"file": name, "value": int(c["value"]), "ocr_text": c.get("read_as", ""), "item": c.get("item", "")})
    with (a.out / "labels.csv").open("w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=["file", "value", "ocr_text", "item"])
        w.writeheader()
        w.writerows(rows)
    print(f"{len(rows)} crops -> {a.out}")


if __name__ == "__main__":
    main()
