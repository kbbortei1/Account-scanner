"""Group OCR fragments into book lines: `item (qty) amount`, organised in columns.

Handles a tilted / curved page (rows are followed along the local text slope),
names split into several fragments, amounts read as separate fragments, and the
facing page's edge showing at the side of the photo.
"""
from __future__ import annotations

import math
import re
import statistics
from dataclasses import dataclass, field

from .amounts import looks_like_amount
from .ocr import Token

_QTY_ONLY = re.compile(r"^[\(\[{]?\s*([0-9Iil|]{0,2})\s*[\)\]}lI|]?\s*-?$")
_QTY_IN_TEXT = re.compile(r"[\(\[{]\s*([0-9Iil|SsOoDd]{1,2})\s*(?:[\)\]}lI|1-]|$)")
# "(13.00" = "(1) 3.00"; also "(.1300" = "(1) 300": a number ending in 00 is money even
# when the dot was not seen
_QTY_AMOUNT_GLUED = re.compile(r"^[\(\[{][.,:]?([0-9])\)?([0-9]{1,4}(?:[.:\-·,][0-9OoUuWw]{1,2}.*|00))$")
_SPECIAL_LINES = {"cash at hand": "cash_at_hand", "total": "total", "balance": "balance"}


def _digitish(s: str) -> str:
    return s.translate(str.maketrans({"I": "1", "i": "1", "l": "1", "|": "1", "S": "5", "s": "5",
                                      "O": "0", "o": "0", "D": "0", "d": "0"}))


@dataclass
class Fragment:
    token: Token
    item: str = ""
    qty: int | None = None
    qty_seen: bool = False
    qty_guess: bool = False      # a bare "10"/"11" taken as "(1)": the quantity may really be 10
    amount_raw: str | None = None
    dash_before_amount: bool = False

    @property
    def kind(self) -> str:
        letters = sum(c.isalpha() for c in self.item)
        if letters >= 2:
            return "item"
        if self.amount_raw:
            return "amount"
        if self.qty_seen:
            return "qty"
        return "noise"


def _sub_token(tok: Token, a: int, b: int, text: str) -> Token:
    """The part of a token covering characters [a, b), by linear interpolation along its box."""
    n = max(1, len(tok.text))
    (p0, p1, p2, p3) = tok.quad
    def lerp(p, q, f):
        return [p[0] + (q[0] - p[0]) * f, p[1] + (q[1] - p[1]) * f]
    fa, fb = a / n, b / n
    return Token(text, tok.score, [lerp(p0, p1, fa), lerp(p0, p1, fb), lerp(p3, p2, fb), lerp(p3, p2, fa)])


def split_across_columns(tok: Token) -> list[Token]:
    """An amount followed by more words means the OCR joined two columns."""
    words = list(re.finditer(r"\S+", tok.text))
    for i, w in enumerate(words[:-1]):
        after = " ".join(x.group() for x in words[i + 1:])
        if (i > 0 and looks_like_amount(w.group().lstrip("-")) and "." in _digitish(w.group()).replace(":", ".")
                and sum(c.isalpha() for c in after) >= 3):
            cut = w.end()
            nxt = words[i + 1].start()
            return [_sub_token(tok, 0, cut, tok.text[:cut]),
                    *split_across_columns(_sub_token(tok, nxt, len(tok.text), tok.text[nxt:]))]
    return [tok]


_GLUED_DASH_AMOUNT = re.compile(r"([A-Za-z)\]][0-9]?)[-?][ \t]*([0-9]{1,4}(?:[.:\-,][0-9OoUuWw]{1,2}|00|[OoUu]{1,2}|[wWmn]0?)|[0-9]{3,4})$")


_GLUED_WORD_AMOUNT = re.compile(r"(?<=[A-Za-z]{3})(?=[0-9]{1,4}[.:,\-][0-9OoUuWw]{1,2}$)")


def _ascii(text: str) -> str:
    """Full-width brackets made normal, raised dots made periods, other non-ASCII marks made "?"; same length."""
    return "".join(c if ord(c) < 128 else "?" for c in text.replace("·", ".").replace("（", "(").replace("）", ")"))


