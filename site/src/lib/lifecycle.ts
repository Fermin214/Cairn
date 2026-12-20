import type { TransitionBeforePreparationEvent } from 'astro:transitions/client';

type PreparedImage = { image: HTMLImageElement; source: string };

let navigationGeneration = 0;
let currentBody: HTMLElement | undefined;
let retainedImages: PreparedImage[] = [];
let installed = false;
const setups = new Set<() => void | (() => void)>();
const cleanups = new Set<() => void>();
const pageViews: string[] = [];
const pendingPageViews: string[] = [];

function ready() {
  if (document.readyState !== 'loading') return Promise.resolve();
  return new Promise<void>(resolve => document.addEventListener('DOMContentLoaded', () => resolve(), { once: true }));
}

function withTimeout<T>(promise: Promise<T>, signal: AbortSignal, timeout = 800) {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => {
      const timer = setTimeout(() => reject(new Error('timed out')), timeout);
      signal.addEventListener('abort', () => {
        clearTimeout(timer);
        reject(signal.reason);
      }, { once: true });
    }),
  ]);
}

async function decodeImages(documentToPrepare: Document, signal: AbortSignal) {
  const sources = [...documentToPrepare.querySelectorAll<HTMLImageElement>('img')]
    .filter(image => !image.closest('[hidden]'))
    .slice(0, 12)
    .map(image => image.currentSrc || image.src)
    .filter(Boolean);
  retainedImages = [];
  await Promise.all(sources.map(async source => {
    const image = new Image();
    image.src = source;
    retainedImages.push({ image, source });
    try { await withTimeout(image.decode(), signal); } catch {}
  }));
}

async function prepare(event: TransitionBeforePreparationEvent) {
  const generation = ++navigationGeneration;
  const originalLoader = event.loader;
  event.loader = async () => {
    await originalLoader();
    if (generation !== navigationGeneration) return;
    const next = event.newDocument;
    next.documentElement.dataset.theme = document.documentElement.dataset.theme ?? 'light';
    next.documentElement.removeAttribute('data-header-hidden');
    const theme = next.documentElement.dataset.theme;
    const portrait = next.querySelector<HTMLElement>('.hero-portrait-wrap');
    if (portrait) {
      const raw = theme === 'dark' ? portrait.dataset.heroDark : portrait.dataset.heroLight;
      if (raw) {
        try {
          const source = JSON.parse(raw) as { src?: string; position?: string };
          const image = portrait.querySelector<HTMLImageElement>('img');
          if (image && source.src) image.src = source.src;
          if (image && source.position) image.style.objectPosition = source.position;
        } catch {}
      }
    }
    (event as TransitionBeforePreparationEvent & { viewTransition?: { skipTransition(): void } }).viewTransition?.skipTransition();
    await Promise.all([
      decodeImages(next, event.signal),
      withTimeout(document.fonts.load('400 1em "Noto Serif SC Variable"'), event.signal).catch(() => undefined),
      withTimeout(document.fonts.load('400 1em Newsreader'), event.signal).catch(() => undefined),
    ]);
  };
}

function submitView() {
  const path = location.pathname;
  if (pageViews.at(-1) === path) return;
  pageViews.push(path);
  const umami = (window as Window & { umami?: { track: (event: string) => void } }).umami;
  if (umami) {
    while (pendingPageViews.shift()) umami.track('pageview');
    umami.track('pageview');
  } else pendingPageViews.push(path);
}

export function installLifecycle() {
  if (installed) return;
  installed = true;
  document.addEventListener('cairn:umami-ready', () => {
    const umami = (window as Window & { umami?: { track: (event: string) => void } }).umami;
    if (!umami) return;
    while (pendingPageViews.shift()) umami.track('pageview');
  });
  if (document.documentElement.dataset.clientRouter === '1') {
    document.addEventListener('astro:before-preparation', event => {
      for (const cleanup of cleanups) cleanup();
      cleanups.clear();
      void prepare(event as unknown as TransitionBeforePreparationEvent);
    });
    document.addEventListener('astro:after-swap', () => {
      currentBody = document.body;
      retainedImages = [];
      for (const setup of setups) {
        const cleanup = setup();
        if (cleanup) cleanups.add(cleanup);
      }
      document.dispatchEvent(new CustomEvent('cairn:after-swap'));
      submitView();
    });
  }
  void ready().then(() => {
    currentBody = document.body;
    for (const setup of setups) {
      const cleanup = setup();
      if (cleanup) cleanups.add(cleanup);
    }
    document.dispatchEvent(new CustomEvent('cairn:after-swap'));
    submitView();
  });
}

export function registerLifecycle(setup: () => void | (() => void)) {
  setups.add(setup);
  if (currentBody) {
    const cleanup = setup();
    if (cleanup) cleanups.add(cleanup);
  }
  return () => setups.delete(setup);
}
