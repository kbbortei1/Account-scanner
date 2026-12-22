// Post-OCR logic of system_a (amounts, dates, price book, layout, pipeline) for the browser.
// A line-by-line port of the Python package: same rules, same output.
// No imports, no dependencies; works in browsers and in Node.

// ---------------------------------------------------------------- Python helpers

// Characters Python's str.isspace() and re's \s treat as whitespace.
const WS = "\\t\\n\\v\\f\\r\\x1c-\\x1f \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const WS_RUNS = new RegExp(`[${WS}]+`, "g");
const STRIP_RE = new RegExp(`^[${WS}]+|[${WS}]+$`, "g");

// Python str.isdigit(): decimal digits plus superscripts, circled digits, etc.
const DIGIT_EXTRA = [[178, 179], [185, 185], [4969, 4977], [6618, 6618], [8304, 8304], [8308, 8313],
  [8320, 8329], [9312, 9320], [9332, 9340], [9352, 9360], [9450, 9450], [9461, 9469], [9471, 9471],
  [10102, 10110], [10112, 10120], [10122, 10130], [68160, 68163], [69216, 69224], [69714, 69722],
  [127232, 127242]];
const ND = /\p{Nd}/u;
const LETTER = /\p{L}/u;

function isDigit(ch) {
  if (ch >= "0" && ch <= "9") return true;
  if (ND.test(ch)) return true;
  const cp = ch.codePointAt(0);
  return DIGIT_EXTRA.some(([a, b]) => cp >= a && cp <= b);
}
const isAlpha = (ch) => LETTER.test(ch);
const chars = (s) => Array.from(s);               // code points, like iterating a Python str
const cpLen = (s) => chars(s).length;
const countIf = (s, pred) => chars(s).reduce((n, c) => n + (pred(c) ? 1 : 0), 0);
const pyStrip = (s) => s.replace(STRIP_RE, "");
const pySplit = (s) => s.split(WS_RUNS).filter(Boolean);

// int() of a string of digits (Python raises ValueError on superscripts and the like).
function pyInt(s) {
  if (/^[0-9]+$/.test(s)) return Number(s);
  let out = "";
  for (const ch of s) {
    if (ch >= "0" && ch <= "9") { out += ch; continue; }
    if (!ND.test(ch)) throw new Error(`invalid literal for int(): '${s}'`);
    // decimal digits come in runs of ten starting at zero
    let cp = ch.codePointAt(0), k = 0;
    while (ND.test(String.fromCodePoint(cp - 1))) { cp--; k++; }
    out += String(k % 10);
  }
  if (!out) throw new Error(`invalid literal for int(): '${s}'`);
  return Number(out);
}

// round(x): halves go to the even neighbour.
function pyRound(x) {
  const f = Math.floor(x);
  const d = x - f;
  if (d < 0.5) return f;
  if (d > 0.5) return f + 1;
  return f % 2 === 0 ? f : f + 1;
}

// round(x, n): correctly rounded, exact halves go to even.
function pyRoundN(x, n) {
  if (!Number.isFinite(x)) return x;
  const s = x * 2 ** (n + 1);
  if (Number.isInteger(s) && Math.abs(s) % 2 === 1) {       // an exact tie
    const y = x * 10 ** n;
    const f = Math.floor(y);
    return (f % 2 === 0 ? f : f + 1) / 10 ** n;
  }
  return Number(x.toFixed(n));
}

// statistics.median
function median(values) {
  const d = Array.from(values).sort((a, b) => a - b);
  const n = d.length;
  if (n === 0) throw new Error("no median for empty data");
  const i = Math.floor(n / 2);
  return n % 2 === 1 ? d[i] : (d[i - 1] + d[i]) / 2;
}

// math.dist for 2-D points, ported from CPython's vector_norm (correctly rounded).
function dlMul(x, y) {
  const z = x * y;
  const split = (a) => { const c = 134217729 * a; const hi = c - (c - a); return [hi, a - hi]; };
  const [xh, xl] = split(x), [yh, yl] = split(y);
  return [z, ((xh * yh - z) + xh * yl + xl * yh) + xl * yl];
}
function dlFastSum(a, b) {
  const x = a + b;
  const z = x - a;
  return [x, b - z];
}
function frexpExp(x) {
  let e = Math.floor(Math.log2(x)) + 1;
  while (x * 2 ** -e >= 1) e++;
  while (x * 2 ** -e < 0.5) e--;
  return e;
}
function dist(p, q) {
  const vec = [Math.abs(p[0] - q[0]), Math.abs(p[1] - q[1])];
  if (vec.some(Number.isNaN)) return NaN;
  const max = Math.max(vec[0], vec[1]);
  if (max === Infinity || max === 0) return max;
  const scale = 2 ** -frexpExp(max);
  let csum = 1.0, frac1 = 0.0, frac2 = 0.0;
  for (let x of vec) {
    x *= scale;
    const pr = dlMul(x, x);
    const sm = dlFastSum(csum, pr[0]);
    csum = sm[0];
    frac1 += pr[1];
    frac2 += sm[1];
  }
  let h = Math.sqrt(csum - 1.0 + (frac1 + frac2));
  const pr = dlMul(-h, h);
  const sm = dlFastSum(csum, pr[0]);
  csum = sm[0];
  frac1 += pr[1];
  frac2 += sm[1];
  const x = csum - 1.0 + (frac1 + frac2);
  h += x / (2.0 * h);
  return h / scale;
}

// difflib.SequenceMatcher(None, a, b).ratio()
export function similar(a, b) {
  a = chars(a); b = chars(b);
  const la = a.length, lb = b.length;
  const b2j = new Map();
  b.forEach((ch, i) => { if (!b2j.has(ch)) b2j.set(ch, []); b2j.get(ch).push(i); });
  if (lb >= 200) {                                    // autojunk: drop very common characters
    const ntest = Math.floor(lb / 100) + 1;
    for (const [ch, idxs] of [...b2j]) if (idxs.length > ntest) b2j.delete(ch);
  }
  const longest = (alo, ahi, blo, bhi) => {
    let besti = alo, bestj = blo, bestsize = 0;
    let j2len = new Map();
    for (let i = alo; i < ahi; i++) {
      const next = new Map();
      for (const j of b2j.get(a[i]) || []) {
        if (j < blo) continue;
        if (j >= bhi) break;
        const k = (j2len.get(j - 1) || 0) + 1;
        next.set(j, k);
        if (k > bestsize) { besti = i - k + 1; bestj = j - k + 1; bestsize = k; }
      }
      j2len = next;
    }
    // no junk, so only the non-junk extensions apply
    while (besti > alo && bestj > blo && a[besti - 1] === b[bestj - 1]) { besti--; bestj--; bestsize++; }
    while (besti + bestsize < ahi && bestj + bestsize < bhi && a[besti + bestsize] === b[bestj + bestsize]) bestsize++;
    return [besti, bestj, bestsize];
  };
  let matches = 0;
  const queue = [[0, la, 0, lb]];
  while (queue.length) {
    const [alo, ahi, blo, bhi] = queue.pop();
    const [i, j, k] = longest(alo, ahi, blo, bhi);
    if (k) {
      matches += k;
      if (alo < i && blo < j) queue.push([alo, i, blo, j]);
      if (i + k < ahi && j + k < bhi) queue.push([i + k, ahi, j + k, bhi]);
    }
  }
  return la + lb ? 2.0 * matches / (la + lb) : 1.0;
}

// ---------------------------------------------------------------- OCR token

/** One line-fragment of text found on the page. quad: 4 corners (x, y), clockwise from top-left. */
export class Token {
  constructor(text, score, quad, alt = null) {
    this.text = text;
    this.score = score;
    this.quad = quad;
    this.alt = alt;      // the text read a second time (a slightly larger crop), or null
  }
  get x0() { return Math.min(...this.quad.map((p) => p[0])); }
  get x1() { return Math.max(...this.quad.map((p) => p[0])); }
  get y0() { return Math.min(...this.quad.map((p) => p[1])); }
  get y1() { return Math.max(...this.quad.map((p) => p[1])); }
  get cx() { return this.quad.reduce((s, p) => s + p[0], 0) / 4; }
  get cy() { return this.quad.reduce((s, p) => s + p[1], 0) / 4; }
  get height() { const [a, b, c, d] = this.quad; return (dist(a, d) + dist(b, c)) / 2; }
  get width() { const [a, b, c, d] = this.quad; return (dist(a, b) + dist(d, c)) / 2; }
  /** Slope angle (radians) of the text baseline. */
  get angle() {
    const [a, b, c, d] = this.quad;
    return Math.atan2(((b[1] - a[1]) + (c[1] - d[1])) / 2, ((b[0] - a[0]) + (c[0] - d[0])) / 2);
  }
  toJSON() { return this.alt == null ? { text: this.text, score: this.score, quad: this.quad } : { text: this.text, score: this.score, quad: this.quad, alt: this.alt }; }
  static from(t) { return t instanceof Token ? t : new Token(t.text, t.score, t.quad, t.alt ?? null); }
}

// dataclass equality: same text, score and corners
function tokenEq(a, b) {
  if (a === b) return true;
  if (!a || !b || a.text !== b.text || a.score !== b.score || a.quad.length !== b.quad.length) return false;
  return a.quad.every((p, i) => p.length === b.quad[i].length && p.every((v, j) => v === b.quad[i][j]));
}