def parse_fragment(tok: Token) -> Fragment:
    """Split one OCR fragment into item words, quantity and amount."""
    text = _ascii(tok.text.replace("（", "(").replace("）", ")").strip())
    # "Rubber(2)-4.00", "Biscuits(1)—1.00": an amount joined to the name by a dash, no space
    text = re.sub(r"([A-Za-z][0-9]{2,})[-\u2013\u2014](?=[0-9]{1,6}[.,:][0-9Oo]{1,2}$)", r"\1 -", text)
    text = _GLUED_DASH_AMOUNT.sub(r"\1 -\2", text)
    text = re.sub(r"([)\]}])(?=\d)", r"\1 ", text)
    # a word run into the amount: "Propa Coil10.00" is "Propa Coil" and 10.00, not 1110
    text = _GLUED_WORD_AMOUNT.sub(" ", text)
    frag = Fragment(tok)
    words = text.split()

    if words:
        last = words[-1]
        glued = _QTY_AMOUNT_GLUED.match(last)
        if glued:                                   # "(13.00" = "(1) 3.00"
            frag.qty, frag.qty_seen = int(glued.group(1)), True
            frag.amount_raw = glued.group(2)
            words = words[:-1]
        else:
            stripped = last.lstrip("-–")
            if looks_like_amount(stripped) and not (len(words) > 1 and _QTY_ONLY.match(last) and "(" in last):
                frag.amount_raw = stripped
                frag.dash_before_amount = stripped != last or (len(words) > 1 and words[-2].endswith(("-", "–")))
                words = words[:-1]
                if words and words[-1] in ("-", "–"):
                    words = words[:-1]

    rest = " ".join(words)
    m = None
    for m in _QTY_IN_TEXT.finditer(rest):
        pass
    if m:
        frag.qty_seen = True
        g = m.group(1)
        if len(g) == 2 and g[1] in "lI|":   # "(1l": the closing bracket read as an l
            g = g[0]
        digits = re.sub(r"\D", "", _digitish(g))
        if digits and frag.qty is None:
            frag.qty = int(digits)
        rest = (rest[: m.start()] + rest[m.end():]).strip()
    elif _QTY_ONLY.match(rest) and re.search(r"[()\[\]]", rest):
        frag.qty_seen = True
        digits = re.sub(r"\D", "", _digitish(rest))
        if digits and frag.qty is None:
            frag.qty = int(digits)
        rest = ""
    else:
        # "Bigo0 orange 10 4.00": a bare 1-2 digit number before the amount is "(1)"
        tail = re.search(r"\s([0-9Il|]{1,2})$", rest)
        if tail and frag.amount_raw:
            w = _digitish(tail.group(1))
            if w.isdigit():
                frag.qty_seen = True
                frag.qty = int(w[0]) if len(w) == 2 and w[1] in "01" else int(w)
                frag.qty_guess = len(w) == 2 and w[1] in "01"
                rest = rest[: tail.start()]
    if frag.amount_raw and re.search(r"[a-zA-Z]|^[0-9]{3,}00$", frag.amount_raw):
        frag.dash_before_amount = False  # keep guessed digits subject to review
    frag.item = re.sub(r"[\s\-–(]+$", "", rest).strip()
    return frag


@dataclass
class Line:
    """One book line, before amounts are interpreted."""
    item: str
    qty: int | None
    amount_raw: str | None
    dash_before_amount: bool
    tokens: list[Token]
    amount_token: Token | None
    column: int = 0
    row: int = 0
    special: str | None = None   # e.g. "cash_at_hand"
    orphan: bool = False          # amount with no item name next to it
    amount_quad: list | None = None   # where the amount is in the photo (for a second reading)
    qty_guess: bool = False           # quantity taken as 1 from a bare "10"/"11" (may be 10)
    look_quad: list | None = None     # no amount found: where it should be, to look again

    @property
    def bbox(self) -> list[int]:
        toks = self.tokens + ([self.amount_token] if self.amount_token else [])
        return [int(min(t.x0 for t in toks)), int(min(t.y0 for t in toks)),
                int(max(t.x1 for t in toks)), int(max(t.y1 for t in toks))]

    @property
    def ocr_score(self) -> float:
        if self.amount_token is not None:
            return self.amount_token.score
        return min(t.score for t in self.tokens)


