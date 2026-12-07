import { pageCommand, pageFetchImage } from './page.js';
import { pageChatFiles, fileNames } from './files.js';

const OVERLAP = 0.15;        // fraction of each frame repeated at the top of the next one
const SETTLE_MS = 850;       // wait after scrolling; also keeps us under Chromium's 2 captures/sec
const LOAD_WAIT_MS = 4000;   // extra wait, at most, for turns and images in view to render
const HIDDEN_WAIT_MS = 5 * 60 * 1000; // how long to wait for a minimized or covered window
const CLIMB_MS = 400;        // pause after each step up, so ChatGPT can load older messages
const FIRST_STEP = 80;       // CSS px: the first step up is small (see climb)
const TOP_QUIET_MS = 8000;   // at the top this long with nothing older loading: it's the start
const CLIMB_STUCK = 6;       // steps up in a row that get no higher: give up
const CLIMB_PUSHBACKS = 8;   // times the page may be moved back down while scrolling up
const MOVE_RETRIES = 3;      // attempts to put the page back where a frame should be taken
const STALE_RETRIES = 8;     // retries when a frame comes back identical to the previous one
const MAX_FRAMES = 500;
const FILES_WAIT_MS = 120000; // how long to wait, at most, for the chat's own files to download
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

// Free each file's memory once its download ends. Registered at top level so it
// still runs if the service worker was restarted after the download began. The chat's
// own files are downloaded from ChatGPT, not from memory, but failures are reported too.
const downloads = new Map(); // downloadId -> {tabId, name}, for reporting failures
chrome.downloads.onChanged.addListener(async delta => {
  const state = delta.state?.current;
  if (state !== 'complete' && state !== 'interrupted') return;
  const [item] = await chrome.downloads.search({id: delta.id});
  const inMemory = item?.url?.startsWith('blob:' + chrome.runtime.getURL(''));
  const saved = downloads.get(delta.id);
  if (!inMemory && !saved) return;
  downloads.delete(delta.id);
  if (state === 'interrupted' && saved) {
    await status(saved.tabId, '!', `Could not save ${saved.name}: ${item.error || 'interrupted'}`);
    if (job?.tabId === saved.tabId) note(job, `Could not save ${saved.name}: ${item.error || 'interrupted'}`);
  }
  if (inMemory) await tidyOffscreen({type: 'release', url: item.url});
});

// Buttons on the in-page progress card.
const lastFile = new Map(); // tabId -> downloadId of the last file saved, to show its folder
chrome.runtime.onMessage.addListener((message, sender) => {
  if (message?.target !== 'capture-ui' || !sender.tab) return;
  if (message.action === 'stop' && job?.tabId === sender.tab.id) stop(job, 'Stopped by user');
  if (message.action === 'show' && lastFile.has(sender.tab.id)) chrome.downloads.show(lastFile.get(sender.tab.id));
});

// Save one file (a Blob URL from the offscreen page, or a download link from ChatGPT)
// into this capture's folder. Returns its download ID.
async function save(j, name, url) {
  let id;
  try {
    id = await chrome.downloads.download({url, filename: j.folder + name, saveAs: false, conflictAction: 'uniquify'});
  } catch (error) {
    if (url.startsWith('blob:')) await tidyOffscreen({type: 'release', url});
    throw new Error(`Could not save ${name}: ${error.message}`);
  }
  downloads.set(id, {tabId: j.tabId, name});
  lastFile.set(j.tabId, id);
  return id;
}

// The full local path of the folder a saved file is in. The browser picks where a
// download goes just after it starts, and its filename is empty until then.
async function folderOf(downloadId) {
  for (const until = Date.now() + 5000; ;) {
    const [item] = await chrome.downloads.search({id: downloadId});
    if (item?.filename) return item.filename.replace(/[\\/][^\\/]*$/, '');
    if (!item || item.state === 'interrupted' || Date.now() > until) throw new Error('The browser did not say where the files were saved');
    await sleep(100);
  }
}

function stop(j, reason) {
  j.stopped ||= reason;
  // Saving the chat's own files, the last step, needs neither the screen nor the tab in
  // front, so switching tabs doesn't end it; the other reasons do.
  if (reason !== 'Switched tabs') j.cancelled = true;
}

