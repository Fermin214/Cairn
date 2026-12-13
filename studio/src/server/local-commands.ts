import { cloudVersion } from './cloudflare.ts';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute } from 'node:path';
import { visit } from 'unist-util-visit';
import { z } from 'zod';
import { assertInsideRoot, hash, identifier, readJson, StudioError, writeJson } from './fs-utils.ts';
import { hasFfmpeg, mediaFile, MediaLibrary } from './media.ts';
import { prepareSharedSave, readWritingSource, syncWriting, writeSource, writingPaths } from './writing-sources.ts';
import { CandidatePreview, candidateInput, prepareCandidate, UnresolvedPublishDependencies } from './candidate.ts';
import { discardSession, editsInput, cleanupStaleProposals, listProposals, readField, readProposal, runEdit,
  entryValues, mergeEntry, mergeFields, undoPath, withEditLock } from './edits.ts';
import { preferenceCommandInput, preferenceSnapshot, preferenceUndoSchema, runPreferenceCommand, undoPreferences } from './preferences.ts';
import { publicationChanges, publicationStatus, publishedMediaUsage, snapshotInputPath } from './publication-state.ts';
import { obsidianVaultRoot, privateDirectory, readSettings } from './local-settings.ts';
import type { Preview } from './preview.ts';
import { ContentStore, kinds, revisionSchema, saveSchema } from './store.ts';
import { canonicalJson } from '../home-fields.ts';
import { collections, isWritingCollection } from '../contracts.ts';
import type { Entry, Kind, WorkspaceEvent } from '../contracts.ts';
import { importNotePath, ObsidianMigration, originFor, originPath, portablePath, vaultFiles } from './migration.ts';
import { appearance, saveAppearance } from './theme-history.ts';
import { validate } from './publish.ts';
import { validateThemeFile } from './theme-colors.ts';
import { validationMessage } from './validation.ts';
import { isExampleWorkspace } from './workspace.ts';
import { gameSchema, homeContentBlocks, homeCopyFields, locales, noteSchema, parseMarkdown, nowSchema, operationId,
  publishedAlbumSchema, publishedArticleSchema, resolveHomeConfig, sessionSchema, siteSchema, targetLabel, targetSchema, themeSchema } from '@cairn/shared';

export const connectionSchema = z.object({ port: z.number().int().min(1).max(65535), token: z.string().regex(/^[a-f\d]{64}$/),
  pid: z.number().int().positive(), owner: z.enum(['studio', 'cli', 'plugin']) });
export type Connection = z.infer<typeof connectionSchema>;
const listingKind = z.enum([...collections, 'now', 'categories', 'home']);
const entityKind = z.enum([...kinds.options, 'categories', 'appearance', 'publish-plan', 'home']);
const editKind = kinds.exclude(['media']);
const categoryGroup = z.enum(['articles', 'gallery']);
const fieldsInput = saveSchema.extend({ data: z.json().optional(), before: saveSchema.shape.before });
const importRow = z.strictObject({ path: z.string().min(1), category: identifier.optional(), date: z.iso.date().optional(), slug: identifier.optional() });
const localContentCommand = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('status') }),
  z.strictObject({ action: z.literal('list'), kind: listingKind.optional(), category: z.string().optional(), group: categoryGroup.optional(),
    status: z.enum(['draft', 'published']).optional(), locale: z.enum(locales).optional(), year: z.number().int().optional(),
    query: z.string().trim().optional(), offset: z.number().int().nonnegative().default(0), limit: z.number().int().min(1).max(200).default(50) }),
  z.strictObject({ action: z.literal('get'), kind: entityKind, id: z.string().optional(), group: categoryGroup.optional(), field: z.string().optional() }),
  z.strictObject({ action: z.literal('read'), target: z.strictObject({ kind: z.enum([...entityKind.options, 'theme']), id: z.string().optional(),
    field: z.string(), locale: z.enum(locales).optional(), group: categoryGroup.optional() }) }),
  z.strictObject({ action: z.literal('save'), kind: z.enum([...editKind.options, 'categories', 'appearance']), id: z.string().optional(),
    group: categoryGroup.optional(), ...fieldsInput.shape, sourceRevisions: z.partialRecord(z.enum(locales), revisionSchema).optional() }),
  z.strictObject({ action: z.literal('delete'), kind: z.enum([...collections, 'now', 'categories']), id: z.string().min(1),
    group: categoryGroup.optional(), baseRevision: revisionSchema.optional() }),
  z.strictObject({ action: z.literal('reorder'), kind: z.enum(['games', 'gallery', 'now', 'home']), ids: z.array(z.string()).min(1), baseRevision: revisionSchema }),
  z.strictObject({ action: z.literal('import-media'), path: z.string().min(1) }),
  z.strictObject({ action: z.literal('import-notes'), paths: z.array(z.string()).min(1).optional(), rows: z.array(importRow).min(1).optional(),
    redirects: z.boolean().optional(), acceptSuggestions: z.boolean().optional() }),
  z.strictObject({ action: z.literal('publish-check'), input: candidateInput.optional() }),
  z.strictObject({ action: z.literal('preferences'), input: preferenceCommandInput }),
]);
const serviceCommand = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('preview'), session: sessionSchema.default('local'), proposal: operationId.optional(), route: z.string().max(400).optional(),
    entry: z.strictObject({ kind: z.enum(['articles', 'gallery']), id: z.string().min(1) }).optional(),
    scrollY: z.number().min(0).optional(), refresh: z.boolean().optional(), stop: z.boolean().optional() }),
  z.strictObject({ action: z.literal('preview-stop') }),
  z.strictObject({ action: z.literal('connection') }),
  z.strictObject({ action: z.literal('quote'), session: sessionSchema, sharedAt: z.number(), baseRevision: revisionSchema,
    result: z.enum(['claim', 'consumed', 'retry']) }),
  z.strictObject({ action: z.literal('publish-prepare'), input: candidateInput }),
  z.strictObject({ action: z.literal('shutdown') }),
]);
export const localCommand = z.union([localContentCommand, editsInput, serviceCommand]);
export type LocalCommand = z.input<typeof localCommand>;

