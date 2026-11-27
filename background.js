import { pageCommand, pageFetchImage } from './page.js';

const OVERLAP = 0.15;        // fraction of each frame repeated at the top of the next one
const SETTLE_MS = 850;       // wait after scrolling; also keeps us under Chromium's 2 captures/sec
const LOAD_WAIT_MS = 4000;   // extra wait, at most, for turns and images in view to render
const HIDDEN_WAIT_MS = 5 * 60 * 1000; // how long to wait for a minimized or covered window
const TOP_LOAD_MS = 60 * 1000; // how long to keep loading older messages at the top
const TOP_STEADY = 3;          // unchanged checks in a row that mean the start has loaded
const STALE_RETRIES = 8;     // retries when a frame comes back identical to the previous one
const MAX_FRAMES = 500;
const MAX_BYTES = 1024 ** 3; // stop well before the ZIP format's 4 GiB limit
const DEFAULT_TITLE = 'Capture conversation (click again to stop)';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
let job = null;

chrome.action.onClicked.addListener(tab => {
  if (job) return stop(job, 'Stopped by user');
  if (!tab.id || !/^https:\/\/chatgpt\.com\//.test(tab.url || '')) {
    if (tab.id) void status(tab.id, '!', 'Open a chatgpt.com conversation first');
    return;
  }
  job = {id: crypto.randomUUID(), tabId: tab.id, windowId: tab.windowId, url: tab.url, stopped: null, t0: Date.now(), log: []};
  void run(job);
});

// captureVisibleTab captures whatever tab is active in the window, not a tab ID.
// Stop when the user switches tabs or navigates; never save another tab.
chrome.tabs.onActivated.addListener(info => {
  if (job && info.windowId === job.windowId && info.tabId !== job.tabId) stop(job, 'Switched tabs');
});
chrome.tabs.onUpdated.addListener((id, change) => {
  if (job?.tabId === id && (change.status === 'loading' || (change.url && change.url !== job.url))) stop(job, 'Page navigated');
});
chrome.tabs.onRemoved.addListener(id => { if (job?.tabId === id) stop(job, 'Tab closed'); });

// Free each ZIP once its download ends. Registered at top level so it still runs
// if the service worker was restarted after the download began.
const downloadTabs = new Map(); // downloadId -> tabId, for reporting failures
chrome.downloads.onChanged.addListener(async delta => {
  const state = delta.state?.current;
  if (state !== 'complete' && state !== 'interrupted') return;
  const [item] = await chrome.downloads.search({id: delta.id});
  if (!item?.url?.startsWith('blob:' + chrome.runtime.getURL(''))) return;
  const tabId = downloadTabs.get(delta.id);
  downloadTabs.delete(delta.id);
  if (state === 'interrupted' && tabId) await status(tabId, '!', `ZIP download failed: ${item.error || 'interrupted'}`);
  await tidyOffscreen({type: 'release', url: item.url});
});

// Buttons on the in-page progress card.
const zipForTab = new Map(); // tabId -> downloadId of its last ZIP
chrome.runtime.onMessage.addListener((message, sender) => {
  if (message?.target !== 'capture-ui' || !sender.tab) return;
  if (message.action === 'stop' && job?.tabId === sender.tab.id) stop(job, 'Stopped by user');
  if (message.action === 'show' && zipForTab.has(sender.tab.id)) chrome.downloads.show(zipForTab.get(sender.tab.id));
});

function stop(j, reason) {
  j.stopped ||= reason;
}

// Capture log: saved in the ZIP as capture-log.txt and echoed to the service
// worker console (edge://extensions > service worker) while it runs.
function note(j, text) {
  const line = `${((Date.now() - j.t0) / 1000).toFixed(1).padStart(6)}s  ${text}`;
  j.log.push(line);
  console.log('[capture]', line);
}
const seconds = ms => `${(ms / 1000).toFixed(1)} s`;

async function status(tabId, badge, title) {
  try {
    await chrome.action.setBadgeText({tabId, text: badge});
    await chrome.action.setTitle({tabId, title});
  } catch { /* The tab may have closed. */ }
}

