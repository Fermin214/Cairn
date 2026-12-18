import { clipTime } from './i18n.ts';

export function connectClip(element: HTMLElement) {
  const video = element.querySelector('video')!;
  const button = element.querySelector<HTMLButtonElement>('.clip-play-btn')!;
  const start = element.querySelector<HTMLButtonElement>('.clip-start')!;
  const mute = element.querySelector<HTMLButtonElement>('.clip-mute-btn')!;
  const range = element.querySelector<HTMLInputElement>('.clip-range')!;
  const time = element.querySelector('.clip-time')!;
  const coarse = matchMedia('(pointer: coarse)');
  let timer: ReturnType<typeof setTimeout>;
  const hide = () => {
    if (!video.paused && !element.querySelector(':focus-visible')) element.removeAttribute('data-controls-visible');
  };
  const show = () => {
    element.setAttribute('data-controls-visible', '');
    clearTimeout(timer);
    if (!video.paused) timer = setTimeout(hide, coarse.matches ? 2500 : 1500);
  };
  const syncTime = () => {
    const duration = Number.isFinite(video.duration) ? video.duration : Number(range.max);
    range.max = String(duration);
    range.value = String(video.currentTime);
    range.style.setProperty('--clip-progress', `${duration ? video.currentTime / duration * 100 : 0}%`);
    time.textContent = `${clipTime(video.currentTime)} / ${clipTime(duration)}`;
    start.querySelector('.clip-duration')!.textContent = clipTime(duration);
  };
  const syncButton = () => {
    element.toggleAttribute('data-playing', !video.paused);
    button.setAttribute('aria-label', video.paused ? button.dataset.play! : button.dataset.pause!);
    if (!video.paused) element.setAttribute('data-started', '');
    show();
  };
  const syncMute = () => {
    element.toggleAttribute('data-muted', video.muted);
    mute.setAttribute('aria-label', video.muted ? mute.dataset.unmute! : mute.dataset.mute!);
  };
  const toggle = () => { if (video.paused) void video.play().catch(syncButton); else video.pause(); };
  button.addEventListener('click', toggle);
  start.addEventListener('click', toggle);
  mute.addEventListener('click', () => { video.muted = !video.muted; show(); });
  video.addEventListener('click', () => {
    if (video.paused || !coarse.matches) toggle();
    else if (element.hasAttribute('data-controls-visible')) hide();
    else show();
  });
  element.addEventListener('pointermove', event => { if (event.pointerType === 'mouse') show(); });
  element.addEventListener('pointerleave', event => { if (event.pointerType === 'mouse') hide(); });
  element.addEventListener('focusin', show);
  element.addEventListener('focusout', show);
  video.addEventListener('loadedmetadata', syncTime);
  video.addEventListener('timeupdate', syncTime);
  video.addEventListener('play', syncButton);
  video.addEventListener('pause', syncButton);
  video.addEventListener('volumechange', syncMute);
  range.addEventListener('input', () => { video.currentTime = range.valueAsNumber; show(); });
  syncTime();
  syncMute();
  video.controls = false;
}
