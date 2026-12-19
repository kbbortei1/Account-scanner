import assert from "node:assert/strict";
import test from "node:test";
import { analyse, PriceBook, readingSpots } from "../engine.js";

const box = (text, x0, y0, x1, y1) => ({ text, score: 0.95, quad: [[x0, y0], [x1, y0], [x1, y1], [x0, y1]] });
// a made-up page: each row is [name, [[text, x0, x1], ...]] at 100 px steps, plus six ordinary lines
// second: {token text: [reading, confidence]}, what the amount reader sees at each spot
function page(rows, { book = null, second = null } = {}) {
  const toks = [];
  rows.forEach(([name, parts], i) => {
    const y = 300 + i * 100;
    toks.push(box(name, 230, y, 600, y + 60));
    for (const [text, x0, x1] of parts) toks.push(box(text, x0, y, x1, y + 60));
  });
  for (let i = 0; i < 6; i++) {
    const y = 300 + (rows.length + i) * 100;
    toks.push(box(`Item${i}`, 230, y, 480, y + 60), box("5.00", 700, y, 850, y + 60));
  }
  let readings = null;
  if (second) {
    readings = readingSpots(toks, 2000, 3000).map((q) => {
      const cx = q.reduce((s, p) => s + p[0], 0) / 4, cy = q.reduce((s, p) => s + p[1], 0) / 4;
      const t = toks.find((t) => t.quad[0][0] <= cx && cx <= t.quad[1][0] && t.quad[0][1] <= cy && cy <= t.quad[2][1]);
      return (t && second[t.text]) || null;
    });
  }
  return JSON.parse(JSON.stringify(analyse(toks, 2000, 3000, { takenAt: new Date(2026, 11, 19), book, second: readings })));
}
const lines = (r, name) => r.entries.filter((e) => e.item.startsWith(name));

test("a line is checked against the other lines of its page", () => {
  const one = lines(page([["Tampico (2)", [["14.00", 700, 850]]], ["Tampico", [["1.00", 700, 850]]]]), "Tampico")[1];
  assert.equal(one.status, "check");
  assert.ok(one.alternatives.some((a) => a.amount === 7));
});

test("two lines misread alike do not vouch for each other", () => {
  const r = page([["Milk", [["4100", 700, 830]]], ["Milk", [["4100", 700, 830]]]], { second: { 4100: ["41.00", 0.99] } });
  assert.deepEqual(lines(r, "Milk").map((e) => e.status), ["check", "check"]);
});

test("a saved price is checked whatever the page says", () => {
  const book = new PriceBook();
  for (let i = 0; i < 3; i++) book.add("Milk", 4);
  const r = page([["Milk", [["4100", 700, 830]]], ["Milk", [["4100", 700, 830]]], ["Milk", [["7.00", 700, 830]]]],
    { book, second: { 4100: ["41.00", 0.99] } });
  const last = lines(r, "Milk")[2];
  assert.equal(last.status, "check");
  assert.ok(last.alternatives.some((a) => a.amount === 4));
});

test("a word run into the amount is split off", () => {
  const e = lines(page([["Propa Coil10.00", []]]), "Propa")[0];
  assert.equal(e.amount, 10); assert.equal(e.item, "Propa Coil");
});

test("a normal price goes before an unusual one", () => {
  const e = lines(page([["wheat B/s (2)", [["341.00", 700, 860]]]], { second: { "341.00": ["34.00", 0.95] } }), "wheat")[0];
  assert.equal(e.amount, 34); assert.equal(e.status, "check");
  assert.ok(e.alternatives.some((a) => a.amount === 341));
});

test("an unusual written price gives way to the usual one", () => {
  const r = page([["wheat", [["17.00", 700, 850]]], ["wheat", [["17.00", 700, 850]]], ["wheat B/s (2)", [["341.00", 700, 860]]]]);
  const e = lines(r, "wheat")[2];
  assert.equal(e.amount, 34); assert.equal(e.status, "check");
  assert.ok(e.alternatives.some((a) => a.amount === 341));
});

test("a large quantity is always checked", () => {
  const e = lines(page([["Soft drinks (50) - 20", []]]), "Soft")[0];
  assert.equal(e.status, "check");
  assert.ok(e.reasons.some((r) => r.includes("large quantity")));
});

test("an unusual written price replaced by the usual one is checked", () => {
  const book = new PriceBook();
  for (let i = 0; i < 3; i++) book.add("Milk", 7);
  const e = lines(page([["Milk", [["7100", 700, 830]]]], { book }), "Milk")[0];
  assert.equal(e.amount, 7); assert.equal(e.status, "check");
  assert.ok(e.alternatives.some((a) => a.amount === 71));
});

