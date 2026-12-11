import { useEffect, useRef, useState } from 'react';
import { useNavigationGuard } from '../context.ts';
import { Button, Modal } from './ui.tsx';

export function useLeavePrompt({ dirty, busy, title, save, discard }: {
  dirty: boolean; busy: boolean; title: string; save(): Promise<boolean>; discard?(): void;
}) {
  const pending = useRef<Promise<boolean>>(undefined);
  const [decide, setDecide] = useState<(allowed: boolean) => void>();
  function confirm() {
    if (pending.current) return pending.current;
    if (busy || !dirty) return Promise.resolve(!busy);
    pending.current = new Promise<boolean>(resolve => setDecide(() => resolve)).finally(() => { pending.current = undefined; });
    return pending.current;
  }
  useNavigationGuard(confirm);
  useEffect(() => {
    if (!dirty) return;
    const unload = (event: BeforeUnloadEvent) => event.preventDefault();
    addEventListener('beforeunload', unload);
    return () => removeEventListener('beforeunload', unload);
  }, [dirty]);
  const finish = (allowed: boolean) => { setDecide(undefined); decide?.(allowed); };
  return {
    confirm,
    prompt: decide && <Modal title={title} showClose={false} close={() => finish(false)}>
      <div className="split modal-actions">
        <Button className="text-button" onClick={() => { discard?.(); finish(true); }}>不保存</Button>
        <div className="actions"><Button autoFocus onClick={() => finish(false)}>取消</Button>
          <Button primary onClick={async () => { setDecide(undefined); finish(await save()); }}>保存</Button></div>
      </div>
    </Modal>,
  };
}
