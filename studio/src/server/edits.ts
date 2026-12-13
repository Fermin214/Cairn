import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, rmSync, statSync } from 'node:fs';
import { z } from 'zod';
import {
  changeSchema, fieldRevision, homeCopyFields, operationId, safeThemeCss, sessionSchema,
  targetSchema, themeCss, themeSchema, validateTheme,
} from '@cairn/shared';
import type { EditTarget } from '@cairn/shared';
import { hash, readJson, StudioError, writeJson } from './fs-utils.ts';
import { privateDirectory } from './local-settings.ts';
import { recordPreferenceClue } from './preferences.ts';
import { appearance, saveAppearance } from './theme-history.ts';
import { canonicalJson } from '../home-fields.ts';
import type { Entry } from '../contracts.ts';
import { lf } from './fs-utils.ts';
import type { ContentStore } from './store.ts';

export const proposalInput = z.strictObject({
  session: sessionSchema.default('local'),
  label: z.string().trim().max(80).optional(),
  changes: z.array(changeSchema).min(1),
  replace: operationId.optional(),
});
const recordedChange = changeSchema.extend({ before: z.string(), affected: z.array(z.string()).optional() });
const proposalSchema = z.object({
  id: operationId,
  session: sessionSchema,
  siteId: z.string(),
  label: z.string().optional(),
  createdAt: z.string().optional(),
  changes: z.array(recordedChange),
});
const legacyUndoSchema = z.object({ id: operationId, changes: z.array(recordedChange) });
export const editsInput = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('read'), target: targetSchema }),
  z.strictObject({ action: z.literal('propose'), input: proposalInput }),
  z.strictObject({ action: z.literal('proposals'), session: sessionSchema.default('local') }),
  z.strictObject({ action: z.literal('discard'), id: operationId, session: sessionSchema.default('local') }),
  z.strictObject({ action: z.literal('apply'), id: operationId, session: sessionSchema.default('local'), indexes: z.array(z.number().int().nonnegative()).min(1).optional() }),
  z.strictObject({ action: z.literal('undo'), id: operationId }),
  z.strictObject({ action: z.literal('selection'), session: sessionSchema.default('local'), clear: z.boolean().optional(), viewOnly: z.boolean().optional() }),
  z.strictObject({ action: z.literal('end-session'), session: sessionSchema }),
]);

const appearanceInputSchema = z.strictObject({ theme: themeSchema, css: z.string().max(100_000) });

function parseAppearanceChange(value: string) {
  let parsed: unknown;
  try { parsed = JSON.parse(value); } catch { throw new StudioError(400, '外观提案须为包含 theme 与 css 的 JSON'); }
  const data = appearanceInputSchema.parse(parsed);
  try {
    themeCss(data.theme);
    if (data.theme.customCss !== false) safeThemeCss(data.css);
  } catch (error) {
    throw new StudioError(400, (error as Error).message);
  }
  const check = validateTheme(data.theme);
  if (check.issues.length) {
    throw new StudioError(400, check.issues.map(issue =>
      `${issue.mode} ${issue.use}：${issue.ratio.toFixed(2)}:1，最低 ${issue.minimum}:1`).join('；'));
  }
  return data;
}

export function readField(store: ContentStore, target: EditTarget) {
  if (target.kind === 'theme') {
    const current = appearance(store);
    const value = JSON.stringify(current);
    return { target, value, baseRevision: fieldRevision(target, value), affected: ['全站外观与主题样式'] };
  }
  const { locale, field } = target;
  if (target.kind === 'articles') {
    const entry = store.get('articles', target.id);
    if (!entry) throw new StudioError(404, `找不到文章 ${target.id}`);
    const fieldName = field as 'title' | 'subtitle' | 'description';
    const value = entry.data[fieldName]?.[locale] ?? '';
    const section = locale === 'en' ? '/en/' : '/';
    return { target, value, baseRevision: fieldRevision(target, value), affected: [section, `${section}writing/`,
      `${section}writing/${entry.data.slug}/`, `${section}rss.xml`] };
  }
  const site = store.site();
  const value = (field === 'author' || field === 'greeting' || field === 'description'
    ? site[field][locale] : site.copy?.[field as typeof homeCopyFields[number]]?.[locale]) ?? '';
  return { target, value, baseRevision: fieldRevision(target, value), affected: field === 'author' ? ['每个网页的页脚与作者信息', 'RSS 条目的作者'] : [locale === 'en' ? '/en/' : '/'] };
}

