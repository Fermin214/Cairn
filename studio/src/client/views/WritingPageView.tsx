import { useEffect, useState } from 'react';
import { SECTIONS } from '@cairn/shared/sections';
import type { Entry } from '../../contracts.ts';
import type { Locale, WritingPage } from '@cairn/shared';
import { entryPath } from '../api.ts';
import { useData, useStudio } from '../context.ts';
import { WritingPaper } from '../components/WritingPaper.tsx';
import { useWritingEntry } from '../components/WritingControls.tsx';
import { Header } from '../components/ui.tsx';

function PageEditor({ initial, label }: { initial: Entry<WritingPage>; label: string }) {
  const { switchHint, clearSwitchHint } = useStudio();
  const [locale, setLocale] = useState<Locale>(switchHint?.locale ?? 'zh');
  const { entry, updateBody, uploads, save, status, reload, composition, conflict, overwrite, pulse } = useWritingEntry<WritingPage>(initial, locale);
  useEffect(() => { if (switchHint) clearSwitchHint(); }, [switchHint, clearSwitchHint]);
  return <WritingPaper initialLanguage={locale} onLanguage={setLocale} composition={composition} label={label} uploads={uploads} body={entry.body ?? {}} save={save} reload={reload} conflict={conflict} overwrite={overwrite}
    previewPath={() => ({ path: `${entry.kind}/` })}
    updateBody={updateBody}
    status={status} pulse={pulse} />;
}

export function WritingPageView({ kind }: { kind: WritingPage }) {
  const { overview } = useStudio();
  const entry = useData<Entry<typeof kind>>(entryPath(kind));
  const label = overview?.sections?.[kind]?.label?.zh ?? SECTIONS[kind].defaultLabels.zh;
  return overview && entry ? <PageEditor key={kind} initial={entry} label={label} /> : <Header title={label} />;
}
