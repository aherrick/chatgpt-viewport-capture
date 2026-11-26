import { pageCommand } from './page.js';

const OVERLAP = 0.15;
const SETTLE_MS = 850; // Chromium permits at most two captureVisibleTab calls/sec.
const MAX_FRAMES = 250;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
let job = null;

chrome.action.onClicked.addListener(tab => {
  if (job) {
    job.cancelled = true;
    return;
  }
  if (!tab.id || !tab.url || !/^https:\/\/chatgpt\.com\//.test(tab.url)) {
    if (tab.id) void status(tab.id, '!', 'Open a chatgpt.com conversation first');
    return;
  }
  job = { tabId: tab.id, windowId: tab.windowId, url: tab.url, cancelled: false, count: 0 };
  void run(job);
});

// captureVisibleTab captures the active tab, not a specified tab ID.
// Abort when the user switches tabs or navigates; never intentionally save another tab.
chrome.tabs.onActivated.addListener(info => {
  if (job && info.windowId === job.windowId && info.tabId !== job.tabId) job.cancelled = true;
});
chrome.tabs.onUpdated.addListener((id, change) => {
  if (job && id === job.tabId && (change.status === 'loading' || (change.url && change.url !== job.url))) job.cancelled = true;
});
chrome.tabs.onRemoved.addListener(id => { if (job?.tabId === id) job.cancelled = true; });

async function status(tabId, badge, title) {
  try {
    await chrome.action.setBadgeText({tabId, text: badge});
    await chrome.action.setTitle({tabId, title});
  } catch { /* The tab may have closed. */ }
}

async function page(j, command, value = null) {
  const [result] = await chrome.scripting.executeScript({
    target: {tabId: j.tabId}, func: pageCommand, args: [command, value]
  });
  if (!result?.result) throw new Error('No result from page');
  return result.result;
}

async function verify(j) {
  if (j.cancelled) return false;
  const [tab] = await chrome.tabs.query({active: true, windowId: j.windowId});
  if (tab?.id !== j.tabId || tab.url !== j.url) j.cancelled = true;
  return !j.cancelled;
}

async function run(j) {
  const folder = 'ChatGPT-Capture/' + new Date().toISOString().replace(/[:.]/g, '-');
  let initialized = false;
  let result = 'Stopped';
  let lastTop = -1;
  try {
    await status(j.tabId, '...', 'Capturing; click again to stop');
    if (!await verify(j)) return;
    await page(j, 'init');
    initialized = true;
    while (j.count < MAX_FRAMES && await verify(j)) {
      await sleep(SETTLE_MS);
      if (!await verify(j)) break;
      const current = await page(j, 'read');
      if (current.top > lastTop + 0.5) {
        if (!await verify(j)) break;
        const png = await chrome.tabs.captureVisibleTab(j.windowId, {format: 'png'});
        if (!await verify(j)) break; // Discard if tab changed while capturing.
        const n = String(j.count + 1).padStart(4, '0');
        await chrome.downloads.download({url: png, filename: `${folder}/${n}.png`, saveAs: false, conflictAction: 'uniquify'});
        j.count++;
        lastTop = current.top;
        await status(j.tabId, String(j.count), `Captured ${j.count}; click to stop`);
      }
      let latest = await page(j, 'read');
      if (latest.top + latest.height >= latest.total - 2) {
        // Allow late-loading content a chance to increase the scroll height.
        await sleep(SETTLE_MS);
        latest = await page(j, 'read');
        if (latest.top + latest.height >= latest.total - 2) {
          result = 'Complete';
          break;
        }
      }
      if (j.cancelled) break;
      const next = Math.min(latest.total - latest.height, latest.top + Math.max(1, Math.floor(latest.height * (1 - OVERLAP))));
      const moved = await page(j, 'scroll', next);
      if (moved.top <= latest.top + 0.5) throw new Error('Scrolling stalled before reaching the bottom');
    }
    if (j.cancelled) result = 'Stopped';
    else if (j.count >= MAX_FRAMES && result !== 'Complete') result = 'Frame limit reached';
  } catch (error) {
    result = `Error: ${error.message}`;
    console.error('Capture failed', error);
  } finally {
    if (initialized) {
      try {
        const tab = await chrome.tabs.get(j.tabId);
        if (tab.url === j.url) await page(j, 'restore');
      } catch { /* Original page no longer exists. */ }
    }
    job = null;
    await status(j.tabId, result === 'Complete' ? 'OK' : result.startsWith('Error') ? '!' : 'STOP', `${result}: ${j.count} PNG download(s) started`);
  }
}
