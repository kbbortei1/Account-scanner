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


def _read_twice(raw, second=None):
    from system_a.layout import Line
    from system_a.pipeline import _choose
    return _choose(Line("Soap", 1, raw, False, [_tok("Soap")], None), None, second)


def test_second_agrees():
    # "S.00": the S had to be guessed as a 5; a sure, clean "5.00" from the amount reader settles it
    doubt = "amount not written like 7.00 or 700"
    assert doubt in _read_twice("S.00", ("5.00", 0.89))[3]
    amount, _, status, reasons, _ = _read_twice("S.00", ("5.00", 0.90))
    assert amount == 5 and status == "ok" and doubt not in reasons


@pytest.mark.parametrize("second", [("5.", 0.99), ("5.50", 0.99), ("5", 0.99), ("5..00", 0.99)])
def test_malformed_second_reading_keeps_the_doubt(second):
    assert _read_twice("S.00", second)[2] == "check"


def test_agreeing_when_the_first_reader_saw_no_point_keeps_the_doubt():
    # "120" may be 12.00 or 120.00: a second "12.00" (maybe a ".00" the reader was trained to add) is not enough
    assert _read_twice("120", ("12.00", 0.99))[2] == "check"


@pytest.mark.parametrize("confidence,order", [(0.89, [1, 7]), (0.99, [1, 7])])
def test_second_differs(confidence, order):
    # "1.00" can also be read as 7.00: the line is flagged and 7.00 offered, but what was read stays first
    amount, alts, status, reasons, _ = _read_twice("1.00", ("7.00", confidence))
    assert amount == order[0] and status == "check"
    assert [a["amount"] for a in alts][:2] == order
    assert "two readings differ: 1.00 or 7.00" in reasons


def test_second_reading_never_leads_with_a_value_the_first_cannot_be():
    # 2.00 cannot be read as 4.00: the second reading is offered, never put first
    amount, alts, status, reasons, _ = _read_twice("2.00", ("4.00", 0.99))
    assert amount == 2 and status == "check"
    assert [a["amount"] for a in alts] == [2, 4]
    assert reasons == ["two readings differ: 2.00 or 4.00"]


def test_second_looks_again():
    assert _read_twice(None, ("7", 1))[0] is None
    assert _read_twice(None, ("700", 0.69))[0] is None
    assert _read_twice(None, ("700", 0.70)) == (
        7, [{"amount": 7, "reason": "found by looking again at the line"}], "check",
        ["amount found by looking again: please confirm"], 0.70)
    assert _read_twice("-", ("4.00", 0.875)) == (
        4, [{"amount": 4, "reason": "second reading"}], "check",
        ["could not read the amount '-'", "second reading: please confirm"], 0.88)


def _page(rows, extra=()):
    """A made-up page: each row is (name, [(text, x0, x1), ...]) at 100 px steps."""
    from system_a.pipeline import analyse
    toks = [_box(t, x0, y0, x1, y1) for t, x0, y0, x1, y1 in extra]
    for i, (name, parts) in enumerate(rows):
        y = 300 + i * 100
        toks.append(_box(name, 230, y, 600, y + 60))
        for text, x0, x1 in parts:
            toks.append(_box(text, x0, y, x1, y + 60))
    for i in range(6):   # other lines, so the page has a normal shape
        y = 300 + (len(rows) + i) * 100
        toks += [_box(f"Item{i}", 230, y, 480, y + 60), _box("5.00", 700, y, 850, y + 60)]
    return analyse(toks, 2000, 3000, taken_at=datetime(2026, 12, 19)).to_dict()


def test_money_shaped_amount_beats_a_lone_digit_in_the_name():
    # "Envelope 4" + "1:00": the 1:00 is the money, the 4 is not
    r = _page([("Envelope 4", [("1:00", 700, 830)])])
    e = next(e for e in r["entries"] if e["item"].startswith("Envelope"))
    assert e["amount"] == 1
    assert not any(x["item"] == "?" for x in r["entries"])


