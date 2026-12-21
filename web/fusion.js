// Double-check a page with a second photo.
//
// The same page is read again from a new photo, its lines are paired with the first reading's
// (in page order, by item name), and the two are merged strictly:
//   - both photos read the same amount and neither is unsure: the line is ok;
//   - they read different amounts, or either is unsure: the line is to check, and the second
//     photo's amount is offered as a choice;
//   - a line found only in the second photo is added, to check (unless it is one the owner
//     added by hand); a line found only in the first photo is to check too (it may be a line
//     read twice, or one whose name was misread).
// Both photos tend to make the SAME misreading (it is the same handwriting), so agreeing never
// clears a doubt; what the second photo adds is catching lines that one photo got wrong quietly.
// Lines the owner already corrected, excluded or added are kept as they are.
import { itemKey, similar } from "./engine.js";

const GAP = 0.35;     // cost of a line found in one photo only
const NEED = 0.5;     // names at least this alike can be the same line
const OWNED = new Set(["corrected", "excluded", "added"]);

function nameSim(a, b) {
  const ka = itemKey(a.item || ""), kb = itemKey(b.item || "");
  if (!ka && !kb) return a.amount === b.amount ? 0.5 : 0.2;
  return similar(ka, kb);
}

/** Pairs of [lineA | null, lineB | null], in page order (a global alignment). */
export function alignLines(A, B) {
  const n = A.length, m = B.length;
  const D = Array.from({ length: n + 1 }, () => new Float64Array(m + 1));
  const P = Array.from({ length: n + 1 }, () => new Uint8Array(m + 1));   // 1 diag, 2 up, 3 left
  for (let i = 1; i <= n; i++) { D[i][0] = -GAP * i; P[i][0] = 2; }
  for (let j = 1; j <= m; j++) { D[0][j] = -GAP * j; P[0][j] = 3; }
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      const s = nameSim(A[i - 1], B[j - 1]);
      const diag = D[i - 1][j - 1] + (s >= NEED ? s : -1), up = D[i - 1][j] - GAP, left = D[i][j - 1] - GAP;
      if (diag >= up && diag >= left) { D[i][j] = diag; P[i][j] = 1; }
      else if (up >= left) { D[i][j] = up; P[i][j] = 2; }
      else { D[i][j] = left; P[i][j] = 3; }
    }
  }
  const out = [];
  for (let i = n, j = m; i > 0 || j > 0;) {
    const p = P[i][j];
    if (p === 1) { out.push([A[i - 1], B[j - 1]]); i--; j--; }
    else if (p === 2) { out.push([A[i - 1], null]); i--; }
    else { out.push([null, B[j - 1]]); j--; }
  }
  return out.reverse();
}

const centre = (b) => [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2];

// Solve the 3x3 system M x = v (Gaussian elimination); null if singular.
function solve3(M, v) {
  const a = M.map((r, i) => [...r, v[i]]);
  for (let c = 0; c < 3; c++) {
    let p = c;
    for (let r = c + 1; r < 3; r++) if (Math.abs(a[r][c]) > Math.abs(a[p][c])) p = r;
    if (Math.abs(a[p][c]) < 1e-9) return null;
    [a[c], a[p]] = [a[p], a[c]];
    for (let r = 0; r < 3; r++) {
      if (r === c) continue;
      const f = a[r][c] / a[c][c];
      for (let k = c; k < 4; k++) a[r][k] -= f * a[c][k];
    }
  }
  return [a[0][3] / a[0][0], a[1][3] / a[1][1], a[2][3] / a[2][2]];
}

/** Maps a point of photo B into photo A, from the lines both photos found nearby
 *  (a local affine fit on the 6 nearest; a plain shift when too few). */
export function pointMapper(pairs) {
  const pts = pairs.filter(([a, b]) => a?.bbox && b?.bbox).map(([a, b]) => [centre(b.bbox), centre(a.bbox)]);
  if (!pts.length) return null;
  return ([x, y]) => {
    const near = pts.map((p) => [Math.hypot(p[0][0] - x, p[0][1] - y), p]).sort((u, v) => u[0] - v[0]).slice(0, 6).map((u) => u[1]);
    if (near.length >= 3) {
      const M = [[0, 0, 0], [0, 0, 0], [0, 0, 0]], vx = [0, 0, 0], vy = [0, 0, 0];
      for (const [[bx, by], [ax, ay]] of near) {
        const r = [bx, by, 1];
        for (let i = 0; i < 3; i++) {
          for (let k = 0; k < 3; k++) M[i][k] += r[i] * r[k];
          vx[i] += r[i] * ax; vy[i] += r[i] * ay;
        }
      }
      const cx = solve3(M, vx), cy = solve3(M, vy);
      if (cx && cy) return [cx[0] * x + cx[1] * y + cx[2], cy[0] * x + cy[1] * y + cy[2]];
    }
    const dx = near.reduce((s, [[bx], [ax]]) => s + ax - bx, 0) / near.length;
    const dy = near.reduce((s, [[, by], [, ay]]) => s + ay - by, 0) / near.length;
    return [x + dx, y + dy];
  };
}

