import { useEffect, useState } from 'react';
import { X } from 'lucide-react';
import type { Kind, PublicationPlan, PublishProgress, Pulse } from '../../contracts.ts';
import { api, switchWorkspace } from '../api.ts';
import { useStudio } from '../context.ts';
import { Publication } from '../components/EntryControls.tsx';
import { Button, Header } from '../components/ui.tsx';
import { PublishDialog } from '../components/PublishDialog.tsx';
import { PublishFailureDetails, PublishProgressBar } from '../components/PublishLog.tsx';
import { WorkspaceDialog } from '../components/WorkspaceDialog.tsx';
import { PendingChanges } from '../components/PendingChanges.tsx';

const kinds: Record<Kind, string> = {
  articles: '文章', gallery: '影集', games: '游戏', notes: '动态', projects: '项目', media: '媒体', now: '近况', about: '关于', site: '站点',
};
const counts = ['articles', 'games', 'gallery', 'notes'] as const;
const destinations = { now: 'home?panel=card&focus=now', site: 'settings', about: 'about', projects: 'projects' } as const;
const shortDate = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric' });
const pulseCache = new Map<string, { pulse?: Pulse; loaded: boolean }>();

function editHref(kind: Kind, key: string) {
  if (kind === 'now' || kind === 'site' || kind === 'about' || kind === 'projects') return `#${destinations[kind]}`;
  return `#${kind}/${encodeURIComponent(key)}`;
}

