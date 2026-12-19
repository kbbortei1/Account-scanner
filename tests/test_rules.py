from datetime import datetime

import pytest

from system_a.amounts import parse_amount
from system_a.dates import find_date
from system_a.layout import parse_fragment
from system_a.ocr import Token
from system_a.pricebook import PriceBook


@pytest.mark.parametrize("raw, best", [
    ("12.00", 12), ("4800", 48), ("700", 7), ("1:00", 1), ("12-00", 12), ("S.00", 5),
    ("4W", 4), ("40u", 4), ("10.0", 10), ("14:00", 14), ("2.00r", 2),
])
def test_amount_best_reading(raw, best):
    assert parse_amount(raw).best.value == best


def test_missing_point_keeps_whole_number_as_alternative():
    values = [c.value for c in parse_amount("200").candidates]
    assert values[0] == 2 and 200 in values


def test_seven_read_as_one_is_offered():
    assert 7 in [c.value for c in parse_amount("1.00").candidates]


def test_unusual_amounts_are_marked():
    assert parse_amount("10").unusual          # no .00 and not …00
    assert parse_amount("30n0").unusual        # letters guessed as digits
    assert not parse_amount("12.00").unusual
    assert not parse_amount("700").unusual


def test_date_with_slashes_read_as_ones():
    d = find_date(["18112126"], datetime(2026, 12, 19, 9, 0))
    assert d.value.isoformat() == "2026-12-18"


def test_date_year_taken_from_photo_when_misread():
    d = find_date(["18112120"], datetime(2026, 12, 19, 9, 0))
    assert d.value.isoformat() == "2026-12-18"


def _tok(text):
    return Token(text, 0.9, [[0, 0], [100, 0], [100, 30], [0, 30]])


def test_fragment_split():
    f = parse_fragment(_tok("verng m/s (1l 5:00"))
    assert (f.item, f.qty, f.amount_raw) == ("verng m/s", 1, "5:00")
    f = parse_fragment(_tok("vip toothbrush (13.00"))
    assert (f.qty, f.amount_raw) == (1, "3.00")
    f = parse_fragment(_tok("Soft drinks (sd- 200"))
    assert (f.qty, f.amount_raw, f.dash_before_amount) == (50, "200", True)


def test_pricebook_ignores_inconsistent_names():
    pb = PriceBook(None)
    for p in (2.5, 1, 2):
        pb.add("Biscuit", p)
    pb.add("Bigoo Cola", 4)
    pb.add("Bigoo cola", 4)
    assert pb.unit_price("Biscuit") is None
    assert pb.unit_price("bigoo  COLA") == 4


def test_missing_page_date_is_warned():
    from system_a.pipeline import analyse
    toks = [Token("malta (1) 12.00", 0.95, [[100, 500], [400, 500], [400, 540], [100, 540]])]
    res = analyse(toks, 1000, 1500, taken_at=datetime(2026, 12, 19, 9, 0))
    assert res.date["source"] == "photo"
    assert any(w["code"] == "no_date" for w in res.warnings)


def test_usual_price_is_always_offered():
    from system_a.layout import Line
    from system_a.pipeline import _choose
    book = PriceBook(None)
    book.add("Bigoo Cola", 4)
    line = Line("Bigoo Cola", 1, "1400", False, [_tok("Bigoo Cola (1) 1400")], None)
    amount, alts, status, reasons, _ = _choose(line, book)
    assert status == "check"
    assert 4 in [a["amount"] for a in alts[:2]]


def test_word_with_lookalike_letters_is_not_an_amount():
    from system_a.amounts import looks_like_amount
    assert not looks_like_amount("Bi7oo1")
    assert not looks_like_amount("ricell-1")
    for ok in ("40u", "S.00", "4W", "30n0", "12.00", "4800"):
        assert looks_like_amount(ok), ok


def test_csv_cells_cannot_become_formulas():
    from system_a.server import _csv_cell
    assert _csv_cell("=SUM(A1)") == "'=SUM(A1)"
    assert _csv_cell("+233") == "'+233"
    assert _csv_cell("Bigoo Cola") == "Bigoo Cola"
    assert _csv_cell("48.00") == "48.00"
    assert _csv_cell(3) == 3


def _box(text, x0, y0, x1, y1, score=0.95):
    return Token(text, score, [[x0, y0], [x1, y0], [x1, y1], [x0, y1]])


def test_date_with_weekday_and_amounts_ruled_far_from_names():
    # a book with a separate amount column far to the right of the names
    from system_a.pipeline import analyse
    toks = [_box("Wed 16/12/26", 250, 130, 700, 200)]
    names = ["Bread", "Sugar", "Rice", "Soap", "Salt", "Oil"]
    amounts = ["16.00", "14.00", "95.00", "8.00", "3.00", "38.00"]
    for i, (n, a) in enumerate(zip(names, amounts)):
        y = 300 + i * 100
        toks.append(_box(n, 230, y, 480, y + 60))
        toks.append(_box(a, 1500, y - 20, 1700, y + 40))   # 1000 px away, slightly higher
    r = analyse(toks, 2400, 3200, taken_at=datetime(2026, 12, 19)).to_dict()
    assert r["date"]["value"] == "2026-12-16" and r["date"]["source"] == "page"
    assert r["total"] == 174
    assert all(e["item"] in names for e in r["entries"])
