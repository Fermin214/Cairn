import { useEffect, useState } from 'react';
import type { DependencyChoice, PublicationReceipt, PublishChange, PublishDependency, PublishOptions } from '../../contracts.ts';
import { api } from '../api.ts';
import { useStudio } from '../context.ts';
import { Button, Modal, Select, TextField } from './ui.tsx';

type Account = { id: string; name: string };
type Plan = { last?: PublicationReceipt; replace?: boolean; changes: PublishChange[] };
type Candidate = { dependencyImpacts?: string[]; onlineVersion?: string; id: string; url: string; preview: string; changes: PublishChange[]; addedRoutes: string[]; removedRoutes: string[]; media: string[]; r2?: { uploads: unknown[] }; omittedNowLinks: { nowId: string; postId: string }[] };
const key = ({ kind, id, part }: PublishChange) => `${kind}/${id}/${part ?? ''}`;
const labels = { add: '新增', update: '更新', remove: '撤下' };
const parts = { zh: '中文', en: '英文', shared: '共用信息' };
const changeName = (change: PublishChange) => `${labels[change.action]} ${change.label}${change.part ? `（${parts[change.part]}）` : ''}`;

function PublishDialog({ promote, articles, close, finish, beforePublish }: { promote: PublishOptions['promote']; articles?: string[]; close(): void; finish(accessible?: boolean): Promise<void>; beforePublish?(): Promise<boolean> }) {
  const { overview, flushEdits } = useStudio();
  const last = overview?.publication?.last;
  const [worker, setWorker] = useState(last?.worker ?? 'cairn');
  const [accountId, setAccountId] = useState(last?.accountId ?? '');
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [plan, setPlan] = useState<Plan>();
  const [selected, setSelected] = useState<string[]>([]);
  const [full, setFull] = useState(false);
  const [candidate, setCandidate] = useState<Candidate>();
  const [dependencies, setDependencies] = useState<PublishDependency[]>([]);
  const [resolutions, setResolutions] = useState<Record<string, DependencyChoice>>({});
  function resetDependencies() { setDependencies([]); setResolutions({}); }
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function task(work: () => Promise<void>) {
    setBusy(true); setError('');
    try { await work(); }
    catch (error) { setError((error as Error).message); }
    finally { setBusy(false); }
  }
  async function connect(login: boolean) {
    let list: Account[];
    try { list = await api<Account[]>(login ? '/cloudflare/login' : '/cloudflare/accounts', login ? 'POST' : 'GET'); }
    catch (error) { if (login) throw error; return; }
    setAccounts(list);
    setAccountId(current => list.find(account => account.id === current)?.id ?? (list.length === 1 ? list[0].id : ''));
  }
  useEffect(() => { void connect(false); }, []);
  async function review() {
    const result = await api<Plan>('/publish/plan', 'POST', { worker, accountId });
    setPlan(result); resetDependencies();
    setFull(!result.last && (!!result.replace || overview?.publication?.state !== 'new'));
    setSelected(result.changes.filter(item => !item.error && (promote ? item.kind === promote.kind && item.id === promote.key : articles ? item.kind === 'articles' && articles.includes(item.id) : !item.draft && (!!result.last || item.kind === 'site' && item.id === 'identity'))).map(key));
  }
  async function prepare() {
    if (!beforePublish && !await flushEdits()) return;
    const select = plan!.changes.filter(item => selected.includes(key(item))).map(({ kind, id, part }) => ({ kind, id, part }));
    const input = { worker, accountId, select, full, resolutions };
    const related = await api<PublishDependency[]>('/publish/dependencies', 'POST', input);
    setDependencies(related);
    if (related.some(item => !item.choices.includes(resolutions[item.id]))) return;
    setCandidate(await api('/publish/prepare', 'POST', input));
  }
  return <Modal title={candidate ? '确认发布' : plan ? '选择发布内容' : '发布到 Cloudflare'} wide className="publication-dialog" closeDisabled={busy} close={() => { if (candidate) void api(`/publish/candidate/${candidate.id}`, 'DELETE').catch(() => {}); close(); }}>
    <div className="form-stack">
      {!plan && <>
        <TextField label="Worker 名称" value={worker} onChange={setWorker} />
        {accounts.length > 1 && <label className="field"><span>Cloudflare 账号</span><select value={accountId} onChange={event => setAccountId(event.target.value)}>
          <option value="">请选择账号</option>{accounts.map(account => <option key={account.id} value={account.id}>{account.name}</option>)}
        </select></label>}
        {accounts.length === 1 && <p className="meta">{accounts[0].name}</p>}
        <div className="actions modal-actions"><Button disabled={busy} onClick={() => void task(() => connect(true))}>连接 Cloudflare</Button>
          {!accountId && <Button disabled={busy} onClick={() => void task(() => connect(false))}>读取已登录账号</Button>}
          <Button primary disabled={busy || !accountId || !worker} onClick={() => void task(review)}>查看清单</Button></div>
      </>}
      {plan && !candidate && <>
        {plan.replace && <p className="meta">此 Worker 的线上版本与本地记录不同。整站发布将替换访客看到的内容。</p>}
        {<label className="actions"><input type="checkbox" checked={full} onChange={event => { setFull(event.target.checked); resetDependencies(); }} />整站发布并建立线上基线</label>}
        <ul className="rows publish-list">{plan.changes.map(item => <li key={key(item)}><label className="publish-choice">
          <input type="checkbox" checked={(full && !item.draft) || selected.includes(key(item))} disabled={!!item.error || full && !item.draft}
            onChange={event => { const checked = event.target.checked; setSelected(current => checked ? [...current, key(item)] : current.filter(value => value !== key(item))); resetDependencies(); }} />
          <span>{changeName(item)}{item.impact && <span className="meta publish-impact">{item.impact}</span>}</span>
        </label>{item.before !== undefined && <details className="publication-diff"><summary>查看差异</summary>
          <div className="columns"><div><span className="meta">已上线</span><pre>{item.before || '空'}</pre></div>
            <div><span className="meta">本地稿</span><pre>{item.after || '空'}</pre></div></div>
        </details>}</li>)}</ul>
        {!!dependencies.length && <section className="form-stack"><h2>发布依赖</h2>{dependencies.map(item =>
          <Select key={item.id} label={item.label} value={resolutions[item.id] ?? ''} options={[[ '', '选择处置'], ...item.choices.map(choice =>
            [choice, { keep: '保留旧值', remove: '解除引用', publish: '一并发布' }[choice]] as const)]}
            onChange={choice => { if (choice) setResolutions(current => ({ ...current, [item.id]: choice as DependencyChoice })); }} />)}</section>}
        <div className="actions modal-actions"><Button disabled={busy} onClick={() => setPlan(undefined)}>返回</Button>
          <Button primary disabled={busy || (!!plan.last && !selected.length && !full) || dependencies.some(item => !item.choices.includes(resolutions[item.id]))} onClick={() => void task(prepare)}>{busy ? '正在准备…' : '生成访客版'}</Button></div>
      </>}
      {candidate && <>
        <p className="publish-address">{candidate.url}</p>
        {full && candidate.onlineVersion && <p className="meta">确认发布将替换这个 Worker 正在对外提供的整个站点。</p>}
        <ul className="rows publish-list">{candidate.changes.map((item, i) => <li key={i}>{changeName(item)}{item.impact && <span className="meta publish-impact">{item.impact}</span>}</li>)}</ul>
        {!!candidate.dependencyImpacts?.length && <ul className="rows publish-list">{candidate.dependencyImpacts.map(impact => <li key={impact}>{impact}</li>)}</ul>}
        <p className="meta">{candidate.media.length} 项媒体{candidate.r2?.uploads.length ? `，其中 ${candidate.r2.uploads.length} 项上传至 R2` : ''}</p>
        {!!candidate.omittedNowLinks.length && <p className="meta">{candidate.omittedNowLinks.length} 条近况链接指向尚未公开的文章，访客版保留文字。</p>}
        {(['removedRoutes', 'addedRoutes'] as const).map(field => !!candidate[field].length && <details key={field}>
          <summary>{field === 'removedRoutes' ? '撤下网址' : '新增网址'}（{candidate[field].length}）</summary>
          <ul className="rows publish-routes">{candidate[field].map(route => <li key={route}>{route}</li>)}</ul>
        </details>)}
        <div className="actions modal-actions"><Button disabled={busy} onClick={() => void task(async () => { await api(`/publish/candidate/${candidate.id}`, 'DELETE'); setCandidate(undefined); })}>返回</Button>
          <a className="button" href={candidate.preview} target="_blank" rel="noreferrer">打开访客版</a>
          <Button primary disabled={busy} onClick={() => void task(async () => {
            if (beforePublish ? !await beforePublish() : !await flushEdits()) return;
            const result = await api<{ access?: { ok: boolean }[] }>('/publish', 'POST', { id: candidate.id });
            await finish(result.access?.every(check => check.ok));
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
    refresh(); notify(accessible === false ? '已部署，站点网址暂未能访问。请稍后从概览打开检查。' : '已发布');
  }} /> };
}
