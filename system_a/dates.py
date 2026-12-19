"""Find the page date. Handwritten slashes are often read as '1' ("18/12/26" -> "18112126"),
so we try every way of splitting the digits and keep the reading closest to when the
photo was taken."""
from __future__ import annotations

import re
from dataclasses import dataclass
from datetime import date, datetime


@dataclass
class DateReading:
    value: date
    source: str           # "page", "page+photo year", "photo"
    raw: str
    alternatives: list[date]


def _candidates(raw: str) -> list[date]:
    digits = re.sub(r"[/\\|.\-]", "/", raw)
    digits = re.sub(r"[^0-9/]", "", digits)
    out: set[date] = set()

    def try_add(d: str, m: str, y: str) -> None:
        try:
            yy = int(y)
            if len(y) == 2:
                yy += 2000
            elif len(y) != 4:
                return
            out.add(date(yy, int(m), int(d)))
        except ValueError:
            pass

    parts = [p for p in digits.split("/") if p]
    if len(parts) == 3:
        try_add(*parts)
    if len(parts) == 2:
        # one slash seen, the other read as '1': "19/12126" = 19/12/26, "19112/26" = 19/12/26
        a, b = parts
        for ml in (1, 2):
            if len(b) > ml + 2 and b[ml] == "1":
                try_add(a, b[:ml], b[ml + 1:])
        for dl in (1, 2):
            if len(a) > dl + 1 and a[dl] == "1":
                try_add(a[:dl], a[dl + 1:], b)
    flat = digits.replace("/", "")
    # slashes read as '1': D{1,2} 1 M{1,2} 1 Y{2,4}, or slashes dropped entirely
    for dl in (1, 2):
        for ml in (1, 2):
            for sep in (0, 1):
                i = dl
                if sep and (i >= len(flat) or flat[i] != "1"):
                    continue
                j = i + sep + ml
                k = j + sep
                if sep and (j >= len(flat) or flat[j] != "1"):
                    continue
                d, m, y = flat[:dl], flat[i + sep:j], flat[k:]
                if len(y) in (2, 4):
                    try_add(d, m, y)
    return sorted(out)


def find_date(texts_top_first: list[str], photo_time: datetime | None) -> DateReading | None:
    """texts_top_first: OCR fragments from the top of the page, in reading order."""
    ref = (photo_time or datetime.now()).date()
    best: tuple[float, DateReading] | None = None
    for raw in texts_top_first:
        if sum(c.isdigit() for c in raw) < 4:
            continue
        cands = _candidates(raw)
        if not cands:
            # Maybe only the year digit is unreadable: keep day/month, borrow the photo's year.
            continue
        for c in cands:
            gap = abs((c - ref).days)
            source = "page"
            value = c
            if gap > 45:
                try:
                    alt = c.replace(year=ref.year)
                except ValueError:
                    continue
                if abs((alt - ref).days) <= 45:
                    value, source, gap = alt, "page (year from photo date)", abs((alt - ref).days)
                else:
                    continue
            score = gap
            others = [x for x in cands if x != c and abs((x - ref).days) <= 400]
            reading = DateReading(value, source, raw, others[:3])
            if best is None or score < best[0]:
                best = (score, reading)
    if best:
        return best[1]
    if photo_time:
        return DateReading(photo_time.date(), "photo", "", [])
    return None
