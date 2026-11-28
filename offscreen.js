// Hidden extension page. A service worker can't create Blob URLs, which downloads of
// anything over ~2 MB need, so frames are cropped here and each file is held as a
// Blob URL until its download finishes. A service worker has no clipboard either, so
// the folder path is copied here at the end.
const urls = new Set(); // Blob URLs whose downloads have not finished yet

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (message?.target !== 'offscreen') return false;
  handle(message).then(
    result => reply({ok: true, ...result}),
    error => reply({ok: false, error: String(error?.message || error)}));
  return true; // reply asynchronously
});

function keep(blob) {
  const url = URL.createObjectURL(blob);
  urls.add(url);
  return url;
}

async function handle(message) {
  switch (message.type) {
    case 'crop':
      return crop(message);
    case 'image':
      return image(message);
    case 'text':
      return {url: keep(new Blob([message.text], {type: message.mime}))};
    case 'copy':
      copy(message.text);
      return {};
    case 'release':
      URL.revokeObjectURL(message.url);
      urls.delete(message.url);
      return {idle: urls.size === 0};
    case 'idle':
      return {idle: urls.size === 0};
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
async function crop({dataUrl, crop, viewportWidth}) {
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
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', await png.arrayBuffer()));
    const hash = [...digest].map(b => b.toString(16).padStart(2, '0')).join('');
    return {url: keep(png), width: w, height: h, hash};
  } finally {
    shot.close();
  }
}

// A conversation image, saved as its original file. PNG and JPEG are kept byte for
// byte; other formats (WebP, GIF, ...) become PNG so any LLM can read them. Formats
// the browser can't decode here (e.g. SVG) are kept as they are.
async function image({dataUrl}) {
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
  return {url: keep(blob), ext, width, height};
}
