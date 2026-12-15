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
  const [editingTarget, setEditingTarget] = useState(!plan?.last);
  const [accounts, setAccounts] = useState<CloudflareAccount[]>();
  const [accountId, setAccountId] = useState(plan?.target?.accountId ?? '');
  const [worker, setWorker] = useState(plan?.target?.worker ?? 'cairn');
  const [login, setLogin] = useState<CloudflareLogin>({ state: 'idle' });
  const [overwrite, setOverwrite] = useState(!!plan?.confirmOverwrite);
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [progress, setProgress] = useState(overview?.activePublish);
  const [publishing, setPublishing] = useState(!!progress && !['done', 'failed'].includes(progress.stage));
  const waiting = login.state === 'waiting';

  function connected(items: CloudflareAccount[]) {
    setAccounts(items);
    setAccountId(previous => items.some(item => item.id === previous) ? previous : items[0]?.id ?? '');
  }

  useEffect(() => {
    let active = true;
    void api<CloudflareAccount[]>('/cloudflare/accounts').then(items => { if (active) connected(items); }).catch(cause => {
      if (!active) return;
      if (cause instanceof ApiError && cause.status === 401) { setAccounts([]); setEditingTarget(true); }
      else setError((cause as Error).message);
    });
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
    const next = await api<PublicationPlan>('/publish/plan', 'POST', target);
    setPlan(next);
    setOverwrite(next.confirmOverwrite);
    setConfirmed(false);
    setEditingTarget(false);
  }

  function publish() {
    const target = plan?.target;
    if (!target) return;
    void task(async () => {
      if (!await flushEdits()) return;
      setProgress(undefined);
      setPublishing(true);
      try {
        await api('/publish', 'POST', { ...target, expectedDigest: plan.contentDigest, confirmOverwrite: confirmed });
        refresh();
        notify('已发布');
        close();
      } catch (cause) {
        if (cause instanceof ApiError && cause.code === 'publish_overwrite') { setOverwrite(true); setConfirmed(false); }
        else if (cause instanceof ApiError && cause.code === 'publish_changed') { await loadPlan(target); throw cause; }
        else if (cause instanceof ApiError && cause.status === 401) { setAccounts([]); setEditingTarget(true); }
        else {
          const status = await api<PublishProgress | null>('/publish/status').catch(() => undefined);
          if (status?.stage === 'failed') setProgress(status);
          throw cause;
        }
      } finally { setPublishing(false); }
    });
  }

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
            {plan?.last && <Button disabled={busy} onClick={() => setEditingTarget(false)}>返回清单</Button>}
            <Button primary disabled={busy || !accountId || !SLUG_PATTERN.test(worker)}
              onClick={() => void task(async () => { if (await flushEdits()) await loadPlan({ accountId, worker }); })}>查看变更</Button>
          </div>
        </> : <>
          {accounts && <p>连接 Cloudflare 后选择发布目标。</p>}
          {waiting && <p className="meta" role="status">等待完成 Cloudflare 授权…</p>}
          {waiting && login.url && login.code && <div className="actions">
            <a className="button" href={login.url} target="_blank" rel="noreferrer">打开授权页面</a><code>{login.code}</code>
          </div>}
          {login.state === 'failed' && <p className="field-error" role="alert">{login.message}</p>}
          <div className="actions">
            {accounts && !waiting && <Button primary disabled={busy} onClick={() => void task(async () => setLogin(await api('/cloudflare/login', 'POST', { mode: 'browser' })))}>连接 Cloudflare</Button>}
            {accounts && (!waiting || login.mode === 'browser') && <Button disabled={busy} onClick={() => void task(async () => setLogin(await api('/cloudflare/login', 'POST', { mode: 'device' })))}>使用设备码</Button>}
            {waiting && <Button disabled={busy} onClick={() => void task(async () => setLogin(await api('/cloudflare/login', 'DELETE')))}>取消授权</Button>}
          </div>
        </>}
      </> : <>
        <div className="split"><strong>{plan?.target?.worker}</strong><Button className="text-button" disabled={busy} onClick={() => setEditingTarget(true)}>更改发布目标</Button></div>
        {plan && <p className="meta publish-address">{plan.url ? `${plan.defaultUrl ? '默认地址 ' : ''}${plan.url}` : 'Cloudflare 默认地址'}</p>}
        {plan?.changes.length ? <ul className="rows publish-list">{plan.changes.map(change =>
          <li key={change.key}><span>{change.label}</span><span className="meta">{labels[change.action]}</span></li>)}</ul>
          : !plan?.issues.length && <p className="meta">没有待发布的变更</p>}
        {overwrite && <Check label="将覆盖已有 Worker，确认发布到此目标" value={confirmed} onChange={setConfirmed} />}
        <div className="actions modal-actions"><Button primary disabled={busy || !plan?.contentDigest || (overwrite && !confirmed)} onClick={publish}>确认发布</Button></div>
      </>}
      {error && <p role="alert" className="field-error">{error}</p>}
      {progress?.stage === 'failed' && <><p className="field-error">{progress.error}</p><PublishFailureDetails id={progress.id} /></>}
    </div>
  </Modal>;
}
