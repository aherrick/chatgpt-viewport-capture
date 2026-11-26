// This function is serialized and executed in the tab's isolated world.
// Keep it self-contained: it cannot reference imports or module variables.
export function pageCommand(command, value) {
  const key = '__localViewportCaptureState';
  const root = document.scrollingElement;
  const scrollable = el => el && el.clientHeight > 0 &&
    el.scrollHeight > el.clientHeight + 2 &&
    (el === root || /auto|scroll|overlay/.test(getComputedStyle(el).overflowY));
  const read = el => ({ top: el.scrollTop, height: el.clientHeight, total: el.scrollHeight });
  if (command === 'init') {
    // Prefer the scrollable ancestor of a conversation message over the sidebar.
    const messages = [...document.querySelectorAll('[data-message-author-role]')];
    let el = messages.at(-1) || document.querySelector('main');
    while (el && !scrollable(el)) el = el.parentElement;
    if (!el) {
      const main = document.querySelector('main');
      const candidates = [...(main ? [main, ...main.querySelectorAll('*')] : []), root]
        .filter(scrollable).sort((a, b) => b.clientHeight * b.clientWidth - a.clientHeight * a.clientWidth);
      el = candidates[0] || root;
    }
    if (!el) throw new Error('No scrolling element found');
    globalThis[key] = { el, originalTop: el.scrollTop, originalLeft: el.scrollLeft };
    el.scrollTo({top: 0, behavior: 'instant'});
    return read(el);
  }
  const state = globalThis[key];
  if (!state || !state.el.isConnected) throw new Error('Conversation container changed');
  const el = state.el;
  if (command === 'scroll') el.scrollTo({top: value, behavior: 'instant'});
  if (command === 'restore') {
    el.scrollTo({top: state.originalTop, left: state.originalLeft, behavior: 'instant'});
    delete globalThis[key];
  }
  return read(el);
}
