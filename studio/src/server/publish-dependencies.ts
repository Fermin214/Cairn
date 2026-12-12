import { existsSync, readFileSync } from 'node:fs';
import { visit } from 'unist-util-visit';
import { contentAssetPath, parseMarkdown, sectionVisibility } from '@cairn/shared';
import type { DependencyChoice, PublishDependency } from '../contracts.ts';
import { hash, readJson, readText, writeJson, writeText } from './fs-utils.ts';
import { freezeContent } from './publication-state.ts';
import type { Selection } from './publication-state.ts';
import type { ContentStore } from './store.ts';

function signature(store: ContentStore, key: string) {
  const entry = store.get('media', key);
  if (!entry) return;
  const media = entry.data;
  if (!('file' in media)) return JSON.stringify(media);
  const file = contentAssetPath(store.root, media.file, media.status === 'draft');
  const { status, ...metadata } = media;
  return JSON.stringify(metadata) + (existsSync(file) ? hash(readFileSync(file)) : '');
}

function rewriteMarkdown(body: string, remove: (url: string) => boolean) {
  const tree = parseMarkdown(body);
  const definitions = new Map<string, string>();
  visit(tree, 'definition', node => { if (!definitions.has(node.identifier)) definitions.set(node.identifier, node.url); });
  const patches: { start: number; end: number; text: string }[] = [];
  visit(tree, ['image', 'imageReference', 'link', 'linkReference'], node => {
    if (!('url' in node || 'identifier' in node)) return;
    const url = 'url' in node ? node.url : definitions.get(node.identifier);
    if (!url || !remove(url) || node.position?.start.offset === undefined || node.position.end.offset === undefined) return;
    const text = 'alt' in node ? node.alt ?? '' : 'children' in node ? node.children.map(child =>
      body.slice(child.position?.start.offset, child.position?.end.offset)).join('') : '';
    patches.push({ start: node.position.start.offset, end: node.position.end.offset, text });
    return 'skip';
  });
  return patches.sort((a, b) => b.start - a.start).reduce((value, patch) => value.slice(0, patch.start) + patch.text + value.slice(patch.end), body);
}

function detachMedia(value: unknown, id: string): unknown {
  if (Array.isArray(value)) return value.map(item => detachMedia(item, id));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).flatMap(([key, item]) => {
    if ((key === 'mediaId' || key.endsWith('MediaId')) && item === id) return [];
    if (item && typeof item === 'object' && 'mediaId' in item && item.mediaId === id) return [];
    return [[key, detachMedia(item, id)]];
  }));
}

