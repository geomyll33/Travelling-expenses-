// Receipt photo editor: rotate, straighten, crop and "enhance for reading".
// Touch-friendly (pointer events). Returns { blob, changed } or null if cancelled.
//
//   const res = await editImage(blob, { title, saveLabel, header, enhance });

import { T } from "./i18n.js";

const WORK_MAX = 2400; // longest side we work at (keeps phones fast)

export async function editImage(blob, opts = {}) {
  let bmp;
  try {
    bmp = await createImageBitmap(blob);
  } catch {
    alert(T("This image format can't be edited in this browser. Try a JPG or PNG."));
    return null;
  }
  // working copy, downscaled
  const scale0 = Math.min(1, WORK_MAX / Math.max(bmp.width, bmp.height));
  const src = document.createElement("canvas");
  src.width = Math.round(bmp.width * scale0);
  src.height = Math.round(bmp.height * scale0);
  src.getContext("2d").drawImage(bmp, 0, 0, src.width, src.height);

  const st = { quarter: 0, fine: 0, crop: { x: 0, y: 0, w: 1, h: 1 }, enhance: !!opts.enhance };
  let rotated = null; // canvas after rotation (+ enhance)

  const dlg = document.createElement("dialog");
  dlg.className = "editor";
  dlg.innerHTML = `
    ${opts.header || ""}
    <div class="editor-title">${opts.title || T("Adjust the photo")}</div>
    <div class="editor-hint">${T("Drag the corners to crop to the receipt. Rotate it so the text is upright.")}</div>
    <div class="editor-stage"><canvas></canvas></div>
    <div class="editor-tools">
      <button type="button" class="btn tool" data-t="left" title="${T("Rotate left")}">⟲<span>${T("Left")}</span></button>
      <button type="button" class="btn tool" data-t="right" title="${T("Rotate right")}">⟳<span>${T("Right")}</span></button>
      <label class="straighten">${T("Straighten")} <input type="range" min="-15" max="15" step="0.5" value="0" /></label>
      <button type="button" class="btn tool" data-t="enhance" title="${T("Black and white, higher contrast")}">✨<span>${T("Enhance")}</span></button>
      <button type="button" class="btn tool" data-t="reset" title="${T("Undo all changes")}">↺<span>${T("Reset")}</span></button>
    </div>
    <div class="editor-actions">
      <button type="button" class="btn" data-a="cancel">${T("Cancel")}</button>
      <button type="button" class="btn primary big" data-a="save">${opts.saveLabel || T("Save")}</button>
    </div>`;
  document.body.appendChild(dlg);
  const cv = dlg.querySelector("canvas");
  const ctx = cv.getContext("2d");
  const range = dlg.querySelector("input[type=range]");
  const enhBtn = dlg.querySelector("[data-t=enhance]");

  function buildRotated() {
    const ang = ((st.quarter * 90 + st.fine) * Math.PI) / 180;
    const w = src.width, h = src.height;
    const c = Math.abs(Math.cos(ang)), s = Math.abs(Math.sin(ang));
    const W = Math.round(w * c + h * s), H = Math.round(w * s + h * c);
    const r = document.createElement("canvas");
    r.width = W;
    r.height = H;
    const g = r.getContext("2d");
    g.fillStyle = "#fff";
    g.fillRect(0, 0, W, H);
    g.translate(W / 2, H / 2);
    g.rotate(ang);
    g.drawImage(src, -w / 2, -h / 2);
    if (st.enhance) enhanceCanvas(r);
    rotated = r;
  }

  // display geometry
  let view = { s: 1, ox: 0, oy: 0 };
  function layout() {
    const stage = dlg.querySelector(".editor-stage");
    const maxW = stage.clientWidth || 600;
    const maxH = Math.max(220, Math.min(window.innerHeight * 0.58, 900));
    const s = Math.min(maxW / rotated.width, maxH / rotated.height);
    const dpr = window.devicePixelRatio || 1;
    cv.style.width = Math.round(rotated.width * s) + "px";
    cv.style.height = Math.round(rotated.height * s) + "px";
    cv.width = Math.round(rotated.width * s * dpr);
    cv.height = Math.round(rotated.height * s * dpr);
    view = { s: s * dpr, dpr };
    draw();
  }
  function draw() {
    const { s } = view;
    ctx.clearRect(0, 0, cv.width, cv.height);
    ctx.drawImage(rotated, 0, 0, rotated.width * s, rotated.height * s);
    const W = cv.width, H = cv.height;
    const x = st.crop.x * W, y = st.crop.y * H, w = st.crop.w * W, h = st.crop.h * H;
    ctx.fillStyle = "rgba(0,0,0,.5)";
    ctx.fillRect(0, 0, W, y);
    ctx.fillRect(0, y + h, W, H - y - h);
    ctx.fillRect(0, y, x, h);
    ctx.fillRect(x + w, y, W - x - w, h);
    ctx.strokeStyle = "#ffb020";
    ctx.lineWidth = 2 * view.dpr;
    ctx.strokeRect(x, y, w, h);
    // thirds
    ctx.strokeStyle = "rgba(255,176,32,.45)";
    ctx.lineWidth = 1 * view.dpr;
    for (let i = 1; i < 3; i++) {
      ctx.beginPath(); ctx.moveTo(x + (w * i) / 3, y); ctx.lineTo(x + (w * i) / 3, y + h); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(x, y + (h * i) / 3); ctx.lineTo(x + w, y + (h * i) / 3); ctx.stroke();
    }
    // corner handles
    const hs = 14 * view.dpr;
    ctx.fillStyle = "#ffb020";
    for (const [cx, cy] of [[x, y], [x + w, y], [x, y + h], [x + w, y + h]]) {
      ctx.beginPath();
      ctx.arc(cx, cy, hs / 1.4, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // ---- crop interaction ----
  let drag = null;
  function pt(e) {
    const r = cv.getBoundingClientRect();
    return { x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height, rw: r.width, rh: r.height };
  }
  cv.addEventListener("pointerdown", (e) => {
    const p = pt(e);
    const c = st.crop;
    const tolX = 30 / p.rw, tolY = 30 / p.rh;
    const corners = { nw: [c.x, c.y], ne: [c.x + c.w, c.y], sw: [c.x, c.y + c.h], se: [c.x + c.w, c.y + c.h] };
    let mode = null;
    for (const [k, [cx, cy]] of Object.entries(corners)) if (Math.abs(p.x - cx) < tolX && Math.abs(p.y - cy) < tolY) mode = k;
    if (!mode) {
      if (Math.abs(p.y - c.y) < tolY && p.x > c.x && p.x < c.x + c.w) mode = "n";
      else if (Math.abs(p.y - (c.y + c.h)) < tolY && p.x > c.x && p.x < c.x + c.w) mode = "s";
      else if (Math.abs(p.x - c.x) < tolX && p.y > c.y && p.y < c.y + c.h) mode = "w";
      else if (Math.abs(p.x - (c.x + c.w)) < tolX && p.y > c.y && p.y < c.y + c.h) mode = "e";
      else if (p.x > c.x && p.x < c.x + c.w && p.y > c.y && p.y < c.y + c.h) mode = "move";
    }
    if (!mode) return;
    drag = { mode, start: p, crop: { ...c } };
    cv.setPointerCapture(e.pointerId);
    e.preventDefault();
  });
  cv.addEventListener("pointermove", (e) => {
    if (!drag) return;
    const p = pt(e);
    const dx = p.x - drag.start.x, dy = p.y - drag.start.y;
    const o = drag.crop;
    const MIN = 0.06;
    let { x, y, w, h } = o;
    const m = drag.mode;
    if (m === "move") {
      x = clamp(o.x + dx, 0, 1 - o.w);
      y = clamp(o.y + dy, 0, 1 - o.h);
    } else {
      let x1 = o.x, y1 = o.y, x2 = o.x + o.w, y2 = o.y + o.h;
      if (m.includes("w")) x1 = clamp(o.x + dx, 0, x2 - MIN);
      if (m.includes("e")) x2 = clamp(o.x + o.w + dx, x1 + MIN, 1);
      if (m.includes("n")) y1 = clamp(o.y + dy, 0, y2 - MIN);
      if (m.includes("s")) y2 = clamp(o.y + o.h + dy, y1 + MIN, 1);
      x = x1; y = y1; w = x2 - x1; h = y2 - y1;
    }
    st.crop = { x, y, w, h };
    draw();
  });
  const endDrag = () => (drag = null);
  cv.addEventListener("pointerup", endDrag);
  cv.addEventListener("pointercancel", endDrag);

  // ---- tools ----
  function refresh(resetCrop) {
    if (resetCrop) st.crop = { x: 0, y: 0, w: 1, h: 1 };
    buildRotated();
    layout();
    enhBtn.classList.toggle("on", st.enhance);
  }
  dlg.querySelector(".editor-tools").addEventListener("click", (e) => {
    const t = e.target.closest("[data-t]")?.dataset.t;
    if (!t) return;
    if (t === "left") { st.quarter = (st.quarter + 3) % 4; refresh(true); }
    if (t === "right") { st.quarter = (st.quarter + 1) % 4; refresh(true); }
    if (t === "enhance") { st.enhance = !st.enhance; refresh(false); }
    if (t === "reset") { st.quarter = 0; st.fine = 0; st.enhance = false; range.value = 0; refresh(true); }
  });
  let fineTimer;
  range.addEventListener("input", () => {
    st.fine = Number(range.value);
    clearTimeout(fineTimer);
    fineTimer = setTimeout(() => refresh(false), 30);
  });
  const onResize = () => rotated && layout();
  window.addEventListener("resize", onResize);

  dlg.showModal();
  refresh(true);

  const result = await new Promise((resolve) => {
    dlg.addEventListener("click", async (e) => {
      const a = e.target.closest("[data-a]")?.dataset.a;
      if (a === "cancel") resolve(null);
      if (a === "save") resolve(await output());
    });
    dlg.addEventListener("cancel", (e) => {
      e.preventDefault();
      resolve(null);
    });
  });
  window.removeEventListener("resize", onResize);
  dlg.close();
  dlg.remove();
  return result;

  async function output() {
    const c = st.crop;
    const untouched = st.quarter === 0 && st.fine === 0 && !st.enhance && c.x === 0 && c.y === 0 && c.w === 1 && c.h === 1;
    if (untouched) return { blob, changed: false };
    const sx = Math.round(c.x * rotated.width), sy = Math.round(c.y * rotated.height);
    const sw = Math.max(1, Math.round(c.w * rotated.width)), sh = Math.max(1, Math.round(c.h * rotated.height));
    // keep at most 2000px on the long side for storage/sync
    const k = Math.min(1, 2000 / Math.max(sw, sh));
    const out = document.createElement("canvas");
    out.width = Math.round(sw * k);
    out.height = Math.round(sh * k);
    const g = out.getContext("2d");
    g.imageSmoothingQuality = "high";
    g.drawImage(rotated, sx, sy, sw, sh, 0, 0, out.width, out.height);
    const b = await new Promise((r) => out.toBlob(r, "image/jpeg", 0.88));
    return { blob: b, changed: true };
  }
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

// Grayscale + automatic contrast stretch: makes faded thermal receipts readable.
export function enhanceCanvas(c) {
  const g = c.getContext("2d");
  const img = g.getImageData(0, 0, c.width, c.height);
  const d = img.data;
  const hist = new Uint32Array(256);
  for (let i = 0; i < d.length; i += 4) {
    const v = (d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114) | 0;
    d[i] = v;
    hist[v]++;
  }
  const total = d.length / 4;
  let lo = 0, hi = 255, acc = 0;
  for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc > total * 0.02) { lo = v; break; } }
  acc = 0;
  for (let v = 255; v >= 0; v--) { acc += hist[v]; if (acc > total * 0.03) { hi = v; break; } }
  if (hi - lo < 20) { lo = Math.max(0, lo - 10); hi = Math.min(255, hi + 10); }
  const lut = new Uint8ClampedArray(256);
  for (let v = 0; v < 256; v++) {
    const n = clamp((v - lo) / (hi - lo), 0, 1);
    lut[v] = Math.round(Math.pow(n, 1.15) * 255); // slightly darker text
  }
  for (let i = 0; i < d.length; i += 4) {
    const v = lut[d[i]];
    d[i] = d[i + 1] = d[i + 2] = v;
  }
  g.putImageData(img, 0, 0);
}
