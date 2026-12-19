import { test } from "node:test";
import assert from "node:assert/strict";
import { possibleStrike } from "../ocr.js";
import { choose, parseFragment, Token } from "../engine.js";
import { checkScan } from "../format.js";

const entry = {bbox:[0,0,400,50], spot:[[290,0],[400,0],[400,50],[290,50]], raw_amount:"4.00"};
function photo(intensity, length) {
  return {getImageData(x, y, w, h) {
    const data = new Uint8Array(4*w*h).fill(220);
    for (let i = 0; i < length; i++)
      data[4 * (w * (25 - y + Math.round((i-320)/20)) + i)+1] = intensity;
    return {data};
  }};
}
test("dark crossing stroke is distinct from a page ruling or a short dash", () => {
  assert.ok(possibleStrike(photo(45,400),entry));
  assert.ok(!possibleStrike(photo(185,400),entry));
  assert.ok(!possibleStrike(photo(45,150),entry));
});

test("suspected cancellation waits for an explicit decision", () => {
  const e = {...entry, amount:4, strike:true, status:"ok", reasons:[], alternatives:[]};
  const scan = {result:{entries:[e],stats:{}}};
  assert.equal(checkScan(checkScan(scan)).result.total,0);
  assert.equal(e.status,"check");
  assert.equal(e.alternatives.length,1);
  e.status = "excluded";
  assert.equal(checkScan(scan).result.total,0);
  Object.assign(e,{amount:4,status:"corrected"});
  assert.equal(checkScan(scan).result.total,4);
});

test("truncated price and an extra 1 give review choices", () => {
  const f = parseFragment(new Token("Fytol(small)-5.",0.95,entry.spot));
  assert.equal(f.amountRaw,"5.");
  const read = amountRaw => choose({amountRaw,qty:1,ocrScore:0.95},null);
  assert.equal(read(f.amountRaw)[0],5);
  assert.equal(read(f.amountRaw)[2],"check");
  assert.ok(read("141.00")[1].some(a=>a.amount===14));
});

test("recover a price at the edge only as a review choice", () => {
  const [amount, choices, status] = choose({tokens:[{text:"Water-",alt:"Water-50.00"}]},null);
  assert.equal(amount,null);
  assert.equal(choices[0].amount,50);
  assert.equal(status,"check");
});