// Capture log: saved as capture-log.txt and echoed to the service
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
  const shown = new Map(); // message ID -> [first, last] frame that shows it
  let info = null;
  let complete = false; // reached the bottom
  let reason = null;    // why the result is partial; null means complete
  try {
    note(j, `Started on ${j.url} (extension ${chrome.runtime.getManifest().version}, ${new Date(j.t0).toISOString()})`);
    await status(j.tabId, '...', 'Capturing; click again to stop');
    await ui(j, 'Starting capture…', {progress: 0, actions: ['stop']});
    await ensureOffscreen();
    if (!await verify(j)) return;
    info = await page(j, 'init');
    const d = new Date(j.t0), pad = n => String(n).padStart(2, '0');
    const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
    const title = info.title.replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '-').slice(0, 60) || 'conversation';
    j.folder = `ChatGPT-Capture/${title}_${stamp}/`;
    note(j, `Found the conversation "${info.title}": ${info.total} px tall, at scrollTop ${Math.round(info.top)}; ` +
      `viewport ${info.viewportWidth}×${info.viewportHeight} at ${info.dpr}x; saving to Downloads/${j.folder}`);
    let top = await climb(j); // the top as last seen, to check nothing older loads before frame 1
    if (!top) return;

    let notAtTop = false;
    let want = 0;        // scrollTop the next frame should be taken at
    let moveTries = 0;
    let lastTop = -1;
    let lastHash = null; // checksum of the previous frame's pixels
    let staleTries = 0;
    const carry = [];    // images found in a pass that had to be retried
    const gapRisk = [];  // frames that may not overlap the previous one
    while (await verify(j)) {
      if (frames.length >= MAX_FRAMES) {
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
      // ChatGPT can move the page by itself (it threw one back to the bottom). The first
      // frame must be the top, with nothing older loaded since scrolling up ended; a
      // later frame must not be over a screen past where we scrolled.
      const older = !frames.length && (s.first !== top.first || s.total > top.total + s.height / 2);
      if (frames.length ? s.top > want + s.height : s.top > 0.5 || older) {
        if (moveTries++ < MOVE_RETRIES) {
          note(j, (older ? `Older messages appeared at the top (now ${s.total} px tall)` :
            `The page moved by itself to scrollTop ${Math.round(s.top)} (expected ${Math.round(want)})`) +
            `; going back (${moveTries}/${MOVE_RETRIES})`);
          carry.push(...found);
          if (!frames.length) {
            if (!(top = await climb(j))) break;
          } else {
            await page(j, 'up', FIRST_STEP); // tell ChatGPT the user scrolled up, so it lets go
            await sleep(300);
            await page(j, 'scroll', want);
          }
          continue;
        }
        if (!frames.length) notAtTop = true;
        note(j, `Could not get back to scrollTop ${Math.round(want)}; taking the frame at ${Math.round(s.top)}`);
      }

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
        const out = await offscreen({type: 'crop', dataUrl, crop: s.crop, viewportWidth: info.viewportWidth});
        // The page scrolled, so identical pixels mean the screen wasn't redrawn
        // (the page's own checks can't see that): drop the frame and try again.
        if (out.hash === lastHash && staleTries < STALE_RETRIES) {
          await tidyOffscreen({type: 'release', url: out.url});
          staleTries++;
          note(j, `${file} came out identical to the previous frame although the page scrolled (screen not redrawn); retaking (${staleTries}/${STALE_RETRIES})`);
          carry.push(...found);
          await sleep(1000);
          continue;
        }
        const stale = out.hash === lastHash;
        if (stale) note(j, `${file} is still identical to the previous frame after ${STALE_RETRIES} retries; keeping it, marked sameAsPrevious`);
        staleTries = 0;
        lastHash = out.hash;
        await save(j, file, out.url);
        // Measured, not assumed: how much of the previous frame this one repeats.
        const overlap = frames.length && s.moved !== null ? Math.round(s.visible - s.moved) : null;
        frames.push({
          file, scrollTop: Math.round(s.top), scrollHeight: s.total, width: out.width, height: out.height,
          ...(overlap !== null ? {overlapWithPrevious: overlap} : {}),
          ...(s.pendingImages ? {imagesStillLoading: s.pendingImages} : {}),
          ...(s.unrendered ? {blankPx: s.unrendered} : {}),
          ...(stale ? {sameAsPrevious: true} : {}),
        });
        for (const id of s.messages || []) {
          const span = shown.get(id);
          if (span) span[1] = file;
          else shown.set(id, [file, file]);
        }
        // No overlap measured after the first frame: nothing from the previous frame is
        // still in the page, so it jumped rather than scrolled.
        const unmeasured = frames.length > 1 && overlap === null;
        if ((overlap !== null && overlap < 8) || unmeasured || s.unrendered || stale) gapRisk.push(file);
        note(j, `${file}: scrollTop ${Math.round(s.top)} of ${s.total}, ${out.width}×${out.height} px` +
          (overlap !== null ? `, overlap ${overlap} px` : '') +
          (unmeasured ? ', overlap could not be measured (the page jumped?)' : '') +
          (s.unrendered ? `, ${s.unrendered} px not rendered` : '') +
          (s.pendingImages ? `, ${s.pendingImages} image(s) still loading` : ''));
        lastTop = s.top;
        moveTries = 0;
      }

      // Images that came into view: save the original file right after the frame
      // that shows them (0003_image1.jpg follows 0003.png).
      const frame = frames.at(-1)?.file.replace('.png', '');
      for (const image of frame ? found : []) {
        if (!await verify(j)) break;
        try {
          const got = await inject(j, pageFetchImage, [image.src]);
          const n = images.filter(i => i.afterFrame === frame + '.png').length + 1;
          const out = await offscreen({type: 'image', dataUrl: got.dataUrl});
          const file = `${frame}_image${n}.${out.ext}`;
          await save(j, file, out.url);
          images.push({file, afterFrame: frame + '.png', role: image.role, width: out.width, height: out.height, via: got.via});
          note(j, `${file}: ${image.role || 'unknown'} image, ${out.width ?? '?'}×${out.height ?? '?'} px, via ${got.via}`);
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
          if (notAtTop) reason = [reason, 'the first frame is not the top of the conversation'].filter(Boolean).join('; ');
          break;
        }
      }
      if (j.stopped) break;
      const next = Math.min(latest.total - latest.height, latest.top + Math.max(1, Math.floor(latest.visible * (1 - OVERLAP))));
      const after = await page(j, 'scroll', next);
      if (after.top <= latest.top + 0.5) throw new Error('Scrolling stalled before reaching the bottom');
      want = after.top;
    }
  } catch (error) {
    reason = `Error: ${error.message}`;
    console.error('Capture failed', error);
  } finally {
    if (!complete) reason ||= j.stopped || 'Stopped';
    try { await page(j, 'restore'); } catch { /* Tab closed or navigated away. */ }
    const {files, fileErrors, stopped} = frames.length ? await saveChatFiles(j, shown, complete) : {files: [], fileErrors: []};
    if (stopped) reason ||= 'Stopped before all the files the chat created were saved';
    note(j, `Finished in ${seconds(Date.now() - j.t0)}: ${reason ? `partial (${reason})` : 'complete'}; ` +
      `${frames.length} frame(s), ${images.length} image(s), ${imageErrors.length} image error(s), ` +
      `${files.length} file(s) the chat created, ${fileErrors.length} file error(s)`);
    job = null;
    try {
      await finish(j, {frames, images, imageErrors, files, fileErrors, info, reason});
    } catch (error) {
      console.error('Saving failed', error);
      await status(j.tabId, '!', `Error saving files: ${error.message}`);
      await ui(j, `Error saving files: ${error.message}`, {tone: 'error', actions: ['close'], final: true});
    }
  }
}

