"use strict";
// System A phone UI. Plain JS, no build step. State that must survive the browser
// being killed while the camera app is open lives in localStorage.

const $ = (s) => document.querySelector(s);
const store = {
  get: (k, d = null) => { try { return JSON.parse(localStorage.getItem("sa." + k)) ?? d; } catch { return d; } },
  set: (k, v) => localStorage.setItem("sa." + k, JSON.stringify(v)),
  del: (k) => localStorage.removeItem("sa." + k),
};
const cedis = (n) => "GH₵ " + (n ?? 0).toLocaleString("en-GH") + ".00";
const amt = (n) => (n == null ? "—" : n.toLocaleString("en-GH") + ".00");
// Amounts in the book are whole cedis. Accept "1250", "1,250" or "1250.00"; refuse
// anything else (like "12.50") instead of guessing what was meant. Same as web/format.js.
function wholeAmount(value) {
  const m = /^(?:GH₵|GHS|₵)?\s*(\d{1,3}(?:,\d{3})+|\d+)(?:\.0{1,2})?$/i.exec(String(value ?? "").trim());
  if (!m) return null;
  const n = Number(m[1].replace(/,/g, ""));
  return Number.isSafeInteger(n) ? n : null;
}

// ---- access key: arrives once in the QR-code URL, then kept on the phone
(function keepKey() {
  const q = new URLSearchParams(location.search);
  const k = q.get("k");
  if (k) { store.set("key", k); q.delete("k"); history.replaceState(null, "", "/" + (q.toString() ? "?" + q : "")); }
})();

async function api(path, opts = {}) {
  const res = await fetch(path, { ...opts, headers: { "X-Key": store.get("key") || "", ...(opts.headers || {}) } });
  if (res.status === 401) throw new Error("This phone is not connected yet. On the laptop, open the QR code page and scan it with this phone.");
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).detail || `Server error ${res.status}`);
  return res.json();
}

// ---- screens (the Android back button goes back one screen)
function show(name, push = true) {
  document.querySelectorAll(".screen").forEach((s) => s.classList.toggle("active", s.dataset.screen === name));
  store.set("screen", name);
  if (push) history.pushState({ screen: name }, "");
  window.scrollTo(0, 0);
  if (name === "start") loadDays();
}
window.addEventListener("popstate", (e) => show(e.state?.screen || "start", false));
document.querySelectorAll("[data-go]").forEach((b) => b.addEventListener("click", () => show(b.dataset.go)));

function toast(msg) {
  const t = $("#toast"); t.textContent = msg; t.hidden = false;
  clearTimeout(toast.t); toast.t = setTimeout(() => (t.hidden = true), 1800);
}
function fail(err) { $("#errorText").textContent = err.message || String(err); show("error"); }

// ---- Start
$("#today").textContent = new Date().toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" });

async function loadDays() {
  if (!store.get("key")) {
    $("#days").innerHTML = '<li class="muted">Not connected: scan the QR code shown on the laptop.</li>';
    return;
  }
  try {
    const days = await api("/api/days?limit=7");
    $("#days").innerHTML = days.length
      ? days.map((d) => `<li><button data-act="openday" data-id="${d.scan_ids[0]}"><span>${fmtDate(d.date)}${d.pages > 1 ? ` · ${d.pages} pages` : ""}</span>
          <span>${cedis(d.total)} ${d.unchecked ? `<b class="st-check">! ${d.unchecked}</b>` : '<b class="st-ok">✓</b>'}</span></button></li>`).join("")
      : '<li class="muted empty"><svg aria-hidden="true" viewBox="0 0 24 24"><path d="M5 2h10l4 4v16H5zM9 10h6m-6 5h6"/></svg><strong>No saved days yet</strong>Your daily totals will appear here.</li>';
  } catch (e) { $("#days").innerHTML = `<li class="muted">${e.message}</li>`; }
}
const fmtDate = (iso) => new Date(iso + "T12:00").toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", year: "numeric" });

// First run: explain before the phone asks for the camera.
$("#scanBtn").addEventListener("click", (e) => {
  if (!store.get("seenIntro")) { e.preventDefault(); show("intro"); }
});
for (const id of ["#cameraInput", "#galleryInput", "#introCameraInput"]) {
  $(id).addEventListener("change", (e) => {
    store.set("seenIntro", true);
    const file = e.target.files[0];
    e.target.value = "";
    if (file) reviewPhoto(file);
  });
}

