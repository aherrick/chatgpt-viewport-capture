// What ChatGPT's own API says about the chat, which the page doesn't show reliably:
// - Its outline, read before the capture: every message, to know when the start has loaded
//   and that each one made it into a screenshot, and the full-size pictures in its replies.
// - Files the chat created, such as an index.html it built. ChatGPT's code tool writes them
//   to /mnt/data in its sandbox, and a reply links each one as sandbox:/mnt/data/<name>.
//   The page shows these as links and file cards that carry no address, so they are found
//   through the API instead, the way the page's Download button gets them.

// Runs in the tab's isolated world, serialized by chrome.scripting.executeScript: keep it
// self-contained. Reads the branch of the conversation that is shown through ChatGPT's API.
// ChatGPT's API needs the session's access token: it is read from the page's own session
// endpoint and sent only to chatgpt.com. Returns {error} if anything fails.
// - With outline: true, before the capture: what the whole chat holds. Returns {outline:
//   {ids, yours, start, last, end, pictures}, messages, via}: the IDs of all its messages in
//   order, of those you sent, of the message the chat starts with (if that's a reply, of all
//   the replies in the first turn), of its last message and of the last turn's replies; and
//   the pictures in its replies' visual blocks, each {message, src, full, title}: the reply's
//   ID, the address of the copy the page shows and that of the full-size original.
// - Otherwise, after the capture: the files the chat created. Finds every sandbox link in
//   the replies, and asks ChatGPT for a download link to each file. onlyMessages: IDs of
//   the replies to include (a partial capture), or null for all. Returns {files, messages,
//   via}; each file is {messageId, path, title, url, name, type, fileId} or {messageId,
//   path, title, error}.
export async function pageConversation(conversationId, {outline = false, onlyMessages = null} = {}) {
  const TURNS_PER_PAGE = 10;   // what the page itself asks for
  const MAX_PAGES = 1000;
  const TIMEOUT_MS = 30000;    // per request
  // [title](sandbox:/mnt/data/index.html), [title](<sandbox:/mnt/data/a b.csv>) or a bare sandbox:/mnt/data/x.zip
  const LINK = /\[((?:[^\[\]]|\[[^\]]*\])*)\]\(\s*<sandbox:([^>]+)>|\[((?:[^\[\]]|\[[^\]]*\])*)\]\(\s*sandbox:([^\s)]+)|sandbox:([^\s)<>\]"'`]+)/g;
  const cid = encodeURIComponent(conversationId);
  const message = error => String(error?.message || error);
  try {
    const session = await fetch('/api/auth/session', {credentials: 'include', signal: AbortSignal.timeout(TIMEOUT_MS)});
    const token = session.ok ? (await session.json().catch(() => null))?.accessToken : null;
    if (!token) throw new Error('Could not read your ChatGPT session (signed out?)');
    const get = async path => {
      const response = await fetch(path, {headers: {Authorization: `Bearer ${token}`}, credentials: 'include',
        signal: AbortSignal.timeout(TIMEOUT_MS)});
      const body = await response.json().catch(() => null);
      if (!response.ok) {
        const detail = typeof body?.detail === 'string' ? body.detail : body?.detail?.message;
        throw new Error(`HTTP ${response.status}${detail ? `: ${detail}` : ''}`);
      }
      return body;
    };

    // The shown branch, oldest message first. The page reads it a few turns at a time,
    // newest first; the older endpoint returns the whole tree, to walk up from the end.
    let messages, via;
    try {
      const pages = [];
      for (let before = null; ;) {
        if (pages.length >= MAX_PAGES) throw new Error('too many pages');
        const page = await get(`/backend-api/conversations/${cid}/messages?num_turns=${TURNS_PER_PAGE}` +
          `&include_has_versions=true${before ? `&before=${encodeURIComponent(before)}` : ''}`);
        if (!Array.isArray(page?.messages)) throw new Error('unexpected reply');
        pages.push(page.messages);
        const next = page.page_info?.start_cursor;
        if (!page.page_info?.has_previous_page || !next || next === before) break;
        before = next;
      }
      messages = pages.reverse().flat();
      via = 'conversations/…/messages';
    } catch (pagedError) {
      try {
        const tree = await get(`/backend-api/conversation/${cid}`);
        messages = [];
        for (let id = tree?.current_node; id && tree.mapping?.[id] && messages.length < 100000; id = tree.mapping[id].parent) {
          if (tree.mapping[id].message) messages.push(tree.mapping[id].message);
        }
        messages.reverse();
        via = `conversation/… (conversations/…/messages failed: ${message(pagedError)})`;
      } catch (error) {
        throw new Error(`Could not read the conversation: ${message(error)} (and ${message(pagedError)})`);
      }
    }

    if (outline) {
      // Messages shown in the chat: yours and ChatGPT's replies, not tool calls or hidden ones.
      const isShown = m => ['user', 'assistant'].includes(m?.author?.role) && typeof m.id === 'string' &&
        (!m.recipient || m.recipient === 'all') && !m.metadata?.is_visually_hidden_from_conversation &&
        ['text', 'multimodal_text'].includes(m.content?.content_type);
      // In turns, as on the page. Each message from you starts one, hidden ones too: those
      // start the runs of a scheduled task.
      const turns = [[]];
      for (const m of messages) {
        if (m?.author?.role === 'user' && turns.at(-1).length) turns.push([]);
        if (isShown(m)) turns.at(-1).push(m);
      }
      const shown = turns.flat();
      const ids = list => list.map(m => m.id.toLowerCase());
      const isYours = m => m.author.role === 'user';
      const hasContent = m => m.metadata?.model_dil_v2 || m.content.parts?.some(part => typeof part === 'string' ? part.trim() : part);
      // Pictures in a reply's visual blocks (cards, forms, image rows): the page shows a copy
      // at most 860 px tall, and some only once you click a tab or a list item. ChatGPT keeps
      // them all with the reply, with the full-size originals.
      const pictures = [];
      for (const m of shown) {
        for (const result of Object.values(m.metadata?.model_dil_v2?.appData?.opGenui?.componentResults || {})) {
          for (const image of Array.isArray(result?.state?.images) ? result.state.images : []) {
            const {thumbnail_url: src, content_url: full, title} = image || {};
            if (typeof src !== 'string' || !/^https:\/\/images\.openai\.com\//.test(full)) continue;
            pictures.push({message: m.id.toLowerCase(), src, full, title: typeof title === 'string' ? title : null});
          }
        }
      }
      const startsWithReply = turns.length > 1 && !isYours(turns[0][0]);
      return {outline: {ids: ids(shown), yours: ids(shown.filter(isYours)), start: ids(startsWithReply ? turns[0] : turns[0].slice(0, 1)),
        last: ids(shown.filter(hasContent).slice(-1)), end: ids(turns.at(-1).filter(m => !isYours(m) && hasContent(m))), pictures},
        messages: messages.length, via};
    }

    const links = new Map(); // `${messageId} ${path}` -> {messageId, path, title}
    for (const m of messages) {
      // Replies shown to the user: not tool calls (their recipient is the tool) or hidden messages.
      if (m?.author?.role !== 'assistant' || (m.recipient && m.recipient !== 'all')) continue;
      if (m.metadata?.is_visually_hidden_from_conversation) continue;
      if (onlyMessages && !onlyMessages.includes(m.id)) continue;
      const texts = [...(m.content?.parts || []), m.content?.text].filter(text => typeof text === 'string');
      for (const text of texts) {
        for (const [, title1, path1, title2, path2, bare] of text.matchAll(LINK)) {
          let path = (path1 ?? path2 ?? bare.replace(/[.,;:!?]+$/, '')).trim();
          try { path = decodeURIComponent(path); } catch { /* keep it as written */ }
          const key = `${m.id} ${path}`;
          if (path && !links.has(key)) links.set(key, {messageId: m.id, path, title: (title1 ?? title2 ?? '').trim() || null});
        }
      }
    }

    const files = [];
    for (const link of links.values()) {
      try {
        const got = await get(`/backend-api/conversation/${cid}/interpreter/download?download_intent=true` +
          `&message_id=${encodeURIComponent(link.messageId)}&sandbox_path=${encodeURIComponent(link.path)}`);
        if (!got?.download_url) throw new Error(got?.status && got.status !== 'success' ? `ChatGPT said "${got.status}"` : 'no download link');
        files.push({...link, url: new URL(got.download_url, location.origin).href, name: got.file_name || null,
          type: got.mime_type || null, fileId: got.metadata?.file_id || null});
      } catch (error) {
        files.push({...link, error: message(error)});
      }
    }
    return {files, messages: messages.length, via};
  } catch (error) {
    return {error: message(error)};
  }
}

