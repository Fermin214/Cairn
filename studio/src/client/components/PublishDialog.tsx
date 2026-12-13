import { useEffect, useRef, useState } from 'react';
import type { CloudflareAccount, CloudflareLogin, DependencyChoice, PublicationReceipt, PublishChange, PublishDependency, PublishOptions, PublishProgress } from '../../contracts.ts';
import { api, ApiError } from '../api.ts';
import { useStudio } from '../context.ts';
import { discardIncompleteDrafts, findIncompleteDraftsForPublish } from './incompleteDrafts.ts';
import type { IncompletePublishItem } from './incompleteDrafts.ts';
import { Button, Modal, Select, TextField } from './ui.tsx';

type ArticleVisibility = { bilingual: boolean; writing: boolean };
type Plan = { last?: PublicationReceipt; replace: boolean; full: boolean; initial: Pick<PublishChange, 'kind' | 'id' | 'part'>[]; changes: PublishChange[];
  articleVisibility: { working: ArticleVisibility; published: ArticleVisibility } };
type Candidate = { dependencyImpacts?: string[]; onlineVersion?: string; id: string; url: string; preview: string; changes: PublishChange[]; addedRoutes: string[]; removedRoutes: string[]; media: string[]; r2?: { uploads: unknown[] }; omittedNowLinks: { nowId: string; postId: string }[] };
const key = ({ kind, id, part }: Pick<PublishChange, 'kind' | 'id' | 'part'>) => `${kind}/${id}/${part ?? ''}`;
const labels = { add: '新增', update: '更新', remove: '撤下' };
const parts = { zh: '中文', en: '英文', shared: '共用信息' };
const changeName = (change: PublishChange) => `${labels[change.action]} ${change.label}${change.part ? `（${parts[change.part]}）` : ''}`;

const workerPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const normalizeWorkerInput = (value: string) => value.toLowerCase().replace(/\s+/g, '-');
const workersSubdomain = (url?: string) => url?.match(/^https:\/\/[^.]+\.([^.]+)\.workers\.dev(?:\/|$)/i)?.[1];
const progressPercent: Record<PublishProgress['stage'], number> = {
  uploading: 25,
  deploying: 55,
  verifying: 80,
  finalizing: 92,
  done: 100,
  failed: 100,
};

