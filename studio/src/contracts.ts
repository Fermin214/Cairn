import type { Album, Article, Game, Locale, Media, Note, NowItem, Site } from '@cairn/shared';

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
} : never;
export type MediaListEntry = Entry<'media'> & { updatedAt: number };
export interface MediaImportResult {
  imported: { name: string; entry: Entry<'media'> }[];
  failed: { name: string; message: string }[];
}
export type SaveEntry<K extends Kind> = Omit<Entry<K>, 'saved'>;

export interface LocalSettings {
  obsidianDirectory?: string;
  r2?: { accountId: string; bucket: string; accessKeyId: string; secretAccessKey: string; publicBaseUrl: string };
  moerise?: { enabled: boolean; baseUrl: string; token: string; tag: string };
  translation?: { baseUrl: string; apiKey: string; model: string };
  umamiToken?: string;
  dashboards?: { artalk?: string; umami?: string; r2?: string };
}

export interface PendingChange { kind: Kind | 'file'; key: string; label: string; draft: boolean; deleted?: boolean; mediaCount?: number }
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
  siteName?: string;
  avatarMediaId?: string;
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
  git: { enabled: boolean; branch?: string; remote?: string; unpushed?: boolean };
  publication?: { state: 'live' | 'new' | 'unverified'; last?: PublicationReceipt; changes: PublishChange[] };
  previewUrl?: string;
  ffmpeg: boolean;
  r2: boolean;
  moerise: boolean;
  translation: boolean;
}

export interface PublishOptions {
  promote?: { kind: 'articles' | 'gallery'; key: string };
}

export interface PublicationPlan {
  entries: PendingChange[];
  draftMedia: number;
  uploadMedia: number;
  promotion?: string;
}

export interface WorkspaceChoice {
  directory: string;
  site?: Pick<Site, 'name' | 'url' | 'bilingual'>;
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

export interface PublishSelection {
  kind: 'articles' | 'gallery' | 'games' | 'notes' | 'now' | 'now-order' | 'about' | 'projects' | 'site' | 'theme';
  id: string;
  part?: 'zh' | 'en' | 'shared';
}
export interface PublishChange extends PublishSelection {
  label: string;
  action: 'add' | 'update' | 'remove';
  draft?: boolean;
  impact?: string;
  before?: string;
  after?: string;
}
export interface PublicationReceipt { accountId: string; worker: string; url: string; time: string }
