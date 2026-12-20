import type { TransitionBeforePreparationEvent, TransitionBeforeSwapEvent } from 'astro:transitions/client';
import { prepareReturnPosition, restoreReturnPosition } from './return-position.ts';
import { defineNoteText } from './note-text.ts';

type PreparedImage = { image: HTMLImageElement; source: string };

let navigationGeneration = 0;
let currentBody: HTMLElement | undefined;
let retainedImages: PreparedImage[] = [];
let installed = false;
const setups = new Set<() => void | (() => void)>();
const cleanups = new Set<() => void>();
type PageView = { url: string; title: string; referrer: string };
const pendingPageViews: PageView[] = [];
let previousUrl = document.referrer;

function ready() {
  if (document.readyState !== 'loading') return Promise.resolve();
  return new Promise<void>(resolve => document.addEventListener('DOMContentLoaded', () => resolve(), { once: true }));
}

async function withTimeout<T>(promise: Promise<T>, signal: AbortSignal, timeout = 800) {
  signal.throwIfAborted();
  let timer: ReturnType<typeof setTimeout>;
  let abort: () => void;
  return Promise.race([promise, new Promise<T>((_, reject) => {
    timer = setTimeout(() => reject(new Error('timed out')), timeout);
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
  })]).finally(() => { clearTimeout(timer); signal.removeEventListener('abort', abort); });
}

export async function preparePage(next: Document, base: URL, signal: AbortSignal) {
  const portrait = next.querySelector<HTMLElement>('.hero-portrait-wrap');
  const hero = document.documentElement.dataset.theme === 'dark' ? portrait?.dataset.heroDark : portrait?.dataset.heroLight;
  if (hero) {
    try {
      const source = JSON.parse(hero) as { src?: string; position?: string } | null;
      const image = portrait?.querySelector<HTMLImageElement>('img');
      if (image && source?.src) image.src = source.src;
      if (image && source?.position) image.style.objectPosition = source.position;
    } catch {}
  }
  const sources = new Set([...next.querySelectorAll('img[src]:not([loading="lazy"]), video[poster]')]
    .filter(media => !media.closest('[hidden]'))
    .map(media => media.getAttribute(media.localName === 'video' ? 'poster' : 'src')!).filter(Boolean));
  const images: PreparedImage[] = [];
  const text = [...next.querySelectorAll('header, main h1, main h2, main p, main a, main button')].slice(0, 100)
    .map(node => node.textContent?.trim()).join(' ');
  const fonts = ['400 1em "Noto Serif SC Variable"', '520 1em "Noto Serif SC Variable"', '600 1em "Noto Serif SC Variable"',
    '400 1em "Newsreader Variable"', 'italic 400 1em "Newsreader Variable"', '400 1em Inter', '500 1em Inter'];
  await Promise.all([...Array.from(sources, async path => {
    const source = new URL(path, base).href;
    const image = new Image();
    image.src = source;
    images.push({ image, source });
    try { await withTimeout(image.decode(), signal); } catch {}
  }), ...fonts.map(font => withTimeout(document.fonts.load(font, text), signal).catch(() => undefined))]);
  return images;
}

export function prepareInteractions(next: Document, base: URL, signal: AbortSignal) {
  const modules = new Set([...next.querySelectorAll<HTMLScriptElement>('script[type="module"][src]')]
    .map(script => new URL(script.getAttribute('src')!, base)).filter(url => url.origin === location.origin && url.pathname.startsWith('/_astro/'))
    .map(url => url.href));
  return Promise.all([...modules].map(url => withTimeout(import(/* @vite-ignore */ url), signal).catch(() => undefined)));
}

async function prepare(event: TransitionBeforePreparationEvent) {
  const generation = ++navigationGeneration;
  const originalLoader = event.loader;
  event.loader = async () => {
    await originalLoader();
    if (generation !== navigationGeneration) return;
    const next = event.newDocument;
    prepareReturnPosition(next, event.to.pathname);
    next.documentElement.dataset.theme = document.documentElement.dataset.theme ?? 'light';
    next.documentElement.removeAttribute('data-header-hidden');
    const [images] = await Promise.all([preparePage(next, event.to, event.signal), prepareInteractions(next, event.to, event.signal)]);
    if (generation === navigationGeneration && !event.signal.aborted) retainedImages = images;
  };
}

function flushViews() {
  const umami = (window as Window & { umami?: { track: (payload: (defaults: object) => object) => void } }).umami;
  if (!umami) return;
  for (const view of pendingPageViews.splice(0)) umami.track(payload => ({ ...payload, ...view }));
}

export function leavePage() {
  for (const cleanup of cleanups) cleanup();
  cleanups.clear();
  currentBody = undefined;
}

export function enterPage() {
  if (currentBody === document.body) return;
  currentBody = document.body;
  restoreReturnPosition();
  for (const setup of setups) {
    const cleanup = setup();
    if (cleanup) cleanups.add(cleanup);
  }
  document.dispatchEvent(new CustomEvent('cairn:after-swap'));
  if (document.documentElement.dataset.clientRouter === '1' && document.documentElement.hasAttribute('data-umami')) {
    pendingPageViews.push({ url: location.href, title: document.title, referrer: previousUrl });
    previousUrl = location.href;
    flushViews();
  }
}

export function installLifecycle() {
  if (installed) return;
  installed = true;
  defineNoteText();
  document.addEventListener('load', event => {
    if (event.target instanceof HTMLScriptElement && event.target.hasAttribute('data-website-id')) flushViews();
  }, { capture: true });
  if (document.documentElement.dataset.clientRouter === '1') {
    document.addEventListener('astro:before-preparation', event => {
      void prepare(event as unknown as TransitionBeforePreparationEvent);
    });
    document.addEventListener('astro:before-swap', event => {
      const { viewTransition } = event as TransitionBeforeSwapEvent;
      void viewTransition?.ready.catch(() => {});
      viewTransition?.skipTransition();
      leavePage();
    });
    document.addEventListener('astro:after-swap', () => {
      enterPage();
      retainedImages.length = 0;
    });
  }
  void ready().then(enterPage);
}

export function registerLifecycle(setup: () => void | (() => void)) {
  setups.add(setup);
  if (currentBody) {
    const cleanup = setup();
    if (cleanup) cleanups.add(cleanup);
  }
  return () => setups.delete(setup);
}
