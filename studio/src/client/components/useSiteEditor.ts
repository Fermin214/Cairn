import { useEffect, useState } from 'react';
import type { Site } from '@cairn/shared';
import type { Entry } from '../../contracts.ts';
import { useEntryAction } from './useEntryAction.ts';

export function useSiteEditor(initial: Entry<'site'>) {
  const [entry, setEntry] = useState(initial);
  const action = useEntryAction();
  useEffect(() => setEntry(initial), [initial]);
  const save = (data: Site, afterSave?: () => void) => action.save<'site'>(
    { ...entry, data }, result => { setEntry(result); afterSave?.(); },
  );
  return { data: entry.data, save, busy: action.busy };
}