@dataclass
class PageLayout:
    lines: list[Line]
    date_texts: list[str]
    ignored: list[Token] = field(default_factory=list)
    angle_deg: float = 0.0


class _Geometry:
    def __init__(self, tokens: list[Token]):
        long = [t for t in tokens if t.width > 2.5 * t.height and t.score > 0.6 and abs(t.angle) < 0.6]
        self.anchors = [(t.cx, t.cy, t.angle) for t in long]
        self.global_angle = statistics.median([a for *_, a in self.anchors]) if self.anchors else 0.0
        hs = [t.height for t in tokens if t.score > 0.6]
        self.h = statistics.median(hs) if hs else 40.0

    def angle_at(self, x: float, y: float) -> float:
        if len(self.anchors) < 3:
            return self.global_angle
        near = sorted(self.anchors, key=lambda a: (a[0] - x) ** 2 + (a[1] - y) ** 2)[:7]
        return statistics.median(a for *_, a in near)

    def row_offset(self, a: Token, b: Token) -> float:
        """Vertical distance of b from the text line running through a (pixels)."""
        ang = self.angle_at((a.cx + b.cx) / 2, (a.cy + b.cy) / 2)
        return b.cy - (a.cy + math.tan(ang) * (b.cx - a.cx))

    def row_key(self, t: Token, x_ref: float) -> float:
        ang = self.angle_at(t.cx, t.cy)
        return t.cy + math.tan(ang) * (x_ref - t.cx)


_DATE_SHAPE = re.compile(r"^\s*(?:[A-Za-z]+\s+)?\d{1,2}\s*([/.\-])\s*\d{1,2}\s*\1\s*\d{2,4}\s*$")


