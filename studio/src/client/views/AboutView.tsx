import type { Entry, WritingPage } from '../../contracts.ts';
import { entryPath } from '../api.ts';
import { useData, useStudio } from '../context.ts';
import { WritingPaper } from '../components/WritingPaper.tsx';
import { useWritingEntry } from '../components/WritingControls.tsx';
import { Header } from '../components/ui.tsx';

function PageEditor({ initial, label }: { initial: Entry<WritingPage>; label: string }) {
  const { switchHint, clearSwitchHint } = useStudio();
  const { entry, updateBody, uploads, save, status, reload, composition, conflict, overwrite } = useWritingEntry<WritingPage>(initial);
  useEffect(() => { if (switchHint) clearSwitchHint(); }, [switchHint, clearSwitchHint]);
  return <WritingPaper initialLanguage={switchHint?.locale} composition={composition} label={label} uploads={uploads} body={entry.body ?? {}} save={save} reload={reload} conflict={conflict} overwrite={overwrite}
    previewPath={() => ({ path: `${entry.kind}/` })}
    updateBody={updateBody}
    status={status} />;
}

export function WritingPageView({ kind, title }: { kind: WritingPage; title: string }) {
  const { overview } = useStudio();
  const entry = useData<Entry<typeof kind>>(entryPath(kind));
  const label = overview?.sections?.[kind]?.label?.zh ?? title;
  return overview && entry ? <PageEditor initial={entry} label={label} /> : <Header title={label} />;
}

export function AboutView() {
  return <WritingPageView kind="about" title="关于" />;
}
import { useEffect } from 'react';