// ---------------------------------------------------------------- amounts

// Characters OCR confuses with digits, when we already know the text is an amount.
const DIGIT_LOOKALIKE = {
  O: "0", o: "0", D: "0", Q: "0", u: "0", U: "0", v: "0", V: "0",
  c: "0", C: "0", e: "0",
  S: "5", s: "5", $: "5",
  l: "1", I: "1", "|": "1", i: "1", "!": "1", j: "1", J: "1", t: "1",
  Z: "2", z: "2",
  B: "8",
  g: "9", q: "9",
  G: "6", b: "6",
  T: "7", y: "7",
  A: "4",
};
// Handwritten "00" collapses into one squiggle that OCR reads as one of these.
const DOUBLE_ZERO = { w: "00", W: "00", m: "00", n: "00" };
const SEPARATORS = new Set(".:-,·_;'`~");
const has = (obj, k) => Object.prototype.hasOwnProperty.call(obj, k);

export const MAX_DIGITS = 7;

// Handwritten digits this writer's pen makes look alike (the "B / 13" effect).
export const CONFUSABLE = { 1: "7", 7: "1", 5: "6", 6: "5", 3: "8", 8: "3", 4: "9", 9: "4" };

function normalise(raw) {
  const out = [];
  let guessed = false;
  const text = pyStrip(raw).replace(/(?<=\p{Nd})[wWmn]0$/u, "o0").replace(/(?<=[1-9])[uU]$/, "uu");
  for (const ch of text) {
    if (isDigit(ch)) out.push(ch);
    else if (SEPARATORS.has(ch)) out.push(".");
    else if (has(DOUBLE_ZERO, ch)) { out.push(DOUBLE_ZERO[ch]); guessed = true; }
    else if (has(DIGIT_LOOKALIKE, ch)) { out.push(DIGIT_LOOKALIKE[ch]); guessed = true; }
    // anything else (spaces, brackets, stray letters) is dropped
  }
  const s = out.join("").replace(/\.+/g, ".").replace(/^\.+|\.+$/g, "");
  return [s, guessed];
}

/** True if a fragment is (mostly) an amount rather than a word or quantity. */
export function looksLikeAmount(text) {
  const t = pyStrip(text);
  if (!t || t.startsWith("(")) return false;
  if (/^\p{Nd}+[OoUu]{2}$/u.test(t)) return true;
  const realDigits = countIf(t, isDigit);
  if (realDigits === 0) return false;   // "uw" alone is too ambiguous; it needs a real digit like "4W"
  const mapped = countIf(t, (c) => isDigit(c) || SEPARATORS.has(c) || has(DOUBLE_ZERO, c) || has(DIGIT_LOOKALIKE, c));
  // at least half of the letters/digits must be real digits: "40u", "S.00" and "4W"
  // are amounts, but a word like "Bi7oo1" (= "Bigoo (1)") is not
  const alnum = countIf(t, (c) => isDigit(c) || isAlpha(c));
  return mapped / cpLen(t) >= 0.75 && realDigits * 2 >= alnum;
}

const CLEAN_FORMAT = new RegExp(`^[${WS}]*\\p{Nd}{1,6}\\.00[${WS}]*$`, "u");

/** Ranked readings of a handwritten amount, in whole cedis. */
// Preserve an explicit half cedi before normalisation removes leading dots.
export function halfCedi(raw) {
  const m = /^-?([0-9]{0,6}|[Oo])[.,:\u00b7]5[0Oo]$/.exec((raw ?? "").trim());
  return m ? Number(m[1].replace(/[Oo]/, "0")) + 0.5 : null;
}

export function parseAmount(raw) {
  const notes = [];
  const [s, guessed] = normalise(raw);
  const cleanFormat = CLEAN_FORMAT.test(raw);
  const cands = new Map();
  const add = (value, prior, reason) => {
    if (value <= 0 || value > 9999999) return;       // len(str(value)) > MAX_DIGITS
    if (!cands.has(value) || cands.get(value).prior < prior) cands.set(value, { value, prior, reason });
  };
  const reading = (candidates, clean, nts, unusual) => ({
    raw, cleaned: s, candidates, cleanFormat: clean, notes: nts, unusual, best: candidates[0] || null,
  });

  if (/^-?050$/.test(raw.trim())) {
    add(0.5, 0.95, "possible missing dot");
    add(50, 0.15, "whole cedis");
    return reading([...cands.values()], false, ["check the missing dot in 050"], true);
  }
  const half = halfCedi(raw);
  if (half !== null) {
    add(half, 0.95, "read as written");
    return reading([...cands.values()], false, [], false);
  }
  if (!s || !chars(s).some(isDigit)) return reading([], false, ["no digits found"], false);

  if (s.includes(".")) {
    const at = s.indexOf(".");
    const head = s.slice(0, at);
    const tail = s.slice(at + 1).replaceAll(".", "");
    if (!head) {
      notes.push("only the pesewas part is visible");
    } else {
      const value = pyInt(head);
      const t2 = tail.slice(0, 2);
      if (t2 === "00" || t2 === "0" || t2 === "") {
        add(value, cleanFormat ? 0.95 : 0.85, "read as written");
      } else {
        // the book always ends in .00: a "60" or "08" is a misread "00"
        add(value, 0.7, `pesewas read as .${t2}, book always uses .00`);
        notes.push(`unusual pesewas .${t2}`);
      }
      if (tail.length > 2) {
        // e.g. "14.00x2": the book already writes the line total, so it is never multiplied
        notes.push(`extra marks after the amount ('${tail.slice(2)}')`);
      }
    }
  } else {
    const d = s;
    if (d.length >= 3 && d.endsWith("00")) {
      add(pyInt(d.slice(0, -2)), 0.8, "decimal point missing (…00 = .00)");
      add(pyInt(d), 0.25, "whole number written without .00");
      if (d.length >= 4 && d[d.length - 3] === "1") {
        // "4100": the decimal point was read as a 1
        add(pyInt(d.slice(0, -3)), 0.4, "decimal point read as a '1'");
      }
    } else if (d.length >= 3 && d.endsWith("0")) {
      // e.g. "480", "300" squiggle: could be whole cedis
      add(pyInt(d), 0.6, "whole number written without .00");
      add(pyInt(d.slice(0, -1)), 0.3, "last zero may be part of a squiggled .00");
    } else {
      add(pyInt(d), 0.6, "whole number written without .00");
    }
  }

  // a squiggle read as "w"/"n" may be one 0, not two ("30n0" = 30.00)
  if (/^\p{Nd}+0[uU]$/u.test(pyStrip(raw))) {
    add(pyInt(pyStrip(raw).slice(0, -1)), 0.75, "last mark may stand for both zeros");
  }
  if (chars(raw).some((ch) => has(DOUBLE_ZERO, ch))) {
    const single = chars(raw).map((ch) => (has(DOUBLE_ZERO, ch) ? "0" : ch)).join("");
    for (const c of parseAmount(single).candidates) add(c.value, 0.7 * c.prior, "squiggle read as one 0");
  }

  // one-digit swaps of easily confused digits, as low-prior alternatives
  for (const c of [...cands.values()]) {
    const digits = String(c.value);
    for (let i = 0; i < digits.length; i++) {
      const ch = digits[i];
      if (has(CONFUSABLE, ch)) {
        const swapped = Number(digits.slice(0, i) + CONFUSABLE[ch] + digits.slice(i + 1));
        add(swapped, 0.3 * c.prior, `'${ch}' may be a '${CONFUSABLE[ch]}'`);
      }
    }
  }

  if (guessed) notes.push("some marks read as digits");
  const unusual = guessed || (!s.includes(".") && !(s.length >= 3 && s.endsWith("00")));
  const ordered = [...cands.values()].sort((a, b) => b.prior - a.prior);
  return reading(ordered, cleanFormat, notes, unusual);
}

