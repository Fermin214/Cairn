import type { PublishLogEntry } from '../contracts.ts';
import { readText, writeText } from './fs-utils.ts';
import type { ContentStore } from './store.ts';

const file = '.cairn/logs/publish.jsonl';

export function publishLog(store: ContentStore, id: string) {
  return (readText(store.path(file)) ?? '').trim().split('\n').filter(Boolean)
    .map(line => JSON.parse(line) as PublishLogEntry).filter(entry => entry.id === id);
}

export function recordPublish(store: ContentStore, entry: Omit<PublishLogEntry, 'at'>) {
  try {
    const path = store.path(file);
    const lines = (readText(path) ?? '').trim().split('\n').filter(Boolean);
    lines.push(JSON.stringify({ ...entry, at: new Date().toISOString() }));
    writeText(path, `${lines.slice(-20).join('\n')}\n`);
  } catch (error) {
    console.warn('无法保存发布日志', (error as NodeJS.ErrnoException).code);
  }
}

export function publishError(error: unknown) {
  const failure = error as { statusCode?: number; httpStatus?: number; code?: string; name?: string; cause?: { code?: string } };
  const code = failure.cause?.code ?? failure.code ?? failure.name;
  return {
    status: failure.httpStatus ?? failure.statusCode,
    code: code && /^(?:E[A-Z_]+|UND_ERR_[A-Z_]+|TimeoutError|AbortError|fetch failed|CF_NETWORK)$/.test(code) ? code : undefined,
  };
}
