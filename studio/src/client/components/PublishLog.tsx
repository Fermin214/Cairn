import { useState } from 'react';
import type { PublishLogEntry, PublishProgress } from '../../contracts.ts';
import { useData } from '../context.ts';

const progressPercent: Record<PublishProgress['stage'], number> = { uploading: 25, deploying: 55, verifying: 80, finalizing: 92, done: 100, failed: 100 };

export function PublishProgressBar({ progress }: { progress?: PublishProgress }) {
  return <div className="publish-progress" role="status">
    <span>{progress?.message ?? '正在核对发布目标…'}</span>
    <div className="publish-progress-bar">
      <div className="publish-progress-fill" style={{ width: `${progress ? progressPercent[progress.stage] : 15}%` }} />
    </div>
  </div>;
}

const stageLabels: Record<PublishLogEntry['stage'], string> = {
  preparing: '检查发布内容', uploading: '上传媒体', deploying: '部署', verifying: '确认版本',
  finalizing: '保存回执', done: '完成', failed: '发布失败', probe: '公网探测',
};

function PublishLog({ id }: { id: string }) {
  const entries = useData<PublishLogEntry[]>(`/publish/log/${id}`);
  return entries?.length ? <ul className="rows">
    {entries.map((entry, index) => <li key={index}>
      <time dateTime={entry.at}>{new Date(entry.at).toLocaleTimeString('zh-CN')}</time>{' '}
      {stageLabels[entry.stage]}{entry.route && ` ${entry.route}`} · {entry.elapsedMs} ms
      {entry.status && ` · HTTP ${entry.status}`}{entry.code && ` · ${entry.code}`}{entry.error && ` · ${entry.error}`}
    </li>)}
  </ul> : <p className="meta">{entries ? '暂无记录' : '正在读取…'}</p>;
}

export function PublishFailureDetails({ id }: { id: string }) {
  const [open, setOpen] = useState(false);
  return <details className="meta" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>发布日志</summary>
    {open && <PublishLog id={id} />}
  </details>;
}