function offer(alts, amount, reason) {
  if (amount == null) return alts;
  const rest = alts.filter((x) => x.amount !== amount);
  return [...rest.slice(0, 1), { amount, reason }, ...rest.slice(1)].slice(0, 4);
}

/** The first reading a, double-checked with the second photo's reading b (both analyse() results). */
export function mergeResults(a, b) {
  const nPhoto = (a.stats?.photos || 1) + 1;
  const ordered = (r) => [...r.entries].filter((e) => e.status !== "added").sort((x, y) => x.column - y.column || x.row - y.row);
  if (!!a.spread !== !!b.spread || (a.spread?.mode || "both") !== (b.spread?.mode || "both")) throw new Error("Photograph the same number of pages for a double-check.");
  const pairs = a.spread ? ["left", "right"].flatMap(side =>
    alignLines(ordered(a).filter(e => e.side === side), ordered(b).filter(e => e.side === side))
  ) : alignLines(ordered(a), ordered(b));
  const map = pointMapper(pairs);
  const added = a.entries.filter((e) => e.status === "added");
  const addedLeft = [...added];          // hand-added lines a new photo line may turn out to be
  // which first-photo column each second-photo column is (by the lines both found)
  const colOf = new Map();
  for (const [ea, eb] of pairs) if (ea && eb && !colOf.has(eb.column)) colOf.set(eb.column, ea.column);
  const entries = [];
  let differ = 0, onlySecond = 0, onlyFirst = 0, lastCol = null;
  pairs.forEach(([ea, eb], k) => {
    if (ea) lastCol = ea.column;
    if (ea && OWNED.has(ea.status)) { entries.push(ea); return; }
    if (ea && !eb) {
      if (ea.status === "check") { entries.push(ea); return; }
      onlyFirst++;
      entries.push({ ...ea, status: "check", reasons: [...ea.reasons, "not found in the second photo"] });
      return;
    }
    if (ea && eb) {
      const e = { ...ea, reasons: [...ea.reasons], alternatives: [...ea.alternatives] };
      if (eb.strike) e.strike = true;
      if (eb.amount !== ea.amount) {
        differ++;
        e.status = "check";
        if (ea.amount == null) {
          e.amount = eb.amount; e.alternatives = [...eb.alternatives];
          e.reasons = ["amount found in the second photo: please confirm"];
        } else {
          e.alternatives = offer(e.alternatives, eb.amount, "second photo");
          e.reasons.push(eb.amount == null ? "no amount found in the second photo"
            : `the second photo reads ${eb.amount.toFixed(2)}`);
        }
      } else if (ea.status === "check" || eb.status === "check") {
        e.status = "check";
        if (ea.status !== "check") e.reasons = [...e.reasons, ...eb.reasons.filter((r) => !e.reasons.includes(r))];
      }
      entries.push(e);
      return;
    }
    // found only in the second photo. Already added by hand? Then it is that line.
    const dup = addedLeft.findIndex((x) => x.amount === eb.amount && nameSim(x, eb) >= NEED);
    if (dup >= 0) { addedLeft.splice(dup, 1); return; }
    // placed in the first photo's column, cut from the first photo
    onlySecond++;
    const next = pairs.slice(k + 1).find(([x]) => x && x.side === eb.side)?.[0];
    const fallback = a.spread ? (eb.side === "left" ? 1 : a.spread.rightStart) : (lastCol ?? next?.column ?? eb.column);
    let bbox = null;
    if (map && eb.bbox) {
      const c = [map([eb.bbox[0], eb.bbox[1]]), map([eb.bbox[2], eb.bbox[3]]), map([eb.bbox[0], eb.bbox[3]]), map([eb.bbox[2], eb.bbox[1]])];
      bbox = [Math.min(...c.map((p) => p[0])), Math.min(...c.map((p) => p[1])), Math.max(...c.map((p) => p[0])), Math.max(...c.map((p) => p[1]))].map(Math.round);
    }
    entries.push({ ...eb, id: `p${nPhoto}-${eb.id}`, column: colOf.get(eb.column) ?? fallback,
      status: "check", reasons: ["found only in the second photo", ...eb.reasons],
      alternatives: [...eb.alternatives], bbox, spot: null });
  });
  entries.push(...added);
  // rows numbered again in page order, column by column, so a third photo lines up the same way
  const rowNo = new Map();
  const numbered = entries.map((e) => {
    if (e.status === "added") return e;
    const n = (rowNo.get(e.column) || 0) + 1;
    rowNo.set(e.column, n);
    return e.row === n ? e : { ...e, row: n };
  });

  let date = a.date, warnings = (a.warnings || []).filter((w) => w.code !== "second_photo");
  const fromPage = (d) => !!d?.source?.startsWith("page");
  if (!fromPage(a.date) && a.date?.source !== "user" && fromPage(b.date)) {
    date = b.date;
    warnings = warnings.filter((w) => w.code !== "no_date");
  } else if (fromPage(a.date) && fromPage(b.date) && a.date.value !== b.date.value) {
    warnings.push({ code: "dates_differ", severity: "warn", message: `The two photos read different dates. Tap the date to check it.` });
  }
  warnings.push({ code: "second_photo", severity: "info", message:
    `Double-checked with ${nPhoto === 2 ? "a second photo" : `${nPhoto} photos`}: ${differ} line${differ === 1 ? "" : "s"} read differently`
    + (onlySecond ? `, ${onlySecond} found only in the new photo` : "")
    + (onlyFirst ? `, ${onlyFirst} not found in it` : "") + "." });

  const total = numbered.filter((e) => e.status !== "excluded" && e.amount != null).reduce((s, e) => s + e.amount, 0);
  const stats = { ...a.stats, photos: nPhoto, lines: numbered.length, to_check: numbered.filter((e) => e.status === "check").length,
    differ, only_second: onlySecond, only_first: onlyFirst };
  return { ...a, date, entries: numbered, warnings, total, stats };
}