export function parseLocalCommand(input: unknown) {
  const parsed = localCommand.safeParse(input);
  if (parsed.success) return parsed.data;
  const action = z.object({ action: z.string() }).safeParse(input);
  const variant = action.success && [...localContentCommand.options, ...editsInput.options, ...serviceCommand.options].find(schema => schema.shape.action.value === action.data.action);
  if (!variant || !action.success) throw new StudioError(400, '未知工作台动作，请查看 cairn --help');
  if (action.data.action === 'preferences') {
    const command = z.object({ input: z.object({ subaction: z.string() }) }).safeParse(input);
    if (!command.success || !preferenceCommandInput.options.some(schema => schema.shape.subaction.value === command.data.input.subaction)) {
      throw new StudioError(400, 'preferences.input.subaction 请选择 get、propose、apply、confirm、delete、clue 或 suggestion');
    }
  }
  const issues = variant.safeParse(input).error?.issues ?? parsed.error.issues;
  if (action.data.action === 'propose' && issues.some(issue => issue.code === 'too_small' && issue.path.join('.') === 'input.changes')) {
    throw new StudioError(400, '请至少提供一项字段变更');
  }
  throw new StudioError(400, issues.map(issue => `${issue.path.join('.') || action.data.action}：${
    issue.code === 'invalid_type' ? `请填写有效的${({ string: '文字', number: '数字', boolean: '布尔值', array: '数组', object: '对象' } as Record<string, string>)[issue.expected] ?? '参数'}`
      : issue.code === 'unrecognized_keys' ? `不支持参数 ${issue.keys.join('、')}`
      : issue.code === 'invalid_value' ? `请选择 ${issue.values.join('、')}` : '参数格式无效'}`).join('；'));
}

export function connectionFile(store: ContentStore) { return store.path('.cairn/studio-session.json'); }
export function connectionFor(store: ContentStore) {
  const path = connectionFile(store);
  if (existsSync(path)) return connectionSchema.parse(readJson(path));
}

