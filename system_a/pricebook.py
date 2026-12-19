"""Remembers what each item usually costs, so an unclear amount can be checked
("Bigoo Cola (1)" is always 4.00, so "14.00" is suspicious)."""
from __future__ import annotations

import json
import re
from collections import Counter
from difflib import SequenceMatcher
from pathlib import Path


def item_key(name: str) -> str:
    s = name.lower()
    s = re.sub(r"\(.*?\)|\d", " ", s)
    s = re.sub(r"[^a-z]+", "", s)
    return s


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
        if len(key) < 3:
            return None
        if key in self.items:
            return key
        best = max(self.items, key=lambda k: similar(k, key), default=None)
        if best and similar(best, key) >= 0.8:
            return best
        return None

    def unit_price(self, name: str) -> float | None:
        k = self._match(name)
        if not k:
            return None
        prices = Counter(self.items[k]["prices"])
        if not prices:
            return None
        price, n = prices.most_common(1)[0]
        # only trust a price used most of the time: generic names like
        # "Biscuit" cover several products with different prices
        total = sum(prices.values())
        return price if n / total >= 0.75 else None

    def add(self, name: str, unit_price: float) -> None:
        k = self._match(name) or item_key(name)
        if len(k) < 3:
            return
        rec = self.items.setdefault(k, {"name": name, "prices": []})
        rec["prices"] = (rec["prices"] + [round(unit_price, 2)])[-30:]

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