// Runs in the tab's isolated world (self-contained, like pageConversation). Reads a file
// the chat created from its download link (from pageConversation; on chatgpt.com, so the
// tab can read it) and hands it over in pieces, since what a script returns has to fit
// in one extension message. index 0 downloads the file and keeps it in the tab until
// its last piece is read; index -1 drops it. Returns {size, type, dataUrl, last} or {error}.
export async function pageFileChunk(url, index, chunkBytes, timeoutMs) {
  const KEY = '__chatgptViewportCaptureFile';
  try {
    if (index < 0) {
      delete globalThis[KEY];
      return {dropped: true};
    }
    let held = globalThis[KEY];
    if (index === 0 || held?.url !== url) {
      delete globalThis[KEY];
      // With the page's cookies, as its own Download button sends them: without them,
      // Cloudflare in front of chatgpt.com may refuse the request. If ChatGPT still
      // refuses, try once more with the session's access token (sent only to chatgpt.com).
      const get = headers => fetch(url, {headers, signal: AbortSignal.timeout(timeoutMs)});
      let response = await get({});
      let retried = false;
      if ((response.status === 401 || response.status === 403) && new URL(url, location.href).origin === location.origin) {
        const session = await fetch('/api/auth/session', {signal: AbortSignal.timeout(timeoutMs)});
        const token = session.ok ? (await session.json().catch(() => null))?.accessToken : null;
        if (token) {
          response = await get({Authorization: `Bearer ${token}`});
          retried = true;
        }
      }
      if (!response.ok) {
        // Why, for the log: Cloudflare's check, or the start of ChatGPT's answer.
        const why = response.headers.get('cf-mitigated') ? 'refused by Cloudflare' :
          (await response.text().catch(() => '')).replace(/\s+/g, ' ').trim().slice(0, 160);
        throw new Error(`HTTP ${response.status}${why ? ` (${why})` : ''}${retried ? ', also with the session token' : ''}`);
      }
      held = globalThis[KEY] = {url, blob: await response.blob()};
    }
    const {blob} = held;
    const start = index * chunkBytes, end = Math.min(blob.size, start + chunkBytes);
    const dataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob.slice(start, end, 'application/octet-stream'));
    });
    const last = end >= blob.size;
    if (last) delete globalThis[KEY];
    return {size: blob.size, type: blob.type || null, dataUrl, last};
  } catch (error) {
    delete globalThis[KEY];
    return {error: String(error?.message || error)};
  }
}