function matchesFieldRevision(current: ReturnType<typeof readField>, revision: string) {
  return current.baseRevision === revision || current.target.kind === 'theme' &&
    fieldRevision(current.target, canonicalJson(JSON.parse(current.value))) === revision;
}

function writeFields(store: ContentStore, changes: z.infer<typeof changeSchema>[]) {
  const site = store.get('site', 'index')!;
  const articles = new Map<string, NonNullable<ReturnType<typeof readArticle>>>();
  function readArticle(id: string) { return store.get('articles', id); }
  let changedSite = false;
  const localized = (values: Record<string, string | undefined>, locale: string, value: string) => {
    const updated = { ...values };
    if (value) updated[locale] = value;
    else delete updated[locale];
    return updated;
  };
  for (const { target, value } of changes) {
    if (target.kind === 'theme') {
      saveAppearance(store, parseAppearanceChange(value));
      continue;
    }
    const { field, locale } = target;
    if (target.kind === 'articles') {
      const entry = articles.get(target.id) ?? readArticle(target.id)!;
      const fieldName = field as 'title' | 'subtitle' | 'description';
      const next = localized(entry.data[fieldName] ?? {}, locale, value);
      if (fieldName === 'title') {
        entry.data.title = next;
        if (entry.data.status === 'published' && !Object.keys(entry.data.title).length) throw new StudioError(400, '已公开文章至少保留一种语言的标题');
      } else if (fieldName === 'subtitle') {
        entry.data.subtitle = Object.keys(next).length ? next : undefined;
      } else {
        entry.data.description = next;
      }
      articles.set(target.id, entry);
    } else if (field === 'author' || field === 'greeting' || field === 'description') {
      site.data[field] = localized(site.data[field], locale, value);
      changedSite = true;
    } else {
      const key = field as typeof homeCopyFields[number];
      const translated = localized(site.data.copy?.[key] ?? {}, locale, value);
      site.data.copy = { ...site.data.copy, [key]: Object.keys(translated).length ? translated : undefined };
      changedSite = true;
    }
  }
  if (changedSite) store.save('site', 'index', site);
  for (const entry of articles.values()) writeJson(store.path(store.files('articles', entry.key)[0]), entry.data);
}

const proposals = '.cairn/proposals';
const finishedProposal = (store: ContentStore, id: string) => store.path(`.cairn/finished-proposals/${id}.json`);
function finishProposal(store: ContentStore, id: string, ended: 'applied' | 'discarded') {
  writeJson(finishedProposal(store, id), { ended });
  rmSync(proposalPath(store, id));
}
const proposalPath = (store: ContentStore, id: string) => store.path(`${proposals}/${id}.json`);
export const undoPath = (store: ContentStore, id: string) => store.path(`.cairn/operations/${id}.json`);
export function readProposal(store: ContentStore, id: string) {
  try {
    return proposalSchema.parse(readJson(proposalPath(store, id)));
  } catch (error) {
    if (error instanceof StudioError) throw error;
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      if (existsSync(finishedProposal(store, id))) throw new StudioError(409, '提案已采纳或已放弃，请查看剩余提案');
      throw new StudioError(404, '找不到该提案，请先列出提案');
    }
    throw new StudioError(500, '提案文件损坏，请重新生成提案');
  }
}

export function cleanupStaleProposals(store: ContentStore, activeSessions?: ReadonlySet<string>, maxAgeMs = 24 * 60 * 60_000) {
  const folder = store.path(proposals);
  const siteId = hash(store.root);
  let removed = 0;
  for (const file of readdirSyncSafe(store.path('.cairn/finished-proposals'))) {
    const path = store.path(`.cairn/finished-proposals/${file}`);
    if (file.endsWith('.json') && Date.now() - statSync(path).mtimeMs > maxAgeMs) rmSync(path, { force: true });
  }
  for (const file of readdirSyncSafe(folder)) {
    const path = store.path(`${proposals}/${file}`);
    if (!file.endsWith('.json') || Date.now() - statSync(path).mtimeMs <= maxAgeMs) continue;
    if (activeSessions?.size) {
      try {
        const item = proposalSchema.parse(readJson(path));
        if (item.siteId === siteId && activeSessions.has(item.session)) continue;
      } catch {}
    }
    rmSync(path, { force: true });
    removed++;
  }
  return removed;
}

function readdirSyncSafe(folder: string) {
  try { return readdirSync(folder); } catch { return []; }
}

