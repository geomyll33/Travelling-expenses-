// Travel Expenses — business travel expense reports from receipts, PDFs and emails.
// Everything is stored locally in the browser (IndexedDB). Automatic reading of
// receipts uses the Claude API with the user's own key.
import Anthropic from "./vendor/anthropic-sdk.js";
import { readLocally } from "./local-reader.js";
import { editImage } from "./image-editor.js";
import { GitHubStore, verifyConnection, runSync, SyncError } from "./sync.js";
import qrcode from "./vendor/qrcode.js";
import { scanQR } from "./qr-scanner.js";
import { T, P, getLang, setLang, locale, withLang, applyStatic } from "./i18n.js";

/* ------------------------------------------------------------------ */
/* Constants                                                           */
/* ------------------------------------------------------------------ */

const MODEL = "claude-opus-5-5";

const CATEGORIES = [
  { key: "airfare", label: "Airfare", icon: "✈️", group: "Transport" },
  { key: "baggage", label: "Baggage / seat fees", icon: "🧳", group: "Transport" },
  { key: "train", label: "Train / bus / public transport", icon: "🚆", group: "Transport" },
  { key: "taxi", label: "Taxi / rideshare", icon: "🚕", group: "Transport" },
  { key: "car_rental", label: "Car rental", icon: "🚗", group: "Transport" },
  { key: "fuel", label: "Fuel / mileage", icon: "⛽", group: "Transport" },
  { key: "parking", label: "Parking / tolls", icon: "🅿️", group: "Transport" },
  { key: "lodging", label: "Hotel / lodging", icon: "🏨", group: "Lodging" },
  { key: "meals", label: "Meals", icon: "🍽", group: "Meals" },
  { key: "entertainment", label: "Client entertainment", icon: "🥂", group: "Meals" },
  { key: "conference", label: "Conference / registration", icon: "🎟", group: "Other" },
  { key: "communication", label: "Phone / internet / roaming", icon: "📶", group: "Other" },
  { key: "visa", label: "Visa / travel documents", icon: "🛂", group: "Other" },
  { key: "insurance", label: "Travel insurance", icon: "🛡", group: "Other" },
  { key: "laundry", label: "Laundry", icon: "👔", group: "Other" },
  { key: "tips", label: "Tips / gratuities", icon: "💰", group: "Other" },
  { key: "supplies", label: "Office supplies / printing", icon: "🖨", group: "Other" },
  { key: "other", label: "Other", icon: "📦", group: "Other" },
];
const CAT = Object.fromEntries(CATEGORIES.map((c) => [c.key, c]));
const GROUPS = ["Transport", "Lodging", "Meals", "Other"];
const catLabel = (k) => T(CAT[k]?.label || k || "Other");

/* ------------------------------------------------------------------ */
/* Small helpers                                                       */
/* ------------------------------------------------------------------ */

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const todayISO = () => new Date().toISOString().slice(0, 10);

function fmtMoney(n, ccy) {
  const v = Number(n) || 0;
  try {
    return new Intl.NumberFormat(locale(), { style: "currency", currency: ccy || "EUR" }).format(v);
  } catch {
    return `${v.toFixed(2)} ${ccy || ""}`.trim();
  }
}
function fmtDate(iso) {
  if (!iso) return "";
  const d = new Date(iso + "T00:00:00");
  if (isNaN(d)) return iso;
  return d.toLocaleDateString(locale(), { day: "2-digit", month: "short", year: "numeric" });
}
function daysInclusive(a, b) {
  if (!a || !b) return 0;
  const d = (new Date(b + "T00:00:00") - new Date(a + "T00:00:00")) / 86400000;
  return d >= 0 ? Math.round(d) + 1 : 0;
}
function nightsBetween(a, b) {
  if (!a || !b) return 0;
  const d = (new Date(b + "T00:00:00") - new Date(a + "T00:00:00")) / 86400000;
  return d > 0 ? Math.round(d) : 0;
}
function fmtSize(b) {
  if (b < 1024) return b + " B";
  if (b < 1048576) return (b / 1024).toFixed(0) + " KB";
  return (b / 1048576).toFixed(1) + " MB";
}
function getPath(obj, path) {
  return path.split(".").reduce((o, k) => (o == null ? undefined : o[k]), obj);
}
function setPath(obj, path, val) {
  const ks = path.split(".");
  let o = obj;
  for (let i = 0; i < ks.length - 1; i++) o = o[ks[i]] ??= {};
  o[ks.at(-1)] = val;
}
let toastTimer;
function toast(msg, ms = 3500) {
  const t = $("#toast");
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), ms);
}
function debounce(fn, ms) {
  let t;
  return (...a) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...a), ms);
  };
}
function blobToBase64(blob) {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(String(r.result).split(",")[1]);
    r.onerror = rej;
    r.readAsDataURL(blob);
  });
}
function blobToDataURL(blob) {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(r.result);
    r.onerror = rej;
    r.readAsDataURL(blob);
  });
}
async function dataURLToBlob(url) {
  return (await fetch(url)).blob();
}
function download(filename, content, type) {
  const blob = content instanceof Blob ? content : new Blob([content], { type });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    URL.revokeObjectURL(a.href);
    a.remove();
  }, 1000);
}
const safeName = (s) => String(s || "trip").replace(/[^\w\-]+/g, "_").slice(0, 60);

/* ------------------------------------------------------------------ */
/* Storage (IndexedDB)                                                 */
/* ------------------------------------------------------------------ */

const db = await new Promise((res, rej) => {
  const req = indexedDB.open("travel-expenses", 1);
  req.onupgradeneeded = () => {
    const d = req.result;
    d.createObjectStore("trips", { keyPath: "id" });
    const f = d.createObjectStore("files", { keyPath: "id" });
    f.createIndex("tripId", "tripId");
  };
  req.onsuccess = () => res(req.result);
  req.onerror = () => rej(req.error);
});
function idb(store, mode, fn) {
  return new Promise((res, rej) => {
    const tx = db.transaction(store, mode);
    const s = tx.objectStore(store);
    const r = fn(s);
    tx.oncomplete = () => res(r?.result);
    tx.onerror = () => rej(tx.error);
  });
}
const dbGetAll = (store) => idb(store, "readonly", (s) => s.getAll());
const dbPut = (store, v) => idb(store, "readwrite", (s) => s.put(v));
const dbDel = (store, id) => idb(store, "readwrite", (s) => s.delete(id));
const dbFilesForTrip = (tripId) => idb("files", "readonly", (s) => s.index("tripId").getAll(tripId));

const settings = (() => {
  let s = {};
  try {
    s = JSON.parse(localStorage.getItem("te-settings") || "{}");
  } catch {}
  return s;
})();
function saveSettings() {
  try {
    localStorage.setItem("te-settings", JSON.stringify(settings));
  } catch {}
}

/* ------------------------------------------------------------------ */
/* State                                                               */
/* ------------------------------------------------------------------ */

let trips = [];
let trip = null; // current trip
let files = []; // files for current trip
const urlCache = new Map(); // fileId -> objectURL

function newTrip() {
  return {
    id: uid(),
    name: T("New business trip"),
    createdAt: new Date().toISOString(),
    traveler: {
      name: settings.travelerName || "",
      employeeId: settings.employeeId || "",
      email: "",
      department: settings.department || "",
      costCenter: settings.costCenter || "",
      manager: settings.manager || "",
    },
    purpose: "",
    destination: "",
    client: "",
    startDate: "",
    endDate: "",
    baseCurrency: settings.defaultCurrency || "EUR",
    advance: 0,
    perDiem: { enabled: false, rate: 0, travelDayPct: 100 },
    notes: "",
    flights: [],
    hotels: [],
    expenses: [],
  };
}

// Every local change bumps _localRev so the sync knows what to upload.
function touch(t) {
  t.updatedAt = new Date().toISOString();
  t._localRev = (t._localRev || 0) + 1;
}
const saveTripDebounced = debounce(async (t) => {
  await dbPut("trips", t);
  scheduleSync();
}, 250);
function saveTrip() {
  if (!trip) return;
  touch(trip);
  saveTripDebounced(trip);
}
async function saveTripNow() {
  touch(trip);
  await dbPut("trips", trip);
  scheduleSync();
}

function fileURL(f) {
  if (!urlCache.has(f.id)) urlCache.set(f.id, URL.createObjectURL(f.blob));
  return urlCache.get(f.id);
}
function receiptNo(fileId) {
  const i = files.findIndex((f) => f.id === fileId);
  return i >= 0 ? "R" + (i + 1) : "";
}
function baseAmount(e) {
  const base = (trip.baseCurrency || "").toUpperCase();
  const ccy = (e.currency || "").toUpperCase();
  if (!ccy || ccy === base) return round2(e.amount);
  if (!e.rate) return null;
  return round2(e.amount * e.rate);
}

/* ------------------------------------------------------------------ */
/* Rendering: sidebar + header                                         */
/* ------------------------------------------------------------------ */

function renderTripList() {
  const ul = $("#trip-list");
  const sorted = [...trips].sort((a, b) => (b.startDate || b.createdAt).localeCompare(a.startDate || a.createdAt));
  ul.innerHTML = sorted.length
    ? sorted
        .map(
          (t) => `<li data-id="${t.id}" class="${trip?.id === t.id ? "active" : ""}">${esc(t.name)}
            <span class="small muted">${t.startDate ? fmtDate(t.startDate) : T("no dates yet")}${t.destination ? " · " + esc(t.destination) : ""}</span></li>`
        )
        .join("")
    : `<li class="muted small">${T("No trips yet")}</li>`;
}

function renderHeader() {
  $("#trip-title").textContent = trip.name || T("Untitled trip");
  const bits = [];
  if (trip.destination) bits.push(trip.destination);
  if (trip.startDate) bits.push(`${fmtDate(trip.startDate)} – ${fmtDate(trip.endDate || trip.startDate)}`);
  const d = daysInclusive(trip.startDate, trip.endDate);
  if (d) bits.push(P(d, "{n} day", "{n} days"));
  bits.push(P(trip.expenses.length, "{n} expense", "{n} expenses"));
  $("#trip-subtitle").textContent = bits.join(" · ");
}

function showView() {
  $("#empty-state").hidden = !!trip;
  $("#trip-view").hidden = !trip;
}

async function openTrip(id) {
  for (const u of urlCache.values()) URL.revokeObjectURL(u);
  urlCache.clear();
  trip = trips.find((t) => t.id === id) || null;
  files = trip ? (await dbFilesForTrip(trip.id)).sort((a, b) => a.addedAt.localeCompare(b.addedAt)) : [];
  try {
    localStorage.setItem("te-last-trip", id || "");
  } catch {}
  showView();
  renderTripList();
  if (trip) renderAll();
}

function renderAll() {
  renderHeader();
  renderInbox();
  renderDetails();
  renderItinerary();
  renderExpenses();
  if (currentTab() === "report") renderReport();
}

/* ------------------------------------------------------------------ */
/* Tabs                                                                */
/* ------------------------------------------------------------------ */

function currentTab() {
  return $("#tabs button.active")?.dataset.tab;
}
function setTab(tab) {
  $$("#tabs button").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
  $$(".tab-panel").forEach((p) => (p.hidden = p.dataset.panel !== tab));
  if (tab === "report") renderReport();
  if (tab === "expenses") renderExpenses();
  if (tab === "itinerary") renderItinerary();
}
$("#tabs").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-tab]");
  if (b) setTab(b.dataset.tab);
});

/* ------------------------------------------------------------------ */
/* Inbox / receipts                                                    */
/* ------------------------------------------------------------------ */

const isImage = (f) => f.type.startsWith("image/");
const isPDF = (f) => f.type === "application/pdf" || /\.pdf$/i.test(f.name);
const isText = (f) => !isImage(f) && !isPDF(f);

function fileThumb(f) {
  if (isImage(f)) return `<img class="thumb" src="${fileURL(f)}" alt="" />`;
  if (isPDF(f)) return `<span class="thumb">📄</span>`;
  return `<span class="thumb">✉️</span>`;
}

function linkedExpenses(fileId) {
  return trip.expenses.filter((e) => e.receiptId === fileId);
}