export function formatCedis(value) {
  return value == null ? "" : value.toLocaleString("en-GH", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

// ---------------------------------------------------------------- dates
// Handwritten slashes are often read as '1' ("18/12/26" -> "18112126"), so we try every
// way of splitting the digits and keep the reading closest to when the photo was taken.

const isLeap = (y) => y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const DAYS_BEFORE_MONTH = DAYS_IN_MONTH.map((_, i) => DAYS_IN_MONTH.slice(0, i).reduce((a, b) => a + b, 0));

// A calendar date like Python's datetime.date; ord counts days (date.toordinal()).
function makeDate(y, m, d) {
  if (!(y >= 1 && y <= 9999) || !(m >= 1 && m <= 12)) return null;
  const dim = m === 2 && isLeap(y) ? 29 : DAYS_IN_MONTH[m - 1];
  if (!(d >= 1 && d <= dim)) return null;
  const py = y - 1;
  const ord = py * 365 + Math.floor(py / 4) - Math.floor(py / 100) + Math.floor(py / 400)
    + DAYS_BEFORE_MONTH[m - 1] + (m > 2 && isLeap(y) ? 1 : 0) + d;
  return { y, m, d, ord };
}
const isoDate = (dt) => `${String(dt.y).padStart(4, "0")}-${String(dt.m).padStart(2, "0")}-${String(dt.d).padStart(2, "0")}`;

function dateCandidates(raw) {
  let digits = raw.replace(/[/\\|.\-]/g, "/");
  digits = digits.replace(/[^0-9/]/g, "");
  const out = new Map();

  const tryAdd = (d, m, y) => {
    if (!/^[0-9]+$/.test(d) || !/^[0-9]+$/.test(m) || !/^[0-9]+$/.test(y)) return;   // int() fails
    let yy = Number(y);
    if (y.length === 2) yy += 2000;
    else if (y.length !== 4) return;
    const dt = makeDate(yy, Number(m), Number(d));
    if (dt) out.set(dt.ord, dt);
  };

  const parts = digits.split("/").filter(Boolean);
  if (parts.length === 3) tryAdd(...parts);
  if (parts.length === 2) {
    // one slash seen, the other read as '1': "19/12126" = 19/12/26, "19112/26" = 19/12/26
    const [a, b] = parts;
    for (const ml of [1, 2]) if (b.length > ml + 2 && b[ml] === "1") tryAdd(a, b.slice(0, ml), b.slice(ml + 1));
    for (const dl of [1, 2]) if (a.length > dl + 1 && a[dl] === "1") tryAdd(a.slice(0, dl), a.slice(dl + 1), b);
  }
  const flat = digits.replaceAll("/", "");
  // slashes read as '1': D{1,2} 1 M{1,2} 1 Y{2,4}, or slashes dropped entirely
  for (const dl of [1, 2]) {
    for (const ml of [1, 2]) {
      for (const sep of [0, 1]) {
        const i = dl;
        if (sep && (i >= flat.length || flat[i] !== "1")) continue;
        const j = i + sep + ml;
        const k = j + sep;
        if (sep && (j >= flat.length || flat[j] !== "1")) continue;
        const d = flat.slice(0, dl), m = flat.slice(i + sep, j), y = flat.slice(k);
        if (y.length === 2 || y.length === 4) tryAdd(d, m, y);
      }
    }
  }
  return [...out.values()].sort((a, b) => a.ord - b.ord);
}

function localDate(when) {
  const t = when instanceof Date ? when : new Date(when);
  return makeDate(t.getFullYear(), t.getMonth() + 1, t.getDate());
}

/** texts: OCR fragments from the top of the page, in reading order. takenAt: Date or null. */
function findDateRaw(texts, takenAt) {
  const ref = localDate(takenAt || new Date());
  let best = null;
  for (const raw of texts) {
    if (countIf(raw, isDigit) < 4) continue;
    const cands = dateCandidates(raw);
    if (!cands.length) continue;
    for (const c of cands) {
      let gap = Math.abs(c.ord - ref.ord);
      let source = "page";
      let value = c;
      if (gap > 45) {
        const alt = makeDate(ref.y, c.m, c.d);   // date.replace(year=...) fails on 29 Feb
        if (!alt) continue;
        if (Math.abs(alt.ord - ref.ord) <= 45) {
          value = alt; source = "page (year from photo date)"; gap = Math.abs(alt.ord - ref.ord);
        } else {
          continue;
        }
      }
      const score = gap;
      const others = cands.filter((x) => x.ord !== c.ord && Math.abs(x.ord - ref.ord) <= 400);
      const reading = { value, source, raw, alternatives: others.slice(0, 3) };
      if (best === null || score < best[0]) best = [score, reading];
    }
  }
  if (best) return best[1];
  if (takenAt) return { value: localDate(takenAt), source: "photo", raw: "", alternatives: [] };
  return null;
}

/** The page date: {value: "YYYY-MM-DD", source, raw, alternatives: [...]} or null. */
export function findDate(texts, takenAt = null) {
  const d = findDateRaw(texts, takenAt);
  return d && { value: isoDate(d.value), source: d.source, raw: d.raw, alternatives: d.alternatives.map(isoDate) };
}

// ---------------------------------------------------------------- price book

/** "Bigoo Cola (1)" -> "bigoocola"; "Toothbrush (kids)" -> "toothbrush(kids)": words in
 *  brackets name a different product (a quantity or a misread "(l)" is dropped). */
export function itemKey(name) {
  let s = name.toLowerCase();
  const qual = [...s.matchAll(/\(([^)]*)\)/g)].map((m) => m[1]).join(" ").replace(/[^a-z]+/g, "");
  s = s.replace(/\([^\n]*?\)|\p{Nd}/gu, " ");
  s = s.replace(/[^a-z]+/g, "");
  return s + (cpLen(qual) >= 3 ? `(${qual})` : "");
}

function splitKey(key) {
  const i = key.indexOf("(");
  return i < 0 ? [key, ""] : [key.slice(0, i), key.slice(i + 1).replace(/\)+$/, "")];
}

/** Unit prices (whole cedis) per item. Keep it with toJSON() / PriceBook.fromJSON(). */
export class PriceBook {
  constructor() {
    this.items = new Map();   // key -> {name, prices: [...]}
  }

  match(name) {
    const key = itemKey(name);
    const [base, qual] = splitKey(key);
    if (cpLen(base) < 3) return null;
    if (this.items.has(key)) return key;
    // names alike, and the same product kind: "Toothbrush (kids)" never matches "Toothbrush"
    let best = null, bestScore = -1;
    for (const k of this.items.keys()) {
      const [kb, kq] = splitKey(k);
      if (!!kq !== !!qual || (qual && similar(kq, qual) < 0.8)) continue;
      const s = similar(kb, base);
      if (s > bestScore) { best = k; bestScore = s; }
    }
    return best !== null && bestScore >= 0.8 ? best : null;
  }

  /** drop = [key, price] that add() returned for this line itself: a line is checked
   *  against the other lines, never against its own reading. */
  unitPrice(name, drop = null) {
    const k = this.match(name);
    if (!k) return null;
    const prices = new Map();
    for (const p of this.items.get(k).prices) prices.set(p, (prices.get(p) || 0) + 1);
    if (drop && drop[0] === k && (prices.get(drop[1]) || 0) > 0) prices.set(drop[1], prices.get(drop[1]) - 1);
    for (const [p, c] of [...prices]) if (c <= 0) prices.delete(p);
    if (!prices.size) return null;
    let price = null, n = 0;
    for (const [p, c] of prices) if (c > n) { price = p; n = c; }   // first seen wins ties
    // only trust a price used most of the time: generic names like
    // "Biscuit" cover several products with different prices
    let total = 0;
    for (const c of prices.values()) total += c;
    return n / total >= 0.75 ? price : null;
  }

  /** Returns [key, price] as stored, for unitPrice(name, drop). */
  add(name, unitPrice) {
    const k = this.match(name) || itemKey(name);
    if (cpLen(splitKey(k)[0]) < 3) return null;
    if (!this.items.has(k)) this.items.set(k, { name, prices: [] });
    const rec = this.items.get(k);
    rec.prices = [...rec.prices, pyRoundN(unitPrice, 2)].slice(-30);
    return [k, pyRoundN(unitPrice, 2)];
  }

  toJSON() {
    const out = {};
    for (const k of [...this.items.keys()].sort()) out[k] = { name: this.items.get(k).name, prices: [...this.items.get(k).prices] };
    return out;
  }

  static fromJSON(obj) {
    const pb = new PriceBook();
    const data = typeof obj === "string" ? JSON.parse(obj) : obj || {};
    for (const [k, rec] of Object.entries(data)) pb.items.set(k, { name: rec.name, prices: [...(rec.prices || [])] });
    return pb;
  }

  /** Build a temporary book from confidently-read lines: [[name, qty, amount], ...]. */
  static fromPage(entries) {
    const pb = new PriceBook();
    for (const [name, qty, amount] of entries) pb.add(name, amount / (qty || 1));
    return pb;
  }
}

// ---------------------------------------------------------------- layout
// Group OCR fragments into book lines: `item (qty) amount`, organised in columns.