async function inject(j, func, args) {
  const [injection] = await chrome.scripting.executeScript({target: {tabId: j.tabId}, func, args});
  const result = injection?.result;
  if (!result) throw new Error('No response from the page');
  if (result.error) throw new Error(result.error);
  return result;
}
const page = (j, command, value = null) => inject(j, pageCommand, [command, value]);

// Update the progress card; never let it break a capture.
async function ui(j, text, options = {}) {
  try { await page(j, 'ui', {text, ...options}); } catch { /* Tab closed or navigated. */ }
}

async function verify(j) {
  if (j.stopped) return false;
  const [tab] = await chrome.tabs.query({active: true, windowId: j.windowId});
  if (tab?.id !== j.tabId) stop(j, 'Switched tabs');
  else if (tab.url !== j.url) stop(j, 'Page navigated');
  return !j.stopped;
}

const atBottom = r => r.top + r.height >= r.total - 2;

async function run(j) {
  const frames = [];
  const images = [];      // full-size conversation images saved next to their frame
  const imageErrors = []; // images that could not be saved, and why
  let info = null;
  let complete = false; // reached the bottom
  let reason = null;    // why the result is partial; null means complete
  let bytes = 0;
  try {
    note(j, `Started on ${j.url} (extension ${chrome.runtime.getManifest().version}, ${new Date(j.t0).toISOString()})`);
    await status(j.tabId, '...', 'Capturing; click again to stop');
    await ui(j, 'Starting capture…', {progress: 0, actions: ['stop']});
    await ensureOffscreen();
    await offscreen({type: 'start', jobId: j.id});
    if (!await verify(j)) return;
    info = await page(j, 'init');
    note(j, `Found the conversation "${info.title}": ${info.total} px tall; viewport ${info.viewportWidth}×${info.viewportHeight} at ${info.dpr}x`);

    // ChatGPT may load older messages only once you scroll up to them. Keep returning
    // to the top (nudging the scroll so the page notices) until the height and the
    // first message stay the same for several checks in a row.
    await ui(j, 'Loading the start of the conversation…', {progress: 0, actions: ['stop']});
    const topStart = Date.now();
    let steady = 0, lastKey = null, atTop = null;
    while (steady < TOP_STEADY && Date.now() - topStart < TOP_LOAD_MS && await verify(j)) {
      await page(j, 'scroll', 300);
      await sleep(100);
      await page(j, 'scroll', 0);
      await sleep(700);
      atTop = await page(j, 'read');
      const key = `${atTop.top}|${atTop.total}|${atTop.first}`;
      steady = atTop.top === 0 && key === lastKey ? steady + 1 : 0;
      lastKey = key;
    }
    let startUncertain = false;
    if (j.stopped) {
      // Fall through: the loop below ends immediately and the reason is recorded.
    } else if (steady < TOP_STEADY) {
      startUncertain = true;
      note(j, `The top kept changing for ${seconds(TOP_LOAD_MS)}; the start of the conversation may not have loaded`);
    } else {
      note(j, `At the top after ${seconds(Date.now() - topStart)}: ${atTop.total} px tall` +
        (atTop.total !== info.total ? ` (was ${info.total} px when the capture started)` : ''));
    }

    let lastTop = -1;
    let lastCrc = null;  // checksum of the previous frame's pixels
    let staleTries = 0;
    const carry = [];    // images found in a pass that had to be retried
    const gapRisk = [];  // frames that may not overlap the previous one
    while (await verify(j)) {
      if (frames.length >= MAX_FRAMES || bytes >= MAX_BYTES) {
        reason = `Size limit reached (${frames.length} frames)`;
        break;
      }
      await sleep(SETTLE_MS);
      let s = await page(j, 'prepare');
      const found = [...carry.splice(0), ...s.newImages];
      const waitStart = Date.now();
      const waitedFor = new Set();
      for (const until = Date.now() + LOAD_WAIT_MS; (s.pendingImages || s.unrendered || s.pageHidden) && Date.now() < until;) {
        if (s.unrendered) waitedFor.add(`turns to render (${s.unrendered} px blank)`);
        if (s.pendingImages) waitedFor.add(`${s.pendingImages} image(s) to load`);
        if (s.pageHidden) waitedFor.add('the window to be visible');
        await sleep(250);
        s = await page(j, 'prepare');
        found.push(...s.newImages);
      }
      if (waitedFor.size) {
        const gaveUp = s.pendingImages || s.unrendered ? '; still not ready, capturing anyway' : '';
        note(j, `Waited ${seconds(Date.now() - waitStart)} at scrollTop ${Math.round(s.top)} for ${[...waitedFor].join(', ')}${gaveUp}`);
      }
      // A minimized or covered window isn't drawn, so screenshots would be stale.
      if (s.pageHidden) {
        carry.push(...found);
        if (!await waitWhileHidden(j)) break;
        continue; // visible again: redo this position
      }
      if (s.crop.width < 50 || s.crop.height < 50) throw new Error('Conversation area is too small to capture');
      if (s.hidden) note(j, `Hid ${s.hidden} element(s) drawn over the conversation (title bar, message box, fades…)`);

      const captured = s.top > lastTop + 0.5;
      if (captured) {
        if (s.hidden) await sleep(150); // let the page repaint without the overlays
        if (!await verify(j)) break;
        let dataUrl;
        try {
          dataUrl = await chrome.tabs.captureVisibleTab(j.windowId, {format: 'png'});
        } catch (error) { // e.g. the window was minimized a moment ago
          if (staleTries++ >= STALE_RETRIES) throw error;
          note(j, `Screenshot failed (${error.message}); retrying (${staleTries}/${STALE_RETRIES})`);
          carry.push(...found);
          await sleep(1000);
          continue;
        }
        if (!await verify(j)) break; // the tab changed while capturing: discard
        const file = String(frames.length + 1).padStart(4, '0') + '.png';
        const out = await offscreen({type: 'add', jobId: j.id, file, dataUrl, crop: s.crop, viewportWidth: info.viewportWidth});
        // The page scrolled, so identical pixels mean the screen wasn't redrawn
        // (the page's own checks can't see that): drop the frame and try again.
        if (out.crc === lastCrc && staleTries < STALE_RETRIES) {
          await offscreen({type: 'dropLast', jobId: j.id, file});
          staleTries++;
          note(j, `${file} came out identical to the previous frame although the page scrolled (screen not redrawn); retaking (${staleTries}/${STALE_RETRIES})`);
          carry.push(...found);
          await sleep(1000);
          continue;
        }
        const stale = out.crc === lastCrc;
        if (stale) note(j, `${file} is still identical to the previous frame after ${STALE_RETRIES} retries; keeping it, marked sameAsPrevious`);
        staleTries = 0;
        lastCrc = out.crc;
        // Measured, not assumed: how much of the previous frame this one repeats.
        const overlap = frames.length && s.moved !== null ? Math.round(s.visible - s.moved) : null;
        frames.push({
          file, scrollTop: Math.round(s.top), scrollHeight: s.total, width: out.width, height: out.height,
          ...(overlap !== null ? {overlapWithPrevious: overlap} : {}),
          ...(s.pendingImages ? {imagesStillLoading: s.pendingImages} : {}),
          ...(s.unrendered ? {blankPx: s.unrendered} : {}),
          ...(stale ? {sameAsPrevious: true} : {}),
        });
        if ((overlap !== null && overlap < 8) || s.unrendered || stale) gapRisk.push(file);
        note(j, `${file}: scrollTop ${Math.round(s.top)} of ${s.total}, ${out.width}×${out.height} px` +
          (overlap !== null ? `, overlap ${overlap} px` : '') +
          (s.unrendered ? `, ${s.unrendered} px not rendered` : '') +
          (s.pendingImages ? `, ${s.pendingImages} image(s) still loading` : ''));
        bytes += out.bytes;
        lastTop = s.top;
      }

      // Images that came into view: save the original file right after the frame
      // that shows them (0003_image1.jpg follows 0003.png).
      const frame = frames.at(-1)?.file.replace('.png', '');
      for (const image of frame ? found : []) {
        if (!await verify(j)) break;
        try {
          const got = await inject(j, pageFetchImage, [image.src]);
          const n = images.filter(i => i.afterFrame === frame + '.png').length + 1;
          const out = await offscreen({type: 'addImage', jobId: j.id, base: `${frame}_image${n}`, dataUrl: got.dataUrl});
          images.push({file: out.file, afterFrame: frame + '.png', role: image.role, width: out.width, height: out.height, via: got.via});
          note(j, `${out.file}: ${image.role || 'unknown'} image, ${out.width ?? '?'}×${out.height ?? '?'} px, via ${got.via}`);
          bytes += out.bytes;
        } catch (error) {
          imageErrors.push({afterFrame: frame + '.png', role: image.role, error: error.message});
          note(j, `Image after ${frame}.png could not be saved: ${error.message}`);
        }
      }

      if (captured || found.length) {
        const progress = Math.min(1, (s.top + s.height) / s.total);
        const counts = `${frames.length} frame${frames.length === 1 ? '' : 's'}` +
          (images.length ? ` · ${images.length} image${images.length === 1 ? '' : 's'}` : '');
        await status(j.tabId, String(frames.length), `Captured ${counts}; click to stop`);
        await ui(j, `Capturing… ${counts} · ${Math.round(progress * 100)}%`, {progress, actions: ['stop']});
      }

      let latest = await page(j, 'read', captured ? 'snapshot' : null);
      if (atBottom(latest)) {
        await sleep(SETTLE_MS); // give late-loading content a chance to extend the page
        latest = await page(j, 'read');
        if (atBottom(latest)) {
          if (latest.top > lastTop + 0.5) continue; // the position shifted; capture it first
          complete = true;
          note(j, `Reached the bottom (${latest.total} px)`);
          if (gapRisk.length) reason = `Content was still loading, moved, or not redrawn at ${gapRisk.join(', ')}; check for a gap there`;
          if (startUncertain) reason = [reason, 'the start of the conversation may not have loaded'].filter(Boolean).join('; ');
          break;
        }
      }
      if (j.stopped) break;
      const next = Math.min(latest.total - latest.height, latest.top + Math.max(1, Math.floor(latest.visible * (1 - OVERLAP))));
      const after = await page(j, 'scroll', next);
      if (after.top <= latest.top + 0.5) throw new Error('Scrolling stalled before reaching the bottom');
    }
  } catch (error) {
    reason = `Error: ${error.message}`;
    console.error('Capture failed', error);
  } finally {
    if (!complete) reason ||= j.stopped || 'Stopped';
    note(j, `Finished in ${seconds(Date.now() - j.t0)}: ${reason ? `partial (${reason})` : 'complete'}; ` +
      `${frames.length} frame(s), ${images.length} image(s), ${imageErrors.length} image error(s)`);
    try { await page(j, 'restore'); } catch { /* Tab closed or navigated away. */ }
    job = null;
    try {
      await exportZip(j, frames, images, imageErrors, info, reason);
    } catch (error) {
      console.error('Export failed', error);
      await status(j.tabId, '!', `Error saving ZIP: ${error.message}`);
      await ui(j, `Error saving ZIP: ${error.message}`, {tone: 'error', actions: ['close'], final: true});
    }
  }
}

