import { existsSync, statSync } from 'node:fs';
import { visit } from 'unist-util-visit';
import { artalkBaseUrl, artalkEnabled, collections, localize, parseIntroMarkdown, parseMarkdown, resolveTranslation, umamiEnabled, writingPages } from '@cairn/shared';
import type { Collection } from '@cairn/shared';
import { markdownGameReferences } from '@cairn/shared/markdown';
import { compareNotes } from '@cairn/shared/node';
import { notesPageSize, notesRoute, parsePublicRoute } from '@cairn/shared/routes';
import type { Entry, Overview, PendingChange } from '../contracts.ts';
import { hash } from './fs-utils.ts';
import { overviewStats } from './insights.ts';
import { moeriseConfigured, r2Configured, readSettings, translationConfigured } from './local-settings.ts';
import { describeChange, planPublish, validate } from './publish.ts';
import { kinds, markdownBody } from './store.ts';
import type { ContentStore } from './store.ts';
import { validateThemeFile } from './appearance.ts';
import { validationMessage } from './validation.ts';
import { isExampleWorkspace } from './workspace-paths.ts';

function contentCounts(entries: Entry[]) {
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

export function linkedWorkDetails(store: ContentStore, entry: Entry, readable = true) {
  const unlinkable: string[] = [];
  const blocking: string[] = [];
  const title = (value: { zh?: string; en?: string }, fallback: string) => value.zh?.trim() || value.en?.trim() || fallback;
  if (entry.kind === 'games' || entry.kind === 'articles') {
    for (const item of store.get('now', 'index')?.data ?? []) {
      if ((entry.kind === 'games' ? item.gameId : item.postId) !== entry.data.id) continue;
      const references = entry.kind === 'articles' ? unlinkable : blocking;
      references.push(readable ? `首页近况「${title(item.text, item.id)}」` : `首页近况 ${item.id}`);
    }
    if (entry.kind === 'articles') {
      for (const { key, data } of store.list('games')) if (data.postId === entry.data.id) {
        unlinkable.push(readable ? `游戏「${title(data.title, data.id)}」` : `游戏 ${key}`);
      }
    }
  }
  if (entry.kind === 'games') {
    for (const item of [...store.list('articles'), ...store.list('gallery'), store.get('about', 'index'), store.get('projects', 'index'), ...store.list('notes')]) {
      if (!item) continue;
      const body = item.kind === 'notes' ? item.data.text : item.body;
      if (Object.values(body ?? {}).some(text => markdownGameReferences(markdownBody(text)).some(game => game.gameId === entry.data.id))) {
        blocking.push(`${item.kind}/${item.key}`);
      }
    }
  }
  if (entry.kind === 'articles' || entry.kind === 'gallery') {
    const site = store.site();
    const base = new URL(site.url || 'http://cairn.local');
    const linksTo = (target: string, path = '/') => {
      const url = URL.parse(target, new URL(path, base));
      if (url?.origin !== base.origin) return false;
      const routeEntry = parsePublicRoute(url.pathname).entry;
      return routeEntry?.kind === entry.kind && routeEntry.slug === entry.data.slug;
    };
    const languages = site.bilingual ? ['zh', 'en'] as const : ['zh'] as const;
    let introLink = false;
    for (const locale of languages) parseIntroMarkdown(localize(site.description, locale), url => {
      if (linksTo(url)) introLink = true;
    });
    if (introLink) blocking.push('首页介绍');
    for (const link of [...site.social, ...site.footer]) if (linksTo(link.url)) blocking.push('首页外链');
    const notes = store.list('notes');
    const noteRoutes = new Map(notes.filter(item => item.data.status === 'published').sort((a, b) => compareNotes(a.data, b.data))
      .map((item, index) => [item.key, notesRoute(1 + Math.floor(index / notesPageSize))]));
    for (const item of [...store.list('articles'), ...store.list('gallery'), store.get('about', 'index'), store.get('projects', 'index'), ...notes]) {
      if (!item || (item.kind === entry.kind && item.key === entry.key)) continue;
      const route = item.kind === 'articles' ? `writing/${item.data.slug}`
        : item.kind === 'gallery' ? `gallery/${item.data.slug}`
        : item.kind === 'notes' ? noteRoutes.get(item.key) ?? 'notes' : item.kind;
      if (languages.some(locale => {
        const path = `/${locale === 'en' ? 'en/' : ''}${route}/`;
        const body = item.kind === 'notes' ? localize(item.data.text, locale) : resolveTranslation(item.body ?? {}, locale).body;
        let found = false;
        visit(parseMarkdown(body), ['link', 'definition'], node => { if ((node.type === 'link' || node.type === 'definition') && linksTo(node.url, path)) found = true; });
        return found;
      })) blocking.push(`${item.kind}/${item.key}`);
    }
  }
  return { unlinkable, blocking };
}

export function linkedWorks(store: ContentStore, entry: Entry) {
  const { unlinkable, blocking } = linkedWorkDetails(store, entry, false);
  return [...unlinkable, ...blocking];
}

function health(store: ContentStore) {
  const issues: string[] = [];
  let entries: Entry[] | undefined;
  for (const check of [() => { entries = validate(store).entries; }, () => validateThemeFile(store.root)]) {
    try { check(); } catch (error) { issues.push(...(validationMessage(error, store.root) ?? (error as Error).message).split('\n').filter(Boolean)); }
  }
  return { issues, entries };
}

export function siteStatus(store: ContentStore) {
  const site = store.site();
  const { issues, entries } = health(store);
  const publication = planPublish(store);
  issues.push(...publication.issues);
  let obsidianBound = false;
  try { obsidianBound = Boolean(readSettings(store.root).obsidianDirectory); }
  catch (error) { issues.push(validationMessage(error, store.root) ?? (error as Error).message); }
  const counts = contentCounts(entries ?? [...collections.flatMap(kind => store.list(kind, true)),
    ...(['now', ...writingPages] as const).flatMap(kind => {
      try { return [store.get(kind, 'index')!]; } catch { return []; }
    })]);
  return { id: hash(store.root), name: site.name, bilingual: site.bilingual, url: site.url || null,
    publication: publication.last ? 'live' : 'new', counts, pendingCount: publication.changes.length, issues: [...new Set(issues)], obsidianBound, example: isExampleWorkspace(store.root) };
}

export function overview(store: ContentStore, id: string, example: boolean, ffmpeg: boolean): Overview {
  if (!existsSync(store.path('site.json'))) {
    return {
      contentDirectory: store.root, workspaceId: id, usingExampleContent: example, siteMissing: true,
      bilingual: true, counts: { articles: 0, gallery: 0, games: 0, notes: 0, media: 0 },
      words: 0, missingEnglish: 0, months: [], issues: [], pending: [], recent: [],
      mediaSummary: { total: 0, r2Published: 0, r2Pending: 0, local: 0 },
      services: {},
      ffmpeg, r2: false, moerise: false, translation: false,
      initialPages: {},
    };
  }
  return store.remember('overview', overviewContent);

  function overviewContent() {
    const issues: string[] = [];
    let publication: ReturnType<typeof validate> | undefined;
    try { publication = validate(store); } catch (error) { issues.push(...(validationMessage(error, store.root) ?? (error as Error).message).split('\n').filter(Boolean)); }
    const read = <T>(load: () => T, fallback: T) => { try { return load(); } catch (error) { if (!issues.length) throw error; return fallback; } };
    const entries = publication?.entries.filter((entry): entry is Entry<Collection> => collections.some(kind => kind === entry.kind))
      ?? collections.flatMap(kind => read(() => store.list(kind), []));
    const plan = read(() => planPublish(store), undefined);
    for (const issue of plan?.issues ?? []) if (!issues.includes(issue)) issues.push(issue);
    const changes = plan?.changes ?? [];
    const pending: PendingChange[] = plan?.last ? changes.map(change => {
      const [kind, key] = change.key.split('/');
      const parsed = kinds.safeParse(kind);
      return { kind: kind === 'assets' ? 'media' : parsed.data ?? 'file', key: parsed.success ? key : change.key,
        label: change.label, deleted: change.action === 'remove', thumbnail: change.thumbnail };
    }) : [];
    let config: ReturnType<typeof readSettings> = {};
    try { config = readSettings(store.root); } catch (error) { issues.push(validationMessage(error, store.root) ?? (error as Error).message); }
    const siteEntry = read(() => store.get('site', 'index'), undefined);
    const site = siteEntry?.data;
    const aboutEntry = read(() => store.get('about', 'index'), undefined);
    const projectsEntry = read(() => store.get('projects', 'index'), undefined);
    const nowEntry = read(() => store.get('now', 'index'), undefined);
    const counts = contentCounts([...entries, ...[aboutEntry, projectsEntry, nowEntry].filter(entry => entry !== undefined)]);
    const mediaSummary = { total: 0, r2Published: 0, r2Pending: 0, local: 0 };
    const r2Pending = new Set(plan?.r2PendingMediaIds);
    for (const { kind, data } of entries) {
      if (kind !== 'media') continue;
      mediaSummary.total++;
      if (r2Pending.has(data.id)) mediaSummary.r2Pending++;
      else if (data.url && data.objectKey) mediaSummary.r2Published++;
      else mediaSummary.local++;
    }
    const albumDates = new Map<string, string>();
    const recent: Overview['recent'] = [];
    for (const entry of [...entries, aboutEntry, projectsEntry, nowEntry]) {
      if (!entry || entry.kind === 'media' || !entry.saved || (entry.kind === 'now' && !entry.data.length) ||
        ((entry.kind === 'about' || entry.kind === 'projects') && !Object.values(entry.body ?? {}).some(body => markdownBody(body).trim()))) continue;
      const { kind, key, label } = describeChange(entry, store);
      const files = store.files(kind, key);
      if (kind === 'now') files.push('site.json');
      const updatedAt = Math.max(...files.map(file => statSync(store.path(file), { throwIfNoEntry: false })?.mtimeMs ?? 0));
      if (entry.kind === 'gallery') albumDates.set(key, entry.data.date ?? new Date(updatedAt).toISOString());
      const status = entry.data && 'status' in entry.data && entry.data.status === 'draft' ? 'draft' : 'published';
      recent.push({ kind, key, label: kind === 'now' ? '首页近况' : label, status, updatedAt });
    }
    recent.sort((a, b) => b.updatedAt - a.updatedAt);

    const hasLocalizedText = (value?: Partial<Record<'zh' | 'en', string>>) =>
      !!(value?.zh?.trim() || value?.en?.trim());
    const profileReady = !!(
      site && (
        hasLocalizedText(site.greeting)
        || hasLocalizedText(site.description)
        || hasLocalizedText(site.author)
        || !!site.email?.trim()
        || site.social.length > 0
        || !!site.avatarMediaId
        || !!site.hero?.light?.mediaId
        || !!site.hero?.dark?.mediaId
      )
    );
    const hasContent = (
      counts.articles > 0
      || counts.games > 0
      || counts.gallery > 0
      || counts.notes > 0
      || (nowEntry?.data.some(item => hasLocalizedText(item.text)) ?? false)
      || (aboutEntry ? Object.values(aboutEntry.body ?? {}).some(body => body.trim().length > 0) : false)
      || (projectsEntry ? Object.values(projectsEntry.body ?? {}).some(body => body.trim().length > 0) : false)
    );

    const umami = site && umamiEnabled(site) ? site.umami : undefined;
    const artalk = site && artalkEnabled(site) ? artalkBaseUrl(site.artalk.server) : undefined;
    const r2 = r2Configured(config.r2) ? config.r2 : undefined;
    const services: Overview['services'] = {
      artalkUrl: artalk ? config.dashboards?.artalk ?? artalk : undefined,
      artalkSite: artalk ? site?.artalk?.site ?? site?.name : undefined,
      umamiMode: umami?.mode,
      umamiUrl: umami ? config.dashboards?.umami ??
        (umami.mode === 'cloud' ? 'https://cloud.umami.is/' : new URL(umami.scriptUrl!).origin) : undefined,
      r2Bucket: r2?.bucket,
      r2DashboardUrl: r2 ? config.dashboards?.r2 ??
        `https://dash.cloudflare.com/${encodeURIComponent(r2.accountId)}/r2/default/buckets/${encodeURIComponent(r2.bucket)}` : undefined,
    };
    return { contentDirectory: store.root, workspaceId: id, usingExampleContent: example, siteName: site?.name, siteUrl: site?.url, avatarMediaId: site?.avatarMediaId,
      profileReady, hasContent,
      bilingual: site?.bilingual ?? true, mediaSummary, recent: recent.slice(0, 8), services,
      counts, ...overviewStats(entries, albumDates), issues, sections: site?.sections, pending,
      publication: plan,
      ffmpeg, r2: !!r2, moerise: moeriseConfigured(config.moerise), translation: translationConfigured(config.translation),
      initialPages: { projects: projectsEntry, about: aboutEntry } };
  }
}
