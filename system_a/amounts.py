"""Turn a messy handwritten amount like "4800", "4W", "S.00" or "12-00" into ranked cedi values.

Book rule: every amount is whole cedis, written "N.00". The writer often skips the
decimal point ("4800" = 48.00) and writes "00" so it looks like "w" or "uu".
We never return just one guess: each reading comes with alternatives and a prior,
and the pipeline picks between them using quantity and price-book context.
"""
from __future__ import annotations

import re
from dataclasses import dataclass

# Characters OCR confuses with digits, when we already know the text is an amount.
_DIGIT_LOOKALIKE = {
    "O": "0", "o": "0", "D": "0", "Q": "0", "u": "0", "U": "0", "v": "0", "V": "0",
    "c": "0", "C": "0", "e": "0",
    "S": "5", "s": "5", "$": "5",
    "l": "1", "I": "1", "|": "1", "i": "1", "!": "1", "j": "1", "J": "1", "t": "1",
    "Z": "2", "z": "2",
    "B": "8",
    "g": "9", "q": "9",
    "G": "6", "b": "6",
    "T": "7", "y": "7",
    "A": "4",
}
# Handwritten "00" collapses into one squiggle that OCR reads as one of these.
_DOUBLE_ZERO = {"w": "00", "W": "00", "m": "00", "n": "00"}
_SEPARATORS = set(".:-,·_;'`~")

MAX_DIGITS = 7

# Handwritten digits this writer's pen makes look alike (the "B / 13" effect):
# a 7 without a long top bar reads as 1, a closed 5 reads as 6, etc.
CONFUSABLE = {"1": "7", "7": "1", "5": "6", "6": "5", "3": "8", "8": "3", "4": "9", "9": "4"}  # nobody sells a line worth GH₵ 10,000,000 in this shop


@dataclass(frozen=True)
class AmountCandidate:
    value: int          # whole cedis
    prior: float        # 0..1, how likely this reading is before context
    reason: str         # plain-words explanation shown to the user


@dataclass
class AmountReading:
    raw: str
    cleaned: str                       # digits and '.' after mapping
    candidates: list[AmountCandidate]  # best first
    clean_format: bool                 # written exactly like "12.00"
    notes: list[str]
    unusual: bool = False              # letters guessed as digits, or no ".00" and not "…00"

    @property
    def best(self) -> AmountCandidate | None:
        return self.candidates[0] if self.candidates else None


def _normalise(raw: str) -> tuple[str, bool]:
    """Returns (digits-and-dots, whether letters had to be guessed as digits)."""
    out = []
    guessed = False
    # A squiggle followed by a visible zero fills just one pesewa position.
    text = re.sub(r"(?<=\d)[wWmn]0$", "o0", raw.strip())
    text = re.sub(r"(?<=[1-9])[uU]$", "uu", text)
    for ch in text:
        if ch.isdigit():
            out.append(ch)
        elif ch in _SEPARATORS:
            out.append(".")
        elif ch in _DOUBLE_ZERO:
            out.append(_DOUBLE_ZERO[ch])
            guessed = True
        elif ch in _DIGIT_LOOKALIKE:
            out.append(_DIGIT_LOOKALIKE[ch])
            guessed = True
        # anything else (spaces, brackets, stray letters) is dropped
    s = "".join(out)
    s = re.sub(r"\.+", ".", s).strip(".")
    return s, guessed


def looks_like_amount(text: str) -> bool:
    """True if a fragment is (mostly) an amount rather than a word or quantity."""
    t = text.strip()
    if not t or t.startswith("("):
        return False
    if re.fullmatch(r"\d+[OoUu]{2}", t):
        return True
    real_digits = sum(c.isdigit() for c in t)
    if real_digits == 0:
        return False  # "uw" alone is too ambiguous; it needs a real digit like "4W"
    mapped = sum(c.isdigit() or c in _SEPARATORS or c in _DOUBLE_ZERO or c in _DIGIT_LOOKALIKE for c in t)
    # at least half of the letters/digits must be real digits: "40u", "S.00" and "4W"
    # are amounts, but a word like "Bi7oo1" (= "Bigoo (1)") is not
    alnum = sum(c.isdigit() or c.isalpha() for c in t)
    return mapped / len(t) >= 0.75 and real_digits * 2 >= alnum


