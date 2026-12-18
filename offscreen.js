// Hidden extension page. A service worker can't create Blob URLs, which downloading
// anything over ~2 MB needs, and has no clipboard. So this page crops each screenshot,
// holds the capture's screenshots, images and files in memory, builds the ZIP at the
// end and holds it until its download finishes, then copies its path to the clipboard.
import { crc32, makeZip } from './zip.js';

const jobs = new Map(); // job ID -> {entries: key -> {data, crc, size}, pending: key -> file being received}
const urls = new Set(); // ZIP Blob URLs whose downloads have not finished yet
const IMAGE_TIMEOUT_MS = 60000; // how long to wait, at most, for one image to download
let nextKey = 0;

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (message?.target !== 'offscreen') return false;
  handle(message).then(
    result => reply({ok: true, ...result}),
    error => reply({ok: false, error: String(error?.message || error)}));
  return true; // reply asynchronously
});

const idle = () => jobs.size === 0 && urls.size === 0;

function job(id) {
  const j = jobs.get(id);
  if (!j) throw new Error('Capture job not found');
  return j;
}

// Keep a file for the ZIP. Returns the key the service worker names it by at the end.
function hold(jobId, data, bytes) {
  const key = `k${++nextKey}`;
  job(jobId).entries.set(key, {data, crc: crc32(bytes), size: bytes.length});
  return key;
}

async function handle(message) {
  switch (message.type) {
    case 'start':
      jobs.set(message.jobId, {entries: new Map(), pending: new Map()});
      return {};
    case 'crop':
      return crop(message);
    case 'image':
      return image(message);
    case 'chunk':
      return chunk(message);
    case 'drop': { // a screenshot that turned out stale, or a file that failed partway
      const j = job(message.jobId);
      j.entries.delete(message.key);
      j.pending.delete(message.key);
      return {};
    }
    case 'zip':
      return zip(message);
    case 'discard':
      jobs.delete(message.jobId);
      return {idle: idle()};
    case 'copy':
      copy(message.text);
      return {};
    case 'release':
      URL.revokeObjectURL(message.url);
      urls.delete(message.url);
      return {idle: idle()};
    case 'idle':
      return {idle: idle()};
  }
  throw new Error(`Unknown request: ${message.type}`);
}

// navigator.clipboard only works in a focused page, which this hidden one never is.
// Copying a selected textarea works anywhere, given the clipboardWrite permission.
function copy(text) {
  const area = document.body.appendChild(document.createElement('textarea'));
  try {
    area.value = text;
    area.select();
    if (!document.execCommand('copy')) throw new Error('The browser did not allow copying');
  } finally {
    area.remove();
  }
}

const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

// crop is in CSS pixels relative to the viewport; the screenshot is in device pixels.
async function crop({jobId, dataUrl, crop, viewportWidth}) {
  job(jobId);
  const shot = await createImageBitmap(await (await fetch(dataUrl)).blob());
  try {
    const scale = shot.width / viewportWidth; // devicePixelRatio, including browser zoom
    const x = clamp(Math.round(crop.x * scale), 0, shot.width - 1);
    const y = clamp(Math.round(crop.y * scale), 0, shot.height - 1);
    const w = clamp(Math.round((crop.x + crop.width) * scale), x + 1, shot.width) - x;
    const h = clamp(Math.round((crop.y + crop.height) * scale), y + 1, shot.height) - y;
    const canvas = new OffscreenCanvas(w, h);
    canvas.getContext('2d').drawImage(shot, x, y, w, h, 0, 0, w, h);
    const png = await canvas.convertToBlob({type: 'image/png'});
    const bytes = new Uint8Array(await png.arrayBuffer());
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    const hash = [...digest].map(b => b.toString(16).padStart(2, '0')).join('');
    return {key: hold(jobId, png, bytes), width: w, height: h, hash, bytes: bytes.length};
  } finally {
    shot.close();
  }
}

// A conversation image, kept as its original file. PNG and JPEG are kept byte for
// byte; other formats (WebP, GIF, ...) become PNG so any LLM can read them. Formats
// the browser can't decode here (e.g. SVG) are kept as they are.
async function image({jobId, url}) {
  job(jobId);
  // A data: URL, or an image's own URL on a host in host_permissions.
  const response = await fetch(url, {signal: AbortSignal.timeout(IMAGE_TIMEOUT_MS)});
  if (!response.ok) throw new Error(`download failed (HTTP ${response.status})`);
  let blob = await response.blob();
  if (!blob.type.startsWith('image/')) throw new Error(`download failed (not an image: ${blob.type || 'unknown type'})`);
  const type = blob.type.split(';')[0].trim().toLowerCase(); // e.g. "image/svg+xml;charset=utf-8"
  let width = null, height = null;
  try {
    const bitmap = await createImageBitmap(blob);
    ({width, height} = bitmap);
    try {
      if (!/^image\/(png|jpeg)$/.test(type)) {
        const canvas = new OffscreenCanvas(width, height);
        canvas.getContext('2d').drawImage(bitmap, 0, 0);
        blob = await canvas.convertToBlob({type: 'image/png'});
      }
    } finally {
      bitmap.close();
    }
  } catch { /* Not decodable here: keep the original file. */ }
  const finalType = blob.type.split(';')[0].trim().toLowerCase();
  const ext = {'image/jpeg': 'jpg', 'image/png': 'png', 'image/svg+xml': 'svg'}[finalType] ||
    (finalType.split('/')[1] || 'bin').split('+')[0].replace(/[^a-z0-9]/g, '').slice(0, 5) || 'bin';
  const bytes = new Uint8Array(await blob.arrayBuffer());
  return {key: hold(jobId, blob, bytes), ext, width, height, bytes: bytes.length};
}

// One piece of a file the chat created, read from the tab (as a data: URL). The file
// is ready for the ZIP once its last piece arrives. key is picked by the service worker.
async function chunk({jobId, key, dataUrl, last}) {
  const j = job(jobId);
  let file = j.pending.get(key);
  if (!file) j.pending.set(key, file = {parts: [], crc: 0, size: 0});
  const bytes = new Uint8Array(await (await fetch(dataUrl)).arrayBuffer());
  file.parts.push(bytes);
  file.crc = crc32(bytes, file.crc);
  file.size += bytes.length;
  if (last) {
    j.pending.delete(key);
    j.entries.set(key, {data: new Blob(file.parts), crc: file.crc, size: file.size});
  }
  return {bytes: file.size};
}

// The ZIP: the kept files under the names the service worker gives them, in that order,
// then the text files. Frees the job's memory. Returns a Blob URL to download.
async function zip({jobId, files, texts, date}) {
  const j = job(jobId);
  try {
    const encoder = new TextEncoder();
    const entries = [];
    for (const [key, name] of files) {
      const entry = j.entries.get(key);
      if (!entry) throw new Error(`Lost ${name} before building the ZIP`);
      entries.push({name, ...entry});
    }
    for (const [name, text] of texts) {
      const bytes = encoder.encode(text);
      entries.push({name, data: bytes, crc: crc32(bytes), size: bytes.length});
    }
    const blob = makeZip(entries, new Date(date));
    const url = URL.createObjectURL(blob);
    urls.add(url);
    return {url, bytes: blob.size};
  } finally {
    jobs.delete(jobId);
  }
}
