import test from 'node:test';
import assert from 'node:assert/strict';
import { createPathsViewport, pathsRequested, scenarioLocation, selectionSignature } from '../paths-view.mjs';

function harness(initialUrl = 'https://example.test/playoffs/#s=2026&t=BUF&w=13') {
  const documentRef = { activeElement: null };
  class Element extends EventTarget {
    constructor() {
      super(); this.style = {}; this.dataset = {}; this.children = []; this.parentNode = null; this.open = false;
      const classes = new Set();
      this.classList = { add: name => classes.add(name), remove: name => classes.delete(name), contains: name => classes.has(name) };
    }
    append(node) {
      if (node.parentNode) node.parentNode.children.splice(node.parentNode.children.indexOf(node), 1);
      node.parentNode = this; this.children.push(node);
    }
    replaceWith(next) {
      const index = this.parentNode.children.indexOf(this);
      this.parentNode.children[index] = next; next.parentNode = this.parentNode; this.parentNode = null;
    }
    get isConnected() { return this === documentRef.body || Boolean(this.parentNode?.isConnected); }
    focus() { documentRef.activeElement = this; }
    showModal() { this.open = true; }
    close() { this.open = false; this.dispatchEvent(new Event('close')); }
  }
  documentRef.body = new Element(); documentRef.createComment = () => new Element();
  const home = new Element(), tree = new Element(), dialog = new Element(), stage = new Element();
  const closeButton = new Element(), trigger = new Element();
  documentRef.body.append(home); home.append(trigger); home.append(tree);
  documentRef.body.append(dialog); dialog.append(closeButton); dialog.append(stage); trigger.focus();
  documentRef.body.style.position = 'relative';
  const windowRef = new EventTarget(), frames = new Map();
  let frameId = 0, entryIndex = 0;
  const entries = [{ href: initialUrl, state: null }];
  windowRef.location = new URL(initialUrl); windowRef.scrollX = 0; windowRef.scrollY = 740;
  windowRef.visualViewport = new EventTarget();
  windowRef.requestAnimationFrame = callback => { frames.set(++frameId, callback); return frameId; };
  windowRef.cancelAnimationFrame = id => frames.delete(id);
  windowRef.scrollTo = ({ left, top }) => { windowRef.scrollX = left; windowRef.scrollY = top; };
  function navigate(index) {
    entryIndex = index; windowRef.location = new URL(entries[index].href);
    windowRef.dispatchEvent(new Event('popstate')); windowRef.dispatchEvent(new Event('hashchange'));
  }
  windowRef.history = {
    get state() { return entries[entryIndex].state; }, get length() { return entries.length; },
    pushState(state, _, href) { entries.splice(entryIndex + 1); entries.push({ state, href }); entryIndex++; windowRef.location = new URL(href); },
    replaceState(state, _, href) { entries[entryIndex] = { state, href }; windowRef.location = new URL(href); },
    back() { if (entryIndex) navigate(entryIndex - 1); },
    forward() { if (entryIndex + 1 < entries.length) navigate(entryIndex + 1); },
  };
  const selected = { season: 2026, team: 'BUF', week: 13, picks: {} }, viewportChanges = [];
  let resizeCount = 0, scenarioChanges = 0;
  const getUrl = view => scenarioLocation(windowRef.location.href, { ...selected, view });
  const view = createPathsViewport({ dialog, stage, tree, closeButton, getUrl,
    onViewport: active => viewportChanges.push(active), onResize: () => resizeCount++, windowRef, documentRef });
  const locationChanged = () => {
    view.sync();
    const params = new URLSearchParams(windowRef.location.hash.slice(1));
    if (!params.has('s')) return;
    const before = selectionSignature(selected);
    selected.team = params.get('t'); selected.week = Number(params.get('w'));
    selected.picks = Object.fromEntries((params.get('p') || '').split(',').filter(Boolean).map(entry => {
      const colon = entry.lastIndexOf(':'); return [entry.slice(0, colon), entry.slice(colon + 1)];
    }));
    if (before !== selectionSignature(selected)) scenarioChanges++;
  };
  windowRef.addEventListener('popstate', locationChanged); windowRef.addEventListener('hashchange', locationChanged);
  return { view, selected, getUrl, home, tree, dialog, stage, closeButton, trigger, documentRef, windowRef, viewportChanges,
    get scenarioChanges() { return scenarioChanges; }, get resizeCount() { return resizeCount; },
    save() { windowRef.history.replaceState(windowRef.history.state, '', getUrl(view.isOpen() ? 'paths' : null)); },
    flush() { const pending = [...frames.values()]; frames.clear(); pending.forEach(callback => callback()); },
  };
}