const QTY_ONLY = new RegExp(`^[\\(\\[{]?[${WS}]*([0-9Iil|]{0,2})[${WS}]*[\\)\\]}lI|]?[${WS}]*-?$`);
const QTY_IN_TEXT = new RegExp(`[\\(\\[{][${WS}]*([0-9Iil|SsOoDd]{1,2})[${WS}]*(?:[\\)\\]}lI|1-]|$)`, "g");
// "(13.00" = "(1) 3.00"; also "(.1300" = "(1) 300": a number ending in 00 is money even
// when the dot was not seen
const QTY_AMOUNT_GLUED = /^[\(\[{][.,:]?([0-9])\)?([0-9]{1,4}(?:[.:\-·,][0-9OoUuWw]{1,2}.*|00))$/;
const BARE_QTY = new RegExp(`[${WS}]([0-9Il|]{1,2})$`);
const ITEM_TAIL = new RegExp(`[${WS}\\-–(]+$`);
const LEAK_PREFIX = new RegExp(`^[^A-Za-z]*[${WS}]+`);
const LEAK_NUMBER = new RegExp(`^\\p{Nd}+[${WS}]*`, "u");
const WORDS = new RegExp(`[^${WS}]+`, "gu");
const SPECIAL_LINES = [["cash at hand", "cash_at_hand"], ["total", "total"], ["balance", "balance"]];

const DIGITISH = { I: "1", i: "1", l: "1", "|": "1", S: "5", s: "5", O: "0", o: "0", D: "0", d: "0" };
const digitish = (s) => chars(s).map((c) => (has(DIGITISH, c) ? DIGITISH[c] : c)).join("");
const isAsciiDigits = (s) => /^[0-9]+$/.test(s);

class Fragment {
  constructor(token) {
    this.token = token;
    this.item = "";
    this.qty = null;
    this.qtySeen = false;
    this.qtyGuess = false;       // a bare "10"/"11" taken as "(1)": the quantity may really be 10
    this.amountRaw = null;
    this.dashBeforeAmount = false;
  }
  get kind() {
    if (countIf(this.item, isAlpha) >= 2) return "item";
    if (this.amountRaw) return "amount";
    if (this.qtySeen) return "qty";
    return "noise";
  }
}

/** The part of a token covering characters [a, b), by linear interpolation along its box. */
function subToken(tok, a, b, text) {
  const n = Math.max(1, cpLen(tok.text));
  const [p0, p1, p2, p3] = tok.quad;
  const lerp = (p, q, f) => [p[0] + (q[0] - p[0]) * f, p[1] + (q[1] - p[1]) * f];
  const fa = a / n, fb = b / n;
  return new Token(text, tok.score, [lerp(p0, p1, fa), lerp(p0, p1, fb), lerp(p3, p2, fb), lerp(p3, p2, fa)]);
}

/** An amount followed by more words means the OCR joined two columns. */
export function splitAcrossColumns(tokIn) {
  const tok = Token.from(tokIn);
  const text = tok.text;
  const cp = (i) => cpLen(text.slice(0, i));          // string index -> Python index
  const words = [...text.matchAll(WORDS)].map((m) => ({ word: m[0], start: m.index, end: m.index + m[0].length }));
  for (let i = 0; i < words.length - 1; i++) {
    const w = words[i].word;
    const after = words.slice(i + 1).map((x) => x.word).join(" ");
    if (i > 0 && looksLikeAmount(w.replace(/^-+/, "")) && digitish(w).replaceAll(":", ".").includes(".")
        && countIf(after, isAlpha) >= 3) {
      const cut = words[i].end;
      const nxt = words[i + 1].start;
      return [subToken(tok, 0, cp(cut), text.slice(0, cut)),
        ...splitAcrossColumns(subToken(tok, cp(nxt), cpLen(text), text.slice(nxt)))];
    }
  }
  return [tok];
}

const GLUED_WORD_AMOUNT = /(?<=[A-Za-z]{3})(?=[0-9]{1,4}[.:,\-][0-9OoUuWw]{1,2}$)/;
const GLUED_DASH_AMOUNT = /([A-Za-z)\]][0-9]?)[-?][ \t]*([0-9]{1,4}(?:[.:\-,][0-9OoUuWw]{1,2}|00|[OoUu]{1,2}|[wWmn]0?)|[0-9]{3,4})$/;

function parseFragmentRaw(tok) {
  let text = pyStrip(tok.text.replaceAll("（", "(").replaceAll("）", ")"));
  text = asciiOf(text);
  // A torn-off decimal suffix can leave "Frytol(small)-5." attached to the item.
  text = text.replace(/([A-Za-z)\]])[-\u2013\u2014](\d{1,4}\.)$/, "$1 -$2");
  text = text.replace(/([A-Za-z)\]])[-\u2013](?=[.,]50$)/, "$1 -");
  // "Rubber(2)-4.00", "Biscuits(1)—1.00": an amount joined to the name by a dash, no space
  // OCR can merge a name, digits from a quantity, and the price ("Ball001-1.00").
  text = text.replace(/([A-Za-z][0-9]{2,})[-\u2013\u2014](?=[0-9]{1,6}[.,:][0-9Oo]{1,2}$)/, "$1 -");
  text = text.replace(GLUED_DASH_AMOUNT, "$1 -$2").replace(/([)\]}])(?=\p{Nd})/gu, "$1 ");
  // a word run into the amount: "Propa Coil10.00" is "Propa Coil" and 10.00, not 1110
  text = text.replace(GLUED_WORD_AMOUNT, " ");
  const frag = new Fragment(tok);
  let words = pySplit(text);

  if (words.length) {
    const last = words[words.length - 1];
    const glued = QTY_AMOUNT_GLUED.exec(last);
    if (glued) {                                      // "(13.00" = "(1) 3.00"
      frag.qty = Number(glued[1]); frag.qtySeen = true;
      frag.amountRaw = glued[2];
      words = words.slice(0, -1);
    } else {
      const stripped = last.replace(/^[-–]+/, "");
      if (looksLikeAmount(stripped) && !(words.length > 1 && QTY_ONLY.test(last) && last.includes("("))) {
        frag.amountRaw = stripped;
        frag.dashBeforeAmount = stripped !== last
          || (words.length > 1 && (words[words.length - 2].endsWith("-") || words[words.length - 2].endsWith("–")));
        words = words.slice(0, -1);
        if (words.length && (words[words.length - 1] === "-" || words[words.length - 1] === "–")) words = words.slice(0, -1);
      }
    }
  }

  let rest = words.join(" ");
  let m = null;
  for (const x of rest.matchAll(QTY_IN_TEXT)) m = x;
  if (m) {
    frag.qtySeen = true;
    let g = m[1];
    if (g.length === 2 && "lI|".includes(g[1])) g = g[0];   // "(1l": the closing bracket read as an l
    const digits = digitish(g).replace(/\P{Nd}/gu, "");
    if (digits && frag.qty === null) frag.qty = pyInt(digits);
    rest = pyStrip(rest.slice(0, m.index) + rest.slice(m.index + m[0].length));
  } else if (QTY_ONLY.test(rest) && /[()[\]]/.test(rest)) {
    frag.qtySeen = true;
    const digits = digitish(rest).replace(/\P{Nd}/gu, "");
    if (digits && frag.qty === null) frag.qty = pyInt(digits);
    rest = "";
  } else {
    // "Bigo0 orange 10 4.00": a bare 1-2 digit number before the amount is "(1)"
    const tail = BARE_QTY.exec(rest);
    if (tail && frag.amountRaw) {
      const w = digitish(tail[1]);
      if (isAsciiDigits(w)) {
        frag.qtySeen = true;
        frag.qty = w.length === 2 && "01".includes(w[1]) ? Number(w[0]) : Number(w);
        frag.qtyGuess = w.length === 2 && "01".includes(w[1]);
        rest = rest.slice(0, tail.index);
      }
    }
  }
  if (/[a-zA-Z]|^[0-9]{3,}00$/.test(frag.amountRaw || "")) frag.dashBeforeAmount = false;
  frag.item = pyStrip(rest.replace(ITEM_TAIL, ""));
  return frag;
}

/** Split one OCR fragment into item words, quantity and amount. */
export function parseFragment(tok) {
  const f = parseFragmentRaw(Token.from(tok));
  return { token: f.token, item: f.item, qty: f.qty, qtySeen: f.qtySeen, amountRaw: f.amountRaw,
    dashBeforeAmount: f.dashBeforeAmount, kind: f.kind };
}

/** One book line, before amounts are interpreted. */
export class Line {
  constructor(item, qty, amountRaw, dashBeforeAmount, tokens, amountToken,
    { column = 0, row = 0, special = null, orphan = false } = {}) {
    this.item = item;
    this.qty = qty;
    this.amountRaw = amountRaw;
    this.dashBeforeAmount = dashBeforeAmount;
    this.tokens = tokens.map(Token.from);
    this.amountToken = amountToken ? Token.from(amountToken) : null;
    this.column = column;
    this.row = row;
    this.special = special;     // e.g. "cash_at_hand"
    this.amountQuad = null;
    this.lookQuad = null;
    this.orphan = orphan;       // amount with no item name next to it
    this.qtyGuess = false;      // quantity taken as 1 from a bare "10"/"11" (may be 10)
  }
  get bbox() {
    const toks = this.amountToken ? [...this.tokens, this.amountToken] : this.tokens;
    return [Math.trunc(Math.min(...toks.map((t) => t.x0))), Math.trunc(Math.min(...toks.map((t) => t.y0))),
      Math.trunc(Math.max(...toks.map((t) => t.x1))), Math.trunc(Math.max(...toks.map((t) => t.y1)))];
  }
  get ocrScore() {
    if (this.amountToken !== null) return this.amountToken.score;
    return Math.min(...this.tokens.map((t) => t.score));
  }
}

class Geometry {
  constructor(tokens) {
    const long = tokens.filter((t) => t.width > 2.5 * t.height && t.score > 0.6 && Math.abs(t.angle) < 0.6);
    this.anchors = long.map((t) => [t.cx, t.cy, t.angle]);
    this.globalAngle = this.anchors.length ? median(this.anchors.map((a) => a[2])) : 0.0;
    const hs = tokens.filter((t) => t.score > 0.6).map((t) => t.height);
    this.h = hs.length ? median(hs) : 40.0;
  }
  angleAt(x, y) {
    if (this.anchors.length < 3) return this.globalAngle;
    const d2 = (a) => (a[0] - x) ** 2 + (a[1] - y) ** 2;
    const near = [...this.anchors].sort((a, b) => d2(a) - d2(b)).slice(0, 7);
    return median(near.map((a) => a[2]));
  }
  /** Vertical distance of b from the text line running through a (pixels). */
  rowOffset(a, b) {
    const ang = this.angleAt((a.cx + b.cx) / 2, (a.cy + b.cy) / 2);
    return b.cy - (a.cy + Math.tan(ang) * (b.cx - a.cx));
  }
  rowKey(t, xRef) {
    const ang = this.angleAt(t.cx, t.cy);
    return t.cy + Math.tan(ang) * (xRef - t.cx);
  }
}

