import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join, posix, relative, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { extractMarkdownMediaIds, parseMarkdown, splitMarkdown } from '@cairn/shared';
import type { Locale } from '@cairn/shared';
import { visit } from 'unist-util-visit';
import type { LocalSettings, WritingSource } from '../contracts.ts';
import { assertInsideRoot, hash, lf, StudioError } from './fs-utils.ts';
import { obsidianVaultRoot, readSettings } from './local-settings.ts';
import { cachedMediaPath, mediaFile, MediaLibrary } from './media.ts';
import { markdownReferences, normalizedPath, originalAsset, originFor, origins, portablePath, replaceReference, saveOrigin, vaultFile, vaultFiles, vaultIdentity } from './migration.ts';
import type { Origin, Reference } from './migration.ts';
import { decodeImagePath } from './obsidian.ts';
import { sharedWriting } from './shared-writing.ts';
import { withEditLock } from './edits.ts';
import type { ContentStore } from './store.ts';

export function writingDirectory(store: ContentStore, settings = readSettings(store.root), create = false) {
  const source = settings.sharedWriting;
  if (source?.kind === 'vault') {
    if (!settings.obsidianDirectory) throw new StudioError(400, '请先配置 Obsidian 仓库');
    return sharedWriting({ ...source, vault: settings.obsidianDirectory });
  }
  if (create) mkdirSync(store.path('writing'), { recursive: true });
  return sharedWriting({ kind: 'site', directory: store.root });
}

function location(store: ContentStore, record: Origin) {
  if (record.mode === 'shared') {
    const scope = writingDirectory(store, record.root === 'site' ? {} : readSettings(store.root));
    if (record.root === 'writing' && (record.directoryId !== hash(scope.directory) || record.vaultId && record.vaultId !== vaultIdentity(scope.vault))) {
      throw new StudioError(409, '写作目录已更换，请对照后重新关联原稿');
    }
    return scope;
  }
  const settings = readSettings(store.root);
  const vault = obsidianVaultRoot(settings.obsidianDirectory ?? '');
  if (record.vaultId !== vaultIdentity(vault)) throw new StudioError(409, 'Obsidian 仓库已更换或尚未确认，请核对原稿后重新开启接力');
  return { directory: vault, attachments: vault, vault, sourcePath: (source: string) => vaultFile(vault, source) };
}

