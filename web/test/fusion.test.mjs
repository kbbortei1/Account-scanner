import assert from "node:assert/strict";
import test from "node:test";
import { dayCSV } from "../format.js";
import { mergeResults, joinSpread } from "../fusion.js";

// a reading of a page: lines [item, amount, status], one column, 100 px apart; dx/dy = where this photo sits
function reading(lines, { dx = 0, dy = 0, date = { value: "2026-12-18", source: "page" } } = {}) {
  const entries = lines.map(([item, amount, status = "ok"], i) => ({
    id: `c1r${i + 1}`, column: 1, row: i + 1, item, qty: 1, raw_amount: amount == null ? null : `${amount}.00`, amount,
    alternatives: amount == null ? [] : [{ amount, reason: "read as written" }], status, reasons: status === "check" ? ["unsure"] : [],
    confidence: 0.9, bbox: [200 + dx, 300 + i * 100 + dy, 900 + dx, 360 + i * 100 + dy], special: null, spot: [[0, 0], [1, 0], [1, 1], [0, 1]],
  }));
  return { date, entries, specials: [], total: entries.reduce((s, e) => s + (e.amount ?? 0), 0), warnings: [], stats: { lines: entries.length, to_check: 0 } };
}
const byItem = (r, item) => r.entries.find((e) => e.item === item);

test("lines read the same way by both photos stay as they are", () => {
  const m = mergeResults(reading([["Milk", 4], ["Bread", 6]]), reading([["Milk", 4], ["Bread", 6]], { dx: 40 }));
  assert.deepEqual(m.entries.map((e) => [e.item, e.amount, e.status]), [["Milk", 4, "ok"], ["Bread", 6, "ok"]]);
  assert.equal(m.total, 10);
  assert.equal(m.stats.photos, 2);
  assert.ok(m.warnings.some((w) => w.code === "second_photo"));
});

test("photos that disagree: the line is to check and the other amount is offered", () => {
  const m = mergeResults(reading([["Tampico", 1], ["Bread", 6]]), reading([["Tampico", 7], ["Bread", 6]]));
  const t = byItem(m, "Tampico");
  assert.equal(t.status, "check");
  assert.equal(t.amount, 1);                       // the first reading stays until the owner chooses
  assert.equal(t.alternatives[1].amount, 7);
  assert.equal(m.stats.differ, 1);
});

test("agreeing never clears a doubt: both photos misread the same handwriting alike", () => {
  const m = mergeResults(reading([["Bigoo", 14, "ok"]]), reading([["Bigoo", 14, "check"]]));
  assert.equal(byItem(m, "Bigoo").status, "check");
  const m2 = mergeResults(reading([["Bigoo", 14, "check"]]), reading([["Bigoo", 14, "ok"]]));
  assert.equal(byItem(m2, "Bigoo").status, "check");
});

test("a line only the second photo found is added, to check, placed on the first photo", () => {
  const a = reading([["Milk", 4], ["Bread", 6], ["Soap", 5]]);
  a.entries.splice(1, 1);                          // the first photo missed Bread
  const m = mergeResults(a, reading([["Milk", 4], ["Bread", 6], ["Soap", 5]], { dx: 50, dy: -20 }));
  assert.deepEqual(m.entries.map((e) => e.item), ["Milk", "Bread", "Soap"]);
  const b = byItem(m, "Bread");
  assert.equal(b.status, "check");
  assert.equal(b.spot, null);                      // not used for training: its place is estimated
  assert.deepEqual(b.bbox, [200, 400, 900, 460]);  // moved back by the photos' shift
  assert.equal(m.total, 15);
  assert.equal(m.stats.only_second, 1);
});

test("lines the owner corrected, excluded or added are kept", () => {
  const a = reading([["Milk", 4], ["Bread", 6]]);
  a.entries[0].status = "corrected"; a.entries[0].amount = 5;
  a.entries[1].status = "excluded";
  a.entries.push({ id: "added1", column: 0, row: 1, item: "Eggs", qty: 1, amount: 2, raw_amount: null, alternatives: [], status: "added", reasons: [], bbox: null });
  const m = mergeResults(a, reading([["Milk", 9], ["Bread", 6]]));
  assert.deepEqual(m.entries.map((e) => [e.item, e.amount, e.status]), [["Milk", 5, "corrected"], ["Bread", 6, "excluded"], ["Eggs", 2, "added"]]);
  assert.equal(m.total, 7);
});