def parse_amount(raw: str) -> AmountReading:
    notes: list[str] = []
    s, guessed = _normalise(raw)
    clean_format = bool(re.fullmatch(r"\s*\d{1,6}\.00\s*", raw))
    cands: dict[int, AmountCandidate] = {}

    def add(value: int, prior: float, reason: str) -> None:
        if value <= 0 or len(str(value)) > MAX_DIGITS:
            return
        if value not in cands or cands[value].prior < prior:
            cands[value] = AmountCandidate(value, prior, reason)

    if not s or not any(c.isdigit() for c in s):
        return AmountReading(raw, s, [], False, ["no digits found"])

    if "." in s:
        head, _, tail = s.partition(".")
        tail = tail.replace(".", "")
        if not head:
            notes.append("only the pesewas part is visible")
        else:
            value = int(head)
            if tail[:2] in ("00", "0", ""):
                add(value, 0.95 if clean_format else 0.85, "read as written")
            else:
                # the book always ends in .00: a "60" or "08" is a misread "00"
                add(value, 0.7, f"pesewas read as .{tail[:2]}, book always uses .00")
                notes.append(f"unusual pesewas .{tail[:2]}")
            if len(tail) > 2:
                # e.g. "14.00x2": the book already writes the line total, so it is never multiplied
                notes.append(f"extra marks after the amount ('{tail[2:]}')")
            if len(head) >= 2 and head[-1] == "1" and tail[:2] == "00":
                pass  # e.g. "41.00": fine as is
    else:
        d = s
        if len(d) >= 3 and d.endswith("00"):
            add(int(d[:-2]), 0.8, "decimal point missing (…00 = .00)")
            add(int(d), 0.25, "whole number written without .00")
            if len(d) >= 4 and d[-3] == "1":
                # "4100": the decimal point was read as a 1
                add(int(d[:-3]), 0.4, "decimal point read as a '1'")
        elif len(d) >= 3 and d.endswith("0"):
            # e.g. "480", "300" squiggle: could be whole cedis
            add(int(d), 0.6, "whole number written without .00")
            add(int(d[:-1]), 0.3, "last zero may be part of a squiggled .00")
        else:
            add(int(d), 0.6, "whole number written without .00")

    # "40u" can be 4.00 or 40.00. Let a known price break the tie.
    if re.fullmatch(r"\d+0[uU]", raw.strip()):
        add(int(raw.strip()[:-1]), 0.75, "last mark may stand for both zeros")

    # a squiggle read as "w"/"n" may be one 0, not two ("30n0" = 30.00)
    if any(ch in _DOUBLE_ZERO for ch in raw):
        single = "".join("0" if ch in _DOUBLE_ZERO else ch for ch in raw)
        for c in parse_amount(single).candidates:
            add(c.value, 0.7 * c.prior, "squiggle read as one 0")

    # one-digit swaps of easily confused digits, as low-prior alternatives
    for c in list(cands.values()):
        digits = str(c.value)
        for i, ch in enumerate(digits):
            if ch in CONFUSABLE:
                swapped = int(digits[:i] + CONFUSABLE[ch] + digits[i + 1:])
                add(swapped, 0.3 * c.prior, f"'{ch}' may be a '{CONFUSABLE[ch]}'")

    if guessed:
        notes.append("some marks read as digits")
    unusual = guessed or ("." not in s and not (len(s) >= 3 and s.endswith("00")))
    ordered = sorted(cands.values(), key=lambda c: -c.prior)
    return AmountReading(raw, s, ordered, clean_format, notes, unusual)


def format_cedis(value: int | None) -> str:
    return "" if value is None else f"{value:,}.00"
