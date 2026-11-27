// Hidden extension page. The service worker cannot create Blob URLs, so frames are
// cropped, held and zipped here, then handed back as a Blob URL to download.
import { crc32, makeZip } from './zip.js';

const jobs = new Map(); // jobId -> [{name, data, crc, size}]
const urls = new Set(); // ZIP Blob URLs whose downloads have not finished yet

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (message?.target !== 'offscreen') return false;
  handle(message).then(
    result => reply({ok: true, ...result}),
    error => reply({ok: false, error: String(error?.message || error)}));
  return true; // reply asynchronously
});

const idle = () => jobs.size === 0 && urls.size === 0;

async function handle(message) {
  switch (message.type) {
    case 'start':
      jobs.set(message.jobId, []);
      return {};
    case 'add':
      return add(message);
    case 'addImage':
      return addImage(message);
    case 'dropLast': { // a frame that turned out to be stale
      const entries = jobs.get(message.jobId);
      if (entries?.at(-1)?.name === message.file) entries.pop();
      return {};
    }
    case 'finish':
      return finish(message);
    case 'discard':
      jobs.delete(message.jobId);
      return {idle: idle()};
    case 'release':
      URL.revokeObjectURL(message.url);
      urls.delete(message.url);
      return {idle: idle()};
  }
  throw new Error(`Unknown request: ${message.type}`);
}

const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

// crop is in CSS pixels relative to the viewport; the screenshot is in device pixels.
async function add({jobId, file, dataUrl, crop, viewportWidth}) {
  const entries = jobs.get(jobId);
  if (!entries) throw new Error('Capture job not found');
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
    const crc = crc32(bytes);
    entries.push({name: file, data: png, crc, size: bytes.length});
    return {width: w, height: h, bytes: bytes.length, crc};
  } finally {
    shot.close();
  }
}

// A conversation image, stored as its original file. PNG and JPEG are kept byte for
// byte; other formats (WebP, GIF, ...) become PNG so any LLM can read them. Formats
// the browser can't decode here (e.g. SVG) are kept as they are.
async function addImage({jobId, base, dataUrl}) {
  const entries = jobs.get(jobId);
  if (!entries) throw new Error('Capture job not found');
  let blob = await (await fetch(dataUrl)).blob();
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
  const file = `${base}.${ext}`;
  const bytes = new Uint8Array(await blob.arrayBuffer());
  entries.push({name: file, data: blob, crc: crc32(bytes), size: bytes.length});
  return {file, width, height, bytes: bytes.length};
}

async function finish({jobId, manifest, log}) {
  const entries = jobs.get(jobId);
  if (!entries) throw new Error('Capture job not found');
  jobs.delete(jobId);
  const text = (name, value) => {
    const bytes = new TextEncoder().encode(value);
    entries.push({name, data: bytes, crc: crc32(bytes), size: bytes.length});
  };
  text('manifest.json', JSON.stringify(manifest, null, 2));
  if (log) text('capture-log.txt', log);
  const zip = makeZip(entries);
  const url = URL.createObjectURL(zip);
  urls.add(url);
  return {url, bytes: zip.size};
}