// ---- Photo review: quick quality checks on the phone before the slow read
let pending = null;

async function reviewPhoto(file) {
  pending = file;
  show("review");
  $("#checks").innerHTML = "<li class='muted'>Checking…</li>";
  try {
    const bmp = await createImageBitmap(file);
    const W = bmp.width, H = bmp.height;
    const canvas = $("#preview");
    const scale = Math.min(1, 900 / Math.max(W, H));
    canvas.width = Math.round(W * scale); canvas.height = Math.round(H * scale);
    canvas.getContext("2d").drawImage(bmp, 0, 0, canvas.width, canvas.height);
    const q = quality(bmp);
    bmp.close();
    const items = [
      q.sharp >= 300 ? ["✓ Sharp", ""] : ["⚠ Looks blurry. Hold still or wipe the lens.", "bad"],
      q.mean >= 70 ? ["✓ Bright enough", ""] : ["⚠ Too dark. Move to better light.", "bad"],
      q.glare < 0.08 ? ["✓ No strong glare", ""] : ["⚠ Glare on the page. Tilt the phone a little.", "bad"],
      Math.max(W, H) >= 2000 ? [`✓ Big enough (${W}×${H})`, ""] : [`⚠ Small photo (${W}×${H}). Use the camera at full size.`, "bad"],
    ];
    $("#checks").innerHTML = items.map(([t, c]) => `<li class="${c}">${t}</li>`).join("");
    const bad = items.some(([, c]) => c);
    $("#retakeBtn").className = bad ? "btn primary" : "btn outline";
    $("#usePhotoBtn").className = bad ? "btn outline" : "btn primary";
    $("#usePhotoBtn").textContent = bad ? "Use anyway →" : "Use photo →";
  } catch (e) {
    $("#checks").innerHTML = "<li class='muted'>Could not preview this photo, but it can still be sent.</li>";
  }
}

function quality(bmp) {
  const w = 512, h = Math.round((bmp.height / bmp.width) * 512);
  const c = new OffscreenCanvasOr(w, h);
  const ctx = c.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(bmp, 0, 0, w, h);
  const d = ctx.getImageData(0, 0, w, h).data;
  const g = new Float32Array(w * h);
  let sum = 0, bright = 0;
  for (let i = 0, j = 0; i < d.length; i += 4, j++) {
    const v = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
    g[j] = v; sum += v; if (v > 250) bright++;
  }
  let s = 0, s2 = 0, n = 0;
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
    const i = y * w + x;
    const lap = g[i - 1] + g[i + 1] + g[i - w] + g[i + w] - 4 * g[i];
    s += lap; s2 += lap * lap; n++;
  }
  return { sharp: s2 / n - (s / n) ** 2, mean: sum / (w * h), glare: bright / (w * h) };
}
function OffscreenCanvasOr(w, h) {
  if (typeof OffscreenCanvas !== "undefined") return new OffscreenCanvas(w, h);
  const c = document.createElement("canvas"); c.width = w; c.height = h; return c;
}

$("#retakeBtn").addEventListener("click", () => { pending = null; $("#cameraInput").click(); });
$("#usePhotoBtn").addEventListener("click", () => pending && upload(pending));

// ---- Upload + reading
let pollTimer = null, fakeTimer = null;

async function upload(file) {
  show("reading");
  $("#readingThumb").getContext("2d");
  const src = $("#preview"), dst = $("#readingThumb");
  dst.width = src.width; dst.height = src.height; dst.getContext("2d").drawImage(src, 0, 0);
  setStage("upload", 0.03);
  startFakeProgress();
  const fd = new FormData();
  fd.append("photo", file, file.name || "page.jpg");
  fd.append("client_time", new Date().toISOString());
  try {
    const { scan_id } = await api("/api/scans", { method: "POST", body: fd });
    store.set("scanId", scan_id);
    pending = null;
    poll(scan_id);
  } catch (e) { stopTimers(); fail(e); }
}

