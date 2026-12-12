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
const undoSchema = z.object({ id: operationId, changes: z.array(recordedChange) });
export const editsInput = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('read'), target: targetSchema }),
  z.strictObject({ action: z.literal('propose'), input: proposalInput }),
  z.strictObject({ action: z.literal('proposals'), session: sessionSchema.default('local') }),
  z.strictObject({ action: z.literal('discard'), id: operationId, session: sessionSchema.default('local') }),
  z.strictObject({ action: z.literal('apply'), id: operationId, session: sessionSchema.default('local'), indexes: z.array(z.number().int().nonnegative()).min(1).optional() }),
  z.strictObject({ action: z.literal('undo'), id: operationId }),
  z.strictObject({ action: z.literal('selection'), session: sessionSchema.default('local'), clear: z.boolean().optional() }),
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
    const value = JSON.stringify({ theme: current.theme, css: current.css });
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
const proposalPath = (store: ContentStore, id: string) => store.path(`${proposals}/${id}.json`);
const undoPath = (store: ContentStore, id: string) => store.path(`.cairn/operations/${id}.json`);
export function readProposal(store: ContentStore, id: string) {
  try { return proposalSchema.parse(readJson(proposalPath(store, id))); }
  catch { throw new StudioError(404, '提案已结束，请重新生成差异'); }
}

export function cleanupStaleProposals(store: ContentStore, activeSessions?: ReadonlySet<string>, maxAgeMs = 24 * 60 * 60_000) {
  const folder = store.path(proposals);
  if (!readdirSyncSafe(folder).length) return 0;
  const siteId = hash(store.root);
  let removed = 0;
  for (const file of readdirSync(folder)) {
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
        if (readProposal(store, id.data).session === session) rmSync(proposalPath(store, id.data), { force: true });
      } catch {
        rmSync(proposalPath(store, id.data), { force: true });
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
    rmSync(proposalPath(store, request.id), { force: true });
    return { discarded: request.id };
  }
  if (request.action === 'propose') {
    const input = request.input;
    const seen = new Set<string>();
    const changes = input.changes.map(change => {
      if (change.target.kind === 'theme') parseAppearanceChange(change.value);
      const current = readField(store, change.target);
      if (current.baseRevision !== change.baseRevision) throw new StudioError(409, '字段已变化，请重新读取后生成差异');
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
    if (input.replace) rmSync(proposalPath(store, input.replace), { force: true });
    return proposal;
  }
  if (request.action === 'undo') {
    let record: z.infer<typeof undoSchema>;
    try { record = undoSchema.parse(readJson(undoPath(store, request.id))); }
    catch { throw new StudioError(404, '找不到这次操作'); }
    const kept: EditTarget[] = [];
    const reverted = record.changes.flatMap(change => {
      if (readField(store, change.target).value === change.value) return [{ ...change, value: change.before }];
      kept.push(change.target);
      return [];
    });
    writeFields(store, reverted);
    rmSync(undoPath(store, record.id));
    return { reverted: reverted.map(change => change.target), kept };
  }
  const proposal = readProposal(store, request.id);
  if (proposal.session !== request.session || proposal.siteId !== hash(store.root)) throw new StudioError(403, '提案属于另一个站点或会话');
  const indexes = new Set(request.indexes ?? proposal.changes.map((_, index) => index));
  if ([...indexes].some(index => index >= proposal.changes.length)) throw new StudioError(400, '提案没有指定的差异');
  const changes = proposal.changes.filter((_, index) => indexes.has(index));
  for (const change of changes) if (readField(store, change.target).baseRevision !== change.baseRevision) throw new StudioError(409, '字段已变化，请重新生成差异');
  const id = randomUUID();
  writeFields(store, changes);
  writeJson(undoPath(store, id), { id, changes });
  const remaining = proposal.changes.filter((_, index) => !indexes.has(index));
  if (remaining.length) writeJson(proposalPath(store, proposal.id), { ...proposal, changes: remaining });
  else rmSync(proposalPath(store, proposal.id));
  return { id, applied: changes.map(change => change.target), remaining: remaining.length };
}

export function runEdit(store: ContentStore, request: z.infer<typeof editsInput>, activeSessions?: ReadonlySet<string>) {
  if (request.action === 'read' || request.action === 'selection') return edit(store, request, activeSessions);
  privateDirectory(store.root);
  const lock = store.path('.cairn/edit.lock');
  let descriptor: number;
  try { descriptor = openSync(lock, 'wx'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new StudioError(409, '此站点正在写入，请稍后继续');
    throw error;
  }
  try { return edit(store, request, activeSessions); }
  finally { closeSync(descriptor); rmSync(lock, { force: true }); }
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
    let record: z.infer<typeof undoSchema>;
    try { record = undoSchema.parse(readJson(store.path(`.cairn/operations/${file}`))); } catch { continue; }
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