def build_layout(tokens: list[Token], width: int, height: int) -> PageLayout:
    tokens = [t for t in tokens if t.score >= 0.3 and t.text.strip()]
    geo = _Geometry(tokens)
    h = geo.h
    ignored: list[Token] = []

    # --- date: digit-heavy fragment near the top
    date_texts: list[str] = []
    rest: list[Token] = []
    for t in sorted(tokens, key=lambda t: t.y0):
        digits = sum(c.isdigit() for c in t.text)
        # "18/12/26", or a date with a weekday in front ("Wed 16/12/26")
        mostly_digits = digits / max(1, len(t.text.replace(" ", ""))) > 0.7
        if (t.y0 < 0.12 * height and digits >= 4 and
                (_DATE_SHAPE.search(t.text) or (digits >= 5 and
                 (re.search(r"\d\s*/\s*\d", t.text) or (mostly_digits and not _MONEY_RAW.search(t.text)))))):
            date_texts.append(t.text)
        else:
            rest.append(t)

    # --- facing page leaking in at the left/right edge
    frags: list[Fragment] = []
    rest = [piece for t in rest for piece in split_across_columns(t)]
    for t in rest:
        if t.x1 < 0.045 * width or t.x0 > 0.985 * width:
            ignored.append(t)
            continue
        f = parse_fragment(t)
        if t.x0 < 0.015 * width and f.kind == "item":
            # "1000 U fresh (1)": strip the neighbour page's amount glued to our item
            f.item = re.sub(r"^[^A-Za-z]*\s+", "", f.item)
            f.item = re.sub(r"^\d+\s*", "", f.item)
        if f.kind == "noise":
            ignored.append(t)
            continue
        frags.append(f)

    items = sorted((f for f in frags if f.kind == "item"), key=lambda f: f.token.x0)
    amounts = [f for f in frags if f.kind == "amount"]
    qtys = [f for f in frags if f.kind == "qty"]

    edges = _column_edges([f.token.x0 for f in items], width)
    col_of = lambda t: _column_at(t.x0, edges, width)

    # amounts left of the first column (no name beside them) belong to the facing page
    first_edge = edges[0] if edges else 0
    keep = []
    for a in amounts:
        if a.token.x0 < first_edge + 0.5 * h:   # left of where the names start
            ignored.append(a.token)
        else:
            keep.append(a)
    amounts = keep

    # --- merge item fragments that continue the same name ("Voltic" + "m/s() 5.00")
    merged: list[dict] = []
    used = set()
    for f in items:
        if id(f) in used:
            continue
        line = {"frags": [f], "item": f.item, "qty": f.qty, "qty_guess": f.qty_guess, "amount_raw": f.amount_raw,
                "dash": f.dash_before_amount, "amount_token": f.token if f.amount_raw else None}
        used.add(id(f))
        cur = f
        while line["amount_raw"] is None:
            nxt = None
            for g in items:
                if id(g) in used:
                    continue
                gap = g.token.x0 - cur.token.x1
                if col_of(g.token) != col_of(f.token):
                    continue
                if -0.5 * h < gap < 2.5 * h and abs(geo.row_offset(cur.token, g.token)) < 0.5 * h:
                    if nxt is None or g.token.x0 < nxt.token.x0:
                        nxt = g
            if nxt is None:
                break
            used.add(id(nxt))
            line["frags"].append(nxt)
            line["item"] = f"{line['item']} {nxt.item}".strip()
            if nxt.qty is not None:
                line["qty"], line["qty_guess"] = nxt.qty, nxt.qty_guess
            if nxt.amount_raw:
                line["amount_raw"], line["dash"], line["amount_token"] = nxt.amount_raw, nxt.dash_before_amount, nxt.token
            cur = nxt
        merged.append(line)

    # --- attach separate amount fragments to the item on the same row, to the left
    # A name ending in a lone digit ("envelope 4") has a weak amount: a money-shaped
    # amount ("1:00") on the same row is a better one (".00 means it is money").
    pairs = []
    for li, line in enumerate(merged):
        weak = line["amount_raw"] is not None and not _MONEY_RAW.search(line["amount_raw"]) \
            and len(line["amount_raw"]) <= 2 and line["amount_token"] is line["frags"][-1].token
        if line["amount_raw"] is not None and not weak:
            continue
        last = line["frags"][-1].token
        first = line["frags"][0].token
        for ai, a in enumerate(amounts):
            gap = a.token.x0 - last.x1
            # the column check below keeps amounts from pairing across columns, so the
            # gap can be wide (some books rule the amount column far from the names)
            if a.token.x0 <= first.x0 + 0.5 * h or gap > 0.7 * width or gap < -1.5 * h:
                continue
            if col_of(a.token) != col_of(first):
                continue
            if weak and (gap < -0.75 * h or not _MONEY_RAW.search(a.amount_raw or "")):
                continue
            dy = geo.row_offset(last, a.token)
            if abs(dy) > 0.75 * h:
                continue
            # money-shaped amounts ("7.00", "400") always win over a lone number nearer
            # the name, which is usually a misread quantity ("(1)" read as "1" or "10")
            money = bool(_MONEY_RAW.search(a.amount_raw or ""))
            pairs.append((0 if money else 1, max(gap, 0) + 4 * abs(dy), li, ai))
    taken_lines, taken_amounts = set(), set()
    for _, _, li, ai in sorted(pairs):
        if li in taken_lines or ai in taken_amounts:
            continue
        taken_lines.add(li)
        taken_amounts.add(ai)
        a = amounts[ai]
        line = merged[li]
        if line["amount_raw"] is not None and line["qty"] is None:
            # the weak number was the quantity: "Milk 11" + "41.00" is (1) and 41.00
            w = re.sub(r"\D", "", line["amount_raw"])
            if w:
                line["qty"] = int(w[0]) if len(w) == 2 and w[1] in "01" else int(w)
                line["qty_guess"] = len(w) == 2 and w[1] in "01"
        line["amount_raw"], line["dash"], line["amount_token"] = a.amount_raw, a.dash_before_amount, a.token
        if a.qty is not None and line["qty"] is None:
            line["qty"], line["qty_guess"] = a.qty, a.qty_guess

    # --- the amount at the end of the row is the line's total. The book always writes
    # what the customer paid last ("Bread (2) 6.00 ... 12.00" is 12.00): nothing is multiplied.
    for line in merged:
        at = line["amount_token"]
        if at is None:
            continue
        first = line["frags"][0].token
        end = None
        for ai, a in enumerate(amounts):
            if ai in taken_amounts or a.token is at or not _MONEY_RAW.search(a.amount_raw or ""):
                continue
            if a.token.x0 < at.x1 - 0.25 * h or a.token.x0 - at.x1 > 0.7 * width:
                continue
            if col_of(a.token) != col_of(first) or abs(geo.row_offset(at, a.token)) > 0.5 * h:
                continue
            if end is None or a.token.x0 > amounts[end].token.x0:
                end = ai
        if end is not None:
            taken_amounts.add(end)
            a = amounts[end]
            line["amount_raw"], line["dash"], line["amount_token"] = a.amount_raw, a.dash_before_amount, a.token

    # --- numbers left between a name and its amount: a lone short one is the quantity,
    # a money-shaped one is the price of one (shown in some books); neither is added again
    for ai, a in enumerate(amounts):
        if ai in taken_amounts:
            continue
        money = bool(_MONEY_RAW.search(a.amount_raw or ""))
        if not money and len((a.amount_raw or "").strip()) > 2:
            continue
        for line in merged:
            at, last = line["amount_token"], line["frags"][-1].token
            if at is None or at is last or a.token is at:
                continue
            if not (last.x1 - 0.5 * h < a.token.cx < at.x0 + 0.5 * h):
                continue
            if abs(geo.row_offset(last, a.token)) > 0.75 * h or abs(geo.row_offset(at, a.token)) > 0.75 * h:
                continue
            taken_amounts.add(ai)
            if money:
                break
            digits = re.sub(r"\D", "", a.amount_raw or "")
            if line["qty"] is None and digits and 0 < int(digits) <= 20:
                line["qty"] = 1 if digits == "10" else int(digits)   # "(1)" is often read as "10"
                line["qty_guess"] = digits == "10"
            break

    # --- attach stray quantity fragments "(1)" sitting between a name and its amount
    for q in qtys:
        best, best_cost = None, None
        for line in merged:
            last = line["frags"][-1].token
            right = line["amount_token"].x0 if line["amount_token"] is not None and line["amount_token"] is not last else last.x1 + 0.3 * width
            if not (last.x0 < q.token.cx < right + h):
                continue
            dy = abs(geo.row_offset(last, q.token))
            if dy > 0.75 * h:
                continue
            cost = dy + 0.1 * abs(q.token.x0 - last.x1)
            if best_cost is None or cost < best_cost:
                best, best_cost = line, cost
        if best is not None:
            if best["qty"] is None:
                best["qty"], best["qty_guess"] = q.qty, q.qty_guess
            best["frags"].append(q)
        else:
            ignored.append(q.token)

    lines: list[Line] = []
    for line in merged:
        toks = [f.token for f in line["frags"]]
        amount_tok = line["amount_token"] if line["amount_token"] not in toks else None
        name = re.sub(r"\s+", " ", line["item"]).strip()
        look_from = None
        if line["amount_raw"] is None:
            # a short squiggle after the name ("super glue uw") is often the money ("4.00")
            m = _SQUIGGLE_TAIL.search(name)
            if m and len(name) - len(m.group(0)) >= 3:
                name = name[: m.start()].strip()
                last = line["frags"][-1].token
                look_from = last.x0 + (last.x1 - last.x0) * (1 - len(m.group(0).strip()) / max(1, len(last.text)))
        special = None
        low = re.sub(r"[^a-z ]", "", name.lower())
        for key, tag in _SPECIAL_LINES.items():
            if key in low or (key == "cash at hand" and low.startswith("cash at")):
                special = tag
        if re.fullmatch(r"b\s*/\s*f", name, re.I):
            special = "brought_forward"
        ln = Line(name, line["qty"], line["amount_raw"], line["dash"], toks, amount_tok, special=special)
        ln.qty_guess = line["qty_guess"]
        if ln.amount_raw is not None:
            ln.amount_quad = _amount_quad(ln)
        elif not special:
            ln.look_quad = _look_quad(ln, look_from, geo, edges, width, height)
        lines.append(ln)

    for ai, a in enumerate(amounts):
        if ai in taken_amounts:
            continue
        if not _MONEY_RAW.search(a.amount_raw or "") and len((a.amount_raw or "").strip()) <= 2:
            ignored.append(a.token)     # a lone "7" with no name and no .00 is not money
            continue
        ln = Line("", a.qty, a.amount_raw, a.dash_before_amount, [a.token], None, orphan=True)
        ln.amount_quad = _amount_quad(ln)
        lines.append(ln)

    _assign_columns(lines, geo, width)
    return PageLayout(lines, date_texts, ignored, math.degrees(geo.global_angle))