function renderInbox() {
  const pending = files.filter((f) => !f.processed);
  $("#inbox-list").innerHTML = pending.length
    ? pending
        .map(
          (f) => `<li data-id="${f.id}">${fileThumb(f)}
          <span class="name" title="${esc(f.name)}">${esc(f.name)} <span class="muted small">${fmtSize(f.size)}</span></span>
          ${isImage(f) ? `<button class="btn icon" data-act="edit" title="${T("Rotate / crop / enhance")}">✂️</button>` : ""}
          <button class="btn icon" data-act="view" title="${T("Open")}">👁</button>
          <button class="btn icon" data-act="manual" title="${T("Enter details by hand")}">✍️</button>
          <button class="btn icon" data-act="done" title="${T("Mark as handled")}">✔</button>
          <button class="btn icon danger" data-act="del" title="${T("Remove")}">✕</button></li>`
        )
        .join("")
    : `<li class="muted small">${T("Nothing waiting. Drop receipts above.")}</li>`;

  $("#receipt-list").innerHTML = files.length
    ? files
        .map((f, i) => {
          const n = linkedExpenses(f.id).length;
          const badge = !f.processed
            ? `<span class="badge warn">${T("in inbox")}</span>`
            : n
              ? `<span class="badge ok">${P(n, "{n} expense", "{n} expenses")}</span>`
              : `<span class="badge">${T("itinerary / info")}</span>`;
          return `<li data-id="${f.id}">${fileThumb(f)}
          <span class="name" title="${esc(f.name)}"><strong>R${i + 1}</strong> · ${esc(f.name)}</span>${badge}
          ${isImage(f) ? `<button class="btn icon" data-act="edit" title="${T("Rotate / crop / enhance")}">✂️</button>` : ""}
          <button class="btn icon" data-act="view" title="${T("Open")}">👁</button>
          <button class="btn icon" data-act="reread" title="${T("Send back to inbox to read again")}">↺</button>
          <button class="btn icon danger" data-act="del" title="${T("Delete")}">✕</button></li>`;
        })
        .join("")
    : `<li class="muted small">${T("No receipts yet.")}</li>`;

  $("#ai-hint").innerHTML = useClaude()
    ? `${T("Reading with Claude AI.")} <a href="#" class="link" id="lnk-settings">${T("Change")}</a>`
    : `${T("Receipts are read on this device: free, no key needed, nothing is uploaded. Always check the amounts in the review step. You can also use ✍️ to type the details in yourself.")} <a href="#" class="link" id="lnk-settings">${T("Reading options")}</a>`;
  $("#lnk-settings")?.addEventListener("click", (e) => {
    e.preventDefault();
    openSettings();
  });
}

async function onFileListClick(e) {
  const b = e.target.closest("button[data-act]");
  if (!b) return;
  const id = b.closest("li").dataset.id;
  const f = files.find((x) => x.id === id);
  if (!f) return;
  const act = b.dataset.act;
  if (act === "view") window.open(fileURL(f), "_blank");
  if (act === "done") {
    f.processed = true;
    await dbPut("files", f);
    await saveTripNow();
    renderInbox();
  }
  if (act === "edit") await editReceipt(f);
  if (act === "reread") {
    f.processed = false;
    await dbPut("files", f);
    await saveTripNow();
    renderInbox();
    toast(T("Moved back to the inbox."));
  }
  if (act === "manual") {
    openExpenseDialog(null, { receiptId: f.id });
  }
  if (act === "del") {
    const n = linkedExpenses(f.id).length;
    if (!confirm(T("Delete “{name}”?", { name: f.name }) + (n ? " " + T("{n} expense(s) will lose their receipt link.", { n }) : ""))) return;
    await dbDel("files", f.id);
    files = files.filter((x) => x.id !== f.id);
    trip.expenses.forEach((x) => x.receiptId === f.id && (x.receiptId = ""));
    await saveTripNow();
    renderAll();
  }
}
$("#inbox-list").addEventListener("click", onFileListClick);
$("#receipt-list").addEventListener("click", onFileListClick);

// Rotate / crop / enhance a receipt photo. A new revision replaces the old image.
async function editReceipt(f) {
  const res = await editImage(f.blob, { title: T("Adjust “{name}”", { name: f.name }), saveLabel: T("Save photo") });
  if (!res?.changed) return false;
  f.blob = res.blob;
  f.type = "image/jpeg";
  f.size = res.blob.size;
  f.name = f.name.replace(/\.\w+$/, "") + ".jpg";
  f.rev = (f.rev || 1) + 1;
  if (urlCache.has(f.id)) {
    URL.revokeObjectURL(urlCache.get(f.id));
    urlCache.delete(f.id);
  }
  await dbPut("files", f);
  await saveTripNow();
  renderAll();
  toast(f.processed ? T("Photo saved. Use ↺ to read it again.") : T("Photo saved."));
  return true;
}

// Shrink big photos so they upload fast and fit API limits; also normalises odd formats.
async function normaliseImage(file) {
  const okTypes = ["image/jpeg", "image/png", "image/webp", "image/gif"];
  try {
    const bmp = await createImageBitmap(file);
    const max = 2000;
    const scale = Math.min(1, max / Math.max(bmp.width, bmp.height));
    if (scale === 1 && okTypes.includes(file.type) && file.size < 3.5 * 1048576) return file;
    const c = document.createElement("canvas");
    c.width = Math.round(bmp.width * scale);
    c.height = Math.round(bmp.height * scale);
    c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
    const blob = await new Promise((r) => c.toBlob(r, "image/jpeg", 0.85));
    return new File([blob], file.name.replace(/\.\w+$/, "") + ".jpg", { type: "image/jpeg" });
  } catch {
    return file; // browser can't decode it (e.g. HEIC outside Safari) — keep as is
  }
}

async function addFiles(list, quiet = false) {
  if (!trip) return [];
  let n = 0;
  const added = [];
  for (let file of list) {
    if (file.type.startsWith("image/")) file = await normaliseImage(file);
    const rec = {
      id: uid(),
      tripId: trip.id,
      name: file.name || `pasted-${Date.now()}.png`,
      type: file.type || (/\.pdf$/i.test(file.name) ? "application/pdf" : "text/plain"),
      size: file.size,
      blob: file,
      addedAt: new Date().toISOString(),
      processed: false,
      rev: 1,
    };
    await dbPut("files", rec);
    files.push(rec);
    added.push(rec);
    n++;
  }
  if (n) await saveTripNow();
  renderInbox();
  if (n && !quiet) toast(P(n, "{n} file added to the inbox.", "{n} files added to the inbox."));
  return added;
}

$("#file-input").addEventListener("change", (e) => {
  addFiles([...e.target.files]);
  e.target.value = "";
});
const dz = $("#dropzone");
["dragenter", "dragover"].forEach((ev) =>
  dz.addEventListener(ev, (e) => {
    e.preventDefault();
    dz.classList.add("over");
  })
);
["dragleave", "drop"].forEach((ev) => dz.addEventListener(ev, () => dz.classList.remove("over")));
dz.addEventListener("drop", (e) => {
  e.preventDefault();
  addFiles([...e.dataTransfer.files]);
});
document.addEventListener("paste", (e) => {
  if (!trip || $("#trip-view").hidden) return;
  const imgs = [...(e.clipboardData?.files || [])];
  if (imgs.length) {
    e.preventDefault();
    addFiles(imgs);
  }
});
$("#btn-add-email").addEventListener("click", () => {
  const txt = $("#email-text").value.trim();
  if (!txt) return toast(T("Paste the email text first."));
  const subj = (txt.match(/^subject:\s*(.+)$/im)?.[1] || txt.split("\n")[0]).slice(0, 60);
  const f = new File([txt], `Email – ${subj}.txt`, { type: "text/plain" });
  addFiles([f]);
  $("#email-text").value = "";
});

/* ------------------------------------------------------------------ */
/* Automatic reading with Claude                                       */
/* ------------------------------------------------------------------ */

const EXTRACTION_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["document_type", "summary", "expenses", "flights", "hotels", "trip"],
  properties: {
    document_type: { type: "string", description: "e.g. taxi receipt, hotel folio, flight e-ticket, restaurant bill, booking confirmation" },
    summary: { type: "string", description: "One short sentence describing the document." },
    expenses: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["date", "category", "vendor", "description", "amount", "currency", "payment", "attendees"],
        properties: {
          date: { type: "string", description: "YYYY-MM-DD; date of the service or charge" },
          category: { type: "string", enum: CATEGORIES.map((c) => c.key) },
          vendor: { type: "string" },
          description: { type: "string", description: "Short, specific: e.g. 'Taxi airport → hotel', 'Dinner with client', 'Hotel 3 nights incl. city tax'" },
          amount: { type: "number", description: "Total actually paid/charged, incl. tax and tip, in the document's currency" },
          currency: { type: "string", description: "ISO 4217 code, e.g. EUR, USD, GBP" },
          payment: { type: "string", enum: ["personal", "company", "unknown"], description: "'company' only if the document shows it was billed to/paid by the company or a company account" },
          attendees: { type: "string", description: "People present for meals/entertainment if stated, else empty" },
        },
      },
    },
    flights: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["mode", "date", "carrier", "number", "from", "to", "depart", "arrive", "cabin", "booking_ref"],
        properties: {
          mode: { type: "string", enum: ["flight", "train", "bus", "ferry"] },
          date: { type: "string", description: "YYYY-MM-DD departure date" },
          carrier: { type: "string" },
          number: { type: "string", description: "Flight/train number, e.g. LH 2471" },
          from: { type: "string", description: "Origin city and airport/station code" },
          to: { type: "string" },
          depart: { type: "string", description: "HH:MM local" },
          arrive: { type: "string", description: "HH:MM local" },
          cabin: { type: "string" },
          booking_ref: { type: "string" },
        },
      },
    },
    hotels: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["name", "city", "check_in", "check_out", "confirmation"],
        properties: {
          name: { type: "string" },
          city: { type: "string" },
          check_in: { type: "string", description: "YYYY-MM-DD" },
          check_out: { type: "string", description: "YYYY-MM-DD" },
          confirmation: { type: "string" },
        },
      },
    },
    trip: {
      type: "object",
      additionalProperties: false,
      required: ["traveler_name", "destination", "start_date", "end_date"],
      properties: {
        traveler_name: { type: "string", description: "Passenger/guest name if shown, else empty" },
        destination: { type: "string", description: "Destination city/country if this document reveals it, else empty" },
        start_date: { type: "string", description: "Earliest travel date this document shows (YYYY-MM-DD) or empty" },
        end_date: { type: "string", description: "Latest travel date this document shows (YYYY-MM-DD) or empty" },
      },
    },
  },
};

function systemPrompt() {
  return `You extract business-travel expense data from receipts, invoices, tickets, booking confirmations and emails for a corporate expense report.

Rules:
- Use "" for any text you cannot find. Never invent numbers, dates or names.
- Dates as YYYY-MM-DD. If the year is missing, infer it from the trip dates given below.
- Create an expense only for money that was actually charged or paid (or prepaid). A booking that says "pay at the property" / "pay at hotel" is NOT an expense yet — record the hotel stay only.
- Use the grand total actually paid (incl. VAT, service, tip). If a tip was added by hand, include it.
- Hotel folios: one "lodging" expense for room + room taxes/city tax. Put restaurant/room-service charges on the folio as separate "meals" expenses and minibar/laundry/parking etc. under their own categories, so the office can see them.
- Flight tickets/e-tickets: one "airfare" expense for the ticket price; extra baggage/seat fees as "baggage". Also list every segment under flights.
- Boarding passes alone are not expenses (no price) — only list the flight segment.
- Uber/Bolt/Lyft/taxi: category "taxi"; describe the route if shown.
- Restaurant bills: "meals" unless clients/guests are clearly present → "entertainment". Fill attendees if names are listed.
- A document may contain zero expenses (e.g. itinerary only) — that is fine.
- currency: ISO code. € → EUR, £ → GBP, $ → USD unless the context clearly indicates another dollar.
- Write "description", "summary" and "document_type" in ${getLang() === "el" ? "Greek" : "English"}. Keep vendor names as printed.

Trip context: ${trip.name || "business trip"}${trip.destination ? ", destination " + trip.destination : ""}${
    trip.startDate ? `, travel dates ${trip.startDate} to ${trip.endDate || trip.startDate}` : ""
  }. Traveller: ${trip.traveler?.name || "unknown"}. Reimbursement currency: ${trip.baseCurrency}.`;
}

