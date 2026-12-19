"""Seeded OCR fixtures. Truth is keyed by the left edge of each sale's first box."""
import random
from dataclasses import dataclass
from datetime import datetime

from system_a.ocr import Token
from system_a.pipeline import analyse


@dataclass
class Page:
    tokens: list
    width: int
    height: int
    lines: dict

    @property
    def total(self):
        return sum(value for _, _, value in self.lines.values())


def generate(seed):
    rng = random.Random(seed)
    cols = rng.randint(1, 3)
    width = cols * 600 + 100
    slope = rng.uniform(-.034, .034)
    tokens, lines = [], {}

    def put(text, x, y, size=None):
        right = x + (size or 13 * len(text))
        y += rng.randint(-2, 2)
        quad = [[u, round(y + slope * u) + v] for u, v in
                ((x, 0), (right, 0), (right, 28), (x, 28))]
        t = Token(text, rng.choice([.89, .96, .99]), quad)
        tokens.append(t)
        return (x, t.y0)

    put(rng.choice(['18/12/26', '18112126', 'Fri 18/12126', '18112/26']), 120, 38)
    put(str(rng.randint(1, 90)), width - 100, 44)
    put('900', 0, 255, 28)
    put('Tea', width - 9, 370, 9)
    for col in range(cols):
        start = 60 + col * 600
        y = 102
        subtotal = 0
        for row in range(12):
            x = start + rng.randint(-6, 6)
            name, price = rng.choice([('Kivo', 1), ('Bread', 6), ('Rubber', 2),
                                      ('Milk', 7), ('Cooking oil', 30), ('Rice', 200), ('Crate', 480)])
            mode = rng.randrange(7)
            qty = 2 if mode == 4 else rng.choice([1, 1, 2])
            value = price * qty
            subtotal += value
            q = rng.choice(['', '(1)', '1', '10', 'l', 'I', '(1']) if qty == 1 else '(2)'
            raw = str(value) + rng.choice(['.00', '.00', '00', '·00', '-00', ':00', '.0', 'oo', 'u', 'n0'])
            if value == 480 and rng.random() < .5:
                raw = '480'
            if mode == 0:
                key = put(f'{name}({qty})-{raw}', x, y)
            elif mode == 1:
                key = put(f'{name}({qty}){raw}', x, y)
            elif mode == 2:
                key = put(f'{name} {q} - {raw}', x, y)
            else:
                key = put(name, x, y)
                if q:
                    put(q, x + 165, y)
                if mode == 4:
                    put(f'{price}.00', x + 240, y)
                put(raw, x + rng.choice([405, 475]), y)
            lines[key] = name, qty, value
            y += rng.randint(48, 65) + (55 if row == 5 else 0)
        put(rng.choice(['Total', 'Sub total']) + f' {subtotal}.00', start, y)
        put('B/F 40.00', start, y + 55)
    rng.shuffle(tokens)
    return Page(tokens, width, 1050, lines)


def measure(count=300, seed=1234, verbose=False):
    from collections import Counter
    stats = Counter()
    for i in range(seed, seed + count):
        p = generate(i)
        result = analyse(p.tokens, p.width, p.height, taken_at=datetime(2026, 12, 19))
        stats.update(wrong_date=int(result.date["value"] != "2026-12-18"))
        truth = p.lines.copy()
        stats.update(pages=1, lines=len(truth), wrong_totals=int(result.total != p.total))
        for e in result.entries:
            key = next((k for k in truth if k[0] == e.bbox[0] and abs(k[1] - e.bbox[1]) < 26), None)
            expected = truth.pop(key, None)
            bad = not expected or e.amount != expected[2]
            stats.update(flagged=int(e.status == 'check'), silent=int(bad and e.status == 'ok'),
                         wrong=int(bad))
            if verbose and bad and stats['wrong'] < 25:
                print(i, expected, e.item, e.raw_amount, e.amount, e.status)
        if verbose and truth:
            print(i, truth)
        stats.update(missing=len(truth))
    return stats