const SQUIGGLE_TAIL = / ([uUwWmMnNoO0]{1,3})$/;  // whitespace already collapsed
const MONEY_RAW = new RegExp(`(?:[.:\\-·,][${WS}]*[0-9OoUuWw]{1,2}|00|[0-9](?:[wWmn]0?|[OoUu]{1,2})|^[0-9]{3,4})[${WS}]*$`);
const isMoney = (raw) => MONEY_RAW.test(raw || "");

function quadList(q) {
  return q.map(([x, y]) => [pyRoundN(x, 1), pyRoundN(y, 1)]);
}

// Full-width brackets made normal, raised dots made periods, other non-ASCII marks made "?"; one character per code point.
const asciiOf = (s) => chars(s.replaceAll("·", ".").replaceAll("（", "(").replaceAll("）", ")")).map((c) => (c.codePointAt(0) < 128 ? c : "?")).join("");

function amountQuad(line) {
  const { amountRaw: raw, amountToken: t } = line;
  if (raw === null) return null;
  if (t && pyStrip(asciiOf(t.text)).replace(/^[-?]+/, "") === raw) return quadList(t.quad);
  const tokens = [...line.tokens].reverse();
  if (t) tokens.unshift(t);
  for (const tok of tokens) {
    const text = asciiOf(tok.text);          // match the parser’s normalisation
    const i = text.lastIndexOf(raw);         // all ASCII now: index = character count
    if (i < 0) continue;
    // one character of margin each side: handwriting is not evenly spaced,
    // and a cut-off first digit ("10.00" seen as "0.00") is worse than a stray mark
    return quadList(subToken(tok, Math.max(0, i - 1), Math.min(cpLen(tok.text), i + cpLen(raw) + 1), raw).quad);
  }
  return null;
}

function lookQuad(line, lookFrom, geo, edges, width, height) {
  const h = geo.h;
  const last = line.tokens.reduce((a, b) => b.x1 > a.x1 ? b : a);
  const xs = lookFrom ?? (last.x1 + 0.1 * h);
  const edge = edges.find((e) => e > last.x0 + 2 * h);
  const xe = Math.min(xs + 7 * h, edge === undefined ? width : edge - 0.1 * h, width);
  if (xe - xs < 2 * h) return null;
  const slope = Math.tan(geo.angleAt(last.cx, last.cy));
  const yAt = (x) => last.cy + slope * (x - last.cx);
  const top = 0.8 * h, bot = 0.7 * h;
  const q = [[xs, yAt(xs) - top], [xe, yAt(xe) - top], [xe, yAt(xe) + bot], [xs, yAt(xs) + bot]];
  return quadList(q.map(([x, y]) => [Math.min(Math.max(x, 0), width), Math.min(Math.max(y, 0), height)]));
}

/** Left edges of the written columns: where many item names start. */
function columnEdges(xs, width) {
  const groups = [];
  for (const x of [...xs].sort((a, b) => a - b)) {
    const g = groups[groups.length - 1];
    if (g && x - g[g.length - 1] < 0.05 * width) g.push(x);
    else groups.push([x]);
  }
  // a real column has many names starting there; a few strays do not make a column
  const big = groups.reduce((m, g) => Math.max(m, g.length), 0);
  const edges = groups.filter((g) => g.length >= Math.max(4, 0.25 * big)).map((g) => Math.min(...g));
  return edges.length ? edges : [0.0];
}

function columnAt(x, edges, width) {
  let col = 0;
  edges.forEach((e, i) => { if (x >= e - 0.03 * width) col = i; });
  return col + 1;
}

function assignColumns(lines, geo, width) {
  const edges = columnEdges(lines.filter((l) => !l.orphan).map((l) => l.tokens[0].x0), width);
  for (const l of lines) l.column = columnAt(l.tokens[0].x0, edges, width);
  for (const c of new Set(lines.map((l) => l.column))) {
    const colLines = lines.filter((l) => l.column === c);
    const xRef = median(colLines.map((l) => l.tokens[0].x0));
    const keys = new Map(colLines.map((l) => [l, geo.rowKey(l.tokens[0], xRef)]));
    colLines.sort((a, b) => keys.get(a) - keys.get(b));
    colLines.forEach((l, i) => { l.row = i + 1; });
  }
}

/** Lines of the page: {lines, dateTexts, ignored, angleDeg}. */
const DATE_SHAPE = /^\s*(?:[A-Za-z]+\s+)?\p{Nd}{1,2}\s*([/.\-])\s*\p{Nd}{1,2}\s*\1\s*\p{Nd}{2,4}\s*$/u;