function loadOriginal(store: ContentStore, record: Origin, override?: string, output = new Map<string, Buffer>()) {
  const scope = location(store, record);
  const file = scope.sourcePath(record.path);
  const original = override ?? readFileSync(file, 'utf8');
  const { frontmatter, markdownText: body } = splitMarkdown(lf(original));
  const headerLines = frontmatter.split('\n').length - 1;
  const files = vaultFiles(scope.directory);
  const assets = scope.attachments === scope.directory ? files : new Map([...files, ...vaultFiles(scope.attachments)].map(([, file]) =>
    [relative(scope.vault, file).split(sep).join('/'), file]));
  const allowed = new Set([...assets.values(), ...output.keys()]);
  const selected = new Map<string, Buffer>();
  let linkedNotes: { item: Origin; path: string }[] | undefined;
  const references = markdownReferences(body).map(ref => {
    const [name, anchor] = decodeImagePath(ref.target).split('#');
    const relativePath = normalizedPath(posix.join(posix.dirname(record.path), name));
    const direct = join(dirname(file), name);
    const nearby = join(scope.attachments, name);
    const fromRoot = join(scope.vault, name);
    const restored = record.root === 'site' ? join(scope.directory, name) : fromRoot;
    const matches = name.includes('/') ? [] : [...allowed].filter(path => basename(path) === name);
    const target = name.startsWith('/') ? undefined : [direct, nearby, fromRoot, restored].find(path => allowed.has(path)) ?? (matches.length === 1 ? matches[0] : undefined);
    if (ref.kind === 'image') {
      if (!target) return { ref, error: `第 ${ref.line + headerLines} 行找不到可用图片「${name}」` };
      const key = relative(scope.vault, target).split(sep).join('/');
      if (!selected.has(key)) selected.set(key, output.has(target) && !existsSync(target) ? output.get(target)! : readFileSync(target));
      return { ref, key };
    }
    if (ref.kind === 'embed' || anchor?.startsWith('^')) return { ref, error: `第 ${ref.line + headerLines} 行暂不支持嵌入或块引用「${ref.target}」` };
    if (!name && anchor) return { ref, url: `#${encodeURIComponent(anchor.toLowerCase().replace(/\s+/g, '-'))}` };
    const noteName = /\.md$/i.test(name) ? name : `${name}.md`;
    const source = normalizedPath(posix.join(record.root === 'writing' ? record.subdirectory ?? '' : '', /\.md$/i.test(relativePath) ? relativePath : `${relativePath}.md`));
    linkedNotes ??= origins(store).filter(item => record.root === 'site' ? item.root === 'site'
      : item.root === 'vault' || item.root === 'writing').filter(item => record.root === 'site'
      || (item.vaultId ? item.vaultId === vaultIdentity(scope.vault) : item.root === 'writing' && item.directoryId === hash(scope.directory)))
      .map(item => ({ item, path: item.root === 'writing' ? posix.join(item.subdirectory ?? '', item.path) : item.path }));
    const exact = portablePath(source) && !name.startsWith('/')
      ? linkedNotes.find(item => item.path === source) ?? linkedNotes.find(item => item.path === noteName) : undefined;
    const names = !name.includes('/') ? linkedNotes.filter(item => posix.basename(item.path) === noteName) : [];
    const matched = (exact || (names.length === 1 ? names[0] : undefined))?.item;
    const entry = matched && store.getValid('articles', matched.id);
    return entry ? { ref, url: `${matched.locale === 'en' && store.site().bilingual ? '/en' : ''}/writing/${entry.data.slug}/${anchor ? `#${encodeURIComponent(anchor.toLowerCase().replace(/\s+/g, '-'))}` : ''}` }
      : { ref, error: `第 ${ref.line + headerLines} 行${names.length > 1 ? '链接有同名歧义' : '链接尚未关联的笔记'}「${ref.target}」` };
  });
  const attachments = Object.fromEntries([...selected].map(([path, bytes]) => [path, hash(bytes)]));
  const links = references.filter(({ ref }) => ref.kind !== 'image');
  const linkRevision = links.length ? hash(JSON.stringify(links.map(({ url }) => url ?? null))) : undefined;
  return { original, body, references, attachments, selected, linkRevision, revision: hash(original + JSON.stringify(attachments)), scope };
}

async function project(library: MediaLibrary, source: ReturnType<typeof loadOriginal>, strict = true) {
  const missingImage = strict && source.references.find(({ ref, error }) => ref.kind === 'image' && error)?.error;
  if (missingImage) throw new StudioError(400, missingImage);
  let body = source.body;
  const attachmentMedia: Record<string, string> = {};
  for (const { ref, url, key } of source.references) {
    const media = key ? await library.image(source.selected.get(key)!, readSettings(library.store.root).r2) : undefined;
    if (key && media) attachmentMedia[key] = media.data.id;
    body = replaceReference(body, ref, media ? `media:${media.data.id}` : url);
  }
  return { body, attachmentMedia };
}

function safeDestination(root: string, input: string) {
  const source = normalizedPath(input);
  if (!portablePath(source) || !/\.md$/i.test(source)) throw new StudioError(400, '请输入目录内的相对 Markdown 路径');
  const path = assertInsideRoot(root, source);
  mkdirSync(dirname(path), { recursive: true });
  const real = join(vaultRoot(dirname(path)), basename(path));
  return assertInsideRoot(root, real);
}

const vaultRoot = (path: string) => obsidianVaultRoot(path);

async function assetBytes(store: ContentStore, id: string, fetcher = fetch) {
  const asset = store.get('media', id)?.data;
  if (!asset || asset.kind === 'video') throw new StudioError(400, `找不到可导出的图片 ${id}`);
  if ('file' in asset) return { bytes: readFileSync(mediaFile(store, asset.file)), extension: extname(asset.file) };
  const cache = asset.objectKey && cachedMediaPath(store, id, asset.objectKey);
  const extension = extname(new URL(asset.url).pathname) || '.webp';
  if (cache && existsSync(cache)) return { bytes: readFileSync(cache), extension };
  const response = await fetcher(asset.url);
  if (!response.ok) throw new StudioError(400, `无法取回图片 ${id}`);
  return { bytes: Buffer.from(await response.arrayBuffer()), extension };
}

async function exportBody(store: ContentStore, body: string, file: string, roots: string, prior?: ReturnType<typeof loadOriginal>, current?: Origin) {
  let value = body;
  const output = new Map<string, Buffer>();
  const originalByUrl = new Map<string, string>();
  if (prior && current) {
    const emitted = parseMarkdown(current.cairn);
    const urls: string[] = [];
    visit(emitted, ['link', 'image'], node => { if ('url' in node) urls.push(node.url); });
    for (const { ref, url, key } of prior.references.toReversed()) {
      const media = key && current.attachmentMedia?.[key];
      const target = url ?? (media ? `media:${media}` : undefined);
      if (target && urls.includes(target)) originalByUrl.set(target, prior.body.slice(ref.start, ref.end));
    }
  }
  const positions: { ref: Reference; url: string }[] = [];
  visit(parseMarkdown(body), ['link', 'image'], node => {
    if (!('url' in node) || node.position?.start.offset === undefined || node.position.end.offset === undefined) return;
    positions.push({ url: node.url, ref: { start: node.position.start.offset, end: node.position.end.offset, line: node.position.start.line,
      target: node.url, label: 'alt' in node ? node.alt ?? '' : '', title: node.title, kind: 'alt' in node ? 'image' : 'link' } });
  });
  for (const { ref, url } of positions.toReversed()) {
    const original = originalByUrl.get(url);
    if (original) value = value.slice(0, ref.start) + original + value.slice(ref.end);
    else if (url.startsWith('media:') && ref.kind === 'image') {
      const id = url.slice(6);
      const { bytes, extension } = await assetBytes(store, id);
      const asset = join(dirname(file), '图片', `${id}${extension}`);
      if (existsSync(dirname(asset))) assertInsideRoot(roots, vaultRoot(dirname(asset)));
      output.set(asset, bytes);
      value = replaceReference(value, ref, `图片/${basename(asset)}`);
    }
  }
  if (extractMarkdownMediaIds(value).length) throw new StudioError(400, '请先将无法导出的图片引用改为标准 Markdown 图片');
  return { value, output };
}

function replaceFile(path: string, text: string) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try { writeFileSync(temporary, text, 'utf8'); renameSync(temporary, path); }
  finally { rmSync(temporary, { force: true }); }
}

