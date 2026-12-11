import { existsSync, mkdirSync, readFileSync, renameSync, realpathSync, rmSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { PutObjectCommand } from '@aws-sdk/client-s3';
import { articleDescriptions, loadContent, localize, markdownBodies, repositoryRoot } from '@cairn/shared';
import { lookup } from 'mrmime';
import { simpleGit } from 'simple-git';
import { collections, isWritingCollection, isWritingPage, writingPages } from '../contracts.ts';
import type { Entry, Kind, LocalSettings, Overview, PendingChange, PublicationPlan, PublishOptions } from '../contracts.ts';
import { StudioError } from './fs-utils.ts';
import { privateDirectory } from './local-settings.ts';
import { mediaFile, mediaKey, r2Client } from './media.ts';
import type { ContentStore } from './store.ts';

export async function contentGit(root: string): Promise<Overview['git']> {
  const location = realpathSync(root);
  const within = relative(realpathSync(repositoryRoot), location);
  if (!within || (within !== '..' && !within.startsWith(`..${sep}`) && !isAbsolute(within))) return { enabled: false };
  const git = simpleGit(root);
  const top = await git.revparse(['--show-toplevel']).catch(() => '');
  if (!top || realpathSync(resolve(top)) !== location) return { enabled: false };
  const branch = await git.revparse(['--abbrev-ref', 'HEAD']).catch(() => git.raw(['symbolic-ref', '--short', 'HEAD']).then(value => value.trim()));
  const remotes = await git.getRemotes();
  const remote = await git.getConfig(`branch.${branch}.remote`);
  const name = remote.value ?? (remotes.length === 1 ? remotes[0].name : remotes.find(item => item.name === 'origin')?.name);
  const tracking = name && await git.revparse(['--verify', `refs/remotes/${name}/${branch}`]).catch(() => '');
  const unpushed = !!name && Number(await git.raw(['rev-list', '--count', 'HEAD', ...(tracking ? ['--not', tracking] : [])]).catch(() => '0')) > 0;
  return { enabled: true, branch, remote: name, unpushed };
}

const pageLabels = { about: '关于页', projects: '项目页', now: '首页近况', site: '站点配置' } as const;
const mediaLabel = (kind: string) => kind === 'video' ? '视频' : kind === 'gif' ? '动图' : '图片';
const entryKey = (entry: Pick<PendingChange, 'kind' | 'key'>) => `${entry.kind}/${entry.key}`;

function changedEntity(path: string, assets: ReadonlyMap<string, string>): Pick<Entry, 'kind' | 'key'> | undefined {
  if (path === 'site.json' || path === 'now.json') return { kind: path === 'site.json' ? 'site' : 'now', key: 'index' };
  const page = path.match(/^pages\/(about|projects)\/(zh|en)\.md$/)?.[1];
  if (page && isWritingPage(page)) return { kind: page, key: 'index' };
  const [kind, file, inner, extra] = path.split('/');
  if (isWritingCollection(kind) && !extra && /^(meta\.json|(?:zh|en)\.md)$/.test(inner)) return { kind, key: file };
  if (kind === 'assets' && !inner) {
    const key = assets.get(file);
    if (key) return { kind: 'media', key };
  }
  if (collections.some(collection => collection === kind) && !isWritingCollection(kind) && !inner && file?.endsWith('.json')) {
    return { kind: kind as Kind, key: file.slice(0, -5) };
  }
}

export function describeChange(entry: Entry): PendingChange & { kind: Kind } {
  const { kind, key, data } = entry;
  if (kind === 'now') return { kind, key, label: pageLabels.now, draft: false };
  if (kind === 'site' || kind === 'about' || kind === 'projects') return { kind, key, label: pageLabels[kind], draft: false };
  const label = 'title' in data ? localize(data.title, 'zh') : 'text' in data ? localize(data.text, 'zh') : mediaLabel(data.kind);
  return { kind, key, label: label || (kind === 'gallery' ? '未命名影集' : '未命名文章'), draft: data.status === 'draft' };
}

function writingPublication(store: ContentStore, promote: NonNullable<PublishOptions['promote']>) {
  const entry = store.get(promote.kind, promote.key);
  if (!entry) throw new StudioError(404, '作品不存在');
  const { label, draft } = describeChange(entry);
  if (!localize(entry.data.title, 'zh')) throw new StudioError(400, `${label}：请填写标题`);
  const body = markdownBodies(entry.body);
  if (!body.zh.trim() && !body.en.trim()) throw new StudioError(400, `${label}：至少填写一种语言的正文`);
  if (entry.kind === 'gallery') return { entry, data: draft ? { ...entry.data, status: 'published' } : undefined };
  const description = articleDescriptions(entry.data.description, body);
  const changed = description.zh !== entry.data.description.zh || description.en !== entry.data.description.en;
  return { entry, data: draft || changed ? { ...entry.data, status: 'published', description } : undefined };
}

export function validate(store: ContentStore, { promote }: PublishOptions = {}) {
  const writing = promote && writingPublication(store, promote);
  try { loadContent(store.root, { includeDrafts: false }); }
  catch (error) {
    if (error instanceof Error && error.cause) throw error;
    throw new StudioError(400, (error as Error).message);
  }
  const entries = [store.get('site', 'index')!, store.get('now', 'index')!, ...writingPages.map(kind => store.get(kind, 'index')!),
    ...collections.flatMap(kind => store.list(kind))];
  const references = store.references();
  const media = new Map(entries.filter(entry => entry.kind === 'media').map(entry => [entry.data.id, entry]));
  const draftMedia = new Map<string, Entry<'media'>>();
  const requireMedia = (path: string, id: string) => {
    const item = media.get(id);
    if (!item) throw new StudioError(400, `${path}：找不到媒体 ${id}`);
    if (item.data.status === 'draft') draftMedia.set(id, item);
    return item.data;
  };
  for (const entry of entries) {
    if (entry.data && 'status' in entry.data && entry.data.status === 'draft' &&
        !(entry.kind === promote?.kind && entry.key === promote.key)) continue;
    for (const path of store.files(entry.kind, entry.key)) for (const id of references.get(path) ?? []) {
      const item = requireMedia(path, id);
      if (item.kind === 'video' && (entry.kind === 'media' || requireMedia(path, item.posterMediaId).kind === 'video')) {
        throw new StudioError(400, `${path}：视频封面须为图片`);
      }
    }
  }
  for (const { data } of draftMedia.values()) {
    if ('file' in data && !existsSync(mediaFile(store, data.file))) throw new StudioError(400, `media/${data.id}：找不到文件 ${data.file}`);
  }
  return { entries, references, media, draftMedia, writing };
}

export async function contentStatus(root: string) {
  const status = await simpleGit(root).raw(['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames']);
  return status.split('\0').filter(Boolean);
}

export function pendingChanges(store: ContentStore, status: string[] | undefined,
  { entries, references, media, draftMedia, writing }: ReturnType<typeof validate>): PendingChange[] {
  const changes = new Map<string, PendingChange>();
  if (status) {
    const byKey = new Map(entries.map(entry => [entryKey(entry), entry]));
    const assets = new Map([...media.values()].flatMap(({ key, data }) => 'file' in data ? [[data.file, key] as const] : []));
    for (const line of status) {
      const path = line.slice(3);
      if (path.startsWith('.cairn/') || path === '.gitignore') continue;
      const target = changedEntity(path, assets);
      const existing = target && byKey.get(entryKey(target));
      const deleted = line.slice(0, 2).includes('D');
      const item = existing?.saved ? describeChange(existing) : target && deleted
        ? { ...target, label: pageLabels[target.kind as keyof typeof pageLabels] ?? target.key, draft: false, deleted: true }
        : { kind: 'file' as const, key: path, label: path, draft: false, deleted };
      changes.set(entryKey(item), item);
    }
  }
  for (const item of draftMedia.values()) changes.set(entryKey(item), describeChange(item));
  if (writing && (writing.data || !status)) changes.set(entryKey(writing.entry), { ...describeChange(writing.entry), draft: false });
  if (status && [...changes.values()].some(item => item.kind === 'media')) {
    const bundled = new Set<string>();
    for (const entry of entries) {
      if (entry.kind === 'media' || !entry.saved) continue;
      const items = [...store.referencedMedia(entry.kind, entry.key, references, media)].map(entryKey).filter(key => changes.has(key));
      if (!items.length) continue;
      const key = entryKey(entry);
      changes.set(key, { ...(changes.get(key) ?? describeChange(entry)), mediaCount: items.length });
      for (const item of items) bundled.add(item);
    }
    for (const key of bundled) changes.delete(key);
  }
  return [...changes.values()];
}

function publicationMessage(changes: PendingChange[]) {
  const [first] = changes;
  if (!first) return '同步内容目录';
  const label = first.label.replace(/\s+/g, ' ').trim().slice(0, 48);
  if (changes.length > 1) return `同步 ${changes.length} 项变更（${label}等）`;
  if (first.draft || first.kind === 'file') return `同步 ${label}`;
  const action = first.deleted ? '删除' : '发布';
  const types = { articles: '文章', gallery: '影集', games: '游戏', notes: '动态', media: '媒体' } as const;
  return first.kind in types ? `${action}${types[first.kind as keyof typeof types]}《${label}》` : action + label;
}

export async function preparePublication(store: ContentStore, options: PublishOptions, r2: boolean): Promise<PublicationPlan> {
  const git = await contentGit(store.root);
  const status = git.enabled ? await contentStatus(store.root) : undefined;
  const state = validate(store, options);
  const entries = pendingChanges(store, status, state);
  const entry = state.writing?.entry;
  const uploadMedia = r2 ? [...state.draftMedia.values()].filter(({ data }) => 'file' in data).length : 0;
  return { entries, draftMedia: state.draftMedia.size, uploadMedia, promotion: entry?.data.status === 'draft' ? describeChange(entry).label : undefined };
}

export async function publish(store: ContentStore, options: PublishOptions, r2?: LocalSettings['r2'], makeClient = r2Client) {
  const gitInfo = await contentGit(store.root);
  const git = gitInfo.enabled ? simpleGit(store.root) : undefined;
  if (git && existsSync(store.path('.cairn'))) privateDirectory(store.root);
  if (git && (await git.raw(['ls-files', '--', '.cairn'])).trim()) {
    throw new StudioError(400, '请先从 Git 移除 .cairn 目录的跟踪，再发布内容');
  }
  const status = git ? await contentStatus(store.root) : undefined;
  const state = validate(store, options);
  const { media, draftMedia, writing } = state;
  const changes = pendingChanges(store, status, state);
  const client = r2 && draftMedia.size ? makeClient(r2) : undefined;
  try {
    for (const { key, data } of draftMedia.values()) {
      if ('file' in data) {
        const source = mediaFile(store, data.file);
        if (r2 && client) {
          const objectKey = mediaKey(data);
          await client.send(new PutObjectCommand({ Bucket: r2.bucket, Key: objectKey,
            Body: readFileSync(source), ContentType: lookup(data.file) }));
          const { file, ...rest } = data;
          const saved = store.save('media', key, { data: { ...rest, status: 'published', objectKey,
            url: `${r2.publicBaseUrl.replace(/\/+$/, '')}/${objectKey}` } });
          media.set(data.id, saved);
          if (![...media.values()].some(entry => 'file' in entry.data && entry.data.file === file)) rmSync(source, { force: true });
          continue;
        }
        const target = store.path(`assets/${data.file}`);
        if (source !== target) { mkdirSync(store.path('assets'), { recursive: true }); renameSync(source, target); }
      }
      store.save('media', key, { data: { ...data, status: 'published' } });
    }
  } finally { client?.destroy(); }
  if (writing?.data) store.save(writing.entry.kind, writing.entry.key, { data: writing.data });
  if (!git) return { published: true };

  await git.raw(['add', '-A']);
  const staged = await git.diff(['--cached', '--name-only']);
  const commit = staged ? await git.commit(publicationMessage(changes)) : undefined;
  if (gitInfo.remote && (commit || gitInfo.unpushed)) {
    try { await git.push(gitInfo.remote, gitInfo.branch); }
    catch { throw new StudioError(502, '内容已提交，推送失败。可在概览重试推送。'); }
  }
  return { published: true, commit: commit?.commit };
}

export async function pushContent(root: string) {
  const git = await contentGit(root);
  if (!git.remote) throw new StudioError(400, '内容仓尚未配置 Git 远端');
  try { await simpleGit(root).push(git.remote, git.branch); }
  catch { throw new StudioError(502, '推送失败，请重试'); }
}