async function fileToContent(f) {
  if (isImage(f)) {
    const ok = ["image/jpeg", "image/png", "image/webp", "image/gif"];
    if (!ok.includes(f.type)) throw new Error(T("Image format {type} can't be read — convert it to JPG or PNG.", { type: f.type || "?" }));
    return [{ type: "image", source: { type: "base64", media_type: f.type, data: await blobToBase64(f.blob) } }];
  }
  if (isPDF(f)) {
    return [{ type: "document", source: { type: "base64", media_type: "application/pdf", data: await blobToBase64(f.blob) } }];
  }
  let text = await f.blob.text();
  if (/html?$/i.test(f.name) || /<html|<body|<table/i.test(text.slice(0, 5000))) {
    text = new DOMParser().parseFromString(text, "text/html").body?.innerText || text;
  }
  return [{ type: "text", text: `--- Email / text document "${f.name}" ---\n${text}` }];
}

async function extractFromFile(client, f) {
  const content = [
    ...(await fileToContent(f)),
    { type: "text", text: `File name: "${f.name}". Extract all expenses, flight/train segments, hotel stays and trip hints from this document.` },
  ];
  const resp = await client.beta.messages.create({
    model: MODEL,
    max_tokens: 16000,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    output_config: { effort: "medium", format: { type: "json_schema", schema: EXTRACTION_SCHEMA } },
    system: systemPrompt(),
    messages: [{ role: "user", content }],
  });
  if (resp.stop_reason === "refusal") throw new Error(T("The document could not be processed (declined)."));
  if (resp.stop_reason === "max_tokens") throw new Error(T("The document was too long to finish reading."));
  const text = resp.content
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("");
  return JSON.parse(text);
}

function useClaude() {
  return settings.reader === "claude" && !!settings.apiKey;
}

