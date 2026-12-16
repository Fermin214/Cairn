import { SLUG_PATTERN } from '@cairn/shared/sections';
import { useEffect, useState } from 'react';
import type { CloudflareAccount, CloudflareLogin, PublicationPlan, PublishProgress, PublishTarget } from '../../contracts.ts';
import { api, ApiError } from '../api.ts';
import { useStudio } from '../context.ts';
import { PublishFailureDetails, PublishProgressBar } from './PublishLog.tsx';
import { Button, Check, Modal, Select, TextField } from './ui.tsx';

const labels = { add: '新增', update: '更新', remove: '撤下' };

export function PublishDialog({ close }: { close(): void }) {
  const { overview, refresh, notify, flushEdits } = useStudio();
  const [plan, setPlan] = useState(overview?.publication);
  const initialTarget = overview?.publication?.target ?? overview?.publication?.last;
  const [editingTarget, setEditingTarget] = useState(!initialTarget);
  const [accounts, setAccounts] = useState<CloudflareAccount[]>();
  const [accountId, setAccountId] = useState(initialTarget?.accountId ?? '');
  const [worker, setWorker] = useState(initialTarget?.worker ?? 'cairn');
  const [login, setLogin] = useState<CloudflareLogin>({ state: 'idle' });
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [checking, setChecking] = useState(true);
  const [error, setError] = useState('');
  const [progress, setProgress] = useState(overview?.activePublish);
  const [publishing, setPublishing] = useState(!!progress && !['done', 'failed'].includes(progress.stage));
  const waiting = login.state === 'waiting';
  const verification = plan?.verification;
  const verified = verification && verification.state !== 'unavailable';
  const overwrite = verification?.state === 'replace';
  const authorize = verification?.state === 'unavailable' && verification.authorize;

  function connected(items: CloudflareAccount[]) {
    setAccounts(items);
    setAccountId(previous => items.some(item => item.id === previous) ? previous : items[0]?.id ?? previous);
  }

  useEffect(() => {
    let active = true;
    const target = initialTarget && { accountId: initialTarget.accountId, worker: initialTarget.worker };
    void api<CloudflareAccount[]>('/cloudflare/accounts').then(async items => {
      if (!active) return;
      connected(items);
      if (target && items.some(item => item.id === target.accountId)) {
        const next = await api<PublicationPlan>('/publish/confirm', 'POST', target);
        if (active) setPlan(next);
      } else setEditingTarget(true);
    }).catch(cause => {
      if (!active) return;
      if (cause instanceof ApiError && (cause.status === 401 || cause.status === 403)) {
        setAccounts([]);
        setEditingTarget(true);
      }
      if (!(cause instanceof ApiError && cause.status === 401)) setError((cause as Error).message);
    }).finally(() => { if (active) setChecking(false); });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(() => {
      void api<CloudflareLogin>('/cloudflare/login').then(status => {
        setLogin(status);
        if (status.state === 'ready') connected(status.accounts);
      }).catch(cause => { setLogin({ state: 'idle' }); setError((cause as Error).message); });
    }, 750);
    return () => clearInterval(timer);
  }, [waiting]);

  useEffect(() => {
    if (!publishing) return;
    const timer = setInterval(() => {
      void api<PublishProgress | null>('/publish/status').then(status => {
        if (status) setProgress(status);
        if (status?.stage === 'done' && !busy) { refresh(); close(); }
        if (status?.stage === 'failed') setPublishing(false);
      }).catch(() => {});
    }, 750);
    return () => clearInterval(timer);
  }, [publishing, busy, refresh, close]);

  async function task(action: () => Promise<void>) {
    setBusy(true);
    setError('');
    try { await action(); }
    catch (cause) { setError((cause as Error).message); }
    finally { setBusy(false); }
  }

  async function loadPlan(target: PublishTarget) {
    const next = await api<PublicationPlan>('/publish/confirm', 'POST', target);
    setPlan(next);
    setConfirmed(false);
    setEditingTarget(false);
  }

  function publish() {
    const target = plan?.target;
    if (!target || !verified || overwrite && !confirmed) return;
    void task(async () => {
      if (!await flushEdits()) return;
      setProgress(undefined);
      setPublishing(true);
      try {
        await api('/publish', 'POST', { ...target, expectedDigest: plan.contentDigest, expectedConfirmation: verification.confirmation, confirmOverwrite: confirmed });
        refresh();
        notify('已发布');
        close();
      } catch (cause) {
        if (cause instanceof ApiError && cause.plan) {
          setPlan(cause.plan);
          setConfirmed(false);
          if (cause.plan.verification?.state !== 'unavailable') throw cause;
        } else {
          const status = await api<PublishProgress | null>('/publish/status').catch(() => undefined);
          if (status?.stage === 'failed') setProgress(status);
          throw cause;
        }
      } finally { setPublishing(false); }
    });
  }

  const authorization = <>
    {waiting && <p className="meta" role="status">等待完成 Cloudflare 授权…</p>}
    {waiting && login.url && login.code && <div className="actions">
      <a className="button" href={login.url} target="_blank" rel="noreferrer">打开授权页面</a><code>{login.code}</code>
    </div>}
    {login.state === 'failed' && <p className="field-error" role="alert">{login.message}</p>}
    <div className="actions">
      {!waiting && <Button primary disabled={busy} onClick={() => void task(async () => setLogin(await api('/cloudflare/login', 'POST', { mode: 'browser' })))}>连接 Cloudflare</Button>}
      {(!waiting || login.mode === 'browser') && <Button disabled={busy} onClick={() => void task(async () => setLogin(await api('/cloudflare/login', 'POST', { mode: 'device' })))}>使用设备码</Button>}
      {waiting && <Button disabled={busy} onClick={() => void task(async () => setLogin(await api('/cloudflare/login', 'DELETE')))}>取消授权</Button>}
    </div>
  </>;
  const changes = plan?.changes.length ? <ul className="rows publish-list">{plan.changes.map(change =>
    <li key={change.key} className="split"><span>{change.label}</span><span className="meta">{labels[change.action]}</span></li>)}</ul>
    : !plan?.issues.length && <p className="meta">没有待发布的变更</p>;

  return <Modal title={publishing ? '正在发布' : '发布'} wide className="publication-dialog" close={() => {
    if (waiting) void api('/cloudflare/login', 'DELETE').catch(() => {});
    close();
  }}>
    <div className="form-stack">
      {!publishing && !!plan?.issues.length && <ul className="rows field-error">{plan.issues.map(issue => <li key={issue}>{issue}</li>)}</ul>}
      {publishing ? <PublishProgressBar progress={progress} /> : editingTarget ? <>
        {accounts?.length ? <>
          <Select label="Cloudflare 账号" options={accounts.map(item => [item.id, item.name] as const)} value={accountId} onChange={setAccountId} />
          <TextField label="Worker 名称" value={worker} onChange={setWorker} />
          <div className="actions modal-actions">
            {plan?.target && <Button disabled={busy} onClick={() => setEditingTarget(false)}>返回清单</Button>}
            <Button primary disabled={busy || !accountId || !SLUG_PATTERN.test(worker)}
              onClick={() => void task(async () => { if (await flushEdits()) await loadPlan({ accountId, worker }); })}>查看变更</Button>
          </div>
        </> : <>
          {changes}
          {accounts && <><p>连接 Cloudflare 后选择发布目标。</p>{authorization}</>}
          {!accounts && error && <Button disabled={busy} onClick={() => void task(async () => connected(await api('/cloudflare/accounts')))}>重试连接</Button>}
        </>}
      </> : <>
        <div className="split"><strong>{accounts?.find(item => item.id === plan?.target?.accountId)?.name ?? plan?.target?.accountId} · {plan?.target?.worker}</strong>
          <Button className="text-button" disabled={busy || waiting || checking} onClick={() => { setConfirmed(false); setEditingTarget(true); }}>更改发布目标</Button></div>
        {plan && <p className="meta publish-address">{plan.url ? `${plan.defaultUrl ? '默认地址 ' : ''}${plan.url}` : 'Cloudflare 默认地址'}</p>}
        {changes}
        {verification?.state === 'new' && <p className="meta">将在此账号新建站点。</p>}
        {verification?.state === 'update' && <p className="meta">将更新此站点。</p>}
        {verification?.state === 'unavailable' && <p className="field-error" role="alert">{verification.message}</p>}
        {overwrite && <p className="meta">{verification.version === 'split' ? '线上使用多版本分流' : verification.version ? `线上版本 ${verification.version}` : '目标是尚无部署的 Worker'}</p>}
        {overwrite && <Check label="将覆盖已有 Worker，确认发布到此目标" value={confirmed} onChange={setConfirmed} />}
        {(authorize || accounts?.length === 0) && authorization}
        <div className="actions modal-actions">
          {verified ? <Button primary disabled={busy || !plan?.contentDigest || (overwrite && !confirmed)} onClick={publish}>确认发布</Button>
            : <Button disabled={busy || waiting || checking || !plan?.target || accounts?.length === 0} onClick={() => void task(async () => {
              if (plan?.target && await flushEdits()) await loadPlan(plan.target);
            })}>{verification || error ? '重试核验' : '核验发布目标'}</Button>}
        </div>
      </>}
      {error && <p role="alert" className="field-error">{error}</p>}
      {progress?.stage === 'failed' && <><p className="field-error">{progress.error}</p><PublishFailureDetails id={progress.id} /></>}
    </div>
  </Modal>;
}