const STAGES = ["upload", "straighten", "reading", "lines", "totals"];
function setStage(stage, p) {
  const idx = STAGES.indexOf(stage === "lines" ? "reading" : stage);
  document.querySelectorAll("#steps li").forEach((li) => {
    const i = STAGES.indexOf(li.dataset.stage);
    li.className = i < idx ? "done" : i === idx ? "now" : "";
  });
  if (p != null) bump(p);
}
let shown = 0;
function bump(p) { shown = Math.max(shown, p); $("#progressBar").style.width = Math.round(shown * 100) + "%"; }
function startFakeProgress() {
  // OCR gives no progress of its own: ease towards 90% so the bar never freezes
  shown = 0; const t0 = Date.now();
  clearInterval(fakeTimer);
  fakeTimer = setInterval(() => {
    const t = (Date.now() - t0) / 1000;
    bump(Math.min(0.9, 1 - Math.exp(-t / 9)));
    if (t > 40) $("#readingNote").textContent = "Still working… the laptop may be busy.";
  }, 400);
}
function stopTimers() { clearInterval(fakeTimer); clearTimeout(pollTimer); }

async function poll(id) {
  try {
    const scan = await api(`/api/scans/${id}`);
    if (scan.status === "done") { stopTimers(); bump(1); openResults(scan); return; }
    if (scan.status === "error") { stopTimers(); store.del("scanId"); fail(new Error("Could not read the photo: " + scan.error)); return; }
    setStage(scan.stage, null);
  } catch (e) { /* Wi-Fi hiccup: keep trying */ }
  pollTimer = setTimeout(() => poll(id), 1000);
}

// ---- Results & correction
let scan = null, tab = "check";

function openResults(s) { scan = s; tab = toCheck().length ? "check" : "all"; show("results"); render(); }
const entries = () => scan.result.entries;
const toCheck = () => entries().filter((e) => e.status === "check");

function render() {
  const r = scan.result;
  $("#dateChip").textContent = "📅 " + fmtDate(r.date.value) + " ✎";
  $("#dateSource").textContent = { page: "read from the page", "page (year from photo date)": "from the page; year from photo date", photo: "from the photo's date", today: "today: no date found on the page", user: "set by you" }[r.date.source] || r.date.source;
  const nCheck = toCheck().length;
  $("#total").textContent = cedis(r.total);
  $("#totalNote").textContent = nCheck ? `${nCheck} to check · ${entries().length - nCheck} ok` : "All lines checked ✓";
  $("#nCheck").textContent = nCheck; $("#nAll").textContent = entries().length;
  $("#tabCheck").setAttribute("aria-selected", tab === "check"); $("#tabAll").setAttribute("aria-selected", tab === "all");
  $("#checkList").hidden = tab !== "check"; $("#allList").hidden = tab !== "all";
  $("#warnings").innerHTML = (r.warnings || []).map((w) => `<div class="warn">⚠ ${esc(w.message)}</div>`).join("");
  renderCheck(); renderAll(); updateCash();
}

const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const cropUrl = (e) => (e.bbox ? `/api/scans/${scan.id}/crops/${e.id}.jpg?k=${encodeURIComponent(store.get("key"))}` : "");

function renderCheck() {
  const list = toCheck();
  if (!list.length) {
    $("#checkList").innerHTML = `<div class="alldone">All checked ✓<br><span class="muted small">Look over “All”, then save.</span></div>`;
    return;
  }
  $("#checkList").innerHTML = list.map((e, i) => {
    const alts = e.alternatives.length ? e.alternatives : e.amount != null ? [{ amount: e.amount, reason: "as read" }] : [];
    const chips = alts.slice(0, 3).map((a, j) =>
      `<button data-act="pick" data-id="${e.id}" data-amount="${a.amount}" class="${j === 0 ? "best" : ""}">${amt(a.amount)}<span class="reason">${esc(shortReason(a.reason))}</span></button>`).join("");
    return `<div class="card ${i === 0 ? "current" : ""}" id="card-${e.id}">
      <div class="meta"><span>Column ${e.column} · line ${e.row}</span><span>${i + 1} of ${list.length}</span></div>
      ${e.bbox ? `<img class="crop" loading="lazy" src="${cropUrl(e)}" alt="Photo of this line">` : ""}
      <div class="name">${esc(e.item)}${e.qty > 1 ? ` <span class="muted">(${e.qty})</span>` : ""}</div>
      <div class="why">⚠ ${esc(e.reasons.join(" · ") || "please check")}${e.raw_amount ? ` <span class="muted">(read “${esc(e.raw_amount)}”)</span>` : ""}</div>
      <div class="chips">${chips}<button data-act="edit" data-id="${e.id}" aria-label="Type the amount">Edit</button></div>
      <div class="actions"><button class="btn outline" data-act="exclude" data-id="${e.id}">Not a sale</button>
      <button class="btn link" data-act="skip" data-id="${e.id}">Skip</button></div></div>`;
  }).join("");
}
const shortReason = (r) => ({ "read as written": "as written", "decimal point missing (…00 = .00)": "no dot", "whole number written without .00": "whole", "usual price for this item": "usual price" }[r] || r.replace(/^'(\d)' may be a '(\d)'$/, "$1→$2").slice(0, 22));

