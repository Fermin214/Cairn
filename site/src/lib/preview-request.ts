import { AsyncLocalStorage } from 'node:async_hooks';
import type { z } from 'zod';
import type { changeSchema } from '@cairn/shared';

type PreviewChanges = z.infer<typeof changeSchema>[];
const key = Symbol.for('cairn.preview.request');
const runtime = globalThis as typeof globalThis & { [key]?: AsyncLocalStorage<PreviewChanges> };
export const previewRequest = runtime[key] ??= new AsyncLocalStorage<PreviewChanges>();