async function analyzeInbox() {
  const pending = files.filter((f) => !f.processed);
  if (!pending.length) return toast(T("The inbox is empty — add receipts first."));
  if (!useClaude()) return analyzeLocally(pending);
  const client = new Anthropic({ apiKey: settings.apiKey, dangerouslyAllowBrowser: true, maxRetries: 3 });
  const btn = $("#btn-analyze");
  btn.disabled = true;
  const status = $("#ai-status");
  const results = [];
  const errors = [];
  let done = 0;
  status.textContent = T("Reading {n} document(s)…", { n: pending.length });

  const queue = [...pending];
  const worker = async () => {
    while (queue.length) {
      const f = queue.shift();
      try {
        results.push({ file: f, data: await extractFromFile(client, f) });
      } catch (err) {
        console.error(err);
        let msg = err?.message || String(err);
        if (err instanceof Anthropic.AuthenticationError) msg = T("API key was rejected — check it in Settings.");
        else if (err instanceof Anthropic.RateLimitError) msg = T("Rate limited — wait a minute and try again.");
        else if (err instanceof Anthropic.APIConnectionError) msg = T("Could not reach the Claude API — check your connection.");
        errors.push({ file: f, msg });
      }
      done++;
      status.textContent = T("Read {done} of {n}…", { done, n: pending.length });
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  btn.disabled = false;
  status.textContent = errors.length
    ? T("Finished with problems:") + " " + errors.map((e) => `"${e.file.name}": ${e.msg}`).join(" · ")
    : T("Finished reading {n} document(s).", { n: results.length });
  if (results.length) openReview(results);
}
$("#btn-analyze").addEventListener("click", analyzeInbox);

// Free, on-device reading (OCR + rules). One document at a time: OCR is heavy on phones.
async function analyzeLocally(pending) {
  const btn = $("#btn-analyze");
  const status = $("#ai-status");
  btn.disabled = true;
  const results = [];
  const errors = [];
  const ctx = { baseCurrency: trip.baseCurrency, startDate: trip.startDate, endDate: trip.endDate };
  for (let i = 0; i < pending.length; i++) {
    const f = pending[i];
    const label = T("Reading {i} of {n}: {name}", { i: i + 1, n: pending.length, name: f.name });
    status.textContent = label + "…";
    try {
      const data = await readLocally(f, ctx, (m) => {
        if (m?.status === "recognizing text") status.textContent = `${label} (${Math.round((m.progress || 0) * 100)}%)`;
        else if (m?.status && /load/i.test(m.status)) status.textContent = `${label} (${T("preparing text recognition, first time only…")})`;
      });
      results.push({ file: f, data });
    } catch (err) {
      console.error(err);
      errors.push({ file: f, msg: err?.message || String(err) });
    }
  }
  btn.disabled = false;
  status.textContent = errors.length
    ? T("Finished with problems:") + " " + errors.map((e) => `"${e.file.name}": ${e.msg}`).join(" · ")
    : T("Finished reading {n} document(s).", { n: results.length });
  if (results.length) openReview(results);
}

/* ---------- Review of extracted data ---------- */

function normCcy(c) {
  return (c || "").trim().toUpperCase().slice(0, 3) || trip.baseCurrency;
}
function isDupExpense(x) {
  return trip.expenses.some(
    (e) => e.date === x.date && Math.abs((Number(e.amount) || 0) - (Number(x.amount) || 0)) < 0.01 && (e.currency || "").toUpperCase() === normCcy(x.currency)
  );
}
function isDupFlight(x) {
  const n = (s) => (s || "").replace(/\s+/g, "").toUpperCase();
  return trip.flights.some((f) => f.date === x.date && n(f.number) === n(x.number) && n(x.number));
}
function isDupHotel(x) {
  return trip.hotels.some((h) => h.checkIn === x.check_in && (h.name || "").toLowerCase() === (x.name || "").toLowerCase());
}

let pendingReview = null;
function openReview(results) {
  const items = [];
  const hints = {};
  for (const { file, data } of results) {
    (data.expenses || []).forEach((x) => items.push({ kind: "expense", file, x, dup: isDupExpense(x) }));
    (data.flights || []).forEach((x) => items.push({ kind: "flight", file, x, dup: isDupFlight(x) }));
    (data.hotels || []).forEach((x) => items.push({ kind: "hotel", file, x, dup: isDupHotel(x) }));
    const t = data.trip || {};
    if (t.traveler_name && !hints.traveler_name) hints.traveler_name = t.traveler_name;
    if (t.destination && !hints.destination) hints.destination = t.destination;
    if (t.start_date && (!hints.start_date || t.start_date < hints.start_date)) hints.start_date = t.start_date;
    if (t.end_date && (!hints.end_date || t.end_date > hints.end_date)) hints.end_date = t.end_date;
  }
  // flag duplicates between documents in this same batch (e.g. booking email + invoice)
  const key = (it) => {
    const x = it.x, n = (s) => String(s || "").replace(/\s+/g, "").toUpperCase();
    if (it.kind === "expense") return `e|${x.date}|${round2(x.amount)}|${normCcy(x.currency)}`;
    if (it.kind === "flight") return n(x.number) ? `f|${x.date}|${n(x.number)}` : null;
    return `h|${x.check_in}|${n(x.name)}`;
  };
  const seen = new Set();
  for (const it of items) {
    const k = key(it);
    if (k && seen.has(k)) it.dup = true;
    if (k) seen.add(k);
  }
  // also widen with segment / stay dates
  for (const it of items) {
    const ds = it.kind === "flight" ? [it.x.date] : it.kind === "hotel" ? [it.x.check_in, it.x.check_out] : [];
    for (const d of ds.filter(Boolean)) {
      if (!hints.start_date || d < hints.start_date) hints.start_date = d;
      if (!hints.end_date || d > hints.end_date) hints.end_date = d;
    }
  }
  pendingReview = { results, items, hints };

  const row = (it, i, cells) =>
    `<tr><td><input type="checkbox" data-i="${i}" ${it.dup ? "" : "checked"} /></td>${cells}<td class="small muted">${esc(it.file.name)}${
      it.dup ? ` <span class="badge warn">${T("possible duplicate")}</span>` : ""
    }</td></tr>`;
  const ex = items.map((it, i) => [it, i]).filter(([it]) => it.kind === "expense");
  const fl = items.map((it, i) => [it, i]).filter(([it]) => it.kind === "flight");
  const ho = items.map((it, i) => [it, i]).filter(([it]) => it.kind === "hotel");

  let html = results
    .map(
      ({ file, data }) =>
        `<div class="small"><strong>${esc(file.name)}</strong> — ${esc(data.document_type)}: ${esc(data.summary)}${
          data._text ? ` <details><summary class="link">${T("text that was read")}</summary><pre class="ocr-text">${esc(data._text.slice(0, 4000))}</pre></details>` : ""
        }</div>`
    )
    .join("");
  if (results.some((r) => r.data._local))
    html += `<p class="warning small">${T("Read on this device. Please check each amount and date against the receipt before adding.")}</p>`;
  const catOpts = (sel) => CATEGORIES.map((c) => `<option value="${c.key}" ${c.key === sel ? "selected" : ""}>${c.icon} ${T(c.label)}</option>`).join("");
  if (ex.length)
    html += `<h4>${T("Expenses")} <span class="small muted">(${T("you can correct anything here")})</span></h4><div class="table-wrap"><table class="grid review-edit"><tr><th></th><th>${T("Date")}</th><th>${T("Category")}</th><th>${T("Vendor / description")}</th><th class="num">${T("Amount")}</th><th>${T("Ccy")}</th><th>${T("Paid by")}</th><th>${T("Source")}</th></tr>${ex
      .map(([it, i]) =>
        row(
          it,
          i,
          `<td><input type="date" data-e="${i}" data-k="date" value="${esc(it.x.date)}" /></td>
          <td><select data-e="${i}" data-k="category">${catOpts(it.x.category)}</select></td>
          <td><input data-e="${i}" data-k="vendor" value="${esc(it.x.vendor)}" placeholder="${T("Vendor")}" /><input data-e="${i}" data-k="description" value="${esc(it.x.description)}" placeholder="${T("Description")}" /></td>
          <td class="num"><input type="number" step="0.01" data-e="${i}" data-k="amount" value="${esc(it.x.amount)}" style="width:90px" /></td>
          <td><input data-e="${i}" data-k="currency" value="${esc(normCcy(it.x.currency))}" maxlength="3" style="width:60px" /></td>
          <td><select data-e="${i}" data-k="payment"><option value="personal">${T("Me")}</option><option value="company" ${it.x.payment === "company" ? "selected" : ""}>${T("Company")}</option></select></td>`
        )
      )
      .join("")}</table></div>`;
  if (fl.length)
    html += `<h4>${T("Flights / trains")}</h4><div class="table-wrap"><table class="grid"><tr><th></th><th>${T("Date")}</th><th>${T("No.")}</th><th>${T("Route")}</th><th>${T("Times")}</th><th>${T("Source")}</th></tr>${fl
      .map(([it, i]) =>
        row(it, i, `<td>${esc(it.x.date)}</td><td>${esc(it.x.carrier)} ${esc(it.x.number)}</td><td>${esc(it.x.from)} → ${esc(it.x.to)}</td><td>${esc(it.x.depart)}–${esc(it.x.arrive)}</td>`)
      )
      .join("")}</table></div>`;
  if (ho.length)
    html += `<h4>${T("Hotel stays")}</h4><div class="table-wrap"><table class="grid"><tr><th></th><th>${T("Hotel")}</th><th>${T("City")}</th><th>${T("Dates")}</th><th>${T("Source")}</th></tr>${ho
      .map(([it, i]) => row(it, i, `<td>${esc(it.x.name)}</td><td>${esc(it.x.city)}</td><td>${esc(it.x.check_in)} → ${esc(it.x.check_out)}</td>`))
      .join("")}</table></div>`;

  const hintRows = [];
  if (hints.destination && !trip.destination) hintRows.push(["destination", "Destination", hints.destination]);
  if (hints.start_date && !trip.startDate) hintRows.push(["startDate", "Departure date", hints.start_date]);
  if (hints.end_date && !trip.endDate) hintRows.push(["endDate", "Return date", hints.end_date]);
  if (hints.traveler_name && !trip.traveler.name) hintRows.push(["traveler.name", "Traveller name", hints.traveler_name]);
  if (hintRows.length)
    html += `<h4>${T("Trip details")}</h4>${hintRows
      .map(([k, l, v]) => `<label class="check"><input type="checkbox" data-hint="${k}" data-val="${esc(v)}" checked /> ${T(l)}: <strong>${esc(v)}</strong></label><br/>`)
      .join("")}`;
  if (!items.length && !hintRows.length) html += `<p>${T("Nothing to add was found in these documents. They are kept as attachments.")}</p>`;

  $("#review-body").innerHTML = html;
  $("#review-dialog").showModal();
}

$("#review-dialog").addEventListener("close", async () => {
  const dlg = $("#review-dialog");
  if (!pendingReview) return;
  const { results, items } = pendingReview;
  pendingReview = null;
  if (dlg.returnValue !== "ok") return;
  const checked = new Set($$("#review-body input[data-i]:checked").map((c) => +c.dataset.i));
  // apply edits made in the review table
  for (const el of $$("#review-body [data-e]")) {
    const it = items[+el.dataset.e];
    if (it) it.x[el.dataset.k] = el.dataset.k === "amount" ? Number(el.value) || 0 : el.value.trim();
  }
  let ne = 0;
  items.forEach((it, i) => {
    if (!checked.has(i)) return;
    const x = it.x;
    if (it.kind === "expense") {
      const ccy = normCcy(x.currency);
      trip.expenses.push({
        id: uid(),
        date: x.date || "",
        category: CAT[x.category] ? x.category : "other",
        vendor: x.vendor || "",
        description: x.description || "",
        amount: round2(x.amount),
        currency: ccy,
        rate: ccy === trip.baseCurrency ? 1 : null,
        payment: x.payment === "company" ? "company" : "personal",
        attendees: x.attendees || "",
        receiptId: it.file.id,
        notes: "",
      });
      ne++;
    } else if (it.kind === "flight") {
      trip.flights.push({ id: uid(), mode: x.mode, date: x.date, carrier: x.carrier, number: x.number, from: x.from, to: x.to, depart: x.depart, arrive: x.arrive, cabin: x.cabin, bookingRef: x.booking_ref });
    } else {
      trip.hotels.push({ id: uid(), name: x.name, city: x.city, checkIn: x.check_in, checkOut: x.check_out, confirmation: x.confirmation });
    }
  });
  $$("#review-body input[data-hint]:checked").forEach((c) => setPath(trip, c.dataset.hint, c.dataset.val));
  if (trip.autoDates) {
    const ds = [...trip.expenses.map((e) => e.date), ...trip.flights.map((f) => f.date), ...trip.hotels.flatMap((h) => [h.checkIn, h.checkOut])].filter(Boolean).sort();
    if (ds.length) [trip.startDate, trip.endDate] = [ds[0], ds.at(-1)];
  }
  trip.flights.sort((a, b) => (a.date + a.depart).localeCompare(b.date + b.depart));
  trip.hotels.sort((a, b) => (a.checkIn || "").localeCompare(b.checkIn || ""));
  for (const { file } of results) {
    file.processed = true;
    await dbPut("files", file);
  }
  await saveTripNow();
  renderTripList();
  renderAll();
  if (ne && trip.expenses.some((e) => baseAmount(e) == null)) fillRates(true);
  toast(T("Added {n} expense(s). Check the Expenses tab.", { n: ne }));
});

/* ------------------------------------------------------------------ */
/* Trip details form                                                   */
/* ------------------------------------------------------------------ */

function renderDetails() {
  const form = $("#details-form");
  for (const el of form.elements) {
    if (!el.name) continue;
    const v = getPath(trip, el.name);
    if (el.type === "checkbox") el.checked = !!v;
    else el.value = v ?? "";
  }
}
$("#details-form").addEventListener("input", (e) => {
  const el = e.target;
  if (!el.name) return;
  let v = el.type === "checkbox" ? el.checked : el.value;
  if (el.type === "number") v = el.value === "" ? 0 : Number(el.value);
  if (el.name === "baseCurrency") v = v.toUpperCase();
  if (el.name === "startDate" || el.name === "endDate") trip.autoDates = false;
  setPath(trip, el.name, v);
  saveTrip();
  renderHeader();
  renderTripList();
});

/* ------------------------------------------------------------------ */
/* Itinerary                                                           */
/* ------------------------------------------------------------------ */

const inp = (field, val, type = "text", extra = "") => `<input data-f="${field}" type="${type}" value="${esc(val)}" ${extra} />`;

function renderItinerary() {
  $("#flights-table").innerHTML =
    `<tr><th>${T("Type")}</th><th>${T("Date")}</th><th>${T("Carrier")}</th><th>${T("No.")}</th><th>${T("From")}</th><th>${T("To")}</th><th>${T("Dep.")}</th><th>${T("Arr.")}</th><th>${T("Class")}</th><th>${T("Booking ref")}</th><th></th></tr>` +
    (trip.flights.length
      ? trip.flights
          .map(
            (f) => `<tr data-id="${f.id}">
      <td><select data-f="mode">${["flight", "train", "bus", "ferry"].map((m) => `<option value="${m}" ${f.mode === m ? "selected" : ""}>${T(m)}</option>`).join("")}</select></td>
      <td>${inp("date", f.date, "date")}</td><td>${inp("carrier", f.carrier)}</td><td>${inp("number", f.number)}</td>
      <td>${inp("from", f.from)}</td><td>${inp("to", f.to)}</td><td>${inp("depart", f.depart, "time")}</td><td>${inp("arrive", f.arrive, "time")}</td>
      <td>${inp("cabin", f.cabin)}</td><td>${inp("bookingRef", f.bookingRef)}</td>
      <td><button class="btn icon danger" data-act="del">✕</button></td></tr>`
          )
          .join("")
      : `<tr><td colspan="11" class="muted small">${T("No segments yet — they are filled in automatically from tickets and booking emails.")}</td></tr>`);

  $("#hotels-table").innerHTML =
    `<tr><th>${T("Hotel")}</th><th>${T("City")}</th><th>${T("Check-in")}</th><th>${T("Check-out")}</th><th class="num">${T("Nights")}</th><th>${T("Confirmation")}</th><th></th></tr>` +
    (trip.hotels.length
      ? trip.hotels
          .map(
            (h) => `<tr data-id="${h.id}">
      <td>${inp("name", h.name)}</td><td>${inp("city", h.city)}</td><td>${inp("checkIn", h.checkIn, "date")}</td><td>${inp("checkOut", h.checkOut, "date")}</td>
      <td class="num">${nightsBetween(h.checkIn, h.checkOut) || ""}</td><td>${inp("confirmation", h.confirmation)}</td>
      <td><button class="btn icon danger" data-act="del">✕</button></td></tr>`
          )
          .join("")
      : `<tr><td colspan="7" class="muted small">${T("No hotel stays yet.")}</td></tr>`);
}
function bindItineraryTable(sel, key) {
  const t = $(sel);
  t.addEventListener("change", (e) => {
    const el = e.target.closest("[data-f]");
    if (!el) return;
    const item = trip[key].find((x) => x.id === el.closest("tr").dataset.id);
    item[el.dataset.f] = el.value;
    saveTrip();
    if (key === "hotels") renderItinerary();
  });
  t.addEventListener("click", (e) => {
    if (!e.target.closest("[data-act=del]")) return;
    const id = e.target.closest("tr").dataset.id;
    trip[key] = trip[key].filter((x) => x.id !== id);
    saveTrip();
    renderItinerary();
  });
}
bindItineraryTable("#flights-table", "flights");
bindItineraryTable("#hotels-table", "hotels");
$("#btn-add-flight").addEventListener("click", () => {
  trip.flights.push({ id: uid(), mode: "flight", date: trip.startDate || "", carrier: "", number: "", from: "", to: "", depart: "", arrive: "", cabin: "", bookingRef: "" });
  saveTrip();
  renderItinerary();
});
$("#btn-add-hotel").addEventListener("click", () => {
  trip.hotels.push({ id: uid(), name: "", city: trip.destination || "", checkIn: trip.startDate || "", checkOut: trip.endDate || "", confirmation: "" });
  saveTrip();
  renderItinerary();
});

/* ------------------------------------------------------------------ */
/* Expenses                                                            */
/* ------------------------------------------------------------------ */

function sortedExpenses() {
  return [...trip.expenses].sort((a, b) => (a.date || "").localeCompare(b.date || "") || (a.category || "").localeCompare(b.category || ""));
}

function expenseIssues(e) {
  const out = [];
  if (!e.receiptId) out.push(T("no receipt"));
  if (baseAmount(e) == null) out.push(T("exchange rate missing"));
  if (!e.date) out.push(T("no date"));
  else if (trip.startDate && trip.endDate && (e.date < trip.startDate || e.date > trip.endDate) && e.category !== "airfare" && e.category !== "lodging" && e.category !== "visa" && e.category !== "insurance")
    out.push(T("outside trip dates"));
  if (!(Number(e.amount) > 0)) out.push(T("amount is zero"));
  if ((e.category === "entertainment") && !e.attendees) out.push(T("attendees missing"));
  return out;
}

function totals() {
  let total = 0, company = 0, personal = 0, missing = 0;
  const byCat = {}, byGroup = {}, byDay = {};
  for (const e of trip.expenses) {
    const b = baseAmount(e);
    if (b == null) {
      missing++;
      continue;
    }
    total += b;
    if (e.payment === "company") company += b;
    else personal += b;
    byCat[e.category] = (byCat[e.category] || 0) + b;
    const g = CAT[e.category]?.group || "Other";
    byGroup[g] = (byGroup[g] || 0) + b;
    const d = e.date || "—";
    byDay[d] ??= {};
    byDay[d][g] = (byDay[d][g] || 0) + b;
  }
  const days = daysInclusive(trip.startDate, trip.endDate);
  let perDiem = 0, perDiemDays = "";
  if (trip.perDiem?.enabled && days && trip.perDiem.rate) {
    const pct = (trip.perDiem.travelDayPct === 0 || trip.perDiem.travelDayPct ? Number(trip.perDiem.travelDayPct) : 100) / 100;
    const full = Math.max(days - 2, 0);
    const travel = Math.min(days, 2);
    perDiem = round2(trip.perDiem.rate * (full + travel * pct));
    const rateTxt = fmtMoney(trip.perDiem.rate, trip.baseCurrency);
    perDiemDays = pct === 1 ? T("{days} day(s) × {rate}", { days, rate: rateTxt }) : T("{full} full day(s) + {travel} travel day(s) at {pct}% × {rate}", { full, travel, pct: Math.round(pct * 100), rate: rateTxt });
  }
  const advance = round2(trip.advance || 0);
  const due = round2(personal + perDiem - advance);
  return { total: round2(total), company: round2(company), personal: round2(personal), missing, byCat, byGroup, byDay, perDiem, perDiemDays, advance, due, days };
}

function renderExpenses() {
  const base = trip.baseCurrency;
  const list = sortedExpenses();
  $("#expenses-table").innerHTML =
    `<tr><th>${T("Date")}</th><th>${T("Category")}</th><th>${T("Vendor / description")}</th><th class="num">${T("Amount")}</th><th class="num">${esc(base)}</th><th>${T("Paid")}</th><th>${T("Receipt")}</th><th>${T("Check")}</th></tr>` +
    (list.length
      ? list
          .map((e) => {
            const b = baseAmount(e);
            const issues = expenseIssues(e);
            return `<tr class="clickable" data-id="${e.id}">
        <td>${fmtDate(e.date)}</td>
        <td>${CAT[e.category]?.icon || ""} ${esc(catLabel(e.category))}</td>
        <td>${esc(e.vendor)}<div class="small muted">${esc(e.description)}</div></td>
        <td class="num">${fmtMoney(e.amount, e.currency)}</td>
        <td class="num">${b == null ? `<span class="badge warn">${T("rate?")}</span>` : fmtMoney(b, base)}</td>
        <td>${e.payment === "company" ? `<span class="badge">${T("company")}</span>` : `<span class="badge ok">${T("me")}</span>`}</td>
        <td>${e.receiptId ? receiptNo(e.receiptId) : "—"}</td>
        <td>${issues.map((i) => `<span class="badge warn">${esc(i)}</span>`).join(" ")}</td></tr>`;
          })
          .join("")
      : `<tr><td colspan="8" class="muted small">${T("No expenses yet. Add receipts in the first tab, or click “+ Add expense”.")}</td></tr>`);

  const t = totals();
  $("#expense-totals").innerHTML = `
    <span>${T("Total spent:")} <strong>${fmtMoney(t.total, base)}</strong></span>
    <span>${T("Paid by company:")} <strong>${fmtMoney(t.company, base)}</strong></span>
    <span>${T("Paid by me:")} <strong>${fmtMoney(t.personal, base)}</strong></span>
    ${t.perDiem ? `<span>${T("Per diem:")} <strong>${fmtMoney(t.perDiem, base)}</strong></span>` : ""}
    <span>${T("Due to me:")} <strong>${fmtMoney(t.due, base)}</strong></span>`;

  const warns = [];
  if (t.missing) warns.push(T("{n} expense(s) in a foreign currency have no exchange rate yet — click “Fill exchange rates” or enter them.", { n: t.missing }));
  const noRec = trip.expenses.filter((e) => !e.receiptId).length;
  if (noRec) warns.push(T("{n} expense(s) have no receipt attached.", { n: noRec }));
  if (!trip.startDate || !trip.endDate) warns.push(T("Trip dates are not set (Trip details tab)."));
  if (!trip.purpose) warns.push(T("Business purpose is empty (Trip details tab) — most expense offices require it."));
  $("#expense-warnings").innerHTML = warns.length ? `<div class="warning"><strong>${T("Before submitting:")}</strong><ul>${warns.map((w) => `<li>${esc(w)}</li>`).join("")}</ul></div>` : "";
}

$("#expenses-table").addEventListener("click", (e) => {
  const tr = e.target.closest("tr[data-id]");
  if (tr) openExpenseDialog(trip.expenses.find((x) => x.id === tr.dataset.id));
});
$("#btn-add-expense").addEventListener("click", () => openExpenseDialog(null));

let editingExpense = null;
let editingFromInbox = null;
function openExpenseDialog(exp, preset = {}) {
  editingExpense = exp;
  editingFromInbox = preset.receiptId && !exp ? preset.receiptId : null;
  const form = $("#expense-form");
  form.category.innerHTML = CATEGORIES.map((c) => `<option value="${c.key}">${c.icon} ${T(c.label)}</option>`).join("");
  form.receiptId.innerHTML = `<option value="">${T("— none —")}</option>` + files.map((f, i) => `<option value="${f.id}">R${i + 1} · ${esc(f.name)}</option>`).join("");
  $$(".base-ccy").forEach((s) => (s.textContent = trip.baseCurrency));
  const e = exp || {
    date: trip.startDate || todayISO(),
    category: "meals",
    vendor: "",
    description: "",
    amount: "",
    currency: trip.baseCurrency,
    rate: "",
    payment: "personal",
    attendees: "",
    receiptId: "",
    notes: "",
    ...preset,
  };
  for (const k of ["date", "category", "vendor", "description", "amount", "currency", "rate", "payment", "attendees", "receiptId", "notes"]) form[k].value = e[k] ?? "";
  $("#expense-dialog-title").textContent = exp ? T("Edit expense") : T("New expense");
  $("#btn-expense-delete").hidden = !exp;
  $("#expense-dialog").showModal();
  if (editingFromInbox) {
    const f = files.find((x) => x.id === editingFromInbox);
    if (f) window.open(fileURL(f), "_blank");
  }
}
$("#expense-dialog").addEventListener("close", async () => {
  const dlg = $("#expense-dialog");
  if (dlg.returnValue !== "save") return;
  const form = $("#expense-form");
  const ccy = form.currency.value.trim().toUpperCase();
  const data = {
    date: form.date.value,
    category: form.category.value,
    vendor: form.vendor.value.trim(),
    description: form.description.value.trim(),
    amount: round2(form.amount.value),
    currency: ccy,
    rate: ccy === trip.baseCurrency ? 1 : form.rate.value ? Number(form.rate.value) : null,
    payment: form.payment.value,
    attendees: form.attendees.value.trim(),
    receiptId: form.receiptId.value,
    notes: form.notes.value.trim(),
  };
  if (editingExpense) Object.assign(editingExpense, data);
  else trip.expenses.push({ id: uid(), ...data });
  if (editingFromInbox) {
    const f = files.find((x) => x.id === editingFromInbox);
    if (f) {
      f.processed = true;
      await dbPut("files", f);
    }
  }
  await saveTripNow();
  renderAll();
  if (data.rate == null) fillRates(true);
});
$("#btn-expense-delete").addEventListener("click", async () => {
  if (!editingExpense || !confirm(T("Delete this expense?"))) return;
  trip.expenses = trip.expenses.filter((x) => x !== editingExpense);
  $("#expense-dialog").close("cancel");
  await saveTripNow();
  renderAll();
});

/* ---------- Exchange rates (ECB reference rates via frankfurter.app) ---------- */

async function fillRates(quiet = false) {
  const base = trip.baseCurrency;
  const todo = trip.expenses.filter((e) => e.currency && e.currency !== base && !e.rate);
  if (!todo.length) return quiet || toast(T("All expenses already have exchange rates."));
  let ok = 0;
  const failed = new Set();
  for (const e of todo) {
    const d = e.date && e.date <= todayISO() ? e.date : "latest";
    try {
      const r = await fetch(`https://api.frankfurter.app/${d}?from=${encodeURIComponent(e.currency)}&to=${encodeURIComponent(base)}`);
      if (!r.ok) throw new Error(r.status);
      const j = await r.json();
      const rate = j.rates?.[base];
      if (!rate) throw new Error("no rate");
      e.rate = rate;
      e.notes = e.notes && /ECB|ΕΚΤ/.test(e.notes) ? e.notes : [e.notes, T("ECB rate of {date}", { date: j.date })].filter(Boolean).join("; ");
      ok++;
    } catch {
      failed.add(e.currency);
    }
  }
  await saveTripNow();
  renderExpenses();
  if (currentTab() === "report") renderReport();
  toast(
    T("Filled {n} exchange rate(s).", { n: ok }) + (failed.size ? " " + T("Couldn't find rates for {list} — please enter them by hand (use your card statement rate).", { list: [...failed].join(", ") }) : ""),
    6000
  );
}
$("#btn-rates").addEventListener("click", () => fillRates(false));

/* ------------------------------------------------------------------ */
/* Report                                                              */
/* ------------------------------------------------------------------ */

function reportNumber() {
  const d = (trip.startDate || trip.createdAt || todayISO()).slice(0, 10).replace(/-/g, "");
  return `TE-${d}-${trip.id.slice(0, 4).toUpperCase()}`;
}

function buildReport() {
  const base = trip.baseCurrency;
  const m = (n) => fmtMoney(n, base);
  const t = totals();
  const list = sortedExpenses();
  const tr = trip.traveler || {};
  const nights = trip.hotels.reduce((s, h) => s + nightsBetween(h.checkIn, h.checkOut), 0);

  const flags = [];
  list.forEach((e) => {
    const iss = expenseIssues(e);
    if (iss.length) flags.push(`${fmtDate(e.date)} ${e.vendor || catLabel(e.category)}: ${iss.join(", ")}`);
  });
  if (trip.perDiem?.enabled && list.some((e) => e.category === "meals")) flags.push(T("Per diem claimed and meal receipts also listed — check your company policy."));

  const groupsUsed = GROUPS.filter((g) => t.byGroup[g]);
  const days = Object.keys(t.byDay).sort();

  const html = `<div class="rpt">
  <div class="rpt-head">
    <div><h1>${T("Travel Expense Report")}</h1><div>${esc(trip.name)}</div></div>
    <div style="text-align:right"><div><strong>${T("Report no.")}</strong> ${reportNumber()}</div><div><strong>${T("Date")}</strong> ${fmtDate(todayISO())}</div><div><strong>${T("Currency")}</strong> ${esc(base)}</div></div>
  </div>

  <h2>${T("Employee")}</h2>
  <dl class="kv">
    <dt>${T("Name")}</dt><dd>${esc(tr.name)}</dd><dt>${T("Employee ID")}</dt><dd>${esc(tr.employeeId)}</dd>
    <dt>${T("Department")}</dt><dd>${esc(tr.department)}</dd><dt>${T("Cost centre")}</dt><dd>${esc(tr.costCenter)}</dd>
    <dt>${T("Email")}</dt><dd>${esc(tr.email)}</dd><dt>${T("Approver")}</dt><dd>${esc(tr.manager)}</dd>
  </dl>

  <h2>${T("Trip")}</h2>
  <dl class="kv">
    <dt>${T("Purpose")}</dt><dd style="grid-column: span 3">${esc(trip.purpose) || `<em>${T("— not given —")}</em>`}</dd>
    <dt>${T("Destination")}</dt><dd>${esc(trip.destination)}</dd><dt>${T("Client / customer")}</dt><dd>${esc(trip.client)}</dd>
    <dt>${T("Departure")}</dt><dd>${fmtDate(trip.startDate)}</dd><dt>${T("Return")}</dt><dd>${fmtDate(trip.endDate)}</dd>
    <dt>${T("Duration")}</dt><dd>${t.days ? P(t.days, "{n} day", "{n} days") : ""}${nights ? ", " + P(nights, "{n} hotel night", "{n} hotel nights") : ""}</dd><dt>${T("Receipts")}</dt><dd>${files.length}</dd>
  </dl>

  ${
    trip.flights.length
      ? `<h2>${T("Travel itinerary")}</h2><table><tr><th>${T("Date")}</th><th>${T("Type")}</th><th>${T("Carrier / no.")}</th><th>${T("From")}</th><th>${T("To")}</th><th>${T("Dep.")}</th><th>${T("Arr.")}</th><th>${T("Class")}</th><th>${T("Booking ref")}</th></tr>
    ${trip.flights
      .map(
        (f) => `<tr><td>${fmtDate(f.date)}</td><td>${esc(T(f.mode || ""))}</td><td>${esc(f.carrier)} ${esc(f.number)}</td><td>${esc(f.from)}</td><td>${esc(f.to)}</td><td>${esc(f.depart)}</td><td>${esc(f.arrive)}</td><td>${esc(f.cabin)}</td><td>${esc(f.bookingRef)}</td></tr>`
      )
      .join("")}</table>`
      : ""
  }
  ${
    trip.hotels.length
      ? `<h2>${T("Accommodation")}</h2><table><tr><th>${T("Hotel")}</th><th>${T("City")}</th><th>${T("Check-in")}</th><th>${T("Check-out")}</th><th class="num">${T("Nights")}</th><th>${T("Confirmation")}</th></tr>
    ${trip.hotels
      .map(
        (h) => `<tr><td>${esc(h.name)}</td><td>${esc(h.city)}</td><td>${fmtDate(h.checkIn)}</td><td>${fmtDate(h.checkOut)}</td><td class="num">${nightsBetween(h.checkIn, h.checkOut)}</td><td>${esc(h.confirmation)}</td></tr>`
      )
      .join("")}</table>`
      : ""
  }

  <h2>${T("Summary")}</h2>
  <div class="summary">
    <table>
      <tr><th>${T("Category")}</th><th class="num">${T("Amount")} (${esc(base)})</th></tr>
      ${CATEGORIES.filter((c) => t.byCat[c.key])
        .map((c) => `<tr><td>${T(c.label)}</td><td class="num">${m(t.byCat[c.key])}</td></tr>`)
        .join("")}
      ${t.perDiem ? `<tr><td>${T("Per diem / daily allowance")}</td><td class="num">${m(t.perDiem)}</td></tr>` : ""}
      <tr class="total"><td>${T("Total cost of trip")}</td><td class="num">${m(t.total + t.perDiem)}</td></tr>
    </table>
    <table>
      <tr><th>${T("Reimbursement")}</th><th class="num">${esc(base)}</th></tr>
      <tr><td>${T("Total expenses")}</td><td class="num">${m(t.total)}</td></tr>
      <tr><td>${T("Less: paid directly by company")}</td><td class="num">− ${m(t.company)}</td></tr>
      <tr><td>${T("Paid personally by employee")}</td><td class="num">${m(t.personal)}</td></tr>
      ${t.perDiem ? `<tr><td>${T("Add: per diem")}<div class="small">${esc(t.perDiemDays)}</div></td><td class="num">${m(t.perDiem)}</td></tr>` : ""}
      ${t.advance ? `<tr><td>${T("Less: cash advance received")}</td><td class="num">− ${m(t.advance)}</td></tr>` : ""}
      <tr class="total due"><td>${t.due >= 0 ? T("Amount due to employee") : T("Amount owed back to company")}</td><td class="num">${m(Math.abs(t.due))}</td></tr>
    </table>
  </div>
  ${t.missing ? `<div class="flags"><strong>${T("Note:")}</strong> ${T("{n} expense(s) are excluded from totals because the exchange rate is missing.", { n: t.missing })}</div>` : ""}

  ${
    days.length
      ? `<h2>${T("Daily breakdown")}</h2><table><tr><th>${T("Date")}</th>${groupsUsed.map((g) => `<th class="num">${T(g)}</th>`).join("")}<th class="num">${T("Total")}</th></tr>
    ${days
      .map((d) => {
        const row = t.byDay[d];
        const sum = Object.values(row).reduce((a, b) => a + b, 0);
        return `<tr><td>${d === "—" ? T("no date") : fmtDate(d)}</td>${groupsUsed.map((g) => `<td class="num">${row[g] ? m(row[g]) : ""}</td>`).join("")}<td class="num">${m(sum)}</td></tr>`;
      })
      .join("")}
    <tr class="total"><td>${T("Total")}</td>${groupsUsed.map((g) => `<td class="num">${m(t.byGroup[g])}</td>`).join("")}<td class="num">${m(t.total)}</td></tr></table>`
      : ""
  }

  <h2>${T("Itemised expenses")}</h2>
  <table>
    <tr><th>#</th><th>${T("Date")}</th><th>${T("Category")}</th><th>${T("Vendor / description")}</th><th class="num">${T("Amount")}</th><th class="num">${T("Rate")}</th><th class="num">${esc(base)}</th><th>${T("Paid by")}</th><th>${T("Receipt")}</th></tr>
    ${list
      .map((e, i) => {
        const b = baseAmount(e);
        return `<tr><td>${i + 1}</td><td>${fmtDate(e.date)}</td><td>${esc(catLabel(e.category))}</td>
        <td>${esc(e.vendor)}${e.description ? `<div class="small">${esc(e.description)}</div>` : ""}${e.attendees ? `<div class="small">${T("Attendees:")} ${esc(e.attendees)}</div>` : ""}${
          e.notes ? `<div class="small"><em>${esc(e.notes)}</em></div>` : ""
        }</td>
        <td class="num">${fmtMoney(e.amount, e.currency)}</td><td class="num">${e.currency === base ? "" : e.rate ? Number(e.rate).toLocaleString(locale(), { minimumFractionDigits: 4, maximumFractionDigits: 4 }) : "?"}</td>
        <td class="num">${b == null ? "—" : m(b)}</td><td>${e.payment === "company" ? T("Company") : T("Employee")}</td><td>${e.receiptId ? receiptNo(e.receiptId) : T("missing")}</td></tr>`;
      })
      .join("")}
    ${t.perDiem ? `<tr><td></td><td></td><td>${T("Per diem")}</td><td>${esc(t.perDiemDays)}</td><td></td><td></td><td class="num">${m(t.perDiem)}</td><td>${T("Allowance")}</td><td>—</td></tr>` : ""}
    <tr class="total"><td colspan="6">${T("Total")}</td><td class="num">${m(t.total + t.perDiem)}</td><td colspan="2"></td></tr>
  </table>
  ${flags.length ? `<div class="flags"><strong>${T("Items to review:")}</strong><ul>${flags.map((f) => `<li>${esc(f)}</li>`).join("")}</ul></div>` : ""}
  ${trip.notes ? `<h2>${T("Notes")}</h2><p>${esc(trip.notes)}</p>` : ""}

  <p class="small" style="margin-top:18px">${T("I certify that these expenses were incurred wholly, exclusively and necessarily for business purposes and have not been claimed elsewhere.")}</p>
  <div class="sign"><div>${T("Employee signature & date")}</div><div>${T("Approved by (manager) & date")}</div><div>${T("Finance / expenses office")}</div></div>

  ${$("#opt-receipts").checked && files.length ? receiptsAppendix() : ""}
  </div>`;
  $("#report").innerHTML = html;
}

function receiptsAppendix() {
  return `<div class="receipts-section"><h2>${T("Receipts")}</h2><div class="receipts">${files
    .map((f, i) => {
      const exps = linkedExpenses(f.id);
      const cap = `<div class="cap"><strong>R${i + 1}</strong> · ${esc(f.name)}${exps.length ? " — " + exps.map((e) => `${fmtDate(e.date)} ${esc(e.vendor)} ${fmtMoney(e.amount, e.currency)}`).join("; ") : ""}</div>`;
      if (isImage(f)) return `<div class="receipt"><img src="${fileURL(f)}" alt="R${i + 1}" />${cap}</div>`;
      if (isPDF(f)) return `<div class="receipt">📄 ${T("PDF document — attach the original file.")}${cap}</div>`;
      return `<div class="receipt"><div class="email-text" data-id="${f.id}"></div>${cap}</div>`;
    })
    .join("")}</div></div>`;
}
// Build the report, then fill in the text of email receipts for the appendix.
const reportLang = () => $("#report-lang")?.value || getLang();
async function renderReport() {
  withLang(reportLang(), buildReport);
  for (const el of $$("#report .email-text")) {
    const f = files.find((x) => x.id === el.dataset.id);
    if (!f) continue;
    let txt = await f.blob.text();
    if (/<html|<body/i.test(txt.slice(0, 5000))) txt = new DOMParser().parseFromString(txt, "text/html").body?.innerText || txt;
    el.innerHTML = `<pre style="white-space:pre-wrap;font-size:9px;max-height:420px;overflow:hidden;margin:0">${esc(txt.slice(0, 3000))}</pre>`;
  }
}

$("#opt-receipts").addEventListener("change", () => renderReport());
$("#btn-print").addEventListener("click", async () => {
  await renderReport();
  const imgs = $$("#report img");
  await Promise.all(imgs.map((i) => (i.complete ? null : new Promise((r) => (i.onload = i.onerror = r)))));
  const old = document.title;
  document.title = `${withLang(reportLang(), () => T("Expense report"))} ${reportNumber()} ${trip.traveler?.name || ""}`.trim();
  window.print();
  document.title = old;
});

$("#btn-csv").addEventListener("click", () => withLang(reportLang(), () => {
  const base = trip.baseCurrency;
  const q = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const rows = [["Report no.", "Traveller", "Employee ID", "Trip", "Purpose", "Date", "Category", "Vendor", "Description", "Amount", "Currency", "Exchange rate"].map((h) => T(h)).concat([`${T("Amount")} ${base}`], ["Paid by", "Receipt", "Attendees", "Notes"].map((h) => T(h)))];
  for (const e of sortedExpenses()) {
    const b = baseAmount(e);
    rows.push([
      reportNumber(), trip.traveler?.name, trip.traveler?.employeeId, trip.name, trip.purpose, e.date, catLabel(e.category), e.vendor, e.description,
      e.amount, e.currency, e.currency === base ? 1 : e.rate ?? "", b ?? "", e.payment === "company" ? T("Company") : T("Employee"), e.receiptId ? receiptNo(e.receiptId) : "", e.attendees, e.notes,
    ]);
  }
  const t = totals();
  if (t.perDiem) rows.push([reportNumber(), trip.traveler?.name, trip.traveler?.employeeId, trip.name, trip.purpose, trip.startDate, T("Per diem"), "", t.perDiemDays, t.perDiem, base, 1, t.perDiem, T("Allowance"), "", "", ""]);
  const csv = "﻿" + rows.map((r) => r.map(q).join(",")).join("\r\n");
  download(`${safeName(trip.name)}_expenses.csv`, csv, "text/csv;charset=utf-8");
}));

/* ------------------------------------------------------------------ */
/* Trips: create / delete / backup / import                            */
/* ------------------------------------------------------------------ */

$("#btn-new-trip").addEventListener("click", async () => {
  const t = newTrip();
  trips.push(t);
  await dbPut("trips", t);
  await openTrip(t.id);
  setTab("details");
  $("#details-form [name=name]").select();
});
$("#trip-list").addEventListener("click", (e) => {
  const li = e.target.closest("li[data-id]");
  if (li) openTrip(li.dataset.id);
});
$("#btn-delete-trip").addEventListener("click", async () => {
  if (!confirm(T("Delete the trip “{name}” with all its expenses and receipts? This cannot be undone. (Tip: make a JSON backup first.)", { name: trip.name }))) return;
  for (const f of files) await dbDel("files", f.id);
  await dbDel("trips", trip.id);
  if (trip._sha) tombstones.add(trip.id);
  trips = trips.filter((t) => t.id !== trip.id);
  await openTrip(trips[0]?.id);
  scheduleSync();
});

$("#btn-export-json").addEventListener("click", async () => {
  const out = {
    format: "travel-expenses-backup",
    version: 1,
    trip,
    files: await Promise.all(files.map(async (f) => ({ id: f.id, name: f.name, type: f.type, size: f.size, addedAt: f.addedAt, processed: f.processed, dataURL: await blobToDataURL(f.blob) }))),
  };
  download(`${safeName(trip.name)}_backup.json`, JSON.stringify(out), "application/json");
});

$("#btn-import").addEventListener("click", () => $("#import-file").click());
$("#import-file").addEventListener("change", async (e) => {
  const file = e.target.files[0];
  e.target.value = "";
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    const t = data.trip || data;
    if (!t || typeof t !== "object" || !Array.isArray(t.expenses ?? [])) throw new Error(T("not a trip file"));
    const fresh = { ...newTrip(), ...t, traveler: { ...newTrip().traveler, ...(t.traveler || {}) }, perDiem: { ...newTrip().perDiem, ...(t.perDiem || {}) } };
    fresh.flights = (fresh.flights || []).map((x) => ({ id: uid(), ...x }));
    fresh.hotels = (fresh.hotels || []).map((x) => ({ id: uid(), ...x }));
    fresh.expenses = (fresh.expenses || []).map((x) => ({ id: uid(), payment: "personal", receiptId: "", ...x, currency: (x.currency || fresh.baseCurrency).toUpperCase() }));
    if (!fresh.id || trips.some((x) => x.id === fresh.id)) fresh.id = uid();
    const idMap = {};
    for (const f of data.files || []) {
      const blob = await dataURLToBlob(f.dataURL);
      const rec = { id: uid(), tripId: fresh.id, name: f.name, type: f.type || blob.type, size: blob.size, blob, addedAt: f.addedAt || new Date().toISOString(), processed: f.processed ?? true };
      idMap[f.id] = rec.id;
      await dbPut("files", rec);
    }
    fresh.expenses.forEach((x) => (x.receiptId = idMap[x.receiptId] || ""));
    trips.push(fresh);
    await dbPut("trips", fresh);
    await openTrip(fresh.id);
    toast(T("Imported “{name}”.", { name: fresh.name }));
  } catch (err) {
    alert(T("Could not import this file:") + " " + err.message);
  }
});

/* ------------------------------------------------------------------ */
/* Settings                                                            */
/* ------------------------------------------------------------------ */

function openSettings() {
  const f = $("#settings-form");
  for (const k of ["apiKey", "defaultCurrency", "travelerName", "employeeId", "department", "costCenter", "manager"]) f[k].value = settings[k] || "";
  f.reader.value = settings.reader === "claude" ? "claude" : "local";
  f.lang.value = getLang();
  $("#apikey-row").hidden = f.reader.value !== "claude";
  $("#settings-dialog").showModal();
}
$("#btn-settings").addEventListener("click", openSettings);
$("#btn-open-sync").addEventListener("click", () => {
  $("#settings-dialog").close("cancel");
  renderSyncDialog();
  $("#sync-dialog").showModal();
});
$("#settings-form").addEventListener("change", (e) => {
  if (e.target.name === "reader") $("#apikey-row").hidden = e.target.value !== "claude";
});
$("#settings-dialog").addEventListener("close", () => {
  if ($("#settings-dialog").returnValue !== "save") return;
  const f = $("#settings-form");
  for (const k of ["apiKey", "defaultCurrency", "travelerName", "employeeId", "department", "costCenter", "manager"]) settings[k] = f[k].value.trim();
  settings.defaultCurrency = (settings.defaultCurrency || "").toUpperCase();
  settings.reader = f.reader.value;
  if (settings.reader === "claude" && !settings.apiKey) {
    settings.reader = "local";
    toast(T("No API key entered, so receipts will be read on this device."));
  }
  settings._profileDirty = true;
  saveSettings();
  if (f.lang.value !== getLang()) applyLanguage(f.lang.value);
  if (trip) renderInbox();
  toast(T("Settings saved."));
  scheduleSync();
});

/* ------------------------------------------------------------------ */
/* Quick add: photo → adjust → read → check → saved                    */
/* ------------------------------------------------------------------ */

const QUICK_CATS = ["meals", "taxi", "lodging", "airfare", "train", "parking", "fuel", "other"];
const SHORT = { meals: "Meals", taxi: "Taxi", lodging: "Hotel", airfare: "Flight", train: "Train", parking: "Parking", fuel: "Fuel", other: "Other" };

function stepsBar(active) {
  const s = [
    ["📷", "Photo"],
    ["🔍", "Read"],
    ["✅", "Check & save"],
  ];
  return `<ol class="steps">${s
    .map(([i, l], k) => `<li class="st${k + 1} ${k + 1 === active ? "active" : k + 1 < active ? "done" : ""}"><span>${k + 1 < active ? "✓" : i}</span>${T(l)}</li>`)
    .join("")}</ol>`;
}

// Which trip a new receipt goes to: the open one, else the one happening today, else the latest.
async function ensureTripForQuickAdd() {
  if (trip) return;
  const today = todayISO();
  const current = trips.find((t) => t.startDate && t.startDate <= today && (t.endDate || t.startDate) >= today);
  if (current || trips.length) return openTrip((current || trips[0]).id);
  const t = newTrip();
  t.name = T("Business trip {date}", { date: fmtDate(today) });
  t.autoDates = true; // dates follow the receipts until the user sets them
  trips.push(t);
  await dbPut("trips", t);
  await openTrip(t.id);
  toast(T("New trip created. Add its details later in “Trip details”."));
}

$("#fab").addEventListener("click", async () => {
  await ensureTripForQuickAdd();
  $("#quick-sheet .sheet-trip").textContent = trip.name;
  $("#quick-sheet").showModal();
});
$("#quick-dialog").addEventListener("cancel", (e) => {
  if ($("#quick-dialog").classList.contains("step2")) return e.preventDefault(); // still reading
  renderAll();
  toast(T("Kept in the inbox. You can finish it later."));
});
$("#quick-sheet").addEventListener("click", (e) => {
  const a = e.target.closest("[data-q]")?.dataset.q;
  if (e.target === $("#quick-sheet")) return $("#quick-sheet").close(); // tap on backdrop
  if (!a) return;
  $("#quick-sheet").close();
  if (a === "camera") $("#cam-input").click();
  if (a === "pick") $("#pick-input").click();
  if (a === "email") {
    setTab("inbox");
    $("#email-text").focus();
    $("#email-text").scrollIntoView({ behavior: "smooth", block: "center" });
  }
});
for (const id of ["#cam-input", "#pick-input"]) {
  $(id).addEventListener("change", async (e) => {
    const list = [...e.target.files];
    e.target.value = "";
    if (!list.length) return;
    if (list.length > 1) {
      // several at once: put them in the inbox and read them as a batch
      await addFiles(list);
      setTab("inbox");
      analyzeInbox();
      return;
    }
    quickAdd(list[0]);
  });
}

async function quickAdd(file) {
  // 1. Photo: let the user straighten/crop before reading
  if (file.type.startsWith("image/")) {
    const res = await editImage(file, {
      header: stepsBar(1),
      title: T("Crop and straighten the receipt"),
      saveLabel: T("Next →"),
      enhance: !!settings.quickEnhance,
    });
    if (!res) return toast(T("Cancelled. Nothing was added."));
    if (res.changed) file = new File([res.blob], (file.name || "receipt").replace(/\.\w+$/, "") + ".jpg", { type: "image/jpeg" });
  }
  const [rec] = await addFiles([file], true);
  if (!rec) return;

  // 2. Read
  const dlg = $("#quick-dialog");
  dlg.className = "quick step2";
  dlg.innerHTML = `${stepsBar(2)}<div class="quick-reading"><div class="spinner"></div><p id="q-status">${T("Reading the receipt…")}</p><div class="bar"><div id="q-bar"></div></div></div>`;
  dlg.showModal();
  let data = null;
  try {
    if (useClaude()) {
      const client = new Anthropic({ apiKey: settings.apiKey, dangerouslyAllowBrowser: true, maxRetries: 3 });
      data = await extractFromFile(client, rec);
    } else {
      data = await readLocally(rec, { baseCurrency: trip.baseCurrency, startDate: trip.startDate, endDate: trip.endDate }, (m) => {
        if (m?.status === "recognizing text") {
          $("#q-bar") && ($("#q-bar").style.width = Math.round((m.progress || 0) * 100) + "%");
          $("#q-status") && ($("#q-status").textContent = T("Reading the text…"));
        } else if (m?.status && /load/i.test(m.status) && $("#q-status")) $("#q-status").textContent = T("Preparing text recognition (first time only)…");
      });
    }
  } catch (err) {
    console.error(err);
  }

  // Complex documents (hotel bill with extras, flight ticket…) go to the full review
  if (data && ((data.expenses?.length || 0) > 1 || data.flights?.length || data.hotels?.length)) {
    dlg.close();
    openReview([{ file: rec, data }]);
    return;
  }
  quickForm(rec, data?.expenses?.[0] || null, !data);
}

function quickForm(rec, x, failed) {
  const dlg = $("#quick-dialog");
  const base = trip.baseCurrency;
  const v = {
    date: x?.date || (trip.startDate && todayISO() >= trip.startDate && todayISO() <= (trip.endDate || "9999") ? todayISO() : trip.startDate || todayISO()),
    category: x?.category && CAT[x.category] ? x.category : "meals",
    vendor: x?.vendor || "",
    description: x?.description || "",
    amount: x?.amount ? String(x.amount) : "",
    currency: (x?.currency || base || "EUR").toUpperCase(),
    payment: x?.payment === "company" ? "company" : "personal",
    attendees: x?.attendees || "",
  };
  const note = failed
    ? `<p class="q-note warn">${T("Couldn't read this one, so please type the amount.")}</p>`
    : x
      ? `<p class="q-note">${T("Found these details. Please check them against the photo.")}</p>`
      : `<p class="q-note warn">${T("No total was found. Please type the amount.")}</p>`;
  dlg.className = "quick step3";
  dlg.innerHTML = `${stepsBar(3)}
    <div class="quick-body">
      <div class="q-photo">${isImage(rec) ? `<img src="${fileURL(rec)}" alt="${T("Receipt")}" />` : `<div class="thumb big">${isPDF(rec) ? "📄" : "✉️"}</div>`}</div>
      <div class="q-form">
        ${note}
        <label class="q-amount-label">${T("Amount")}
          <div class="q-amount"><input id="q-amount" inputmode="decimal" autocomplete="off" value="${esc(v.amount)}" placeholder="0,00" /><input id="q-ccy" maxlength="3" value="${esc(v.currency)}" /></div>
        </label>
        <label>${T("Date")}<input id="q-date" type="date" value="${esc(v.date)}" /></label>
        <div class="q-label">${T("Category")}</div>
        <div class="cat-chips">${QUICK_CATS.map((k) => `<button type="button" data-cat="${k}" class="${k === v.category ? "on" : ""}">${CAT[k].icon}<span>${T(SHORT[k])}</span></button>`).join("")}</div>
        <select id="q-cat">${CATEGORIES.map((c) => `<option value="${c.key}" ${c.key === v.category ? "selected" : ""}>${c.icon} ${T(c.label)}</option>`).join("")}</select>
        <label>${T("Vendor / shop")}<input id="q-vendor" value="${esc(v.vendor)}" /></label>
        <label>${T("Description (optional)")}<input id="q-desc" value="${esc(v.description)}" /></label>
        <label id="q-att-row" ${["meals", "entertainment"].includes(v.category) ? "" : "hidden"}>${T("Attendees (for client meals)")}<input id="q-att" value="${esc(v.attendees)}" /></label>
        <div class="q-label">${T("Who paid?")}</div>
        <div class="seg" id="q-pay"><button type="button" data-pay="personal" class="${v.payment === "personal" ? "on" : ""}">💳 ${T("I paid")}</button><button type="button" data-pay="company" class="${v.payment === "company" ? "on" : ""}">🏢 ${T("Company paid")}</button></div>
      </div>
    </div>
    <div class="quick-actions">
      <button type="button" class="btn" data-qa="later">${T("Later")}</button>
      <button type="button" class="btn next" data-qa="again">${T("Save + next")} 📷</button>
      <button type="button" class="btn save big" data-qa="save">${T("Save")} ✓</button>
    </div>`;
  if (!dlg.open) dlg.showModal();
  const setCat = (k) => {
    $$(".cat-chips button", dlg).forEach((b) => b.classList.toggle("on", b.dataset.cat === k));
    $("#q-cat").value = k;
    $("#q-att-row").hidden = !["meals", "entertainment"].includes(k);
  };
  dlg.onclick = async (e) => {
    const c = e.target.closest("[data-cat]");
    if (c) return setCat(c.dataset.cat);
    const p = e.target.closest("[data-pay]");
    if (p) return $$("#q-pay button").forEach((b) => b.classList.toggle("on", b === p));
    const a = e.target.closest("[data-qa]")?.dataset.qa;
    if (!a) return;
    if (a === "later") {
      dlg.close();
      renderAll();
      return toast(T("Kept in the inbox. You can finish it later."));
    }
    const amount = Number(String($("#q-amount").value).replace(/\s/g, "").replace(/,(?=\d{1,2}$)/, ".").replace(/,/g, ""));
    if (!(amount > 0)) {
      $("#q-amount").focus();
      $("#q-amount").classList.add("invalid");
      return toast(T("Please enter the amount."));
    }
    const ccy = ($("#q-ccy").value.trim() || base).toUpperCase();
    const exp = {
      id: uid(),
      date: $("#q-date").value,
      category: $("#q-cat").value,
      vendor: $("#q-vendor").value.trim(),
      description: $("#q-desc").value.trim(),
      amount: round2(amount),
      currency: ccy,
      rate: ccy === base ? 1 : null,
      payment: $("#q-pay .on")?.dataset.pay || "personal",
      attendees: $("#q-att").value.trim(),
      receiptId: rec.id,
      notes: "",
    };
    trip.expenses.push(exp);
    if (exp.date && (trip.autoDates || !trip.startDate)) {
      if (!trip.startDate || exp.date < trip.startDate) trip.startDate = exp.date;
      if (!trip.endDate || exp.date > trip.endDate) trip.endDate = exp.date;
    }
    rec.processed = true;
    await dbPut("files", rec);
    await saveTripNow();
    dlg.close();
    renderAll();
    if (exp.rate == null) fillRates(true);
    toast(`✓ ${T("Saved:")} ${fmtMoney(exp.amount, exp.currency)} · ${catLabel(exp.category)}`);
    if (a === "again") {
      $("#quick-sheet .sheet-trip").textContent = trip.name;
      $("#quick-sheet").showModal();
    }
  };
  $("#q-cat").onchange = (e) => setCat(e.target.value);
  if (!v.amount) setTimeout(() => $("#q-amount")?.focus(), 50);
}

/* ------------------------------------------------------------------ */
/* Sync between devices (private GitHub repository)                   */
/* ------------------------------------------------------------------ */

const PROFILE_KEYS = ["travelerName", "employeeId", "department", "costCenter", "manager", "defaultCurrency", "reader"];
const lsGet = (k, d) => {
  try {
    return JSON.parse(localStorage.getItem(k)) ?? d;
  } catch {
    return d;
  }
};
const lsSet = (k, v) => {
  try {
    v == null ? localStorage.removeItem(k) : localStorage.setItem(k, JSON.stringify(v));
  } catch {}
};
let syncCfg = lsGet("te-sync", null); // { owner, repo, token }
const tombstones = {
  list: () => lsGet("te-tombstones", []),
  add: (id) => lsSet("te-tombstones", [...new Set([...lsGet("te-tombstones", []), id])]),
  remove: (id) => lsSet("te-tombstones", lsGet("te-tombstones", []).filter((x) => x !== id)),
};
const syncState = { running: false, again: false, last: lsGet("te-sync-last", null), error: "" };

function syncContext() {
  return {
    store: new GitHubStore(syncCfg),
    trips: () => trips,
    filesForTrip: (id) => dbFilesForTrip(id),
    putFile: (f) => dbPut("files", f),
    deleteFile: (id) => dbDel("files", id),
    putTrip: async (t) => {
      const i = trips.findIndex((x) => x.id === t.id);
      if (i >= 0) trips[i] = t;
      else trips.push(t);
      if (trip?.id === t.id) trip = t;
      await dbPut("trips", t);
    },
    deleteTripLocal: async (id) => {
      for (const f of await dbFilesForTrip(id)) await dbDel("files", f.id);
      await dbDel("trips", id);
      trips = trips.filter((t) => t.id !== id);
    },
    markPushed: async (t, sha, rev) => {
      t._sha = sha;
      t._pushedRev = rev;
      if (trips.includes(t)) await dbPut("trips", t);
    },
    isBusy: (id) => trip?.id === id && !!document.querySelector("dialog[open]:not(#sync-dialog)"),
    tombstones,
    profile: {
      get: () => ({ data: Object.fromEntries(PROFILE_KEYS.map((k) => [k, settings[k] || ""])), sha: settings._profileSha, dirty: !!settings._profileDirty }),
      synced: (sha) => {
        settings._profileSha = sha;
        settings._profileDirty = false;
        saveSettings();
      },
      apply: (data, sha) => {
        for (const k of PROFILE_KEYS) if (data[k] !== undefined) settings[k] = data[k];
        settings._profileSha = sha;
        settings._profileDirty = false;
        saveSettings();
      },
    },
    blobToBase64,
  };
}

const scheduleSync = debounce(() => syncNow(), 3000);

async function syncNow() {
  if (!syncCfg) return;
  if (syncState.running) {
    syncState.again = true;
    return;
  }
  syncState.running = true;
  syncState.error = "";
  renderSyncPill();
  const openId = trip?.id;
  try {
    const { changed, removed } = await runSync(syncContext());
    syncState.last = new Date().toISOString();
    lsSet("te-sync-last", syncState.last);
    if (removed.has(openId)) await openTrip(trips[0]?.id);
    else if (openId && changed.has(openId)) {
      // reload the open trip with the newer copy from the other device
      await openTrip(openId);
      toast(T("Updated with changes from your other device."));
    } else if (!openId && trips.length) await openTrip(trips[0].id);
    renderTripList();
  } catch (err) {
    console.error(err);
    syncState.error =
      err instanceof SyncError && err.status === 0
        ? "offline"
        : err?.status === 401
          ? T("The sync key was rejected or has expired. Connect again.")
          : err?.message || String(err);
  }
  syncState.running = false;
  renderSyncPill();
  if ($("#sync-dialog").open) renderSyncDialog();
  if (syncState.again) {
    syncState.again = false;
    syncNow();
  }
}

function renderSyncPill() {
  const p = $("#sync-pill");
  let cls = "off", txt = T("Sync off");
  if (syncCfg) {
    if (syncState.running) [cls, txt] = ["busy", T("Syncing…")];
    else if (syncState.error === "offline") [cls, txt] = ["warn", T("Offline")];
    else if (syncState.error) [cls, txt] = ["err", T("Sync problem")];
    else [cls, txt] = ["ok", syncState.last ? T("Synced") + " " + new Date(syncState.last).toLocaleTimeString(locale(), { hour: "2-digit", minute: "2-digit" }) : T("Synced")];
  }
  p.className = "pill " + cls;
  p.innerHTML = `<span class="dot"></span>${esc(txt)}`;
}
$("#sync-pill").addEventListener("click", () => {
  renderSyncDialog();
  $("#sync-dialog").showModal();
});

function connectLink() {
  const payload = btoa(JSON.stringify(syncCfg)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return `${location.origin}${location.pathname}#connect=${payload}`;
}

function renderSyncDialog() {
  const body = $("#sync-body");
  if (!syncCfg) {
    body.innerHTML = `
      <h3>${T("Sync between your devices")}</h3>
      <div class="join-box">
        <div class="join-title">📲 ${T("Already syncing on another device?")}</div>
        <p class="small">${T("On that device open Sync → “Connect another device”. Then here:")}</p>
        <div class="join-actions">
          <button type="button" class="btn join-scan" id="btn-scan-qr">📷 ${T("Scan QR code")}</button>
          <button type="button" class="btn" id="btn-paste-link">🔗 ${T("Paste link")}</button>
        </div>
        <div id="paste-box" hidden>
          <textarea id="paste-link" rows="3" placeholder="https://…#connect=…"></textarea>
          <button type="button" class="btn primary" id="btn-use-link">${T("Connect")}</button>
        </div>
        <p class="small err-text" id="join-err"></p>
      </div>
      <details class="first-setup">
      <summary><strong>🆕 ${T("First time: set up sync")}</strong> <span class="muted small">${T("(only on your first device)")}</span></summary>
      <p class="muted small">${T("Your trips and receipts are kept in a private GitHub repository in your own account, so your phone, tablet and computer all show the same data. It's free, and only you can see it.")}</p>
      <ol class="setup-steps">
        <li><strong>${T("Create a private repository")}</strong> <code>travel-expenses-data</code>. ${T("Choose Private and tick “Add a README file”.")}<br/>
          <a class="btn" href="https://github.com/new?name=travel-expenses-data&visibility=private" target="_blank" rel="noopener">${T("Open GitHub → New repository")}</a></li>
        <li><strong>${T("Create a key")}</strong> ${T("(a fine-grained token):")}<br/>
          <a class="btn" href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noopener">${T("Open GitHub → New token")}</a>
          <ul class="small">
            <li>${T("Token name: Travel expenses. Expiration: up to 1 year.")}</li>
            <li>${T("Repository access → Only select repositories → travel-expenses-data")}</li>
            <li>${T("Permissions → Repository permissions → Contents → Read and write")}</li>
            <li>${T("Click Generate token and copy it.")}</li>
          </ul></li>
        <li><strong>${T("Paste it here:")}</strong></li>
      </ol>
      <form id="sync-connect" class="form-grid">
        <label class="span2">${T("Key (token)")}<input name="token" type="password" autocomplete="off" placeholder="github_pat_…" required /></label>
        <label class="span2">${T("Repository")}<input name="repo" value="travel-expenses-data" required /></label>
        <p class="span2 small err-text" id="sync-err"></p>
        <div class="span2 row between"><span></span><button class="btn primary">${T("Connect")}</button></div>
      </form>
      <p class="muted small">${T("Do this once. Then, to add your other devices, use “Connect another device”: it shows a QR code to scan with your phone or tablet.")}</p>
      </details>
      <div class="row between" style="margin-top:.75rem"><span></span><button type="button" class="btn" data-close>${T("Close")}</button></div>`;
    $("#btn-scan-qr").addEventListener("click", async () => {
      const text = await scanQR();
      if (text) await connectFromLink(text, { ask: false, errEl: $("#join-err") });
    });
    $("#btn-paste-link").addEventListener("click", () => {
      $("#paste-box").hidden = false;
      $("#paste-link").focus();
    });
    $("#btn-use-link").addEventListener("click", () => connectFromLink($("#paste-link").value, { ask: false, errEl: $("#join-err") }));
    $("#sync-connect").addEventListener("submit", async (e) => {
      e.preventDefault();
      const f = e.target;
      const btn = f.querySelector("button.primary");
      btn.disabled = true;
      btn.textContent = T("Checking…");
      try {
        syncCfg = await verifyConnection(f.token.value, f.repo.value);
        lsSet("te-sync", syncCfg);
        renderSyncDialog();
        await syncNow();
        toast(T("Connected. Your data is now synced."));
      } catch (err) {
        $("#sync-err").textContent = err.message;
        btn.disabled = false;
        btn.textContent = T("Connect");
      }
    });
  } else {
    body.innerHTML = `
      <h3>${T("Sync between your devices")}</h3>
      <p>${T("Connected to")} <strong>github.com/${esc(syncCfg.owner)}/${esc(syncCfg.repo)}</strong> (${T("private")}).</p>
      <p class="small ${syncState.error ? "err-text" : "muted"}">${
        syncState.running ? T("Syncing now…") : syncState.error === "offline" ? T("No internet right now. Changes are saved here and will sync when you are back online.") : syncState.error ? esc(syncState.error) : syncState.last ? T("Last synced") + " " + new Date(syncState.last).toLocaleString(locale()) : ""
      }</p>
      <div class="row wrap">
        <button class="btn primary" id="btn-sync-now">⟳ ${T("Sync now")}</button>
        <button class="btn" id="btn-show-qr">📱 ${T("Connect another device")}</button>
      </div>
      <div id="qr-box" hidden>
        <p class="small">${T("On your phone or tablet, open the camera and scan this code. Or send yourself the link and open it on the other device.")}</p>
        <div id="qr"></div>
        <div class="row wrap"><button class="btn" id="btn-copy-link">${T("Copy link")}</button></div>
        <p class="small warn-text">⚠️ ${T("This code contains your sync key. Show it only to your own devices.")}</p>
      </div>
      <div class="row between" style="margin-top:1rem">
        <button class="btn danger" id="btn-disconnect">${T("Disconnect this device")}</button>
        <button class="btn" data-close>${T("Close")}</button>
      </div>`;
    $("#btn-sync-now").addEventListener("click", () => syncNow().then(renderSyncDialog));
    $("#btn-show-qr").addEventListener("click", () => {
      const q = qrcode(0, "M");
      q.addData(connectLink());
      q.make();
      $("#qr").innerHTML = q.createSvgTag({ cellSize: 5, margin: 4, scalable: true });
      $("#qr-box").hidden = false;
    });
    $("#btn-copy-link").addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(connectLink());
        toast(T("Link copied. Open it on your other device."));
      } catch {
        prompt(T("Copy this link:"), connectLink());
      }
    });
    $("#btn-disconnect").addEventListener("click", () => {
      if (!confirm(T("Stop syncing on this device? Your data stays here and in the repository."))) return;
      syncCfg = null;
      lsSet("te-sync", null);
      renderSyncDialog();
      renderSyncPill();
    });
  }
  body.querySelectorAll("[data-close]").forEach((b) => b.addEventListener("click", () => $("#sync-dialog").close()));
}