export function listProposals(store: ContentStore, session: string, activeSessions?: ReadonlySet<string>) {
  cleanupStaleProposals(store, activeSessions);
  const siteId = hash(store.root);
  const folder = store.path(proposals);
  return readdirSyncSafe(folder)
    .filter(file => file.endsWith('.json'))
    .flatMap(file => {
      const id = operationId.safeParse(file.replace(/\.json$/, ''));
      if (!id.success) return [];
      try {
        const item = readProposal(store, id.data);
        return item.session === session && item.siteId === siteId ? [item] : [];
      } catch {
        return [];
      }
    });
}

export function discardSession(store: ContentStore, session: string) {
  mkdirSync(store.path(proposals), { recursive: true });
  for (const file of readdirSync(store.path(proposals))) {
    const id = operationId.safeParse(file.replace(/\.json$/, ''));
    if (id.success && file.endsWith('.json')) {
      try {
        if (readProposal(store, id.data).session === session) finishProposal(store, id.data, 'discarded');
      } catch (error) {
        if (!(error instanceof StudioError)) throw error;
      }
    }
  }
}

export function edit(store: ContentStore, request: z.infer<typeof editsInput>, activeSessions?: ReadonlySet<string>) {
  if (request.action === 'read') return readField(store, request.target);
  if (request.action === 'proposals') return listProposals(store, request.session, activeSessions);
  if (request.action === 'selection') return;
  if (request.action === 'end-session') { discardSession(store, request.session); return { ended: true }; }
  if (request.action === 'discard') {
    const proposal = readProposal(store, request.id);
    if (proposal.session !== request.session || proposal.siteId !== hash(store.root)) throw new StudioError(403, '提案属于另一个站点或会话');
    finishProposal(store, request.id, 'discarded');
    return { discarded: request.id };
  }
  if (request.action === 'propose') {
    const input = request.input;
    const seen = new Set<string>();
    const changes = input.changes.map(change => {
      if (change.target.kind === 'theme') parseAppearanceChange(change.value);
      const current = readField(store, change.target);
      if (!matchesFieldRevision(current, change.baseRevision)) throw new StudioError(409, '字段已变化，请重新读取后生成差异');
      if (seen.has(current.baseRevision)) throw new StudioError(400, '同一字段只可提出一项改动');
      seen.add(current.baseRevision);
      return { ...change, before: current.value, affected: current.affected };
    });
    const proposal = {
      siteId: hash(store.root),
      id: randomUUID(),
      session: input.session,
      ...(input.label ? { label: input.label } : {}),
      createdAt: new Date().toISOString(),
      changes,
    };
    if (Buffer.byteLength(`${JSON.stringify(proposal, null, 2)}\n`) > 1024 * 1024) throw new StudioError(400, '提案超过 1 MiB，请拆分作品');
    mkdirSync(store.path(proposals), { recursive: true });
    cleanupStaleProposals(store, activeSessions);
    if (input.replace && readProposal(store, input.replace).session !== input.session) throw new StudioError(403, '提案属于另一个会话');
    if (!input.replace && readdirSync(store.path(proposals)).length >= 3) throw new StudioError(409, '已有三份提案，请放弃或替换一份');
    writeJson(proposalPath(store, proposal.id), proposal);
    if (input.replace) finishProposal(store, input.replace, 'discarded');
    return proposal;
  }
  if (request.action === 'undo') return undoProposal(store, request.id);
  const proposal = readProposal(store, request.id);
  if (proposal.session !== request.session || proposal.siteId !== hash(store.root)) throw new StudioError(403, '提案属于另一个站点或会话');
  const indexes = new Set(request.indexes ?? proposal.changes.map((_, index) => index));
  if ([...indexes].some(index => index >= proposal.changes.length)) throw new StudioError(400, '提案没有指定的差异');
  const changes = proposal.changes.filter((_, index) => indexes.has(index));
  for (const change of changes) if (!matchesFieldRevision(readField(store, change.target), change.baseRevision)) {
    throw new StudioError(409, '字段已变化，请重新生成差异');
  }
  const id = randomUUID();
  const before = changes.some(change => change.target.kind === 'theme') ? appearance(store) : undefined;
  writeFields(store, changes);
  const recorded = changes.map(change => ({ ...change, value: readField(store, change.target).value }));
  writeJson(undoPath(store, id), { id, changes: recorded, ...(before ? { appearance: { before, after: appearance(store) } } : {}) });
  const remaining = proposal.changes.filter((_, index) => !indexes.has(index));
  if (remaining.length) writeJson(proposalPath(store, proposal.id), { ...proposal, changes: remaining });
  else finishProposal(store, proposal.id, 'applied');
  return { id, applied: changes.map(change => change.target), remaining: remaining.length };
}

