import { parseAmount, parseFragment } from "./engine.js";

const median = xs => [...xs].sort((a,b) => a-b)[Math.floor(xs.length / 2)];
const center = q => q.reduce((s,p) => s + p[1], 0) / 4;
const rowY = e => (e.bbox[1] + e.bbox[3]) / 2;

// Search only inside a run of regularly spaced rows in the same column.
export function gaps(entries) {
  const found = [];
  for (const column of new Set(entries.map(e => e.column))) {
    const rows = entries.filter(e => e.column === column).sort((a,b) => a.row - b.row);
    if (rows.length < 6) continue;
    const spacing = rows.slice(1).map((e,i) => rowY(e) - rowY(rows[i]));
    for (let i = 0; i < spacing.length; i++) {
      const a = rows[i], b = rows[i+1];
      if (!a.spot || !b.spot || b.row !== a.row + 1) continue;
      const nearby = spacing.slice(Math.max(0,i-4),i).concat(spacing.slice(i+1,i+5));
      const pitch = median(nearby);
      const steps = (center(b.spot) - center(a.spot)) / pitch;
      const count = Math.round(steps);
      if (!(pitch > 0 && count >= 2 && count <= 4 && Math.abs(steps-count) < 0.35)
          || nearby.filter(d => Math.abs(d-pitch) < 0.3*pitch).length < 3) continue;
      const left = median(rows.map(e => e.bbox[0]));
      for (let j = 1; j < count; j++) {
        const q = a.spot.map((point,k) => point.map((v,d) => v + (b.spot[k][d]-v)*j/count));
        const y = center(q);
        const x = Math.min(q[0][0],q[3][0]) - pitch * 0.35;
        const end = Math.max(q[1][0],q[2][0]) + pitch * 0.35;
        if (x-left < pitch*2 || rows.some(e => Math.abs(rowY(e)-y) < pitch*0.55)) continue;
        const rect = (l,r) => [[l,y-pitch/2],[r,y-pitch/2],[r,y+pitch/2],[l,y+pitch/2]];
        found.push({ after:a.id, name:rect(left,x), price:rect(x,end) });
      }
    }
  }
  return found.slice(0,12);
}

function scale(q, sx, sy) {
  return q.map(([x,y],i) => [x + sx*(x-q[i^1][0]),y + sy*(y-q[3-i][1])]);
}

function price([text, confidence] = [], min = 0.85) {
  if (!(confidence >= min)) return null;
  const raw = text.trim().replace(/^[-–]\s*/, "");
  if (!/^(?:\d{1,4}(?:[.,](?:00|50)|00)|[.,]50)$/.test(raw)) return null;
  return parseAmount(raw).best?.value ?? null;
}

function flag(e, value, lead) {
  if (value === e.amount || !(value > 0)) return;
  const original = e.amount;
  e.status = "check";
  e.confidence = Math.min(e.confidence, 0.65);
  e.reasons.unshift(lead
    ? "The close-up suggests " + value.toFixed(2) + ". Check the original figure."
    : "The close-up may read " + value.toFixed(2) + ". Check the photo.");
  if (lead) e.amount = value;
  const picks = [{amount:value, reason:"close-up"}];
  if (original != null) picks.splice(lead ? 1 : 0, 0, {amount:original,reason:"first reading"});
  e.alternatives = [...picks, ...e.alternatives.filter(a => !picks.some(p => p.amount === a.amount))].slice(0,4);
}

export function verifyFigure(e, second, narrow, wide) {
  const raw = e.raw_amount ?? "";
  const close = price(narrow), wider = price(wide);
  const other = price(second, 0.60);
  // A clipped final zero on a bulk sale can be worth hundreds of cedis.
  // Require both wider views to show the extra zero and preserve the original.
  if (e.qty >= 10 && /^\d{1,3}$/.test(raw) && e.amount === Number(raw) &&
      [narrow, wide].every(([s,c]) => c >= 0.85 && s.trim() === raw + "0") &&
      Number(raw)*10 / e.qty <= 60) {
    flag(e, Number(raw)*10, true);
    return;
  }
  // A digit model may infer a final .00 even if the writer put .50.
  // Never replace an explicit decimal, even if both models disagree.
  const inferred = /^\d{3,5}$/.test(raw);
  const consensus = other && (close === other || wider === other);
  if (consensus && other !== e.amount && other <= 60 * e.qty) {
    flag(e, other, inferred && other < 500 && (price(second,0.90) === other || close === wider || (/^\d100$/.test(raw) && other === Number(raw[0]))));
  } else if (close && close === wider && close !== e.amount && close <= 60 * e.qty) {
    flag(e, close, false);
  }
}

