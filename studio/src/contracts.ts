import type { Album, Article, Game, Locale, Media, Note, NowItem, Site } from '@cairn/shared';
import type { Collection } from '@cairn/shared';
import type { siteSchema } from '@cairn/shared/schemas';
import { z } from 'zod';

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

export const workspaceHeader = 'x-cairn-workspace';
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
  imported: { index: number; name: string; entry: Entry<'media'> }[];
  failed: { index: number; name: string; message: string }[];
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
  kind: Kind | 'theme' | 'preferences' | 'capabilities' | 'preview' | 'workspace';
  ffmpegState?: 'unknown' | 'available' | 'unavailable';
  previewUrl?: string;
  previewInstanceId?: string;
  key?: string;
  revision?: string;
  version: number;
  source?: 'studio' | 'external';
  originWindow?: string;
  at: number;
}

const url = z.string().trim().pipe(z.url({ protocol: /^https?$/ }));
const text = z.string().trim().min(1);
const field = z.string().trim().default('');
const r2Fields = z.object({ accountId: field, bucket: field, accessKeyId: field, secretAccessKey: field, publicBaseUrl: field });
const translationFields = z.object({ baseUrl: field, apiKey: field, model: field });
export const r2Connection = r2Fields.extend({ accountId: text, bucket: text, accessKeyId: text, secretAccessKey: text, publicBaseUrl: url });
export const translationConnection = translationFields.extend({ baseUrl: url, model: text });

export const settingsSchema = z.object({
  obsidianDirectory: text.optional(),
  r2: r2Fields.extend({ enabled: z.boolean().default(true) })
    .refine(value => !value.enabled || r2Connection.safeParse(value).success, '启用 R2 时须填写账户、存储桶、密钥和公开媒体域名').optional(),
  moerise: z.object({ enabled: z.boolean(), baseUrl: z.union([url, z.literal('')]), token: z.string().trim(), tag: z.string().trim().default('公开') })
    .refine(value => !value.enabled || (value.baseUrl && value.token), '启用 Moerise 时须填写服务地址和令牌').optional(),
  translation: translationFields.extend({ enabled: z.boolean().default(true) })
    .refine(value => !value.enabled || translationConnection.safeParse(value).success, '启用翻译服务时须填写接口地址和模型').optional(),
  umamiToken: text.optional(),
  dashboards: z.object({ artalk: url.optional(), umami: url.optional(), r2: url.optional() }).optional(),
});

export type LocalSettings = z.infer<typeof settingsSchema>;

export interface PendingChange { kind: Kind | 'file'; key: string; label: string; deleted?: boolean; thumbnail?: string }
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
    umamiMode?: Site['umami']['mode'];
    r2Bucket?: string;
    r2DashboardUrl?: string;
  };
  publication?: PublicationPlan;
  activePublish?: PublishProgress;
  previewUrl?: string;
  previewInstanceId?: string;
  initialPages?: { projects?: Entry<'projects'>; about?: Entry<'about'> };
  ffmpeg: boolean;
  ffmpegState?: 'unknown' | 'available' | 'unavailable';
  r2: boolean;
  moerise: boolean;
  translation: boolean;
}

export interface PublicationPlan {
  target?: PublishTarget;
  last?: Pick<PublicationReceipt, 'accountId' | 'worker' | 'url' | 'defaultUrl' | 'publishedAt' | 'versionId'>;
  accountName?: string;
  url?: string;
  defaultUrl: boolean;
  contentDigest: string;
  changes: PublishChange[];
  r2PendingMediaIds: string[];
  issues: string[];
  verification?: PublishVerification;
}

export type PublishVerification =
  | { state: 'new' | 'update' | 'replace'; confirmation: string; version?: string }
  | { state: 'unavailable'; message: string; authorize: boolean };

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
  createdAt?: string;
  text: string;
  images: { id: string; name: string; url?: string }[];
}

export interface Pulse {
  comments?: { nick: string; excerpt: string; date: string }[];
  umami?: { visitors: number; views: number };
}

export interface PublishChange {
  key: string;
  label: string;
  action: 'add' | 'update' | 'remove';
  thumbnail?: string;
}
export interface PublishTarget { accountId: string; worker: string }
export interface PublicationReceipt extends PublishTarget {
  defaultUrl: boolean;
  url: string;
  versionId: string;
  publishedAt: string;
  items: Record<string, string>;
  remoteObjectKeys: string[];
  labels?: Record<string, string>;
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
  cover?: boolean; video?: boolean; warning?: string;
  state: 'matched' | 'suggested' | 'missing' | 'ambiguous' | 'outside'; source?: 'batch' | 'attachments' | 'vault'; preview?: boolean };
export type ObsidianScanRow = {
  path: string; id: string; revision: string; title: string; slug: string; autoSlug?: string; previousPath?: string; date: string; dateIssue?: string; category?: string;
  sourceCategory?: string; blocked?: boolean; images?: ObsidianImageMatch[]; state: 'ready' | 'existing' | 'review'; issues: string[]; locale: Locale;
};
export type ObsidianScan = { id: string; rows: ObsidianScanRow[]; missingPaths?: string[] };

export type MediaReference = { label: string; route?: string };
export type RemoteMedia = { id: string; url: string; objectKey: string; protectedBy?: string };
