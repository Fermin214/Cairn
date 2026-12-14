import { existsSync } from 'node:fs';
import { loadContent, localize, sectionVisibility } from '@cairn/shared';
import { collections, writingPages } from '../contracts.ts';
import type { Entry, Kind, PendingChange } from '../contracts.ts';
import { StudioError } from './fs-utils.ts';
import { mediaFile } from './media.ts';
import type { ContentStore } from './store.ts';

const pageLabels = { about: '关于页', projects: '项目页', now: '首页近况', site: '站点配置' } as const;
const mediaLabel = (kind: string) => kind === 'video' ? '视频' : kind === 'gif' ? '动图' : '图片';

export function describeChange(entry: Entry): PendingChange & { kind: Kind } {
  const { kind, key, data } = entry;
  if (kind === 'now') return { kind, key, label: pageLabels.now, draft: false };
  if (kind === 'site' || kind === 'about' || kind === 'projects') return { kind, key, label: pageLabels[kind], draft: false };
  const label = 'title' in data ? localize(data.title, 'zh') : 'text' in data ? localize(data.text, 'zh') : mediaLabel(data.kind);
  return { kind, key, label: label || (kind === 'gallery' ? '未命名影集' : '未命名文章'), draft: data.status === 'draft' };
}

export function validate(store: ContentStore, onlyPublic = false) {
  return store.remember(`validate:${onlyPublic}`, () => validateContent(store, onlyPublic));
}

function validateContent(store: ContentStore, onlyPublic: boolean) {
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
  const sections = { articles: 'writing', gallery: 'gallery', games: 'games', notes: 'notes', about: 'about', projects: 'projects' } as const;
  for (const entry of entries) {
    if (onlyPublic && entry.kind in sections && !sectionVisibility(store.site(), sections[entry.kind as keyof typeof sections]).public) continue;
    if (entry.data && 'status' in entry.data && entry.data.status === 'draft') continue;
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
  return { entries, references, media, draftMedia };
}
