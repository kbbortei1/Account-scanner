"""Cut the amount of every book line out of a page photo, labelled with the true value.

    python scripts/amount_crops.py PHOTO TRUTH.csv OUTDIR

Writes OUTDIR/<n>.png (the straightened amount, as the reader sees it) and
OUTDIR/labels.csv (file, value, ocr_text). Used to test (and later train) the
amount reader on real handwriting. Output belongs under data/ (private).
"""
from __future__ import annotations

import argparse
import csv
import sys
from difflib import SequenceMatcher
from pathlib import Path

import cv2
import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from system_a.layout import _sub_token, build_layout  # noqa: E402
from system_a.pricebook import item_key  # noqa: E402
from scripts.evaluate import tokens_for  # noqa: E402


def straighten(img: np.ndarray, quad, pad: float = 0.12) -> np.ndarray:
    """Cut a (possibly tilted) box out of the photo and make it level, a little wider."""
    q = np.array(quad, dtype=np.float32)
    w = int(max(np.linalg.norm(q[0] - q[1]), np.linalg.norm(q[3] - q[2])))
    h = int(max(np.linalg.norm(q[0] - q[3]), np.linalg.norm(q[1] - q[2])))
    w, h = max(w, 2), max(h, 2)
    px, py = pad * h, pad * h
    dst = np.array([[px, py], [px + w, py], [px + w, py + h], [px, py + h]], dtype=np.float32)
    m = cv2.getPerspectiveTransform(q, dst)
    return cv2.warpPerspective(img, m, (int(w + 2 * px), int(h + 2 * py)), flags=cv2.INTER_CUBIC,
                               borderMode=cv2.BORDER_REPLICATE)


def amount_quad(line):
    """The part of the photo holding this line's amount."""
    if line.amount_raw is None:
        return None, None
    if line.amount_token is not None and line.amount_token.text.strip().lstrip("-–") == line.amount_raw:
        return line.amount_token.quad, line.amount_token.text
    for tok in ([line.amount_token] if line.amount_token is not None else []) + line.tokens[::-1]:
        i = tok.text.rfind(line.amount_raw)
        if i >= 0:
            sub = _sub_token(tok, i, i + len(line.amount_raw), line.amount_raw)
            return sub.quad, tok.text
    return None, None


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("photo", type=Path)
    ap.add_argument("truth", type=Path)
    ap.add_argument("out", type=Path)
    a = ap.parse_args()
    img = cv2.imread(str(a.photo))
    toks, w, h = tokens_for(a.photo, False)
    # the tokens were read on a copy resized to at most 3000 px: scale back to the photo
    s = img.shape[1] / w
    layout = build_layout(toks, w, h)
    truth = list(csv.DictReader(a.truth.open(encoding="utf-8")))
    lines = [l for l in layout.lines if not l.orphan]
    used: set[int] = set()
    a.out.mkdir(parents=True, exist_ok=True)
    rows = []
    for t in truth:
        tk = item_key(t["item"])
        best, best_s = None, 0.0
        for i, l in enumerate(lines):
            if i in used or str(l.column) != t["column"]:
                continue
            sc = SequenceMatcher(None, tk, item_key(l.item)).ratio() - 0.03 * abs(l.row - int(t["row"]))
            if sc > best_s:
                best, best_s = i, sc
        if best is None or best_s < 0.45:
            continue
        used.add(best)
        quad = lines[best].amount_quad      # the same spot the app reads a second time
        if quad is None:
            continue
        crop = straighten(img, [[x * s, y * s] for x, y in quad])
        name = f"c{t['column']}r{int(t['row']):02d}.png"
        cv2.imwrite(str(a.out / name), crop)
        rows.append({"file": name, "value": int(float(t["amount"])), "ocr_text": lines[best].amount_raw,
                     "item": t["item"]})
    with (a.out / "labels.csv").open("w", newline="", encoding="utf-8") as f:
        wr = csv.DictWriter(f, fieldnames=["file", "value", "ocr_text", "item"])
        wr.writeheader()
        wr.writerows(rows)
    print(f"{len(rows)} amount crops -> {a.out}")


if __name__ == "__main__":
    main()
