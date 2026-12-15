import { parsePreferences, preferencePartitions } from '@cairn/shared';
import { readText } from './fs-utils.ts';
import type { ContentStore } from './store.ts';

const preferencesFile = '.cairn/preferences.md';

export function readPreferences(store: ContentStore) {
  return parsePreferences(readText(store.path(preferencesFile)) ?? `${preferencePartitions.map(partition => `## ${partition}`).join('\n\n')}\n`);
}

export function savePreferences(store: ContentStore, raw: string) {
  store.writeText(preferencesFile, raw);
  return readPreferences(store);
}
