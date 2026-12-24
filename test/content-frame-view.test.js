import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { areaInView } from '../src/content/frame-view.js';

function frame({ entry = {}, v2 = true, width = 480, height = 360, answers = true } = {}) {
  const { window } = new JSDOM('<input id="f">', { url: 'https://sso.example.com/' });
  window.innerWidth = width;
  window.innerHeight = height;
  window.IntersectionObserverEntry = function E() {};
  if (v2) Object.defineProperty(window.IntersectionObserverEntry.prototype, 'isVisible', { get: () => false, configurable: true });
  window.IntersectionObserver = class {
    constructor(cb) { this.cb = cb; }
    observe() { if (answers) queueMicrotask(() => this.cb([{ isIntersecting: true, intersectionRatio: 1, isVisible: true, intersectionRect: { width: 300, height: 30 }, ...entry }])); }
    disconnect() {}
  };
  return window.document.getElementById('f');
}

test('a field in full view counts, with its area', async () => {
  assert.equal(await areaInView(frame()), 9000);
});

test('hidden, covered, tiny, cut off or unanswered: 0', async () => {
  for (const [why, o] of Object.entries({
    'covered or transparent': { entry: { isVisible: false } }, 'scrolled away': { entry: { isIntersecting: false } },
    'half shown': { entry: { intersectionRatio: 0.5 } }, 'tiny field': { entry: { intersectionRect: { width: 10, height: 5 } } },
    'tiny frame': { width: 20, height: 20 }, 'no answer': { answers: false },
  })) assert.equal(await areaInView(frame(o)), 0, why);
});

test('without IntersectionObserver v2 only a page of the same origin above can be checked', async () => {
  const field = frame({ v2: false });
  assert.equal(await areaInView(field), 9000, 'the top page itself');
  const view = field.ownerDocument.defaultView;
  const fake = (frameElement) => ({ IntersectionObserver: view.IntersectionObserver, IntersectionObserverEntry: view.IntersectionObserverEntry,
    innerWidth: 480, innerHeight: 360, top: view, parent: view, get frameElement() { return frameElement(); } });
  assert.equal(await areaInView(field, fake(() => null)), 0, 'another origin above');
  assert.equal(await areaInView(field, fake(() => ({ checkVisibility: () => false }))), 0, 'a hidden frame');
  assert.equal(await areaInView(field, fake(() => ({ checkVisibility: () => true }))), 9000);
});