export function buildLayout(tokensIn, width, height) {
  const tokens = tokensIn.map(Token.from).filter((t) => t.score >= 0.3 && pyStrip(t.text));
  const geo = new Geometry(tokens);
  const h = geo.h;
  const ignored = [];

  // --- date: digit-heavy fragment near the top
  const dateTexts = [];
  let rest = [];
  for (const t of [...tokens].sort((a, b) => a.y0 - b.y0)) {
    const digits = countIf(t.text, isDigit);
    // "18/12/26", or a date with a weekday in front ("Wed 16/12/26")
    const mostlyDigits = digits / Math.max(1, cpLen(t.text.replaceAll(" ", ""))) > 0.7;
    if (t.y0 < 0.12 * height && digits >= 4 &&
        (DATE_SHAPE.test(t.text) || (digits >= 5 &&
         (/\p{Nd}\s*\/\s*\p{Nd}/u.test(t.text) || (mostlyDigits && !isMoney(t.text)))))) {
      dateTexts.push(t.text);
    } else {
      rest.push(t);
    }
  }

  // --- facing page leaking in at the left/right edge
  const frags = [];
  rest = rest.flatMap(splitAcrossColumns);
  for (const t of rest) {
    if (t.x1 < 0.045 * width || t.x0 > 0.985 * width) { ignored.push(t); continue; }
    const f = parseFragmentRaw(t);
    if (t.x0 < 0.015 * width && f.kind === "item") {
      // "1000 U fresh (1)": strip the neighbour page's amount glued to our item
      f.item = f.item.replace(LEAK_PREFIX, "");
      f.item = f.item.replace(LEAK_NUMBER, "");
    }
    if (f.kind === "noise") { ignored.push(t); continue; }
    frags.push(f);
  }

  const items = frags.filter((f) => f.kind === "item").sort((a, b) => a.token.x0 - b.token.x0);
  let amounts = frags.filter((f) => f.kind === "amount");
  const qtys = frags.filter((f) => f.kind === "qty");

  const edges = columnEdges(items.map((f) => f.token.x0), width);
  const colOf = (t) => columnAt(t.x0, edges, width);

  // amounts left of the first column (no name beside them) belong to the facing page
  const firstEdge = edges.length ? edges[0] : 0;
  const keep = [];
  for (const a of amounts) {
    if (a.token.x0 < firstEdge + 0.5 * h) ignored.push(a.token);   // left of where the names start
    else keep.push(a);
  }
  amounts = keep;

  // --- merge item fragments that continue the same name ("Voltic" + "m/s() 5.00")
  const merged = [];
  const used = new Set();
  for (const f of items) {
    if (used.has(f)) continue;
    const line = { frags: [f], item: f.item, qty: f.qty, qtyGuess: f.qtyGuess, amountRaw: f.amountRaw,
      dash: f.dashBeforeAmount, amountToken: f.amountRaw ? f.token : null };
    used.add(f);
    let cur = f;
    while (line.amountRaw === null) {
      let nxt = null;
      for (const g of items) {
        if (used.has(g)) continue;
        const gap = g.token.x0 - cur.token.x1;
        if (colOf(g.token) !== colOf(f.token)) continue;
        if (-0.5 * h < gap && gap < 2.5 * h && Math.abs(geo.rowOffset(cur.token, g.token)) < 0.5 * h) {
          if (nxt === null || g.token.x0 < nxt.token.x0) nxt = g;
        }
      }
      if (nxt === null) break;
      used.add(nxt);
      line.frags.push(nxt);
      line.item = pyStrip(`${line.item} ${nxt.item}`);
      if (nxt.qty !== null) { line.qty = nxt.qty; line.qtyGuess = nxt.qtyGuess; }
      if (nxt.amountRaw) { line.amountRaw = nxt.amountRaw; line.dash = nxt.dashBeforeAmount; line.amountToken = nxt.token; }
      cur = nxt;
    }
    merged.push(line);
  }

  // --- attach separate amount fragments to the item on the same row, to the left
  // A name ending in a lone digit ("envelope 4") has a weak amount: a money-shaped
  // amount ("1:00") on the same row is a better one (".00 means it is money").
  const pairs = [];
  merged.forEach((line, li) => {
    const weak = line.amountRaw !== null && !isMoney(line.amountRaw)
      && cpLen(line.amountRaw) <= 2 && line.amountToken === line.frags[line.frags.length - 1].token;
    if (line.amountRaw !== null && !weak) return;
    const last = line.frags[line.frags.length - 1].token;
    const first = line.frags[0].token;
    amounts.forEach((a, ai) => {
      const gap = a.token.x0 - last.x1;
      // the column check below keeps amounts from pairing across columns, so the
      // gap can be wide (some books rule the amount column far from the names)
      if (a.token.x0 <= first.x0 + 0.5 * h || gap > 0.7 * width || gap < -1.5 * h) return;
      if (colOf(a.token) !== colOf(first)) return;
      if (weak && (gap < -0.75 * h || !isMoney(a.amountRaw))) return;
      const dy = geo.rowOffset(last, a.token);
      if (Math.abs(dy) > 0.75 * h) return;
      // money-shaped amounts ("7.00", "400") always win over a lone number nearer
      // the name, which is usually a misread quantity ("(1)" read as "1" or "10")
      const money = isMoney(a.amountRaw);
      pairs.push([money ? 0 : 1, Math.max(gap, 0) + 4 * Math.abs(dy), li, ai]);
    });
  });
  pairs.sort((p, q) => p[0] - q[0] || p[1] - q[1] || p[2] - q[2] || p[3] - q[3]);
  const takenLines = new Set(), takenAmounts = new Set();
  for (const [, , li, ai] of pairs) {
    if (takenLines.has(li) || takenAmounts.has(ai)) continue;
    takenLines.add(li);
    takenAmounts.add(ai);
    const a = amounts[ai];
    const line = merged[li];
    if (line.amountRaw !== null && line.qty === null) {
      // the weak number was the quantity: "Milk 11" + "41.00" is (1) and 41.00
      const w = line.amountRaw.replace(/\D/g, "");
      if (w) {
        line.qty = w.length === 2 && "01".includes(w[1]) ? Number(w[0]) : Number(w);
        line.qtyGuess = w.length === 2 && "01".includes(w[1]);
      }
    }
    line.amountRaw = a.amountRaw; line.dash = a.dashBeforeAmount; line.amountToken = a.token;
    if (a.qty !== null && line.qty === null) { line.qty = a.qty; line.qtyGuess = a.qtyGuess; }
  }

  // --- the amount at the end of the row is the line's total. The book always writes
  // what the customer paid last ("Bread (2) 6.00 ... 12.00" is 12.00): nothing is multiplied.
  for (const line of merged) {
    const at = line.amountToken;
    if (at === null) continue;
    const first = line.frags[0].token;
    let end = null;
    amounts.forEach((a, ai) => {
      if (takenAmounts.has(ai) || a.token === at || !isMoney(a.amountRaw)) return;
      if (a.token.x0 < at.x1 - 0.25 * h || a.token.x0 - at.x1 > 0.7 * width) return;
      if (colOf(a.token) !== colOf(first) || Math.abs(geo.rowOffset(at, a.token)) > 0.5 * h) return;
      if (end === null || a.token.x0 > amounts[end].token.x0) end = ai;
    });
    if (end !== null) {
      takenAmounts.add(end);
      const a = amounts[end];
      line.amountRaw = a.amountRaw; line.dash = a.dashBeforeAmount; line.amountToken = a.token;
    }
  }

  // --- numbers left between a name and its amount: a lone short one is the quantity,
  // a money-shaped one is the price of one (shown in some books); neither is added again
  amounts.forEach((a, ai) => {
    if (takenAmounts.has(ai)) return;
    const money = isMoney(a.amountRaw);
    if (!money && cpLen(pyStrip(a.amountRaw || "")) > 2) return;
    for (const line of merged) {
      const at = line.amountToken, last = line.frags[line.frags.length - 1].token;
      if (at === null || at === last || a.token === at) continue;
      if (!(last.x1 - 0.5 * h < a.token.cx && a.token.cx < at.x0 + 0.5 * h)) continue;
      if (Math.abs(geo.rowOffset(last, a.token)) > 0.75 * h || Math.abs(geo.rowOffset(at, a.token)) > 0.75 * h) continue;
      takenAmounts.add(ai);
      if (money) break;
      const digits = [...(a.amountRaw || "")].filter((c) => ND.test(c)).join("");   // Python \D
      if (line.qty === null && digits && pyInt(digits) > 0 && pyInt(digits) <= 20) {
        line.qty = digits === "10" ? 1 : pyInt(digits);   // "(1)" is often read as "10"
        line.qtyGuess = digits === "10";
      }
      break;
    }
  });

  // --- attach stray quantity fragments "(1)" sitting between a name and its amount
  for (const q of qtys) {
    let best = null, bestCost = null;
    for (const line of merged) {
      const last = line.frags[line.frags.length - 1].token;
      const right = line.amountToken !== null && line.amountToken !== last ? line.amountToken.x0 : last.x1 + 0.3 * width;
      if (!(last.x0 < q.token.cx && q.token.cx < right + h)) continue;
      const dy = Math.abs(geo.rowOffset(last, q.token));
      if (dy > 0.75 * h) continue;
      const cost = dy + 0.1 * Math.abs(q.token.x0 - last.x1);
      if (bestCost === null || cost < bestCost) { best = line; bestCost = cost; }
    }
    if (best !== null) {
      if (best.qty === null) { best.qty = q.qty; best.qtyGuess = q.qtyGuess; }
      best.frags.push(q);
    } else {
      ignored.push(q.token);
    }
  }

  const lines = [];
  for (const line of merged) {
    const toks = line.frags.map((f) => f.token);
    const amountTok = line.amountToken !== null && !toks.some((t) => tokenEq(t, line.amountToken)) ? line.amountToken : null;
    let name = pyStrip(line.item.replace(WS_RUNS, " "));
    let lookFrom = null;
    if (line.amountRaw === null) {
      const m = SQUIGGLE_TAIL.exec(name);
      if (m && cpLen(name) - cpLen(m[0]) >= 3) {
        name = pyStrip(name.slice(0, m.index));
        const last = toks[toks.length - 1];
        lookFrom = last.x0 + (last.x1 - last.x0) * (1 - cpLen(m[1]) / Math.max(1, cpLen(last.text)));
      }
    }
    let special = null;
    const low = name.toLowerCase().replace(/[^a-z ]/g, "");
    for (const [key, tag] of SPECIAL_LINES) {
      if (low.includes(key) || (key === "cash at hand" && low.startsWith("cash at"))) special = tag;
    }
    if (/^b\s*\/\s*f$/i.test(name)) special = "brought_forward";
    const ln = new Line(name, line.qty, line.amountRaw, line.dash, toks, amountTok, { special });
    ln.priceSource = line.amountToken;
    ln.qtyGuess = line.qtyGuess;
    if (ln.amountRaw !== null) ln.amountQuad = amountQuad(ln);
    else if (!special) ln.lookQuad = lookQuad(ln, lookFrom, geo, edges, width, height);
    lines.push(ln);
  }

  amounts.forEach((a, ai) => {
    if (takenAmounts.has(ai)) return;
    if (!isMoney(a.amountRaw) && cpLen(pyStrip(a.amountRaw || "")) <= 2) {
      ignored.push(a.token);     // a lone "7" with no name and no .00 is not money
      return;
    }
    const ln = new Line("", a.qty, a.amountRaw, a.dashBeforeAmount, [a.token], null, { orphan: true });
    ln.priceSource = a.token;
    ln.amountQuad = amountQuad(ln);
    lines.push(ln);
  });

  assignColumns(lines, geo, width);
  return { lines, dateTexts, ignored, angleDeg: geo.globalAngle * (180.0 / Math.PI) };
}

// ---------------------------------------------------------------- pipeline

export const MIN_UNIT_PRICE = 0.25;  // cheapest thing in the shop (e.g. 2 toffees for 1.00 = 0.50)
export const MAX_UNIT_PRICE = 60;    // a single item above this is unusual for this shop: flag, don't forbid

const candEq = (a, b) => a.value === b.value && a.prior === b.prior && a.reason === b.reason;

const CLEAN_SECOND = /^[0-9]{1,6}\.00$/;
// A differing second reading counts (flags the line) only if it is one of the ways the first
// reading can be read (a 1 that may be a 7) and fairly sure, or a clean "12.00" and very sure.
// Anything else ("73", "601.10") is the amount reader being unsure, and is ignored.
const DIFFER_MIN = 0.50, DIFFER_SURE = 0.90;
const STRICT_MONEY = /^[0-9]{1,4}(\.(?:00|50)|00)$/;
// confidences are the reader's least sure character: the whole amount is only as sure as that
// LEAD_MIN above 1 = the amount reader never puts its value first, it only flags (see pipeline.py)
const AGREE_MIN = 0.90, LEAD_MIN = 1.01, LEAD_PRIOR = 0.2, LOOK_MIN = 0.70;
const moneyShaped = (text) => halfCedi(text) !== null || /^-?\p{Nd}{1,4}(?:\.\p{Nd}{2}|00)$/u.test(text);

function secondValue(second) {
  if (!second?.length) return [null, 0];
  return [parseAmount(second[0]).best?.value ?? null, second[1]];
}