function renderAll() {
  const cols = {};
  for (const e of entries()) (cols[e.column] ||= []).push(e);
  let html = "";
  for (const [c, list] of Object.entries(cols)) {
    const sub = list.filter((e) => e.status !== "excluded").reduce((a, e) => a + (e.amount || 0), 0);
    html += `<div class="col-head"><span>${c === "0" ? "Added by hand" : "Column " + c}</span><span>${amt(sub)}</span></div>`;
    html += list.map((e) => `<button class="line ${e.status}" data-act="edit" data-id="${e.id}">
      <span class="n">${e.row}</span><span class="item">${esc(e.item)}</span><span class="q">${e.qty > 1 ? `(${e.qty})` : ""}</span>
      <span class="amt">${amt(e.amount)}</span><span>${e.status === "check" ? '<b class="st-check" aria-label="to check">⚠</b>' : e.status === "excluded" ? "–" : '<b class="st-ok" aria-label="checked">✓</b>'}</span></button>`).join("");
  }
  html += `<button class="btn outline" data-act="add">+ Add a missed line</button>`;
  $("#allList").innerHTML = html;
}

$("#tabCheck").addEventListener("click", () => { tab = "check"; render(); });
$("#tabAll").addEventListener("click", () => { tab = "all"; render(); });

document.addEventListener("click", async (ev) => {
  const el = ev.target.closest("[data-act]");
  if (el?.dataset.act === "openday") { openScan(el.dataset.id); return; }
  if (!el || !scan) return;
  const id = el.dataset.id;
  const e = entries().find((x) => x.id === id);
  const act = el.dataset.act;
  if (act === "pick") await saveEntry(e, { amount: +el.dataset.amount, status: +el.dataset.amount === e.amount ? "ok" : "corrected" }, true);
  else if (act === "exclude") await saveEntry(e, { status: "excluded" }, true);
  else if (act === "skip") { const card = $("#card-" + id); card?.nextElementSibling?.scrollIntoView({ behavior: "smooth", block: "center" }); }
  else if (act === "edit") openSheet(e);
  else if (act === "add") openSheet(null);
});

