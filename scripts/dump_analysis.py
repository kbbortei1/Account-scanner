"""Write Python analyse() results for the cached OCR pages, for the web/engine.js parity test.

    python scripts/dump_analysis.py OUT.json [--fuzz 30]

For every data/cache/*.tokens.json: analyse with no photo time and with 2026-12-19 09:00.
--fuzz N adds N perturbed copies (dropped, shuffled, jittered and retyped tokens, sometimes
with a price book), stored with their tokens. OUT holds page text: keep it out of the repo.
"""
from __future__ import annotations

import argparse
import json
import random
import sys
from datetime import datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from system_a.ocr import Token  # noqa: E402
from system_a.layout import build_layout  # noqa: E402
from system_a.pipeline import _choose, _spot_lines, analyse, reading_spots  # noqa: E402
from system_a.pricebook import PriceBook  # noqa: E402

TAKEN_AT = datetime(2026, 12, 19, 9, 0)
SWAPS = "0123456789()[].:-,/ lIoOSsWwmnuB"


def perturb(rng: random.Random, tokens: list[dict]) -> list[dict]:
    out = []
    for t in tokens:
        if rng.random() < 0.1:
            continue                                    # dropped by the OCR
        text = t["text"]
        if text and rng.random() < 0.1:                 # one character misread
            i = rng.randrange(len(text))
            text = text[:i] + rng.choice(SWAPS) + text[i + 1:]
        j = rng.uniform(0, 4)
        quad = [[x + rng.uniform(-j, j), y + rng.uniform(-j, j)] for x, y in t["quad"]]
        score = min(1.0, max(0.0, t["score"] + rng.uniform(-0.05, 0.05)))
        out.append({"text": text, "score": score, "quad": quad})
    rng.shuffle(out)
    return out


def fuzz_reading(rng: random.Random, line):
    value = _choose(line, None)[0]
    options = {14: "14.00", 7: "700", 4: "4.00"}
    money = rng.choice([text for amount, text in options.items() if amount != value])
    text = rng.choice([None, "", "-", f"{value}.00" if value else money, money, money])
    return None if text is None else [text, rng.randint(50, 100) / 100]


def run(tokens: list[dict], w: int, h: int, taken_at, book: dict | None, rng=None) -> dict:
    pb = None
    if book is not None:
        pb = PriceBook(None)
        pb.items = json.loads(json.dumps(book))
    page = [Token.from_dict(t) for t in tokens]
    case = {"spots": reading_spots(page, w, h)}
    if rng is not None:
        lines = _spot_lines(build_layout(page, w, h).lines)
        case["second"] = [fuzz_reading(rng, line) for line in lines]
    case["result"] = analyse(page, w, h, taken_at=taken_at, book=pb, second=case.get("second")).to_dict()
    return case


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("out")
    ap.add_argument("--fuzz", type=int, default=0, help="number of perturbed variants")
    ap.add_argument("--seed", type=int, default=1234)
    ap.add_argument("--synthetic", type=int, default=0, help="number of seeded synthetic pages")
    args = ap.parse_args()

    pages = sorted((ROOT / "data" / "cache").glob("*.tokens.json"))
    cases = []
    if args.synthetic:
        sys.path.insert(0, str(ROOT / "tests"))
        from synthetic_pages import generate
        for seed in range(args.seed, args.seed + args.synthetic):
            page = generate(seed)
            toks = [t.to_dict() for t in page.tokens]
            cases.append({"name": f"synthetic {seed}", "file": None, "tokens": toks,
                          "w": page.width, "h": page.height, "taken_at": TAKEN_AT.isoformat(),
                          "book": None, **run(toks, page.width, page.height, TAKEN_AT, None)})
    loaded = []
    for p in pages:
        d = json.loads(p.read_text(encoding="utf-8"))
        loaded.append(d)
        for taken in (None, TAKEN_AT):
            cases.append({"name": f"{p.name} taken={taken}", "file": p.name, "w": d["w"], "h": d["h"],
                          "taken_at": taken.isoformat() if taken else None, "book": None,
                          **run(d["tokens"], d["w"], d["h"], taken, None)})

    rng = random.Random(args.seed)
    second_rng = random.Random(f"second-{args.seed}")
    for n in range(args.fuzz):
        d = loaded[n % len(loaded)]
        toks = perturb(rng, d["tokens"])
        taken = TAKEN_AT if n % 2 else None
        book = None
        if n % 3 == 0:
            # a saved book learned from the clean page, plus some odd prices
            pb = PriceBook(None)
            for e in run(d["tokens"], d["w"], d["h"], TAKEN_AT, None)["result"]["entries"]:
                if e["amount"] is not None:
                    pb.add(e["item"], e["amount"] / (e["qty"] or 1))
                    if rng.random() < 0.3:
                        pb.add(e["item"], rng.choice([0.5, 1, 2.5, 3, 4.125, 12]))
            book = pb.items
        cases.append({"name": f"fuzz {n}", "file": None, "tokens": toks, "w": d["w"], "h": d["h"],
                      "taken_at": taken.isoformat() if taken else None, "book": book,
                      **run(toks, d["w"], d["h"], taken, book, second_rng)})

    Path(args.out).write_text(json.dumps({"cases": cases}), encoding="utf-8")
    print(f"wrote {len(cases)} cases to {args.out}")


if __name__ == "__main__":
    main()