test('Paths links preserve the complete scenario and accept existing section aliases', () => {
  const url = scenarioLocation('https://example.test/playoffs/?source=test#simulator', {
    season: 2026, team: 'BUF', week: 13, picks: { late: 'tie', early: 'BUF' }, view: 'paths' });
  const parsed = new URL(url), params = new URLSearchParams(parsed.hash.slice(1));
  assert.equal(parsed.search, '?source=test');
  assert.equal(params.get('p'), 'early:BUF,late:tie');
  for (const hash of ['#paths', '#tree-explorer', parsed.hash]) assert.equal(pathsRequested(hash), true);
  for (const hash of ['', '#simulator', '#s=2026&t=BUF&w=13', '#view=other']) assert.equal(pathsRequested(hash), false);
  assert.equal(selectionSignature({ team: 'BUF', week: 13, picks: { a: 'BUF', b: 'tie' } }),
    selectionSignature({ team: 'BUF', week: 13, picks: { b: 'tie', a: 'BUF' } }));
});

test('opening and Back keep the same live tree, new selections, prior scroll, and focus', () => {
  const h = harness(), sampleState = { iterations: 20000, paused: true };
  h.tree.sampleState = sampleState;
  h.view.open(h.trigger); h.flush();
  assert.equal(h.tree.parentNode, h.stage);
  assert.equal(h.dialog.open, true);
  assert.equal(h.documentRef.body.style.position, 'fixed');
  assert.equal(h.documentRef.body.style.top, '-740px');
  assert.equal(h.documentRef.activeElement, h.closeButton);
  assert.equal(h.windowRef.history.length, 2);
  h.selected.picks.game1 = 'BUF'; h.selected.team = 'NE'; h.save();
  assert.equal(pathsRequested(h.windowRef.location.hash), true, 'saving a pick retains the viewport route');
  h.windowRef.scrollY = 0;
  h.closeButton.dispatchEvent(new Event('click')); h.flush();
  assert.equal(h.view.isOpen(), false);
  assert.equal(h.tree.parentNode, h.home);
  assert.equal(h.tree.sampleState, sampleState, 'the tree and its samples are never recreated');
  assert.equal(h.selected.picks.game1, 'BUF');
  assert.equal(h.selected.team, 'NE');
  assert.equal(h.scenarioChanges, 0, 'route-only history events must not restart calculations');
  assert.equal(pathsRequested(h.windowRef.location.hash), false);
  assert.equal(new URLSearchParams(h.windowRef.location.hash.slice(1)).get('p'), 'game1:BUF');
  assert.equal(h.documentRef.body.style.position, 'relative');
  assert.equal(h.windowRef.scrollY, 740);
  assert.equal(h.documentRef.activeElement, h.trigger);
  assert.deepEqual(h.viewportChanges, [true, false]);
});

test('browser Back and Forward reopen the same instance without duplicate route updates', () => {
  const h = harness();
  h.view.open(h.trigger); h.selected.picks.game2 = 'NE'; h.save();
  h.windowRef.history.back();
  assert.equal(h.selected.picks.game2, 'NE');
  h.windowRef.history.forward(); h.view.sync(); h.flush();
  assert.equal(h.dialog.open, true);
  assert.equal(h.tree.parentNode, h.stage);
  assert.equal(h.scenarioChanges, 0);
  assert.deepEqual(h.viewportChanges, [true, false, true]);
  h.view.destroy();
  assert.equal(h.tree.parentNode, h.home);
});

test('a direct Paths link closes with Escape without navigating away from the page', () => {
  const h = harness('https://example.test/playoffs/#paths');
  h.view.sync(); h.flush();
  assert.equal(h.view.isOpen(), true);
  assert.equal(new URLSearchParams(h.windowRef.location.hash.slice(1)).get('view'), 'paths');
  h.selected.picks.game3 = 'BUF'; h.save();
  const cancel = new Event('cancel', { cancelable: true });
  h.dialog.dispatchEvent(cancel); h.flush();
  assert.equal(cancel.defaultPrevented, true);
  assert.equal(h.view.isOpen(), false);
  assert.equal(h.windowRef.history.length, 1);
  assert.equal(h.selected.picks.game3, 'BUF');
  assert.equal(h.scenarioChanges, 0);
  assert.equal(pathsRequested(h.windowRef.location.hash), false);
});

test('viewport resizes repaint without replacing the tree or changing its route', () => {
  const h = harness(); h.view.open(h.trigger); h.flush();
  const href = h.windowRef.location.href;
  h.windowRef.dispatchEvent(new Event('resize'));
  h.windowRef.visualViewport.dispatchEvent(new Event('resize')); h.flush();
  assert.equal(h.resizeCount, 2, 'simultaneous viewport events coalesce into one repaint');
  assert.equal(h.windowRef.location.href, href);
  assert.equal(h.tree.parentNode, h.stage);
  assert.equal(h.scenarioChanges, 0);
});

test('a delayed native close event cannot dismiss a newly reopened Paths viewport', () => {
  const h = harness(); h.view.open(h.trigger);
  h.windowRef.history.back(); h.windowRef.history.forward();
  h.dialog.dispatchEvent(new Event('close'));
  assert.equal(h.view.isOpen(), true);
  assert.equal(h.dialog.open, true);
  h.selected.picks.game4 = 'BUF'; h.save();
  h.dialog.close();
  assert.equal(h.view.isOpen(), false);
  assert.equal(h.selected.picks.game4, 'BUF');
  assert.equal(pathsRequested(h.windowRef.location.hash), false);
});
