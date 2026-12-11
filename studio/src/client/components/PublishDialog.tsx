import { useState } from 'react';
import type { PublicationPlan, PublishOptions } from '../../contracts.ts';
import { api, ApiError } from '../api.ts';
import { useStudio } from '../context.ts';
import { Button, Modal } from './ui.tsx';

function PublishDialog({ plan, git, busy, close, confirm }: {
  plan: PublicationPlan; git: boolean; busy: boolean; close(): void; confirm(): void;
}) {
  const { entries, draftMedia, uploadMedia, promotion } = plan;
  const media = entries.filter(item => item.kind === 'media').length;
  return <Modal title={promotion ? '发布当前作品' : '发布'} showClose={false} close={() => { if (!busy) close(); }}>
    <form onSubmit={event => { event.preventDefault(); confirm(); }}>
      {promotion && <p>将发布「{promotion}」{git ? '，并同步工作区变更。' : '。'}</p>}
      <ul className="rows publish-list">{entries.filter(item => item.kind !== 'media').map(({ kind, key, label, draft, deleted, mediaCount }) =>
        <li key={`${kind}/${key}`} className="split"><span>{deleted ? `删除 ${label}` : label}</span>
          {(draft || !!mediaCount) && <span className="meta">{draft ? '草稿' : ''}{draft && mediaCount ? ' · ' : ''}{mediaCount ? `含 ${mediaCount} 项媒体` : ''}</span>}</li>)}
        {media > 0 && <li className="split"><span>媒体库</span><span className="meta">{media} 项变更</span></li>}</ul>
      {draftMedia > 0 && <p className="meta">一并发布 {draftMedia} 项媒体{uploadMedia > 0 && `，其中 ${uploadMedia} 项上传至 R2`}</p>}
      <div className="actions modal-actions"><Button autoFocus disabled={busy} onClick={close}>取消</Button>
        <Button type="submit" primary disabled={busy}>{busy ? '正在发布…' : '确认发布'}</Button></div>
    </form>
  </Modal>;
}

export function usePublication(options: PublishOptions = {}, { beforePrepare, beforePublish, reload }: {
  beforePrepare?(): Promise<boolean>; beforePublish?(): Promise<boolean>; reload?(): Promise<void>;
} = {}) {
  const { overview, notify, refresh } = useStudio();
  const [plan, setPlan] = useState<PublicationPlan>();
  const [busy, setBusy] = useState(false);

  async function prepare() {
    setBusy(true);
    try {
      if (beforePrepare && !await beforePrepare()) return;
      const result = await api<PublicationPlan>('/publish/prepare', 'POST', options);
      if (result.entries.length) setPlan(result);
      else notify('暂无待发布变更');
    } catch (error) { notify((error as Error).message, true); }
    finally { setBusy(false); }
  }

  async function finish() {
    setPlan(undefined);
    if (reload) await reload();
    else refresh();
  }

  async function publish() {
    setBusy(true);
    try {
      if (beforePublish && !await beforePublish()) return;
      await api('/publish', 'POST', options);
      await finish();
      notify('已发布');
    } catch (error) {
      if (error instanceof ApiError && error.status === 502) {
        await finish();
        requestAnimationFrame(() => notify(error.message, true));
      } else notify((error as Error).message, true);
    } finally { setBusy(false); }
  }

  return { busy, prepare, dialog: plan && <PublishDialog plan={plan} git={!!overview?.git.enabled} busy={busy}
    close={() => setPlan(undefined)} confirm={() => { if (!busy) void publish(); }} /> };
}
