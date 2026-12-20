import { Trash2 } from 'lucide-react';
import type { Entry } from '../../contracts.ts';
import { useEntryAction } from './useEntryAction.ts';
import { api, entryPath } from '../api.ts';
import { upsertEntityCache, useStudio } from '../context.ts';
import { useState } from 'react';
import { Button, Check, Modal } from './ui.tsx';

export function DeleteButton({ title, remove, disabled, published, icon = false }: {
  title: string; remove(): void; disabled?: boolean; published?: boolean; icon?: boolean;
}) {
  const [open, setOpen] = useState(false);
  return <>
    <Button className={`text-button ${icon ? 'icon-button row-delete' : ''}`} aria-label={icon ? `删除${title}` : undefined} title={icon ? '删除' : undefined} disabled={disabled} onClick={() => setOpen(true)}>{icon ? <Trash2 size={17} aria-hidden="true" /> : '删除'}</Button>
    {open && <Modal title={`删除「${title}」？`} close={() => setOpen(false)} showClose={false}>
      <p className="meta">{published ? '移入回收站。下次发布时将从网站撤下。' : '移入回收站，可恢复。'}</p>
      <div className="actions modal-actions"><Button autoFocus onClick={() => setOpen(false)}>取消</Button>
        <Button onClick={() => { setOpen(false); remove(); }}>删除</Button></div>
    </Modal>}
  </>;
}

export function Publication({ status }: { status: 'draft' | 'published' }) {
  return status === 'draft' ? <span className="meta row-publication">草稿</span> : null;
}

export function DraftCheck({ value, onChange }: { value: 'draft' | 'published'; onChange(value: 'draft' | 'published'): void }) {
  return <Check label="草稿" value={value === 'draft'} onChange={checked => onChange(checked ? 'draft' : 'published')} />;
}

export function RowDraft({ entry, disabled }: { entry: Entry<'articles' | 'gallery' | 'games' | 'notes'>; disabled?: boolean }) {
  const { overview, notify, refresh } = useStudio();
  const [busy, setBusy] = useState(false);
  const draft = entry.data.status === 'draft';
  return <Button className="text-button row-draft" disabled={busy || disabled} onClick={async () => {
    setBusy(true);
    try {
      const saved = await api<Entry>(entryPath(entry.kind, entry.key, true), 'PUT', { data: { ...entry.data, status: draft ? 'published' : 'draft' }, baseRevision: entry.revision });
      upsertEntityCache(overview!.workspaceId, saved.kind, saved, notify);
      refresh('overview');
    } catch (error) { notify((error as Error).message, true); }
    finally { setBusy(false); }
  }}>{draft ? '取消草稿' : '标为草稿'}</Button>;
}

export function RowDelete({ entry, title, after }: { entry: Entry; title: string; after?(): void }) {
  const action = useEntryAction();
  return <DeleteButton icon title={title} published={entry.data !== null && 'status' in entry.data && entry.data.status === 'published'} disabled={action.busy} remove={() => void action.remove(entry, () => after?.())} />;
}