function recover(gap, name, figure, digit, tight) {
  const [text, confidence] = name;
  const item = parseFragment({text,score:confidence,quad:gap.name});
  if (confidence < 0.75 || !/[a-z]{2}/i.test(item.item) || item.amountRaw ||
      /total|balance|cash at|brought forward/i.test(text)) return null;
  const [s,c] = figure;
  const raw = s.trim().replace(/^[)\]-]\s*/, "");
  const first = price([raw,c], 0.8);
  const models = [...new Set([price(tight,0.8), price(digit,0.8)].filter(Boolean))];
  const model = models[0];
  const likely = first ?? model;
  if (!likely || (likely > 60 && !first)) return null;
  const weak = c >= 0.6 && /^\d+[uUoO]0$/.test(raw) ? parseAmount(raw).best?.value : null;
  const matches = models.length === 1 && model === (first ?? weak) && likely <= 60;
  const [x,y] = gap.name[0], [end,bottom] = gap.price[2];
  const alternatives = [{amount:likely,reason:"possible sale"}];
  for (const amount of models) {
    if (amount !== likely && amount <= 60) alternatives.push({amount,reason:"digit reader"});
  }
  return {
    item:item.item, qty:item.qty || 1, raw_amount:null, amount:matches ? likely : null,
    status:"check", reasons:[matches ? "Found between two lines. Confirm this sale."
      : "Possible missed sale. Left out until you confirm the amount."],
    alternatives, confidence:0, bbox:[x,y,end,bottom].map(Math.round), spot:gap.price, special:null,
    recovered:true
  };
}

export async function verifyPage(ocr,page,result,evidence) {
  // Compare unit prices with the rest of the page. This catches plausible-looking
  // extra digits even when both models repeat the same error.
  const units = result.entries.filter(e => e.amount > 0 && e.qty > 0).map(e => e.amount / e.qty);
  if (units.length >= 12) {
    const typical = median(units);
    for (const e of result.entries) {
      if (e.status !== "ok" || e.amount / e.qty < Math.max(30, 7 * typical)) continue;
      e.status = "check";
      e.reasons.unshift("Much higher than most prices on this page. Check the digits and quantity.");
      if (/^[1-9]1\.00$/.test(e.raw_amount)) {
        const small = Number(e.raw_amount[0]);
        if (!e.alternatives.some(a => a.amount === small))
          e.alternatives.splice(1,0,{amount:small,reason:"possible extra 1"});
      }
    }
    result.stats.to_check = result.entries.filter(e => e.status === "check").length;
  }
  const holes = gaps(result.entries);
  const checks = result.entries.filter(e => {
    if (!e.spot || !e.amount) return false;
    const other = price(evidence.get(e),0.60);
    return (e.qty >= 10 && /^\d{1,3}$/.test(e.raw_amount))
      || (other && other !== e.amount)
      || (/^\d{3,5}$/.test(e.raw_amount) && e.status === "check");
  }).slice(0,24);
  if (!holes.length && !checks.length) return;

  // Read only suspect figures at the original resolution. Keep mobile work bounded.
  const details = await ocr.readDetails(page, [
    ...holes.flatMap(g => [g.name,g.price]),
    ...checks.flatMap(e => [scale(e.spot,0.18,-0.10),scale(e.spot,0.32,-0.19)])
  ]);
  const digits = holes.length && ocr.hasAmountReader
    ? await ocr.readAmounts(page,holes.flatMap(g => [g.price,scale(g.price,-0.1,0)])) : [];
  checks.forEach((e,i) => {
    const k = 2*(holes.length+i);
    verifyFigure(e,evidence.get(e),details[k],details[k+1]);
  });

  const extra = new Map();
  holes.forEach((g,i) => {
    const k = i*2;
    const row = recover(g,details[k],details[k+1],digits[k],digits[k+1]);
    if (!row) return;
    if (!extra.has(g.after)) extra.set(g.after,[]);
    extra.get(g.after).push(row);
  });
  if (extra.size) {
    const offset = new Map();
    result.entries = result.entries.flatMap(e => {
      const added = extra.get(e.id) ?? [];
      const shift = offset.get(e.column) ?? 0;
      offset.set(e.column,shift + added.length);
      return [e,...added].map((entry,j) => {
        const row = e.row + shift + j;
        return {...entry, column:e.column, row, id:"c"+e.column+"r"+row};
      });
    });
    result.stats.lines = result.entries.length;
  }
  result.total = result.entries.reduce((n,e) => n + Math.round((e.amount ?? 0)*100),0)/100;
  result.stats.to_check = result.entries.filter(e => e.status === "check").length;
}
