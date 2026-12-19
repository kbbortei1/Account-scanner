"""Photo -> lines -> chosen amounts -> day total."""
from __future__ import annotations

import re
import time
from dataclasses import dataclass, field
from datetime import datetime
from typing import Callable

import numpy as np

from . import imaging
from .amount_reader import get_reader
from .amounts import AmountCandidate, parse_amount
from .dates import find_date
from .layout import Line, build_layout, parse_fragment
from .ocr import Token, read_tokens
from .pricebook import PriceBook

MIN_UNIT_PRICE = 0.25  # cheapest thing in the shop (e.g. 2 toffees for 1.00 = 0.50)
MAX_UNIT_PRICE = 60    # a single item above this is unusual for this shop: flag, don't forbid


@dataclass
class Entry:
    id: str
    column: int
    row: int
    item: str
    qty: int | None
    raw_amount: str | None
    amount: int | None
    alternatives: list[dict]
    status: str            # ok | check
    reasons: list[str]
    confidence: float
    bbox: list[int]
    special: str | None = None
    spot: list | None = None   # where the amount is (or should be) in the photo; used for training exports

    def to_dict(self) -> dict:
        return self.__dict__.copy()


@dataclass
class ScanResult:
    date: dict | None
    entries: list[Entry]
    specials: list[Entry]
    total: int
    warnings: list[dict]
    stats: dict = field(default_factory=dict)

    def to_dict(self) -> dict:
        return {
            "date": self.date,
            "entries": [e.to_dict() for e in self.entries],
            "specials": [e.to_dict() for e in self.specials],
            "total": self.total,
            "warnings": self.warnings,
            "stats": self.stats,
        }


# Second opinion from our own amount reader (system_a/amount_reader.py)
AGREE_MIN = 0.90        # agreeing readings clear "hard to read" doubts only above this confidence
# (confidences are the reader's least sure character: the whole amount is only as sure as that)
# When the readers differ, the amount reader's value goes first only above LEAD_MIN. Off (above 1)
# for now: the general amount reader mixes up 4/9 and 5/6, and on the test pages the totals came
# out closer when it only flags the line and offers its value as a choice.
LEAD_MIN = 1.01
LEAD_PRIOR = 0.2        # ...and only if the first reading can also be read that way (e.g. a 1 that may be a 7)
LOOK_MIN = 0.70         # an amount found by looking again is used only above this
# A differing second reading counts (flags the line) only if it is one of the ways the first
# reading can be read (a 1 that may be a 7) and fairly sure, or a clean "12.00" and very sure.
# Anything else ("73", "601.10") is the amount reader being unsure, and is ignored.
DIFFER_MIN = 0.50
DIFFER_SURE = 0.90
_STRICT_MONEY = re.compile(r"[0-9]{1,4}(\.00|00)")


_CLEAN_SECOND = re.compile(r"[0-9]{1,6}\.00")


def _money_shaped(text: str) -> bool:
    """'7.00', '700', '12.50': written like money (the .00 or 00 says it is an amount)."""
    return bool(re.fullmatch(r"-?\d{1,4}(\.\d\d|00)", text))


def _second_value(second) -> tuple[int | None, float]:
    if not second:
        return None, 0.0
    text, conf = second
    r = parse_amount(text)
    return (r.best.value if r.best else None), conf


def _read_again(line: Line) -> int | None:
    """The line's amount as the second reading of its text gives it (read twice), or None."""
    t = line.amount_token
    if t is None or t.alt is None:
        return None
    f = parse_fragment(Token(t.alt, t.score, t.quad))
    r = parse_amount(f.amount_raw) if f.amount_raw else None
    return r.best.value if r is not None and r.best is not None else None