_MONEY_RAW = re.compile(r"(?:[.:\-·,]\s*[0-9OoUuWw]{1,2}|00|[0-9](?:[wWmn]0?|[OoUu]{1,2})|^[0-9]{3,4})\s*$")
_SQUIGGLE_TAIL = re.compile(r"\s([uUwWmMnNoO0]{1,3})$")


def _quad_list(q) -> list[list[float]]:
    return [[round(float(x), 1), round(float(y), 1)] for x, y in q]


def _amount_quad(line: Line):
    """The part of the photo holding the line's amount (the whole token, or the
    amount's share of a token that also holds the name)."""
    raw = line.amount_raw
    if raw is None:
        return None
    t = line.amount_token
    if t is not None and _ascii(t.text).strip().lstrip("-?") == raw:
        return _quad_list(t.quad)
    for tok in ([t] if t is not None else []) + line.tokens[::-1]:
        i = _ascii(tok.text).rfind(raw)       # match the parser’s normalisation
        if i >= 0:
            # one character of margin each side: handwriting is not evenly spaced,
            # and a cut-off first digit ("10.00" seen as "0.00") is worse than a stray mark
            return _quad_list(_sub_token(tok, max(0, i - 1), min(len(tok.text), i + len(raw) + 1), raw).quad)
    return None


