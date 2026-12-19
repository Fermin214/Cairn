import { useEffect, useRef, useState } from 'react';
import type { WorkspaceChoice } from '../../contracts.ts';
import { api, switchWorkspace } from '../api.ts';
import { useStudio } from '../context.ts';
import { Button, Check, Modal, TextField } from './ui.tsx';

import { DirectoryField } from './DirectoryField.tsx';

const steps = ['内容文件夹', '站点信息'] as const;

export function WorkspaceDialog({ title, close }: { title: string; close(): void }) {
  const { reloadWorkspace } = useStudio();
  const [step, setStep] = useState(0);
  const [directory, setDirectory] = useState('');
  const [choice, setChoice] = useState<WorkspaceChoice>();
  const [site, setSite] = useState({ name: '', url: '', bilingual: false });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { if (step > 0) heading.current?.focus(); }, [step]);

  async function next() {
    setError('');
    setBusy(true);
    try {
      if (step === 0) {
        const selection = await api<WorkspaceChoice>('/workspace/inspect', 'POST', { directory });
        if (selection.site) setSite(selection.site);
        else if (selection.directory !== choice?.directory) setSite({ name: '', url: '', bilingual: false });
        setChoice(selection);
        setStep(1);
      } else if (choice) {
        const { workspaceId } = await switchWorkspace({ directory: choice.directory, site });
        await reloadWorkspace(workspaceId);
        close();
      }
    } catch (error) { setError((error as Error).message); }
    finally { setBusy(false); }
  }

  return <Modal title={title} close={() => { if (!busy) close(); }} showClose={false}>
    <form className="workspace-form" noValidate onSubmit={event => { event.preventDefault(); void next(); }}>
      <h2 ref={heading} tabIndex={-1}>{steps[step]}</h2>
      {step === 0 && <div className="form-stack">
        <DirectoryField required autoFocus label="本地路径" value={directory} onChange={setDirectory} />
        <p className="meta">选一个空文件夹存放内容，或打开已有内容文件夹。</p>
      </div>}
      {step === 1 && (choice?.site ? <div className="form-stack">
        <TextField label="站点名称" readOnly value={site.name} onChange={() => {}} />
        <TextField label="自定义域名（选填）" readOnly value={site.url} placeholder="使用 Cloudflare 默认地址" onChange={() => {}} />
        <p className="meta">{site.bilingual ? '中英双语' : '仅中文'}</p>
      </div> : <div className="form-stack">
        <TextField label="站点名称" required value={site.name} onChange={name => setSite({ ...site, name })}
          enterKeyHint="next" />
        <TextField label="自定义域名（选填）" type="url" value={site.url} onChange={url => setSite({ ...site, url })}
          placeholder="留空则使用 Cloudflare 默认地址" enterKeyHint="next" />
        <Check label="启用英文版" value={site.bilingual} onChange={bilingual => setSite({ ...site, bilingual })} />
      </div>)}
      {error && <p className="workspace-error" role="alert">{error}</p>}
      <div className="actions modal-actions"><Button disabled={busy} onClick={() => {
        if (step === 0) close();
        else { setError(''); setStep(step - 1); }
      }}>{step === 0 ? '取消' : '上一步'}</Button>
        <Button type="submit" primary disabled={busy}>{step === 1 ? busy ? '正在切换…' : '保存并切换' : '下一步'}</Button></div>
    </form>
  </Modal>;
}
