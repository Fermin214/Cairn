import { useEffect, useState } from 'react';
import { X } from 'lucide-react';
import type { Kind, PendingChange, PublishProgress, Pulse } from '../../contracts.ts';
import { api, mediaUrl } from '../api.ts';
import { useStudio } from '../context.ts';
import { Publication } from '../components/EntryControls.tsx';
import { Button, Header } from '../components/ui.tsx';
import { PublishFailureDetails } from '../components/PublishLog.tsx';
import { usePublication } from '../components/usePublication.tsx';
import { WorkspaceDialog } from '../components/WorkspaceDialog.tsx';

const kinds: Record<PendingChange['kind'], string> = {
  articles: '文章', gallery: '影集', games: '游戏', notes: '动态', projects: '项目', media: '媒体', now: '近况', about: '关于', site: '站点', file: '文件',
};
const counts = ['articles', 'games', 'gallery', 'notes'] as const;
const destinations = { now: 'home?panel=card&focus=now', site: 'settings', about: 'about', projects: 'projects' } as const;
const shortDate = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric' });

function editHref(kind: Kind, key: string) {
  if (kind === 'now' || kind === 'site' || kind === 'about' || kind === 'projects') return `#${destinations[kind]}`;
  return `#${kind}/${encodeURIComponent(key)}`;
}

