import assert from "node:assert/strict";
import test from "node:test";
import { analyse } from "../engine.js";

const box = (text, x0, y0, x1, y1) => ({ text, score: 0.95, quad: [[x0, y0], [x1, y0], [x1, y1], [x0, y1]] });
// a made-up page: each row is [name, [[text, x0, x1], ...]] at 100 px steps, plus six ordinary lines
function page(rows) {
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
  return JSON.parse(JSON.stringify(analyse(toks, 2000, 3000, { takenAt: new Date(2026, 11, 19) })));
}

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