function PublishDialog({ promote, articles, close, finish, beforePublish }: { promote: PublishOptions['promote']; articles?: string[]; close(): void; finish(accessible?: boolean): Promise<void>; beforePublish?(): Promise<boolean> }) {
  const { overview, flushEdits, navigate } = useStudio();
  const [incompleteItems, setIncompleteItems] = useState<IncompletePublishItem[]>([]);
  const last = overview?.publication?.last;
  const [worker, setWorker] = useState(last?.worker ?? 'cairn');
  const [accountId, setAccountId] = useState(last?.accountId ?? '');
  const cleanWorker = worker.trim();
  const workerInvalid = !!cleanWorker && !workerPattern.test(cleanWorker);
  const subdomain = last?.accountId === accountId ? workersSubdomain(last?.url) : undefined;
  const [accounts, setAccounts] = useState<CloudflareAccount[]>([]);
  const [plan, setPlan] = useState<Plan>();
  const [selected, setSelected] = useState<string[]>([]);
  const [full, setFull] = useState(false);
  const [candidate, setCandidate] = useState<Candidate>();
  const [dependencies, setDependencies] = useState<PublishDependency[]>([]);
  const [resolutions, setResolutions] = useState<Record<string, DependencyChoice>>({});
  function resetDependencies() { setDependencies([]); setResolutions({}); }
  const finishRef = useRef(finish);
  finishRef.current = finish;
  const activeRunning = !!overview?.activePublish && !['done', 'failed'].includes(overview.activePublish.stage);
  const [busy, setBusy] = useState(false);
  const [publishing, setPublishing] = useState(activeRunning);
  const [resumedPublish, setResumedPublish] = useState(activeRunning);
  const [progress, setProgress] = useState<PublishProgress | undefined>(activeRunning ? overview?.activePublish : undefined);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!publishing) return;
    let active = true;
    const poll = () => {
      void api<PublishProgress | null>('/publish/status').then(state => {
        if (!active || !state) return;
        setProgress(state);
        if (resumedPublish && state.stage === 'done') {
          setPublishing(false);
          setResumedPublish(false);
          void finishRef.current(state.accessOk);
        } else if (resumedPublish && state.stage === 'failed') {
          setPublishing(false);
          setResumedPublish(false);
          setError(state.error || '发布失败');
        }
      }).catch(() => {});
    };
    poll();
    const timer = setInterval(poll, 900);
    return () => { active = false; clearInterval(timer); };
  }, [publishing, resumedPublish]);
  async function task(work: () => Promise<void>) {
    setBusy(true); setError('');
    try { await work(); }
    catch (error) { setError((error as Error).message); }
    finally { setBusy(false); }
  }
  const [reading, setReading] = useState(true);
  const [accountMessage, setAccountMessage] = useState('');
  const [probeFailed, setProbeFailed] = useState(false);
  const [login, setLogin] = useState<CloudflareLogin>({ state: 'idle' });
  const version = useRef(0);
  function updateAccounts(list: CloudflareAccount[]) {
    setAccounts(list);
    setAccountMessage(list.length ? '' : '没有可用的 Cloudflare 账号。');
    setAccountId(current => list.find(account => account.id === current)?.id ?? (list.length === 1 ? list[0].id : ''));
  }
  async function probe() {
    const request = ++version.current;
    setReading(true); setProbeFailed(false); setAccountMessage('');
    try {
      const list = await api<CloudflareAccount[]>('/cloudflare/accounts');
      if (request === version.current) updateAccounts(list);
    } catch (error) {
      if (request !== version.current) return;
      setAccounts([]); setAccountId('');
      setAccountMessage((error as Error).message);
      setProbeFailed(!(error instanceof ApiError && error.message === '尚未连接 Cloudflare'));
    } finally { if (request === version.current) setReading(false); }
  }
  useEffect(() => { void probe(); return () => { version.current++; }; }, []);
  async function connect(mode: 'browser' | 'device') {
    version.current++;
    setReading(false); setProbeFailed(false); setAccountMessage('');
    setAccounts([]); setAccountId(''); setLogin({ state: 'idle' });
    await task(async () => setLogin(await api('/cloudflare/login', 'POST', { mode })));
  }
  const waiting = login.state === 'waiting';
  useEffect(() => {
    if (!waiting) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const status = await api<CloudflareLogin>('/cloudflare/login');
        if (!active) return;
        setLogin(status);
        if (status.state === 'waiting') timer = setTimeout(poll, 750);
        if (status.state === 'ready') updateAccounts(status.accounts);
      } catch (error) {
        if (!active) return;
        setLogin({ state: 'idle' });
        setError((error as Error).message);
      }
    }
    timer = setTimeout(poll, 750);
    return () => { active = false; clearTimeout(timer); };
  }, [waiting, login.state === 'waiting' ? login.mode : undefined]);
  async function review() {
    if (workerInvalid || !cleanWorker) return;
    if (!await flushEdits()) return;
    const result = await api<Plan>('/publish/plan', 'POST', { worker: cleanWorker, accountId });
    const initial = new Set(result.initial.map(key));
    setPlan(result); resetDependencies();
    setFull(result.full);
    setSelected(result.changes.filter(item => !item.error && (initial.has(key(item)) ||
      (promote ? item.kind === promote.kind && item.id === promote.key : articles ? item.kind === 'articles' && articles.includes(item.id) : !!result.last && !item.draft))).map(key));
  }
  async function prepare(ignoreIncomplete = false) {
    if (!beforePublish && !await flushEdits()) return;
    const select = plan!.changes.filter(item => selected.includes(key(item))).map(({ kind, id, part }) => ({ kind, id, part }));
    if (!ignoreIncomplete && overview?.contentDirectory) {
      const pendingIncomplete = findIncompleteDraftsForPublish(overview.contentDirectory, select, full);
      if (pendingIncomplete.length) {
        setIncompleteItems(pendingIncomplete);
        return;
      }
    }
    setIncompleteItems([]);
    const input = { worker: cleanWorker, accountId, select, full, resolutions };
    const related = await api<PublishDependency[]>('/publish/dependencies', 'POST', input);
    setDependencies(related);
    if (related.some(item => !item.choices.includes(resolutions[item.id]))) return;
    setCandidate(await api('/publish/prepare', 'POST', input));
  }
  const writing = plan && (full || selected.includes('site/visibility/') ? plan.articleVisibility.working.writing : plan.articleVisibility.published.writing);
  const bilingual = plan && ((full || selected.includes('site/display/') ? plan.articleVisibility.working.bilingual : plan.articleVisibility.published.bilingual) ||
    plan.changes.some(item => item.part === 'en' && selected.includes(key(item))));
  function impacts(item: PublishChange) {
    const { zh, en } = item.imageIssues ?? {};
    return [item.impact, writing && zh?.message, writing && (bilingual || en?.chineseFallback) && en?.message].filter(Boolean).join('；');
  }
  return <Modal title={resumedPublish ? '正在发布' : candidate ? '发布前预览' : plan ? '选择发布内容' : '发布到 Cloudflare'} wide className="publication-dialog" closeDisabled={busy} close={() => { if (waiting) void api('/cloudflare/login', 'DELETE').catch(() => {}); if (candidate) void api(`/publish/candidate/${candidate.id}`, 'DELETE').catch(() => {}); close(); }}>
    <div className="form-stack">
      {resumedPublish && <div className="publish-progress" role="status">
        <span>{progress?.message ?? '正在发布到 Cloudflare…'}</span>
        <div className="publish-progress-bar">
          <div className="publish-progress-fill" style={{ width: `${progress ? progressPercent[progress.stage] : 25}%` }} />
        </div>
      </div>}
      {!resumedPublish && !plan && <>
        <TextField label="站点标识（默认网址前缀）" value={worker} onChange={next => setWorker(normalizeWorkerInput(next))} aria-invalid={workerInvalid} />
        {workerInvalid ? (
          <p className="field-error" role="alert">站点标识只能包含小写英文字母、数字和横杠 -</p>
        ) : cleanWorker && accountId && (
          <p className="publish-url-preview">
            {subdomain ? `https://${cleanWorker}.${subdomain}.workers.dev` : `https://${cleanWorker}.<你的子域>.workers.dev`}
          </p>
        )}
        {accounts.length > 1 && <Select label="Cloudflare 账号" value={accountId} onChange={setAccountId}
          options={[[ '', '请选择账号'], ...accounts.map(account => [account.id, account.name] as const)]} />}
        {accounts.length === 1 && <p className="meta">{accounts[0].name}</p>}
        {reading && <p className="meta" role="status">正在读取 Cloudflare 账号…</p>}
        {accountMessage && <p className={probeFailed ? 'field-error' : 'meta'} role={probeFailed ? 'alert' : 'status'}>{accountMessage}</p>}
        {login.state === 'waiting' && <p className="meta" role="status">{login.mode === 'browser' ? '等待在浏览器中完成授权…' : login.code ? '在 Cloudflare 输入下方设备码。' : '正在获取设备码…'}</p>}
        {login.state === 'waiting' && login.url && login.code && <div className="actions"><a className="button" href={login.url} target="_blank" rel="noreferrer">打开授权页面</a><code>{login.code}</code></div>}
        {login.state === 'failed' && <p className="field-error" role="alert">{login.message}</p>}
        <div className="actions modal-actions">
          {!waiting && <Button disabled={busy} onClick={() => void connect('browser')}>{accounts.length ? '重新连接 Cloudflare' : '连接 Cloudflare'}</Button>}
          {probeFailed && <Button disabled={busy || reading} onClick={() => void probe()}>重试读取</Button>}
          {(login.state === 'waiting' || login.state === 'failed') && login.mode === 'browser' && <Button disabled={busy} onClick={() => void connect('device')}>改用设备码</Button>}
          {waiting && <Button disabled={busy} onClick={() => void task(async () => setLogin(await api('/cloudflare/login', 'DELETE')))}>取消授权</Button>}
          <Button primary disabled={busy || waiting || reading || !accountId || !cleanWorker || workerInvalid} onClick={() => void task(review)}>查看清单</Button>
        </div>
      </>}
      {plan && !candidate && <>
        {plan.replace && <p className="meta">线上内容与本机记录不一致，本次将重新发布整站内容。</p>}
        <ul className="rows publish-list">{plan.changes.map(item => {
          const impact = impacts(item);
          return <li key={key(item)}><label className="publish-choice">
          <input type="checkbox" checked={(full && !item.draft) || selected.includes(key(item))} disabled={!!item.error || full && !item.draft}
            onChange={event => { const checked = event.target.checked; setSelected(current => checked ? [...current, key(item)] : current.filter(value => value !== key(item))); resetDependencies(); }} />
          <span>{changeName(item)}{impact && <span className="meta publish-impact">{impact}</span>}</span>
        </label>{item.before !== undefined && <details className="publication-diff"><summary>查看差异</summary>
          <div className="columns"><div><span className="meta">已上线</span><pre>{item.before || '空'}</pre></div>
            <div><span className="meta">本地稿</span><pre>{item.after || '空'}</pre></div></div>
        </details>}</li>;
        })}</ul>
        {plan.last && !plan.replace && <details className="publish-advanced">
          <summary className="meta">同步整站所有内容</summary>
          <label className="actions" style={{ marginTop: 8 }}><input type="checkbox" checked={full} onChange={event => { setFull(event.target.checked); resetDependencies(); }} />重新发布整站全部公开内容</label>
        </details>}
        {!!incompleteItems.length && <section className="form-stack" role="alert">
          <h2>发现未填完的本机输入</h2>
          <ul className="rows">{incompleteItems.map(item => <li key={item.label} className="split">
            <span>{item.label}</span>
            <Button className="text-button" onClick={() => { close(); navigate(item.targetHash); }}>去补齐</Button>
          </li>)}</ul>
          <div className="actions">
            <Button disabled={busy} onClick={() => void task(async () => {
              if (overview?.contentDirectory) discardIncompleteDrafts(overview.contentDirectory, incompleteItems.map(item => item.kind));
              await prepare(true);
            })}>放弃未完成项并继续</Button>
          </div>
        </section>}
        {!!dependencies.length && <section className="form-stack"><h2>发布依赖</h2>{dependencies.map(item =>
          <Select key={item.id} label={item.label} value={resolutions[item.id] ?? ''} options={[[ '', '选择处置'], ...item.choices.map(choice =>
            [choice, { keep: '保留旧值', remove: '解除引用', publish: '一并发布' }[choice]] as const)]}
            onChange={choice => { if (choice) setResolutions(current => ({ ...current, [item.id]: choice as DependencyChoice })); }} />)}</section>}
        <div className="actions modal-actions"><Button disabled={busy} onClick={() => { setIncompleteItems([]); setPlan(undefined); }}>返回</Button>
          <Button primary disabled={busy || (!selected.length && !full) || dependencies.some(item => !item.choices.includes(resolutions[item.id]))} onClick={() => void task(() => prepare(false))}>{busy ? '正在生成…' : '生成预览'}</Button></div>
      </>}
      {candidate && <>
        <p className="publish-address">{candidate.url}</p>
        {full && candidate.onlineVersion && <p className="meta">确认发布将替换这个站点正在对外提供的整个页面。</p>}
        <ul className="rows publish-list">{candidate.changes.map((item, i) => <li key={i}>{changeName(item)}{item.impact && <span className="meta publish-impact">{item.impact}</span>}</li>)}</ul>
        {!!candidate.dependencyImpacts?.length && <ul className="rows publish-list">{candidate.dependencyImpacts.map(impact => <li key={impact}>{impact}</li>)}</ul>}
        <p className="meta">{candidate.media.length} 项媒体{candidate.r2?.uploads.length ? `，其中 ${candidate.r2.uploads.length} 项上传至 R2` : ''}</p>
        {!!candidate.omittedNowLinks.length && <p className="meta">{candidate.omittedNowLinks.length} 条近况链接指向尚未公开的文章，预览保留文字。</p>}
        {(['removedRoutes', 'addedRoutes'] as const).map(field => !!candidate[field].length && <details key={field}>
          <summary>{field === 'removedRoutes' ? '撤下网址' : '新增网址'}（{candidate[field].length}）</summary>
          <ul className="rows publish-routes">{candidate[field].map(route => <li key={route}>{route}</li>)}</ul>
        </details>)}
        {publishing && <div className="publish-progress" role="status">
          <span>{progress?.message ?? '正在准备发布…'}</span>
          <div className="publish-progress-bar">
            <div className="publish-progress-fill" style={{ width: `${progress ? progressPercent[progress.stage] : 15}%` }} />
          </div>
        </div>}
        <div className="actions modal-actions"><Button disabled={busy} onClick={() => void task(async () => { await api(`/publish/candidate/${candidate.id}`, 'DELETE'); setCandidate(undefined); })}>返回</Button>
          <a className="button" href={candidate.preview} target="_blank" rel="noreferrer">打开预览</a>
          <Button primary disabled={busy} onClick={() => void task(async () => {
            if (beforePublish ? !await beforePublish() : !await flushEdits()) return;
            setPublishing(true);
            setProgress({ id: candidate.id, worker: cleanWorker, stage: 'deploying', message: '正在发布到 Cloudflare…', startedAt: Date.now(), updatedAt: Date.now() });
            try {
              const result = await api<{ access?: { ok: boolean }[] }>('/publish', 'POST', { id: candidate.id });
              await finish(result.access?.every(check => check.ok));
            } finally {
              setPublishing(false);
            }
          })}>{busy ? '正在发布…' : '确认发布'}</Button></div>
      </>}
      {error && <p role="alert" className="field-error">{error}{error.includes('开通 workers.dev') && <> <a href="https://dash.cloudflare.com/" target="_blank" rel="noreferrer">打开 Cloudflare 控制台</a></>}</p>}
    </div>
  </Modal>;
}

export function usePublication(options: PublishOptions = {}, { beforePrepare, beforePublish, reload }: {
  beforePrepare?(): Promise<boolean>; beforePublish?(): Promise<boolean>; reload?(): Promise<void>;
} = {}) {
  const { notify, refresh } = useStudio();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  return { busy, prepare: async () => {
    setBusy(true);
    try { if (!beforePrepare || await beforePrepare()) setOpen(true); }
    catch (error) { notify((error as Error).message, true); }
    finally { setBusy(false); }
  }, dialog: open && <PublishDialog promote={options.promote} articles={options.articles} beforePublish={beforePublish} close={() => setOpen(false)} finish={async accessible => {
    setOpen(false);
    if (reload) await reload();
    refresh(); notify(accessible === false ? '已成功部署上线，边缘域名正在生效，可稍后从概览点击「访问线上站」打开。' : '已发布');
  }} /> };
}