// Wait for a minimized or covered capture window to come back. The icon shows WAIT
// in every window meanwhile. Returns false if the capture stopped instead.
async function waitWhileHidden(j) {
  const title = 'ChatGPT capture paused: its window is minimized or covered. Bring it back into view to continue.';
  await chrome.action.setBadgeText({text: 'WAIT'});
  await chrome.action.setTitle({title});
  await status(j.tabId, 'WAIT', title);
  await ui(j, 'Paused: this window is minimized or covered. Bring it back into view to continue.', {tone: 'warn', actions: ['stop']});
  note(j, 'Paused: the window is minimized or covered, so Edge is not drawing it');
  const start = Date.now();
  try {
    for (const until = Date.now() + HIDDEN_WAIT_MS; Date.now() < until;) {
      await sleep(1000);
      if (!await verify(j)) {
        note(j, `Stopped while paused (${j.stopped})`);
        return false;
      }
      if (!(await page(j, 'read')).pageHidden) {
        note(j, `Resumed after ${seconds(Date.now() - start)}`);
        return true;
      }
    }
    note(j, 'Gave up: the window stayed minimized or covered for 5 minutes');
    stop(j, 'Window stayed minimized or covered for 5 minutes');
    return false;
  } finally {
    await chrome.action.setBadgeText({text: ''});
    await chrome.action.setTitle({title: DEFAULT_TITLE});
  }
}