// Where each file goes in the ZIP: files/ plus its path under /mnt/data, so files
// that refer to each other (index.html and style.css) still work. Other paths keep
// only their name. When replies link different versions of the same path, the newest keeps
// the name and the older ones get " (version 1)", " (version 2)"… before the extension,
// oldest first; links to the same file get the same name. Takes pageConversation's files,
// oldest reply first, and returns copies with saveAs set (not for errors).
export function fileNames(files) {
  const out = files.map(f => ({...f}));
  const groups = new Map(); // lower case name (Windows ignores case) -> versions, oldest first
  out.forEach((f, i) => {
    if (f.error || !f.url) return;
    const name = relativeName(f.path, f.name);
    const versions = groups.get(name.toLowerCase()) || [];
    groups.set(name.toLowerCase(), versions);
    const key = f.fileId || `${f.messageId} ${f.path}`;
    let version = versions.find(v => v.key === key);
    if (!version) versions.push(version = {name, key, entries: []});
    version.entries.push(i);
  });
  for (const versions of groups.values()) {
    versions.forEach((version, n) => {
      const name = n === versions.length - 1 ? version.name : withSuffix(version.name, ` (version ${n + 1})`);
      for (const i of version.entries) out[i].saveAs = name;
    });
  }
  return out;
}

function relativeName(path, fallback) {
  const inData = /^\/mnt\/data\/(.+)$/.exec(path);
  const parts = (inData ? inData[1] : path.split('/').pop()).split('/').filter(p => p && p !== '.' && p !== '..');
  if (!parts.length) parts.push(fallback || 'file');
  return 'files/' + parts.map(safeName).join('/');
}

function withSuffix(path, suffix) {
  return path.replace(/(\.[^./]*)?$/, extension => suffix + extension);
}

// A file or folder name that unzips safely on Windows (the rules of Chromium's
// IsSafePortablePathComponent): no characters Windows forbids, no ~ or invisible format
// characters, no dots or spaces at either end, no reserved device names or shortcut types.
function safeName(name) {
  let safe = name.replace(/[\p{Cc}\p{Cf}"~*:<>?\\|\uFDD0-\uFDEF\uFFFE\uFFFF]/gu, '_')
    .replace(/^[\s.]+|[\s.]+$/gu, ends => '_'.repeat(ends.length));
  if (/^(con|prn|aux|nul|com\d|lpt\d|clock\$)(\.|$)/i.test(safe)) safe = '_' + safe;
  if (/\.(lnk|local|scf|url|\{.*)$/i.test(safe)) safe += '_';
  if (safe.length > 100) {
    const extension = /\.[^.]{1,12}$/.exec(safe)?.[0] || '';
    safe = safe.slice(0, 100 - extension.length) + extension;
  }
  return safe || '_';
}
