import { useState } from 'react';
import type { PublishOptions } from '../../contracts.ts';
import { useStudio } from '../context.ts';
import type { PublishDialog } from './PublishDialog.tsx';

export function usePublication(options: PublishOptions = {}, { beforePrepare, beforePublish, reload }: {
  beforePrepare?(): Promise<boolean>; beforePublish?(): Promise<boolean>; reload?(): Promise<void>;
} = {}) {
  const { notify, refresh } = useStudio();
  const [Dialog, setDialog] = useState<typeof PublishDialog>();
  const [busy, setBusy] = useState(false);
  return { busy, prepare: async () => {
    setBusy(true);
    try {
      if (beforePrepare && !await beforePrepare()) return;
      const { PublishDialog } = await import('./PublishDialog.tsx');
      setDialog(() => PublishDialog);
    }
    catch (error) { notify((error as Error).message, true); }
    finally { setBusy(false); }
  }, dialog: Dialog && <Dialog promote={options.promote} articles={options.articles} beforePublish={beforePublish} close={() => setDialog(undefined)} finish={async () => {
    setDialog(undefined);
    if (reload) await reload();
    refresh(); notify('已发布');
  }} /> };
}
