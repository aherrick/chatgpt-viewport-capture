import { pageCommand, pageFetchImage } from './page.js';
import { pageConversation, pageFileChunk, fileNames } from './files.js';

const OVERLAP = 0.15;        // fraction of each screenshot repeated at the top of the next one
const SETTLE_MS = 850;       // wait after scrolling, and after something was drawn late; also keeps us under Chromium's 2 captures/sec
const LOAD_WAIT_MS = 20000;  // extra wait, at most, for turns and images in view to render (ChatGPT can take 10+ s)
const HIDDEN_MS = 4000;      // the window minimized or covered for this long: say the capture is paused
const HIDDEN_WAIT_MS = 5 * 60 * 1000; // and how long to wait for it then
const CLIMB_MS = 400;        // pause after each step up, so ChatGPT can load older messages
const FIRST_STEP = 80;       // CSS px: the first step up is small (see climb)
const TOP_QUIET_MS = 8000;   // at the top this long with nothing older loading: it's the start
const CLIMB_STUCK = 6;       // steps up in a row that get no higher: give up
const CLIMB_PUSHBACKS = 8;   // times the page may be moved back down while scrolling up
const MOVE_RETRIES = 3;      // attempts to put the page back where a screenshot should be taken
const MIN_OVERLAP = 8;       // CSS px: overlapping the previous screenshot by less is a gap; go back
const MIN_STEP = 0.25;       // moving on from the previous screenshot by less (of a screen) isn't worth one...
const STEP_TRIES = 12;       // ...so first scroll on, at most this many times per screenshot
const REDRAW_AWAY = 3;       // visual blocks shown as plain text: go this many screens away, so ChatGPT drops
                             // the reply from the page, and come back to have them drawn
const REDRAW_PAUSES_MS = [1500, 4000, 8000, 10000]; // time away in each attempt; must stay under page.js's WATCHDOG_MS
const STALE_RETRIES = 8;     // retries when a screenshot comes back identical to the previous one
const MAX_FRAMES = 500;
const MAX_BYTES = 1024 ** 3; // everything is held in memory until the ZIP is built; ZIPs stop at 4 GiB
const CHUNK_BYTES = 8 * 1024 ** 2; // a file the chat created is passed on from the tab in pieces this big
const FILE_TIMEOUT_MS = 120000; // how long to wait, at most, to download one file the chat created
const DEFAULT_TITLE = 'Capture conversation (click again to stop)';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
let job = null;

