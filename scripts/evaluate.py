"""Score the pipeline against a hand-checked page.

    python scripts/evaluate.py data/samples/page_18-12_shot1.png data/samples/page_18-12.truth.csv

The OCR step is slow (~12 s), so its output is cached in data/cache/ and reused
until the photo changes (pass --fresh to force a new read).

Most important number: SILENT ERRORS = lines marked "ok" whose amount is wrong.
Those are the ones a user would never notice.
"""
from __future__ import annotations

import argparse
import csv
import hashlib
import json
import sys
from difflib import SequenceMatcher
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

import cv2  # noqa: E402

from system_a.ocr import Token, read_tokens  # noqa: E402
from system_a.pipeline import analyse  # noqa: E402
from system_a.pricebook import item_key  # noqa: E402


def tokens_for(photo: Path, fresh: bool) -> tuple[list[Token], int, int]:
    digest = hashlib.sha1(photo.read_bytes()).hexdigest()[:12]
    cache = ROOT / "data" / "cache" / f"{photo.stem}.{digest}.tokens.json"
    if cache.exists() and not fresh:
        d = json.loads(cache.read_text(encoding="utf-8"))
        return [Token.from_dict(t) for t in d["tokens"]], d["w"], d["h"]
    img = cv2.imread(str(photo))
    toks = read_tokens(img)
    h, w = img.shape[:2]
    cache.parent.mkdir(parents=True, exist_ok=True)
    cache.write_text(json.dumps({"w": w, "h": h, "tokens": [t.to_dict() for t in toks]}), encoding="utf-8")
    return toks, w, h


def match_lines(truth: list[dict], preds: list) -> tuple[list[tuple[dict, object]], set[int]]:
    """Pair book lines with read lines, column by column, keeping page order (a global alignment):
    two lines with the same name are never swapped because a line in between was missed."""
    rows: dict[int, tuple] = {}
    used: set[int] = set()
    for col in sorted({t["column"] for t in truth}):
        T = sorted([(k, t) for k, t in enumerate(truth) if t["column"] == col], key=lambda x: int(x[1]["row"]))
        P = sorted([(i, p) for i, p in enumerate(preds) if str(p.column) == col], key=lambda x: x[1].row)
        n, m, gap = len(T), len(P), 0.2
        D = [[0.0] * (m + 1) for _ in range(n + 1)]
        B = [[""] * (m + 1) for _ in range(n + 1)]
        for i in range(1, n + 1):
            D[i][0], B[i][0] = -gap * i, "u"
        for j in range(1, m + 1):
            D[0][j], B[0][j] = -gap * j, "l"
        for i in range(1, n + 1):
            for j in range(1, m + 1):
                s = SequenceMatcher(None, item_key(T[i - 1][1]["item"]), item_key(P[j - 1][1].item)).ratio()
                # equal scores: the pairing whose rows are closest (never the amounts: that would
                # flatter the accuracy)
                s -= 0.001 * abs(int(T[i - 1][1]["row"]) - P[j - 1][1].row)
                D[i][j], B[i][j] = max((D[i - 1][j - 1] + (s if s >= 0.45 else -1.0), "d"),
                                       (D[i - 1][j] - gap, "u"), (D[i][j - 1] - gap, "l"))
        i, j = n, m
        while i or j:
            if B[i][j] == "d":
                rows[T[i - 1][0]] = (T[i - 1][1], P[j - 1][1]); used.add(P[j - 1][0]); i -= 1; j -= 1
            elif B[i][j] == "u":
                rows[T[i - 1][0]] = (T[i - 1][1], None); i -= 1
            else:
                j -= 1
    return [rows[k] for k in range(len(truth))], used


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("photo", type=Path)
    ap.add_argument("truth", type=Path)
    ap.add_argument("--fresh", action="store_true")
    ap.add_argument("-v", "--verbose", action="store_true")
    ap.add_argument("--tokens", type=Path, help="score OCR tokens saved by another engine (e.g. the browser harness) instead of running OCR")
    ap.add_argument("--amount-model", type=Path, help="also read every amount with this amount reader (.onnx) and vote")
    a = ap.parse_args()

    if a.tokens:
        d = json.loads(a.tokens.read_text(encoding="utf-8"))
        toks, w, h = [Token.from_dict(t) for t in d["tokens"]], d["w"], d["h"]
    else:
        toks, w, h = tokens_for(a.photo, a.fresh)
    second = None
    if a.amount_model:
        from system_a.amount_reader import AmountReader
        from system_a.pipeline import reading_spots
        img = cv2.imread(str(a.photo))
        s = img.shape[1] / w                     # tokens may come from a resized copy
        spots = [[[x * s, y * s] for x, y in q] for q in reading_spots(toks, w, h)]
        second = AmountReader(a.amount_model).read(img, spots)
    res = analyse(toks, w, h, second=second)
    truth = list(csv.DictReader(a.truth.open(encoding="utf-8")))

    preds = list(res.entries)
    rows, used = match_lines(truth, preds)

    true_amt = lambda t: int(float(t["amount"]))
    matched = [(t, p) for t, p in rows if p is not None]
    right = [(t, p) for t, p in matched if p.amount == true_amt(t)]
    silent = [(t, p) for t, p in matched if p.amount != true_amt(t) and p.status == "ok"]
    caught = [(t, p) for t, p in matched if p.amount != true_amt(t) and p.status == "check"]
    in_alts = [(t, p) for t, p in caught if true_amt(t) in [x["amount"] for x in p.alternatives]]
    missed = [t for t, p in rows if p is None]
    extra = [p for i, p in enumerate(preds) if i not in used]
    truth_total = sum(true_amt(t) for t in truth)

    print(f"date: {res.date}")
    print(f"lines in book: {len(truth)}   found: {len(matched)}   missed: {len(missed)}   extra: {len(extra)}")
    print(f"amount right: {len(right)}/{len(matched)}  ({100 * len(right) / max(1, len(matched)):.0f}%)")
    print(f"wrong but flagged: {len(caught)} (right answer offered as a chip in {len(in_alts)})")
    unchecked_extra = [p for p in extra if p.status == "ok"]
    print(f"SILENT ERRORS: {len(silent)} wrong matched amounts")
    print(f"Unmatched auto-accepted lines (inspect names): {len(unchecked_extra)}")
    print(f"flagged for checking: {sum(p.status == 'check' for p in preds)} of {len(preds)}")
    print(f"total: read {res.total:,}.00  vs  true {truth_total:,}.00  (diff {res.total - truth_total:+,})")
    if a.verbose or silent:
        for t, p in silent:
            print(f"  SILENT  c{t['column']}r{t['row']} {t['item']!r}: true {true_amt(t)} got {p.amount} from {p.raw_amount!r} ({p.item!r})")
    if a.verbose:
        for t, p in caught:
            print(f"  flagged c{t['column']}r{t['row']} {t['item']!r}: true {true_amt(t)} got {p.amount} alts {[x['amount'] for x in p.alternatives]} raw {p.raw_amount!r}")
        for t in missed:
            print(f"  MISSED  c{t['column']}r{t['row']} {t['item']!r} {t['amount']}")
        for p in extra:
            print(f"  EXTRA   {p.id} {p.item!r} {p.raw_amount!r} -> {p.amount} [{p.status}]")


if __name__ == "__main__":
    main()
