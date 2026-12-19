// Checks that engine.js gives exactly what the Python pipeline gives.
//
//   python scripts/dump_analysis.py DUMP.json --fuzz 30
//   node web/test/parity.mjs DUMP.json
//
// Page tokens are read from data/cache/ (private, never copied here).
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { analyse, readingSpots } from "../engine.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const dumpPath = process.argv[2];
if (!dumpPath) {
  // also picked up by a bare `node --test`: nothing to compare without a dump
  console.log("parity skipped: usage node web/test/parity.mjs DUMP.json");
  process.exit(0);
}
const { cases } = JSON.parse(readFileSync(dumpPath, "utf-8"));

// Differences between two JSON values, as [path, python, js]; floats within 1e-6.
function diff(py, js, path = "", out = []) {
  if (typeof py === "number" && typeof js === "number") {
    if (!(py === js || Math.abs(py - js) <= 1e-6)) out.push([path, py, js]);
  } else if (Array.isArray(py) && Array.isArray(js)) {
    if (py.length !== js.length) out.push([`${path}.length`, py.length, js.length]);
    for (let i = 0; i < Math.min(py.length, js.length); i++) diff(py[i], js[i], `${path}[${i}]`, out);
  } else if (py && js && typeof py === "object" && typeof js === "object" && !Array.isArray(py) && !Array.isArray(js)) {
    const keys = new Set([...Object.keys(py), ...Object.keys(js)]);
    for (const k of keys) {
      if (!(k in js)) out.push([`${path}.${k}`, py[k], "(missing)"]);
      else if (!(k in py)) out.push([`${path}.${k}`, "(missing)", js[k]]);
      else diff(py[k], js[k], `${path}.${k}`, out);
    }
  } else if (py !== js) {
    out.push([path, py, js]);
  }
  return out;
}

let failed = 0;
for (const c of cases) {
  const tokens = c.file
    ? JSON.parse(readFileSync(join(ROOT, "data", "cache", c.file), "utf-8")).tokens
    : c.tokens;
  const takenAt = c.taken_at ? new Date(c.taken_at) : null;   // naive ISO time = local time
  const got = analyse(tokens, c.w, c.h, { takenAt, book: c.book, second: c.second });
  const d = diff(c.result, JSON.parse(JSON.stringify(got)));
  diff(c.spots, readingSpots(tokens, c.w, c.h), "spots", d);
  if (d.length) {
    failed++;
    console.log(`MISMATCH ${c.name}: ${d.length} difference(s)`);
    for (const [p, a, b] of d.slice(0, 8)) console.log(`  ${p}\n    python: ${JSON.stringify(a)}\n    js:     ${JSON.stringify(b)}`);
  }
}
console.log(`${cases.length - failed}/${cases.length} cases identical`);
process.exit(failed ? 1 : 0);
