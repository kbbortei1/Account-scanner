import { halfCedi } from "./engine.js";
// Small helpers shared by the app and its tests (no page or storage access here).

// Parse the whole-cedi component. Accept "1250", "1,250" or "1250.00"; refuse
// anything else (like "12.50") instead of guessing what was meant.
export function wholeAmount(value) {
  const m = /^(?:GH₵|GHS|₵)?\s*(\d{1,3}(?:,\d{3})+|\d+)(?:\.0{1,2})?$/i.exec(String(value ?? "").trim());
  if (!m) return null;
  const n = Number(m[1].replace(/,/g, ""));
  return Number.isSafeInteger(n) ? n : null;
}

// A cell starting with = + - @ would run as a formula in a spreadsheet: make it plain text.
export function csvCell(v) {
  let s = String(v ?? "");
  if (/^[\s\u0000-\u001f]*[=+\-@]/.test(s)) s = "'" + s;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
export const verified = e => ["corrected", "added"].includes(e.status) || (e.status === "ok" && e.verified === true);
export const unreviewed = s => s.result.entries.filter(e => e.status !== "excluded" && !verified(e)).length;

export function moneyInput(value) {
  const input = String(value).trim().replace(/^\./, "0.");
  const parts = /^([\d,]+)(?:\.(\d{1,2}))?$/.exec(input);
  if (!parts) return null;
  const units = wholeAmount(parts[1]);
  if (units === null || units > 9999999) return null;
  return (units * 100 + Number((parts[2] || "").padEnd(2, "0"))) / 100;
}

export const roundMoney = n => Math.round(n * 100) / 100;
export const excessive = (amount, qty) => amount >= 500 || amount > 60 * (qty || 1);

// Also run on legacy drafts and saved pages. Preserve the OCR evidence for review.
export function checkScan(scan) {
  if (!scan) return scan;
  const r = scan.result;
  let cents = 0;
  for (const e of r.entries) {
    if (e.status === "excluded") continue;
    if (e.strike && !verified(e)) {
      e.status = "check";
      if (e.amount != null) {
        e.held = e.amount;
        if (!e.alternatives.some(a => a.amount === e.amount))
          e.alternatives.unshift({amount:e.amount, reason:"include sale"});
        e.amount = null;
      }
      const message = "Possible crossed-out sale. Left out until you confirm the price or choose Not a sale.";
      if (!e.reasons.includes(message)) e.reasons.unshift(message);
      continue;
    }
    const half = halfCedi(e.raw_amount);
    if (!verified(e) && half !== null && !excessive(half, e.qty) && e.amount !== half) {
      // Restore legacy drafts that zeroed the pesewas or omitted the entire sale.
      e.amount = half;
      delete e.held;
      e.status = "check";
      e.reasons = ["Included with 50 pesewas. Check against the photo."];
      e.alternatives = [{ amount: half, reason: "with pesewas" }, ...e.alternatives.filter(a => a.amount !== half)];
    }
    if (!verified(e) && e.amount != null) {
      const decimal = /^(\d+)[.,](\d{2})$/.exec(e.raw_amount || "");
      const fraction = half === null && decimal && Number(decimal[2]) > 0 && Number(decimal[1]) < 500;
      if (excessive(e.amount, e.qty) || fraction) {
        e.status = "check";
        e.held = e.amount;
        e.amount = null;
        const reason = fraction ? "Check the pesewas" : "Unusually large amount";
        e.reasons = [reason + ", left out of total until confirmed", ...e.reasons];
        // Old scans may have converted an entire product name into digits.
        const suffix = /[A-Za-z].*[-\u2013\u2014](\d{1,6}[.,]\d{2})$/.exec(e.raw_amount || "");
        if (suffix) {
          e.alternatives = [{ amount: Number(suffix[1].replace(",", ".")), reason: "price after dash" }];
        } else if (fraction) {
          const amount = Number(decimal[1] + "." + decimal[2]);
          e.alternatives = [{ amount, reason: "with pesewas" }, ...e.alternatives.filter(a => a.amount !== amount)];
        }
      }
    }
    cents += Math.round((e.amount ?? 0) * 100);
  }
  r.total = cents / 100;
  r.stats.to_check = r.entries.filter(e => e.status === "check").length;
  return scan;
}

export function pageCount(result) {
  return result.spread && !["left","right"].includes(result.spread.mode) ? 2 : 1;
}

export function scanRegions(width, {mode,fold}) {
  const cut = Math.round(width * fold / 100);
  if (mode === "full") return [{side:"full", x:0, width}];
  const regions = [{side:"left", x:0, width:cut}, {side:"right", x:cut, width:width-cut}];
  return regions.filter(r => mode === "both" || mode === r.side);
}

export function sideTotals(result) {
  if (!result.spread) return [];
  const mode = result.spread.mode || "both";
  return ["left","right",undefined].flatMap(side => {
    const rows = result.entries.filter(e => e.side === side && e.status !== "excluded");
    if (!side && !rows.length) return [];
    const counted = rows.filter(e => e.amount != null);
    return [{side, skipped:!!side && mode !== "both" && mode !== side,
      count:counted.length, total:counted.reduce((n,e) => n + Math.round(e.amount*100),0)/100}];
  });
}

export function dayCSV(day, scans) {
  const rows = [["date", "page", "column", "row", "item", "qty", "amount", "status", "ocr_reading", "flag_reason", "photo", "side"]];
  let total = 0;
  let page = 1;
  scans.forEach((s, index) => {
    for (const e of s.result.entries) {
      if (e.status !== "excluded" && e.amount != null) total += e.amount;
      rows.push([day, page + (e.side === "right" ? pageCount(s.result)-1 : 0), e.column, e.row, e.item, e.qty ?? "", e.amount == null ? "" : e.amount.toFixed(2), e.status === "ok" && !verified(e) ? "auto-read" : e.status, e.raw_amount ?? "", e.reasons.join("; "), index + 1, e.side || (e.status === "added" ? "manual" : "whole")]);
    }
    page += pageCount(s.result);
  });
  rows.push([day, "", "", "", "TOTAL", "", total.toFixed(2), scans.some(unreviewed) ? "estimate" : "verified", "", "", "", ""]);
  return rows.map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";
}


// Only the current photo is decoded. Advance after a successful save.
export class PhotoBatch {
  constructor(files, day = null) {
    this.sameDate = true;
    this.day = day;
    this.queue = [];
    this.layouts = [];
    this.seen = new Set();
    this.append(files);
    this.saved = 0;
  }
  append(files) {
    for (const f of files) {
      this.seen.add(this.key(f));
      this.queue.push(f);
      this.layouts.push({mode:"full", fold:50, viewed:false});
    }
  }
  key(f) { return JSON.stringify([f.name, f.size, f.lastModified]); }
  likelyRepeat(files) {
    const keys = new Set(this.seen);
    for (const file of files) {
      const key = this.key(file);
      if (keys.has(key)) return true;
      keys.add(key);
    }
    return false;
  }
  get current() { return this.queue[0]; }
  get remaining() { return Math.max(0, this.queue.length - 1); }
  advance(day) {
    if (day) { this.day = this.sameDate ? day : null; this.saved++; }
    this.queue.shift();
    this.layouts.shift();
    return this.current;
  }
  applyDate(result) {
    if (!this.sameDate || !this.day) return;
    const previous = result.date;
    result.date = {value:this.day, source:"batch", raw:previous?.raw || "", alternatives:[]};
    result.warnings = result.warnings.filter(w => w.code !== "no_date");
    if (previous?.source?.startsWith("page") && previous.value !== this.day) {
      result.warnings.push({code:"batch_date", severity:"warn",
        message:"This photo reads " + previous.value + ". Check the shared date before saving."});
    }
  }
}

export function cashBalance(input, total) {
  const cash = moneyInput(input);
  return cash === null ? null : roundMoney(cash - total);
}

// Replace the stored copy when a photo is being edited. Never sum a scan twice.
export function photoOrder(a,b) {
  return (a.created || a.id).localeCompare(b.created || b.id) || a.id.localeCompare(b.id);
}
export function photoSummary(scans, current = null) {
  const unique = new Map();
  for (const s of scans) {
    if (!current || s.result.date.value === current.result.date.value) unique.set(s.id, s);
  }
  if (current) unique.set(current.id, current);
  const photos = [...unique.values()].sort(photoOrder);
  const cents = photos.reduce((n,s) => n + Math.round(s.result.total * 100), 0);
  return {photos, total:cents / 100,
    pages: photos.reduce((n,s) => n + (pageCount(s.result)), 0),
    unchecked: photos.reduce((n,s) => n + unreviewed(s), 0),
    missing: photos.reduce((n,s) => n + s.result.entries.filter(e => e.status !== "excluded" && e.amount == null).length, 0)};
}
