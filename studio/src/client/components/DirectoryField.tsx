import { useRef, useState } from 'react';
import { FolderOpen } from 'lucide-react';
import { api } from '../api.ts';
import { useStudio } from '../context.ts';
import { Button, TextField } from './ui.tsx';

export function DirectoryField({ label, value, onChange, required, autoFocus }: {
  label: string; value?: string; onChange(value: string): void; required?: boolean; autoFocus?: boolean;
}) {
  const { notify } = useStudio();
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  return <div className="directory-field" ref={ref}>
    <TextField label={label} value={value} onChange={onChange} autoFocus={autoFocus} required={required} spellCheck={false} />
    <Button className="icon-button" title="选择文件夹" aria-label={`选择${label}`} disabled={busy} onClick={async () => {
      setBusy(true);
      try {
        const { directory } = await api<{ directory: string | null }>('/system/pick-directory', 'POST');
        if (directory) onChange(directory);
      } catch (error) { notify((error as Error).message, true); }
      finally { setBusy(false); ref.current?.querySelector('input')?.focus(); }
    }}><FolderOpen size={17} aria-hidden="true" /></Button>
  </div>;
}

export const directoryName = (path?: string) => path?.split(/[/\\]/).filter(Boolean).at(-1) || path || '未选择';
