import { z } from 'zod';
import type { PublicationReceipt } from '../contracts.ts';
import { accountIdSchema, workerSchema } from './cloudflare.ts';
import { readText, writeJson } from './fs-utils.ts';
import type { ContentStore } from './store.ts';

const receiptPath = '.cairn/publication.json';
export const publishTarget = z.object({ accountId: accountIdSchema.toLowerCase(), worker: workerSchema });
const receiptSchema = publishTarget.extend({ url: z.url({ protocol: /^https?$/ }), defaultUrl: z.boolean(), versionId: z.string(),
  publishedAt: z.string(), items: z.record(z.string(), z.string()), remoteObjectKeys: z.array(z.string()) });
const receiptsSchema = z.object({ lastTarget: z.string().optional(), targets: z.record(z.string(), receiptSchema) });

export function publicationReceipts(store: ContentStore): { lastTarget?: string; targets: Record<string, PublicationReceipt> } {
  const text = readText(store.path(receiptPath));
  return text ? receiptsSchema.parse(JSON.parse(text)) : { targets: {} };
}

export function publishedMediaUsage(store: ContentStore, key: string) {
  return Object.values(publicationReceipts(store).targets).some(receipt => receipt.remoteObjectKeys.includes(key)) ? '已上线版本' : undefined;
}

export function writePublicationReceipts(store: ContentStore, receipts: ReturnType<typeof publicationReceipts>) {
  writeJson(store.path(receiptPath), receipts);
}
