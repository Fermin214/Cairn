import { useState } from 'react';
import type { PublishLogEntry } from '../../contracts.ts';
import { useData } from '../context.ts';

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
