// Draws a payment request as a QR code into an <svg> (the confirm page /r and the kept-cards top-up /k), the way the send
// page does (send.js drawQr): the pinned `qr` encoder served from our origin (/lib/qr.js, README "Funding a card"), asked
// for the module matrix only; this file draws one SVG path (no markup from the library, no data: image).
import { qrPathData } from './util.js';

let qrModule = null;

/** Draws `text` into svg `ids.svg` (background rect `ids.bg`, path `ids.path`). False if it could not. */
export async function drawQr(text, ids = { svg: 'fund-qr', bg: 'fund-qr-bg', path: 'fund-qr-path' }) {
  try {
    qrModule ??= import('/lib/qr.js');
    const encodeQR = (await qrModule).default;
    const m = encodeQR(text, 'raw', { ecc: 'medium', border: 4 }); // the quiet zone QR readers need
    const n = String(m.length);
    const svg = document.getElementById(ids.svg);
    svg.setAttribute('viewBox', `0 0 ${n} ${n}`);
    for (const a of ['width', 'height']) document.getElementById(ids.bg).setAttribute(a, n);
    document.getElementById(ids.path).setAttribute('d', qrPathData(m));
    svg.dataset.text = text;
    return true;
  } catch {
    qrModule = null;
    return false;
  }
}
