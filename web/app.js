// Account Scanner, hosted version: everything runs on the phone.
// The photo is read in the browser (ocr.js + engine.js); saved days and the price
// book live in this browser's storage. Nothing is uploaded anywhere.
import { createOCR, cropAmount, pixelsOf, pageLighting, possibleStrike } from "./ocr.js";
import { verifyPage } from "./verify.js";
import { analyse, readingSpots, PriceBook } from "./engine.js";
import { mergeResults, joinSpread } from "./fusion.js";
import { pageCount, scanRegions, sideTotals, photoOrder, photoSummary, PhotoBatch, cashBalance, checkScan, roundMoney, excessive, moneyInput, dayCSV, verified, unreviewed } from "./format.js";

const $ = (s) => document.querySelector(s);
// Preferences are best-effort: a full or blocked localStorage must never stop a scan.
const store = {
  get: (k, d = null) => { try { return JSON.parse(localStorage.getItem("as." + k)) ?? d; } catch { return d; } },
  set: (k, v) => { try { localStorage.setItem("as." + k, JSON.stringify(v)); return true; } catch { return false; } },
  del: (k) => { try { localStorage.removeItem("as." + k); } catch {} },
};
const cedis = (n) => "GH₵ " + (n ?? 0).toLocaleString("en-GH", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const amt = (n) => (n == null ? "—" : n.toLocaleString("en-GH", { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const fmtDate = (iso) => new Date(iso + "T12:00").toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", year: "numeric" });

// ---- service worker: offline use, and multi-core reading (see sw.js)
let busy = false;                       // a page is being read right now
if ("serviceWorker" in navigator && location.protocol === "https:") {
  navigator.serviceWorker.register("sw.js").then(() => navigator.serviceWorker.ready).then(() => {
    // The first visit loaded before the worker could add its headers. Reload once so
    // the reader can use every CPU core, but never in the middle of a scan.
    let tried = false;
    try { tried = !!sessionStorage.getItem("as.reloaded"); } catch {}
    const idle = !busy && !pending && ["start", "intro"].includes(current());
    if (!globalThis.crossOriginIsolated && !tried && idle) {
      try { sessionStorage.setItem("as.reloaded", "1"); } catch { return; }
      location.reload();
    }
  }).catch(() => {});
}

// ---- tiny IndexedDB wrapper: scans (results) and pages (photo of each scan)
const db = new Promise((ok, fail) => {
  if (!("indexedDB" in globalThis)) { fail(new Error("This browser cannot store pages.")); return; }
  const r = indexedDB.open("account-scanner", 1);
  r.onupgradeneeded = () => { r.result.createObjectStore("scans", { keyPath: "id" }); r.result.createObjectStore("pages"); };
  r.onsuccess = () => ok(r.result);
  r.onerror = () => fail(r.error || new Error("Could not open this phone's storage."));
});
db.catch(() => {});                      // reported where it is used
async function idb(stores, mode, fn) {
  const d = await db;
  return new Promise((ok, fail) => {
    const tx = d.transaction(stores, mode);
    const req = fn(tx);
    tx.oncomplete = () => ok(req?.result);
    // a failed request aborts the transaction; an abort can also come on its own (disk full)
    tx.onabort = () => fail(tx.error || (req?.readyState === "done" && !req.error ? new Error("This page was deleted.") : new Error("The phone's storage refused the change (it may be full).")));
  });
}
// Update a saved page, but never bring back one that was deleted meanwhile.
const updateScan = (s) => idb("scans", "readwrite", (tx) => {
  const st = tx.objectStore("scans");
  const req = st.get(s.id);
  req.onsuccess = () => { if (req.result) st.put(s); else tx.abort(); };
  return req;
}).then((found) => { if (!found) throw new Error("This page was deleted."); });
const getScan = (id) => idb("scans", "readonly", (tx) => tx.objectStore("scans").get(id)).then(checkScan);
const allScans = () => idb("scans", "readonly", (tx) => tx.objectStore("scans").getAll()).then(rows => rows.map(checkScan));
const getPage = (id) => idb("pages", "readonly", (tx) => tx.objectStore("pages").get(id));
// a new page: its photo and its results are stored together, or not at all
const addScan = (s, blob) => idb(["scans", "pages"], "readwrite", (tx) => { tx.objectStore("pages").put(blob, s.id); return tx.objectStore("scans").put(s); });
// Every write to the phone's storage waits for the one before it, so a failed change is
// undone before the next one is stored: what is on screen is always what is stored.
let writes = Promise.resolve();
function serial(task) {
  const run = writes.then(task);
  writes = run.catch(() => {});
  return run;
}
const deleteScan = (id) => idb(["scans", "pages"], "readwrite", (tx) => { tx.objectStore("pages").delete(id); return tx.objectStore("scans").delete(id); });

// Usual prices, rebuilt from the saved pages every time (so a page corrected after saving
// teaches its corrected amounts, and nothing stale is kept). Oldest first: the newest 30 count.
// except: a page being double-checked, which must not vouch for its own readings.
async function priceBook(except = null) {
  const book = new PriceBook();
  let scans = [];
  try { scans = await allScans(); } catch { return book; }
  const when = (s) => s.created || "";   // when the page was read: re-saving does not reorder
  for (const s of scans.filter((x) => x.confirmed && x.id !== except).sort((x, y) => (when(x) < when(y) ? -1 : when(x) > when(y) ? 1 : 0))) {
    for (const e of s.result.entries) {
      if (verified(e) && e.amount && e.item && e.item !== "?") book.add(e.item, e.amount / (e.qty || 1));
    }
  }
  return book;
}
store.del("pricebook");                       // the old running list: replaced by the above

// ---- screens. The Android back button goes back one screen; screens that only
// make sense once (reading, saved) replace their entry instead of adding one.
const current = () => document.querySelector(".screen.active")?.dataset.screen;
// navGen changes on every screen change: a slow step that finishes after the user has
// moved on (Back, another page) sees that and does not pull them back.
let navGen = 0;
function show(name, how = "push", extra = {}) {
  navGen++;
  document.querySelectorAll(".screen").forEach((s) => s.classList.toggle("active", s.dataset.screen === name));
  const depth = history.state?.depth || 0;
  const state = { screen: name, ...extra };
  if (how === "push") history.pushState({ ...state, depth: depth + 1 }, "");
  else if (how === "replace") history.replaceState({ ...state, depth }, "");
  window.scrollTo(0, 0);
  if (name !== "results") releasePage();
  if (name === "start") loadDays();
}
window.addEventListener("popstate", (e) => {
  navGen++;
  closeSheet();
  const st = e.state || {};
  const name = st.screen || "start";
  if (name === "results" && st.scan) { if (scan?.id === st.scan && pageReady) show("results", "none", st); else openScan(st.scan, "none"); return; }
  if (name === "day" && st.day) { openDay(st.day, "none"); return; }
  if (name === "reading" && busy) { show("reading", "none"); return; }
  if (name === "review" && pending) { show("review", "none"); return; }
  if (name === "saved" && savedDay) { show("saved", "none"); return; }
  show(["start", "intro", "error"].includes(name) ? name : "start", "none");
});
// "Back" and "Scan another day" go home by unwinding history, so the phone's Back
// button never walks through the same screens again.
function goHome() {
  const depth = history.state?.depth || 0;
  if (depth > 0) history.go(-depth); else show("start", "replace");
}
document.querySelectorAll("[data-go]").forEach((b) => b.addEventListener("click", () => (b.dataset.go === "start" ? goHome() : show(b.dataset.go))));

function toast(msg, ms = 1800) {
  const t = $("#toast"); t.textContent = msg; t.hidden = false;
  clearTimeout(toast.t); toast.t = setTimeout(() => (t.hidden = true), ms);
}
function fail(err) { console.error(err); closeSheet(); $("#errorText").textContent = err.message || String(err); show("error", "replace"); }

// ---- images: decode, draw, export (with fallbacks for older phones)
const offscreenOK = (() => {
  try { return typeof OffscreenCanvas !== "undefined" && "convertToBlob" in OffscreenCanvas.prototype && !!new OffscreenCanvas(1, 1).getContext("2d"); } catch { return false; }
})();
function canvasOf(w, h) {
  if (offscreenOK) return new OffscreenCanvas(w, h);
  const c = document.createElement("canvas"); c.width = w; c.height = h; return c;
}
async function decode(blob) {
  if (typeof createImageBitmap === "function") { try { return await createImageBitmap(blob); } catch {} }
  const url = URL.createObjectURL(blob);
  try { const img = new Image(); img.src = url; await img.decode(); return img; } finally { URL.revokeObjectURL(url); }
}
async function toJpeg(c, quality) {
  const b = await (c.convertToBlob ? c.convertToBlob({ type: "image/jpeg", quality }) : new Promise((ok) => c.toBlob(ok, "image/jpeg", quality)));
  if (!b) throw new Error("This phone could not save the picture.");
  return b;
}

// ---- Start
$("#today").textContent = new Date().toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" });
const EMPTY_DAYS = $("#days").innerHTML;
let showAllDays = false;

async function loadDays() {
  let scans;
  try { scans = await allScans(); } catch (e) {
    $("#days").innerHTML = `<li class="muted">Saved pages can't be shown: ${esc(e.message)}</li>`;
    return;
  }
  const byDay = {};
  const drafts = [];
  for (const s of scans) {
    if (!s.confirmed) { drafts.push(s); continue; }
    const d = s.result.date.value;
    const r = (byDay[d] ||= { date: d, total: 0, pages: 0, unchecked: 0, ids: [] });
    r.total += s.result.total; r.pages += pageCount(s.result); r.unchecked += unreviewed(s); r.ids.push(s.id);
  }
  // drafts: pages read but not saved yet, newest first, so none get lost
  drafts.sort((a, b) => (a.created < b.created ? 1 : -1));
  $("#draftsBox").hidden = !drafts.length;
  $("#drafts").innerHTML = drafts.map((s) => `<li><button data-act="openscan" data-id="${esc(s.id)}"><span>${fmtDate(s.result.date.value)} · read ${esc(timeAgo(s.created))}<small><b class="st-check">To check ${s.result.stats.to_check}</b></small></span>
      <span>${cedis(s.result.total)}</span></button></li>`).join("");

  const all = Object.values(byDay).sort((a, b) => (a.date < b.date ? 1 : -1));
  const days = showAllDays ? all : all.slice(0, 14);
  if (!all.length) { $("#days").innerHTML = EMPTY_DAYS; return; }
  $("#days").innerHTML = days.map((d) => `<li><button data-act="openday" data-day="${esc(d.date)}"><span>${fmtDate(d.date)}${d.pages > 1 ? ` · ${d.pages} pages` : ""}<small>${d.unchecked ? `<b class="st-check">Unverified ${d.unchecked}</b>` : '<b class="st-ok">Checked</b>'}</small></span>
      <span>${cedis(d.total)}</span></button></li>`).join("")
    + (all.length > days.length ? `<li><button class="btn link" data-act="alldays">Show all ${all.length} days</button></li>` : "");
}
function timeAgo(iso) {
  const m = Math.round((Date.now() - Date.parse(iso)) / 60000);
  if (!(m >= 0)) return "";
  if (m < 60) return m <= 1 ? "just now" : `${m} min ago`;
  if (m < 60 * 24) return `${Math.round(m / 60)} h ago`;
  return new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
}

// A day: one page opens straight away; more than one shows the list of pages.
async function openDay(day, how = "push") {
  const gen = ++navGen;
  let scans;
  try { scans = await dayScans(day); } catch (e) { if (gen === navGen) toast("Could not open this day: " + e.message, 4000); return; }
  if (gen !== navGen) return;
  if (!scans.length) { toast("Nothing is saved for this day any more."); if (how === "none") show("start", "none"); return; }
  if (scans.length === 1 && how === "push") { openScan(scans[0].id); return; }
  const sum = summarise(scans);
  $("#dayTitle").dataset.day = day;
  $("#dayTitle").textContent = fmtDate(day);
  $("#dayTotal").textContent = (sum.unchecked ? "Estimate " : "") + cedis(sum.total);
  $("#dayNote").textContent = scans.length + " photos / " + `${sum.pages} page${sum.pages > 1 ? "s" : ""}${sum.unchecked ? ` · ${sum.unchecked} not checked` : ""}`;
  $("#dayPages").innerHTML = scans.map((s, i) => `<li><button data-act="openscan" data-id="${esc(s.id)}"><span>Scan ${i + 1}${pageCount(s.result) === 2 ? " (2 sides)" : ""} · ${s.result.entries.length} lines<small>${unreviewed(s) ? `<b class="st-check">Unverified ${unreviewed(s)}</b>` : '<b class="st-ok">Checked</b>'}</small></span>
      <span>${cedis(s.result.total)}</span></button></li>`).join("");
  setCsvLink($("#dayCsvLink"), day, scans);
  show("day", how, { day });
}

// First run: explain before the phone asks for the camera.
$("#scanBtn").addEventListener("click", (e) => {
  if (!store.get("seenIntro")) { e.preventDefault(); show("intro"); }
});
// secondFor: the page a second photo is for (double-check), or null for a new page
let secondFor = null;
let batch = null, selectedPhoto = 0;
let layout = {mode:"full",fold:50};
const modes = {full:"Whole photo",both:"Left + right",left:"Left only",right:"Right only"};
function showLayouts() {
  const multiple = !secondFor && batch?.remaining && batch.sameDate;
  const tabs = $("#photoTabs");
  tabs.hidden = !multiple;
  if (multiple) {
    tabs.innerHTML = batch.layouts.map((l,i) =>
      '<button data-photo="' + i + '" aria-current="' + (selectedPhoto === i) + '">Photo ' +
      (batch.saved+i+1) + '<small>' + (l.viewed ? modes[l.mode] : "Set up") + '</small></button>').join("");
  }
  $("#nextLayout").hidden = !multiple || selectedPhoto === batch.queue.length-1;
  if (multiple) $("#nextLayout").textContent = "Set up photo " + (batch.saved+selectedPhoto+2);
  $("#readAllBox").hidden = !multiple;
  $("#usePhotoBtn").hidden = !!multiple;
  const unseen = multiple ? batch.layouts.findIndex((item,i) => i !== selectedPhoto && !item.viewed) : -1;
  $("#readAllBtn").hidden = unseen >= 0;
  $("#readAllBtn").textContent = "Scan all " + (batch?.queue.length || 1) + " photos";
  if (unseen >= 0) {
    $("#nextLayout").hidden = false;
    $("#nextLayout").textContent = "Set up photo " + (batch.saved+unseen+1);
  }
  $("#readAllHint").textContent = unseen >= 0 ? "Check each photo before scanning them together." : "Tap a photo number to change its divider. Each photo keeps its own settings.";
  for (const button of document.querySelectorAll("[data-layout]")) {
    button.setAttribute("aria-pressed",String(button.dataset.layout === layout.mode));
    button.disabled = !!secondFor && button.dataset.layout !== layout.mode;
  }
}
$("#photoTabs").addEventListener("click", e => {
  const button = e.target.closest("[data-photo]");
  if (button && !busy) nextPhoto(Number(button.dataset.photo));
});
$("#nextLayout").addEventListener("click", () => {
  const next = batch.layouts.findIndex((item,i) => i !== selectedPhoto && !item.viewed);
  nextPhoto(next < 0 ? selectedPhoto+1 : next);
});
$("#layoutOptions").addEventListener("click", e => {
  const button = e.target.closest("[data-layout]");
  if (!button || secondFor || busy) return;
  layout.mode = button.dataset.layout;
  previewFold();
  showLayouts();
});
$("#sameDate").addEventListener("change", () => {
  if (!batch) return;
  batch.sameDate = $("#sameDate").checked;
  if (!batch.sameDate && selectedPhoto) { nextPhoto(); return; }
  updateBatch();
});
$("#sharedDate").addEventListener("change", () => {
  if (batch) batch.day = $("#sharedDate").value;
  updateBatch();
});
function updateBatch() {
  const ask = !!batch && !secondFor && !!(batch.remaining || batch.saved || batch.day || batch.askDate);
  $("#sameDateBox").hidden = !ask;
  if (ask) {
    batch.askDate = true;
    if (batch.day == null) {
      const now = new Date();
      batch.day = new Date(now.getTime() - now.getTimezoneOffset()*60000).toISOString().slice(0,10);
    }
    $("#sameDate").checked = batch.sameDate;
    $("#sharedDateLabel").hidden = !batch.sameDate;
    $("#separateHint").hidden = batch.sameDate;
    $("#sharedDate").value = batch.day;
  }
  showLayouts();
  $("#batchControls").hidden = !!secondFor;
  $("#skipPhoto").hidden = !batch?.remaining;
  if (!batch) return;
  $("#batchStatus").textContent = "Photo " + (batch.saved + selectedPhoto + 1) + " of " + (batch.saved + batch.queue.length)
    + (batch.sameDate && batch.day ? " / " + fmtDate(batch.day) : " / Check the date on each photo");
}
function nextPhoto(index = 0) {
  if (!batch?.queue[index] || busy) return;
  selectedPhoto = index;
  layout = batch.layouts[index];
  $("#fold").value = layout.fold;
  reviewPhoto(batch.queue[index]);
}
for (const id of ["#cameraInput", "#galleryInput", "#introCameraInput", "#secondInput",
                  "#moreCamera", "#moreGallery", "#nextCamera", "#nextGallery", "#dayCamera", "#dayGallery"]) {
  $(id).addEventListener("change", (e) => {
    const files = Array.from(e.target.files);
    e.target.value = "";
    if (!files.length || busy) return;
    store.set("seenIntro", true);
    if (id.startsWith("#more")) {
      if (!batch || secondFor) return;
      if (batch.likelyRepeat(files) && !confirm("A photo looks like one already selected. Add it again and count its sales twice?")) return;
      batch.append(files);
      window.scrollTo(0, 0);
      updateBatch();
      toast(files.length + " added. " + batch.queue.length + " photos to read.");
      return;
    }
    if (id === "#cameraInput" && current() === "review") {
      if (!secondFor && batch) { batch.queue[selectedPhoto] = files[0]; batch.seen.add(batch.key(files[0])); }
      reviewPhoto(files[0]);
      return;
    }
    if (id === "#secondInput") {
      if (!scan) return;
      secondFor = scan.id;
      layout = {mode:scan.result.spread ? scan.result.spread.mode || "both" : "full", fold:scan.result.spread?.fold || 50};
      $("#fold").value = layout.fold;
      reviewPhoto(files[0]);
      return;
    }
    secondFor = null;
    const day = id.startsWith("#next") ? savedDay.day : id.startsWith("#day") ? $("#dayTitle").dataset.day : null;
    batch = new PhotoBatch(files, day);
    nextPhoto();
  });
}
$("#skipPhoto").addEventListener("click", () => {
  if (batch?.remaining && !busy && confirm("Skip this photo without adding its sales?")) {
    batch.queue.splice(selectedPhoto,1);
    batch.layouts.splice(selectedPhoto,1);
    nextPhoto(Math.min(selectedPhoto,batch.queue.length-1));
  }
});

// ---- Photo review: quick quality checks before the slow read
let pending = null, pendingQuality = null, pendingPage = null, pendingFailed = false;

function previewFold() {
  const both = layout.mode !== "full";
  $("#preview").classList.toggle("divided",both);
  $("#foldControls").hidden = !both;
  if (!pendingPage) return;
  const canvas = $("#preview"), ctx = canvas.getContext("2d");
  ctx.drawImage(pendingPage, 0, 0, canvas.width, canvas.height);
  if (both) {
    const x = canvas.width * layout.fold / 100;
    ctx.fillStyle = "rgba(20,16,22,0.66)";
    if (layout.mode === "left") ctx.fillRect(x,0,canvas.width-x,canvas.height);
    if (layout.mode === "right") ctx.fillRect(0,0,x,canvas.height);
    ctx.fillStyle = "white";
    ctx.fillRect(x-4, 0, 8, canvas.height);
    ctx.fillStyle = "#811f3b";
    ctx.fillRect(x-2, 0, 4, canvas.height);
  }
}
$("#fold").addEventListener("input", () => {
  layout.fold = Number($("#fold").value);
  previewFold();
});
function dragFold(e) {
  if (!pendingPage || layout.mode === "full") return;
  const canvas = $("#preview"), rect = canvas.getBoundingClientRect();
  const width = Math.min(rect.width,rect.height * canvas.width / canvas.height);
  const fraction = (e.clientX - rect.left - (rect.width-width)/2) / width;
  layout.fold = Math.max(10,Math.min(90,Math.round(200*fraction)/2));
  $("#fold").value = layout.fold;
  previewFold();
}
$("#preview").addEventListener("pointerdown", e => {
  if (layout.mode === "full") return;
  e.target.setPointerCapture(e.pointerId);
  dragFold(e);
});
$("#preview").addEventListener("pointermove", e => {
  if (e.target.hasPointerCapture(e.pointerId)) dragFold(e);
});

async function preparePage(file) {
    // the page image, at most 3000 px (same as the laptop version); decoded once and
    // kept for the read, so a big photo is not decoded twice
    const bmp = await decode(file);
    const W = bmp.width, H = bmp.height;
    const s = Math.min(1, 3000 / Math.max(W, H));
    const page = canvasOf(Math.round(W * s), Math.round(H * s));
    page.getContext("2d").drawImage(bmp, 0, 0, page.width, page.height);
    bmp.close?.();
    return {page,W,H};
}

async function reviewPhoto(file) {
  if (busy) { toast("Still reading the last page. Please wait.", 3000); return; }
  updateBatch();
  pending = file; pendingQuality = null; pendingPage = null; pendingFailed = false;
  $("#preview").width = 1; $("#preview").height = 1;
  previewFold();
  // the intro (first run) is replaced too: Back from here goes to the start
  show("review", ["review", "intro", "results"].includes(current()) ? "replace" : "push");
  $("#reviewTitle").textContent = secondFor ? "Check the second photo" : batch?.remaining ? "Set up photo " + (batch.saved + selectedPhoto + 1) : "Check the photo";
  $("#checks").innerHTML = "<li class='muted'>Checking…</li>";
  warmUp().catch(() => {});                   // start loading the reader in the background
  try {
    const {page,W,H} = await preparePage(file);
    if (pending !== file) return;             // another photo was chosen meanwhile
    const canvas = $("#preview");
    const scale = Math.min(1, 900 / Math.max(page.width, page.height));
    canvas.width = Math.round(page.width * scale); canvas.height = Math.round(page.height * scale);
    canvas.getContext("2d").drawImage(page, 0, 0, canvas.width, canvas.height);
    const q = { ...quality(page), W, H };
    if (pending !== file) return;
    const items = [
      q.sharp >= 300 ? ["Sharp", ""] : ["Looks blurry. Tap the figures to focus, then hold still.", "bad"],
      q.mean >= 70 ? ["Bright enough", ""] : ["Too dark. Move to better light.", "bad"],
      q.glare < 0.08 ? ["No strong glare", ""] : ["Glare on the page. Tilt the phone a little.", "bad"],
      Math.max(W, H) >= 2000 && Math.min(W, H) >= 1100 ? [`Big enough (${W}×${H})`, ""] : [`Small photo (${W}×${H}). Use the camera at full size.`, "bad"],
    ];
    if (q.shadow) items.push(["Uneven light. Move the phone shadow off the figures and retake.", "bad"]);
    $("#checks").innerHTML = items.map(([t, c]) => `<li class="${c}">${t}</li>`).join("");
    const bad = items.some(([, c]) => c);
    $("#retakeBtn").className = bad ? "btn primary" : "btn outline";
    $("#usePhotoBtn").className = bad ? "btn outline" : "btn primary";
    $("#usePhotoBtn").textContent = bad ? "Use anyway →" : "Use photo →";
    pendingQuality = q; pendingPage = page; layout.viewed = true; showLayouts(); previewFold();   // only now is the photo ready to read
  } catch (e) {
    if (pending !== file) return;
    pendingFailed = true;
    $("#checks").innerHTML = "<li class='bad'>This photo could not be opened. Take it again, or choose another.</li>";
  }
}

function quality(src) {
  const w = 512, h = Math.round((src.height / src.width) * 512);
  const c = canvasOf(w, h);
  const ctx = c.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(src, 0, 0, w, h);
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
  return { shadow: pageLighting(g, w, h), sharp: s2 / n - (s / n) ** 2, mean: sum / (w * h), glare: bright / (w * h) };
}

// Retake keeps the current photo until a new one is actually taken.
$("#retakeBtn").addEventListener("click", () => $("#cameraInput").click());
$("#usePhotoBtn").addEventListener("click", () => {
  if (!pending) { show("start", "replace"); return; }
  if (!pendingPage) { toast(pendingFailed ? "This photo could not be opened. Take it again." : "Still opening the photo…"); return; }
  if (!secondFor && batch?.askDate && batch.sameDate && !batch.day) { toast("Select a sales date first."); return; }
  readPhoto(pending, pendingQuality, pendingPage, secondFor, {...layout});
  secondFor = null;
});

// ---- The reader (loaded once, then kept)
let ocrPromise = null;
function warmUp(progress) {
  if (!ocrPromise) {
    const p = personalModel()
      .then((amountModel) => createOCR({ base: "./", amountModel, onProgress: (stage, p) => { warmUp.last = [stage, p]; warmUp.listener?.(stage, p); } }))
      .catch((e) => { if (ocrPromise === p) ocrPromise = null; throw e; });   // a later start is not undone
    ocrPromise = p;
  }
  if (progress) { warmUp.listener = progress; if (warmUp.last) progress(...warmUp.last); }
  return ocrPromise;
}

// ---- Teach it your handwriting: export saved lines, load a reader trained on them.
// The personal reader is kept in this phone's storage only (never uploaded).
const PERSONAL = { cache: "acct-personal-reader", key: "personal-amount.onnx" };
async function personalModel() {
  try {
    const r = await (await caches.open(PERSONAL.cache)).match(PERSONAL.key);
    return r ? await r.arrayBuffer() : null;
  } catch { return null; }
}
async function showModelNote() {
  let m = store.get("personalModel");
  if (m && !(await personalModel())) { store.del("personalModel"); m = null; }   // the phone cleared its storage
  const note = $("#modelNote");
  note.hidden = !m;
  if (m) note.innerHTML = `Using your own reader (${esc(m.name)}, loaded ${esc(new Date(m.at).toLocaleDateString("en-GB"))}). <button class="btn link" id="modelRemove">Remove</button>`;
}
$("#modelInput").addEventListener("change", async (ev) => {
  const f = ev.target.files?.[0]; ev.target.value = "";
  if (!f) return;
  try {
    if (f.size > 20e6 || !/\.onnx$/i.test(f.name)) throw new Error("That is not a reader file (.onnx).");
    toast("Checking the reader…", 60000);
    const bytes = await f.arrayBuffer();
    const ocr = await warmUp();
    await ocr.setAmountModel(bytes);        // throws (and keeps the old reader) if it is not an amount reader
    await (await caches.open(PERSONAL.cache)).put(PERSONAL.key, new Response(bytes));
    store.set("personalModel", { name: f.name, at: Date.now() });
    await showModelNote();
    toast("Your reader is loaded. It is used from the next page.", 3000);
  } catch (e) { toast(e.message || "Could not load that file.", 4000); }
});
$("#modelNote").addEventListener("click", async (ev) => {
  if (ev.target.id !== "modelRemove") return;
  try { await caches.delete(PERSONAL.cache); } catch {}
  store.del("personalModel");
  if (ocrPromise) { try { await (await ocrPromise).setAmountModel(null); } catch {} }
  await showModelNote();
  toast("Back to the general reader.");
});
showModelNote();

const EXPORT_MAX = 3000;
const LOCAL = ["localhost", "127.0.0.1"].includes(location.hostname);   // developer test hooks only run here
if (LOCAL) window.__priceBook = async () => JSON.stringify((await priceBook()).toJSON());   // test hook
const blobToDataURL = (b) => new Promise((ok, no) => { const r = new FileReader(); r.onload = () => ok(r.result); r.onerror = () => no(r.error); r.readAsDataURL(b); });
$("#exportBtn").addEventListener("click", async () => {
  const btn = $("#exportBtn");
  if (btn.disabled) return;
  btn.disabled = true;
  const label = btn.textContent;
  try {
    // newest saved pages first, at most EXPORT_MAX amounts (keeps the file and the phone's memory small)
    const scans = (await allScans()).filter((s) => s.confirmed).sort((a, b) => (a.id < b.id ? 1 : -1));
    const crops = [];
    let done = 0, skipped = 0;
    for (const s of scans) {
      done++;
      if (crops.length >= EXPORT_MAX) break;
      // lines the owner saved as right (checked by eye or corrected by hand), where the
      // amount was actually seen: a guessed spot for a missing amount may show empty paper
      const lines = s.result.entries.filter((e) => e.spot && e.raw_amount != null && e.amount != null
        && verified(e) && Number.isInteger(e.amount));
      if (!lines.length) continue;
      let px;
      try {
        const blob = await getPage(s.id);
        if (!blob) { skipped++; continue; }
        btn.textContent = `Preparing… page ${done} of ${scans.length}`;
        const pic = await decode(blob);
        px = pixelsOf(pic);
        pic.close?.();
      } catch (e) { console.warn("page skipped", s.id, e); skipped++; continue; }
      for (const e of lines.slice(0, EXPORT_MAX - crops.length)) {
        const im = cropAmount(px, e.spot, 64);
        const c = canvasOf(im.width, im.height);
        c.getContext("2d").putImageData(im, 0, 0);
        const png = await (c.convertToBlob ? c.convertToBlob({ type: "image/png" }) : new Promise((ok) => c.toBlob(ok, "image/png")));
        if (!png) continue;
        crops.push({ image: await blobToDataURL(png), value: e.amount, read_as: e.raw_amount || "", item: e.item, date: s.result.date?.value || "" });
      }
    }
    if (!crops.length) { toast("Nothing to export yet: save a few pages first.", 3500); return; }
    const file = new Blob([JSON.stringify({ kind: "account-scanner-training", version: 1, made: new Date().toISOString(), crops })], { type: "application/json" });
    const a = Object.assign(document.createElement("a"), { href: URL.createObjectURL(file), download: `account-scanner-training-${new Date().toISOString().slice(0, 10)}.json` });
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    toast(`Exported ${crops.length} amounts from your saved pages.${skipped ? ` ${skipped} page(s) could not be opened.` : ""}`, 3500);
  } catch (e) {
    console.error(e);
    toast("Could not export: " + (e.message || e), 4000);
  } finally {
    btn.disabled = false;
    btn.textContent = label;
  }
});

const STAGES = ["loading", "detect", "read", "totals"];
function setStage(stage) {
  const idx = STAGES.indexOf(stage);
  document.querySelectorAll("#steps li").forEach((li) => {
    const i = STAGES.indexOf(li.dataset.stage);
    li.className = i < idx ? "done" : i === idx ? "now" : "";
  });
}
let shown = 0;
function bump(p) { shown = Math.max(shown, p); $("#progressBar").style.width = Math.round(shown * 100) + "%"; }

$("#readAllBtn").addEventListener("click", async () => {
  if (!batch?.remaining || busy || secondFor) return;
  if (!pendingPage || !batch.day) { toast("Check the photo and select the sales date."); return; }
  const group = batch;
  const unseen = group.layouts.flatMap((l,i) => l.viewed ? [] : [i]);
  if (unseen.length) {
    nextPhoto(unseen[0]);
    toast("Check this photo's layout, then tap Scan all.",3000);
    return;
  }
  const previewIndex = selectedPhoto;
  const preview = pendingPage, previewQuality = pendingQuality;
  group.drafts = [];
  busy = true;
  show("reading", "replace");
  try {
    for (const [i, file] of group.queue.entries()) {
      if (current() !== "reading" || batch !== group) break;
      $("#readingTitle").textContent = "Reading photo " + (i+1) + " of " + group.queue.length;
      const {page,W,H} = i !== previewIndex ? await preparePage(file) : {page:preview};
      if (current() !== "reading" || batch !== group) break;
      const q = i !== previewIndex ? {...quality(page), W,H} : previewQuality;
      const draft = await readPhoto(file,q,page,null,group.layouts[i],group);
      group.drafts.push(draft);
    }
  } catch (err) {
    toast("Stopped at photo " + (group.drafts.length+1) + ". " + err.message, 6000);
  } finally {
    busy = false;
  }
  if (current() !== "reading" || group !== batch) return;
  if (!group.drafts.length) { nextPhoto(); return; }
  group.scanId = group.drafts[0].id;
  store.set("openScan",group.scanId);
  await openResults(group.drafts[0],"replace");
});

async function readPhoto(file, q, page, into = null, setup = {mode:"full",fold:50}, group = null) {
  if (!group && busy) { show("reading", "replace"); return; }
  if (!group) $("#readingTitle").textContent = "Reading the page...";
  busy = true;
  releasePage();
  show("reading", "replace");                 // Back from here goes to the start, not to this photo again
  shown = 0; bump(0.02);
  try {
    const src = $("#preview"), dst = $("#readingThumb");
    dst.width = src.width; dst.height = group ? Math.round(src.width * page.height / page.width) : src.height;
    try { dst.getContext("2d").drawImage(group ? page : src, 0, 0, dst.width, dst.height); } catch {}
    const firstTime = !store.get("readerCached");
    $("#readingNote").textContent = firstTime
      ? "First time only: downloading the reader (about 25 MB). After this it works offline."
      : "Keep this screen open. It takes about 15–60 seconds, depending on the phone.";
    setStage("loading");
    const ocr = await warmUp((stage, p) => { if (stage === "loading") bump(0.02 + p * 0.18); });
    store.set("readerCached", true);
    $("#readingNote").textContent = "Keep this screen open. It takes about 15–60 seconds, depending on the phone.";

    const t0 = performance.now();
    const takenAt = file.lastModified ? new Date(file.lastModified) : new Date();
    const book = await priceBook(into);
    const regions = scanRegions(page.width,setup);
    async function readSide(page, index) {
      const res = await ocr.read(page, (stage, p) => { setStage(stage); bump(0.2 + (index + p) * 0.75 / regions.length); }, { twice: true });
      // second opinion on every amount (and on lines where none was found) from our own amount reader
      let second = null;
      if (ocr.hasAmountReader) {
        try { second = await ocr.readAmounts(page, readingSpots(res.tokens, res.width, res.height)); }
        catch (e) { console.warn("amount reader failed; using the first reading only", e); }
      }
      const evidence = new Map();
      const result = analyse(res.tokens, res.width, res.height, { takenAt, book, second, evidence });
      try { await verifyPage(ocr, page, result, evidence); }
      catch (err) {
        console.warn("Close-up check failed", err);
        result.warnings.push({code:"verification", severity:"warn", message:"Extra figure checks were unavailable. Check the photo for missed lines."});
      }
      try {
        const ctx = page.getContext("2d");
        for (const e of result.entries) {
          if (possibleStrike(ctx, e)) e.strike = true;
        }
      } catch {
        result.warnings.push({code: "strike", severity: "warn", message: "Check for crossed-out lines manually."});
      }
      if (!second || res.stats.retryFailed) result.warnings.push({
        code: "limited_read", severity: "warning",
        message: "Some reading checks were unavailable. Review the figures against the photo before saving."
      });
      if (LOCAL) window.__lastRead = { tokens: res.tokens, width: res.width, height: res.height, second };   // for the test hook
      return result;
    }
    let result;
    if (setup.mode !== "full") {
      const split = Math.round(page.width * setup.fold / 100);
      const side = canvasOf(regions[0].width, page.height);
      const halves = {};
      try {
        for (const [index,region] of regions.entries()) {
          $("#readingNote").textContent = "Reading " + region.side + " column";
          side.width = region.width;
          side.getContext("2d").drawImage(page, region.x, 0, region.width, page.height, 0, 0, region.width, page.height);
          halves[region.side] = await readSide(side, index);
        }
      } finally { side.width = side.height = 1; }
      result = joinSpread(halves.left, halves.right, split);
      result.spread.fold = setup.fold;
    } else result = await readSide(page, 0);
    setStage("totals");
    result.warnings = [...qualityWarnings(q), ...result.warnings];
    result.stats.ocr_seconds = Math.round((performance.now() - t0) / 100) / 10;
    result.stats.backend = ocr.backend;

    if (into) {
      // a second photo of a page already read: merge the two readings into that page
      let merged = null;
      await serial(async () => {
        const s = await getScan(into);
        if (!s) return;
        s.result = mergeResults(s.result, result);
        checkScan(s);
        await updateScan(s);
        merged = s;
        // the page open on screen is now this one, so a later edit saves the merged page
        // (not the copy from before the merge)
        if (scan?.id === into) { scan = s; if (current() === "results") render(); }
      });
      if (merged) {
        bump(1);
        busy = false;
        const n = merged.result.stats;
        toast(`Double-checked: ${n.differ} line${n.differ === 1 ? "" : "s"} read differently${n.only_second ? `, ${n.only_second} new` : ""}${n.only_first ? `, ${n.only_first} not in the new photo` : ""}.`, 4000);
        // back to that page's results (the screen this photo was taken from), now merged
        if (current() === "reading") history.back();
        return;
      }
      // the page was deleted meanwhile: keep this reading as a page of its own
    }

    const id = new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 14) + "-" + Math.random().toString(36).slice(2, 6);
    const blob = await toJpeg(page, 0.88);
    const s = { id, created: new Date().toISOString(), confirmed: false, result };
    if (group) group.applyDate(s.result);
    else if (batch?.current === file) {
      batch.applyDate(s.result);
      batch.scanId = id;
    }
    checkScan(s);
    await addScan(s, blob);
    if (group) return s;
    store.set("openScan", id);
    bump(1);
    busy = false;
    if (current() === "reading") await openResults(s, "replace");
    else { toast("The page has been read. Find it under “Not saved yet”.", 4000); if (current() === "start") loadDays(); }
  } catch (e) {
    if (group) throw e;
    const msg = "Could not read the photo: " + (e.message || e);
    if (current() === "reading") fail(new Error(msg));
    else toast(msg, 5000);                    // the user has moved on: don't take over their screen
  } finally {
    if (!group) busy = false;
    if (pending === file) { pending = null; pendingPage = null; pendingQuality = null; }
  }
}

function qualityWarnings(q) {
  if (!q) return [];
  const w = [];
  if (Math.max(q.W, q.H) < 2000 || Math.min(q.W, q.H) < 1100) w.push({ code: "small", severity: "warn", message: "The photo is small. Use the phone's camera at full resolution." });
  if (q.shadow) w.push({ code: "shadow", severity: "warn", message: "Uneven lighting. Check the figures in shaded areas." });
  if (q.sharp < 300) w.push({ code: "blur", severity: "warn", message: "The photo looks blurry. Hold the phone still, or wipe the lens." });
  if (q.mean < 70) w.push({ code: "dark", severity: "warn", message: "The photo is dark. Move to better light." });
  if (q.glare >= 0.08) w.push({ code: "glare", severity: "info", message: "There is glare on the page. Tilt the phone a little." });
  return w;
}

// ---- Results & correction
let scan = null, tab = "check", pageBitmap = null, pageReady = false;
const cropCache = new Map();

function releasePage() {
  cropCache.forEach((p) => p.then((u) => u && URL.revokeObjectURL(u))); cropCache.clear();
  pageBitmap?.close?.(); pageBitmap = null; pageReady = false;
}

async function openScan(id, how = "push") {
  const gen = ++navGen;
  let s = null;
  try { s = await getScan(id); } catch (e) { if (gen === navGen) toast("Could not open that page: " + e.message, 4000); return; }
  if (gen !== navGen) return;
  if (s) await openResults(s, how);
  else { toast("That page is no longer on this phone."); if (how === "none") show("start", "none"); }
}

let previousSales = null;
async function openResults(s, how = "push") {
  previousSales = null;
  releasePage();
  if (scan?.id !== s.id) $("#cashInput").value = "";
  scan = s; tab = toCheck().length ? "check" : "all";
  show("results", how, { scan: s.id });
  pageReady = true;
  render();                                   // the figures never wait for the photo
  try {
    const blob = await getPage(s.id);
    const bmp = blob ? await decode(blob) : null;
    if (bmp && scan === s && current() === "results" && !pageBitmap) { pageBitmap = bmp; fillCrops(); } else bmp?.close?.();
  } catch { toast("The photo of this page could not be opened. The figures are fine.", 3500); }
}
const entries = () => scan.result.entries;
const automatic = () => entries().filter(e => e.status === "ok" && !verified(e));
$("#reviewAll").addEventListener("click", async () => {
  const pending = automatic();
  tab = "check";
  await commit(() => pending.forEach(e => { e.status = "check"; }),
               () => pending.forEach(e => { e.status = "ok"; }));
});
const held = e => e.status === "check" && e.amount == null && e.held != null;
const toCheck = () => entries().filter(e => e.status === "check").sort((a, b) =>
  Number(held(b)) - Number(held(a)) || (b.held || 0) - (a.held || 0));

function recount() {
  const r = scan.result;
  checkScan(scan);
  r.stats.to_check = r.entries.filter((e) => e.status === "check").length;
  r.stats.lines = r.entries.length;
}

function listPhotos(target, sum, activeId, waiting = 0) {
  const partial = waiting || sum.missing;
  const label = partial ? "Partial day total" : sum.unchecked || sum.photos.some(s => !s.confirmed) ? "Day estimate" : "Day total";
  const lines = sum.photos.map((s, i) => {
    const state = s.id === activeId ? "reviewing" : s.confirmed ? "saved" : "to review";
    const sides = sideTotals(s.result).map(part => {
      const name = part.side === "left" ? "Left" : part.side === "right" ? "Right" : "Added";
      return name + " " + (part.skipped ? "skipped" : cedis(part.total));
    });
    return "<div><span>Photo " + (i+1) + " / " + state + (pageCount(s.result) === 2 ? " (2 sides)" : "") +
      "</span><span>" + cedis(s.result.total) + "</span></div>" +
      (sides.length ? '<div class="sides">' + sides.join(" / ") + "</div>" : "");
  });
  target.innerHTML = lines.join("") + "<div><strong>" + label + "</strong><strong>" + cedis(sum.total) + "</strong></div>";
}

function renderPhotoTotals() {
  const day = scan.result.date.value;
  const target = $("#photoTotals");
  if (previousSales?.day !== day) {
    const request = previousSales = {day};
    target.hidden = false;
    target.textContent = "Checking saved photos...";
    dayScans(day).then(scans => {
      if (previousSales !== request) return;
      request.scans = scans;
      if (current() === "results") renderPhotoTotals();
    }).catch(() => {
      if (previousSales === request) target.textContent = "Could not load earlier photos. Only this photo is shown.";
    });
    return;
  }
  if (!previousSales.scans) return;
  const group = batch?.scanId === scan.id ? batch : null;
  const others = group?.drafts?.slice(1) || [];
  const sum = photoSummary([...previousSales.scans, ...others],scan);
  const waiting = (group?.remaining || 0) - others.length;
  target.hidden = sum.photos.length < 2 && !waiting;
  listPhotos(target, sum, scan.id, waiting);
}

function render() {
  const r = scan.result;
  $("#dateChip").textContent = "Edit date · " + fmtDate(r.date.value);
  $("#dateSource").textContent = { page: "read from the page", "page (year from photo date)": "from the page; year from photo date", photo: "from the photo's date", batch: "selected sales date", user: "set by you" }[r.date.source] || r.date.source;
  const nCheck = toCheck().length;
  $("#total").textContent = cedis(r.total);
  const auto = automatic().length;
  const checked = entries().filter(verified).reduce((sum, e) => sum + (e.amount || 0), 0);
  const missing = toCheck().filter(e => e.amount == null).length;
  $("#pageLabel").textContent = missing ? "PARTIAL TOTAL" : auto || nCheck ? "ESTIMATED TOTAL" : "TOTAL";
  $("#totalNote").textContent = `${missing ? missing + " omitted | " : ""}Verified by you: ${cedis(checked)} | ${nCheck} to check | ${auto} auto-read`;
  $("#reviewAll").hidden = !auto;
  $("#reviewAll").textContent = `Review ${auto} auto-read line${auto === 1 ? "" : "s"} against photo`;
  $("#nCheck").textContent = nCheck; $("#nAll").textContent = entries().length;
  $("#tabCheck").setAttribute("aria-selected", tab === "check"); $("#tabAll").setAttribute("aria-selected", tab === "all");
  $("#checkList").hidden = tab !== "check"; $("#allList").hidden = tab !== "all";
  $("#warnings").innerHTML = (r.warnings || []).map((w) => `<div class="warn">${esc(w.message)}</div>`).join("");
  if (missing) {
    const omitted = toCheck().filter(e => e.amount == null).map(e => "Column " + e.column + ", line " + e.row + " (" + e.item + ")");
    $("#warnings").insertAdjacentHTML("afterbegin", '<div class="warn">Left out of this total: ' + esc(omitted.join(" / ")) + '</div>');
  }
  for (const e of entries().filter(e => e.status === "excluded")) {
    $("#warnings").insertAdjacentHTML("beforeend", `<div class="warn">Excluded: column ${e.column}, line ${e.row} &middot; ${esc(e.item)} ${amt(e.amount)}
      <button class="btn link" data-act="restore" data-id="${esc(e.id)}">Restore to review</button></div>`);
  }
  const active = batch?.scanId === scan.id ? batch : null;
  const remaining = active?.remaining || 0;
  const waiting = remaining - Math.max(0,(active?.drafts?.length || 0)-1);
  const position = active && (remaining || active.saved) ? "Batch photo " + (active.saved+1) + " of " + (active.saved+1+remaining) : "This photo";
  $("#pageLabel").textContent = position + " / " + $("#pageLabel").textContent;
  renderPhotoTotals();
  $("#batchNote").hidden = !remaining;
  $("#batchNote").textContent = waiting ? waiting + " more to scan. They are not included yet." : remaining + " more to review. Save each photo to include it in the final total.";
  $("#saveBtn").textContent = remaining ? "Save & next photo (" + remaining + " left)" : scan.confirmed ? "Save changes" : "Confirm & save";
  const summary = $("#spreadSummary");
  summary.hidden = !r.spread;
  if (r.spread) {
    summary.innerHTML = sideTotals(r).map(part => {
      const label = part.side === "left" ? "Left column" : part.side === "right" ? "Right column" : "Added by hand";
      return "<div><span>" + label + "</span><span>" + (part.skipped ? "Skipped" :
        part.count + " counted / " + cedis(part.total)) + "</span></div>";
    }).join("");
  }
  $("#deleteBtn").textContent = r.spread ? "Delete this photo" : "Delete this page";
  $("#secondLabel").textContent = r.spread ? "Double-check this photo" : (r.stats.photos || 1) > 1 ? "Add another photo of this page" : "Double-check with a second photo";
  renderCheck(); renderAll(); updateCash(); fillCrops();
}

// Crops of each line, cut from the saved page photo on the phone.
function cropUrl(e) {
  if (!e.bbox || !pageBitmap) return Promise.resolve("");
  if (cropCache.has(e.id)) return cropCache.get(e.id);   // done, or still being cut
  let [x0, y0, x1, y1] = e.bbox;
  // A vertical fragment from the facing page can make the box many rows tall.
  if (e.strike && e.spot) {
    const ys = e.spot.map(p => p[1]);
    const h = Math.max(...ys) - Math.min(...ys);
    if (h > 0 && y1 - y0 > 2 * h) {
      y0 = Math.floor(Math.min(...ys) - h * 0.25);
      y1 = Math.ceil(Math.max(...ys) + h * 0.25);
    }
  }
  const same = entries().filter((x) => x.bbox && x.column === e.column).map((x) => x.bbox);
  if (same.length) {   // widen to the whole column so name, qty and amount are all in view
    const k = Math.floor(same.length / 10);
    x0 = Math.min(x0, same.map((b) => b[0]).sort((a, b) => a - b)[k]);
    x1 = Math.max(x1, same.map((b) => b[2]).sort((a, b) => a - b)[same.length - 1 - k]);
  }
  const pad = 30;
  x0 = Math.max(0, x0 - pad); y0 = Math.max(0, y0 - pad);
  x1 = Math.min(pageBitmap.width, x1 + pad); y1 = Math.min(pageBitmap.height, y1 + pad);
  const scale = Math.min(1, 720 / (x1 - x0));
  const c = canvasOf(Math.round((x1 - x0) * scale), Math.round((y1 - y0) * scale));
  c.getContext("2d").drawImage(pageBitmap, x0, y0, x1 - x0, y1 - y0, 0, 0, c.width, c.height);
  const forBitmap = pageBitmap;
  const p = toJpeg(c, 0.85).then((b) => (forBitmap === pageBitmap ? URL.createObjectURL(b) : "")).catch(() => "");
  cropCache.set(e.id, p);
  return p;
}
function fillCrops() {
  if (!pageBitmap) return;
  document.querySelectorAll("img[data-crop]").forEach((img) => {
    const e = entries().find((x) => x.id === img.dataset.crop);
    if (e) cropUrl(e).then((u) => { if (u) img.src = u; else img.remove(); });
  });
}

function renderCheck() {
  const list = toCheck();
  if (!list.length) {
    $("#checkList").innerHTML = `<div class="alldone">${automatic().length ? "No flagged lines left" : "All detected lines reviewed"}<br><span class="muted small">Check the book for missing sales before saving.</span></div>`;
    return;
  }
  $("#checkList").innerHTML = list.map((e, i) => {
    const alts = e.alternatives.length ? e.alternatives : e.amount != null ? [{ amount: e.amount, reason: "as read" }] : [];
    const chips = alts.slice(0, 4).map((a, j) =>
      `<button data-act="pick" data-id="${esc(e.id)}" data-amount="${a.amount}" class="${j === 0 ? "best" : ""}">${amt(a.amount)}<span class="reason">${esc(shortReason(a.reason))}</span></button>`).join("");
    return `<div class="card ${i === 0 ? "current" : ""}" id="card-${esc(e.id)}">
      <div class="meta"><span>${e.side === "left" ? "Left / " : e.side === "right" ? "Right / " : ""}Column ${e.column} · line ${e.row}</span><span>${i + 1} of ${list.length}</span></div>
      ${e.bbox ? `<img class="crop" data-crop="${esc(e.id)}" alt="Photo of this line">` : ""}
      <div class="name">${esc(e.item)}${e.qty > 1 ? ` <span class="muted">(${e.qty})</span>` : ""}</div>
      <div class="why">${esc(e.reasons.join(" · ") || "please check")}${e.raw_amount ? ` <span class="muted">(read “${esc(e.raw_amount)}”)</span>` : ""}</div>
      <div class="chips">${chips}<button data-act="edit" data-id="${esc(e.id)}" aria-label="Type the amount">Edit</button></div>
      <div class="actions"><button class="btn outline" data-act="exclude" data-id="${esc(e.id)}">Not a sale</button>
      <button class="btn link" data-act="skip" data-id="${esc(e.id)}">Skip</button></div></div>`;
  }).join("");
}
const shortReason = (r) => ({ "read as written": "as written", "decimal point missing (…00 = .00)": "no dot", "whole number written without .00": "whole", "usual price for this item": "usual price", "written as whole cedis after a dash": "whole" }[r] || r.replace(/^'(\d)' may be a '(\d)'$/, "$1→$2").slice(0, 22));

function renderAll() {
  const cols = {};
  for (const e of entries()) (cols[e.column] ||= []).push(e);
  let html = "";
  for (const [c, list] of Object.entries(cols)) {
    const counted = list.filter(e => e.status !== "excluded" && e.amount != null).length;
    const sideName = list[0].side === "right" ? "Right / " : list[0].side === "left" ? "Left / " : "";
    const sub = list.filter((e) => e.status !== "excluded").reduce((a, e) => a + (e.amount || 0), 0);
    html += `<div class="col-head"><span>${c === "0" ? "Added by hand" : sideName + "Column " + c} (${counted} counted)</span><span>${amt(sub)}</span></div>`;
    html += list.map((e) => `<button class="line ${e.status}" data-act="edit" data-id="${esc(e.id)}">
      <span class="n">${e.row}</span><span class="item">${esc(e.item)}</span><span class="q">${e.qty > 1 ? `(${e.qty})` : ""}</span>
      <span class="amt">${amt(e.amount)}</span><span>${e.status === "check" ? '<b class="st-check" aria-label="to check">!</b>' : e.status === "excluded" ? "–" : !verified(e) ? '<span aria-label="auto-read">~</span>' : '<b class="st-ok" aria-label="checked"><svg aria-hidden="true" viewBox="0 0 24 24"><path d="M4 12l5 5L20 6"/></svg></b>'}</span></button>`).join("");
  }
  html += `<button class="btn outline" data-act="add">+ Add a missed line</button>`;
  $("#allList").innerHTML = html;
}

$("#tabCheck").addEventListener("click", () => { tab = "check"; render(); });
$("#tabAll").addEventListener("click", () => { tab = "all"; render(); });

document.addEventListener("click", async (ev) => {
  const el = ev.target.closest("[data-act]");
  if (!el) return;
  const act = el.dataset.act;
  if (act === "openday") { openDay(el.dataset.day); return; }
  if (act === "openscan") { openScan(el.dataset.id); return; }
  if (act === "alldays") { showAllDays = true; loadDays(); return; }
  if (!scan || current() !== "results") return;
  const id = el.dataset.id;
  const e = entries().find((x) => x.id === id);
  if (act === "restore" && e?.status === "excluded") {
    tab = "check";
    await saveEntry(e, {status:"check"}, true);
  } else if (act === "pick" && e?.status === "check") {
    if (e.qty >= 10) {
      openSheet(e);
      $("#sheetAmount").value = el.dataset.amount;
      toast("Check the quantity and save the line.", 3500);
      return;
    }
    await saveEntry(e, { amount: +el.dataset.amount, status: +el.dataset.amount === e.amount ? "ok" : "corrected" }, true);
  } else if (act === "exclude") await saveEntry(e, { status: "excluded" }, true);
  else if (act === "skip") document.getElementById("card-" + id)?.nextElementSibling?.scrollIntoView({ behavior: "smooth", block: "center" });
  else if (act === "edit") openSheet(e);
  else if (act === "add") openSheet(null);
});

// Every change is written to the phone at once; if that fails, the change is undone
// on screen too, so what you see is always what is stored.
async function commit(change, undo) {
  const s = scan;
  if (!s || s.deleting) return null;
  const before = s.result.total;
  change(); recount(); render();
  try {
    await serial(async () => {
      try { await updateScan(s); } catch (err) { undo(); if (scan === s) { recount(); render(); } throw err; }
    });
  } catch (err) {
    toast("Not saved: " + err.message, 4000);
    return null;
  }
  return s.result.total - before;
}
async function saveEntry(e, change, next) {
  if (change.status === "excluded" && !confirm("Leave " + e.item + " (" + amt(e.amount ?? e.held) + ") out of the total? Column " + e.column + ", line " + e.row)) return;
  if (change.amount != null && excessive(change.amount, change.qty ?? e.qty) && !confirm("Confirm this large sale of " + cedis(change.amount) + "?")) return;
  const old = { ...e };
  change.verified = ["ok", "corrected", "added"].includes(change.status);
  const diff = await commit(() => Object.assign(e, change), () => { for (const k of Object.keys(e)) delete e[k]; Object.assign(e, old); });
  if (diff == null) return;
  toast(diff ? `Total ${diff > 0 ? "+" : "−"}${amt(Math.abs(diff))}` : "Saved");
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
  img.hidden = true;
  if (e && e.bbox) cropUrl(e).then((u) => { if (u && editing === e) { img.src = u; img.hidden = false; } });
  $("#sheetExclude").hidden = !e || e.status === "excluded";
  $("#sheetSave").textContent = e?.status === "excluded" ? "Restore sale" : "Save line";
  $("#sheet").hidden = false;
  setTimeout(() => {
    if (editing !== e || $("#sheet").hidden) return;
    if (e?.qty >= 10) { $("#sheetQty").focus(); $("#sheetQty").select(); }
    else (e ? $("#sheetAmount") : $("#sheetItem")).focus();
  }, 50);
}
function closeSheet() { $("#sheet").hidden = true; editing = null; }
$("#sheetCancel").addEventListener("click", closeSheet);
$("#sheet").addEventListener("click", (ev) => { if (ev.target.id === "sheet") closeSheet(); });
$("#sheetExclude").addEventListener("click", async () => { const e = editing; closeSheet(); if (e) await saveEntry(e, { status: "excluded" }); });
$("#sheetSave").addEventListener("click", async () => {
  const amount = moneyInput($("#sheetAmount").value);
  if (amount == null) { toast($("#sheetAmount").value.trim() ? "Enter cedis, like 45 or 1.50" : "Type the amount", 3000); return; }
  const qtyText = $("#sheetQty").value.trim();
  const qty = qtyText === "" ? null : /^\d{1,5}$/.test(qtyText) && +qtyText > 0 ? +qtyText : NaN;
  if (Number.isNaN(qty)) { toast("Qty is a whole number, like 2", 3000); return; }
  if (qty >= 10 && !confirm("Confirm quantity " + qty + " for " + $("#sheetItem").value + " at a line total of " + cedis(amount) + "?")) return;
  const body = { item: $("#sheetItem").value.trim() || "?", qty, amount };
  const e = editing; closeSheet();
  if (e) { await saveEntry(e, { ...body, status: body.amount === e.amount && e.status === "ok" ? "ok" : "corrected" }); return; }
  if (excessive(amount, qty) && !confirm("Confirm this large sale of " + cedis(amount) + "?")) return;
  const n = entries().filter((x) => x.id.startsWith("added")).length + 1;
  const line = { id: `added${n}`, column: 0, row: n, ...body, raw_amount: null, alternatives: [], status: "added",
    reasons: ["added by hand"], confidence: 1, bbox: null, special: null };
  if (await commit(() => entries().push(line), () => entries().splice(entries().indexOf(line), 1)) != null) toast("Line added");
});

// ---- Date
$("#dateChip").addEventListener("click", () => {
  const inp = $("#dateInput"); inp.value = scan.result.date.value; inp.hidden = false;
  try { inp.showPicker ? inp.showPicker() : inp.focus(); } catch { inp.focus(); }
});
$("#dateInput").addEventListener("change", async (ev) => {
  ev.target.hidden = true;
  if (!ev.target.value) return;
  const r = scan.result, oldDate = r.date, oldWarnings = r.warnings;
  await commit(() => {
    r.date = { ...r.date, value: ev.target.value, source: "user" };
    r.warnings = r.warnings.filter((w) => w.code !== "no_date" && w.code !== "spread_date" && w.code !== "batch_date");
  }, () => { r.date = oldDate; r.warnings = oldWarnings; });
});

// ---- Cash at hand
function updateCash() {
  const text = $("#cashInput").value.trim();
  if (!text) { $("#cashDiff").textContent = ""; return; }
  const v = moneyInput(text);
  if (v == null) { $("#cashDiff").textContent = "Enter cedis, like 450.50"; return; }
  const d = roundMoney(v - scan.result.total);
  $("#cashDiff").textContent = d === 0 ? "Matches the total" : `Difference: ${d > 0 ? "+" : "−"}${cedis(Math.abs(d))}`;
}
$("#cashInput").addEventListener("input", updateCash);

// ---- Delete a page (a bad photo, or one scanned twice)
$("#deleteBtn").addEventListener("click", async () => {
  const s = scan;
  if (!s || s.deleting || !confirm(s.result.spread ? "Delete all sales in this photo and the photo itself?" : "Delete this page and its photo from this phone?")) return;
  s.deleting = true;                          // no more edits to this page
  const gen = navGen;
  try { await serial(() => deleteScan(s.id)); } catch (e) { s.deleting = false; toast("Could not delete: " + e.message, 4000); return; }
  if (store.get("openScan") === s.id) store.del("openScan");
  if (scan === s) scan = null;
  toast("Page deleted");
  if (gen === navGen) goHome();
});

// ---- Save
let saving = false;
$("#saveBtn").addEventListener("click", async () => {
  if (saving || !scan || scan.deleting) return;
  if (toCheck().some(e => e.amount == null)) { tab = "check"; render(); toast("Enter the missing amounts or mark them as not a sale before saving.", 4500); return; }
  if (scan.result.warnings.some(w => w.code === "batch_date") &&
      !confirm("The handwritten date looks different. Save under " + fmtDate(scan.result.date.value) + "?")) return;
  if (scan.result.spread && scan.result.warnings.some(w => w.code === "spread_date" || w.code === "empty_side") &&
      !confirm("Check the page warnings. Save both sides together under " + fmtDate(scan.result.date.value) + "?")) return;
  const n = toCheck().length;
  if (n && !confirm(`${n} line${n > 1 ? "s" : ""} not checked yet. Save anyway?`)) { tab = "check"; render(); return; }
  saving = true; $("#saveBtn").disabled = true;
  const s = scan, gen = navGen;
  // (usual prices are rebuilt from saved pages when the next photo is read)
  const was = { confirmed: s.confirmed, confirmed_at: s.confirmed_at, learned: s.learned };
  s.confirmed = true; s.confirmed_at = new Date().toISOString(); s.learned = true;
  try {
    // undone inside the queue, so a change made meanwhile is stored without these flags
    await serial(async () => { try { await updateScan(s); } catch (err) { Object.assign(s, was); throw err; } });
  } catch (err) {
    toast("Not saved: " + err.message, 4000);
    saving = false; $("#saveBtn").disabled = false;
    return;
  }
  if (store.get("openScan") === s.id) store.del("openScan");
  saving = false; $("#saveBtn").disabled = false;

  // the day's figures: every saved page with this date, so screen, copy and CSV agree
  const day = s.result.date.value;
  if (batch?.scanId === s.id && gen === navGen && scan === s) {
    batch.scanId = null;
    batch.drafts?.shift();
    if (batch.advance(day)) {
      const next = batch.drafts?.[0];
      if (next) {
        batch.scanId = next.id;
        store.set("openScan",next.id);
        await openResults(next,"replace");
      } else nextPhoto();
      return;
    }
    batch = null;
  }
  let scans = null;
  try { scans = await dayScans(day); } catch {}
  const pageOnly = !scans;                    // the other pages could not be loaded: say so
  if (pageOnly) scans = [s];
  const sum = summarise(scans);
  $("#savedTitle").textContent = "Saved: " + fmtDate(day);
  $("#savedPhotos").hidden = pageOnly || scans.length < 2;
  if (!pageOnly) listPhotos($("#savedPhotos"), sum, null);
  $("#savedTotal").textContent = (sum.unchecked ? "Estimate " : "") + cedis(sum.total);
  const lines = scans.flatMap(photo => photo.result.entries);
  const excluded = lines.filter(e => e.status === "excluded").length;
  $("#savedNote").textContent = pageOnly ? "Only this photo is available. The day total could not be loaded." :
    scans.length + " photos / " + sum.pages + " pages / " + (lines.length - excluded - sum.missing) +
    " sales counted / " + excluded + " excluded / " + sum.unchecked + " unverified";
  setCsvLink($("#csvLink"), day, scans, pageOnly);
  $("#continueDay").textContent = "Add more photos to " + fmtDate(day);
  $("#dayCash").value = "";
  $("#dayCash").parentElement.hidden = pageOnly;
  $("#dayDiff").textContent = "";
  savedDay = { day, unchecked: sum.unchecked, total: sum.total, pages: sum.pages, pageOnly };
  if (gen === navGen && scan === s) show("saved", "replace");
  else toast("Saved");
});
let savedDay = null;
$("#dayCash").addEventListener("input", e => {
  if (!savedDay || savedDay.pageOnly) return;
  const value = e.target.value.trim();
  const diff = cashBalance(value, savedDay.total);
  const label = savedDay.unchecked ? "Estimated sales. " : "";
  $("#dayDiff").textContent = !value ? "" : diff === null ? "Enter cash as 450 or 450.50" :
    label + (diff === 0 ? "Cash matches sales." : "Cash is " + cedis(Math.abs(diff)) + (diff > 0 ? " above sales." : " below sales."));
});

const dayScans = async (day) => (await allScans()).filter((s) => s.confirmed && s.result.date.value === day).sort(photoOrder);
const summarise = scans => photoSummary(scans);

function setCsvLink(link, day, scans, pageOnly = false) {
  if (link.href.startsWith("blob:")) URL.revokeObjectURL(link.href);
  link.href = URL.createObjectURL(new Blob(["\ufeff" + dayCSV(day, scans)], { type: "text/csv;charset=utf-8" }));
  link.download = `account-scanner-${day}${pageOnly ? "-this-page-only" : ""}.csv`;
}

$("#copyTotalBtn").addEventListener("click", async () => {
  if (!savedDay) return;
  const text = savedDay.pageOnly
    ? `${fmtDate(savedDay.day)}, one page (not the day total): ${savedDay.unchecked ? "estimate " : ""}${cedis(savedDay.total)}`
    : `${fmtDate(savedDay.day)} total: ${savedDay.unchecked ? "estimate " : ""}${cedis(savedDay.total)}${savedDay.pages > 1 ? ` (${savedDay.pages} pages)` : ""}`;
  try { await navigator.clipboard.writeText(text); toast("Copied"); } catch { prompt("Copy this:", text); }
});

// ---- Start-up: reopen an unsaved page if the browser was closed mid-check
(async function resume() {
  history.replaceState({ screen: "start" }, "");
  show("start", "none");          // never leave the screen blank while storage opens
  // Developer test hook (local only): ?demo=<image url> runs the real flow on that image.
  const params = new URLSearchParams(location.search);
  const demo = params.get("demo");
  if (demo && LOCAL) {
    const blob = await (await fetch(demo)).blob();
    const file = new File([blob], "demo.png", { type: blob.type, lastModified: Date.parse("2026-12-19T09:30:00Z") });
    await reviewPhoto(file);
    await readPhoto(file, pendingQuality, pendingPage);
    document.title = "DONE " + (scan ? scan.result.total : "error");
    if (params.get("post")) {
      await fetch(params.get("post"), { method: "POST", body: JSON.stringify(scan ? { ...scan.result, debug: window.__lastRead } : { error: $("#errorText").textContent }) });
    }
    return;
  }
  const direct = params.get("scan") || store.get("openScan");
  const s = direct ? await getScan(direct).catch(() => null) : null;
  if (s && !s.confirmed && current() === "start") await openResults(s);
  // Developer check (local only): ?probe=<url> reports what is on screen a moment later.
  if (params.get("probe") && ["localhost", "127.0.0.1"].includes(location.hostname)) {
    await new Promise((ok) => setTimeout(ok, 3000));
    const imgs = [...document.querySelectorAll(".screen.active img.crop")];
    await fetch(params.get("probe"), { method: "POST", body: JSON.stringify({
      screen: current(), scan: scan?.id, total: scan?.result.total, crops: imgs.length,
      cropsLoaded: imgs.filter((i) => i.src.startsWith("blob:") && i.complete && i.naturalWidth > 0).length,
      drafts: document.querySelectorAll("#drafts li").length, days: document.querySelectorAll("#days button").length,
      draftText: [...document.querySelectorAll("#drafts li")].map((li) => li.textContent.replace(/\s+/g, " ").trim()),
    }) });
  }
})();