async function exportZip(j, frames, images, imageErrors, info, reason) {
  if (!frames.length) {
    await tidyOffscreen({type: 'discard', jobId: j.id});
    const text = `${reason || 'Stopped'}: nothing captured`;
    await status(j.tabId, reason?.startsWith('Error') ? '!' : 'STOP', text);
    await ui(j, text, {tone: reason?.startsWith('Error') ? 'error' : 'warn', actions: ['close'], final: true});
    return;
  }
  const now = new Date();
  const pad = n => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;
  const title = (info?.title || '').replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '-').slice(0, 60) || 'conversation';
  const filename = `ChatGPT-Capture/${title}_${stamp}${reason ? '_PARTIAL' : ''}.zip`;
  const manifest = {
    title: info?.title || '',
    url: j.url,
    capturedAt: now.toISOString(),
    status: reason ? 'partial' : 'complete',
    ...(reason ? {reason} : {}),
    order: 'Frames are numbered top to bottom. Each overlaps the previous one by about ' +
      `${Math.round(OVERLAP * 100)}%; the last frame may overlap more. overlapWithPrevious is the measured ` +
      'overlap in CSS px (multiply by devicePixelRatio for image pixels). blankPx marks a frame where part ' +
      'of the conversation had not rendered yet; sameAsPrevious marks a frame whose pixels never changed ' +
      'after scrolling (the window was not being redrawn). Images shown in the conversation are saved at full size ' +
      'right after the frame where they first appear (0003_image1.jpg follows 0003.png).',
    devicePixelRatio: info?.dpr,
    viewport: {width: info?.viewportWidth, height: info?.viewportHeight},
    frames,
    images,
    ...(imageErrors.length ? {imageErrors} : {}),
  };
  await status(j.tabId, 'ZIP', 'Building ZIP');
  await ui(j, 'Building ZIP…', {progress: 1});
  note(j, `Saving ${filename}`);
  const {url} = await offscreen({type: 'finish', jobId: j.id, manifest, log: j.log.join('\r\n') + '\r\n'});
  let id;
  try {
    id = await chrome.downloads.download({url, filename, saveAs: false, conflictAction: 'uniquify'});
  } catch (error) {
    await tidyOffscreen({type: 'release', url});
    throw error;
  }
  downloadTabs.set(id, j.tabId);
  zipForTab.set(j.tabId, id);
  const saved = `${frames.length} frame${frames.length === 1 ? '' : 's'}` +
    (images.length ? ` + ${images.length} image${images.length === 1 ? '' : 's'}` : '') +
    (imageErrors.length ? ` (${imageErrors.length} image${imageErrors.length === 1 ? '' : 's'} could not be saved)` : '');
  await status(j.tabId, reason ? 'PART' : 'OK', `${reason ? `Partial (${reason})` : 'Complete'}: ${saved} saved to ${filename}`);
  await ui(j, reason ? `Partial: ${reason}. Saved ${saved}.` : `Done. Saved ${saved}.`,
    {progress: 1, tone: reason || imageErrors.length ? 'warn' : 'ok', actions: ['show', 'close'], final: true});
}

// Offscreen document: created per capture, closed once no job or download needs it.
// The lock keeps a close from racing a create when a new capture starts.
let offscreenLock = Promise.resolve();
function withOffscreenLock(fn) {
  const result = offscreenLock.then(fn);
  offscreenLock = result.catch(() => {});
  return result;
}

function ensureOffscreen() {
  return withOffscreenLock(async () => {
    const existing = await chrome.runtime.getContexts({contextTypes: ['OFFSCREEN_DOCUMENT']});
    if (!existing.length) {
      await chrome.offscreen.createDocument({
        url: 'offscreen.html', reasons: ['BLOBS'],
        justification: 'Crop screenshots and build the ZIP download locally',
      });
    }
  });
}

function tidyOffscreen(message) {
  return withOffscreenLock(async () => {
    try {
      const {idle} = await offscreen(message);
      if (idle && !job) await chrome.offscreen.closeDocument();
    } catch { /* Already closed. */ }
  });
}

async function offscreen(message) {
  const reply = await chrome.runtime.sendMessage({target: 'offscreen', ...message});
  if (!reply?.ok) throw new Error(reply?.error || 'Offscreen document did not respond');
  return reply;
}