export function withEditLock<T>(store: ContentStore, write: () => T): T {
  privateDirectory(store.root);
  const lock = store.path('.cairn/edit.lock');
  let descriptor: number;
  try { descriptor = openSync(lock, 'wx'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new StudioError(409, '此站点正在写入，请稍后继续');
    throw error;
  }
  const release = () => { closeSync(descriptor); rmSync(lock, { force: true }); };
  let pending = false;
  try {
    const result = write();
    if (result instanceof Promise) {
      pending = true;
      return result.finally(release) as T;
    }
    return result;
  } finally { if (!pending) release(); }
}

export function runEdit(store: ContentStore, request: z.infer<typeof editsInput>, activeSessions?: ReadonlySet<string>) {
  if (request.action === 'read' || request.action === 'selection' || request.action === 'proposals') return edit(store, request, activeSessions);
  return withEditLock(store, () => edit(store, request, activeSessions));
}

type Fields = Record<string, unknown>;
const fields = (value: unknown): value is Fields => value !== null && typeof value === 'object' && !Array.isArray(value);
const equal = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);

function keyedItems(value: unknown) {
  if (!Array.isArray(value)) return;
  const entries = new Map<string, Fields>();
  for (const item of value) {
    if (!fields(item)) return;
    const key = item.id ?? item.key;
    if (typeof key !== 'string' || entries.has(key)) return;
    entries.set(key, item);
  }
  return entries;
}

export function mergeFields(before: unknown, next: unknown, disk: unknown, report: (path: string, conflict: boolean) => void, path = ''): unknown {
  if (equal(before, next)) return disk;
  if (Array.isArray(before) && Array.isArray(next) && Array.isArray(disk)) {
    const previous = keyedItems(before), incoming = keyedItems(next), current = keyedItems(disk);
    if (previous && incoming && current) {
      const common = (items: Map<string, Fields>) => [...items.keys()].filter(key => previous.has(key) && incoming.has(key) && current.has(key));
      const oldOrder = common(previous), nextOrder = common(incoming), diskOrder = common(current);
      const order = mergeFields(oldOrder.join('\n'), nextOrder.join('\n'), diskOrder.join('\n'), report, `${path}.顺序`);
      const keys = [...current.keys()];
      if (order === nextOrder.join('\n') && !equal(diskOrder, nextOrder)) {
        let index = 0;
        for (const [position, key] of keys.entries()) if (diskOrder.includes(key)) keys[position] = nextOrder[index++];
      }
      for (const [index, key] of [...incoming.keys()].entries()) {
        if (current.has(key) || previous.has(key)) continue;
        const nextKey = [...incoming.keys()].slice(index + 1).find(id => keys.includes(id));
        keys.splice(nextKey ? keys.indexOf(nextKey) : keys.length, 0, key);
      }
      for (const key of previous.keys()) if (!current.has(key) && incoming.has(key)) keys.push(key);
      return keys.flatMap(key => {
        const old = previous.get(key), replacement = incoming.get(key), actual = current.get(key);
        const itemPath = `${path}.${key}`;
        if (old && replacement && actual) return [mergeFields(old, replacement, actual, report, itemPath)];
        if (equal(old, replacement)) return actual ?? [];
        const conflict = !equal(old, actual) && !equal(replacement, actual);
        report(itemPath, conflict);
        return (conflict ? actual : replacement) ?? [];
      });
    }
  }
  if (fields(disk) && (fields(before) || before === undefined) && (fields(next) || next === undefined)) {
    const previous: Fields = fields(before) ? before : {};
    const incoming: Fields = fields(next) ? next : {};
    const keys = new Set([...Object.keys(previous), ...Object.keys(incoming), ...Object.keys(disk)]);
    const merged = Object.fromEntries([...keys].map(key => [key, mergeFields(previous[key], incoming[key], disk[key], report, path ? `${path}.${key}` : key)])
      .filter(([, value]) => value !== undefined));
    return !Object.keys(merged).length && next === undefined ? undefined : merged;
  }
  const conflict = !equal(before, disk) && !equal(next, disk);
  report(path, conflict);
  return conflict ? disk : next;
}

export type EntityValues = { data?: unknown; body?: { zh?: string; en?: string } };
export const entryValues = (entry: Entry | undefined) => entry && { data: entry.data, body: entry.body };

