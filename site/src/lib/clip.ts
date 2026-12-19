import { clipTime } from './i18n.ts';

export function connectClip(element: HTMLElement, inline?: HTMLVideoElement | null) {
  const video = element.querySelector('video')!;
  const button = element.querySelector<HTMLButtonElement>('.clip-play-btn')!;
  const start = element.querySelector<HTMLButtonElement>('.clip-start')!;
  const mute = element.querySelector<HTMLButtonElement>('.clip-mute-btn')!;
  const range = element.querySelector<HTMLInputElement>('.clip-range')!;
  const volume = element.querySelector<HTMLInputElement>('.clip-volume-range')!;
  const time = element.querySelector('.clip-time')!;
  const coarse = matchMedia('(pointer: coarse)');
  let timer: ReturnType<typeof setTimeout>;
  let lastVolume = Number(inline?.dataset.lastVolume) || 0.8;
  let adjusting = false;
  video.volume = inline?.volume ?? lastVolume;
  if (inline) video.muted = inline.muted;
  const hide = () => {
    if (!video.paused && !adjusting && !element.querySelector(':focus-visible, .clip-volume:hover')) element.removeAttribute('data-controls-visible');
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
    if (video.volume > 0) lastVolume = video.volume;
    video.dataset.lastVolume = String(lastVolume);
    if (!video.volume) video.muted = true;
    volume.value = String(video.muted ? 0 : video.volume);
    volume.style.setProperty('--clip-progress', `${Number(volume.value) * 100}%`);
    element.toggleAttribute('data-muted', video.muted);
    mute.setAttribute('aria-label', video.muted ? mute.dataset.unmute! : mute.dataset.mute!);
  };
  const toggle = () => { if (video.paused) void video.play().catch(syncButton); else video.pause(); };
  button.addEventListener('click', toggle);
  start.addEventListener('click', toggle);
  mute.addEventListener('click', () => {
    if (video.muted && !video.volume) video.volume = lastVolume;
    video.muted = !video.muted;
    show();
  });
  volume.addEventListener('input', () => {
    video.volume = volume.valueAsNumber;
    video.muted = !video.volume;
    show();
  });
  volume.addEventListener('pointerdown', () => { adjusting = true; show(); });
  volume.addEventListener('lostpointercapture', () => { adjusting = false; show(); });
  volume.addEventListener('pointerup', () => { adjusting = false; show(); });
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