// Scroll up to the start of the conversation the way a person would: most of a
// screen at a time, pausing so ChatGPT can load older messages, until it can't go any
// higher and nothing older loads. Jumping straight to the top doesn't work: ChatGPT
// keeps a chat pinned to the bottom until the user scrolls up, and kept throwing the
// page back down. A small first step is enough for it to let go. Returns the last
// reading at the top, or null if the capture was stopped; throws if the page keeps
// being moved back down.
async function climb(j) {
  const fromBottom = r => r.total - r.top - r.height;
  const start = Date.now();
  let r = await page(j, 'read');
  const startTotal = r.total;
  let tallest = r.total, reported = r.total;
  const firsts = new Set([r.first]); // first rendered message: a new one at the top = older messages
  let small = true, stuck = 0, pushedBack = 0, quietSince = null;
  await ui(j, 'Scrolling up to the start of the conversation…', {progress: 0, actions: ['stop']});
  while (await verify(j)) {
    if (r.top > 1) {
      await page(j, 'up', small ? FIRST_STEP : Math.max(FIRST_STEP, Math.round(r.height * 0.9)));
    } else if (r.total - r.height > 50) {
      // At the top with nothing new yet: scroll down a little and back up, as a
      // person would, so ChatGPT notices the top again.
      const d = Math.min(300, Math.round((r.total - r.height) / 3));
      await page(j, 'scroll', d);
      await sleep(100);
      await page(j, 'up', d);
    }
    await sleep(CLIMB_MS);
    const now = await page(j, 'read');
    // A minimized or covered window may not load anything: wait, and don't count that time.
    if (now.pageHidden) {
      if (!await waitWhileHidden(j)) return null;
      quietSince = null;
      await ui(j, 'Scrolling up to the start of the conversation…', {progress: 0, actions: ['stop']});
      r = await page(j, 'read');
      continue;
    }
    const loaded = now.total > tallest || !firsts.has(now.first);
    tallest = Math.max(tallest, now.total);
    firsts.add(now.first);
    if (tallest > reported + now.height / 2) {
      reported = tallest;
      note(j, `Older messages loaded: now ${tallest} px tall`);
      await ui(j, `Scrolling up to the start of the conversation… ≈${Math.round(tallest / now.height)} screens so far`,
        {progress: 0, actions: ['stop']});
    }
    if (now.top <= 1) {
      // At the top. It's the start once nothing older has loaded for a while.
      stuck = 0;
      if (loaded || quietSince === null) quietSince = Date.now();
      else if (Date.now() - quietSince >= TOP_QUIET_MS) {
        note(j, `At the top after ${seconds(Date.now() - start)}: ${now.total} px tall` +
          (now.total !== startTotal ? ` (was ${startTotal} px)` : ''));
        return now;
      }
    } else {
      quietSince = null;
      const rose = fromBottom(now) - fromBottom(r); // how much higher, measured from the end
      if (fromBottom(now) < 2 && fromBottom(r) > now.height) {
        note(j, `The page was thrown back to the bottom (scrollTop ${Math.round(r.top)} → ${Math.round(now.top)} of ${now.total}); ` +
          `scrolling up again (${++pushedBack}/${CLIMB_PUSHBACKS})`);
      }
      if (rose > 10) {
        stuck = 0;
        small = false;
      } else if (++stuck >= CLIMB_STUCK || pushedBack >= CLIMB_PUSHBACKS) {
        throw new Error('Could not scroll up to the start of the conversation: the page kept moving back down. ' +
          'Scroll up a little yourself, then start the capture again');
      } else {
        small = true; // try a small step again: that's what lets ChatGPT unpin the page
      }
    }
    r = now;
  }
  return null;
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

// After the frames: save the files the chat created and linked in its replies (sandbox
// links such as index.html) under files/, downloaded from ChatGPT by the browser. A
// partial capture gets only the files linked from the replies it captured. Never throws.
// Returns {files, fileErrors, stopped}: an entry per saved file, the links that could not
// be saved and why, and whether the capture was stopped before every file was saved.
async function saveChatFiles(j, shown, complete) {
  const files = [], fileErrors = [];
  let stopped = false;
  const conversation = /^\/(?:.*\/)?c\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i
    .exec(new URL(j.url).pathname)?.[1]?.toLowerCase();
  const skip = j.cancelled ? j.stopped : !conversation ? 'no conversation ID in the URL' : !complete && !shown.size ? 'no replies captured' : null;
  if (skip) {
    note(j, `Not looking for files the chat created: ${skip}`);
    return {files, fileErrors, stopped};
  }
  try {
    await ui(j, 'Looking for files the chat created…', {progress: 1, actions: ['stop']});
    const found = await inject(j, pageChatFiles, [conversation, complete ? null : [...shown.keys()]]);
    note(j, `Read ${found.messages} message(s) via ${found.via}: ${found.files.length} link(s) to files the chat created` +
      (complete ? '' : ' in the replies captured'));
    const urls = new Map(); // file -> download link
    for (const f of fileNames(found.files)) {
      const link = {messageId: f.messageId, ...(f.title ? {linkText: f.title} : {}),
        ...(shown.has(f.messageId) ? {frames: shown.get(f.messageId)} : {})};
      if (f.error) {
        fileErrors.push({path: f.path, ...link, error: f.error});
        note(j, `${f.path}, linked in reply ${f.messageId}, could not be saved: ${f.error}`);
        continue;
      }
      // Another reply linking the same file: list it with the first.
      const same = files.find(entry => entry.file === f.saveAs);
      if (same) same.linkedFrom.push(link);
      else files.push({file: f.saveAs, path: f.path, ...(f.type ? {type: f.type} : {}), linkedFrom: [link]});
      urls.set(f.saveAs, f.url);
    }

    const started = []; // [download ID, entry]
    for (const [n, entry] of [...files].entries()) {
      if (j.cancelled) {
        stopped = true;
        files.splice(files.indexOf(entry), 1);
        for (const link of entry.linkedFrom) fileErrors.push({path: entry.path, ...link, error: `Not saved: ${j.stopped}`});
        continue;
      }
      await ui(j, `Saving the files the chat created… ${n + 1} of ${urls.size}`, {progress: 1, actions: ['stop']});
      try {
        started.push([await save(j, entry.file, urls.get(entry.file)), entry]);
      } catch (error) {
        files.splice(files.indexOf(entry), 1);
        for (const link of entry.linkedFrom) fileErrors.push({path: entry.path, ...link, error: error.message});
        note(j, error.message);
      }
    }

    // Wait for the downloads to end, to record each file's size, or why it wasn't saved.
    // A download the browser considers dangerous waits until you keep or discard it.
    const askingUser = item => item?.danger && !/^(safe|accepted|allowlistedByPolicy|deepScannedSafe|async)/.test(item.danger);
    const until = Date.now() + FILES_WAIT_MS;
    let shownAt = 0;
    for (const [id, entry] of started) {
      let item;
      for (;;) {
        [item] = await chrome.downloads.search({id});
        if (item?.state !== 'in_progress' || askingUser(item) || j.cancelled || Date.now() > until) break;
        if (Date.now() - shownAt > 5000) {
          shownAt = Date.now();
          await ui(j, 'Saving the files the chat created… waiting for the downloads to finish', {progress: 1, actions: ['stop']});
        }
        await sleep(250);
      }
      if (item?.state === 'complete') {
        entry.bytes = item.fileSize >= 0 ? item.fileSize : item.bytesReceived;
        const name = item.filename.split(/[\\/]/).pop(); // 'uniquify' may have renamed it
        if (name && !entry.file.endsWith('/' + name)) entry.file = entry.file.replace(/[^/]*$/, name);
        note(j, `${entry.file}: ${entry.path}, ${entry.type || 'unknown type'}, ${entry.bytes} bytes, linked in reply ` +
          entry.linkedFrom.map(link => link.messageId + (link.frames ? ` (${link.frames.join('–')})` : '')).join(', '));
      } else if (item?.state === 'interrupted' || !item) {
        files.splice(files.indexOf(entry), 1);
        const error = `Download failed: ${item?.error || 'it disappeared from the download list'}`;
        for (const link of entry.linkedFrom) fileErrors.push({path: entry.path, ...link, error});
        note(j, `${entry.file}: ${error}`);
      } else {
        entry.status = askingUser(item) ? `The browser asks you to keep this file (${item.danger}); see its download list` :
          'Still downloading when the capture finished';
        note(j, `${entry.file}: ${entry.status}`);
      }
    }
  } catch (error) {
    fileErrors.push({error: `Could not look for files the chat created: ${error.message}`});
    note(j, `Could not look for files the chat created: ${error.message}`);
  }
  return {files, fileErrors, stopped};
}

// The frames and images are already saved; add manifest.json, capture-log.txt and,
// if the capture is partial, PARTIAL.txt saying why. Then copy the folder's full path
// to the clipboard.
async function finish(j, {frames, images, imageErrors, files, fileErrors, info, reason}) {
  if (!frames.length) {
    await tidyOffscreen({type: 'idle'});
    const text = `${reason || 'Stopped'}: nothing captured`;
    await status(j.tabId, reason?.startsWith('Error') ? '!' : 'STOP', text);
    await ui(j, text, {tone: reason?.startsWith('Error') ? 'error' : 'warn', actions: ['close'], final: true});
    return;
  }
  const manifest = {
    title: info?.title || '',
    url: j.url,
    capturedAt: new Date(j.t0).toISOString(),
    status: reason ? 'partial' : 'complete',
    ...(reason ? {reason} : {}),
    order: 'Frames are numbered top to bottom. Each overlaps the previous one by about ' +
      `${Math.round(OVERLAP * 100)}%; the last frame may overlap more. overlapWithPrevious is the measured ` +
      'overlap in CSS px (multiply by devicePixelRatio for image pixels). blankPx marks a frame where part ' +
      'of the conversation had not rendered yet; sameAsPrevious marks a frame whose pixels never changed ' +
      'after scrolling (the window was not being redrawn). Images shown in the conversation are saved at full size ' +
      'right after the frame where they first appear (0003_image1.jpg follows 0003.png). Files the chat created ' +
      'and linked in its replies (sandbox:/mnt/data/... links, such as an index.html it built) are saved under ' +
      'files/ with their names and folders; each entry in files lists the replies that link it (linkedFrom) and ' +
      'the first and last frame showing each reply. When replies link different versions of the same file, the ' +
      'newest keeps the name and older ones are saved as "name (version N).ext".',
    devicePixelRatio: info?.dpr,
    viewport: {width: info?.viewportWidth, height: info?.viewportHeight},
    frames,
    images,
    ...(imageErrors.length ? {imageErrors} : {}),
    files,
    ...(fileErrors.length ? {fileErrors} : {}),
  };
  const text = async (name, value, mime) => save(j, name, (await offscreen({type: 'text', text: value, mime})).url);
  if (reason) await text('PARTIAL.txt', `This capture is partial: ${reason}\r\nSee manifest.json and capture-log.txt.\r\n`, 'text/plain');
  await text('manifest.json', JSON.stringify(manifest, null, 2), 'application/json');
  note(j, `Saved to Downloads/${j.folder}`);
  const log = await text('capture-log.txt', j.log.join('\r\n') + '\r\n', 'text/plain');
  let copied = true;
  try {
    await copyText(await folderOf(log));
  } catch (error) {
    copied = false;
    console.warn('Could not copy the folder path', error);
  }
  const count = (n, what) => `${n} ${what}${n === 1 ? '' : 's'}`;
  const filesFailed = fileErrors.filter(e => e.path).length;
  const failed = [imageErrors.length && count(imageErrors.length, 'image'), filesFailed && count(filesFailed, 'file')]
    .filter(Boolean);
  const lookupFailed = fileErrors.some(e => !e.path);
  const problems = [failed.length && `${failed.join(' and ')} could not be saved`,
    lookupFailed && 'could not look for the files the chat created'].filter(Boolean);
  const saved = count(frames.length, 'frame') + (images.length ? ` + ${count(images.length, 'image')}` : '') +
    (files.length ? ` + ${count(files.length, 'file')} the chat created` : '') +
    (problems.length ? ` (${problems.join('; ')})` : '');
  await status(j.tabId, reason ? 'PART' : 'OK', `${reason ? `Partial (${reason})` : 'Complete'}: ${saved} saved to Downloads/${j.folder}`);
  await ui(j, (reason ? `Partial: ${reason}. Saved ${saved}.` : `Done. Saved ${saved}.`) +
    (copied ? ' Folder path copied to the clipboard.' : ' Could not copy the folder path.'),
    {progress: 1, tone: reason || failed.length || lookupFailed ? 'warn' : 'ok', actions: ['show', 'close'], final: true});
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
  return withOffscreenLock(openOffscreen);
}

async function openOffscreen() {
  const existing = await chrome.runtime.getContexts({contextTypes: ['OFFSCREEN_DOCUMENT']});
  if (!existing.length) {
    await chrome.offscreen.createDocument({
      url: 'offscreen.html', reasons: ['BLOBS', 'CLIPBOARD'],
      justification: 'Crop screenshots locally, hold them until they are downloaded, and copy their folder path',
    });
  }
}

// A service worker has no clipboard, so the offscreen document copies the text. It
// may have closed since the last download finished: open it again for this.
async function copyText(text) {
  try {
    await withOffscreenLock(async () => {
      await openOffscreen();
      await offscreen({type: 'copy', text});
    });
  } finally {
    await tidyOffscreen({type: 'idle'});
  }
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