test("the date comes from the second photo when the first did not find it", () => {
  const a = reading([["Milk", 4]], { date: { value: "2026-12-19", source: "photo" } });
  a.warnings.push({ code: "no_date", severity: "warn", message: "No date found" });
  const m = mergeResults(a, reading([["Milk", 4]]));
  assert.equal(m.date.value, "2026-12-18");
  assert.ok(!m.warnings.some((w) => w.code === "no_date"));
  const d = mergeResults(reading([["Milk", 4]]), reading([["Milk", 4]], { date: { value: "2026-12-17", source: "page" } }));
  assert.equal(d.date.value, "2026-12-18");
  assert.ok(d.warnings.some((w) => w.code === "dates_differ"));
});

test("a line only the first photo has is to check (it may be read twice)", () => {
  const m = mergeResults(reading([["Milk", 41], ["Milk", 41]]), reading([["Milk", 41]]));
  assert.deepEqual(m.entries.map((e) => e.status).sort(), ["check", "ok"]);
  assert.equal(m.stats.only_first, 1);
});

test("a line added by hand is not counted again when the second photo finds it", () => {
  const a = reading([["Milk", 4], ["Soap", 5]]);
  a.entries.push({ id: "added1", column: 0, row: 1, item: "Eggs", qty: 1, amount: 2, raw_amount: null, alternatives: [], status: "added", reasons: [], bbox: null });
  const m = mergeResults(a, reading([["Milk", 4], ["Eggs", 2], ["Soap", 5]]));
  assert.equal(m.total, 11);
  assert.equal(m.entries.filter((e) => e.item === "Eggs").length, 1);
});

test("a third photo lines up the same way", () => {
  const b = reading([["Milk", 4], ["Bread", 6], ["Eggs", 2], ["Soap", 5]]);
  const m2 = mergeResults(reading([["Milk", 4], ["Soap", 5]]), b);
  assert.deepEqual(m2.entries.map((e) => [e.item, e.row]), [["Milk", 1], ["Bread", 2], ["Eggs", 3], ["Soap", 4]]);
  const m3 = mergeResults(m2, b);
  assert.deepEqual(m3.entries.map((e) => e.item), ["Milk", "Bread", "Eggs", "Soap"]);
  assert.equal(m3.stats.only_second, 0);
  assert.equal(m3.stats.photos, 3);
});

test("two pages share a written date, preserve repeated sales and map right crops", () => {
  const left = reading([["Milk",1.5]]);
  const right = reading([["Milk",1.5]], {date:{source:"photo",value:"2026-12-21"}});
  right.warnings.push({code:"no_date"});
  const result = joinSpread(left,right,1150);
  assert.equal(result.date.value,"2026-12-18");
  assert.equal(result.warnings.length,0);
  assert.equal(result.total,3);
  assert.deepEqual(result.entries.map(e=>e.id),["c1r1","c2r1"]);
  assert.equal(result.entries[1].bbox[0],1350);
  assert.equal(result.entries[1].spot[0][0],1150);
  assert.equal(right.entries[0].bbox[0],200);
  const csv = dayCSV(result.date.value,[{result},{result:left}]);
  assert.match(csv,/2026-12-18,2,2,1,Milk/);
  assert.match(csv,/2026-12-18,3,1,1,Milk/);
  assert.match(csv,/TOTAL,,4[.]50/);
});

test("an empty side and conflicting dates are visible", () => {
  const a = reading([]);
  const b = reading([["Juice",4]],{date:{source:"page",value:"2026-12-19"}});
  assert.deepEqual(joinSpread(a,b,1000).warnings.map(w=>w.code),["empty_side","spread_date"]);
  a.date.source="photo";
  assert.equal(joinSpread(a,b,1000).date.value,b.date.value);
});

test("double-check never matches a repeated item across the fold", () => {
  const first = joinSpread(reading([["Milk",5]]),reading([["Milk",7]]),1000);
  const second = joinSpread(reading([]),reading([["Milk",7]]),1200);
  const merged = mergeResults(first,second);
  assert.deepEqual(merged.entries.map(e=>[e.side,e.status]),[["left","check"],["right","ok"]]);
  assert.equal(merged.total,12);
  assert.throws(()=>mergeResults(first,reading([])),/same number/);
});
