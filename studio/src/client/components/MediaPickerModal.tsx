import { useState } from 'react';
import type { ReactNode } from 'react';
import { Film, Image } from 'lucide-react';
import type { Media } from '@cairn/shared';
import type { MediaListEntry } from '../../contracts.ts';
import { assetUrl, importMedia, mediaImportMessage, mediaUrl } from '../api.ts';
import { useData, useStudio } from '../context.ts';
import { Button, Files, Modal } from './ui.tsx';

export const mediaType = (media: Media) => media.kind === 'video' ? '视频' : media.kind === 'gif' ? '动图' : '图片';
export const imageFiles = 'image/jpeg,image/png,image/webp,image/gif,.avif';
export const mediaFiles = `${imageFiles},.mp4,.mov,.webm`;

export function MediaThumb({ media, file, alt = '' }: { media?: Media; file?: string; alt?: string }) {
  if (!media && file) return <span className="media-thumb"><img src={`${assetUrl(file)}&thumb=1`} alt={alt} loading="lazy" /></span>;
  if (!media) return <span className="media-thumb media-placeholder"><Image size={22} aria-hidden="true" /></span>;
  return <span className="media-thumb">
    <img src={`${mediaUrl(media.id)}?thumb=1`} loading="lazy" alt={alt} />
    {media.kind === 'video' && <span className="clip-indicator" aria-label="视频"><Film size={16} /></span>}
  </span>;
}

export const useMedia = () => useData<MediaListEntry[]>('/entities/media');

export function MediaMonthGrid({ entries, render, picker }: {
  entries: MediaListEntry[]; render(entry: MediaListEntry): ReactNode; picker?: boolean;
}) {
  const [limit, setLimit] = useState(80);
  const sorted = entries.toSorted((a, b) => b.updatedAt - a.updatedAt).slice(0, limit);
  const months = new Map<string, MediaListEntry[]>();
  for (const entry of sorted) {
    const date = new Date(entry.updatedAt);
    const month = `${date.getFullYear()} 年 ${date.getMonth() + 1} 月`;
    const group = months.get(month) ?? [];
    group.push(entry);
    months.set(month, group);
  }
  return <div className={picker ? 'picker-months' : undefined}>{[...months].map(([month, items]) => <section className="media-month" key={month}>
    <h2 className="meta">{month}</h2>
    <div className={picker ? 'picker-grid' : 'media-grid'}>{items.map(render)}</div>
  </section>)}{entries.length > limit && <Button onClick={() => setLimit(limit + 80)}>加载更多</Button>}</div>;
}

export function MediaPickerModal({ close, select, imagesOnly = false, multiple = false, trackUpload, videosOnly = false, noteLimit, filterFiles }: {
  close(): void; select(items: Media[]): void; imagesOnly?: boolean; multiple?: boolean;
  trackUpload?(task: Promise<boolean>): void; videosOnly?: boolean; noteLimit?: number; filterFiles?(files: File[]): File[];
}) {
  const media = useMedia();
  const { refresh } = useStudio();
  const [selected, setSelected] = useState<Media[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const filtered = media?.filter(({ data }) => imagesOnly ? data.kind !== 'video' : !videosOnly || data.kind === 'video');
  const unavailable = (item: Media) => noteLimit !== undefined && !selected.some(media => media.id === item.id) &&
    (selected.length >= noteLimit || selected.length > 0 && (item.kind === 'video' || selected.some(media => media.kind === 'video')));
  const choose = (item: Media) => {
    if (multiple) setSelected(list => list.some(media => media.id === item.id) ? list.filter(media => media.id !== item.id) : [...list, item]);
    else { select([item]); close(); }
  };
  function importFiles(files: File[]) {
    files = filterFiles?.(files) ?? files;
    if (!files.length) return;
    setBusy(true);
    setError('');
    const task = importMedia(files).then(({ imported, failed }) => {
      if (failed.length) setError(mediaImportMessage(failed));
      if (!imported.length) return false;
      select(imported.map(({ entry }) => entry.data));
      refresh();
      close();
      return true;
    }).catch(err => { setError((err as Error).message); return false; }).finally(() => setBusy(false));
    trackUpload?.(task);
  }
  return <Modal title="从媒体库选择" close={close} closeDisabled={busy} wide
    tools={<Files label={busy ? '正在上传…' : '上传文件'} accept={imagesOnly ? imageFiles : videosOnly ? '.mp4,.mov,.webm' : mediaFiles} multiple={multiple} onFiles={importFiles} disabled={busy} />}>
    {error && <p className="field-error" role="alert">{error}</p>}
    <MediaMonthGrid entries={filtered ?? []} picker render={({ data }) => <button type="button" className="picker-tile" key={data.id} aria-label={mediaType(data)}
      disabled={busy || unavailable(data)} aria-pressed={multiple ? selected.some(item => item.id === data.id) : undefined} onClick={() => choose(data)}>
      <MediaThumb media={data} />
    </button>} />
    {filtered?.length === 0 && <p className="empty">媒体库暂无{imagesOnly ? '图片' : '内容'}</p>}
    {multiple && <div className="actions modal-actions"><Button primary disabled={busy || !selected.length}
      onClick={() => { select(selected); close(); }}>插入{selected.length ? ` ${selected.length} 项` : ''}</Button></div>}
  </Modal>;
}