/** The line's amount as the second reading of its text gives it (read twice), or null. */
function readAgain(line) {
  const t = line.priceSource ?? line.amountToken;
  if (!t || t.alt == null) return null;
  const f = parseFragmentRaw(new Token(t.alt, t.score, t.quad));
  const r = f.amountRaw ? parseAmount(f.amountRaw) : null;
  return r !== null && r.best ? r.best.value : null;
}

/** Pick the amount for one line: [amount, alternatives, status, reasons, confidence]. */
export function choose(line, book, second = null, own = null, saved = null) {
  let [sval, sconf] = secondValue(second);
  if (!line.amountRaw && sval && moneyShaped(second[0]) && sconf >= LOOK_MIN) {
    return [sval, [{ amount: sval, reason: "found by looking again at the line" }], "check",
      ["amount found by looking again: please confirm"], pyRoundN(sconf, 2)];
  }
  if (!line.amountRaw) {
    // A wider crop can recover the price at the page edge. Offer it for
    // confirmation without counting money possibly belonging to another column.
    const last = line.tokens?.at(-1);
    const tail = /[-\u2013\u2014]\s*(\d{1,4}\.(?:00|50))$/.exec(last?.alt?.trim() || "");
    if (tail && /[-\u2013\u2014]\s*\d*\.?$/.test(last.text.trim()) && Number(tail[1]) > 0)
      return [null, [{amount:Number(tail[1]), reason:"wider photo crop"}], "check",
        ["Possible price at the edge. Check the photo before including it."], 0];
    return [null, [], "check", ["no amount found on this line"], 0.0];
  }
  const reading = parseAmount(line.amountRaw);
  let cands = [...reading.candidates];
  const reasons = [...reading.notes];
  if (!cands.length) {
    const reason = `could not read the amount '${line.amountRaw}'`;
    if (sval && sconf >= LOOK_MIN) {
      return [sval, [{ amount: sval, reason: "second reading" }], "check",
        [reason, "second reading: please confirm"], pyRoundN(sconf, 2)];
    }
    return [null, [], "check", [reason], 0.0];
  }

  // "- 200", "- 10": a dash before a number without decimals means whole cedis
  const dashWhole = line.dashBeforeAmount && !reading.cleaned.includes(".");
  if (dashWhole) {
    cands = cands.map((c) => (c.reason.startsWith("whole number")
      ? { value: c.value, prior: 0.9, reason: "written as whole cedis after a dash" } : c));
  }

  const qty = line.qty || 1;
  let expected = null;
  if (line.item) {
    // what the owner confirmed on saved pages comes first, whatever this page says;
    // then the other lines of this page (never this line itself). A quantity of 10 or
    // more is mostly a misread "(1)" ("11"), so this page's price is not used for it.
    let unit = saved != null ? saved.unitPrice(line.item) : null;
    if (unit) expected = pyRoundN(unit * qty, 2);
    else if (book != null && qty < 10) {
      unit = book.unitPrice(line.item, own);
      if (unit) expected = pyRoundN(unit * qty, 2);
    }
  }
  if (expected != null && expected <= 0) expected = null;   // never "usually 0.00"

  const scored = [];
  for (const c of cands) {
    let s = c.prior;
    const unit = c.value / qty;
    if (unit < MIN_UNIT_PRICE) s *= 0.05;   // e.g. "Soft drinks (50) 2.00" = 4 pesewas each: impossible
    if (unit > MAX_UNIT_PRICE) s *= 0.4;
    if (expected !== null && c.value === expected) s *= 2.0;   // the price book can break a tie...
    scored.push([s, c]);
  }
  scored.sort((a, b) => b[0] - a[0]);
  const firstValue = scored[0][1].value;
  if (sval !== null && sval !== firstValue) {
    const known = scored.some(([, c]) => c.value === sval);
    // (when the first reading is an unusual price and the amount reader's a normal one,
    // "158" against 15.00, the amount reader counts as if it were one of the readings)
    const normal = firstValue / qty > MAX_UNIT_PRICE && MIN_UNIT_PRICE <= sval / qty && sval / qty <= MAX_UNIT_PRICE;
    if (!(known || normal ? sconf >= DIFFER_MIN : sconf >= DIFFER_SURE && (STRICT_MONEY.test(second[0]) || halfCedi(second[0]) !== null))) sval = null;
  }
  const differ = sval !== null && sval !== firstValue;
  if (differ) {
    let known = scored.find(([, c]) => c.value === sval);
    if (!known) {
      known = [0, { value: sval, prior: 0.0, reason: "second reading" }];
      scored.push(known);
    }
    // (an unusual price, "341.00" for 2 Wheat B/S, against the amount reader's normal
    // 34.00: the normal one is shown first; the line is to check either way)
    const unusualFirst = firstValue / qty > MAX_UNIT_PRICE && MIN_UNIT_PRICE <= sval / qty && sval / qty <= MAX_UNIT_PRICE;
    if ((sconf >= LEAD_MIN && known[1].prior >= LEAD_PRIOR) || unusualFirst) {
      scored.splice(scored.indexOf(known), 1);
      scored.unshift([scored[0][0] * 1.01 + 1e-6, known[1]]);
    }
  }
  // read twice: a reading that changes with a crop a few pixels larger is not sure
  let again = readAgain(line);
  if (again !== null && again !== firstValue) {
    if (!scored.some(([, c]) => c.value === again)) scored.push([0.0, { value: again, prior: 0.0, reason: "read again" }]);
  } else again = null;
  if (expected !== null && !scored.some(([, c]) => c.value === expected)) {
    // ...but never replaces what is written: it is only offered as a choice
    scored.push([0.0, { value: expected, prior: 0.0, reason: "usual price for this item" }]);
  }
  const written = cands.reduce((w, c) => (c.prior > w.prior ? c : w), cands[0]);   // what is written, before any context
  let unusualWritten = null;
  if (expected !== null && scored[0][1].value !== expected
      && scored[0][1].value / qty > MAX_UNIT_PRICE && MIN_UNIT_PRICE <= expected / qty && expected / qty <= MAX_UNIT_PRICE) {
    // "341.00" for 2 Wheat B/S (170.00 each) when 2 usually cost 34.00: the usual price is
    // shown first, so the total is not thrown far off; the line is to check either way
    unusualWritten = scored[0][1].value;
    const usual = scored.find(([, c]) => c.value === expected);
    scored.splice(scored.indexOf(usual), 1);
    scored.unshift([scored[0][0] * 1.01 + 1e-6, usual[1]]);
  }
  const [bestS, best] = scored[0];
  const secondS = scored.length > 1 ? scored[1][0] : 0.0;
  let confidence = bestS ? bestS / (bestS + secondS) : 0.0;
  confidence *= Math.min(1.0, line.ocrScore + 0.1);

  // Agreeing clears doubts only when both readers saw the decimal point and the second saw a
  // clean "N.00". "4100" read twice is still 41.00 or 4.00 (a raised dot looks like a 1 to both),
  // and a reader trained on confirmed values may write ".00" it did not see.
  const agree = sval !== null && sval === best.value && sconf >= AGREE_MIN
    && CLEAN_SECOND.test(second[0]) && reading.cleaned.includes(".");
  let status = "ok";
  if (line.ocrScore < 0.75 && !agree) {
    status = "check";
    reasons.push("handwriting hard to read");
  }
  if (reading.unusual && !dashWhole && expected !== best.value && !agree) {
    status = "check";
    reasons.push("amount not written like 7.00 or 700");
  }
  if (secondS > 0.45 * bestS && expected !== best.value && !agree) {
    status = "check";
    reasons.push("could be read more than one way");
  }
  if (expected !== null && best.value !== expected) {
    status = "check";
    reasons.push(`usually ${expected.toFixed(2)} for this item`);
  }
  if (best.prior < 0.5 && expected !== best.value && !agree) status = "check";
  if (differ) {
    status = "check";
    reasons.push(`two readings differ: ${firstValue.toFixed(2)} or ${sval.toFixed(2)}`);
  }
  if (again !== null) {
    status = "check";
    reasons.push(`reads ${again.toFixed(2)} when read again`);
  }
  if (best.value !== written.value && written.value / qty > MAX_UNIT_PRICE) {
    // an unusual written price gave way to a normal one (the usual price, or the amount
    // reader's): never silently: "7100" may really be 71.00
    status = "check";
    reasons.push(`written like ${written.value.toFixed(2)}, an unusual price`
      + (expected !== null && best.value === expected ? `: usually ${expected.toFixed(2)}` : ""));
  }
  if (qty >= 10) {
    status = "check";   // a big quantity is big money, and often a misread "(1)"
    reasons.push(`large quantity (${qty}): please check`);
  }
  if (status === "ok" && best.reason !== "read as written" && expected !== best.value) reasons.push(best.reason);

  // choices shown to the user: best reading first, then the usual price (if it
  // differs), then the next readings; at most 4
  const ordered = [best];
  if (expected !== null && expected !== best.value) ordered.push(scored.find(([, c]) => c.value === expected)[1]);
  const head = [...ordered];
  for (const [, c] of scored.slice(1)) if (!head.some((o) => candEq(o, c))) ordered.push(c);
  if (sval !== null && !ordered.slice(0, 4).some((c) => c.value === sval)) {
    // the readers differ: the other reading is always one of the choices
    const i = ordered.findIndex((c) => c.value === sval);
    const [other] = ordered.splice(i, 1);
    ordered.splice(Math.min(ordered.length, expected !== null && expected !== best.value ? 2 : 1), 0, other);
  }
  if (again !== null && !ordered.slice(0, 4).some((c) => c.value === again)) {
    const [w] = ordered.splice(ordered.findIndex((c) => c.value === again), 1);
    ordered.splice(1, 0, w);             // the second reading is always one of the choices
  }
  if (!ordered.slice(0, 4).some((c) => c.value === written.value)) {
    const [w] = ordered.splice(ordered.findIndex((c) => c.value === written.value), 1);
    ordered.splice(1, 0, w);             // what is written is always one of the choices
  }
  // A quantity mark can run into the price. Never change the leading choice.
  if (!dashWhole && qty === 1 && /^1[1-9]00$/.test(reading.cleaned)) {
    const small = Number(reading.cleaned[1]);
    status = "check";
    reasons.push("check whether the first 1 belongs to the price");
    if (!ordered.some(c => c.value === small))
      ordered.splice(1, 0, { value: small, reason: "extra leading 1" });
  }
  if (line.item?.includes("?")) {
    status = "check";
    reasons.push("unclear item name: check for a crossed-out sale");
  }
  // Never silently divide an expensive sale. Keep written and usual prices first.
  const unit = best.value / qty;
  const grouped = /^(\d{1,3}),(\d{3})$/.exec(line.amountRaw.trim());
  const high = unit > MAX_UNIT_PRICE || (qty === 1 && unit >= 50 && expected !== best.value);
  if (high || unit < MIN_UNIT_PRICE || grouped || (qty === 1 && /^[1-9]0$/.test(reading.cleaned) && !dashWhole)) {
    status = "check";
    reasons.push(grouped ? "check the comma and zeros" : high ? "high price per item: check the zeros and quantity" : "check the quantity and zeros");
    const suggestions = [];
    if (grouped) suggestions.push([Number(grouped[1] + grouped[2]), "thousands separator"]);
    for (const divisor of [100, 10]) {
      const v = best.value / divisor;
      if (Number.isInteger(v) && v / qty >= MIN_UNIT_PRICE && v / qty <= MAX_UNIT_PRICE)
        suggestions.push([v, "possible extra zeros"]);
    }
    let pos = expected !== null && expected !== best.value ? 2 : 1;
    for (const [value, reason] of suggestions) {
      const i = ordered.findIndex(c => c.value === value);
      if (i >= 0 && i < pos) continue;
      if (i >= 0) ordered.splice(i, 1);
      ordered.splice(pos++, 0, { value, reason });
    }
  }
  // Bare "50" may be 50 cedis. Never silently move its decimal point.
  if (/^\d{0,3}50$/.test(line.amountRaw.trim())) {
    const cents = Number(line.amountRaw) / 100;
    status = "check";
    reasons.push("check whether the last 50 means pesewas");
    if (!ordered.some(c => c.value === cents))
      ordered.splice(1, 0, { value: cents, reason: "possible missing dot" });
  }
  if (/^\d+\.$/.test(line.amountRaw)) {
    status = "check";
    reasons.push("price ends at the dot, check the missing digits");
  }
  if (/^\d{2,5}1\.00$/.test(line.amountRaw) && written.value / qty > MAX_UNIT_PRICE) {
    const shorter = Math.floor(written.value / 10);
    if (shorter / qty <= MAX_UNIT_PRICE && !ordered.some(c => c.value === shorter))
      ordered.splice(1, 0, {value: shorter, reason: "possible extra 1"});
  }
  const alts = ordered.slice(0, 4).map((c) => ({ amount: c.value, reason: c.reason }));
  return [best.value, alts, status, reasons, pyRoundN(confidence, 2)];
}

