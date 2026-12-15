import { useEffect, useState } from 'react';
import { Pencil } from 'lucide-react';
import type { Entry } from '../../contracts.ts';
import { useStudio } from '../context.ts';
import { Button, optionalText, useLanguageChoice } from './ui.tsx';
import { useEntryAction } from './useEntryAction.ts';

export function InlineCopy({ initial, field, fallback, label }: {
  initial: Entry<'site'>; field: 'gamesTitle'; fallback: string; label: string;
}) {
  const { bilingual } = useStudio();
  const [locale, language] = useLanguageChoice(bilingual);
  const [entry, setEntry] = useState(initial);
  const action = useEntryAction();
  useEffect(() => setEntry(initial), [initial]);
  const { data } = entry;
  const [draft, setDraft] = useState<typeof data.copy>();
  const copy = data.copy?.[field];
  const store = () => {
    if (!draft || action.busy) return;
    const next = { ...data, copy: { ...data.copy, [field]: optionalText(draft[field]) } };
    void action.save<'site'>({ ...entry, data: next }, result => {
      setEntry(result);
      setDraft(undefined);
    });
  };
  return draft ? <span className="inline-copy-edit" onBlur={event => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) store();
  }}>{language}<input autoFocus aria-label={label} placeholder={fallback} value={draft[field]?.[locale] ?? ''} onChange={event => {
    setDraft({ ...draft, [field]: { ...draft[field], [locale]: event.target.value } });
  }} onKeyDown={event => {
    if (event.key === 'Enter') { event.preventDefault(); store(); }
    if (event.key === 'Escape') setDraft(undefined);
  }} /></span> : <Button className="inline-copy" aria-label={label} onClick={() => setDraft({ [field]: copy })}>
    {copy?.zh || fallback}<Pencil size={15} aria-hidden="true" />
  </Button>;
}
