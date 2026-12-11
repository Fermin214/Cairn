import { useState } from 'react';
import type { Entry, Kind, SaveEntry } from '../../contracts.ts';
import { api, entryPath, saveEntry } from '../api.ts';
import { useStudio } from '../context.ts';

export function useEntryAction() {
  const { notify, refresh } = useStudio();
  const [busy, setBusy] = useState(false);

  async function perform<T>(action: () => Promise<T>, success: (value: T) => void, message: string) {
    setBusy(true);
    try {
      const result = await action();
      success(result);
      refresh();
      notify(message);
      return true;
    } catch (error) {
      notify((error as Error).message, true);
      return false;
    } finally { setBusy(false); }
  }

  return {
    busy,
    save: <K extends Kind>(entry: SaveEntry<K>, success: (value: Entry<K>) => void) =>
      perform(() => saveEntry<K>(entry), success, '已保存'),
    remove: (entry: Entry, success: () => void, referencesRemovedOnline?: boolean) => perform(() =>
      api(entryPath(entry.kind, entry.key), 'DELETE', referencesRemovedOnline ? { referencesRemovedOnline } : undefined), success, '已删除'),
  };
}
