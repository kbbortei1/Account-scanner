import { test } from "node:test";
import assert from "node:assert/strict";
import { analyse, choose, parseAmount, formatCedis } from "../engine.js";
import { checkScan, dayCSV, moneyInput } from "../format.js";

test("explicit half cedis survive layout, calculation, review and export", () => {
  const tokens = ["0.50", ".50", "1.50", "12.50", "400", "0.50"].map((v,i) => ({
    text: "Soap (1) -" + v, score: 0.99,
    quad: [[200,300+i*100],[800,300+i*100],[800,370+i*100],[200,370+i*100]]
  }));
  const s = { result: analyse(tokens, 1200, 1600) };
  assert.deepEqual(s.result.entries.map(e => e.amount), [0.5,0.5,1.5,12.5,4,0.5]);
  assert.equal(s.result.total, 19.5);
  assert.equal(checkScan(s).result.total, 19.5);
  assert.match(dayCSV("2026-12-19",[s]), /TOTAL,,19[.]50/);
  assert.equal(formatCedis(0.5), "0.50");
  assert.equal(moneyInput(".50"), 0.5);
});

test("the dot determines whether 50 means pesewas", () => {
  for (const raw of ["0.50", ".50", "0,50", "O.50", "0:50", "050"])
    assert.equal(parseAmount(raw).best.value, 0.5, raw);
  const [amount, choices, status] = choose({amountRaw:"50", qty:1, ocrScore:0.95}, null);
  assert.equal(amount, 50);
  assert.equal(status, "check");
  assert.ok(choices.some(c => c.amount === 0.5));
  assert.equal(parseAmount("50.00").best.value, 50);
});

test("second reader can find 50 pesewas and disagreement stays visible", () => {
  const line = { qty:1, ocrScore:0.98 };
  assert.equal(choose(line, null, [".50",0.99])[0], 0.5);
  const [amount, choices, status, reasons] = choose({...line,amountRaw:"1.50"},null,["1.00",0.99]);
  assert.equal(amount,1.5);
  assert.equal(status,"check");
  assert.ok(choices.some(c => c.amount === 1));
  assert.ok(reasons.some(r => r.includes("1.50 or 1.00")));
});

test("restore omitted half cedis once and preserve manual decisions", () => {
  const line = {raw_amount:"0.50", amount:null, status:"check", reasons:[], alternatives:[]};
  const s = {result:{stats:{}, entries:[line, {...line,status:"excluded"}, {...line,status:"corrected",amount:2}]}};
  assert.equal(checkScan(checkScan(s)).result.total,2.5);
  assert.equal(line.alternatives.length,1);
});
