import test from "node:test";
import assert from "node:assert/strict";
import { enhanceDigits, pageLighting } from "../ocr.js";

test("a shadow over one side can hide inside a bright page average", () => {
  const gray = new Float32Array(80 * 80).fill(210);
  assert.equal(pageLighting(gray, 80, 80), false);
  for (let y = 0; y < 80; y++) gray.fill(100, y * 80, y * 80 + 30);
  assert.equal(pageLighting(gray, 80, 80), true);
});

test("retry increases faint digit contrast without touching padding or other crops", () => {
  const b = new Float32Array(100);
  for (let c = 0; c < 3; c++) b.fill(0.4, 11 + c * 30, 30 + c * 30);
  enhanceDigits(b, 10, 30, 20, 1);
  assert.ok(b[11] - b[10] > 0.4);
  assert.equal(b[30], 0);
  assert.equal(b[9], 0);
  assert.ok(b.every(x => Math.abs(x) <= 1));
});

test("blank or already clear crops stay unchanged", () => {
  for (const value of [0.7, -0.9]) {
    const b = new Float32Array(60).fill(0.8);
    for (let c = 0; c < 3; c++) b[c * 20] = value;
    const original = b.slice();
    enhanceDigits(b, 0, 20, 20, 1);
    assert.deepEqual(b, original);
  }
});
