import assert from "node:assert/strict";
import test from "node:test";
import { choose } from "../engine.js";

function readTwice(amountRaw, second) {
  return choose({ item: "Soap", qty: 1, amountRaw, dashBeforeAmount: false, ocrScore: 0.9 }, null, second);
}

test("a sure, clean agreeing reading clears a guessed letter at 0.90", () => {
  const doubt = "amount not written like 7.00 or 700";
  assert.ok(readTwice("S.00", ["5.00", 0.89])[3].includes(doubt));
  const [amount, , status, reasons] = readTwice("S.00", ["5.00", 0.90]);
  assert.equal(amount, 5);
  assert.equal(status, "ok");
  assert.ok(!reasons.includes(doubt));
});

test("malformed second readings keep the doubt", () => {
  for (const s of ["5.", "5.50", "5", "5..00"]) assert.equal(readTwice("S.00", [s, 0.99])[2], "check", s);
});

test("agreeing when the first reader saw no point keeps the doubt", () => {
  assert.equal(readTwice("120", ["12.00", 0.99])[2], "check");
});

test("different readings flag the line and offer both amounts; what was read stays first", () => {
  for (const [confidence, order] of [[0.89, [1, 7]], [0.99, [1, 7]]]) {
    const [amount, alts, status, reasons] = readTwice("1.00", ["7.00", confidence]);
    assert.equal(amount, order[0]);
    assert.deepEqual(alts.map((a) => a.amount).slice(0, 2), order);
    assert.equal(status, "check");
    assert.ok(reasons.includes("two readings differ: 1.00 or 7.00"));
  }
});

test("a second reading the first cannot be is offered, never put first", () => {
  const [amount, alts, status, reasons] = readTwice("2.00", ["4.00", 0.99]);
  assert.equal(amount, 2);
  assert.deepEqual(alts.map((a) => a.amount), [2, 4]);
  assert.equal(status, "check");
  assert.deepEqual(reasons, ["two readings differ: 2.00 or 4.00"]);
});

test("looking again requires money shape and at least 0.70", () => {
  assert.equal(readTwice(null, ["7", 1])[0], null);
  assert.equal(readTwice(null, ["700", 0.69])[0], null);
  assert.deepEqual(readTwice(null, ["700", 0.70]), [
    7, [{ amount: 7, reason: "found by looking again at the line" }], "check",
    ["amount found by looking again: please confirm"], 0.70,
  ]);
});

test("unreadable first amount keeps its warning", () => {
  assert.deepEqual(readTwice("-", ["4.00", 0.875]), [
    4, [{ amount: 4, reason: "second reading" }], "check",
    ["could not read the amount '-'", "second reading: please confirm"], 0.88,
  ]);
});

test("agreeing without a decimal point keeps the doubt", () => {
  const [, alts, status] = readTwice("4100", ["4100", 0.99]);
  assert.equal(status, "check");
  assert.ok(alts.some((a) => a.amount === 4));
});

test("unsure or implausible second readings are ignored", () => {
  for (const [raw, second] of [["2.00", ["4.00", 0.85]], ["2.00", ["601.10", 0.99]], ["1.00", ["7.00", 0.45]], ["3.00", ["73", 0.95]]]) {
    assert.deepEqual(readTwice(raw, second), readTwice(raw, null), `${raw} ${second}`);
  }
});
