import { clipTime } from './i18n.ts';

export function connectClip(element: HTMLElement) {
  const video = element.querySelector('video')!;
  const button = element.querySelector<HTMLButtonElement>('.clip-play-btn')!;
  const range = element.querySelector<HTMLInputElement>('.clip-range')!;
  const time = element.querySelector('.clip-time')!;
  const syncTime = () => {
    const duration = Number.isFinite(video.duration) ? video.duration : Number(range.max);
    range.max = String(duration);
    range.value = String(video.currentTime);
    time.textContent = `${clipTime(video.currentTime)} / ${clipTime(duration)}`;
  };
  const syncButton = () => { button.textContent = video.paused ? button.dataset.play! : button.dataset.pause!; };
  const toggle = () => { if (video.paused) void video.play().catch(syncButton); else video.pause(); };
  button.addEventListener('click', toggle);
  video.addEventListener('click', toggle);
  video.addEventListener('loadedmetadata', syncTime);
  video.addEventListener('timeupdate', syncTime);
  video.addEventListener('play', syncButton);
  video.addEventListener('pause', syncButton);
  range.addEventListener('input', () => { video.currentTime = range.valueAsNumber; });
}