export function OverviewView() {
  const { overview, revision, reloadWorkspace, refresh, notify } = useStudio();
  const publication = usePublication();
  const [setup, setSetup] = useState(false);
  const [initBusy, setInitBusy] = useState(false);
  const [showSetup, setShowSetup] = useState(() => sessionStorage.getItem('cairn-hide-example-setup') !== '1');
  const [livePublish, setLivePublish] = useState<PublishProgress | undefined>(overview?.activePublish);
  useEffect(() => { setLivePublish(overview?.activePublish); }, [overview?.activePublish]);
  const publishRunning = !!livePublish && !['done', 'failed'].includes(livePublish.stage);
  useEffect(() => {
    if (!publishRunning) return;
    let active = true;
    const timer = setInterval(() => {
      void api<PublishProgress | null>('/publish/status').then(state => {
        if (!active) return;
        setLivePublish(state ?? undefined);
        if (!state || state.stage === 'done' || state.stage === 'failed') {
          refresh();
          if (state?.stage === 'done') notify('已发布');
          else if (state?.stage === 'failed') notify(state.error || '发布失败', true);
        }
      }).catch(() => {});
    }, 1000);
    return () => { active = false; clearInterval(timer); };
  }, [publishRunning, refresh, notify]);
  const pending = overview?.pending ?? [];
  const works = pending.filter(item => item.kind !== 'media');
  const media = pending.filter(item => item.kind === 'media');
  const state = overview?.publication?.state;
  const live = overview?.publication?.last;
  const services = overview?.services;
  const issues = overview?.issues ?? [];
  const profileReady = !!overview?.profileReady;
  const hasContent = !!overview?.hasContent;
  const isEmptySite = !overview?.usingExampleContent && state === 'new' && !profileReady && !hasContent;
  const isProfileOnlyNew = !overview?.usingExampleContent && state === 'new' && profileReady && !hasContent;
  const showMetrics = !!overview && (hasContent || state === 'live' || state === 'unverified' || overview.usingExampleContent);
  const months = overview?.months ?? [];
  const activeMonthCount = months.filter(item => item.count > 0).length;
  const firstActiveMonth = months.findIndex(item => item.count > 0);
  const visibleMonths = activeMonthCount >= 2 && firstActiveMonth >= 0 ? months.slice(firstActiveMonth) : [];
  const [pulse, setPulse] = useState<Pulse>();
  useEffect(() => {
    if (!services?.artalkUrl && !services?.umamiUrl) return;
    let active = true;
    setPulse(undefined);
    void api<Pulse>('/overview/pulse').then(result => { if (active) setPulse(result); }).catch(() => {});
    return () => { active = false; };
  }, [services?.artalkUrl, services?.umamiUrl, revision]);

  function pendingRow(item: PendingChange) {
    const key = `${item.kind}/${item.key}`;
    return <li key={key} className="split">
      <div className="pending-entry">
        {item.kind === 'media' && !item.deleted && <img className="pending-media-thumb" src={`${mediaUrl(item.key)}?poster=1`} loading="lazy" alt="" />}
        <span>{item.label}</span>
      </div>
      <span className="meta">{kinds[item.kind]}{item.deleted ? ' · 删除' : item.draft ? ' · 草稿' : ''}{item.mediaCount ? ` · 含 ${item.mediaCount} 项媒体` : ''}</span>
    </li>;
  }

  if (overview?.siteMissing) {
    return <>
      <Header title="概览" />
      <section className="paper-section form-stack site-missing-card">
        <h2>这个文件夹还没有站点配置</h2>
        <p className="meta">文件夹「{overview.contentDirectory}」缺少 site.json，可以直接初始化为新站点，或重新选择已有内容文件夹。</p>
        <div className="actions">
          <Button primary disabled={initBusy} onClick={async () => {
            setInitBusy(true);
            try {
              const result = await api<{ workspaceId: string }>('/workspace/switch', 'POST', { directory: overview.contentDirectory, mode: 'empty', name: '我的站点', bilingual: true });
              await reloadWorkspace(result.workspaceId);
            } catch (error) {
              notify((error as Error).message, true);
            } finally {
              setInitBusy(false);
            }
          }}>{initBusy ? '正在初始化…' : '在此目录初始化站点'}</Button>
          <Button disabled={initBusy} onClick={() => setSetup(true)}>选择其他文件夹</Button>
        </div>
      </section>
      {setup && <WorkspaceDialog title="选择内容文件夹" close={() => setSetup(false)} />}
    </>;
  }

  return <>
    <Header title="概览" actions={<>
      {live?.url && <a className="button" href={live.url} target="_blank" rel="noreferrer">访问线上站</a>}
      {!overview?.usingExampleContent && !isEmptySite && !isProfileOnlyNew && <Button primary disabled={publication.busy}
        onClick={() => void publication.prepare()}>{state === 'new' ? '准备首发' : '发布'}</Button>}
    </>} />
    <div className="overview">
      {live?.url && !overview?.siteUrl && <p className="meta">默认地址 {live.url}</p>}
      {overview?.usingExampleContent && showSetup && <section className="workspace-intro split">
        <h2>开始建你的个人站</h2>
        <div className="actions"><Button primary onClick={() => setSetup(true)}>选择内容文件夹</Button>
          <Button className="text-button icon-button" aria-label="关闭开站提示" title="关闭"
            onClick={() => { sessionStorage.setItem('cairn-hide-example-setup', '1'); setShowSetup(false); }}><X size={17} aria-hidden="true" /></Button></div>
      </section>}

      {isEmptySite && <section className="paper-section form-stack">
        <h2>{overview?.siteName}</h2>
        <div className="actions">
          <a className="button primary" href="#home?panel=card&focus=greeting">完善名片</a>
          <a className="button" href="#articles">开始创作或导入</a>
          <Button disabled={publication.busy} onClick={() => void publication.prepare()}>准备首发</Button>
        </div>
      </section>}

      {isProfileOnlyNew && <section className="paper-section form-stack">
        <h2>{overview?.siteName}</h2>
        <div className="actions">
          <a className="button" href="#home">继续设计</a>
          <a className="button" href="#articles">开始创作或导入</a>
          <Button primary disabled={publication.busy} onClick={() => void publication.prepare()}>准备首发</Button>
        </div>
      </section>}

      {!overview?.usingExampleContent && state === 'new' && hasContent && !profileReady && <section className="workspace-intro split">
        <span>尚未填写个人介绍与名片</span>
        <a className="button" href="#home?panel=card&focus=greeting">完善名片</a>
      </section>}

      {publishRunning && livePublish && <section className="publish-progress" role="status">
        <span>{livePublish.message}</span>
        <div className="publish-progress-bar">
          <div className="publish-progress-fill" style={{ width: `${({ uploading: 25, deploying: 55, verifying: 80, finalizing: 92, done: 100, failed: 100 })[livePublish.stage]}%` }} />
        </div>
      </section>}
      {livePublish?.stage === 'failed' && <PublishFailureDetails id={livePublish.id} />}

      {!overview?.usingExampleContent && state === 'unverified' && !publishRunning && <p className="meta">待核对线上版本</p>}

      {showMetrics && overview && <div className="overview-intro">
        <nav className="overview-counts" aria-label="内容概数">{counts.map(kind =>
          <a key={kind} href={`#${kind}`}>{kinds[kind]} <strong>{overview.counts[kind]}</strong>
            {kind === 'articles' && overview.words > 0 && <span className="meta">{overview.words.toLocaleString('zh-CN')} 字</span>}</a>)}
          {overview.bilingual && overview.missingEnglish > 0 && <a href="#articles/:missing">待补英文 <strong>{overview.missingEnglish}</strong> 篇</a>}
        </nav>
        {visibleMonths.length >= 2 && <div className="creation-rhythm" role="group" aria-label="创作节奏">
          {visibleMonths.map(({ month, count }) => <span key={month} tabIndex={0} aria-label={`${month} ${count} 篇`}
            data-level={count >= 4 ? 3 : count >= 2 ? 2 : count}>
            <span className="month-tooltip" aria-hidden="true">{month} · {count} 篇</span>
          </span>)}
        </div>}
      </div>}

      {!!issues.length && <div className="paper-section health-issues" role="status"><h2>发布前需修正</h2>
        <ul>{issues.map((issue, i) => <li key={i}>{issue}</li>)}</ul></div>}

      {pending.length > 0 && <section className="paper-section">
        <div className="section-head"><h2>待发布变更</h2></div>
        {works.length > 0 && <ul className="rows pending-list">{works.map(pendingRow)}</ul>}
        {media.length > 0 && <details className="pending-media"><summary>媒体库 <span className="meta">{media.length} 项变更</span></summary>
          <ul className="rows pending-list">{media.map(pendingRow)}</ul></details>}
      </section>}

      {overview && (overview.recent.length > 0 || state === 'live') && <section className="paper-section">
        <h2>最近编辑</h2>
        {overview.recent.length ? <ul className="rows">{overview.recent.map(({ kind, key, label, status, updatedAt }) =>
          <li key={`${kind}/${key}`}><a className="split overview-row recent-link" href={editHref(kind, key)}>
            <span>{label}</span><span className="row-meta"><span>{kinds[kind]}</span><Publication status={status} />
              <time dateTime={new Date(updatedAt).toISOString()}>{shortDate.format(updatedAt)}</time></span>
          </a></li>)}</ul> : <p className="meta">暂无编辑记录</p>}
      </section>}

      {overview && services && (services.umamiUrl || services.artalkUrl || services.r2DashboardUrl) && <section className="paper-section">
        <h2>站点服务</h2>
        <ul className="rows">
          {services.umamiUrl && <li className="split overview-row">
            <div><strong>Umami 统计</strong><div className="meta">{pulse?.umami ?
              `近 7 天 · ${pulse.umami.visitors} 访客 · ${pulse.umami.views} 浏览`
              : services.umamiMode === 'cloud' ? 'Umami Cloud' : '自建 Umami'}</div></div>
            <a className="button" href={services.umamiUrl} target="_blank" rel="noreferrer">面板</a>
          </li>}
          {services.artalkUrl && <li className="overview-row">
            <div className="split"><div><strong>Artalk 评论</strong><div className="meta">{services.artalkSite}</div></div>
              <a className="button" href={services.artalkUrl} target="_blank" rel="noreferrer">后台</a></div>
            {!!pulse?.comments?.length && <ul className="rows pulse-comments">{pulse.comments.map(({ nick, date, excerpt }, index) =>
              <li key={index}><div className="split meta"><span>{nick}</span><time>{date.slice(0, 10)}</time></div><p>{excerpt}</p></li>)}</ul>}
          </li>}
          {services.r2DashboardUrl && <li className="split overview-row">
            <div><strong>Cloudflare R2</strong><div className="meta">{services.r2Bucket} · 已托管 {overview.mediaSummary.r2Published} 项 · 待上传 {overview.mediaSummary.r2Pending} 项</div></div>
            <a className="button" href={services.r2DashboardUrl} target="_blank" rel="noreferrer">控制台</a>
          </li>}
        </ul>
      </section>}
    </div>
    {publication.dialog}
    {setup && <WorkspaceDialog title="开始建你的个人站" close={() => setSetup(false)} />}
  </>;
}