export function readWritingSource(store: ContentStore, id: string, locale: Locale): WritingSource | null {
  const record = originFor(store, id, locale);
  if (!record) return null;
  const entry = store.get('articles', id);
  if (!entry) return null;
  const cairn = entry.body?.[locale] ?? '';
  const result: WritingSource = { mode: record.mode, path: record.path, original: record.original, cairn, cairnChanged: cairn !== record.cairn, previousCairn: record.previousCairn, previousOriginal: record.previousOriginal };
  if (record.root === 'upload' || record.mode === 'copy') return result;
  try {
    const source = loadOriginal(store, record);
    const files = new Set([...Object.keys(record.attachments), ...Object.keys(source.attachments)]);
    result.attachmentChanges = [...files].filter(file => record.attachments[file] !== source.attachments[file]);
    return { ...result, original: source.original, body: source.body, revision: source.revision,
      projectionError: source.references.find(({ ref, error }) => ref.kind === 'image' && error)?.error,
      issues: source.references.flatMap(({ error }) => error ? [error] : []),
      sourceChanged: source.original !== record.original || !!result.attachmentChanges.length || record.mode === 'shared' && source.linkRevision !== record.linkRevision };
  } catch (error) {
    let renamed: string | undefined;
    try {
      const scope = location(store, record);
      const matches = [...vaultFiles(scope.directory)].filter(([path, file]) => /\.md$/i.test(path) && readFileSync(file, 'utf8') === record.original);
      if (matches.length === 1) renamed = matches[0][0];
    } catch {}
    return { ...result, error: (error as Error).message, renamed };
  }
}