async function saveEntry(e, change, next) {
  const before = scan.result.total;
  try {
    scan = await api(`/api/scans/${scan.id}/entries/${e.id}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(change) });
  } catch (err) { toast(err.message); return; }
  render();
  const diff = scan.result.total - before;
  toast(diff ? `✓ Total ${diff > 0 ? "+" : "−"}${amt(Math.abs(diff))}` : "✓ Saved");
  if (next) $("#checkList .card")?.scrollIntoView({ behavior: "smooth", block: "center" });
}

// ---- Edit sheet
let editing = null;
function openSheet(e) {
  editing = e;
  $("#sheetItem").value = e ? e.item : "";
  $("#sheetQty").value = e?.qty ?? "";
  $("#sheetAmount").value = e?.amount ?? "";
  const img = $("#sheetCrop");
  img.hidden = !(e && e.bbox); if (e && e.bbox) img.src = cropUrl(e);
  $("#sheetExclude").hidden = !e;
  $("#sheet").hidden = false;
  setTimeout(() => (e ? $("#sheetAmount") : $("#sheetItem")).focus(), 50);
}
const closeSheet = () => { $("#sheet").hidden = true; editing = null; };
$("#sheetCancel").addEventListener("click", closeSheet);
$("#sheet").addEventListener("click", (ev) => { if (ev.target.id === "sheet") closeSheet(); });
$("#sheetExclude").addEventListener("click", async () => { const e = editing; closeSheet(); await saveEntry(e, { status: "excluded" }); });
$("#sheetSave").addEventListener("click", async () => {
  const amount = wholeAmount($("#sheetAmount").value);
  if (amount == null) { toast($("#sheetAmount").value.trim() ? "Amounts are whole cedis, like 45 or 45.00" : "Type the amount"); return; }
  const qtyText = $("#sheetQty").value.trim();
  const qty = qtyText === "" ? null : /^\d{1,5}$/.test(qtyText) && +qtyText > 0 ? +qtyText : NaN;
  if (Number.isNaN(qty)) { toast("Qty is a whole number, like 2"); return; }
  const body = { item: $("#sheetItem").value.trim() || "?", qty, amount };
  const e = editing; closeSheet();
  if (e) await saveEntry(e, { ...body, status: body.amount === e.amount && e.status === "ok" ? "ok" : "corrected" });
  else {
    try { scan = await api(`/api/scans/${scan.id}/entries`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }); render(); toast("✓ Line added"); }
    catch (err) { toast(err.message); }
  }
});

// ---- Date
$("#dateChip").addEventListener("click", () => {
  const inp = $("#dateInput"); inp.value = scan.result.date.value; inp.hidden = false;
  inp.showPicker ? inp.showPicker() : inp.focus();
});
$("#dateInput").addEventListener("change", async (ev) => {
  ev.target.hidden = true;
  try { scan = await api(`/api/scans/${scan.id}/date`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ value: ev.target.value }) }); render(); }
  catch (err) { toast(err.message); }
});

// ---- Cash at hand
function updateCash() {
  const text = $("#cashInput").value.trim();
  if (!text) { $("#cashDiff").textContent = ""; return; }
  const v = wholeAmount(text);
  if (v == null) { $("#cashDiff").textContent = "Type whole cedis, like 450"; return; }
  const d = v - scan.result.total;
  $("#cashDiff").textContent = d === 0 ? "Matches the total ✓" : `Difference: ${d > 0 ? "+" : "−"}${cedis(Math.abs(d))}`;
}
$("#cashInput").addEventListener("input", updateCash);

// ---- Save
$("#saveBtn").addEventListener("click", async () => {
  const n = toCheck().length;
  if (n && !confirm(`${n} line${n > 1 ? "s" : ""} not checked yet. Save anyway?`)) { tab = "check"; render(); return; }
  try { scan = await api(`/api/scans/${scan.id}/confirm`, { method: "POST" }); } catch (e) { toast(e.message); return; }
  store.del("scanId");
  const r = scan.result;
  $("#savedTitle").textContent = "Saved: " + fmtDate(r.date.value);
  $("#savedTotal").textContent = cedis(r.total);
  const corrected = entries().filter((e) => e.status === "corrected").length, excl = entries().filter((e) => e.status === "excluded").length;
  $("#savedNote").textContent = `${entries().length} lines · ${corrected} corrected · ${excl} not a sale${n ? ` · ${n} unchecked` : ""}`;
  $("#csvLink").href = `/api/days/${r.date.value}.csv?k=${encodeURIComponent(store.get("key"))}`;
  show("saved");
});
$("#copyTotalBtn").addEventListener("click", async () => {
  const text = `${fmtDate(scan.result.date.value)} total: ${cedis(scan.result.total)}`;
  try { await navigator.clipboard.writeText(text); toast("Copied"); } catch { prompt("Copy this:", text); }
});

// ---- Resume after reload (e.g. Android closed the tab while the camera was open)
async function openScan(id) {
  try { const s = await api(`/api/scans/${id}`); if (s.status === "done") openResults(s); } catch (e) { toast(e.message); }
}

(function resume() {
  const direct = new URLSearchParams(location.search).get("scan");
  history.replaceState({ screen: "start" }, "", "/");
  if (direct && store.get("key")) { openScan(direct); return; }
  const id = store.get("scanId");
  if (id && store.get("key")) {
    show("reading", true); startFakeProgress();
    api(`/api/scans/${id}`).then((s) => (s.status === "done" ? (stopTimers(), openResults(s)) : poll(id))).catch(() => { store.del("scanId"); show("start"); });
  } else show("start", false);
})();
