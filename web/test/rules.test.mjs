// The rules of tests/test_rules.py, checked against engine.js.   node --test web/test/
import { test } from "node:test";
import assert from "node:assert/strict";
import { analyse, choose, findDate, Line, looksLikeAmount, parseAmount, parseFragment, PriceBook, Token } from "../engine.js";

const cases = [
  ["12.00", 12], ["4800", 48], ["700", 7], ["1:00", 1], ["12-00", 12], ["S.00", 5],
  ["4W", 4], ["40u", 4], ["10.0", 10], ["14:00", 14], ["2.00r", 2],
];
for (const [raw, best] of cases) {
  test(`amount best reading: ${raw} -> ${best}`, () => {
    assert.equal(parseAmount(raw).best.value, best);
  });
}

test("missing point keeps whole number as alternative", () => {
  const values = parseAmount("200").candidates.map((c) => c.value);
  assert.ok(values[0] === 2 && values.includes(200));
});

test("seven read as one is offered", () => {
  assert.ok(parseAmount("1.00").candidates.map((c) => c.value).includes(7));
});

test("unusual amounts are marked", () => {
  assert.ok(parseAmount("10").unusual);          // no .00 and not …00
  assert.ok(parseAmount("30n0").unusual);        // letters guessed as digits
  assert.ok(!parseAmount("12.00").unusual);
  assert.ok(!parseAmount("700").unusual);
});

test("date with slashes read as ones", () => {
  assert.equal(findDate(["18112126"], new Date(2026, 11, 19, 9, 0)).value, "2026-12-18");
});

test("date year taken from photo when misread", () => {
  assert.equal(findDate(["18112120"], new Date(2026, 11, 19, 9, 0)).value, "2026-12-18");
});

const tok = (text) => new Token(text, 0.9, [[0, 0], [100, 0], [100, 30], [0, 30]]);

test("fragment split", () => {
  let f = parseFragment(tok("verng m/s (1l 5:00"));
  assert.deepEqual([f.item, f.qty, f.amountRaw], ["verng m/s", 1, "5:00"]);
  f = parseFragment(tok("vip toothbrush (13.00"));
  assert.deepEqual([f.qty, f.amountRaw], [1, "3.00"]);
  f = parseFragment(tok("Soft drinks (sd- 200"));
  assert.deepEqual([f.qty, f.amountRaw, f.dashBeforeAmount], [50, "200", true]);
});

test("price book ignores inconsistent names", () => {
  const pb = new PriceBook();
  for (const p of [2.5, 1, 2]) pb.add("Biscuit", p);
  pb.add("Bigoo Cola", 4);
  pb.add("Bigoo cola", 4);
  assert.equal(pb.unitPrice("Biscuit"), null);
  assert.equal(pb.unitPrice("bigoo  COLA"), 4);
});

test("price book survives JSON", () => {
  const pb = new PriceBook();
  pb.add("Bigoo Cola", 4);
  const back = PriceBook.fromJSON(JSON.parse(JSON.stringify(pb)));
  assert.equal(back.unitPrice("bigoo cola"), 4);
});

test("missing page date is warned", () => {
  const toks = [{ text: "malta (1) 12.00", score: 0.95, quad: [[100, 500], [400, 500], [400, 540], [100, 540]] }];
  const res = analyse(toks, 1000, 1500, { takenAt: new Date(2026, 11, 19, 9, 0) });
  assert.equal(res.date.source, "photo");
  assert.ok(res.warnings.some((w) => w.code === "no_date"));
});

test("usual price is always offered", () => {
  const book = new PriceBook();
  book.add("Bigoo Cola", 4);
  const line = new Line("Bigoo Cola", 1, "1400", false, [tok("Bigoo Cola (1) 1400")], null);
  const [, alts, status] = choose(line, book);
  assert.equal(status, "check");
  assert.ok(alts.slice(0, 2).map((a) => a.amount).includes(4));
});

test("word with look-alike letters is not an amount", () => {
  assert.equal(looksLikeAmount("Bi7oo1"), false);
  assert.equal(looksLikeAmount("ricell-1"), false);
  for (const ok of ["40u", "S.00", "4W", "30n0", "12.00", "4800"]) assert.equal(looksLikeAmount(ok), true, ok);
});

test("a date with one slash read as 1", async () => {
  const { findDate } = await import("../engine.js");
  for (const raw of ["19/12126", "19112/26"]) {
    const d = findDate([raw], new Date(2026, 11, 19));
    assert.equal(d.value, "2026-12-19", raw);
    assert.equal(d.source, "page");
  }
});

test("digits in a product name cannot become part of the price after a dash", () => {
  for (const text of ["Ball001-1.00", "Ball001-1.50", "Soap123-4.00"]) {
    const f = parseFragment(tok(text));
    assert.equal(f.item, text.split("-")[0]);
    assert.equal(f.amountRaw, text.split("-")[1]);
  }
});
