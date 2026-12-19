"""Remembers what each item usually costs, so an unclear amount can be checked
("Bigoo Cola (1)" is always 4.00, so "14.00" is suspicious)."""
from __future__ import annotations

import json
import re
from collections import Counter
from difflib import SequenceMatcher
from pathlib import Path


def item_key(name: str) -> str:
    """"Bigoo Cola (1)" -> "bigoocola"; "Toothbrush (kids)" -> "toothbrush(kids)": words in
    brackets name a different product (a quantity or a misread "(l)" is dropped)."""
    s = name.lower()
    qual = re.sub(r"[^a-z]+", "", " ".join(re.findall(r"\(([^)]*)\)", s)))
    s = re.sub(r"\(.*?\)|\d", " ", s)
    s = re.sub(r"[^a-z]+", "", s)
    return s + (f"({qual})" if len(qual) >= 3 else "")


def _split_key(key: str) -> tuple[str, str]:
    base, _, qual = key.partition("(")
    return base, qual.rstrip(")")


def similar(a: str, b: str) -> float:
    return SequenceMatcher(None, a, b).ratio()


class PriceBook:
    """Unit prices (whole cedis) per item. Saved as JSON in the private data folder."""

    def __init__(self, path: Path | None = None):
        self.path = path
        self.items: dict[str, dict] = {}
        if path and path.exists():
            self.items = json.loads(path.read_text(encoding="utf-8"))

    def _match(self, name: str) -> str | None:
        key = item_key(name)
        base, qual = _split_key(key)
        if len(base) < 3:
            return None
        if key in self.items:
            return key
        # names alike, and the same product kind: "Toothbrush (kids)" never matches "Toothbrush"
        best, best_s = None, -1.0
        for k in self.items:
            kb, kq = _split_key(k)
            if bool(kq) != bool(qual) or (qual and similar(kq, qual) < 0.8):
                continue
            s = similar(kb, base)
            if s > best_s:
                best, best_s = k, s
        return best if best is not None and best_s >= 0.8 else None

    def unit_price(self, name: str, drop: tuple[str, float] | None = None) -> float | None:
        """drop = (key, price) that add() returned for this line itself: a line is checked
        against the other lines, never against its own reading."""
        k = self._match(name)
        if not k:
            return None
        prices = Counter(self.items[k]["prices"])
        if drop is not None and drop[0] == k and prices[drop[1]] > 0:
            prices[drop[1]] -= 1
        prices = Counter({p: n for p, n in prices.items() if n > 0})
        if not prices:
            return None
        price, n = prices.most_common(1)[0]
        # only trust a price used most of the time: generic names like
        # "Biscuit" cover several products with different prices
        total = sum(prices.values())
        return price if n / total >= 0.75 else None

    def add(self, name: str, unit_price: float) -> tuple[str, float] | None:
        """Returns (key, price) as stored, for unit_price(drop=...)."""
        k = self._match(name) or item_key(name)
        if len(_split_key(k)[0]) < 3:
            return None
        rec = self.items.setdefault(k, {"name": name, "prices": []})
        rec["prices"] = (rec["prices"] + [round(unit_price, 2)])[-30:]
        return k, round(unit_price, 2)

    def save(self) -> None:
        if self.path:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            self.path.write_text(json.dumps(self.items, indent=1, sort_keys=True), encoding="utf-8")

    @classmethod
    def from_page(cls, entries: list[tuple[str, int | None, int]]) -> "PriceBook":
        """Build a temporary book from confidently-read lines of the same page."""
        pb = cls(None)
        for name, qty, amount in entries:
            pb.add(name, amount / (qty or 1))
        return pb