def _choose(line: Line, book: PriceBook | None, second=None, own: tuple[str, float] | None = None,
            saved: PriceBook | None = None) -> tuple[int | None, list[dict], str, list[str], float]:
    """Pick the amount of one line. second = (text, confidence) from the amount reader, or None.
    book = this page's prices; own = what this line itself taught it (left out when checking it);
    saved = prices from saved pages."""
    sval, sconf = _second_value(second)
    if not line.amount_raw:
        if sval and second and _money_shaped(second[0]) and sconf >= LOOK_MIN:
            return sval, [{"amount": sval, "reason": "found by looking again at the line"}], "check", \
                ["amount found by looking again: please confirm"], round(sconf, 2)
        return None, [], "check", ["no amount found on this line"], 0.0
    reading = parse_amount(line.amount_raw)
    cands: list[AmountCandidate] = list(reading.candidates)
    reasons = list(reading.notes)
    if not cands:
        if sval and sconf >= LOOK_MIN:
            return sval, [{"amount": sval, "reason": "second reading"}], "check", \
                [f"could not read the amount '{line.amount_raw}'", "second reading: please confirm"], round(sconf, 2)
        return None, [], "check", [f"could not read the amount '{line.amount_raw}'"], 0.0

    # "- 200", "- 10": a dash before a number without decimals means whole cedis
    if line.dash_before_amount and "." not in reading.cleaned:
        cands = [AmountCandidate(c.value, 0.9, "written as whole cedis after a dash")
                 if c.reason.startswith("whole number") else c for c in cands]

    qty = line.qty or 1
    expected = None
    if line.item:
        # what the owner confirmed on saved pages comes first, whatever this page says;
        # then the other lines of this page (never this line itself). A quantity of 10 or
        # more is mostly a misread "(1)" ("11"), so this page's price is not used for it.
        unit = saved.unit_price(line.item) if saved is not None else None
        if unit:
            expected = round(unit * qty)
        elif book is not None and qty < 10:
            unit = book.unit_price(line.item, own)
            if unit:
                expected = round(unit * qty)
    if expected is not None and expected < 1:
        expected = None            # never "usually 0.00"

    scored = []
    for c in cands:
        s = c.prior
        unit = c.value / qty
        if unit < MIN_UNIT_PRICE:
            s *= 0.05          # e.g. "Soft drinks (50) 2.00" = 4 pesewas each: impossible
        if unit > MAX_UNIT_PRICE:
            s *= 0.4
        if expected is not None and c.value == expected:
            s *= 2.0           # the price book can break a tie between readings...
        scored.append((s, c))
    scored.sort(key=lambda x: -x[0])
    first_value = scored[0][1].value
    if sval is not None and sval != first_value:
        known = next((x for x in scored if x[1].value == sval), None)
        # (when the first reading is an unusual price and the amount reader's a normal one,
        # "158" against 15.00, the amount reader counts as if it were one of the readings)
        normal = first_value / qty > MAX_UNIT_PRICE and MIN_UNIT_PRICE <= sval / qty <= MAX_UNIT_PRICE
        if not (sconf >= DIFFER_MIN if (known or normal) else sconf >= DIFFER_SURE and _STRICT_MONEY.fullmatch(second[0])):
            sval = None
    if sval is not None and sval != first_value:
        # the readers differ: the amount reader's value is always offered, and goes
        # first when it is sure and is one of the ways the first reading can be read
        known = next((x for x in scored if x[1].value == sval), None)
        if known is None:
            known = (0.0, AmountCandidate(sval, 0.0, "second reading"))
            scored.append(known)
        unusual_first = first_value / qty > MAX_UNIT_PRICE and MIN_UNIT_PRICE <= sval / qty <= MAX_UNIT_PRICE
        if (sconf >= LEAD_MIN and known[1].prior >= LEAD_PRIOR) or unusual_first:
            # (an unusual price, "341.00" for 2 Wheat B/S, against the amount reader's normal
            # 34.00: the normal one is shown first; the line is to check either way)
            scored.remove(known)
            scored.insert(0, (scored[0][0] * 1.01 + 1e-6, known[1]))
    # read twice: a reading that changes with a crop a few pixels larger is not sure
    again = _read_again(line)
    if again is not None and again != first_value:
        if again not in {c.value for _, c in scored}:
            scored.append((0.0, AmountCandidate(again, 0.0, "read again")))
    else:
        again = None
    if expected is not None and expected not in {c.value for _, c in scored}:
        # ...but never replaces what is written: it is only offered as a choice
        scored.append((0.0, AmountCandidate(expected, 0.0, "usual price for this item")))
    written = max(cands, key=lambda c: c.prior)      # what is written, before any context
    unusual_written = None
    if (expected is not None and scored[0][1].value != expected
            and scored[0][1].value / qty > MAX_UNIT_PRICE and MIN_UNIT_PRICE <= expected / qty <= MAX_UNIT_PRICE):
        # "341.00" for 2 Wheat B/S (170.00 each) when 2 usually cost 34.00: the usual price is
        # shown first, so the total is not thrown far off; the line is to check either way
        unusual_written = scored[0][1].value
        usual = next(x for x in scored if x[1].value == expected)
        scored.remove(usual)
        scored.insert(0, (scored[0][0] * 1.01 + 1e-6, usual[1]))
    best_s, best = scored[0]
    second_s = scored[1][0] if len(scored) > 1 else 0.0
    confidence = best_s / (best_s + second_s) if best_s else 0.0
    confidence *= min(1.0, line.ocr_score + 0.1)

    # Agreeing clears doubts only when both readers saw the decimal point and the second saw a
    # clean "N.00". "4100" read twice is still 41.00 or 4.00 (a raised dot looks like a 1 to both),
    # and a reader trained on confirmed values may write ".00" it did not see.
    agree = (sval is not None and sval == best.value and sconf >= AGREE_MIN
             and _CLEAN_SECOND.fullmatch(second[0]) is not None and "." in reading.cleaned)
    status = "ok"
    if line.ocr_score < 0.75 and not agree:
        status = "check"
        reasons.append("handwriting hard to read")
    if reading.unusual and not (line.dash_before_amount and "." not in reading.cleaned) and expected != best.value and not agree:
        status = "check"
        reasons.append("amount not written like 7.00 or 700")
    if second_s > 0.45 * best_s and expected != best.value and not agree:
        status = "check"
        reasons.append("could be read more than one way")
    if expected is not None and best.value != expected:
        status = "check"
        reasons.append(f"usually {expected}.00 for this item")
    if best.prior < 0.5 and expected != best.value and not agree:
        status = "check"
    if sval is not None and sval != first_value:
        status = "check"
        reasons.append(f"two readings differ: {first_value}.00 or {sval}.00")
    if again is not None:
        status = "check"
        reasons.append(f"reads {again}.00 when read again")
    if best.value != written.value and written.value / qty > MAX_UNIT_PRICE:
        # an unusual written price gave way to a normal one (the usual price, or the amount
        # reader's): never silently: "7100" may really be 71.00
        status = "check"
        reasons.append(f"written like {written.value}.00, an unusual price"
                       + (f": usually {expected}.00" if expected is not None and best.value == expected else ""))
    if qty >= 10:
        status = "check"   # a big quantity is big money, and often a misread "(1)"
        reasons.append(f"large quantity ({qty}): please check")
    if status == "ok" and best.reason != "read as written" and expected != best.value:
        reasons.append(best.reason)

    # choices shown to the user: best reading first, then the usual price (if it
    # differs), then the next readings; at most 4
    ordered = [best]
    if expected is not None and expected != best.value:
        ordered.append(next(c for _, c in scored if c.value == expected))
    ordered += [c for _, c in scored[1:] if c not in ordered]
    if sval is not None and sval not in {c.value for c in ordered[:4]}:
        # the readers differ: the other reading is always one of the choices
        other = next(c for c in ordered if c.value == sval)
        ordered.remove(other)
        ordered.insert(min(len(ordered), 2 if expected is not None and expected != best.value else 1), other)
    if again is not None and again not in {c.value for c in ordered[:4]}:
        w = next(c for c in ordered if c.value == again)
        ordered.remove(w)
        ordered.insert(1, w)             # the second reading is always one of the choices
    if written.value not in {c.value for c in ordered[:4]}:
        w = next(c for c in ordered if c.value == written.value)
        ordered.remove(w)
        ordered.insert(1, w)             # what is written is always one of the choices
    if not line.dash_before_amount and qty == 1 and re.fullmatch(r"1[1-9]00", reading.cleaned):
        small = int(reading.cleaned[1])
        status = "check"
        reasons.append("check whether the first 1 belongs to the price")
        if not any(c.value == small for c in ordered):
            ordered.insert(1, AmountCandidate(small, 0.0, "extra leading 1"))
    if "?" in line.item:
        status = "check"
        reasons.append("unclear item name: check for a crossed-out sale")
    unit = best.value / qty
    grouped = re.fullmatch(r"([0-9]{1,3}),([0-9]{3})", line.amount_raw.strip())
    high = unit > MAX_UNIT_PRICE or (qty == 1 and unit >= 50 and expected != best.value)
    if high or unit < MIN_UNIT_PRICE or grouped or (qty == 1 and re.fullmatch(r"[1-9]0", reading.cleaned) and not line.dash_before_amount):
        status = "check"
        reasons.append("check the comma and zeros" if grouped else
                       "high price per item: check the zeros and quantity" if high else "check the quantity and zeros")
        suggestions = []
        if grouped:
            suggestions.append((int(grouped[1] + grouped[2]), "thousands separator"))
        for divisor in (100, 10):
            v, remainder = divmod(best.value, divisor)
            if not remainder and MIN_UNIT_PRICE <= v / qty <= MAX_UNIT_PRICE:
                suggestions.append((v, "possible extra zeros"))
        pos = 2 if expected is not None and expected != best.value else 1
        for value, reason in suggestions:
            if any(c.value == value for c in ordered[:pos]):
                continue
            ordered = [c for c in ordered if c.value != value]
            ordered.insert(pos, AmountCandidate(value, 0.0, reason))
            pos += 1
    alts = [{"amount": c.value, "reason": c.reason} for c in ordered[:4]]
    return best.value, alts, status, reasons, round(confidence, 2)


