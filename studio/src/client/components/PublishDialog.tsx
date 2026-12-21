import { SLUG_PATTERN } from '@cairn/shared/sections';
import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import type { CloudflareAccount, CloudflareLogin, PendingChange, PublicationPlan, PublishProgress, PublishTarget } from '../../contracts.ts';
import { api, ApiError } from '../api.ts';
import { useStudio } from '../context.ts';
import { PublishFailureDetails, PublishProgressBar } from './PublishLog.tsx';
import { PendingChanges } from './PendingChanges.tsx';
import { Button, Check, Modal, Select, TextField } from './ui.tsx';

const labels = { add: '新增', update: '更新', remove: '撤下' };

export function PublishDialog({ close, initialPlan, initialError, initialCheck }: {
  close(): void; initialPlan?: PublicationPlan; initialError?: string; initialCheck?: Promise<PublicationPlan>;
}) {
  const { overview, refresh, notify, flushEdits } = useStudio();
  const [plan, setPlan] = useState(initialPlan ?? overview?.publication);
  const initialTarget = overview?.publication?.target ?? overview?.publication?.last;
  const initialVerification = initialPlan?.verification;
  const initialAuthorizeMessage = initialVerification?.state === 'unavailable' && initialVerification.authorize ? initialVerification.message : '';
  const [editingTarget, setEditingTarget] = useState(!initialTarget || !!initialAuthorizeMessage);
  const [accounts, setAccounts] = useState<CloudflareAccount[] | undefined>(initialAuthorizeMessage ? [] : undefined);
  const [accountId, setAccountId] = useState(initialTarget?.accountId ?? '');
  const [worker, setWorker] = useState(initialTarget?.worker ?? 'cairn');
  const [login, setLogin] = useState<CloudflareLogin>({ state: 'idle' });
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [checking, setChecking] = useState(!!initialCheck || (!initialPlan && !initialError));
  const [showChecking, setShowChecking] = useState(false);
  const [error, setError] = useState(initialError || initialAuthorizeMessage);
  const [progress, setProgress] = useState(overview?.activePublish);
  const [publishing, setPublishing] = useState(!!progress && !['done', 'failed'].includes(progress.stage));
  const waiting = login.state === 'waiting';
  const verification = plan?.verification;
  const verified = verification && verification.state !== 'unavailable';
  const overwrite = verification?.state === 'replace';
  const republish = plan?.last && !plan.changes.length && !overwrite;
  const displayedTarget = plan?.target ?? initialTarget;
  const accountName = plan?.accountName ?? accounts?.find(item => item.id === displayedTarget?.accountId)?.name;
  const statusMessage = checking && showChecking ? '正在检查线上状态…' : verification?.state === 'new' ? '将在此账号新建站点。'
    : verification?.state === 'update' ? '将更新此站点。' : verification?.state === 'unavailable' ? verification.message : error || '\u00A0';

  function connected(items: CloudflareAccount[]) {
    setAccounts(items);
    setAccountId(previous => items.some(item => item.id === previous) ? previous : items[0]?.id ?? previous);
  }

  function requireAuthorization() {
    connected([]);
    setEditingTarget(true);
  }

  function showPlan(next: PublicationPlan) {
    setPlan(next);
    setConfirmed(false);
    if (next.verification?.state === 'unavailable' && next.verification.authorize) {
      requireAuthorization();
      setError(next.verification.message);
    } else setEditingTarget(false);
  }

  async function checkTarget(target?: PublishTarget, active = () => true, force = false) {
    setChecking(true);
    setError('');
    setConfirmed(false);
    setPlan(current => current && { ...current, verification: undefined });
    try {
      if (!target) {
        const items = await api<CloudflareAccount[]>(force ? '/cloudflare/accounts?force=1' : '/cloudflare/accounts');
        if (active()) connected(items);
        return;
      }
      if (!await flushEdits() || !active()) return;
      const next = await api<PublicationPlan>('/publish/confirm', 'POST', { ...target, force });
      if (active()) showPlan(next);
    } catch (cause) {
      if (!active()) return;
      if (cause instanceof ApiError && (cause.status === 401 || cause.status === 403)) requireAuthorization();
      if (!(cause instanceof ApiError && cause.status === 401)) setError((cause as Error).message);
    } finally { if (active()) setChecking(false); }
  }

  useEffect(() => {
    if (!checking) { setShowChecking(false); return; }
    const timer = setTimeout(() => setShowChecking(true), 150);
    return () => clearTimeout(timer);
  }, [checking]);

  useEffect(() => {
    let active = true;
    if (initialPlan || initialError) return () => { active = false; };
    if (initialCheck) {
      void initialCheck.then(next => { if (active) showPlan(next); }, cause => {
        if (!active) return;
        if (cause instanceof ApiError && (cause.status === 401 || cause.status === 403)) requireAuthorization();
        if (!(cause instanceof ApiError && cause.status === 401)) setError((cause as Error).message);
      }).finally(() => { if (active) setChecking(false); });
      return () => { active = false; };
    }
    const target = initialTarget && { accountId: initialTarget.accountId, worker: initialTarget.worker };
    void checkTarget(target, () => active);
    if (target) void api<CloudflareAccount[]>('/cloudflare/accounts').then(items => { if (active) connected(items); }).catch(() => {});
    return () => { active = false; };
  }, [initialCheck, initialError, initialPlan]);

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
    showPlan(await api<PublicationPlan>('/publish/confirm', 'POST', target));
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
          showPlan(cause.plan);
          if (cause.plan.verification?.state !== 'unavailable') throw cause;
        } else {
          const status = await api<PublishProgress | null>('/publish/status').catch(() => undefined);
          if (status?.stage === 'failed') setProgress(status);
          if (cause instanceof ApiError && cause.code === 'publish_subdomain') await loadPlan(target);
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
  </>;
  const changes = plan?.changes.length ? <div className="publish-list"><PendingChanges changes={plan.changes.map(change => {
    const group = change.key.split('/')[0];
    const kind = group === 'assets' ? 'media' : change.key.includes('/') ? group as PendingChange['kind'] : 'file';
    return { ...change, kind, deleted: change.action === 'remove', actionLabel: labels[change.action] };
  }).sort((left, right) => {
    const priority = (change: PendingChange & { action: string }) => change.action === 'remove' ? 0
      : change.kind === 'media' ? 3 : change.kind === 'site' || change.kind === 'file' ? 2 : 1;
    return priority(left) - priority(right);
  })} /></div>
    : !plan?.issues.length && <p className="meta">没有待发布的变更</p>;
  let footer: ReactNode;
  if (!publishing) {
    if (editingTarget) {
      if (accounts?.length) footer = <>
        {accounts.some(item => item.id === plan?.target?.accountId) && <Button disabled={busy} onClick={() => setEditingTarget(false)}>返回清单</Button>}
        <Button primary disabled={busy || !accountId || !SLUG_PATTERN.test(worker)}
          onClick={() => void task(async () => { if (await flushEdits()) await loadPlan({ accountId, worker }); })}>查看变更</Button>
      </>;
      else if (accounts) footer = <>
        {!waiting && <Button primary disabled={busy} onClick={() => void task(async () => setLogin(await api('/cloudflare/login', 'POST', { mode: 'browser' })))}>连接 Cloudflare</Button>}
        {(!waiting || login.mode === 'browser') && <Button disabled={busy} onClick={() => void task(async () => setLogin(await api('/cloudflare/login', 'POST', { mode: 'device' })))}>使用设备码</Button>}
        {waiting && <Button disabled={busy} onClick={() => void task(async () => setLogin(await api('/cloudflare/login', 'DELETE')))}>取消授权</Button>}
      </>;
      else if (error) footer = <Button disabled={busy} onClick={() => void task(() => checkTarget(undefined, undefined, true))}>重试连接</Button>;
    } else if (checking) footer = <Button primary={!republish} disabled>{showChecking ? '正在检查…' : (republish ? '重新发布' : '确认发布')}</Button>;
    else if (verified) footer = <Button primary={!republish} disabled={busy || !plan?.contentDigest || (overwrite && !confirmed)} onClick={publish}>{republish ? '重新发布' : '确认发布'}</Button>;
    else if (displayedTarget && (verification?.state === 'unavailable' || error)) footer = <Button disabled={busy} onClick={() => void task(async () => {
      await checkTarget({ accountId: displayedTarget.accountId, worker: displayedTarget.worker }, undefined, true);
    })}>重试检查</Button>;
  }

  return <Modal title={publishing ? '正在发布' : '发布'} wide footer={footer} close={() => {
    if (waiting) void api('/cloudflare/login', 'DELETE').catch(() => {});
    close();
  }}>
    <div className="form-stack">
      {!publishing && !!plan?.issues.length && <ul className="rows field-error">{plan.issues.map(issue => <li key={issue}>{issue}</li>)}</ul>}
      {publishing ? <PublishProgressBar progress={progress} /> : editingTarget ? <>
        {accounts?.length ? <>
          <Select label="Cloudflare 账号" options={accounts.map(item => [item.id, item.name] as const)} value={accountId} onChange={setAccountId} />
          <TextField label="Worker 名称" value={worker} onChange={setWorker} />
        </> : <>
          {changes}
          {accounts && <><p>连接 Cloudflare 后选择发布目标。</p>{authorization}</>}
        </>}
      </> : <>
        <div className="split"><strong>{accountName ? `${accountName} · ` : ''}{displayedTarget?.worker}</strong>
          <Button className="text-button" disabled={busy || waiting || checking} onClick={() => {
            setConfirmed(false); setEditingTarget(true);
            if (!accounts) void checkTarget();
          }}>更改发布目标</Button></div>
        {plan && <p className="meta publish-address">{plan.url ? `${plan.defaultUrl ? '默认地址 ' : ''}${plan.url}` : 'Cloudflare 默认地址'}</p>}
        {changes}
        <p className={`${error || verification?.state === 'unavailable' ? 'field-error' : 'meta'} publish-status`}
          role={checking && showChecking ? 'status' : error || verification?.state === 'unavailable' ? 'alert' : undefined}>{statusMessage}</p>
        {overwrite && <p className="meta">{verification.version === 'split' ? '线上使用多版本分流' : verification.version ? `线上版本 ${verification.version}` : '目标是尚无部署的 Worker'}</p>}
        {overwrite && <Check label="将覆盖已有 Worker，确认发布到此目标" value={confirmed} onChange={setConfirmed} />}
      </>}
      {error && editingTarget && <p role="alert" className="field-error">{error}</p>}
      {progress?.stage === 'failed' && <><p className="field-error">{progress.error}</p><PublishFailureDetails id={progress.id} /></>}
    </div>
  </Modal>;
}