test("unsure quantities do not teach prices", () => {
  for (const first of [["Milk (10)", [["410.00", 700, 860]]], ["Milk 11", [["41.00", 700, 860]]]]) {
    const r = page([first, ["Milk", [["4100", 700, 830]]]]);
    assert.equal(lines(r, "Milk")[1].status, "check", first[0]);
  }
});

test("product variants have their own prices", () => {
  const book = new PriceBook();
  book.add("Toothbrush", 8);
  book.add("Toothbrush (kids)", 3);
  assert.equal(book.unitPrice("Toothbrush"), 8);
  assert.equal(book.unitPrice("Toothbrush (kid)"), 3);
  assert.equal(book.unitPrice("Toothbrush (adults)"), null);
  assert.equal(new PriceBook().add("Milk (l)", 4)[0], "milk");
});

test("money far away beats a quantity next to the name", () => {
  const r = page([["Soap", [["2", 620, 660], ["7.00", 1100, 1240]]]]);
  const soap = r.entries.find((e) => e.item === "Soap");
  assert.deepEqual([soap.amount, soap.qty], [7, 2]);
  assert.equal(r.total, 7 + 6 * 5);
  assert.ok(!r.entries.some((e) => e.item === "?"));
});

test("a raised-dot amount gets a second-reading spot", () => {
  const r = page([["Soap", [["7·00", 700, 830]]], ["Rice 9·00", []]]);
  const spot = Object.fromEntries(r.entries.map((e) => [e.item, e.spot]));
  assert.ok(spot.Soap && spot.Rice);
});

test("the amount at the end of the line is its total (nothing multiplied)", () => {
  for (const rows of [
    [["Bread (2)", [["6.00", 700, 830], ["12.00", 900, 1030]]]],
    [["Bread", [["2", 620, 660], ["6.00", 700, 830], ["12.00", 900, 1030]]]],
    [["Bread (2) 6.00", [["12.00", 900, 1030]]]],
  ]) {
    const r = page(rows);
    const bread = r.entries.find((e) => e.item === "Bread");
    assert.deepEqual([bread.amount, bread.qty], [12, 2], JSON.stringify(rows));
    assert.equal(r.total, 12 + 6 * 5);
    assert.ok(!r.entries.some((e) => e.item === "?"));
  }
});

test("an amount joined to the name by a dash", () => {
  const r = page([["Rubber(2)-4.00", []], ["Kivo(1)-1.00", []], ["Biscuits(1)—1.00", []], ["AtsMil0-3.00", []]]);
  const got = Object.fromEntries(r.entries.slice(0, 4).map((e) => [e.item, [e.amount, e.qty]]));
  assert.deepEqual(got, { Rubber: [4, 2], Kivo: [1, 1], Biscuits: [1, 1], AtsMil0: [3, 1] });
});

test("first-row sales, raised marks, final prices and brought forward", () => {
  for (const [name, parts, value] of [
    ["Milk (1 - 7.00", [], 7],
    ["Rice", [["200.00", 750, 920]], 200],
    ["Rice(1)-20000", [], 200],
    ["Milk(1)7.00", [], 7],
    ["Milk(1)-7-00", [], 7],
    ["Milk(1)-7·00", [], 7],
    ["Milk(1)-7oo", [], 7],
    ["Bread (2) 6.00", [["12u", 750, 900]], 12],
    ["Oil (2) 15.00", [["30n0", 750, 900]], 30],
  ]) {
    const r = page([[name, parts], ["B/F 40.00", []]]);
    assert.equal(r.total, 30 + value, name);
    assert.equal(r.entries.length, 7);
    assert.equal(r.specials[0].special, "brought_forward");
  }
  const r = analyse([box("Fri 18/12126", 220, 50, 560, 110)], 2000, 3000,
    { takenAt: new Date(2026, 11, 19) });
  assert.equal(r.date.value, "2026-12-18");
});

test("a bare three-digit amount is asked, not guessed", () => {
  // "480" with no dash: 480.00 or 48.0? In the owner's book a bare "150" was 15.00
  const e = page([["Crate", [["10", 650, 710], ["480", 1500, 1620]]]]).entries[0];
  assert.equal(e.status, "check");
  for (const n of [48, 480]) assert.ok(e.alternatives.some(a => a.amount === n));
});

test("ambiguous zero before squiggle", () => {
  const e = page([["Oil(1)-30u", []]]).entries[0];
  assert.equal(e.status, "check");
  for (const n of [3, 30]) assert.ok(e.alternatives.some(a => a.amount === n));
});