export function OverviewView() {
  const { overview, revision, reloadWorkspace, refresh, notify, flushEdits } = useStudio();
  const [publicationOpen, setPublicationOpen] = useState(false);
  const [publicationOpening, setPublicationOpening] = useState(false);
  const [publicationPlan, setPublicationPlan] = useState<PublicationPlan>();
  const [publicationError, setPublicationError] = useState('');
  const [publicationCheck, setPublicationCheck] = useState<Promise<PublicationPlan>>();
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
  const live = overview?.publication?.last;
  const services = overview?.services;
  const issues = overview?.issues ?? [];
  const profileReady = !!overview?.profileReady;
  const hasContent = !!overview?.hasContent;
  const isEmptySite = !overview?.usingExampleContent && !live && !profileReady && !hasContent;
  const isProfileOnlyNew = !overview?.usingExampleContent && !live && profileReady && !hasContent;
  const showMetrics = !!overview && (hasContent || live || overview.usingExampleContent);
  const visibleCounts = counts.filter(kind => (overview?.counts[kind] ?? 0) > 0);
  const months = overview?.months ?? [];
  const workspaceId = overview?.workspaceId;
  const { umamiUrl, artalkUrl } = services ?? {};
  const pulseKey = `${workspaceId ?? ''}|${umamiUrl ?? ''}|${artalkUrl ?? ''}`;
  const [pulseState, setPulseState] = useState(() => ({ key: pulseKey, ...pulseCache.get(pulseKey) }));
  const { pulse, loaded } = (pulseState.key === pulseKey ? pulseState : pulseCache.get(pulseKey)) ?? {};
  useEffect(() => {
    if (!artalkUrl && !umamiUrl) return;
    let active = true;
    function update(pulse?: Pulse) {
      if (!active) return;
      const result = { pulse, loaded: true };
      pulseCache.set(pulseKey, result);
      setPulseState({ key: pulseKey, ...result });
    }
    void api<Pulse>('/overview/pulse', 'GET', undefined, false, workspaceId)
      .then(update, () => update(pulseCache.get(pulseKey)?.pulse));
    return () => { active = false; };
  }, [artalkUrl, umamiUrl, pulseKey, workspaceId, revision]);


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
              const result = await switchWorkspace({ directory: overview.contentDirectory, site: { name: '我的站点', bilingual: false } });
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
      {!overview?.usingExampleContent && <Button primary={!live || pending.length > 0 || issues.length > 0} disabled={!overview || publicationOpening}
        onPointerEnter={() => { if (overview?.publication?.target || live) void api('/publish/warm').catch(() => {}); }}
        onClick={() => {
          const target = overview?.publication?.target ?? overview?.publication?.last;
          if (!target || publishRunning) { setPublicationOpen(true); return; }
          setPublicationOpening(true);
          setPublicationPlan(undefined);
          setPublicationError('');
          const check = flushEdits().then(ok => {
            if (!ok) throw new Error('请先解决保存冲突');
            return api<PublicationPlan>('/publish/confirm', 'POST', { accountId: target.accountId, worker: target.worker });
          });
          setPublicationCheck(check);
          void Promise.race([
            check.then(value => ({ value })).catch(error => ({ error })),
            new Promise<undefined>(resolve => setTimeout(() => resolve(undefined), 80)),
          ]).then(result => {
            if (result && 'value' in result) {
              setPublicationPlan(result.value);
              setPublicationCheck(undefined);
            } else if (result && 'error' in result) {
              setPublicationError((result.error as Error).message);
              setPublicationCheck(undefined);
            }
            setPublicationOpen(true);
          }).finally(() => setPublicationOpening(false));
        }}>发布</Button>}
    </>} />
    <div className="overview">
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
        </div>
      </section>}

      {isProfileOnlyNew && <section className="paper-section form-stack">
        <h2>{overview?.siteName}</h2>
        <div className="actions">
          <a className="button" href="#home">继续设计</a>
          <a className="button" href="#articles">开始创作或导入</a>
        </div>
      </section>}

      {!overview?.usingExampleContent && !live && hasContent && !profileReady && <section className="workspace-intro split">
        <span>尚未填写个人介绍与名片</span>
        <a className="button" href="#home?panel=card&focus=greeting">完善名片</a>
      </section>}

      {publishRunning && livePublish && <PublishProgressBar progress={livePublish} />}
      {livePublish?.stage === 'failed' && <PublishFailureDetails id={livePublish.id} />}


      {showMetrics && overview && (visibleCounts.length > 0 || months.length > 0) && <div className="overview-intro">
        {visibleCounts.length > 0 && <nav className="overview-counts" aria-label="内容概数">{visibleCounts.map(kind =>
          <a key={kind} href={`#${kind}`}>{kinds[kind]} <strong>{overview.counts[kind]}</strong>
            {kind === 'articles' && overview.words > 0 && <span className="meta">{overview.words.toLocaleString('zh-CN')} 字</span>}</a>)}
        </nav>}
        {months.length > 0 && <div className="creation-rhythm" role="group" aria-label="创作节奏">
          {months.map(({ month, count }) => <span key={month} tabIndex={0} aria-label={`${month} ${count} 篇`}
            data-level={count >= 4 ? 3 : count >= 2 ? 2 : count}>
            <span className="month-tooltip" aria-hidden="true">{month} · {count} 篇</span>
          </span>)}
        </div>}
      </div>}

      {!!issues.length && <div className="paper-section health-issues" role="status"><h2>发布前需修正</h2>
        <ul>{issues.map((issue, i) => <li key={i}>{issue}</li>)}</ul></div>}

      {!publishRunning && pending.length > 0 && <section className="paper-section">
        <div className="section-head"><h2>待发布变更</h2></div>
        <PendingChanges changes={pending} />
      </section>}

      {overview && (overview.recent.length > 0 || live) && <section className="paper-section">
        <h2>最近编辑</h2>
        {overview.recent.length ? <ul className="rows">{overview.recent.map(({ kind, key, label, status, updatedAt }) =>
          <li key={`${kind}/${key}`}><a className="split overview-row recent-link" href={editHref(kind, key)}>
            <span className="recent-entry"><span className="recent-title" title={label}>{label}</span><Publication status={status} /></span><span className="row-meta"><span>{kinds[kind]}</span>
              <time dateTime={new Date(updatedAt).toISOString()}>{shortDate.format(updatedAt)}</time></span>
          </a></li>)}</ul> : <p className="meta">暂无编辑记录</p>}
      </section>}

      {overview && services && (services.umamiUrl || services.artalkUrl || services.r2DashboardUrl) && <section className="paper-section">
        <h2>站点服务</h2>
        <ul className="rows">
          {services.umamiUrl && <li className="split overview-row">
            <div><strong>Umami 统计</strong><div className="meta">{pulse?.umami ?
              `近 7 天 · ${pulse.umami.visitors} 访客 · ${pulse.umami.views} 浏览`
              : !loaded ? '\u00A0' : services.umamiMode === 'cloud' ? 'Umami Cloud' : '自建 Umami'}</div></div>
            <a className="button text-button" href={services.umamiUrl} target="_blank" rel="noreferrer">面板</a>
          </li>}
          {services.artalkUrl && <li className="overview-row">
            <div className="split"><div><strong>Artalk 评论</strong><div className="meta">{services.artalkSite}</div></div>
              <a className="button text-button" href={services.artalkUrl} target="_blank" rel="noreferrer">后台</a></div>
            {!!pulse?.comments?.length && <ul className="rows pulse-comments">{pulse.comments.map(({ nick, date, excerpt }, index) =>
              <li key={index}><div className="split meta"><span>{nick}</span><time>{date.slice(0, 10)}</time></div><p>{excerpt}</p></li>)}</ul>}
          </li>}
          {services.r2DashboardUrl && <li className="split overview-row">
            <div><strong>Cloudflare R2</strong><div className="meta">{services.r2Bucket} · 已托管 {overview.mediaSummary.r2Published} 项
              {overview.mediaSummary.r2Pending > 0 && ` · 待上传 ${overview.mediaSummary.r2Pending} 项`}</div></div>
            <a className="button text-button" href={services.r2DashboardUrl} target="_blank" rel="noreferrer">控制台</a>
          </li>}
        </ul>
      </section>}
    </div>
    {publicationOpen && <PublishDialog initialPlan={publicationPlan} initialError={publicationError} initialCheck={publicationCheck}
      close={() => { setPublicationOpen(false); setPublicationPlan(undefined); setPublicationError(''); setPublicationCheck(undefined); }} />}
    {setup && <WorkspaceDialog title="开始建你的个人站" close={() => setSetup(false)} />}
  </>;
}