def _spot_lines(lines: list[Line]) -> list[Line]:
    return [l for l in lines if l.amount_quad or l.look_quad]


def reading_spots(tokens: list[Token], width: int, height: int) -> list[list]:
    """Where to read a second time: each line's amount, or where its amount should be.
    analyse(second=...) takes the readings in this same order."""
    return [l.amount_quad or l.look_quad for l in _spot_lines(build_layout(tokens, width, height).lines)]


def analyse(tokens: list[Token], width: int, height: int, *, taken_at: datetime | None = None,
            book: PriceBook | None = None, second: list | None = None) -> ScanResult:
    """second: (text, confidence) from the amount reader for each of reading_spots(), or None."""
    layout = build_layout(tokens, width, height)
    lines = [l for l in layout.lines]
    seconds: dict[int, tuple[str, float]] = {}
    if second is not None:
        spots = _spot_lines(lines)
        if len(spots) == len(second):
            seconds = {id(l): r for l, r in zip(spots, second) if r}

    # Pass 1: lines written cleanly ("12.00", good OCR) teach us this page's prices. Not the
    # amount reader's readings: two lines misread the same way would vouch for each other.
    page_book = PriceBook(None)
    taught: dict[int, tuple[str, float] | None] = {}
    for l in lines:
        if l.item and l.amount_raw and not l.orphan and not l.special:
            r = parse_amount(l.amount_raw)
            # ...and whose quantity is sure (not a big one, not a bare "10" taken as 1). (A line
            # the amount reader reads differently still teaches: on the owner's page, "Kalyppo
            # 5.00" read 6.00 by it was right, and caught "Kalyppo (2) 6.00".)
            if (r.clean_format and l.ocr_score >= 0.9 and r.best and not l.qty_guess and (l.qty or 1) < 10
                    and r.best.value / (l.qty or 1) < 50 and "?" not in l.item
                    and _read_again(l) in (None, r.best.value)):
                taught[id(l)] = page_book.add(l.item, r.best.value / (l.qty or 1))

    entries: list[Entry] = []
    specials: list[Entry] = []
    for l in sorted(lines, key=lambda l: (l.column, l.row)):
        amount, alts, status, reasons, conf = _choose(l, page_book, seconds.get(id(l)), taught.get(id(l)), book)
        if l.orphan:
            status = "check"
            reasons = ["amount with no item name next to it"] + reasons
        e = Entry(
            id=f"c{l.column}r{l.row}", column=l.column, row=l.row, item=l.item or "?", qty=l.qty or 1,   # no quantity written = one sold
            raw_amount=l.amount_raw, amount=amount, alternatives=alts, status=status,
            reasons=reasons, confidence=conf, bbox=l.bbox, special=l.special,
            spot=l.amount_quad or l.look_quad,
        )
        (specials if l.special else entries).append(e)

    d = find_date(layout.date_texts, taken_at)
    date = None
    warnings = []
    if d:
        date = {"value": d.value.isoformat(), "source": d.source, "raw": d.raw,
                "alternatives": [a.isoformat() for a in d.alternatives]}
        if not d.source.startswith("page"):
            warnings.append({"code": "no_date", "severity": "warn",
                             "message": "No date found on the page, so the photo's date was used. Tap the date to change it."})
    else:
        warnings.append({"code": "no_date", "message": "No date found on the page. Please set it.", "severity": "warn"})
    if layout.ignored:
        edge = [t for t in layout.ignored if t.x1 < 0.05 * width or t.x0 > 0.98 * width]
        if edge:
            warnings.append({"code": "facing_page", "message": f"Ignored {len(edge)} bits of the next page at the edge.", "severity": "info"})

    total = sum(e.amount for e in entries if e.amount is not None)
    stats = {"lines": len(entries), "to_check": sum(e.status == "check" for e in entries),
             "angle_deg": round(layout.angle_deg, 1)}
    return ScanResult(date, entries, specials, total, warnings, stats)


def scan_photo(data: bytes, *, book: PriceBook | None = None,
               progress: Callable[[str, float], None] | None = None,
               client_time: datetime | None = None) -> tuple[ScanResult, np.ndarray, list[Token]]:
    def step(stage: str, p: float) -> None:
        if progress:
            progress(stage, p)

    step("straighten", 0.05)
    photo = imaging.load_photo(data)
    warnings = [w.to_dict() for w in imaging.quality_warnings(photo.bgr)]
    step("reading", 0.15)
    t0 = time.time()
    tokens = read_tokens(photo.bgr)
    step("lines", 0.85)
    h, w = photo.bgr.shape[:2]
    second = None
    reader = get_reader()
    if reader is not None:
        step("amounts", 0.9)
        second = reader.read(photo.bgr, reading_spots(tokens, w, h))
    result = analyse(tokens, w, h, taken_at=photo.taken_at or client_time, book=book, second=second)
    result.warnings = warnings + result.warnings
    result.stats["ocr_seconds"] = round(time.time() - t0, 1)
    result.stats["photo_time"] = photo.taken_at.isoformat() if photo.taken_at else None
    step("totals", 1.0)
    return result, photo.bgr, tokens