chrome.action.onClicked.addListener(tab => {
  if (job) return stop(job, 'Stopped by user');
  if (!tab.id || !/^https:\/\/chatgpt\.com\//.test(tab.url || '')) {
    if (tab.id) void status(tab.id, '!', 'Open a chatgpt.com conversation first');
    return;
  }
  job = {id: crypto.randomUUID(), tabId: tab.id, windowId: tab.windowId, url: tab.url, stopped: null, t0: Date.now(), log: [], bytes: 0};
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

// Free each ZIP's memory once its download ends. Registered at top level so it still
// runs if the service worker was restarted after the download began.
const downloads = new Map(); // downloadId -> {tabId, name}, for reporting failures
chrome.downloads.onChanged.addListener(async delta => {
  const state = delta.state?.current;
  if (state !== 'complete' && state !== 'interrupted') return;
  const [item] = await chrome.downloads.search({id: delta.id});
  if (!item?.url?.startsWith('blob:' + chrome.runtime.getURL(''))) return;
  const saved = downloads.get(delta.id);
  downloads.delete(delta.id);
  if (state === 'interrupted' && saved) {
    const text = `Could not save ${saved.name}: ${item.error || 'interrupted'}`;
    await status(saved.tabId, '!', text);
    await ui({tabId: saved.tabId}, text, {tone: 'error', actions: ['close'], final: true});
  }
  await tidyOffscreen({type: 'release', url: item.url});
});

// Buttons on the in-page progress card.
const lastZip = new Map(); // tabId -> downloadId of its last ZIP
chrome.runtime.onMessage.addListener((message, sender) => {
  if (message?.target !== 'capture-ui' || !sender.tab) return;
  if (message.action === 'stop' && job?.tabId === sender.tab.id) stop(job, 'Stopped by user');
  if (message.action === 'show' && lastZip.has(sender.tab.id)) chrome.downloads.show(lastZip.get(sender.tab.id));
});

// Save the ZIP (a Blob URL from the offscreen page) to Downloads/<filename>. Returns its download ID.
async function download(j, url, filename) {
  let id;
  try {
    id = await chrome.downloads.download({url, filename, saveAs: false, conflictAction: 'uniquify'});
  } catch (error) {
    await tidyOffscreen({type: 'release', url});
    throw new Error(`Could not save the ZIP: ${error.message}`);
  }
  downloads.set(id, {tabId: j.tabId, name: filename.split('/').pop()});
  lastZip.set(j.tabId, id);
  return id;
}

// The full local path of a download. The browser picks where it goes just after it
// starts, and its filename is empty until then.
async function pathOf(downloadId) {
  for (const until = Date.now() + 5000; ;) {
    const [item] = await chrome.downloads.search({id: downloadId});
    if (item?.filename) return item.filename;
    if (!item || item.state === 'interrupted' || Date.now() > until) throw new Error('The browser did not say where the ZIP was saved');
    await sleep(100);
  }
}

function stop(j, reason) {
  j.stopped ||= reason;
  // Adding the chat's own files, the last step, needs neither the screen nor the tab in
  // front, so switching tabs doesn't end it; the other reasons do.
  if (reason !== 'Switched tabs') j.cancelled = true;
}

// Capture log: saved in the ZIP as capture-log.txt and echoed to the service
// worker console (edge://extensions > service worker) while it runs.
function note(j, text) {
  const line = `${((Date.now() - j.t0) / 1000).toFixed(1).padStart(6)}s  ${text}`;
  j.log.push(line);
  console.log('[capture]', line);
}
const seconds = ms => `${(ms / 1000).toFixed(1)} s`;
const megabytes = bytes => `${(bytes / 1024 ** 2).toFixed(1)} MB`;
const count = (n, what) => `${n} ${what}${n === 1 ? '' : 's'}`;
const replies = n => n === 1 ? '1 reply' : `${n} replies`;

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

// Do something slow (a download) while staying in touch with the page, which undoes its
// changes after 15 s without a command.
async function inTouch(j, action) {
  const timer = setInterval(() => void page(j, 'read').catch(() => {}), 5000);
  try { return await action(); } finally { clearInterval(timer); }
}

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

// The conversation's ID, from a chatgpt.com/c/<id> URL (also inside a project or GPT).
const conversationOf = url => /^\/(?:.*\/)?c\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i
  .exec(new URL(url).pathname)?.[1]?.toLowerCase();

// What the whole chat holds, from ChatGPT's API, before scrolling: its messages, to know
// when the start has loaded and to check each one made it into a screenshot, and the
// pictures in its replies' visual blocks, with their full-size originals (see
// pageConversation). null if it can't be read; the capture then goes by the page alone.
async function readOutline(j) {
  const conversation = conversationOf(j.url);
  if (!conversation) return null;
  try {
    await ui(j, 'Looking up what the chat holds…', {progress: 0, actions: ['stop']});
    const {outline, messages, via} = await inTouch(j, () => inject(j, pageConversation, [conversation, {outline: true}]));
    const full = new Map(outline.pictures.map(p => [p.src, p.full]));
    note(j, `Read the chat through ChatGPT's API (${via}): ${count(messages, 'message')}, ` +
      `${outline.yours.length} from you, and ${count(full.size, 'picture')} in visual blocks`);
    return outline.ids.length ? {...outline, ids: new Set(outline.ids), full} : null;
  } catch (error) {
    note(j, `Could not read the chat through ChatGPT's API (${error.message}); going by the page alone`);
    return null;
  }
}

// Whether the first rendered turn in a reading is the chat's first, by the message IDs in
// it: true or false, or null when that can't be told (no outline, or none of those IDs is
// one the API knows, as when ChatGPT changes its markup).
function showsStart(r, outline) {
  if (!outline || !r.firstIds.some(id => outline.ids.has(id))) return null;
  return outline.start.some(id => r.firstIds.includes(id));
}

// Likewise, whether the last rendered turn is the chat's last.
function showsEnd(r, outline) {
  if (!outline?.last.length || !r.lastIds.some(id => outline.ids.has(id))) return null;
  return outline.last.some(id => r.lastIds.includes(id));
}

// Keep the original file of a picture in the chat; returns what the offscreen page says
// about it, with how it was got (via). Pictures in replies are on images.openai.com, which
// doesn't let chatgpt.com read them, so the extension's own page downloads them (host
// permission). For those in visual blocks the page shows a copy at most 860 px tall, and
// ChatGPT's API names the full-size original. Other pictures (your uploads, generated
// images) are on chatgpt.com and are downloaded inside the tab with its cookies.
async function saveImage(j, src, outline) {
  const keep = async (url, via) => ({...await offscreen({type: 'image', jobId: j.id, url}), via});
  const full = outline?.full.get(src);
  if (full) {
    try {
      return await keep(full, 'full-size download');
    } catch (error) {
      note(j, `Could not download a picture's full-size original (${error.message}); saving the copy shown instead`);
    }
  }
  if (/^https:\/\/images\.openai\.com\//.test(src)) return keep(src, 'download');
  const {dataUrl, via} = await inject(j, pageFetchImage, [src]);
  return keep(dataUrl, via);
}

// Screenshots and images share one numbered sequence in reading order: 01-screenshot.png,
// then the images that first appear in it (02-image.jpg), then 03-screenshot.png and so
// on. Each gets its number as it is captured; the file names are given at the end, when
// the count, and so the number of digits, is known.
async function run(j) {
  const frames = [];      // screenshots: {n, key, scrollTop, ...}; n is the place in the sequence
  const images = [];      // full-size conversation images: {n, key, ext, after: n of the screenshot, ...}
  const imageErrors = []; // images that could not be saved, and why
  const imagesSeen = new Set(); // their addresses on the page, saved or not
  const shown = new Map(); // message ID -> [first, last] screenshot (n) that shows it
  const gapRisk = [];     // screenshots (n) that may not overlap the previous one
  const undrawn = new Map(); // ID of a reply with visual blocks -> the screenshots (n) showing it empty or as plain text
  let outline = null;     // what the whole chat holds, from ChatGPT's API (see readOutline)
  let n = 0;              // the last number used
  let info = null;
  let complete = false;   // reached the bottom
  let notAtTop = false;   // the first screenshot isn't the top of the conversation
  let reason = null;      // why the result is partial; null means complete
  // Keep the original file of an image, under the next number, after the last screenshot.
  const keepImage = async ({src, role, notShown}) => {
    if (imagesSeen.has(src)) return;
    imagesSeen.add(src);
    const frame = frames.at(-1);
    try {
      const out = await inTouch(j, () => saveImage(j, src, outline));
      j.bytes += out.bytes;
      images.push({n: ++n, key: out.key, ext: out.ext, after: frame.n, role, width: out.width, height: out.height, via: out.via, ...(notShown ? {notShown} : {})});
      note(j, `#${n} image: ${role || 'unknown'} image, ${out.width ?? '?'}×${out.height ?? '?'} px, via ${out.via}` +
        (notShown ? `; never on screen, from reply ${notShown.messageId}` : ''));
    } catch (error) {
      imageErrors.push({after: frame.n, role, error: error.message, ...(notShown ? {notShown} : {})});
      note(j, `An image in ${notShown ? `reply ${notShown.messageId}, never on screen,` : `#${frame.n} screenshot`} could not be saved: ${error.message}`);
    }
  };
  // Pictures of the replies captured that were never on screen: behind a tab or a list item
  // to click, or in visual blocks shown as plain text. messagesInView: leave out those replies.
  const unseenPictures = (messagesInView = []) => (outline?.pictures || [])
    .filter(p => shown.has(p.message) && !messagesInView.includes(p.message) && !imagesSeen.has(p.src))
    .map(p => ({src: p.src, role: 'assistant', notShown: {messageId: p.message, ...(p.title ? {title: p.title} : {})}}));
  try {
    note(j, `Started on ${j.url} (extension ${chrome.runtime.getManifest().version}, ${new Date(j.t0).toISOString()})`);
    await status(j.tabId, '...', 'Capturing; click again to stop');
    await ui(j, 'Starting capture…', {progress: 0, actions: ['stop']});
    await ensureOffscreen();
    await offscreen({type: 'start', jobId: j.id});
    if (!await verify(j)) return;
    info = await page(j, 'init');
    const d = new Date(j.t0), pad = num => String(num).padStart(2, '0');
    const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
    const title = info.title.replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '-').slice(0, 60) || 'conversation';
    j.base = `ChatGPT-Capture/${title}_${stamp}`;
    note(j, `Found the conversation "${info.title}": ${info.total} px tall, at scrollTop ${Math.round(info.top)}; ` +
      `viewport ${info.viewportWidth}×${info.viewportHeight} at ${info.dpr}x; will save a ZIP in Downloads/ChatGPT-Capture/`);
    outline = await readOutline(j);
    let top = await climb(j, outline); // the top as last seen, to check nothing older loads before screenshot 1
    if (!top) return;
    if (showsStart(top, outline) === false) notAtTop = true;

    let want = 0;        // scrollTop the next screenshot should be taken at
    let moveTries = 0;
    let backTries = 0;   // times this screenshot went back to close a gap or start a reply over
    let stepTries = 0;   // times it scrolled on to get past the previous one
    let redraws = 0;     // times it had ChatGPT draw visual blocks again
    let cannotDraw = false; // that didn't help: don't try again until ChatGPT draws some
    const gaveUp = new Set(); // replies that never got drawn while waiting: don't wait for them again
    const pending = r => r.pending.filter(id => !gaveUp.has(id)).length; // replies to wait for
    const busy = r => r.pendingImages || r.unrendered || pending(r) || r.grown || r.pageHidden;
    let lastTop = -1;
    let lastHash = null; // checksum of the previous screenshot's pixels
    let staleTries = 0;
    while (await verify(j)) {
      if (frames.length >= MAX_FRAMES || j.bytes >= MAX_BYTES) {
        reason = `Size limit reached (${count(frames.length, 'screenshot')}, ${megabytes(j.bytes)})`;
        break;
      }
      await sleep(SETTLE_MS);
      let s = await page(j, 'prepare');
      const waitStart = Date.now();
      const most = {blank: 0, images: 0, blocks: 0, hidden: false}; // the most waited for at once
      let grown = 0, told = false;
      // Wait until everything in view is drawn. If anything was drawn late, give it a moment
      // longer to fade in: a form's selected option was once caught halfway.
      let calm = busy(s) ? null : 0; // since when nothing is busy
      while (!j.stopped && Date.now() - waitStart < (s.pageHidden ? HIDDEN_MS : LOAD_WAIT_MS) && (calm === null || Date.now() - calm < SETTLE_MS)) {
        grown += s.grown;
        most.blank = Math.max(most.blank, s.unrendered);
        most.images = Math.max(most.images, s.pendingImages);
        most.blocks = Math.max(most.blocks, pending(s));
        most.hidden ||= s.pageHidden;
        if (!told && Date.now() - waitStart > 2000 && !s.pageHidden) {
          told = true;
          await ui(j, 'Waiting for ChatGPT to finish drawing this part of the chat…', {progress: Math.min(1, (s.top + s.height) / s.total), actions: ['stop']});
        }
        await sleep(250);
        s = await page(j, 'prepare');
        calm = busy(s) ? null : calm ?? Date.now();
      }
      if (j.stopped) break;
      const waitedFor = [most.blank && `turns to render (up to ${most.blank} px blank)`, most.images && `${most.images} image(s) to load`,
        most.blocks && `ChatGPT to draw the visual blocks of ${replies(most.blocks)}`, most.hidden && 'the window to be visible'].filter(Boolean);
      if (waitedFor.length) {
        const ready = !s.pendingImages && !s.unrendered && !pending(s);
        note(j, `Waited ${seconds(Date.now() - waitStart)} at scrollTop ${Math.round(s.top)} for ${waitedFor.join(', ')}${ready ? '' : '; still not ready, going on anyway'}`);
      }
      if (!s.pageHidden) for (const id of s.pending) gaveUp.add(id);
      // A minimized or covered window isn't drawn, so screenshots would be stale.
      if (s.pageHidden) {
        if (!await waitWhileHidden(j)) break;
        continue; // visible again: redo this position
      }
      if (s.crop.width < 50 || s.crop.height < 50) throw new Error('Conversation area is too small to capture');
      if (s.hidden) note(j, `Hid ${s.hidden} element(s) drawn over the conversation (title bar, message box, fades…)`);
      if (grown) note(j, `Grew ${count(grown, 'block')} that scrolled on ${grown === 1 ? 'its' : 'their'} own, such as long code, to show all of ${grown === 1 ? 'it' : 'them'}`);
      // ChatGPT can move the page by itself (it threw one back to the bottom). The first
      // screenshot must be the top, with nothing older loaded since scrolling up ended; a
      // later one must not be over a screen past where we scrolled. Without the outline, a
      // much taller chat means older messages too, unless replies were still being drawn.
      const older = !frames.length && (showsStart(top, outline) ? s.top <= 0.5 && showsStart(s, outline) === false :
        s.first !== top.first || (s.total > top.total + s.height / 2 && !top.pending.length));
      if (frames.length ? s.top > want + s.height : s.top > 0.5 || older) {
        if (moveTries++ < MOVE_RETRIES) {
          note(j, (older ? `Older messages appeared at the top (now ${s.total} px tall)` :
            `The page moved by itself to scrollTop ${Math.round(s.top)} (expected ${Math.round(want)})`) +
            `; going back (${moveTries}/${MOVE_RETRIES})`);
          if (!frames.length) {
            if (!(top = await climb(j, outline))) break;
          } else {
            await page(j, 'up', FIRST_STEP); // tell ChatGPT the user scrolled up, so it lets go
            await sleep(300);
            await page(j, 'scroll', want);
          }
          continue;
        }
        if (!frames.length) notAtTop = true;
        note(j, `Could not get back to scrollTop ${Math.round(want)}; taking the screenshot at ${Math.round(s.top)}`);
      }

      // ChatGPT drew a reply only after the previous screenshot, which shows it empty or as
      // plain text: take that reply again from its start.
      const retake = !!s.redrawn;
      if (retake && s.redrawn.top < 0 && backTries < MOVE_RETRIES) {
        backTries++;
        note(j, `ChatGPT drew a reply only after #${frames.at(-1).n} screenshot; going back to its start to take it again (${backTries}/${MOVE_RETRIES})`);
        want = (await page(j, 'scroll', Math.max(0, s.top + s.redrawn.top - Math.round(s.visible * OVERLAP)))).top;
        continue;
      }
      // Measured, not assumed: how much of the previous screenshot this view repeats. Content
      // can move up after a screenshot (a reply above gets shorter), so this view may no
      // longer reach the previous one: go back to close the gap.
      const overlap = frames.length && s.moved !== null ? Math.round(s.visible - s.moved) : null;
      if (!retake && overlap !== null && overlap < MIN_OVERLAP && backTries < MOVE_RETRIES) {
        backTries++;
        const back = Math.round(s.visible * OVERLAP) - overlap;
        note(j, `The chat moved up since #${frames.at(-1).n} screenshot: this view would leave ` +
          (overlap < 0 ? `a ${-overlap} px gap` : `only ${overlap} px of overlap`) +
          `; going back ${back} px (${backTries}/${MOVE_RETRIES})`);
        want = (await page(j, 'scroll', Math.max(0, s.top - back))).top;
        continue;
      }
      // Or the page was moved back, and this view shows little or nothing new: scroll on.
      const behind = overlap !== null ? s.moved < s.visible * MIN_STEP : s.top < lastTop;
      if (frames.length && !retake && behind && !atBottom(s) && stepTries < STEP_TRIES) {
        if (!stepTries++) note(j, `The page is back at scrollTop ${Math.round(s.top)}, where #${frames.at(-1).n} screenshot shows nearly everything; scrolling on`);
        const step = Math.round(s.visible * (1 - OVERLAP));
        want = (await page(j, 'scroll', Math.min(s.total - s.height, s.top + (overlap !== null ? Math.min(step, step - s.moved) : step)))).top;
        continue;
      }
      // Visual blocks ChatGPT gave up on and showed as plain text, without their pictures. It
      // draws them again when the reply is put in the page anew: go far enough away that
      // ChatGPT drops the reply, then come back. Not in a chat too short to leave the reply,
      // and not for a reply already in a screenshot that way.
      const fresh = s.plain.filter(reply => !undrawn.has(reply.id));
      if (fresh.length && !cannotDraw && redraws < REDRAW_PAUSES_MS.length) {
        const from = Math.min(...fresh.map(reply => reply.top)), to = Math.max(...fresh.map(reply => reply.bottom));
        const away = REDRAW_AWAY * s.height;
        const target = from - away - s.height >= 0 ? from - away - s.height : to + away <= s.total - s.height ? to + away : null;
        if (target !== null) {
          const pause = REDRAW_PAUSES_MS[redraws++];
          note(j, `ChatGPT showed the visual blocks of ${replies(fresh.length)} at scrollTop ${Math.round(s.top)} as plain text; ` +
            `going away for ${seconds(pause)} and back so it draws them again (${redraws}/${REDRAW_PAUSES_MS.length})`);
          await ui(j, 'ChatGPT showed part of the chat as plain text. Having it drawn again…', {progress: Math.min(1, (s.top + s.height) / s.total), actions: ['stop']});
          await page(j, 'scroll', target);
          for (const until = Date.now() + pause; Date.now() < until && !j.stopped;) await sleep(250);
          want = (await page(j, 'scroll', s.top)).top;
          continue;
        }
      }
      // Replies that have left the view: first save their pictures that were never on screen,
      // so these follow the last screenshot showing the reply. Then look at this view again.
      const unseen = unseenPictures(s.messages);
      if (unseen.length) {
        for (const picture of unseen) await keepImage(picture);
        continue;
      }
      // Take a screenshot if this view shows something new: by how far the turns' edges moved
      // where that can be measured, else by the scroll position.
      const captured = retake || (overlap !== null ? s.moved > 0.5 : s.top > lastTop + 0.5);
      if (!captured && overlap !== null) lastTop = s.top; // the same view, though its position may have shifted
      if (captured) {
        if (s.hidden) await sleep(150); // let the page repaint without the overlays
        if (!await verify(j)) break;
        let dataUrl;
        try {
          dataUrl = await chrome.tabs.captureVisibleTab(j.windowId, {format: 'png'});
        } catch (error) { // e.g. the window was minimized a moment ago
          if (staleTries++ >= STALE_RETRIES) throw error;
          note(j, `Screenshot failed (${error.message}); retrying (${staleTries}/${STALE_RETRIES})`);
          await sleep(1000);
          continue;
        }
        if (!await verify(j)) break; // the tab changed while capturing: discard
        const out = await offscreen({type: 'crop', jobId: j.id, dataUrl, crop: s.crop, viewportWidth: info.viewportWidth});
        // The page scrolled, so identical pixels mean the screen wasn't redrawn
        // (the page's own checks can't see that): drop the screenshot and try again.
        if (out.hash === lastHash && staleTries < STALE_RETRIES) {
          await offscreen({type: 'drop', jobId: j.id, key: out.key});
          staleTries++;
          note(j, `#${n + 1} screenshot came out identical to the previous one although the page scrolled (screen not redrawn); retaking (${staleTries}/${STALE_RETRIES})`);
          await sleep(1000);
          continue;
        }
        const stale = out.hash === lastHash;
        if (stale) note(j, `#${n + 1} screenshot is still identical to the previous one after ${STALE_RETRIES} retries; keeping it, marked sameAsPrevious`);
        staleTries = 0;
        lastHash = out.hash;
        j.bytes += out.bytes;
        frames.push({
          n: ++n, key: out.key, scrollTop: Math.round(s.top), scrollHeight: s.total, width: out.width, height: out.height,
          ...(overlap !== null ? {overlapWithPrevious: Math.min(overlap, Math.round(s.visible))} : {}),
          ...(retake ? {startsReplyOver: true} : {}),
          ...(s.pendingImages ? {imagesStillLoading: s.pendingImages} : {}),
          ...(s.unrendered ? {blankPx: s.unrendered} : {}),
          ...(s.empty.length ? {repliesNotDrawn: s.empty.length} : {}),
          ...(s.plain.length ? {plainTextBlocks: s.plain.length} : {}),
          ...(stale ? {sameAsPrevious: true} : {}),
        });
        for (const id of s.messages || []) {
          const span = shown.get(id);
          if (span) span[1] = n;
          else shown.set(id, [n, n]);
        }
        // No overlap measured after the first screenshot: nothing from the previous one is
        // still in the page, so it jumped rather than scrolled.
        const unmeasured = frames.length > 1 && overlap === null;
        if ((overlap !== null && overlap < MIN_OVERLAP) || unmeasured || (s.unrendered && !s.empty.length) ||
          (retake && s.redrawn.top < 0) || stale) gapRisk.push(n);
        if (retake) for (const id of s.redrawn.ids) undrawn.delete(id);
        for (const id of [...s.empty, ...s.plain.map(reply => reply.id)]) undrawn.set(id, [...(undrawn.get(id) || []), n]);
        if (redraws && fresh.length) { // don't spend that long on every screenshot
          cannotDraw = true;
          note(j, 'ChatGPT still shows visual blocks as plain text; taking them that way until it draws some again');
        } else if (s.drawn) {
          cannotDraw = false;
        }
        note(j, `#${n} screenshot: scrollTop ${Math.round(s.top)} of ${s.total}, ${out.width}×${out.height} px` +
          (retake ? ', starts a reply over' : overlap !== null ? `, overlap ${overlap} px` : '') +
          (unmeasured ? ', overlap could not be measured (the page jumped?)' : '') +
          (s.unrendered ? `, ${s.unrendered} px not rendered` : '') +
          (s.empty.length ? `, ${replies(s.empty.length)} not drawn yet` : '') +
          (s.plain.length ? `, ${replies(s.plain.length)} with visual blocks shown as plain text` : '') +
          (s.pendingImages ? `, ${s.pendingImages} image(s) still loading` : ''));
        lastTop = s.top;
        moveTries = backTries = stepTries = redraws = 0;
      }

      // Images that came into view: keep the original file, numbered right after the
      // screenshot that shows them.
      const found = frames.length ? s.images.filter(image => !imagesSeen.has(image.src)) : [];
      for (const image of found) {
        if (!await verify(j)) break;
        await keepImage(image);
      }

      if (captured || found.length) {
        const progress = Math.min(1, (s.top + s.height) / s.total);
        const counts = count(frames.length, 'screenshot') + (images.length ? ` · ${count(images.length, 'image')}` : '');
        await status(j.tabId, String(frames.length), `Captured ${counts}; click to stop`);
        await ui(j, `Capturing… ${counts} · ${Math.round(progress * 100)}%`, {progress, actions: ['stop']});
      }

      let latest = await page(j, 'read', captured ? 'snapshot' : null);
      if (atBottom(latest)) {
        await sleep(SETTLE_MS); // give late-loading content a chance to extend the page
        latest = await page(j, 'read');
        // While replies are placeholders or not drawn yet, the chat is far shorter than it
        // really is, so this can look like the bottom; wait for them to fill in and extend the page.
        for (const until = Date.now() + LOAD_WAIT_MS; !j.stopped && atBottom(latest) && (latest.unrendered || pending(latest)) && Date.now() < until;) {
          await sleep(250);
          latest = await page(j, 'read');
        }
        // ChatGPT can hold only part of the chat in the page: it drops newer messages when you
        // are far above them, and loads them again once you get to the end of what it holds. So
        // until the chat's last message shows, nudge it, as climb does at the top.
        const end = latest.total;
        for (const until = Date.now() + 3 * TOP_QUIET_MS; !j.stopped && !latest.pageHidden && atBottom(latest) && showsEnd(latest, outline) === false && Date.now() < until;) {
          await page(j, 'scroll', Math.max(0, latest.top - 300));
          await sleep(100);
          await page(j, 'scroll', latest.total);
          await sleep(CLIMB_MS);
          latest = await page(j, 'read');
        }
        if (latest.total > end + latest.height / 2) note(j, `Newer messages loaded: now ${latest.total} px tall`);
        if (latest.pageHidden && showsEnd(latest, outline) === false) continue; // nothing may load meanwhile: wait for the window first
        if (atBottom(latest) && !j.stopped) {
          if (latest.top > lastTop + 0.5) continue; // the position shifted; capture it first
          complete = true;
          note(j, `Reached the bottom (${latest.total} px)` + (showsEnd(latest, outline) === false ? `, though the chat's last message has not appeared after ${seconds(3 * TOP_QUIET_MS)}` : ''));
          break;
        }
      }
      if (j.stopped) break;
      const next = Math.min(latest.total - latest.height, latest.top + Math.max(1, Math.floor(latest.visible * (1 - OVERLAP))));
      const after = await page(j, 'scroll', next);
      if (after.top <= latest.top + 0.5) throw new Error('Scrolling stalled before reaching the bottom');
      want = after.top;
    }
    // The last replies' pictures that were never on screen.
    if (!j.cancelled) for (const picture of unseenPictures()) await keepImage(picture);
  } catch (error) {
    reason = `Error: ${error.message}`;
    console.error('Capture failed', error);
  } finally {
    if (!complete) reason ||= j.stopped || 'Stopped';
    try { await page(j, 'restore'); } catch { /* Tab closed or navigated away. */ }
    // Name everything now that the count is known: at least two digits, as many as needed.
    const digits = Math.max(2, String(n).length);
    const numbered = (num, kind, ext) => `${String(num).padStart(digits, '0')}-${kind}.${ext}`;
    for (const f of frames) f.file = numbered(f.n, 'screenshot', 'png');
    for (const i of images) i.file = numbered(i.n, 'image', i.ext);
    const screenshot = num => frames.find(f => f.n === num)?.file;
    const named = nums => nums.length > 5 ? `${nums.length} screenshots from ${screenshot(nums[0])} to ${screenshot(nums.at(-1))}` : nums.map(screenshot).join(', ');
    if (complete && gapRisk.length) reason = `Content was still loading, moved, or not redrawn at ${named(gapRisk)}; check for a gap there`;
    if (complete && notAtTop) reason = [reason, 'the first screenshot is not the top of the conversation'].filter(Boolean).join('; ');
    if (complete && undrawn.size) {
      const notDrawn = [...new Set([...undrawn.values()].flat())].sort((a, b) => a - b);
      reason = [reason, `ChatGPT did not draw the visual blocks (cards, forms, pictures) in ${named(notDrawn)}, or showed them as plain text; ` +
        'reload the chat and capture it again'].filter(Boolean).join('; ');
    }
    // Each message you sent, and the last reply, must be in a screenshot. Not checked if
    // none of them is: then the page's message IDs no longer match the API's.
    if (complete && outline) {
      const unseen = outline.yours.filter(id => !shown.has(id));
      const endSeen = !outline.end.length || outline.end.some(id => shown.has(id));
      if (!outline.ids.size || ![...outline.ids].some(id => shown.has(id))) {
        note(j, 'Could not check that every message is in a screenshot: the page\'s message IDs don\'t match ChatGPT\'s API');
      } else if (unseen.length || !endSeen) {
        const missing = [unseen.length && `${count(unseen.length, 'message')} you sent`, !endSeen && 'the last reply'].filter(Boolean).join(' and ');
        note(j, `Not in any screenshot: ${missing}${unseen.length ? ` (${unseen.join(', ')})` : ''}`);
        reason = [reason, `${missing} did not appear in any screenshot`].filter(Boolean).join('; ');
      } else {
        const sent = outline.yours.length;
        const checked = [sent && `${sent === 1 ? 'the message' : `all ${sent} messages`} you sent`, outline.end.length && 'the last reply'].filter(Boolean);
        if (checked.length) note(j, `Checked against ChatGPT's API: the screenshots show ${checked.join(' and ')}`);
      }
    }
    const {files, fileErrors, stopped} = frames.length ? await addChatFiles(j, shown, complete, screenshot) : {files: [], fileErrors: []};
    if (stopped) reason ||= 'Stopped before all the files the chat created were saved';
    note(j, `Finished in ${seconds(Date.now() - j.t0)}: ${reason ? `partial (${reason})` : 'complete'}; ` +
      `${count(frames.length, 'screenshot')}, ${count(images.length, 'image')}, ${imageErrors.length} image error(s), ` +
      `${files.length} file(s) the chat created, ${fileErrors.length} file error(s)`);
    job = null;
    try {
      await finish(j, {frames, images, imageErrors, files, fileErrors, info, reason, screenshot});
    } catch (error) {
      console.error('Saving failed', error);
      await tidyOffscreen({type: 'discard', jobId: j.id});
      await status(j.tabId, '!', `Error saving the ZIP: ${error.message}`);
      await ui(j, `Error saving the ZIP: ${error.message}`, {tone: 'error', actions: ['close'], final: true});
    }
  }
}

// Scroll up to the start of the conversation the way a person would: most of a
// screen at a time, pausing so ChatGPT can load older messages, until it can't go any
// higher and nothing older loads. Jumping straight to the top doesn't work: ChatGPT
// keeps a chat pinned to the bottom until the user scrolls up, and kept throwing the
// page back down. A small first step is enough for it to let go. With the chat's outline
// from ChatGPT's API, the top is the start once the chat's first message shows there.
// Returns the last reading at the top, or null if the capture was stopped; throws if the
// page keeps being moved back down.
async function climb(j, outline) {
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
      // At the top: the start if the chat's first message shows. Without the outline, once
      // nothing older has loaded for a while; when the outline says older messages are still
      // to come, after a longer while.
      stuck = 0;
      const first = showsStart(now, outline);
      const size = `${now.total} px tall` + (now.total !== startTotal ? ` (was ${startTotal} px)` : '');
      if (first) {
        note(j, `At the top after ${seconds(Date.now() - start)}, at the chat's first message: ${size}`);
        return now;
      }
      if (loaded || quietSince === null) quietSince = Date.now();
      else if (Date.now() - quietSince >= (first === false ? 3 * TOP_QUIET_MS : TOP_QUIET_MS)) {
        note(j, `At the top after ${seconds(Date.now() - start)}: ${size}` +
          (first === false ? `; the chat's first message has not appeared after ${seconds(3 * TOP_QUIET_MS)} without anything loading` : ''));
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

// After the screenshots: add the files the chat created and linked in its replies
// (sandbox links such as index.html) to the ZIP under files/. A partial capture gets only
// the files linked from the replies it captured. Never throws. screenshot: n -> file name.
// Returns {files, fileErrors, stopped}: an entry per file added, the links that could not
// be saved and why, and whether the capture was stopped before every file was added.
async function addChatFiles(j, shown, complete, screenshot) {
  const files = [], fileErrors = [];
  let stopped = false;
  const conversation = conversationOf(j.url);
  const skip = j.cancelled ? j.stopped : !conversation ? 'no conversation ID in the URL' : !complete && !shown.size ? 'no replies captured' : null;
  if (skip) {
    note(j, `Not looking for files the chat created: ${skip}`);
    return {files, fileErrors, stopped};
  }
  try {
    await ui(j, 'Looking for files the chat created…', {progress: 1, actions: ['stop']});
    const found = await inject(j, pageConversation, [conversation, {onlyMessages: complete ? null : [...shown.keys()]}]);
    note(j, `Read ${found.messages} message(s) via ${found.via}: ${found.files.length} link(s) to files the chat created` +
      (complete ? '' : ' in the replies captured'));
    const urls = new Map(); // file -> download link
    for (const f of fileNames(found.files)) {
      const link = {messageId: f.messageId, ...(f.title ? {linkText: f.title} : {}),
        // First and last screenshot showing the reply; just one when a single screenshot shows it.
        ...(shown.has(f.messageId) ? {screenshots: [...new Set(shown.get(f.messageId).map(screenshot))]} : {})};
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

    for (const [i, entry] of [...files].entries()) {
      const fail = error => {
        files.splice(files.indexOf(entry), 1);
        for (const link of entry.linkedFrom) fileErrors.push({path: entry.path, ...link, error});
        note(j, `${entry.file}: ${error}`);
      };
      if (j.cancelled) {
        stopped = true;
        fail(`Not saved: ${j.stopped}`);
        continue;
      }
      await ui(j, `Adding the files the chat created… ${i + 1} of ${urls.size}`, {progress: 1, actions: ['stop']});
      try {
        entry.key = `file${i}`;
        entry.bytes = await addFile(j, urls.get(entry.file), entry.key);
        note(j, `${entry.file}: ${entry.path}, ${entry.type || 'unknown type'}, ${entry.bytes} bytes, linked in reply ` +
          entry.linkedFrom.map(link => link.messageId + (link.screenshots ? ` (${link.screenshots.join('–')})` : '')).join(', '));
      } catch (error) {
        if (j.cancelled) stopped = true;
        fail(error.message);
      }
    }
  } catch (error) {
    fileErrors.push({error: `Could not look for files the chat created: ${error.message}`});
    note(j, `Could not look for files the chat created: ${error.message}`);
  }
  return {files, fileErrors, stopped};
}

// Download one file the chat created inside the tab, from its link on chatgpt.com, and
// pass it to the offscreen page a piece at a time. Returns its size in bytes.
async function addFile(j, url, key) {
  try {
    for (let index = 0; ; index++) {
      if (j.cancelled) throw new Error(`Not saved: ${j.stopped}`);
      let part;
      try {
        part = await inject(j, pageFileChunk, [url, index, CHUNK_BYTES, FILE_TIMEOUT_MS]);
      } catch (error) {
        throw new Error(`Download failed: ${error.message}`);
      }
      if (index === 0 && j.bytes + part.size > MAX_BYTES) {
        throw new Error(`Not saved: at ${megabytes(part.size)} it would take the ZIP past ${megabytes(MAX_BYTES)}`);
      }
      await offscreen({type: 'chunk', jobId: j.id, key, dataUrl: part.dataUrl, last: part.last});
      if (part.last) {
        j.bytes += part.size;
        return part.size;
      }
    }
  } catch (error) {
    await offscreen({type: 'drop', jobId: j.id, key}).catch(() => {});
    await inject(j, pageFileChunk, [url, -1, 0, 0]).catch(() => {});
    throw error;
  }
}

// Build the ZIP from the screenshots, images and files held in the offscreen page, with
// manifest.json, capture-log.txt and, if the capture is partial, PARTIAL.txt saying why.
// Save it to Downloads/ChatGPT-Capture/ and copy its full path to the clipboard.
async function finish(j, {frames, images, imageErrors, files, fileErrors, info, reason, screenshot}) {
  if (!frames.length) {
    await tidyOffscreen({type: 'discard', jobId: j.id});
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
    order: 'Everything is numbered in reading order, top to bottom, so sorting the files by name puts them in order. ' +
      'NN-screenshot.png is a screenshot of the conversation. NN-image.* is the full-size original of an image shown ' +
      'in it, numbered right after the screenshot where it first appears (its "after"). notShown marks an image that ' +
      'was never on screen, because it is behind a tab or a list item to click, or ChatGPT showed the reply as plain ' +
      'text: it follows the last screenshot showing the reply it belongs to (messageId). Each screenshot overlaps the ' +
      `previous one by about ${Math.round(OVERLAP * 100)}%; the last one may overlap more. overlapWithPrevious is the ` +
      'measured overlap in CSS px (multiply by devicePixelRatio for image pixels). blankPx marks a screenshot where part ' +
      'of the conversation had not rendered yet; sameAsPrevious marks one whose pixels never changed after scrolling ' +
      '(the window was not being redrawn). repliesNotDrawn marks a screenshot taken before ChatGPT had drawn the visual ' +
      'blocks (cards, forms, rows of pictures) of that many replies, and plainTextBlocks one where it showed them as ' +
      'plain text, without their pictures. startsReplyOver marks one that goes back to the start of a reply, because ' +
      'ChatGPT drew it properly only after the previous screenshot. Files the chat created and linked in its replies (sandbox:/mnt/data/... ' +
      'links, such as an index.html it built) are under files/ with their names and folders; each entry in files lists ' +
      'the replies that link it (linkedFrom) and the first and last screenshot showing each reply (just one when a ' +
      'single screenshot shows it). When replies link ' +
      'different versions of the same file, the newest keeps the name and older ones are saved as "name (version N).ext".',
    devicePixelRatio: info?.dpr,
    viewport: {width: info?.viewportWidth, height: info?.viewportHeight},
    screenshots: frames.map(({n, key, file, ...rest}) => ({file, ...rest})),
    images: images.map(({file, after, role, width, height, via, notShown}) =>
      ({file, after: screenshot(after), role, width, height, via, ...(notShown ? {notShown} : {})})),
    ...(imageErrors.length ? {imageErrors: imageErrors.map(e => ({...e, after: screenshot(e.after)}))} : {}),
    files: files.map(({key, ...rest}) => rest),
    ...(fileErrors.length ? {fileErrors} : {}),
  };
  const name = `${j.base}${reason ? '_PARTIAL' : ''}.zip`;
  const texts = [];
  if (reason) texts.push(['PARTIAL.txt', `This capture is partial: ${reason}\r\nSee manifest.json and capture-log.txt.\r\n`]);
  texts.push(['manifest.json', JSON.stringify(manifest, null, 2)]);
  note(j, `Saving Downloads/${name}`);
  texts.push(['capture-log.txt', j.log.join('\r\n') + '\r\n']);
  await status(j.tabId, 'ZIP', 'Building the ZIP');
  await ui(j, 'Building the ZIP…', {progress: 1});
  const entries = [...[...frames, ...images].sort((a, b) => a.n - b.n), ...files].map(entry => [entry.key, entry.file]);
  const zip = await offscreen({type: 'zip', jobId: j.id, files: entries, texts, date: j.t0});
  const id = await download(j, zip.url, name);
  let copied = true;
  try {
    await copyText(await pathOf(id));
  } catch (error) {
    copied = false;
    console.warn('Could not copy the ZIP path', error);
  }
  const filesFailed = fileErrors.filter(e => e.path).length;
  const failed = [imageErrors.length && count(imageErrors.length, 'image'), filesFailed && count(filesFailed, 'file')]
    .filter(Boolean);
  const lookupFailed = fileErrors.some(e => !e.path);
  const problems = [failed.length && `${failed.join(' and ')} could not be saved`,
    lookupFailed && 'could not look for the files the chat created'].filter(Boolean);
  const saved = count(frames.length, 'screenshot') + (images.length ? ` + ${count(images.length, 'image')}` : '') +
    (files.length ? ` + ${count(files.length, 'file')} the chat created` : '') +
    (problems.length ? ` (${problems.join('; ')})` : '');
  await status(j.tabId, reason ? 'PART' : 'OK', `${reason ? `Partial (${reason})` : 'Complete'}: ${saved} saved in Downloads/${name}`);
  await ui(j, (reason ? `Partial: ${reason}. Saved ${saved} in one ZIP.` : `Done. Saved ${saved} in one ZIP.`) +
    (copied ? ' Its path is copied to the clipboard.' : ' Could not copy its path.'),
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
      justification: 'Crop screenshots and build the ZIP locally, hold it until it is downloaded, and copy its path',
    });
  }
}

// A service worker has no clipboard, so the offscreen document copies the text. It
// may have closed since the ZIP finished downloading: open it again for this.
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