function spotLines(lines) {
  return lines.filter((l) => l.amountQuad || l.lookQuad);
}

// Readings are paired in layout order, before sorting by column and row.
export function readingSpots(tokens, width, height) {
  return spotLines(buildLayout(tokens, width, height).lines).map((l) => l.amountQuad || l.lookQuad);
}

/**
 * Tokens -> lines -> chosen amounts -> day total.
 * tokens: [{text, score, quad: [[x, y] x4]}]; takenAt: Date or null; book: PriceBook (or its JSON) or null.
 * Returns the same object as Python's analyse(...).to_dict().
 */
export function analyse(tokens, width, height, { takenAt = null, book = null, second = null, evidence = null } = {}) {
  if (book != null && !(book instanceof PriceBook)) book = PriceBook.fromJSON(book);
  const layout = buildLayout(tokens, width, height);
  const lines = [...layout.lines];

  const seconds = new Map();
  if (second != null) {
    const spots = spotLines(lines);
    if (spots.length === second.length) spots.forEach((l, i) => seconds.set(l, second[i]));
  }

  // Pass 1: lines written cleanly ("12.00", good OCR) teach us this page's prices. Not the
  // amount reader's readings: two lines misread the same way would vouch for each other.
  const pageBook = new PriceBook();
  const taught = new Map();
  for (const l of lines) {
    if (l.item && l.amountRaw && !l.orphan && !l.special) {
      const r = parseAmount(l.amountRaw);
      // ...and whose quantity is sure (not a big one, not a bare "10" taken as 1). (A line
      // the amount reader reads differently still teaches: on the owner's page, "Kalyppo
      // 5.00" read 6.00 by it was right, and caught "Kalyppo (2) 6.00".)
      if (r.cleanFormat && l.ocrScore >= 0.9 && r.best && !l.qtyGuess && (l.qty || 1) < 10
          && r.best.value / (l.qty || 1) < 50 && !l.item.includes("?")
          && (readAgain(l) ?? r.best.value) === r.best.value)
        taught.set(l, pageBook.add(l.item, r.best.value / (l.qty || 1)));
    }
  }

  const entries = [];
  const specials = [];
  const sortedLines = [...lines].sort((a, b) => a.column - b.column || a.row - b.row);
  // A faint opening bracket can look like a vertical stroke. Only interpret
  // digit-like letters as a possible quantity beside another bulk sale.
  for (const l of sortedLines) {
    if (l.special || l.qty != null || !l.dashBeforeAmount || !/^\d{3,4}$/.test(l.amountRaw)) continue;
    const tail = /\s[ilI|]([0-9sSoOdD]{2,3})$/.exec(l.item);
    if (!tail) continue;
    const qty = Number(digitish(tail[1]));
    const unit = Number(l.amountRaw) / qty;
    if (!(qty >= 10 && unit >= MIN_UNIT_PRICE && unit <= MAX_UNIT_PRICE)) continue;
    const nearby = sortedLines.some(n => n.column === l.column && Math.abs(n.row-l.row) === 1
      && !n.special && !n.qtyGuess && n.qty >= 10 && n.dashBeforeAmount && /^\d{3,4}$/.test(n.amountRaw));
    if (!nearby) continue;
    l.qty = qty;
    l.qtyGuess = true;
    l.item = l.item.slice(0,tail.index);
  }
  for (const l of sortedLines) {
    let [amount, alts, status, reasons, conf] = choose(l, pageBook, seconds.get(l), taught.get(l) ?? null, book);
    if (l.qtyGuess && l.qty >= 10) reasons.unshift("Possible bulk quantity read from unclear marks. Confirm the quantity and total.");
    if (l.orphan) {
      status = "check";
      reasons = ["amount with no item name next to it", ...reasons];
    }
    const e = {
      id: `c${l.column}r${l.row}`, column: l.column, row: l.row, item: l.item || "?", qty: l.qty || 1,   // no quantity written = one sold
      raw_amount: l.amountRaw, amount, alternatives: alts, status,
      reasons, confidence: conf, bbox: l.bbox, special: l.special,
      spot: l.amountQuad || l.lookQuad || null,   // where the amount is (or should be); used for training exports
    };
    evidence?.set(e, seconds.get(l));
    (l.special ? specials : entries).push(e);
  }

  const d = findDateRaw(layout.dateTexts, takenAt);
  let date = null;
  const warnings = [];
  if (d) {
    date = { value: isoDate(d.value), source: d.source, raw: d.raw, alternatives: d.alternatives.map(isoDate) };
    if (!d.source.startsWith("page")) {
      warnings.push({ code: "no_date", severity: "warn",
        message: "No date found on the page, so the photo's date was used. Tap the date to change it." });
    }
  } else {
    warnings.push({ code: "no_date", message: "No date found on the page. Please set it.", severity: "warn" });
  }
  if (layout.ignored.length) {
    const edge = layout.ignored.filter((t) => t.x1 < 0.05 * width || t.x0 > 0.98 * width);
    if (edge.length) {
      warnings.push({ code: "facing_page", message: `Ignored ${edge.length} bits of the next page at the edge.`, severity: "info" });
    }
  }

  const total = entries.reduce((s, e) => s + (e.amount !== null ? e.amount : 0), 0);
  const stats = { lines: entries.length, to_check: entries.filter((e) => e.status === "check").length,
    angle_deg: pyRoundN(layout.angleDeg, 1) };
  return { date, entries, specials, total, warnings, stats };
}