// Opening the app through a "connect" link or QR code
async function handleConnectLink() {
  if (!/^#connect=/.test(location.hash)) return;
  const link = location.href;
  history.replaceState(null, "", location.pathname + location.search);
  await connectFromLink(link, { ask: true });
}

// Connect using a link / QR content from another device ("…#connect=<code>").
async function connectFromLink(text, { ask = false, errEl = null } = {}) {
  const fail = (msg) => (errEl ? (errEl.textContent = msg) : alert(msg));
  const m = String(text || "").trim().match(/#connect=([\w-]+)/);
  let cfg;
  try {
    if (!m) throw new Error("no code");
    cfg = JSON.parse(atob(m[1].replace(/-/g, "+").replace(/_/g, "/")));
    if (!cfg.token || !cfg.repo || !cfg.owner) throw new Error("bad link");
  } catch {
    return fail(T("This connect link is not valid. Create a new one on your other device."));
  }
  if (syncCfg && syncCfg.token === cfg.token && syncCfg.repo === cfg.repo) return toast(T("This device is already connected."));
  if (ask && !confirm(T("Connect this device to your synced trips (github.com/{repo})?", { repo: `${cfg.owner}/${cfg.repo}` }))) return;
  if (errEl) errEl.textContent = T("Checking…");
  try {
    syncCfg = await verifyConnection(cfg.token, `${cfg.owner}/${cfg.repo}`);
  } catch (err) {
    if (err?.status === 0 && err.message === "offline") {
      syncCfg = cfg; // no internet now: save it, sync later
    } else return fail(err.message);
  }
  lsSet("te-sync", syncCfg);
  if (errEl) errEl.textContent = "";
  toast(T("Connected. Downloading your trips…"));
  if ($("#sync-dialog").open) renderSyncDialog();
  await syncNow();
}

/* ------------------------------------------------------------------ */
/* Boot                                                                */
/* ------------------------------------------------------------------ */

// Language
function applyLanguage(l, save = true) {
  setLang(l);
  if (save) {
    settings.lang = getLang();
    saveSettings();
  }
  applyStatic();
  $("#lang-label").textContent = getLang() === "el" ? "EN" : "ΕΛ";
  $("#report-lang").value = getLang();
  renderSyncPill();
  renderTripList();
  if (trip) renderAll();
  if ($("#sync-dialog").open) renderSyncDialog();
}
$("#btn-lang").addEventListener("click", () => applyLanguage(getLang() === "el" ? "en" : "el"));
$("#report-lang").addEventListener("change", () => renderReport());
applyLanguage(getLang(), false);

trips = await dbGetAll("trips");
let last = "";
try {
  last = localStorage.getItem("te-last-trip") || "";
} catch {}
await openTrip(trips.find((t) => t.id === last)?.id || trips[0]?.id);
await handleConnectLink();
renderSyncPill();
syncNow();
setInterval(() => document.visibilityState === "visible" && syncNow(), 60000);
document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && syncNow());
window.addEventListener("online", () => syncNow());