export const writingActionNames = ['enable', 'pull', 'push', 'export', 'bind', 'compare', 'detach', 'rename', 'save'] as const;
type WritingAction = { action: typeof writingActionNames[number]; path?: string; body?: string; revision?: string; resolution?: 'source' | 'cairn' };

export async function prepareSharedSave(library: MediaLibrary, id: string, locale: Locale, input: Pick<WritingAction, 'body' | 'revision' | 'resolution'>) {
  const store = library.store;
  const record = originFor(store, id, locale);
  if (!record) throw new StudioError(404, '此语言还没有 Obsidian 来源');
  if (record.mode !== 'shared') throw new StudioError(400, '这篇文章使用站内正文');
  if (!input.revision || input.body === undefined) throw new StudioError(400, '找不到共享稿版本');
  const source = loadOriginal(store, record);
  if (source.revision !== input.revision) throw new StudioError(409, '原稿已在另一端保存，请先核对差异');
  const file = source.scope.sourcePath(record.path);
  const exported = await exportBody(store, splitMarkdown(input.body).markdownText, file, source.scope.directory);
  const value = splitMarkdown(source.original).frontmatter + exported.value;
  const target = loadOriginal(store, record, value, exported.output);
  const { body, attachmentMedia } = await project(library, target);
  const commit = () => {
    if (loadOriginal(store, record).revision !== source.revision) throw new StudioError(409, '原稿已在另一端保存，请先核对差异');
    for (const [asset, bytes] of exported.output) {
      mkdirSync(dirname(asset), { recursive: true });
      if (!existsSync(asset)) writeFileSync(asset, bytes, { flag: 'wx' });
    }
    replaceFile(file, value);
    store.save('articles', id, { data: store.get('articles', id)!.data, body: { [locale]: body } });
    saveOrigin(store, { ...record, original: target.original, attachments: target.attachments, attachmentMedia, linkRevision: target.linkRevision, cairn: body,
      previousOriginal: input.resolution === 'cairn' ? source.original : record.previousOriginal }, target.selected);
    return readWritingSource(store, id, locale);
  };
  return { commit, original: value };
}

export function editWritingSource(library: MediaLibrary, id: string, locale: Locale, input: WritingAction): Promise<WritingSource | null> {
  return withEditLock(library.store, () => writeSource(library, id, locale, input));
}