export function resolvePublishDependencies(store: ContentStore, frozen: ContentStore, base: ContentStore | undefined,
  selection: Selection[], full: boolean, url: string, decisions: Record<string, DependencyChoice>) {
  const select = [...selection];
  const expanded = new Set<string>();
  const media = new Set<string>();
  const keptMedia = new Set<string>();
  const files = new Set<string>();
  const review = new Map<string, PublishDependency>();
  const impacts = new Map<string, string>();
  const selected = (kind: Selection['kind'], id: string, part?: string) => select.some(item => item.kind === kind && item.id === id && (!item.part || !part || item.part === part));
  const choose = (key: string, label: string, choices: DependencyChoice[], fallback: DependencyChoice) => {
    const id = hash(key).slice(0, 20);
    review.set(id, { id, label, choices });
    const value = choices.includes(decisions[id]) ? decisions[id] : fallback;
    impacts.set(id, `${label} · ${{ keep: '保留旧值', remove: '解除引用', publish: '一并发布' }[value]}`);
    return value;
  };
  const sourceArticles = store.list('articles', true);
  let repeat: boolean;
  do {
    repeat = false;
    freezeContent(store, frozen, base, select, full, url, true);
    const site = frozen.site();
    const writingPublic = sectionVisibility(site, 'writing').public;
    const published = frozen.list('articles');
    const available = new Set(writingPublic ? published.map(item => item.data.id) : []);
    const working = new Map(sourceArticles.map(item => [item.data.id, item]));
    const gamesPublic = sectionVisibility(site, 'games').public;
    const activeGames = new Set(gamesPublic ? frozen.list('games').map(item => item.key) : []);
    const workingGames = new Map(store.list('games', true).map(item => [item.key, item]));
    const resolveLink = (from: string, name: string, target: string, old = false, kind: 'articles' | 'games' = 'articles') => {
      const targetEntry = (kind === 'articles' ? working : workingGames).get(target);
      const canPublish = targetEntry && (kind === 'articles' ? writingPublic : gamesPublic);
      const show = `${name} 引用「${targetEntry?.data.title.zh || targetEntry?.data.title.en || target}」`;
      const choice = choose(`link:${from}:${kind}:${target}`, show, [...(old ? ['keep' as const] : []), 'remove', ...(canPublish ? ['publish' as const] : [])], old ? 'keep' : 'remove');
      if (choice === 'publish' && canPublish && !expanded.has(`${kind}:${target}`)) {
        expanded.add(`${kind}:${target}`); select.push({ kind, id: target }); repeat = true;
      }
      return choice !== 'keep';
    };
    const now = frozen.get('now', 'index')!.data;
    const oldNow = base?.get('now', 'index')?.data ?? [];
    for (const item of now) {
      const kind = item.postId ? 'articles' : 'games';
      const target = item.postId ?? item.gameId;
      if (!target || (kind === 'articles' ? available : activeGames).has(target)) continue;
      const old = oldNow.find(value => value.id === item.id);
      const keep = !!old && (!!old.postId && available.has(old.postId) || !!old.gameId && activeGames.has(old.gameId));
      const prior = resolveLink(`now:${item.id}`, item.text.zh || item.text.en || item.id, target, keep, kind) ? undefined : old;
      item.postId = prior?.postId;
      item.gameId = prior?.gameId;
    }
    writeJson(frozen.path('now.json'), now);
    for (const game of frozen.list('games')) {
      const target = game.data.postId;
      if (!target || available.has(target)) continue;
      const old = base?.get('games', game.key)?.data.postId;
      const next = resolveLink(`games:${game.key}`, game.data.title.zh || game.data.title.en || game.key, target, !!old && available.has(old)) ? undefined : old;
      writeJson(frozen.path(frozen.files('games', game.key)[0]), { ...game.data, postId: next });
    }
    const paths = new Map([...base?.list('articles') ?? [], ...sourceArticles, ...published].map(item => [item.data.slug, item.data.id]));
    for (const kind of ['articles', 'gallery', 'about', 'projects'] as const) {
      const entries = kind === 'about' || kind === 'projects' ? [frozen.get(kind, 'index')!] : frozen.list(kind);
      for (const entry of entries) for (const locale of ['zh', 'en'] as const) {
        const path = frozen.files(kind, entry.key).find(path => path.endsWith(`/${locale}.md`))!;
        const body = readText(frozen.path(path));
        if (!body) continue;
        const next = rewriteMarkdown(body, href => {
          const [, slug] = href.match(/^\/(?:en\/)?writing\/([a-z0-9-]+)\/?(?:[#?].*)?$/) ?? [];
          const target = paths.get(slug);
          if (slug && (!published.some(item => item.data.slug === slug) || !writingPublic)) {
            return resolveLink(path, 'title' in (entry.data ?? {}) ? String((entry.data as { title: { zh?: string; en?: string } }).title.zh ?? entry.key) : kind, target ?? slug);
          }
          return false;
        });
        if (next !== body) writeText(frozen.path(path), next);
      }
    }
  } while (repeat);

  const site = frozen.site();
  const currentSite = store.site();
  const oldSite = base?.site();
  for (const kind of ['articles', 'gallery'] as const) {
    const field = kind === 'articles' ? 'articleCategories' : 'albumCategories';
    const entries = frozen.list(kind);
    const previous = new Map(oldSite?.[field].map(item => [item.id, item]) ?? []);
    const working = new Map(currentSite[field].map(item => [item.id, item]));
    const categorySelected = full || selected('site', 'categories');
    for (const id of new Set(entries.map(item => item.data.category))) {
      const dependents = entries.filter(item => item.data.category === id);
      const before = previous.get(id);
      const after = working.get(id);
      const others = dependents.filter(item => !full && !selected(kind, item.key));
      files.add('site.json');
      const change = categorySelected ? !after || !!others.length && before && JSON.stringify(before) !== JSON.stringify(after) : !!oldSite && !before && !!after;
      if (!change) continue;
      const choice = choose(`${field}:${id}`, `分类「${after?.label.zh || before?.label.zh || id}」涉及 ${dependents.length} 项作品`,
        [...(before || dependents.every(item => base?.get(kind, item.key)) ? ['keep' as const] : []), 'remove', 'publish'], before ? 'keep' : 'publish');
      if (choice === 'keep' && before) site[field] = [...site[field].filter(item => item.id !== id), before];
      else if (choice === 'publish' && after) site[field] = [...site[field].filter(item => item.id !== id), after];
      else for (const item of dependents) {
        const old = base?.get(kind, item.key)?.data.category;
        const local = store.getValid(kind, item.key)?.data.category;
        const category = (choice === 'publish' ? local && working.has(local) && local : choice === 'keep' ? old : undefined) || site[field].find(item => item.id !== id)?.id;
        if (!category) continue;
        const metadata = frozen.files(kind, item.key)[0];
        files.add(metadata);
        writeJson(frozen.path(metadata), { ...item.data, category });
        const definition = working.get(category) ?? previous.get(category);
        if (definition && !site[field].some(item => item.id === category)) site[field].push(definition);
      }
      if ((choice === 'remove' || choice === 'publish' && !after) && site[field].length > 1 && !frozen.list(kind).some(item => item.data.category === id)) {
        site[field] = site[field].filter(item => item.id !== id);
      }
    }
  }
  writeJson(frozen.path('site.json'), site);
  const refs = frozen.references();
  const oldRefs = base?.references();
  for (const id of new Set([...refs.values()].flatMap(ids => [...ids]))) {
    if (!base || ![...oldRefs?.values() ?? []].some(ids => ids.has(id))) continue;
    const before = signature(base, id);
    const after = signature(store, id);
    if (!before || !after || before === after) continue;
    const affected = [...refs].filter(([, ids]) => ids.has(id)).map(([path]) => path);
    const changed = affected.filter(path => {
      const [kind, filename, file] = path.split('/');
      if (kind === 'site.json' || kind === 'now.json') return full || select.some(item => item.kind === (kind === 'site.json' ? 'site' : 'now'));
      if (kind === 'pages') return full || selected(filename === 'about' ? 'about' : 'projects', 'index', file?.slice(0, -3));
      const group = kind as 'articles' | 'gallery' | 'games' | 'notes';
      return full || selected(group, filename.replace(/\.json$/, ''), file === 'meta.json' ? 'shared' : file?.slice(0, -3));
    });
    if (!changed.length) continue;
    const choice = choose(`media:${id}`, `共享媒体「${id}」用于 ${affected.length} 处`, ['keep', 'remove', 'publish'], 'keep');
    if (choice === 'publish') media.add(id);
    if (choice === 'keep') keptMedia.add(id);
    if (choice === 'remove') for (const path of changed) {
      const file = frozen.path(path);
      if (path.endsWith('.md')) writeText(file, rewriteMarkdown(readText(file) ?? '', value => value === `media:${id}`));
      else writeJson(file, detachMedia(readJson(file), id));
    }
  }
  return { select, review: [...review.values()], media, keptMedia, files, impacts: [...impacts.values()] };
}
