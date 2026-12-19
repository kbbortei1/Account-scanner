"""Experiment: does reading each amount crop several ways, then voting, beat one reading?

    python scripts/amount_variants.py data/training/real/shot1 data/training/real/shot2

Uses the general text reader (PP-OCR recognition only) on variants of each crop and
scores "value right" with the app's own amount rules.
"""
from __future__ import annotations

import csv
import sys
from collections import Counter
from pathlib import Path

import cv2
import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from system_a.amounts import parse_amount  # noqa: E402
from system_a.ocr import _engine  # noqa: E402


def variants(img: np.ndarray) -> dict[str, np.ndarray]:
    g = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
    out = {"as_is": img}
    clahe = cv2.createCLAHE(clipLimit=2.5, tileGridSize=(2, 4)).apply(g)
    out["contrast"] = cv2.cvtColor(clahe, cv2.COLOR_GRAY2BGR)
    bw = cv2.adaptiveThreshold(g, 255, cv2.ADAPTIVE_THRESH_GAUSSIAN_C, cv2.THRESH_BINARY, 31, 12)
    out["black_white"] = cv2.cvtColor(bw, cv2.COLOR_GRAY2BGR)
    out["wider"] = cv2.resize(img, (int(img.shape[1] * 1.35), img.shape[0]), interpolation=cv2.INTER_CUBIC)
    out["thicker"] = cv2.erode(img, np.ones((2, 2), np.uint8))
    h, w = img.shape[:2]
    py, px = int(h * 0.08), int(h * 0.08)
    out["tighter"] = img[py:h - py, px:w - px] if h > 20 and w > 20 else img
    out["looser"] = cv2.copyMakeBorder(img, py, py, px * 2, px * 2, cv2.BORDER_REPLICATE)
    # blue ink only: the red channel shows blue ink darkest and blue ruled lines faintest
    out["ink_channel"] = cv2.cvtColor(img[:, :, 2], cv2.COLOR_GRAY2BGR)
    return out


def read(img: np.ndarray) -> tuple[str, float]:
    r = _engine()(img, use_det=False, use_cls=False, use_rec=True)
    if not r.txts:
        return "", 0.0
    return str(r.txts[0]), float(r.scores[0])


def value_of(text: str):
    r = parse_amount(text)
    return r.best.value if r.best else None


def main() -> None:
    rows = []
    for d in map(Path, sys.argv[1:]):
        for r in csv.DictReader((d / "labels.csv").open(encoding="utf-8")):
            rows.append((d / r["file"], int(r["value"]), r["ocr_text"]))
    names = None
    right = Counter()
    vote_right = vote_conf_right = any_right = 0
    for path, val, page_ocr in rows:
        img = cv2.imread(str(path))
        vs = variants(img)
        names = list(vs)
        reads = {k: read(v) for k, v in vs.items()}
        vals = {k: value_of(t) for k, (t, _) in reads.items()}
        for k, v in vals.items():
            right[k] += v == val
        right["page_reading"] += value_of(page_ocr) == val
        votes = Counter(v for v in vals.values() if v is not None)
        if votes and votes.most_common(1)[0][0] == val:
            vote_right += 1
        conf = Counter()
        for k, (t, s) in reads.items():
            if vals[k] is not None:
                conf[vals[k]] += s
        if conf and conf.most_common(1)[0][0] == val:
            vote_conf_right += 1
        any_right += val in vals.values()
    n = len(rows)
    print(f"{n} real amount crops")
    print(f"  page reading (current app) : {right['page_reading']}")
    for k in names:
        print(f"  {k:<26}: {right[k]}")
    print(f"  vote (most common value)   : {vote_right}")
    print(f"  vote weighted by confidence: {vote_conf_right}")
    print(f"  any variant right (ceiling): {any_right}")


if __name__ == "__main__":
    main()