def test_misread_quantity_between_name_and_money_is_the_quantity():
    # "voltic" "1" "7.00": the 1 is "(1)" misread, the amount is 7.00
    r = _page([("voltic", [("1", 620, 660), ("7.00", 760, 880)]), ("Sunwatt", [("10", 615, 680), ("400", 760, 880)])])
    got = {e["item"]: (e["amount"], e["qty"]) for e in r["entries"]}
    assert got["voltic"] == (7, 1) and got["Sunwatt"] == (4, 1)
    assert "?" not in got


def test_lone_digit_with_no_name_is_not_added_to_the_total():
    r = _page([("Bread", [("6.00", 700, 830)])], extra=[("8", 1500, 40, 1540, 100)])
    assert r["total"] == 6 + 6 * 5
    assert not any(e["item"] == "?" for e in r["entries"])


def test_agreeing_without_a_decimal_point_keeps_the_doubt():
    # "4100" read twice: still 41.00, or 4.00 with the raised dot read as a 1
    amount, alts, status, _, _ = _read_twice("4100", ("4100", 0.99))
    assert status == "check" and 4 in [a["amount"] for a in alts]


def test_money_far_away_beats_a_quantity_next_to_the_name():
    # amount column ruled far from the names: "Soap" "2" ... "7.00" is 2 x Soap = 7.00
    r = _page([("Soap", [("2", 620, 660), ("7.00", 1100, 1240)])])
    soap = next(e for e in r["entries"] if e["item"] == "Soap")
    assert (soap["amount"], soap["qty"]) == (7, 2)
    assert r["total"] == 7 + 6 * 5 and not any(e["item"] == "?" for e in r["entries"])


def test_raised_dot_amount_gets_a_second_reading_spot():
    r = _page([("Soap", [("7·00", 700, 830)]), ("Rice 9·00", [])])
    spots = {e["item"]: e["spot"] for e in r["entries"]}
    assert spots["Soap"] is not None and spots["Rice"] is not None


@pytest.mark.parametrize("raw,second", [("2.00", ("4.00", 0.85)), ("2.00", ("601.10", 0.99)), ("1.00", ("7.00", 0.45)), ("3.00", ("73", 0.95))])
def test_unsure_or_implausible_second_reading_is_ignored(raw, second):
    alone = _read_twice(raw)
    assert _read_twice(raw, second) == alone


@pytest.mark.parametrize("rows", [
    [("Bread (2)", [("6.00", 700, 830), ("12.00", 900, 1030)])],          # price of one, then the line total
    [("Bread", [("2", 620, 660), ("6.00", 700, 830), ("12.00", 900, 1030)])],
    [("Bread (2) 6.00", [("12.00", 900, 1030)])],
])
def test_the_amount_at_the_end_of_the_line_is_its_total(rows):
    r = _page(rows)
    bread = next(e for e in r["entries"] if e["item"] == "Bread")
    assert (bread["amount"], bread["qty"]) == (12, 2)
    assert r["total"] == 12 + 6 * 5 and not any(e["item"] == "?" for e in r["entries"])


def test_amounts_are_never_multiplied():
    from system_a.amounts import parse_amount
    assert 28 not in [c.value for c in parse_amount("14.00x2").candidates]


def test_amount_joined_to_the_name_by_a_dash():
    # "Rubber(2)-4.00": no space between name, quantity and amount; "Kivo(1)-1.00" is 1.00, not 1001
    r = _page([("Rubber(2)-4.00", []), ("Kivo(1)-1.00", []), ("Biscuits(1)—1.00", []), ("AtsMil0-3.00", [])])
    got = {e["item"]: (e["amount"], e["qty"]) for e in r["entries"][:4]}
    assert got == {"Rubber": (4, 2), "Kivo": (1, 1), "Biscuits": (1, 1), "AtsMil0": (3, 1)}


@pytest.mark.parametrize("raw", ["19/12126", "19112/26"])
def test_date_with_one_slash_read_as_1(raw):
    from system_a.dates import find_date
    d = find_date([raw], datetime(2026, 12, 19))
    assert d.value.isoformat() == "2026-12-19" and d.source == "page"
