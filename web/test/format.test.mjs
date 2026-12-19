import { test } from "node:test";
import assert from "node:assert/strict";
import { checkScan, moneyInput, wholeAmount, csvCell, dayCSV } from "../format.js";

test("typed amounts are whole cedis", () => {
  assert.equal(wholeAmount("125"), 125);
  assert.equal(wholeAmount("125.00"), 125);      // not 12500
  assert.equal(wholeAmount(" 1,250.00 "), 1250);
  assert.equal(wholeAmount("GH₵ 45"), 45);
  assert.equal(wholeAmount("0"), 0);
  for (const bad of ["12.50", "-5", "", "abc", "1,25", "4 5", "12.5.0"]) assert.equal(wholeAmount(bad), null, bad);
});

test("csv cells cannot become spreadsheet formulas", () => {
  assert.equal(csvCell("=SUM(A1)"), "'=SUM(A1)");
  assert.equal(csvCell("+233"), "'+233");
  assert.equal(csvCell("@x"), "'@x");
  assert.equal(csvCell(" -1"), "' -1");
  assert.equal(csvCell("Bigoo Cola"), "Bigoo Cola");
  assert.equal(csvCell('a,"b"'), '"a,""b"""');
  assert.equal(csvCell("a\rb"), '"a\rb"');
  assert.equal(csvCell("48.00"), "48.00");
});

test("day csv adds every page and skips excluded lines", () => {
  const line = (item, amount, status = "ok") => ({ column: 1, row: 1, item, qty: null, amount, status, raw_amount: null, reasons: [] });
  const scans = [
    { result: { entries: [line("Malta", 12), line("x", 99, "excluded")] } },
    { result: { entries: [line("=cmd", 5)] } },
  ];
  const csv = dayCSV("2026-12-18", scans);
  assert.match(csv, /TOTAL,,17\.00/);
  assert.match(csv, /,'=cmd,/);
});

test("automatic readings stay estimates until the owner confirms them", () => {
  const e = { status: "ok", amount: 4, reasons: [] };
  const csv = () => dayCSV("2026-12-19", [{ result: { entries: [e] } }]);
  assert.match(csv(), /auto-read/);
  assert.match(csv(), /TOTAL,,4[.]00,estimate/);
  e.verified = true;
  assert.match(csv(), /TOTAL,,4[.]00,verified/);
  e.status = "check";
  assert.match(csv(), /TOTAL,,4[.]00,estimate/);
});

test("old Balloon misread is held once and offers only the price after the dash", () => {
  const e = { amount: 811001, raw_amount: "Ball001-1.00", status: "check", alternatives: [{amount:811001}], reasons: [] };
  const s = { result: { stats: {}, total: 811451, entries: [e, {amount:450, qty:50, status:"ok"}] } };
  checkScan(checkScan(s));
  assert.equal(s.result.total, 450);
  assert.deepEqual(e.alternatives.map(a => a.amount), [1]);
  assert.equal(e.reasons.length, 1);
  Object.assign(e, {amount:1, status:"corrected"});
  assert.equal(checkScan(s).result.total, 451);
});

test("unconfirmed large amounts stay out even with a misread quantity", () => {
  const e = { amount: 811001, qty:99999, status:"ok", reasons: [], alternatives: [] };
  const s = {result:{stats:{},entries:[e]}};
  assert.equal(checkScan(s).result.total, 0);
  assert.equal(e.status, "check");
  Object.assign(e, {amount:600, status:"corrected"});
  assert.equal(checkScan(s).result.total, 600);
});

test("legacy pesewas count before confirmation and survive export", () => {
  const e = {amount:1, raw_amount:"1.50", status:"ok", reasons:[], alternatives:[]};
  const s = {result:{stats:{},entries:[e]}};
  assert.equal(checkScan(s).result.total, 1.5);
  assert.equal(e.alternatives[0].amount, 1.5);
  Object.assign(e, {amount:moneyInput("1.50"), status:"corrected"});
  assert.equal(checkScan(s).result.total, 1.5);
  assert.match(dayCSV("2026-12-19", [s]), /TOTAL,,1[.]50,verified/);
  assert.equal(moneyInput("1.501"), null);
});
