// In-app QR scanner: opens the back camera and returns the text of the first QR code it sees.
// Uses the browser's BarcodeDetector when available, otherwise jsQR (vendor/jsQR.js).
import { T } from "./i18n.js";

let jsQRLoaded = null;
async function getJsQR() {
  if (!jsQRLoaded) jsQRLoaded = import("./vendor/jsQR.js").then(() => self.jsQR);
  return jsQRLoaded;
}

export async function scanQR() {
  if (!navigator.mediaDevices?.getUserMedia) {
    alert(T("This browser can't open the camera. Use “Paste link” instead."));
    return null;
  }
  const dlg = document.createElement("dialog");
  dlg.className = "scanner";
  dlg.innerHTML = `
    <div class="scanner-title">📷 ${T("Point the camera at the QR code")}</div>
    <div class="scanner-hint">${T("On your other device: Sync → Connect another device.")}</div>
    <div class="scanner-view"><video playsinline muted></video><div class="scanner-frame"></div></div>
    <p class="scanner-status small muted">${T("Starting the camera…")}</p>
    <div class="row between"><span></span><button type="button" class="btn" data-a="cancel">${T("Cancel")}</button></div>`;
  document.body.appendChild(dlg);
  dlg.showModal();
  const video = dlg.querySelector("video");
  const status = dlg.querySelector(".scanner-status");
  let stream = null, done = false, raf = 0;

  const result = await new Promise(async (resolve) => {
    const finish = (v) => {
      if (done) return;
      done = true;
      resolve(v);
    };
    dlg.querySelector("[data-a=cancel]").onclick = () => finish(null);
    dlg.addEventListener("cancel", (e) => {
      e.preventDefault();
      finish(null);
    });
    try {
      stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment", width: { ideal: 1280 } }, audio: false });
    } catch (err) {
      status.textContent = T("Camera not available. Allow camera access, or use “Paste link”.");
      status.classList.add("err-text");
      return;
    }
    video.srcObject = stream;
    await video.play().catch(() => {});
    status.textContent = T("Looking for the code…");

    let detector = null;
    if ("BarcodeDetector" in self) {
      try {
        if ((await BarcodeDetector.getSupportedFormats()).includes("qr_code")) detector = new BarcodeDetector({ formats: ["qr_code"] });
      } catch {}
    }
    const jsQR = detector ? null : await getJsQR();
    const c = document.createElement("canvas");
    const g = c.getContext("2d", { willReadFrequently: true });
    let busy = false;
    const tick = async () => {
      if (done) return;
      raf = requestAnimationFrame(tick);
      if (busy || video.readyState < 2 || !video.videoWidth) return;
      busy = true;
      try {
        if (detector) {
          const codes = await detector.detect(video);
          if (codes[0]?.rawValue) finish(codes[0].rawValue);
        } else {
          const k = Math.min(1, 800 / Math.max(video.videoWidth, video.videoHeight));
          c.width = Math.round(video.videoWidth * k);
          c.height = Math.round(video.videoHeight * k);
          g.drawImage(video, 0, 0, c.width, c.height);
          const img = g.getImageData(0, 0, c.width, c.height);
          const code = jsQR(img.data, img.width, img.height, { inversionAttempts: "dontInvert" });
          if (code?.data) finish(code.data);
        }
      } catch {}
      busy = false;
    };
    tick();
  });

  cancelAnimationFrame(raf);
  stream?.getTracks().forEach((t) => t.stop());
  dlg.close();
  dlg.remove();
  return result;
}
