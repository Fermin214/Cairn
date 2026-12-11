import { useState } from 'react';
import { ImagePlus, X } from 'lucide-react';
import type { Entry } from '../../contracts.ts';
import { importSingleMedia } from '../api.ts';
import { useStudio } from '../context.ts';
import { MediaPickerModal, MediaThumb } from './MediaPickerModal.tsx';
import { Button } from './ui.tsx';

export function CoverFrame({ label, value, fallback, onChange, media, ratio = 'landscape', trackUpload }: {
  label: string; value?: string; fallback?: string; onChange(value?: string): void; media?: Entry<'media'>[];
  ratio?: 'landscape' | 'portrait' | 'square'; trackUpload?(task: Promise<boolean>): void;
}) {
  const [open, setOpen] = useState(false);
  const [over, setOver] = useState(false);
  const [busy, setBusy] = useState(false);
  const { refresh, notify } = useStudio();
  const current = value ?? fallback;
  const item = media?.find(entry => entry.data.id === current)?.data;
  return <div className="field cover-field" data-ratio={ratio}><span>{label}</span>
    <div className="cover-frame" data-over={over || undefined} data-filled={!!current || undefined}
      onDragOver={event => { if (event.dataTransfer.types.includes('Files')) { event.preventDefault(); setOver(true); } }}
      onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOver(false); }}
      onDrop={event => {
        if (!event.dataTransfer.files.length) return;
        event.preventDefault(); event.stopPropagation(); setOver(false);
        if (busy) return;
        const image = [...event.dataTransfer.files].find(file => file.type.startsWith('image/') || /\.(png|jpe?g|webp|gif)$/i.test(file.name));
        if (!image) { notify('请选择图片', true); return; }
        setBusy(true);
        const task = importSingleMedia(image).then(item => { onChange(item.id); refresh(); return true; })
          .catch(error => { notify(error.message, true); return false; }).finally(() => setBusy(false));
        trackUpload?.(task);
      }}>
      <button type="button" className="cover-select" aria-label={`选择${label}`} title={`选择${label}`} disabled={busy} onClick={() => setOpen(true)}>
        {busy ? <span role="status">正在上传…</span> : current ? <MediaThumb media={item} /> : <ImagePlus size={25} aria-hidden="true" />}
        {current && !busy && <span className="cover-change">更换</span>}
      </button>
      {value && <Button className="icon-button cover-remove" type="button" aria-label={`移除${label}`} title="移除" disabled={busy} onClick={() => onChange(undefined)}><X size={17} /></Button>}
    </div>
    {open && <MediaPickerModal close={() => setOpen(false)} select={([item]) => onChange(item?.id)} imagesOnly trackUpload={trackUpload} />}
  </div>;
}