export async function sendLocal(connection: Connection, command: LocalCommand) {
  const response = await fetch(`http://127.0.0.1:${connection.port}/local/cairn`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${connection.token}` }, body: JSON.stringify(command),
  });
  const data = await response.json();
  if (!response.ok) throw new StudioError(response.status, data.message);
  return data;
}

export function contentCounts(entries: Entry[]) {
  return {
    articles: entries.filter(entry => entry.kind === 'articles').length,
    games: entries.filter(entry => entry.kind === 'games').length,
    gallery: entries.filter(entry => entry.kind === 'gallery').length,
    notes: entries.filter(entry => entry.kind === 'notes').length,
    media: entries.filter(entry => entry.kind === 'media').length,
    now: entries.find((entry): entry is Entry<'now'> => entry.kind === 'now')?.data.length ?? 0,
    hasAbout: entries.some(entry => entry.kind === 'about' && Object.values(entry.body ?? {}).some(body => body.trim())),
    hasProjects: entries.some(entry => entry.kind === 'projects' && Object.values(entry.body ?? {}).some(body => body.trim())),
  };
}

function health(store: ContentStore) {
  const issues: string[] = [];
  let entries: Entry[] | undefined;
  for (const check of [() => { entries = validate(store).entries; }, () => validateThemeFile(store.root)]) {
    try { check(); } catch (error) { issues.push(...(validationMessage(error, store.root) ?? (error as Error).message).split('\n').filter(Boolean)); }
  }
  return { issues, entries };
}

function publishPlan(store: ContentStore) {
  const { issues } = health(store);
  const publication = publicationStatus(store);
  try {
    const changes = publicationChanges(store, publication.last?.store).map(({ before, after, ...change }) => change);
    return { publication: publication.state, pendingCount: changes.length, changes, issues };
  } catch (error) {
    issues.push(validationMessage(error, store.root) ?? (error as Error).message);
    return { publication: publication.state, pendingCount: 0, changes: [], issues: [...new Set(issues)] };
  }
}

export function siteStatus(store: ContentStore) {
  const site = store.site();
  const { issues, entries } = health(store);
  const publication = publicationStatus(store);
  let pendingCount = 0;
  try { pendingCount = publicationChanges(store, publication.last?.store).length; }
  catch (error) { issues.push(validationMessage(error, store.root) ?? (error as Error).message); }
  let obsidianBound = false;
  try { obsidianBound = Boolean(readSettings(store.root).obsidianDirectory); }
  catch (error) { issues.push(validationMessage(error, store.root) ?? (error as Error).message); }
  const counts = contentCounts(entries ?? [...collections.flatMap(kind => store.list(kind, true)),
    ...(['now', 'about', 'projects'] as const).flatMap(kind => {
      try { return [store.get(kind, 'index')!]; } catch { return []; }
    })]);
  return { id: hash(store.root), name: site.name, bilingual: site.bilingual, url: site.url || null,
    publication: publication.state, counts, pendingCount, issues: [...new Set(issues)], obsidianBound, example: isExampleWorkspace(store.root) };
}

const categoryField = (group?: 'articles' | 'gallery') => group === 'gallery' ? 'albumCategories' : 'articleCategories';
const revisionOf = (value: unknown) => hash(canonicalJson(value) ?? "undefined");
const absent = (kind: string, id: string) => new StudioError(404, `找不到 ${kind} 的条目「${id}」，请先用 list 查看标识`);
type ContentCommand = z.output<typeof localContentCommand>;

function listContent(store: ContentStore, input: Extract<ContentCommand, { action: 'list' }>) {
  const summary = (kind: string, key: string, data: unknown) => {
    const { slug, status, date, year, title, text, label, note, category } = data as {
      slug?: string; status?: string; date?: string; year?: number; title?: Entry<'articles'>['data']['title'];
      label?: Entry<'articles'>['data']['title']; text?: Entry<'articles'>['data']['title']; note?: Entry<'articles'>['data']['title']; category?: string;
    };
    const words = title ?? text ?? label ?? note ?? {};
    return { kind, id: key, slug, status, date, year, category, title: words.zh || words.en || key,
      languages: locales.filter(locale => Boolean(words[locale])), revision: revisionOf(data) };
  };
  const requested = input.kind ? [input.kind] : [...collections, 'now', 'categories'] as const;
  const revisions: Record<string, string | undefined> = {};
  const items = requested.flatMap(kind => {
    if (kind === 'now') {
      const entry = store.get('now', 'index')!;
      revisions.now = entry.revision;
      return entry.data.map(item => summary(kind, item.id, item));
    }
    if (kind === 'home') {
      const { blocks } = resolveHomeConfig(store.site());
      revisions.home = revisionOf(blocks);
      return blocks.map(item => summary(kind, item.key, item));
    }
    if (kind === 'categories') return (input.group ? [input.group] : ['articles', 'gallery'] as const).flatMap(group =>
      store.site()[categoryField(group)].map(item => ({ ...summary(kind, item.id, item), group })));
    const entries = store.list(kind).sort((a, b) => {
      const order = (entry: Entry) => (entry.data as { order?: number }).order ?? 0;
      return order(a) - order(b) || a.key.localeCompare(b.key);
    });
    revisions[kind] = revisionOf(entries.map(entry => [entry.key, entry.revision]));
    return entries.map(({ key, data, revision }) => ({ ...summary(kind, key, data), revision: revision! }));
  }).filter(item => (!input.category || item.category === input.category) && (!input.status || item.status === input.status) &&
    (!input.year || (item.year ?? Number(item.date?.slice(0, 4))) === input.year) && (!input.locale || item.languages.includes(input.locale)) &&
    (!input.query || `${item.title} ${item.id} ${item.slug ?? ''}`.toLowerCase().includes(input.query.toLowerCase())));
  return { items: items.slice(input.offset, input.offset + input.limit), total: items.length,
    nextOffset: input.offset + input.limit < items.length ? input.offset + input.limit : null, revision: input.kind ? revisions[input.kind] : undefined, revisions };
}

const entityFields = {
  articles: Object.keys(publishedArticleSchema.shape), gallery: Object.keys(publishedAlbumSchema.shape), games: Object.keys(gameSchema.shape),
  notes: Object.keys(noteSchema.shape), site: Object.keys(siteSchema.shape), now: ['id', 'active', 'text', 'gameId', 'postId', 'status'],
  categories: ['id', 'label'], home: ['cardOnly', 'showNow', 'blocks'], appearance: ['theme', 'css'],
  'publish-plan': ['publication', 'pendingCount', 'changes', 'issues'], about: [], projects: [], media: [],
};

function getContent(store: ContentStore, { kind, id = 'index', group, field }: Omit<Extract<ContentCommand, { action: 'get' }>, 'action'>) {
  function load() {
    if (kind === 'appearance' || kind === 'publish-plan' || kind === 'home') {
      const data = kind === 'appearance' ? appearance(store) : kind === 'home' ? resolveHomeConfig(store.site()) : publishPlan(store);
      return { kind, key: id, data, revision: revisionOf(kind === 'home' && 'blocks' in data ? data.blocks : data) };
    }
    if (kind === 'categories' || kind === 'now' && id !== 'index') {
      const data = (kind === 'categories' ? store.site()[categoryField(group)] : store.get('now', 'index')!.data).find(item => item.id === id);
      if (!data) throw absent(kind, id);
      return { kind, key: id, data, revision: revisionOf(data) };
    }
    const entry = store.get(kind, id);
    if (!entry) throw absent(kind, id);
    const sources = kind === 'articles' ? Object.fromEntries(locales.flatMap(locale => {
      if (originFor(store, id, locale)?.mode !== 'shared') return [];
      const source = readWritingSource(store, id, locale);
      return source ? [[locale, { revision: source.revision, body: source.body, error: source.error ?? source.projectionError }]] : [];
    })) : undefined;
    return { ...entry, sources };
  }
  const entry = load();
  const values = { ...entry, ...(entry.data && typeof entry.data === 'object' && !Array.isArray(entry.data) ? entry.data : {}) };
  const fields = [...new Set(['data', ...entityFields[kind], ...Object.keys(entry.data && !Array.isArray(entry.data) ? entry.data : {}),
    ...('body' in entry && entry.body ? ['body'] : [])])];
  if (!field) return { ...entry, fields };
  const [top, ...path] = field.split('.');
  const invalid = () => new StudioError(400, `${kind}.${field} 无效。可用字段：${fields.join('、')}。示例：${JSON.stringify({ action: 'get', kind, id, field: fields[1] ?? 'data' })}`);
  if (!fields.includes(top)) throw invalid();
  let value: unknown = (values as Record<string, unknown>)[top];
  for (const part of path) {
    if (value && typeof value === 'object' && Object.hasOwn(value, part)) value = (value as Record<string, unknown>)[part];
    else if ((part === 'zh' || part === 'en') && path.length === 1 && ['title', 'subtitle', 'greeting', 'description', 'body', 'label', 'text', 'highlight', 'heroAlt', 'note'].includes(top)) value = undefined;
    else throw invalid();
  }
  return { kind, id, field, value: value ?? null, revision: revisionOf(value), baseRevision: entry.revision, fields };
}

export function readContent(store: ContentStore, target: Extract<ContentCommand, { action: 'read' }>['target']) {
  const strict = targetSchema.safeParse(target);
  if (strict.success) return readField(store, strict.data);
  const { kind, locale, field, ...rest } = target;
  return getContent(store, { ...rest, kind: kind === 'theme' ? 'appearance' : kind, field: locale ? `${field}.${locale}` : field });
}

const savedValues = z.object({ data: z.unknown(), body: saveSchema.shape.body });
const operation = z.object({
  entries: z.array(z.object({ kind: kinds, key: z.string(), before: savedValues.optional(), after: savedValues.optional() })).default([]),
  appearance: z.object({ before: z.object({ theme: themeSchema, css: z.string() }), after: z.object({ theme: themeSchema, css: z.string() }) }).optional(),
  writing: z.array(z.object({ id: z.string(), locale: z.enum(locales), path: z.string(), before: z.string(), after: z.string() })).default([]),
  origins: z.array(z.object({ id: z.string(), locale: z.enum(locales), before: z.unknown().optional(), after: z.unknown().optional() })).default([]),
  assets: z.array(z.object({ key: z.string(), file: z.string(), staging: z.boolean() })).default([]),
  preferences: preferenceUndoSchema.optional(),
});
type Operation = z.input<typeof operation>;
const savedEntry = (entry?: Entry) => entry?.saved ? structuredClone(entryValues(entry)) : undefined;
const entryChange = (kind: Kind, key: string, before?: Entry, after?: Entry) => ({ kind, key, before: savedEntry(before), after: savedEntry(after) });
const getOrigin = (store: ContentStore, id: string, locale: 'zh' | 'en') => originFor(store, id, locale);

function recordOperation(store: ContentStore, changes: Operation, id = randomUUID()) {
  if (!changes.entries?.some(item => revisionOf(item.before) !== revisionOf(item.after)) && !changes.appearance && !changes.preferences && !changes.writing?.length) return {};
  writeJson(undoPath(store, id), changes);
  return { operationId: id };
}

function patchValue(before: unknown, input: unknown): unknown {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return input;
  const previous = before && typeof before === 'object' && !Array.isArray(before) ? before as Record<string, unknown> : {};
  return Object.fromEntries([...new Set([...Object.keys(previous), ...Object.keys(input)])].flatMap(key => {
    if (!Object.hasOwn(input, key)) return [[key, previous[key]]];
    const value = (input as Record<string, unknown>)[key];
    return value === null ? [] : [[key, patchValue(Object.hasOwn(previous, key) ? previous[key] : undefined, value)]];
  }));
}

export function saveStudioEntry(store: ContentStore, kind: Kind, key: string, input: z.infer<typeof saveSchema>) {
  const current = store.get(kind, key);
  const next = mergeEntry(current, input);
  if (kind === 'articles' && next.body) for (const locale of locales) {
    if (originFor(store, key, locale)?.mode !== 'shared') continue;
    if (next.body[locale] !== undefined && next.body[locale] !== current?.body?.[locale]) throw new StudioError(409, '共享正文请从共享稿编辑器保存');
    delete next.body[locale];
  }
  return store.save(kind, key, next);
}

function mergeSave<T>(value: T, data: unknown, before: unknown, baseRevision: string | undefined, validator: z.ZodType<T>) {
  if (baseRevision === revisionOf(value)) return validator.parse(patchValue(value, data));
  if (before === undefined) throw new StudioError(409, '内容已在别处修改，请重新读取版本');
  const conflicts: string[] = [];
  const next = mergeFields(before, patchValue(before, data), value, (field, conflict) => { if (conflict) conflicts.push(field); });
  if (conflicts.length) throw new StudioError(409, `${conflicts.join('、')} 已在别处修改，请重新读取并核对`);
  return validator.parse(next);
}

async function saveContent(store: ContentStore, input: Extract<ContentCommand, { action: 'save' }>) {
  const { kind, group, baseRevision, before } = input;
  const requestedPublish = z.object({ status: z.literal('published') }).safeParse(input.data).success;
  const draftNotice = (data: unknown) => requestedPublish && z.object({ status: z.literal('draft') }).safeParse(data).success
    ? { message: '稿件状态将在作者确认发布后自动更新' } : {};
  if (kind === 'appearance') {
    const current = appearance(store);
    const next = mergeSave(current, input.data, before?.data, baseRevision, z.object({ theme: themeSchema, css: z.string().max(100_000) }));
    saveAppearance(store, next);
    const after = appearance(store);
    return { kind, data: after, revision: revisionOf(after), ...(revisionOf(current) !== revisionOf(after) ? recordOperation(store, { appearance: { before: current, after } }) : {}) };
  }
  const id = input.id ?? 'index';
  if (kind === 'categories' || kind === 'now' && id !== 'index') {
    identifier.parse(id);
    const site = store.get('site', 'index')!;
    const now = store.get('now', 'index')!;
    const field = categoryField(group);
    const items = kind === 'categories' ? site.data[field] : now.data;
    const current = items.find(item => item.id === id);
    const status = current && 'status' in current ? current.status : 'draft';
    const data = { ...z.looseObject({}).parse(input.data), id, ...(kind === 'now' ? { status } : {}) };
    const schema = kind === 'now' ? nowItemSchema : categorySchema;
    const next = current ? mergeSave(current, data, before?.data, baseRevision, schema) : schema.parse(data);
    const updated = current ? items.map(item => item.id === id ? next : item) : [...items, next];
    const entry = kind === 'now' ? store.save('now', 'index', { data: updated }) : store.save('site', 'index', { data: { ...site.data, [field]: updated } });
    return { kind, id, data: next, revision: revisionOf(next), ...draftNotice(next),
      ...recordOperation(store, { entries: [entryChange(entry.kind, 'index', kind === 'now' ? now : site, entry)] }) };
  }
  const entry = store.get(kind, id);
  const baseline = entry?.revision === baseRevision ? entry?.data : input.before?.data ?? entry?.data;
  let data = input.data === undefined ? undefined : patchValue(baseline, input.data);
  if (['articles', 'gallery', 'games', 'notes'].includes(kind)) {
    const previous = entry?.data as { status?: string } | undefined;
    if (!entry || data !== undefined) data = { id, ...z.looseObject({}).parse(data), status: previous?.status ?? 'draft' };
  }
  if (kind === 'now' && Array.isArray(data)) {
    const previous = new Map(store.get('now', 'index')!.data.map(item => [item.id, item.status]));
    data = data.map(item => {
      const parsed = z.looseObject({ id: identifier }).parse(item);
      return { ...parsed, status: previous.get(parsed.id) ?? 'draft' };
    });
  }
  const body = { ...input.body };
  const writing = kind === 'articles' ? locales.flatMap(locale => {
    if (body[locale] === undefined || !entry || originFor(store, id, locale)?.mode !== 'shared') return [];
    const next = body[locale];
    delete body[locale];
    if (!input.sourceRevisions?.[locale] && next === (input.before?.body?.[locale] ?? entry.body?.[locale])) return [];
    const source = readWritingSource(store, id, locale);
    if (!source?.revision || input.sourceRevisions?.[locale] !== source.revision) throw new StudioError(409, `共享稿 body.${locale} 已变化，请用 get 读取 sources.${locale}.revision 后核对。`);
    if (source.body === next) return [];
    return [{ locale, source, body: next }];
  }) : [];
  const merged = mergeEntry(entry, { data, body: Object.keys(body).length ? body : undefined, before, baseRevision });
  if (merged.data === undefined) merged.data = kind === 'about' || kind === 'projects' ? null : entry?.data;
  const prepared = [];
  for (const item of writing) prepared.push({ ...item, ...await prepareSharedSave(new MediaLibrary(store, false), id, item.locale, {
    body: item.body, revision: item.source.revision,
  }) });
  let saved = store.save(kind, id, merged);
  const writingChanges: Operation['writing'] = [];
  let failure: unknown;
  for (const item of prepared) {
    let source;
    try { source = item.commit(); }
    catch (error) { failure = error; source = readWritingSource(store, id, item.locale); }
    if (source?.original === item.original && source.body !== undefined && source.body !== item.source.body) {
      writingChanges.push({ id, locale: item.locale, path: item.source.path, before: item.source.body ?? '', after: source.body });
    }
    if (failure) break;
  }
  if (prepared.length) saved = store.get(kind, id)!;
  const previous = entryChange(kind, id, entry, saved);
  for (const item of writingChanges) if (previous.after?.body) previous.after.body[item.locale] = previous.before?.body?.[item.locale] ?? '';
  const operation = recordOperation(store, { entries: [previous], writing: writingChanges });
  if (failure) {
    if (!operation.operationId) throw failure;
    return { ...saved, ...operation, partial: true, message: `部分改动已保存，可以撤销。${(failure as Error).message}` };
  }
  return { ...saved, ...operation, ...draftNotice(saved.data) };
}

const categorySchema = z.object({ id: identifier, label: z.object({ zh: z.string().trim().min(1).optional(), en: z.string().trim().min(1).optional() })
  .refine(label => label.zh || label.en, '请填写分类名称') });
const nowItemSchema = nowSchema.element;

function publishedSnapshots(store: ContentStore) {
  const directory = store.path('.cairn/public');
  return existsSync(directory) ? readdirSync(directory, { withFileTypes: true }).flatMap(item => {
    const root = `.cairn/public/${item.name}`;
    if (!item.isDirectory() || !existsSync(store.path(`${root}/receipt.json`))) return [];
    const input = snapshotInputPath(store, root, 'receipt.json');
    return existsSync(store.path(`${input}/site.json`)) ? [new ContentStore(store.path(input))] : [];
  }) : [];
}

function studioKeyForRoute(store: ContentStore, route?: string) {
  const match = route?.match(/^\/?(?:en\/)?(writing|gallery)\/([^/]+)/);
  if (!match || match[1] === 'gallery' && match[2] === 'all') return undefined;
  return store.list(match[1] === 'writing' ? 'articles' : 'gallery', true).find(entry => entry.data.slug === match[2])?.key;
}

function mediaUsage(store: ContentStore, entry: Entry<'media'>) {
  const { id, objectKey } = entry.data;
  const library = new MediaLibrary(store, false);
  const references = library.references();
  const locations = store.mediaReferenceLocations(id, references).map(item => item.label);
  if (objectKey) {
    const published = publishedMediaUsage(store, objectKey);
    if (published) locations.push(published);
  }
  if (publishedSnapshots(store).some(snapshot => [...snapshot.references().values()].some(ids => ids.has(id)))) locations.push('已上线版本');
  return [...new Set(locations)];
}

function linkedWorks(store: ContentStore, entry: Entry) {
  const uses: string[] = [];
  if (entry.kind === 'games' || entry.kind === 'articles') {
    for (const item of store.get('now', 'index')!.data) {
      if ((entry.kind === 'games' ? item.gameId : item.postId) === entry.data.id) uses.push(`首页近况 ${item.id}`);
    }
    if (entry.kind === 'articles') for (const { key, data } of store.list('games')) if (data.postId === entry.data.id) uses.push(`游戏 ${key}`);
  }
  if (entry.kind === 'articles' || entry.kind === 'gallery') {
    const site = store.site();
    const base = site.url || 'http://cairn.local';
    const route = `/${entry.kind === 'articles' ? 'writing' : 'gallery'}/${entry.data.slug}`;
    const linksTo = (target: string) => {
      const url = URL.parse(target, base);
      return url && url.origin === new URL(base).origin && url.pathname.replace(/^\/en\//, '/').replace(/\/$/, '') === route;
    };
    for (const link of [...site.social, ...site.footer]) if (linksTo(link.url)) uses.push('首页外链');
    for (const item of [...store.list('articles'), ...store.list('gallery'), store.get('about', 'index')!, store.get('projects', 'index')!]) {
      if (item.kind === entry.kind && item.key === entry.key) continue;
      if (Object.values(item.body ?? {}).some(body => {
        let found = false;
        visit(parseMarkdown(body), ['link', 'definition'], node => { if ((node.type === 'link' || node.type === 'definition') && linksTo(node.url)) found = true; });
        return found;
      })) uses.push(`${item.kind}/${item.key}`);
    }
  }
  return uses;
}

function deleteContent(store: ContentStore, input: Extract<ContentCommand, { action: 'delete' }>) {
  const { kind, id, group, baseRevision } = input;
  if (kind === 'now' || kind === 'categories') {
    const site = store.get('site', 'index')!;
    const now = store.get('now', 'index')!;
    const field = categoryField(group);
    const items = kind === 'now' ? now.data : site.data[field];
    const item = items.find(item => item.id === id);
    if (!item) throw absent(kind, id);
    if (baseRevision && baseRevision !== revisionOf(item)) throw new StudioError(409, '条目刚被修改，请重新读取后再删除');
    if (kind === 'categories') {
      const references = store.list(group ?? 'articles').filter(entry => entry.data.category === id).map(entry => entry.key);
      if (references.length) throw new StudioError(409, `分类仍被这些作品使用，请先迁移：${references.join('、')}`);
    }
    const data = items.filter(item => item.id !== id);
    const after = kind === 'now' ? store.save('now', 'index', { data }) : store.save('site', 'index', { data: { ...site.data, [field]: data } });
    return { deleted: id, ...recordOperation(store, { entries: [entryChange(after.kind, 'index', kind === 'now' ? now : site, after)] }) };
  }
  const entry = store.get(kind, id);
  if (!entry) throw absent(kind, id);
  if (baseRevision && baseRevision !== entry.revision) throw new StudioError(409, '条目刚被修改，请重新读取后再删除');
  const references = entry.kind === 'media' ? mediaUsage(store, entry) : linkedWorks(store, entry);
  if (references.length) throw new StudioError(409, `仍被这些位置引用，请先处理引用：${references.join('、')}`);
  const operationId = randomUUID();
  const assets: Operation['assets'] = [];
  if (entry.kind === 'media' && 'file' in entry.data) {
    const { file } = entry.data;
    const asset = mediaFile(store, file);
    if (existsSync(asset) && !store.list('media').some(item => item.key !== id && 'file' in item.data && item.data.file === file)) {
      assets.push({ key: id, file, staging: asset === store.path(`.cairn/media-staging/${file}`) });
    }
  }
  const origins = kind === 'articles' ? locales.flatMap(locale => {
    const before = getOrigin(store, id, locale);
    return before ? [{ id, locale, before }] : [];
  }) : [];
  recordOperation(store, { entries: [entryChange(kind, id, entry)], origins, assets }, operationId);
  for (const { file } of assets) {
    const backup = store.path(`.cairn/operations/${operationId}/${file}`);
    mkdirSync(dirname(backup), { recursive: true });
    renameSync(mediaFile(store, file), backup);
  }
  store.remove(kind, id);
  for (const origin of origins) rmSync(store.path(originPath(id, origin.locale)), { force: true });
  return { deleted: id, operationId };
}

function reorderContent(store: ContentStore, input: Extract<ContentCommand, { action: 'reorder' }>) {
  const { kind, ids, baseRevision } = input;
  if (new Set(ids).size !== ids.length) throw new StudioError(400, '排序标识不可重复');
  if (baseRevision !== listContent(store, { action: 'list', kind, offset: 0, limit: 1 }).revision) throw new StudioError(409, '集合已修改，请重新列出条目后再排序');
  if (kind === 'games' || kind === 'gallery') {
    const entries = new Map(store.list(kind).map(entry => [entry.key, entry]));
    const ordered = store.reorder(kind, ids);
    return { ids: ordered.map(item => item.key), ...recordOperation(store, { entries: ordered.map(item => entryChange(kind, item.key, entries.get(item.key), item)) }) };
  }
  if (kind === 'now') {
    const before = store.get('now', 'index')!;
    const map = new Map(before.data.map(item => [item.id, item]));
    if (ids.some(id => !map.has(id)) || map.size !== ids.length) throw new StudioError(400, '请提供全部近况的稳定标识');
    const after = store.save('now', 'index', { data: ids.map(id => map.get(id)) });
    return { ids, ...recordOperation(store, { entries: [entryChange(kind, 'index', before, after)] }) };
  }
  const before = store.get('site', 'index')!;
  const { blocks, showNow, cardOnly } = resolveHomeConfig(before.data);
  const keys = z.array(z.enum(homeContentBlocks)).parse(ids);
  const map = new Map(blocks.map(item => [item.key, item]));
  if (cardOnly) throw new StudioError(409, '首页仅显示名片，请先启用首页内容栏目');
  if (keys.some(id => !map.has(id)) || map.size !== keys.length) throw new StudioError(400, '请提供全部已启用的首页栏目标识');
  const after = store.save('site', 'index', { data: { ...before.data, home: { mode: 'manual', showNow, blocks: keys.map(id => map.get(id)) } } });
  return { ids, ...recordOperation(store, { entries: [entryChange('site', 'index', before, after)] }) };
}

const mediaChanges = (store: ContentStore, before: Set<string>) => store.list('media').filter(entry => !before.has(entry.key))
  .map(entry => entryChange('media', entry.key, undefined, entry));

async function importMedia(store: ContentStore, path: string) {
  const settings = readSettings(store.root);
  if (!isAbsolute(path) && !portablePath(path)) throw new StudioError(400, '请提供作者指定的完整文件路径，或已绑定库内的相对路径');
  const root = isAbsolute(path) ? undefined : obsidianVaultRoot(settings.obsidianDirectory ?? '');
  const file = root ? assertInsideRoot(root, path.replaceAll('\\', '/')) : path;
  const info = statSync(file, { throwIfNoEntry: false });
  if (!info?.isFile()) throw new StudioError(404, '找不到指定媒体文件');
  if (info.size > 256 * 1024 * 1024) throw new StudioError(400, '文件超过 256 MB');
  const real = realpathSync(file);
  if (root) assertInsideRoot(root, real);
  const before = new Set(store.list('media').map(entry => entry.key));
  const entry = await new MediaLibrary(store, await hasFfmpeg()).import(readFileSync(real), basename(file), settings.r2);
  return { mediaId: entry.data.id, reference: `media:${entry.data.id}`, ...recordOperation(store, { entries: mediaChanges(store, before) }) };
}

async function importNotes(store: ContentStore, input: Extract<ContentCommand, { action: 'import-notes' }>) {
  const settings = readSettings(store.root);
  const root = obsidianVaultRoot(settings.obsidianDirectory ?? '');
  if (!input.rows && !input.paths) {
    const paths = [...vaultFiles(root).keys()].filter(importNotePath).sort();
    return { paths, folders: [...new Set(paths.map(path => path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''))].map(path => ({
      path, count: paths.filter(note => path ? note.startsWith(`${path}/`) : !note.includes('/')).length,
    })) };
  }
  const paths = input.rows?.map(row => row.path) ?? input.paths!;
  if (paths.some(path => !portablePath(path) || !importNotePath(path))) throw new StudioError(400, '请填写 Obsidian 仓库内的 Markdown 相对路径');
  const library = new MediaLibrary(store, false);
  const batch = new ObsidianMigration(library, settings, { paths });
  if (!input.rows) return { rows: batch.rows };
  const missing = paths.filter(path => !batch.rows.some(row => row.path === path));
  if (missing.length) throw new StudioError(404, `找不到这些 Obsidian 原稿：${missing.join('、')}`);
  const ids = [...new Set(batch.rows.map(row => row.id))];
  const before = new Map(ids.map(id => [id, store.get('articles', id)]));
  const origins = ids.flatMap(id => locales.map(locale => ({ id, locale, before: getOrigin(store, id, locale) })));
  const media = new Set(store.list('media').map(entry => entry.key));
  const results = await batch.apply(input.rows, input.redirects, input.acceptSuggestions);
  const affected = [...new Set(results.map(item => item.id))];
  const entries = [...affected.map(id => entryChange('articles', id, before.get(id), store.get('articles', id))), ...mediaChanges(store, media)];
  return { results, ...recordOperation(store, { entries, origins: origins.filter(item => affected.includes(item.id)).map(item => ({
    ...item, after: getOrigin(store, item.id, item.locale),
  })) }) };
}

async function undoContent(store: ContentStore, id: string) {
  const path = undoPath(store, id);
  if (!existsSync(path)) throw new StudioError(404, '找不到这次操作');
  const record = readJson(path);
  if (record && typeof record === 'object' && 'changes' in record) return runEdit(store, { action: 'undo', id });
  return withEditLock(store, async () => {
    const change = operation.parse(record);
    const reverted: string[] = [];
    const kept: string[] = [];
    const report = (label: string) => (field: string, conflict: boolean) => (conflict ? kept : reverted).push(field ? `${label}.${field}` : label);
    if (change.preferences) {
      const result = undoPreferences(store, change.preferences);
      reverted.push(...result.reverted);
      kept.push(...result.kept);
    }
    if (change.appearance) {
      const { before, after } = change.appearance;
      const merged = mergeFields(after, before, appearance(store), report('appearance')) as typeof before;
      saveAppearance(store, merged);
    }
    for (const item of change.writing) {
      const { id, locale, before, after, path } = item;
      const current = readWritingSource(store, id, locale);
      const label = `articles/${id}.body.${locale}`;
      if (current?.mode !== 'shared' || current.path !== path || current.body !== after || !current.revision) { kept.push(label); continue; }
      await writeSource(new MediaLibrary(store, false), id, locale, { action: 'save', body: before, revision: current.revision });
      reverted.push(label);
    }
    const restored = new Set<string>();
    for (const item of [...change.entries].sort((a, b) => {
      const rank = (entry: typeof a) => entry.kind === 'media' && entry.after ? (entry.after.data as { kind?: string }).kind === 'video' ? 1 : 2 : 0;
      return rank(a) - rank(b);
    })) {
      const { kind, key, before, after } = item;
      const label = `${kind}/${key}`;
      if (revisionOf(before) === revisionOf(after)) continue;
      const entry = store.get(kind, key);
      const current = savedEntry(entry);
      if (!before) {
        if (!current || !entry) continue;
        const uses = entry.kind === 'media' ? mediaUsage(store, entry) : linkedWorks(store, entry);
        if (revisionOf(current) !== revisionOf(after) || uses.length || kind === 'articles' && publishedSnapshots(store).some(snapshot => snapshot.get(kind, key))) { kept.push(label); continue; }
        if (entry.kind === 'media' && 'file' in entry.data) {
          const file = entry.data.file;
          if (!store.list('media').some(item => item.key !== key && 'file' in item.data && item.data.file === file)) rmSync(mediaFile(store, file), { force: true });
        }
        if (kind === 'about' || kind === 'projects' || kind === 'now' || kind === 'site') {
          for (const file of store.files(kind, key)) rmSync(store.path(file), { force: true });
        } else store.remove(kind, key);
        restored.add(label);
        reverted.push(label);
      } else if (!after) {
        if (current) { kept.push(label); continue; }
        if (isWritingCollection(kind) && store.list(kind).some(item => item.data.slug === (before.data as { slug: string }).slug)) { kept.push(label); continue; }
        store.save(kind, key, before);
        for (const asset of change.assets.filter(item => item.key === key)) {
          const file = store.path(`${asset.staging ? '.cairn/media-staging' : 'assets'}/${asset.file}`);
          const backup = store.path(`.cairn/operations/${id}/${asset.file}`);
          if (existsSync(backup) && !existsSync(file)) { mkdirSync(dirname(file), { recursive: true }); renameSync(backup, file); }
        }
        restored.add(label);
        reverted.push(label);
      } else if (current) {
        const merged = mergeFields(after, before, current, report(label)) as z.infer<typeof savedValues>;
        store.save(kind, key, merged);
        restored.add(label);
      } else kept.push(label);
    }
    for (const item of change.origins) {
      if (!restored.has(`articles/${item.id}`)) continue;
      const current = getOrigin(store, item.id, item.locale);
      const file = store.path(originPath(item.id, item.locale));
      if (revisionOf(current) !== revisionOf(item.after)) continue;
      if (item.before) writeJson(file, item.before);
      else rmSync(file, { force: true });
    }
    rmSync(path);
    rmSync(store.path(`.cairn/operations/${id}`), { recursive: true, force: true });
    return { reverted, kept };
  });
}

export const selectionHelp = '在预览页点击「点选内容」，选中元素后点击「交给助手」。';

export class WorkbenchCommands {
  readonly visitor: TrackedCandidatePreview;

  constructor(visitor = new TrackedCandidatePreview()) { this.visitor = visitor; }

  async run(store: ContentStore, command: z.output<typeof localCommand>, activeSessions?: ReadonlySet<string>) {
    switch (command.action) {
      case 'status': return siteStatus(store);
      case 'list': return listContent(store, command);
      case 'get': return getContent(store, command);
      case 'read': return readContent(store, command.target);
      case 'publish-check': if (!command.input) return publishPlan(store); break;
      case 'preferences': if (command.input.subaction === 'get' || command.input.subaction === 'propose') return runPreferenceCommand(store, command.input); break;
      case 'selection': return { selection: null, message: selectionHelp };
      case 'proposals': return listProposals(store, command.session, activeSessions);
    }
    if (isExampleWorkspace(store.root)) throw new StudioError(403, '请先建立自己的站点');
    switch (command.action) {
      case 'save': return withEditLock(store, () => saveContent(store, command));
      case 'delete': return withEditLock(store, () => deleteContent(store, command));
      case 'reorder': return withEditLock(store, () => reorderContent(store, command));
      case 'import-media': return withEditLock(store, () => importMedia(store, command.path));
      case 'import-notes': return command.rows ? withEditLock(store, () => importNotes(store, command)) : importNotes(store, command);
      case 'undo': return undoContent(store, command.id);
      case 'preferences': return withEditLock(store, () => {
        const before = preferenceSnapshot(store);
        const result = runPreferenceCommand(store, command.input);
        const after = preferenceSnapshot(store);
        return revisionOf(before) === revisionOf(after) ? result : { ...result, ...recordOperation(store, { preferences: { before, after } }) };
      });
      case 'publish-prepare': case 'publish-check': {
        if (!command.input) return publishPlan(store);
        if (command.action === 'publish-check' && this.visitor.running && !this.visitor.preflight) {
          throw new StudioError(409, '作者正在确认发布访客版，请关闭发布候选后再生成预检预览');
        }
        const active = command.action === 'publish-check' ? publicationStatus(store).last?.receipt : undefined;
        const input = command.action === 'publish-check' ? {
          ...command.input,
          accountId: command.input.accountId ?? (active?.worker === command.input.worker ? active?.accountId : undefined),
          url: command.input.url ?? (store.site().url ? undefined : active?.url || 'http://127.0.0.1'),
        } : command.input;
        try {
          const result = await prepareCandidate(store, this.visitor, input, command.action === 'publish-prepare' ? cloudVersion : undefined);
          this.visitor.preflight = command.action === 'publish-check';
          return result;
        }
        catch (error) {
          if (!(error instanceof UnresolvedPublishDependencies)) throw error;
          return { status: 'needs-resolutions', dependencies: error.dependencies };
        }
      }
      case 'apply': case 'discard': case 'propose': case 'end-session': return runEdit(store, command, activeSessions);
      default: throw new StudioError(400, '请先打开 Cairn 本机服务');
    }
  }
}

export class TrackedCandidatePreview extends CandidatePreview {
  running = false;
  preflight = false;
  override async start(...args: Parameters<CandidatePreview['start']>) {
    const url = await super.start(...args);
    this.running = true;
    this.preflight = false;
    return url;
  }
  override async stop() {
    await super.stop();
    this.running = false;
  }
}

export class LocalCommands extends WorkbenchCommands {
  private binding?: { store: ContentStore; connection: Connection };
  private sessions = new Set<string>();
  private studioWindows = new Set<string>();

  private readonly changed?: (store: ContentStore, change: Omit<WorkspaceEvent, 'workspaceId' | 'at'>) => void;

  constructor(visitor?: TrackedCandidatePreview, changed?: LocalCommands['changed']) {
    super(visitor);
    this.changed = changed;
  }

  openedStudio(windowId = 'default') { this.studioWindows.add(windowId); }
  closedStudio(windowId = 'default') { this.studioWindows.delete(windowId); }

  bind(store: ContentStore, port: number, owner: Connection['owner']) {
    this.unbind();
    if (isExampleWorkspace(store.root)) return;
    cleanupStaleProposals(store);
    const connection = { port, owner, token: randomBytes(32).toString('hex'), pid: process.pid };
    privateDirectory(store.root);
    writeFileSync(connectionFile(store), JSON.stringify(connection), { mode: 0o600 });
    this.binding = { store, connection };
  }

  unbind() {
    const binding = this.binding;
    this.binding = undefined;
    if (binding) {
      const { store, connection } = binding;
      if (connectionFor(store)?.token === connection.token) rmSync(connectionFile(store), { force: true });
      for (const session of this.sessions) discardSession(store, session);
    }
    this.sessions.clear();
    this.studioWindows.clear();
  }

  async dispatch(store: ContentStore, preview: Preview, header: string | undefined, input: unknown) {
    const binding = this.binding;
    if (binding?.store !== store || header !== `Bearer ${binding.connection.token}`) {
      throw new StudioError(403, '工作台的站点连接已失效，请重新连接');
    }
    const command = parseLocalCommand(input);
    if (command.action === 'preview-stop' || command.action === 'preview' && command.stop) {
      const session = command.action === 'preview' ? command.session : 'local';
      if (this.studioWindows.size || [...this.sessions].some(id => id !== session) || this.visitor.running) {
        throw new StudioError(409, '工作台窗口或访客版仍在使用，请先关闭后再停止预览');
      }
      await preview.stop();
      return { stopped: true };
    }
    switch (command.action) {
      case 'connection': return { id: hash(store.root), name: store.site().name };
      case 'preview': {
        const proposal = command.proposal && readProposal(store, command.proposal);
        if (proposal && (proposal.session !== command.session || proposal.siteId !== hash(store.root))) throw new StudioError(403, '提案属于另一个站点或会话');
        const changed = await syncWriting(new MediaLibrary(store, false));
        const base = await preview.start(store.root, writingPaths(store));
        const address = new URL(command.route ? `./${command.route.replace(/^\/+/, '')}` : '', base);
        if (command.entry) {
          const { kind, id } = command.entry;
          const entry = store.getValid(kind, id);
          if (entry) address.pathname = `${address.pathname.replace(/\/+$/, '')}/${encodeURIComponent(entry.data.slug)}/`;
        }
        if (proposal) {
          address.searchParams.set('cairn-proposal', proposal.id);
          address.searchParams.set('cairn-session', command.session);
        }
        const hashParams = new URLSearchParams({ 'cairn-session': command.session });
        if (command.scrollY !== undefined && command.scrollY > 0) hashParams.set('cairn-scroll', String(Math.round(command.scrollY)));
        address.hash = hashParams.toString();
        if (this.binding !== binding) throw new StudioError(403, '工作台的站点连接已失效，请重新连接');
        this.sessions.add(command.session);
        if (changed) this.changed?.(store, { kind: 'articles', source: 'external' });
        if (command.refresh || changed) await preview.notifyContentChanged();
        return {
          url: address.href,
          studioUrl: `http://127.0.0.1:${binding.connection.port}/`,
          studioKey: studioKeyForRoute(store, address.pathname),
          siteId: hash(store.root),
          session: command.session,
          proposals: listProposals(store, command.session, this.sessions).map(item => ({ id: item.id, label: item.label, count: item.changes.length })),
          viewState: preview.viewState(command.session) ?? null,
        };
      }
      case 'selection': {
        if (command.clear) preview.clearSelection(command.session, true);
        const viewState = preview.viewState(command.session) ?? null;
        const studioKey = studioKeyForRoute(store, viewState?.route);
        if (command.viewOnly) return { viewState, studioKey };
        const selection = preview.selection(command.session);
        if (!selection) return { selection: null, message: selectionHelp, viewState, studioKey };
        let current;
        try { current = readField(store, selection.target); }
        catch (error) { if (!(error instanceof StudioError) || error.statusCode !== 404) throw error; }
        return {
          selection: { ...selection, label: selection.label ?? targetLabel(selection.target, selection.displayedLocale) },
          current, siteId: hash(store.root), viewState, studioKey,
        };
      }
      case 'quote': return { accepted: preview.quoteSelection(command.session, command) };
      case 'end-session': {
        this.sessions.delete(command.session);
        preview.endSession(command.session);
        return super.run(store, command, this.sessions);
      }
      case 'shutdown': {
        if (binding.connection.owner === 'studio') throw new StudioError(403, '请从工作台关闭此进程');
        return { shutdown: !this.sessions.size && !this.studioWindows.size && !this.visitor.running };
      }
      default: {
        const result = await super.run(store, command, this.sessions);
        switch (command.action) {
          case 'save': {
            const kind = command.kind === 'appearance' ? 'theme' : command.kind === 'categories' ? 'site' : command.kind;
            const revision = result && 'revision' in result ? result.revision : undefined;
            this.changed?.(store, { kind, key: kind === 'now' || kind === 'site' ? 'index' : command.id ?? 'index', revision, source: 'local' });
            await preview.notifyContentChanged();
            break;
          }
          case 'delete': case 'reorder': case 'import-media': case 'import-notes': case 'apply': case 'undo': {
            if (command.action === 'import-notes' && !command.rows) break;
            this.changed?.(store, { kind: 'workspace', source: 'local' });
            await preview.notifyContentChanged(command.action === 'apply' ? { clearedProposal: command.id } : undefined);
            break;
          }
          case 'preferences': if (result && 'operationId' in result) this.changed?.(store, { kind: 'preferences', source: 'local' }); break;
        }
        return result;
      }
    }
  }
}