export async function writeSource(library: MediaLibrary, id: string, locale: Locale, input: WritingAction): Promise<WritingSource | null> {
  const store = library.store;
  const entry = store.get('articles', id);
  if (!entry) throw new StudioError(404, '请先保存文章');
  const record = originFor(store, id, locale);
  const cairn = entry.body?.[locale] ?? '';
  const { action, path } = input;
  const settings = readSettings(store.root);
  if (action === 'save') return (await prepareSharedSave(library, id, locale, input)).commit();
  if (action === 'detach') {
    if (record) saveOrigin(store, { ...record, mode: 'copy' });
    return readWritingSource(store, id, locale);
  }
  if (action === 'export' || action === 'bind' || action === 'compare') {
    const shared = action !== 'export';
    const scope = shared ? writingDirectory(store, settings, true) : undefined;
    const directory = scope?.directory ?? obsidianVaultRoot(settings.obsidianDirectory ?? '');
    const selected = normalizedPath(path ?? '');
    const file = action === 'compare' ? scope!.sourcePath(selected) : safeDestination(directory, selected);
    const existing = existsSync(file);
    if (existing && !shared) throw new StudioError(409, '该文件已存在，请选择新的导出路径');
    const next: Origin = { id, locale, path: selected, original: '', cairn, attachments: {}, previousPath: record?.previousPath,
      mode: shared ? 'shared' : 'relay', root: !shared ? 'vault' : settings.sharedWriting?.kind === 'vault' ? 'writing' : 'site',
      subdirectory: scope ? relative(scope.vault, scope.directory).split(sep).join('/') : undefined,
      directoryId: settings.sharedWriting?.kind === 'vault' && scope ? hash(scope.directory) : undefined,
      vaultId: !shared || settings.sharedWriting?.kind === 'vault' ? vaultIdentity(scope?.vault ?? directory) : undefined };
    if (action === 'compare') {
      const source = loadOriginal(store, next);
      return { mode: 'shared', path: selected, cairn, original: source.original, revision: source.revision };
    }
    let source: ReturnType<typeof loadOriginal>;
    if (existing) {
      const matched = origins(store).find(item => item.mode === 'shared' && item.root === next.root && item.directoryId === next.directoryId && item.path === selected && (item.id !== id || item.locale !== locale));
      if (matched) throw new StudioError(409, `原稿已关联到 ${matched.id}`);
      source = loadOriginal(store, next);
      if (source.revision !== input.revision) throw new StudioError(409, '请查看原稿后选择使用它，或填写新路径。');
    } else {
      const { frontmatter, markdownText } = splitMarkdown(cairn);
      const exported = await exportBody(store, markdownText, file, directory);
      for (const [asset, bytes] of exported.output) { mkdirSync(dirname(asset), { recursive: true }); writeFileSync(asset, bytes); }
      writeFileSync(file, (frontmatter || splitMarkdown(record?.original ?? '').frontmatter) + exported.value, { flag: 'wx' });
      source = loadOriginal(store, next);
    }
    const { body: projected, attachmentMedia } = await project(library, source);
    if (shared) store.save('articles', id, { data: entry.data, body: { [locale]: projected } });
    saveOrigin(store, { ...next, original: source.original, attachments: source.attachments, attachmentMedia, linkRevision: source.linkRevision, cairn: shared ? projected : cairn,
      previousCairn: shared && existing && cairn !== projected ? cairn : record?.previousCairn,
      previousOriginal: record && record.original !== source.original ? record.original : record?.previousOriginal }, source.selected);
    return readWritingSource(store, id, locale);
  }
  if (!record) throw new StudioError(404, '此语言还没有 Obsidian 来源');
  if (action === 'rename') {
    const renamed = readWritingSource(store, id, locale)?.renamed;
    const next = { ...record, path: normalizedPath(path || renamed || '') };
    if (next.path !== renamed && (!input.revision || loadOriginal(store, next).revision !== input.revision)) {
      throw new StudioError(409, '请核对新路径中的原稿后再关联');
    }
    saveOrigin(store, next);
    return readWritingSource(store, id, locale);
  }
  const next = action === 'enable' ? { ...record, root: 'vault' as const, mode: 'relay' as const, path: normalizedPath(path || record.path),
    vaultId: vaultIdentity(obsidianVaultRoot(settings.obsidianDirectory ?? '')) } : record;
  if (!['relay', 'shared'].includes(next.mode)) throw new StudioError(400, '请先开启接力');
  let source = loadOriginal(store, next);
  if (action === 'enable') {
    if (source.original !== record.original) throw new StudioError(409, '这个路径的正文与初始原稿不同，请核对后用原稿路径开启接力');
    saveOrigin(store, { ...next, attachments: source.attachments }, source.selected);
    return readWritingSource(store, id, locale);
  }
  const sourceChanged = source.original !== record.original || JSON.stringify(source.attachments) !== JSON.stringify(record.attachments);
  const cairnChanged = cairn !== record.cairn;
  if (input.revision && source.revision !== input.revision) throw new StudioError(409, '原稿已在另一端保存，请先核对差异');
  if (action === 'push') {
    if (sourceChanged && input.resolution !== 'cairn') throw new StudioError(409, 'Obsidian 原稿已变化，请先核对差异');
    const file = source.scope.sourcePath(next.path);
    const exported = await exportBody(store, splitMarkdown(cairn).markdownText, file, source.scope.directory, source, record);
    const header = splitMarkdown(source.original).frontmatter;
    const lossy = source.references.some(({ ref, error, key }) => error || key && !exported.value.includes(ref.target));
    for (const [asset, bytes] of exported.output) {
      mkdirSync(dirname(asset), { recursive: true });
      if (!existsSync(asset)) writeFileSync(asset, bytes, { flag: 'wx' });
    }
    if (lossy || sourceChanged || loadOriginal(store, next).revision !== source.revision) {
      writeFileSync(join(dirname(file), `${basename(file, '.md')} (Cairn ${Date.now()}).md`), header + exported.value, { flag: 'wx' });
      return { ...readWritingSource(store, id, locale)!, error: '已在原目录送回并列副本' };
    }
    replaceFile(file, header + exported.value);
    source = loadOriginal(store, next);
  } else if (cairnChanged && input.resolution !== 'source') throw new StudioError(409, 'Cairn 正文已变化，请先核对差异');
  const outcome = action === 'push' ? { body: cairn, attachmentMedia: record.attachmentMedia } : await project(library, source);
  const projected = outcome.body;
  if (action !== 'push') store.save('articles', id, { data: store.get('articles', id)!.data, body: { [locale]: projected } });
  saveOrigin(store, { ...next, original: source.original, attachments: source.attachments, attachmentMedia: outcome.attachmentMedia, linkRevision: source.linkRevision, cairn: projected,
    previousCairn: action === 'pull' && input.resolution === 'source' ? input.body ?? (cairnChanged ? cairn : record.previousCairn) : record.previousCairn,
  }, source.selected);
  return readWritingSource(store, id, locale);
}

