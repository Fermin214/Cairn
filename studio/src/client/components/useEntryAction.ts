import { useState } from 'react';
import type { Entry, Kind, SaveEntry } from '../../contracts.ts';
import { api, ApiError, entryPath, saveEntry } from '../api.ts';
import { removeEntityCache, upsertEntityCache, useStudio } from '../context.ts';

export function useEntryAction() {
  const { overview, notify, refresh } = useStudio();
  const [busy, setBusy] = useState(false);

  async function perform<T>(action: () => Promise<T>, success: (value: T) => void, message: string, onError?: (error: unknown) => boolean) {
    setBusy(true);
    try {
      const result = await action();
      success(result);
      refresh('overview');
      notify(message);
      return true;
    } catch (error) {
      if (!onError?.(error)) notify((error as Error).message, true);
      return false;
    } finally { setBusy(false); }
  }

  return {
    busy,
    save: <K extends Kind>(entry: SaveEntry<K>, success: (value: Entry<K>) => void) =>
      perform(() => saveEntry<K>(entry), stored => { upsertEntityCache(overview!.workspaceId, stored.kind, stored, notify); success(stored); }, '已保存'),
    remove: (entry: Entry, success: () => void, onReferenced?: (error: ApiError) => void, unlink = false) => perform(() => {
      const path = entryPath(entry.kind, entry.key, true);
      return api<{ removed: boolean; unlinked?: Entry['kind'][] }>(unlink ? `${path}${path.includes('?') ? '&' : '?'}unlink=1` : path, 'DELETE');
    }, result => {
      removeEntityCache(overview!.workspaceId, entry.kind, entry.key, notify);
      for (const kind of result.unlinked ?? []) refresh(kind);
      success();
    }, '已移入回收站', error => {
      if (onReferenced && error instanceof ApiError && error.code === 'referenced') { onReferenced(error); return true; }
      return false;
    }),
  };
}
