import { z } from 'zod';
import { gameSchema, nowSchema, siteSchema } from '@cairn/shared/schemas';
import { SLUG_PATTERN } from '@cairn/shared/sections';
import { themeSchema } from '@cairn/shared/theme';

export const revisionSchema = z.string().regex(/^[a-f0-9]{64}$/);
const bodySchema = z.object({ zh: z.string().optional(), en: z.string().optional() });
export const saveSchema = z.object({ data: z.unknown(), body: bodySchema.optional(), baseRevision: revisionSchema.optional() });
export const renameInput = z.object({ slug: z.string(), baseRevision: revisionSchema.optional() });
export const reorderInput = z.array(z.string()).min(2);
export const preferencesInput = z.strictObject({ raw: z.string().max(20_000) });
export const appearanceInput = z.object({
  colors: themeSchema.shape.colors.nullable().optional(),
  density: themeSchema.shape.density.nullable().optional(),
  customCss: themeSchema.shape.customCss.nullable().optional(),
  css: z.string().optional(),
});

const notePath = z.string().min(1).overwrite(path => path.replaceAll('\\', '/'));
export const notePaths = z.array(notePath);
const noteRows = z.array(z.object({ path: notePath, revision: revisionSchema.optional(), category: z.string().optional(),
  date: z.iso.date().optional(), slug: z.string().optional() }));
export const importSelection = z.object({ paths: notePaths.optional(), rows: noteRows.optional(), acceptSuggestions: z.boolean().optional() });
export const nowAddInput = nowSchema.element.partial({ id: true }).strict();
export const mediaFileInput = z.object({ path: z.string().min(1) });
export const mediaBatchItem = z.union([mediaFileInput, mediaFileInput.shape.path]);
export const batchItems = z.array(z.unknown()).min(1);

const gameFields = gameSchema.shape;
const localizedPatch = z.strictObject({
  zh: gameFields.title.shape.zh.unwrap().nullable().optional(),
  en: gameFields.title.shape.en.unwrap().nullable().optional(),
});
export const gameAddInput = gameSchema.safeExtend({ status: gameSchema.shape.status.unwrap().default('draft') }).strict();
export const gameUpdateInput = z.strictObject({
  id: gameFields.id,
  baseRevision: revisionSchema.optional(),
  changes: z.strictObject({
    title: localizedPatch.optional(), note: localizedPatch.optional(), gotyQuote: localizedPatch.nullable().optional(),
    year: gameFields.year.optional(),
    playedAt: gameFields.playedAt.unwrap().nullable().optional().describe('填写日期时同步年份，设为 null 时清空日期。'),
    status: gameFields.status.unwrap().optional(), goty: gameFields.goty.unwrap().optional(),
    coverMediaId: gameFields.coverMediaId.unwrap().nullable().optional(), postId: gameFields.postId.unwrap().nullable().optional(),
    typoChar: gameFields.typoChar.unwrap().nullable().optional(), featured: gameFields.featured.unwrap().optional(),
    order: gameFields.order.unwrap().optional(),
  }),
});

const siteFields = siteSchema.shape;
const sectionPatch = z.strictObject({
  enabled: z.boolean().optional(),
  label: localizedPatch.nullable().optional(),
  title: localizedPatch.nullable().optional(),
  order: z.number().int().optional(),
});
const movableSectionPatch = sectionPatch.extend({ navPosition: z.enum(['header', 'footer']).optional() });
const sectionsPatch = z.object({
  writing: sectionPatch.nullable().optional(),
  games: sectionPatch.nullable().optional(),
  gallery: sectionPatch.nullable().optional(),
  notes: sectionPatch.nullable().optional(),
  projects: movableSectionPatch.nullable().optional(),
  about: movableSectionPatch.nullable().optional(),
}).strict();
const siteChanges = z.strictObject({
  ...siteFields,
  bilingual: siteFields.bilingual.unwrap(),
  showReadTime: siteFields.showReadTime.unwrap(),
  showPhotoExif: siteFields.showPhotoExif.unwrap().describe('在照片灯箱中显示拍摄参数。'),
  author: localizedPatch.nullable(),
  greeting: localizedPatch.nullable(),
  description: localizedPatch.nullable(),
  url: siteFields.url.unwrap().nullable(),
  email: siteFields.email.nullable(),
  avatarMediaId: siteFields.avatarMediaId.nullable(),
  hero: siteFields.hero.nullable(),
  copyright: siteFields.copyright.nullable(),
  home: siteFields.home.nullable(),
  sections: sectionsPatch.nullable(),
  copy: z.partialRecord(siteFields.copy.unwrap().keyof(), localizedPatch.nullable()).nullable(),
  comments: siteFields.comments.nullable(),
  whispers: siteFields.whispers.unwrap(),
  articleCategories: siteFields.articleCategories.unwrap(),
  albumCategories: siteFields.albumCategories.unwrap(),
  social: siteFields.social.unwrap(),
  footer: siteFields.footer.unwrap(),
  umami: siteFields.umami.unwrap(),
}).partial();
export const siteUpdateInput = z.union([
  z.strictObject({ changes: siteChanges, baseRevision: revisionSchema.optional() }),
  siteChanges,
]);

export const accountIdSchema = z.string().regex(/^[a-f\d]{32}$/i);
export const workerSchema = z.string().regex(SLUG_PATTERN).max(63);
export const publishTarget = z.object({ accountId: accountIdSchema.toLowerCase(), worker: workerSchema, force: z.boolean().optional() });
