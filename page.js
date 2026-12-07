// Serialized by chrome.scripting.executeScript and run in the tab's isolated world.
// Keep it self-contained: it cannot use imports or module-level variables.
// Commands: init, prepare, read (value 'snapshot' after a frame), scroll, up, restore, ui.
// Returns {error} instead of throwing.
export function pageCommand(command, value) {
  const KEY = '__chatgptViewportCapture';
  // ChatGPT markup: current app-shell UI first, then the older UI.
  const SCROLLER = '[data-app-action-timeline-scroll], .thread-scroll-container';
  const TRANSCRIPT = '[data-rail-chat-transcript], [data-thread-find-target="conversation"]';
  const TURN = '[data-turn-key], [data-message-author-role]';
  // Conversation content: never hidden, never searched for overlays.
  const CONTENT = `${TRANSCRIPT}, ${TURN}, [data-virtualized-turn], article, [data-testid^="conversation-turn"]`;
  // Who an image belongs to: the nearest marked user or assistant part wins.
  const USER_PART = '[data-message-author-role="user"], [data-conversation-role="user"], ' +
    '[data-user-message-bubble], [class*="group/user-message"]';
  const ASSISTANT_PART = '[data-message-author-role="assistant"], [data-conversation-role="assistant"], ' +
    '[data-response-body], [data-dil-response], [data-markdown-text-style="assistant-message"]';
  // Attributes holding message IDs (data-response-body can hold several, space-separated).
  const MESSAGE_IDS = ['data-message-id', 'data-response-body', 'data-chatgpt-selection-message-id', 'data-dil-message-id'];
  const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
  const POSITIONED = /^(fixed|sticky|absolute)$/;
  const UI_ID = '__chatgpt-viewport-capture-ui'; // the extension's own progress card
  const COLUMN_PAD = 24;     // CSS px kept on each side of the conversation column
  const WATCHDOG_MS = 15000; // undo page changes if the extension stops sending commands
  const root = document.scrollingElement || document.documentElement;

  // ChatGPT keeps the previously open chat in the page, hidden (zero size) and ahead
  // of the current one, so only elements that are actually laid out count.
  const shown = e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };

  // The conversation's own scroll panel. Current UI: the marked element around the
  // content. Otherwise the nearest ancestor of the content that scrolls vertically
  // and contains all of it. Short chats may not scroll yet.
  function findContainer(first, last) {
    const known = first.closest(SCROLLER);
    if (known) return known;
    let fallback = null;
    for (let el = last; el && el !== root && el !== document.body; el = el.parentElement) {
      if (!el.contains(first) || !/auto|scroll|overlay/.test(getComputedStyle(el).overflowY)) continue;
      if (el.scrollHeight > el.clientHeight + 2) return el;
      if (!fallback && el.clientHeight >= innerHeight * 0.4) fallback = el;
    }
    if (root.scrollHeight > root.clientHeight + 2) return root;
    return fallback || root;
  }

  // Area to keep, in CSS px relative to the viewport: the scroll panel's visible
  // client area (no scrollbar), narrowed to the message column.
  function band(s) {
    let x1, y1, x2, y2;
    if (s.el === root) {
      [x1, y1, x2, y2] = [0, 0, root.clientWidth, root.clientHeight];
    } else {
      const r = s.el.getBoundingClientRect();
      x1 = r.left + s.el.clientLeft;
      y1 = r.top + s.el.clientTop;
      x2 = x1 + s.el.clientWidth;
      y2 = y1 + s.el.clientHeight;
    }
    x1 = Math.max(x1, s.left, 0);
    x2 = Math.min(x2, s.right, innerWidth);
    y1 = Math.max(y1, 0);
    y2 = Math.min(y2, innerHeight);
    return {x: x1, y: y1, width: Math.max(0, x2 - x1), height: Math.max(0, y2 - y1)};
  }

  // Hide whatever is drawn over the conversation (page header, message box,
  // scroll-to-bottom button, fade gradients) with visibility:hidden, which keeps
  // layout unchanged. Never hides conversation content or anything containing it.
  // Runs before every frame because ChatGPT can re-render these elements.
  function hideOverlays(s) {
    const b = band(s);
    const meets = r => r.right > b.x && r.left < b.x + b.width && r.bottom > b.y && r.top < b.y + b.height;
    const covers = r => r.left <= b.x && r.top <= b.y && r.right >= b.x + b.width && r.bottom >= b.y + b.height;
    const inOverlay = new Set(); // positioned elements inside the panel whose children we examine
    let count = 0;
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT, {acceptNode(n) {
      if (s.hidden.has(n) || n.id === UI_ID || n.matches(CONTENT)) return NodeFilter.FILTER_REJECT; // placeUi keeps the card clear
      if (n.contains(s.el)) return NodeFilter.FILTER_SKIP; // the panel itself or an ancestor of it
      const inside = s.el.contains(n);
      if (inside && n.querySelector(CONTENT)) return NodeFilter.FILTER_SKIP; // conversation structure
      const positioned = inside && (inOverlay.has(n.parentElement) || POSITIONED.test(getComputedStyle(n).position));
      if (positioned) inOverlay.add(n);
      const r = n.getBoundingClientRect();
      // Something covering the whole area is a backdrop behind the content, not on top of it.
      if (!meets(r) || covers(r) || (inside ? !positioned : n.querySelector(CONTENT))) return NodeFilter.FILTER_SKIP;
      s.hidden.set(n, [n.style.getPropertyValue('visibility'), n.style.getPropertyPriority('visibility')]);
      n.style.setProperty('visibility', 'hidden', 'important');
      count++;
      return NodeFilter.FILTER_REJECT;
    }});
    while (walker.nextNode()) { /* acceptNode does the work */ }
    return count;
  }

  // Conversation images (uploads, generated images) that came into view and have
  // not been reported yet. Icons and favicons are skipped by size. Charts ChatGPT
  // draws as inline SVG are skipped too: they're in the frames already, and most
  // LLMs can't read SVG files.
  function newImages(s) {
    const b = band(s);
    const out = [];
    for (const img of s.el.querySelectorAll('img')) {
      const src = img.currentSrc || img.src;
      if (!src || s.images.has(src) || /^data:image\/svg/i.test(src) || !img.closest(CONTENT)) continue;
      const r = img.getBoundingClientRect();
      if (r.width < 48 || r.height < 48 || r.bottom <= b.y || r.top >= b.y + b.height) continue;
      s.images.add(src);
      const owner = img.closest(`${USER_PART}, ${ASSISTANT_PART}`);
      out.push({src, role: owner ? (owner.matches(USER_PART) ? 'user' : 'assistant') : null});
    }
    return out;
  }

  // IDs of the messages in view, to tell which frames show the reply that links a file.
  function messagesInView(s) {
    const b = band(s);
    const ids = new Set();
    for (const el of s.el.querySelectorAll(MESSAGE_IDS.map(name => `[${name}]`).join(', '))) {
      const r = el.getBoundingClientRect();
      if (!r.height || r.bottom <= b.y || r.top >= b.y + b.height) continue;
      for (const name of MESSAGE_IDS) for (const id of el.getAttribute(name)?.match(UUID) || []) ids.add(id.toLowerCase());
    }
    return [...ids];
  }

  // While capturing, keep the progress card out of the cropped area: in the margin
  // right of the column if there's room, else left of it (over the sidebar), else
  // hidden while frames are taken.
  function placeUi(s) {
    const host = document.getElementById(UI_ID);
    if (!host) return;
    const b = band(s);
    const rightRoom = innerWidth - (b.x + b.width) - 20;
    const leftRoom = b.x - 20;
    const right = rightRoom >= 220 || rightRoom >= leftRoom;
    const room = right ? rightRoom : leftRoom;
    host.style.visibility = room >= 180 ? '' : 'hidden';
    host.style.setProperty('--w', `${Math.min(290, room)}px`);
    host.style.right = right ? '12px' : 'auto';
    host.style.left = right ? 'auto' : '12px';
  }

  // Small progress card, in a shadow root so ChatGPT's CSS can't reach it.
  function showUi({text, progress = null, tone = 'run', actions = [], final = false}) {
    let host = document.getElementById(UI_ID);
    if (!host) {
      host = document.createElement('div');
      host.id = UI_ID;
      host.style.cssText = 'position:fixed;top:12px;right:12px;z-index:2147483647';
      host.attachShadow({mode: 'open'}).innerHTML = `<style>
        .card { font: 13px/1.4 system-ui, "Segoe UI", sans-serif; color: #f2f2f2; background: rgba(32,33,35,.97);
          border: 1px solid rgba(255,255,255,.14); border-radius: 12px; padding: 10px 12px; box-sizing: border-box;
          width: var(--w, 290px); box-shadow: 0 8px 24px rgba(0,0,0,.4); }
        .row { display: flex; gap: 8px; align-items: baseline; }
        .dot { width: 8px; height: 8px; border-radius: 50%; background: #3b82f6; flex: none; }
        .text { flex: 1; overflow-wrap: anywhere; }
        .bar { height: 4px; background: rgba(255,255,255,.14); border-radius: 2px; margin-top: 8px; overflow: hidden; }
        .fill { height: 100%; width: 0; background: #3b82f6; transition: width .3s; }
        .ok .dot, .ok .fill { background: #22c55e; }
        .warn .dot, .warn .fill { background: #f59e0b; }
        .error .dot, .error .fill { background: #ef4444; }
        .actions { display: flex; gap: 6px; justify-content: flex-end; margin-top: 8px; }
        .actions:not(:has(button:not([hidden]))) { display: none; }
        button { font: inherit; color: inherit; background: rgba(255,255,255,.1); border: 1px solid rgba(255,255,255,.18);
          border-radius: 6px; padding: 3px 10px; cursor: pointer; }
        button:hover { background: rgba(255,255,255,.2); }
        [hidden] { display: none !important; }
      </style>
      <div class="card"><div class="row"><span class="dot"></span><span class="text"></span></div>
        <div class="bar"><div class="fill"></div></div>
        <div class="actions"><button data-a="stop">Stop</button><button data-a="show">Show files</button><button data-a="close">Close</button></div>
      </div>`;
      host.shadowRoot.addEventListener('click', event => {
        const action = event.target.closest('button')?.dataset.a;
        if (action === 'close') host.remove();
        else if (action) chrome.runtime.sendMessage({target: 'capture-ui', action}).catch(() => {});
      });
      document.body.append(host);
    }
    const root = host.shadowRoot;
    root.querySelector('.card').className = `card ${tone}`;
    root.querySelector('.text').textContent = text;
    root.querySelector('.bar').hidden = progress === null;
    root.querySelector('.fill').style.width = `${Math.round(Math.min(1, Math.max(0, progress ?? 0)) * 100)}%`;
    for (const button of root.querySelectorAll('button')) button.hidden = !actions.includes(button.dataset.a);
    const s = globalThis[KEY];
    if (s?.el.isConnected) placeUi(s);
    else host.style.visibility = '';
    // Remove itself if the extension goes quiet, or a while after the final message.
    clearTimeout(globalThis.__chatgptViewportCaptureUiTimer);
    globalThis.__chatgptViewportCaptureUiTimer = setTimeout(() => host.remove(), final ? 20000 : 30000);
  }

  function pendingImages(s) {
    const b = band(s);
    let n = 0;
    for (const img of s.el.querySelectorAll('img')) {
      if (img.complete) continue;
      const r = img.getBoundingClientRect();
      if (r.bottom > b.y && r.top < b.y + b.height) n++;
    }
    return n;
  }

  // Top and bottom edge of each rendered turn, in CSS px from the panel's top.
  // ChatGPT renders only the turns near the screen, so key them by turn ID.
  function edges(s) {
    const top = s.el === root ? 0 : s.el.getBoundingClientRect().top + s.el.clientTop;
    const map = new Map();
    for (const t of s.el.querySelectorAll(TURN)) {
      const r = t.getBoundingClientRect();
      if (r.height) map.set(t.getAttribute('data-turn-key') || t.getAttribute('data-message-id') || t, [r.top - top, r.bottom - top]);
    }
    return map;
  }

  // How far content moved up the screen since the snapshot taken after the last
  // frame: the largest movement of any turn edge present both times. Normally that
  // equals the scroll step; more means content shifted up (late-loading or resized
  // turns) and the overlap with the last frame shrank. null when nothing to compare.
  function moved(s) {
    if (!s.snapshot) return null;
    let max = null;
    for (const [key, [a, b]] of edges(s)) {
      const prev = s.snapshot.get(key);
      if (prev) max = Math.max(max ?? -Infinity, prev[0] - a, prev[1] - b);
    }
    return max === null ? null : Math.round(max);
  }

  // Largest vertical strip (CSS px) of the visible conversation with no rendered
  // turn in it: ChatGPT mounts turns as they scroll into view, so a frame taken too
  // early can be partly blank. Small gaps between turns are ignored.
  function unrendered(s) {
    const b = band(s);
    const rendered = [...s.el.querySelectorAll(TURN)].filter(t => t.getBoundingClientRect().height > 0);
    if (!rendered.length) return Math.round(b.height);
    const turns = rendered.map(t => t.getBoundingClientRect());
    // Where turns belong. Current UI: the list element sized for every turn, rendered
    // or not (the outermost sized ancestor of a turn inside the transcript); space
    // below it is padding, e.g. when the transcript stretches in a short chat.
    // Otherwise: from the first to the last message.
    let area = null;
    if (s.transcript?.contains(rendered[0])) {
      for (let e = rendered[0].parentElement; e && e !== s.transcript; e = e.parentElement) {
        const r = e.getBoundingClientRect();
        if (r.height > 0) area = r;
      }
    }
    area ||= {top: Math.min(...turns.map(r => r.top)), bottom: Math.max(...turns.map(r => r.bottom))};
    let y = Math.max(b.y, area.top);
    const end = Math.min(b.y + b.height, area.bottom);
    let largest = 0;
    for (const r of turns.sort((p, q) => p.top - q.top)) {
      if (y >= end) break;
      if (r.bottom <= y) continue;
      if (r.top > y) largest = Math.max(largest, Math.min(r.top, end) - y);
      y = Math.max(y, r.bottom);
    }
    if (y < end) largest = Math.max(largest, end - y);
    return largest > 100 ? Math.round(largest) : 0;
  }

  function read(s) {
    const first = s.el.querySelector(TURN);
    return {top: s.el.scrollTop, height: s.el.clientHeight, total: s.el.scrollHeight, visible: band(s).height,
      // Minimized or fully covered windows are reported hidden; Edge then stops drawing
      // them, so screenshots would show stale pixels.
      pageHidden: document.visibilityState === 'hidden',
      // First rendered turn: changes when older messages load in at the top.
      first: first?.getAttribute('data-turn-key') || first?.getAttribute('data-message-id') || null};
  }

  function restore(s) {
    clearTimeout(s.timer);
    for (const [el, [v, priority]] of s.hidden) el.style.setProperty('visibility', v, priority);
    s.hidden.clear();
    // Older messages load in above during capture, so keep the same distance from the bottom.
    const top = Math.max(0, s.el.scrollHeight - (s.originalTotal - s.originalTop));
    if (s.el.isConnected) s.el.scrollTo({top, left: s.originalLeft, behavior: 'instant'});
    if (globalThis[KEY] === s) delete globalThis[KEY];
  }

  try {
    if (command === 'ui') {
      showUi(value);
      return {ok: true};
    }
    if (command === 'init') {
      if (globalThis[KEY]) restore(globalThis[KEY]);
      // The column: the transcript element (current UI) or the union of messages.
      const transcript = [...document.querySelectorAll(TRANSCRIPT)].find(shown) || null;
      const units = transcript ? [transcript] : [...document.querySelectorAll(TURN)].filter(shown);
      if (!units.length) throw new Error('Could not find the conversation on this page');
      const el = findContainer(units[0], units.at(-1));
      let left = Infinity, right = -Infinity;
      for (const m of units) {
        const r = m.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) { left = Math.min(left, r.left); right = Math.max(right, r.right); }
      }
      if (!(right > left)) throw new Error('Could not measure the conversation column');
      const s = {
        el, transcript, originalTop: el.scrollTop, originalLeft: el.scrollLeft, originalTotal: el.scrollHeight,
        left: left - COLUMN_PAD, right: right + COLUMN_PAD,
        vw: innerWidth, vh: innerHeight, cw: el.clientWidth, ch: el.clientHeight,
        snapshot: null, images: new Set(), hidden: new Map(), timer: 0,
      };
      globalThis[KEY] = s;
      s.timer = setTimeout(() => restore(s), WATCHDOG_MS);
      placeUi(s);
      return {...read(s), title: document.title, dpr: devicePixelRatio, viewportWidth: innerWidth, viewportHeight: innerHeight};
    }

    const s = globalThis[KEY];
    if (command === 'restore') {
      if (s) restore(s);
      return {restored: !!s};
    }
    if (!s) throw new Error('Capture state was lost (page reloaded or timed out)');
    if (!s.el.isConnected) throw new Error('The conversation panel was replaced during capture');
    clearTimeout(s.timer);
    s.timer = setTimeout(() => restore(s), WATCHDOG_MS);
    if (innerWidth !== s.vw || innerHeight !== s.vh || s.el.clientWidth !== s.cw || s.el.clientHeight !== s.ch) {
      throw new Error('Window or layout changed during capture');
    }
    if (command === 'scroll') s.el.scrollTo({top: value, behavior: 'instant'});
    if (command === 'up') {
      // Scroll up by `value` px as a person would. ChatGPT keeps a chat pinned to the
      // bottom until it sees the user scroll up, so first send the mouse-wheel event
      // a person's scroll makes (a script's wheel event doesn't scroll by itself).
      const b = band(s);
      const x = b.x + b.width / 2, y = b.y + b.height / 2;
      const under = document.elementFromPoint(x, y);
      (under && s.el.contains(under) ? under : s.el).dispatchEvent(new WheelEvent('wheel',
        {deltaY: -value, clientX: x, clientY: y, bubbles: true, cancelable: true, composed: true}));
      s.el.scrollBy({top: -value, behavior: 'instant'});
    }
    if (command === 'prepare') {
      placeUi(s);
      const hidden = hideOverlays(s);
      return {...read(s), crop: band(s), hidden, pendingImages: pendingImages(s), unrendered: unrendered(s),
        moved: moved(s), newImages: newImages(s), messages: messagesInView(s)};
    }
    if (command === 'read' && value === 'snapshot') s.snapshot = edges(s);
    return read(s);
  } catch (error) {
    return {error: String(error?.message || error)};
  }
}

// Also run in the tab's isolated world: get the original file behind an image in
// the conversation. First a normal request from the page (same cookies as ChatGPT
// itself; works for images on chatgpt.com), then a copy of the already-loaded image
// (works unless the image is from another site that disallows it). Returns
// {dataUrl, type, via} or {error}.
export async function pageFetchImage(src) {
  const asDataUrl = blob => new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
  let fetchError;
  try {
    const response = await fetch(src, {credentials: 'include'});
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const blob = await response.blob();
    if (!blob.type.startsWith('image/')) throw new Error(`not an image (${blob.type || 'unknown type'})`);
    return {dataUrl: await asDataUrl(blob), type: blob.type, via: 'download'};
  } catch (error) {
    fetchError = String(error?.message || error);
  }
  try {
    const img = [...document.images].find(i => (i.currentSrc || i.src) === src && i.complete && i.naturalWidth);
    if (!img) throw new Error('image is no longer on the page');
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    canvas.getContext('2d').drawImage(img, 0, 0);
    return {dataUrl: canvas.toDataURL('image/png'), type: 'image/png', via: 'copy of displayed image'};
  } catch (error) {
    return {error: `download failed (${fetchError}); copy failed (${error?.message || error})`};
  }
}
