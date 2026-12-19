import { test } from "node:test";
import assert from "node:assert/strict";
import { wholeAmount, csvCell, dayCSV } from "../format.js";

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