def _look_quad(line: Line, look_from, geo: "_Geometry", edges: list[float], width: int, height: int):
    """Where the amount of a line should be: right after the name, along the row,
    up to the next column. None when there is no room."""
    h = geo.h
    last = max(line.tokens, key=lambda t: t.x1)
    xs = look_from if look_from is not None else last.x1 + 0.1 * h
    right = width
    for e in edges:
        if e > last.x0 + 2 * h:
            right = e - 0.1 * h
            break
    xe = min(xs + 7 * h, right, width)
    if xe - xs < 2 * h:
        return None
    ang = geo.angle_at(last.cx, last.cy)
    y_at = lambda x: last.cy + math.tan(ang) * (x - last.cx)
    top, bot = 0.8 * h, 0.7 * h
    q = [[xs, y_at(xs) - top], [xe, y_at(xe) - top], [xe, y_at(xe) + bot], [xs, y_at(xs) + bot]]
    return _quad_list([[min(max(x, 0), width), min(max(y, 0), height)] for x, y in q])


def _column_edges(xs: list[float], width: int) -> list[float]:
    """Left edges of the written columns: where many item names start."""
    groups: list[list[float]] = []
    for x in sorted(xs):
        if groups and x - groups[-1][-1] < 0.05 * width:
            groups[-1].append(x)
        else:
            groups.append([x])
    # a real column has many names starting there; a few strays (second halves of
    # long names) do not make a column
    big = max((len(g) for g in groups), default=0)
    return [min(g) for g in groups if len(g) >= max(4, 0.25 * big)] or [0.0]


def _column_at(x: float, edges: list[float], width: int) -> int:
    col = 0
    for i, e in enumerate(edges):
        if x >= e - 0.03 * width:
            col = i
    return col + 1


def _assign_columns(lines: list[Line], geo: _Geometry, width: int) -> None:
    edges = _column_edges([l.tokens[0].x0 for l in lines if not l.orphan], width)
    for l in lines:
        l.column = _column_at(l.tokens[0].x0, edges, width)
    for c in {l.column for l in lines}:
        col_lines = [l for l in lines if l.column == c]
        x_ref = statistics.median(l.tokens[0].x0 for l in col_lines)
        col_lines.sort(key=lambda l: geo.row_key(l.tokens[0], x_ref))
        for i, l in enumerate(col_lines, 1):
            l.row = i
