import { useRef, useState } from 'react';
import { ImagePlus, X } from 'lucide-react';
import type { Entry } from '../../contracts.ts';
import { importSingleMedia } from '../api.ts';
import { useStudio } from '../context.ts';
import { imageFiles, MediaPickerModal, MediaThumb } from './MediaPickerModal.tsx';
import { Button } from './ui.tsx';

export function CoverFrame({ label, value, fallback, fallbackNote, onChange, media, ratio = 'landscape', trackUpload, directUpload = false, primaryText, byFile = false }: {
  label: string; value?: string; fallback?: string; fallbackNote?: string; onChange(value?: string): void; media?: Entry<'media'>[];
  ratio?: 'landscape' | 'portrait' | 'square'; trackUpload?(task: Promise<boolean>): void;
  directUpload?: boolean; primaryText?: string; byFile?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [over, setOver] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [uploadedId, setUploadedId] = useState<string>();
  const fileInput = useRef<HTMLInputElement>(null);
  const tokenRef = useRef(0);
  const { refresh, notify, overview } = useStudio();
  const workspaceRef = useRef(overview?.workspaceId);
  workspaceRef.current = overview?.workspaceId;

  const current = value ?? fallback;
  const item = media?.find(entry => (byFile ? entry.data.file : entry.data.id) === current)?.data;
  const hasLibraryImages = !!media?.some(entry => entry.data.kind !== 'video');

  function uploadFile(file: File) {
    if (!file.type.startsWith('image/') && !/\.(png|jpe?g|webp|gif)$/i.test(file.name)) {
      const msg = '请选择图片文件（JPG、PNG、WebP 或 GIF）';
      if (directUpload) setError(msg);
      else notify(msg, true);
      return;
    }
    const token = ++tokenRef.current;
    const workspaceId = overview?.workspaceId;
    setBusy(true);
    setError('');
    setUploadedId(undefined);
    const task = importSingleMedia(file).then(imported => {
      if (tokenRef.current !== token || workspaceRef.current !== workspaceId) return true;
      const selected = byFile ? imported.file : imported.id;
      setUploadedId(selected);
      onChange(selected);
      refresh();
      return true;
    }).catch(err => {
      if (tokenRef.current !== token || workspaceRef.current !== workspaceId) return false;
      const msg = (err as Error).message;
      if (directUpload) setError(msg);
      else notify(msg, true);
      return false;
    }).finally(() => {
      if (tokenRef.current === token) setBusy(false);
    });
    trackUpload?.(task);
  }

  function handleRemove() {
    tokenRef.current++;
    setBusy(false);
    setError('');
    setUploadedId(undefined);
    onChange(undefined);
  }

  const buttonLabel = primaryText || (current ? `更换${label}` : `选择${label}`);

  return <div className="field cover-field" data-ratio={ratio}>
    <span>{label}{!value && fallback && fallbackNote ? <span className="meta"> · {fallbackNote}</span> : null}</span>
    <div className="cover-frame" data-over={over || undefined} data-filled={!!current || undefined} data-busy={busy || undefined}
      onDragOver={event => { if (event.dataTransfer.types.includes('Files')) { event.preventDefault(); setOver(true); } }}
      onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOver(false); }}
      onDrop={event => {
        if (!event.dataTransfer.files.length) return;
        event.preventDefault(); event.stopPropagation(); setOver(false);
        const image = [...event.dataTransfer.files].find(file => file.type.startsWith('image/') || /\.(png|jpe?g|webp|gif)$/i.test(file.name));
        if (!image) {
          if (directUpload) setError('请选择图片文件');
          else notify('请选择图片', true);
          return;
        }
        uploadFile(image);
      }}>
      {directUpload && <input ref={fileInput} type="file" accept={imageFiles} hidden onChange={event => {
        const file = event.target.files?.[0];
        event.target.value = '';
        if (file) uploadFile(file);
      }} />}
      <button type="button" className="cover-select" aria-label={buttonLabel} title={buttonLabel} disabled={busy}
        onClick={() => directUpload ? fileInput.current?.click() : setOpen(true)}>
        {current ? <MediaThumb media={item} file={byFile ? current : undefined} /> : <span className="cover-empty-hint"><ImagePlus size={22} aria-hidden="true" />{primaryText ? <span>{primaryText}</span> : null}</span>}
        {busy && <span className="cover-status" role="status">正在上传…</span>}
        {current && !busy && <span className="cover-change">{primaryText || '更换'}</span>}
      </button>
      {value && <Button className="icon-button cover-remove" type="button" aria-label={`移除${label}`} title="移除" disabled={busy} onClick={handleRemove}><X size={17} /></Button>}
    </div>
    {directUpload && hasLibraryImages && <Button type="button" className="text-button align-start cover-library-link" disabled={busy} onClick={() => setOpen(true)}>从媒体库选择</Button>}
    {error && <div className="cover-error-row">
      <p className="field-error" role="alert">{error}</p>
      {uploadedId && <Button type="button" className="text-button" onClick={() => { setError(''); onChange(uploadedId); }}>重新应用</Button>}
    </div>}
    {open && <MediaPickerModal close={() => setOpen(false)} select={([picked]) => { if (picked) { tokenRef.current++; setError(''); onChange(byFile ? picked.file : picked.id); } }} imagesOnly trackUpload={trackUpload} />}
  </div>;
}
