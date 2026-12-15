import type { Album, Article, Game, Locale, Media, Note, NowItem, Site } from '@cairn/shared';
import type { siteSchema } from '@cairn/shared/schemas';
import type { z } from 'zod';

export interface ContentData {
  articles: Article;
  gallery: Album;
  games: Game;
  notes: Note;
  projects: null;
  media: Media;
  about: null;
  now: NowItem[];
  site: Site;
}

export const collections = ['articles', 'gallery', 'games', 'notes', 'media'] as const;
export const workspaceHeader = 'x-cairn-workspace';
export type Collection = typeof collections[number];
export const writingPages = ['about', 'projects'] as const;
export type WritingPage = typeof writingPages[number];
export const isWritingPage = (kind: string): kind is WritingPage => kind === 'about' || kind === 'projects';
export const isWritingCollection = (kind: string): kind is 'articles' | 'gallery' => kind === 'articles' || kind === 'gallery';
export type Kind = keyof ContentData;
export type Bilingual = Partial<Record<Locale, string>>;
export type Entry<K extends Kind = Kind> = K extends Kind ? {
  kind: K;
  key: string;
  data: ContentData[K];
  body?: Bilingual;
  saved: boolean;
  revision?: string;
} : never;
export type MediaListEntry = Entry<'media'> & { updatedAt: number };
export interface MediaImportResult {
  imported: { name: string; entry: Entry<'media'> }[];
  failed: { name: string; message: string }[];
}
export type SaveEntry<K extends Kind> = K extends Kind ? {
  kind: K;
  key: string;
  data: ContentData[K];
  body?: Bilingual;
  baseRevision?: string;
} : never;
export interface WorkspaceEvent {
  workspaceId: string;
  kind: Kind | 'theme' | 'preferences' | 'workspace';
  key?: string;
  revision?: string;
  version: number;
  source?: 'studio' | 'external';
  at: number;
}

export interface LocalSettings {
  obsidianDirectory?: string;
  r2?: { accountId: string; bucket: string; accessKeyId: string; secretAccessKey: string; publicBaseUrl: string };
  moerise?: { enabled: boolean; baseUrl: string; token: string; tag: string };
  translation?: { baseUrl: string; apiKey: string; model: string };
  umamiToken?: string;
  dashboards?: { artalk?: string; umami?: string; r2?: string };
}

export interface PendingChange { kind: Kind | 'file'; key: string; label: string; deleted?: boolean }
export interface RecentEdit {
  kind: Kind;
  key: string;
  label: string;
  status: 'draft' | 'published';
  updatedAt: number;
}
export interface Overview {
  counts: Record<Collection, number>;
  words: number;
  missingEnglish: number;
  months: { month: string; count: number }[];
  issues: string[];
  sections?: Site['sections'];
  pending: PendingChange[];
  contentDirectory: string;
  workspaceId: string;
  usingExampleContent: boolean;
  siteMissing?: boolean;
  siteName?: string;
  siteUrl?: string;
  avatarMediaId?: string;
  profileReady?: boolean;
  hasContent?: boolean;
  bilingual: boolean;
  mediaSummary: { total: number; r2Published: number; r2Pending: number; local: number };
  recent: RecentEdit[];
  services: {
    artalkUrl?: string;
    artalkSite?: string;
    umamiUrl?: string;
    umamiMode: Site['umami']['mode'];
    r2Bucket?: string;
    r2DashboardUrl?: string;
  };
  publication?: PublicationPlan;
  activePublish?: PublishProgress;
  previewUrl?: string;
  ffmpeg: boolean;
  r2: boolean;
  moerise: boolean;
  translation: boolean;
}

export interface PublicationPlan {
  target?: PublishTarget;
  last?: Pick<PublicationReceipt, 'accountId' | 'worker' | 'url' | 'defaultUrl' | 'publishedAt'>;
  url?: string;
  defaultUrl: boolean;
  confirmOverwrite: boolean;
  contentDigest: string;
  changes: PublishChange[];
  issues: string[];
}

export interface WorkspaceChoice {
  directory: string;
  site?: Pick<Site, 'name' | 'url' | 'bilingual'>;
}

export interface WorkspaceSwitchInput {
  directory: string;
  site: Pick<z.input<typeof siteSchema>, 'name' | 'url' | 'bilingual'>;
}

export interface MoeriseNote {
  sourceId: string;
  date: string;
  text: string;
  images: { name: string; url?: string }[];
}

export interface Pulse {
  comments?: { nick: string; excerpt: string; date: string }[];
  umami?: { visitors: number; views: number };
}

export interface PublishChange {
  key: string;
  label: string;
  action: 'add' | 'update' | 'remove';
}
export interface PublishTarget { accountId: string; worker: string }
export interface PublicationReceipt extends PublishTarget {
  defaultUrl: boolean;
  url: string;
  versionId: string;
  publishedAt: string;
  items: Record<string, string>;
  remoteObjectKeys: string[];
}
export interface PublishProgress {
  id: string;
  worker: string;
  stage: 'uploading' | 'deploying' | 'finalizing' | 'done' | 'failed';
  message: string;
  startedAt: number;
  updatedAt: number;
  url?: string;
  error?: string;
}

export interface PublishLogEntry {
  id: string;
  stage: PublishProgress['stage'] | 'probe';
  at: string;
  elapsedMs: number;
  status?: number;
  error?: string;
  code?: string;
}

export type CloudflareAccount = { id: string; name: string };
export type CloudflareLogin = { state: 'idle' } | { state: 'waiting'; mode: 'browser' | 'device'; url?: string; code?: string }
  | { state: 'ready'; accounts: CloudflareAccount[] } | { state: 'failed'; mode: 'browser' | 'device'; message: string };

export type ObsidianImageMatch = { id: number; line: number; name: string; alt: string;
  video?: boolean; warning?: string;
  state: 'matched' | 'suggested' | 'missing' | 'ambiguous' | 'outside'; source?: 'batch' | 'attachments' | 'vault'; preview?: boolean };
export type ObsidianScanRow = {
  path: string; id: string; title: string; slug: string; autoSlug?: string; previousPath?: string; date: string; dateIssue?: string; category?: string;
  sourceCategory?: string; blocked?: boolean; images?: ObsidianImageMatch[]; state: 'ready' | 'existing' | 'review'; issues: string[]; locale: Locale;
};
export type ObsidianScan = { id: string; rows: ObsidianScanRow[] };

export type MediaReference = { label: string; route?: string };
export type RemoteMedia = { id: string; url: string; objectKey: string; protectedBy?: string };