// Two adjacent pages are separate sales, even when their text and prices match.
// Keep one photograph for storage and move all right-side crops into its coordinates.
export function joinSpread(left, right, split) {
  if (!left && !right) throw new Error("Select at least one column.");
  const mode = !left ? "right" : !right ? "left" : "both";
  const blank = {entries:[], specials:[], warnings:[], total:0};
  left ??= blank;
  right ??= blank;
  const pageDate = d => d?.source?.startsWith("page");
  const date = pageDate(left.date) ? left.date : pageDate(right.date) ? right.date : left.date || right.date;
  const conflict = pageDate(left.date) && pageDate(right.date) && left.date.value !== right.date.value;
  const offset = mode === "right" ? 0 : Math.max(1, ...left.entries.concat(left.specials).map(e => e.column));
  const move = (e, side) => {
    const dx = side === "right" ? split : 0;
    const column = e.column + (side === "right" ? offset : 0);
    return {...e, side, column, id: "c" + column + "r" + e.row,
      bbox: e.bbox?.map((v,i) => i % 2 ? v : v + dx) ?? null,
      spot: e.spot?.map(([x,y]) => [x + dx,y]) ?? null};
  };
  const combine = key => [...left[key].map(e => move(e,"left")), ...right[key].map(e => move(e,"right"))];
  const entries = combine("entries");
  const warnings = [];
  for (const [name, r] of [["Left",left],["Right",right]]) {
    if (r === blank) continue;
    if (!r.entries.length) warnings.push({code:"empty_side", severity:"warn", message:name + " page has no detected sales. Check the fold and retake if needed."});
    for (const w of r.warnings) {
      if (w.code === "no_date" && (pageDate(date) || (name === "Right" && mode === "both"))) continue;
      warnings.push({...w, message:name + " page: " + w.message});
    }
  }
  if (conflict) warnings.push({code:"spread_date", severity:"warn",
    message:"Dates differ (" + left.date.value + " and " + right.date.value + "). Check the date before saving both pages together."});
  return {spread:{split,mode,rightStart:offset + 1}, date, warnings, entries, specials:combine("specials"),
    total:Math.round((left.total + right.total)*100)/100,
    stats:{lines:entries.length,to_check:entries.filter(e => e.status === "check").length}};
}