export function mergeEntry(entry: Entry | undefined, input: EntityValues & { baseRevision?: string; before?: EntityValues }, requireVersion = true) {
  const { before, baseRevision } = input;
  const body = input.body && Object.fromEntries(Object.entries(input.body).map(([locale, value]) => [locale, lf(value)]));
  const disk = entryValues(entry);
  if (!entry?.saved) {
    if ((baseRevision || before) && (!baseRevision || entry?.revision !== baseRevision)) {
      throw new StudioError(409, '条目已被删除，请核对本地草稿');
    }
    return { data: input.data, body };
  }
  if (baseRevision === entry.revision || !requireVersion && !before && !baseRevision) return { data: input.data ?? disk?.data, body };
  if (!before) throw new StudioError(409, '条目已在别处修改，请重新读取版本。你的输入已保留。');
  const conflicts: string[] = [];
  const report = (path: string, conflict: boolean) => { if (conflict) conflicts.push(path); };
  const data = input.data === undefined ? disk?.data : mergeFields(before.data, input.data, disk?.data, report, 'data');
  const mergedBody = body && Object.fromEntries(Object.entries(body).map(([locale, next]) => {
    const key = locale as 'zh' | 'en';
    return [locale, mergeFields(before.body?.[key] ?? '', next, disk?.body?.[key] ?? '', report, `body.${locale}`)];
  }));
  if (conflicts.length) throw new StudioError(409, `${conflicts.join('、')} 已在别处修改。你的输入已保留。`);
  return { data, body: mergedBody };
}

function undoProposal(store: ContentStore, id: string) {
  const path = undoPath(store, id);
  if (!existsSync(path)) throw new StudioError(404, '找不到这次操作');
  const record = legacyUndoSchema.extend({ appearance: z.object({ before: appearanceInputSchema, after: appearanceInputSchema }).optional() }).parse(readJson(path));
  const kept: (EditTarget | string)[] = [];
  const reverted: (EditTarget | string)[] = [];
  const writes: z.infer<typeof changeSchema>[] = [];
  for (const change of record.changes) {
    const { target } = change;
    if (target.kind === 'theme') {
      const before = record.appearance?.before ?? appearanceInputSchema.parse(JSON.parse(change.before));
      const after = record.appearance?.after ?? appearanceInputSchema.parse(JSON.parse(change.value));
      const merged = mergeFields(after, before, appearance(store), (field, conflict) => (conflict ? kept : reverted).push(`appearance.${field}`));
      saveAppearance(store, appearanceInputSchema.parse(merged));
    } else if (target.kind === 'articles' && !store.get('articles', target.id) || readField(store, target).value !== change.value) {
      kept.push(target);
    } else {
      reverted.push(target);
      writes.push({ ...change, value: change.before });
    }
  }
  writeFields(store, writes);
  rmSync(path);
  return { reverted, kept };
}

export function recordArticleRefinementClues(
  store: ContentStore,
  key: string,
  after: { title?: Record<string, string | undefined>; subtitle?: Record<string, string | undefined>; description?: Record<string, string | undefined> },
) {
  const opsDir = store.path('.cairn/operations');
  if (!existsSync(opsDir)) return;
  for (const file of readdirSyncSafe(opsDir)) {
    if (!file.endsWith('.json')) continue;
    let record: z.infer<typeof legacyUndoSchema>;
    try { record = legacyUndoSchema.parse(readJson(store.path(`.cairn/operations/${file}`))); } catch { continue; }
    for (const change of record.changes) {
      if (change.target.kind !== 'articles' || change.target.id !== key) continue;
      const nextValue = after[change.target.field]?.[change.target.locale]?.trim() ?? '';
      if (!nextValue || nextValue === change.value.trim()) continue;
      if (change.target.field === 'description' && change.value.trim().length >= 25 && nextValue.length <= Math.min(35, Math.floor(change.value.trim().length * 0.6))) {
        recordPreferenceClue(store, {
          signature: 'concise-summary',
          partition: '写作口吻',
          statement: '文章摘要简短精炼',
          workKey: `articles:${key}`,
        });
      }
      if (/[!！]/.test(change.value) && !/[!！]/.test(nextValue)) {
        recordPreferenceClue(store, {
          signature: 'no-exclamation',
          partition: '禁忌',
          statement: '文章标题与摘要不使用感叹号',
          workKey: `articles:${key}`,
        });
      }
    }
  }
}
