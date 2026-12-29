/** Route and viewport shell; the tree instance and all simulation state stay put. */
const HISTORY_KEY = 'playoffPathsView';

export function pathsRequested(hash) {
  const value = String(hash || '').replace(/^#/, '');
  return value === 'paths' || value === 'tree-explorer'
    || new URLSearchParams(value).get('view') === 'paths';
}

export function scenarioLocation(href, { season, team, week, picks = {}, view = null, bracket = '' }) {
  const params = new URLSearchParams({ s: String(season), t: team, w: String(week) });
  const selected = Object.entries(picks).sort(([a], [b]) => a.localeCompare(b))
    .map(([id, winner]) => `${id}:${winner}`).join(',');
  if (selected) params.set('p', selected);
  if (view === 'paths' || view === 'bracket') params.set('view', view);
  if (view === 'bracket' && bracket) params.set('b', bracket);
  const url = new URL(href);
  url.hash = params.toString();
  return url.href;
}

export function selectionSignature({ team, week, picks = {} }) {
  return JSON.stringify([team, week, Object.entries(picks).sort(([a], [b]) => a.localeCompare(b))]);
}

export function createPathsViewport({ dialog, stage, tree, closeButton, getUrl,
  view = 'paths', requested = pathsRequested,
  onViewport = () => {}, onResize = () => {}, windowRef = window, documentRef = document }) {
  if (!dialog || !closeButton || (tree && !stage)) throw new Error('The simulator viewport is incomplete.');
  const placeholder = tree && documentRef.createComment('Outcome paths return here');
  let opened = false, closing = false, destroyed = false, returnFocus = null;
  let scroll = { x: 0, y: 0 }, bodyStyles = null, frame = null;
  const styleFields = ['position', 'top', 'left', 'width', 'overflow'];
  const historyState = () => windowRef.history.state && typeof windowRef.history.state === 'object'
    ? { ...windowRef.history.state } : {};
  const clearMarker = () => { const saved = historyState(); delete saved[HISTORY_KEY]; return saved; };
  const replace = (view, history = historyState()) => windowRef.history.replaceState(history, '', getUrl(view));

  function resize() {
    if (frame !== null || destroyed) return;
    frame = windowRef.requestAnimationFrame(() => { frame = null; if (!destroyed) onResize(); });
  }
  function show(trigger = null) {
    if (opened || destroyed) return;
    opened = true; closing = false;
    returnFocus = trigger || documentRef.activeElement;
    scroll = { x: windowRef.scrollX || 0, y: windowRef.scrollY || 0 };
    bodyStyles = Object.fromEntries(styleFields.map(field => [field, documentRef.body.style[field]]));
    if (tree) { tree.replaceWith(placeholder); stage.append(tree); }
    Object.assign(documentRef.body.style, { position: 'fixed', top: `${-scroll.y}px`,
      left: `${-scroll.x}px`, width: '100%', overflow: 'hidden' });
    documentRef.body.classList.add('paths-open');
    dialog.showModal();
    onViewport(true);
    closeButton.focus({ preventScroll: true });
    resize();
  }
  function hide() {
    if (!opened) return;
    opened = false; closing = false;
    if (dialog.open) dialog.close();
    placeholder?.replaceWith(tree);
    documentRef.body.classList.remove('paths-open');
    if (bodyStyles) Object.assign(documentRef.body.style, bodyStyles);
    onViewport(false);
    if (returnFocus?.isConnected) returnFocus.focus({ preventScroll: true });
    windowRef.scrollTo({ left: scroll.x, top: scroll.y, behavior: 'auto' });
    resize();
  }
  function open(trigger = null) {
    if (opened || destroyed) return;
    const returnUrl = windowRef.location.href;
    windowRef.history.pushState({ ...historyState(), [HISTORY_KEY]: { returnUrl } }, '', getUrl(view));
    show(trigger);
  }
  function close() {
    if (!opened || closing || destroyed) return;
    const marker = historyState()[HISTORY_KEY];
    if (marker?.returnUrl && windowRef.history.length > 1) {
      closing = true;
      windowRef.history.back();
    } else {
      replace(null, clearMarker());
      hide();
    }
  }
  function sync() {
    if (destroyed) return;
    if (requested(windowRef.location.hash)) {
      // Existing #paths and #tree-explorer links become shareable scenario links.
      if (['#paths', '#tree-explorer', '#bracket'].includes(windowRef.location.hash)) replace(view);
      show();
    } else if (opened) {
      // Leaving this viewport must keep the picks made inside it. They are
      // current application state, even if the previous history entry predates them.
      if (closing || windowRef.location.href === dialog.dataset.returnUrl) replace(null, clearMarker());
      hide();
    }
  }
  const cancel = event => { event.preventDefault(); close(); };
  const nativeClose = () => { if (opened && !dialog.open) close(); };
  const rememberReturn = () => { dialog.dataset.returnUrl = historyState()[HISTORY_KEY]?.returnUrl || ''; };
  const syncWithHistory = () => {
    // On browser Back, history.state has already changed; retain the route's
    // return URL while it is open so this exit can preserve updated selections.
    sync();
    if (opened) rememberReturn();
  };
  closeButton.addEventListener('click', close);
  dialog.addEventListener('cancel', cancel);
  dialog.addEventListener('close', nativeClose);
  windowRef.addEventListener('resize', resize);
  windowRef.visualViewport?.addEventListener('resize', resize);

  return {
    isOpen: () => opened,
    open(trigger) { open(trigger); if (opened) rememberReturn(); },
    close, sync: syncWithHistory, resize,
    destroy() {
      hide(); destroyed = true;
      if (frame !== null) windowRef.cancelAnimationFrame(frame);
      closeButton.removeEventListener('click', close);
      dialog.removeEventListener('cancel', cancel);
      dialog.removeEventListener('close', nativeClose);
      windowRef.removeEventListener('resize', resize);
      windowRef.visualViewport?.removeEventListener('resize', resize);
    },
  };
}
