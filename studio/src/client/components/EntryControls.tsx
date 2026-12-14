import { Trash2 } from 'lucide-react';
import type { Entry } from '../../contracts.ts';
import { useEntryAction } from './useEntryAction.ts';
import { useState } from 'react';
import { Button, Modal, Tabs } from './ui.tsx';

export function DeleteButton({ title, remove, disabled, published, r2, icon = false }: {
  title: string; remove(): void; disabled?: boolean; published?: boolean; r2?: boolean; icon?: boolean;
}) {
  const [open, setOpen] = useState(false);
  return <>
    <Button className={`text-button ${icon ? 'icon-button row-delete' : ''}`} aria-label={icon ? `删除${title}` : undefined} title={icon ? '删除' : undefined} disabled={disabled} onClick={() => setOpen(true)}>{icon ? <Trash2 size={17} aria-hidden="true" /> : '删除'}</Button>
    {open && <Modal title={`删除「${title}」？`} close={() => setOpen(false)} showClose={false}>
      <p className="meta">{r2 ? '请先发布移除引用的改动。这会从 R2 永久删除该媒体。' : published ? '删除后无法恢复，下次发布时将从网站移除。' : '删除后无法恢复。'}</p>
      <div className="actions modal-actions"><Button autoFocus onClick={() => setOpen(false)}>取消</Button>
        <Button onClick={() => { setOpen(false); remove(); }}>{r2 ? '确认线上已移除引用并删除' : '删除'}</Button></div>
    </Modal>}
  </>;
}

export function Publication({ status }: { status: 'draft' | 'local' | 'published' }) {
  return status === 'draft' ? <span className="meta">草稿</span> : null;
}

export function PublicationSwitch({ value, onChange }: { value: 'draft' | 'published'; onChange(value: 'draft' | 'published'): void }) {
  return <Tabs label="公开状态" items={[[ 'draft', '草稿'], ['published', '公开']]} value={value} onChange={onChange} />;
}

export function RowDelete({ entry, title, after }: { entry: Entry; title: string; after?(): void }) {
  const action = useEntryAction();
  return <DeleteButton icon title={title} published={entry.data !== null && 'status' in entry.data && entry.data.status === 'published'} disabled={action.busy} remove={() => void action.remove(entry, () => after?.())} />;
}
