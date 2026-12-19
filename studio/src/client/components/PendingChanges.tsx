import type { PendingChange } from '../../contracts.ts';

const labels = { articles: '文章', gallery: '影集', games: '游戏', notes: '动态', projects: '项目', media: '媒体',
  now: '近况', about: '关于', site: '站点', file: '文件' };

export function PendingChanges({ changes }: { changes: (PendingChange & { actionLabel?: string })[] }) {
  const works = changes.filter(item => item.kind !== 'media');
  const media = changes.filter(item => item.kind === 'media');
  const missing = media.filter(item => item.deleted && !item.thumbnail).length;
  return <>
    {works.length > 0 && <ul className="rows pending-list">{works.map(item => <li className="split" key={`${item.kind}/${item.key}`}>
      <span className="pending-entry" title={item.label}>{item.label}</span>
      <span className="meta">{item.actionLabel ?? `${labels[item.kind]}${item.deleted ? ' · 撤下' : ''}`}</span>
    </li>)}</ul>}
    {media.length > 0 && <details className="pending-media"><summary>媒体库 <span className="meta">{media.length} 项变更</span></summary>
      <ul className="pending-media-grid">{media.filter(item => item.thumbnail).map(item => <li key={item.key} title={item.label} data-deleted={item.deleted || undefined}>
        <img src={item.thumbnail} loading="lazy" alt={item.label} />{item.deleted && <span className="meta">撤下</span>}
      </li>)}</ul>
      {missing > 0 && <p className="meta">另有 {missing} 项已从本机删除的媒体将撤下</p>}
    </details>}
  </>;
}
