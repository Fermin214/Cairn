import { createHash } from 'node:crypto';
import { z } from 'zod';
import { locales } from './schemas.ts';

export const homeCopyFields = ['homeRecentWriting', 'homeRecentGames', 'homeFeaturedAlbums'] as const;
export const targetSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('site'), field: z.enum(['author', 'greeting', 'description', ...homeCopyFields]), locale: z.enum(locales) }),
  z.strictObject({ kind: z.literal('articles'), id: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/), field: z.literal('title'), locale: z.enum(locales) }),
]);
export type EditTarget = z.infer<typeof targetSchema>;
export const changeSchema = z.strictObject({ target: targetSchema, baseRevision: z.string().regex(/^[0-9a-f]{64}$/), value: z.string().trim().max(20_000) });
export const operationId = z.uuid();
export const sessionSchema = z.string().regex(/^[a-z0-9-]{1,100}$/);

export function fieldRevision(target: EditTarget, value: string) {
  return createHash('sha256').update(JSON.stringify([target.kind, 'id' in target ? target.id : '', target.field, target.locale, value])).digest('hex');
}