export async function syncWriting(library: MediaLibrary, selected?: (record: Origin) => boolean, strict = false,
  onError?: (record: Origin, error: Error) => void) {
  let changed = false;
  for (const record of origins(library.store)) {
    if (record.mode !== 'shared' || !library.store.getValid('articles', record.id) || selected && !selected(record)) continue;
    try {
      const source = readWritingSource(library.store, record.id, record.locale);
      const failure = source?.error ?? source?.projectionError;
      if (failure) throw new StudioError(409, failure);
      if (source?.sourceChanged) {
        await editWritingSource(library, record.id, record.locale, { action: 'pull', revision: source.revision });
        changed = true;
      }
    } catch (error) {
      if (strict) throw new StudioError(409, `${record.path}：${(error as Error).message}`);
      onError?.(record, error as Error);
    }
  }
  return changed;
}

export function writingPaths(store: ContentStore) {
  const local = store.path('writing');
  try {
    const scope = writingDirectory(store);
    return [...new Set([local, scope.directory, scope.attachments])];
  } catch { return [local]; }
}

export function restoreWritingSources(store: ContentStore) {
  for (const record of origins(store)) {
    if (record.mode !== 'shared') continue;
    const path = record.root === 'site' ? record.path : posix.join(record.subdirectory || 'Obsidian', record.path);
    const file = safeDestination(store.path('writing'), path);
    for (const [name, digest] of Object.entries(record.attachments)) {
      const destination = assertInsideRoot(store.path('writing'), record.root === 'site' ? name.replace(/^writing\//, '') : name);
      if (!existsSync(store.path(originalAsset(digest)))) continue;
      mkdirSync(dirname(destination), { recursive: true });
      if (!existsSync(destination)) writeFileSync(destination, readFileSync(store.path(originalAsset(digest))));
    }
    if (!existsSync(file)) writeFileSync(file, record.original);
    const attachments = Object.fromEntries(Object.entries(record.attachments).map(([name, digest]) => [record.root === 'site' ? name : `writing/${name}`, digest]));
    const attachmentMedia = Object.fromEntries(Object.entries(record.attachmentMedia ?? {}).map(([name, id]) => [record.root === 'site' ? name : `writing/${name}`, id]));
    saveOrigin(store, { ...record, root: 'site', path, attachments, attachmentMedia, subdirectory: 'writing', directoryId: undefined, vaultId: undefined });
  }
}
