export const SECTIONS = {
  writing: { key: 'writing', studio: 'articles', defaultLabels: { zh: '文章', en: 'Writing' }, movable: false, defaultHomeLimit: 5 },
  games: { key: 'games', studio: 'games', defaultLabels: { zh: '游戏', en: 'Games' }, movable: false, defaultHomeLimit: 4 },
  gallery: { key: 'gallery', studio: 'gallery', defaultLabels: { zh: '相册', en: 'Gallery' }, movable: false, defaultHomeLimit: 2 },
  notes: { key: 'notes', studio: 'notes', defaultLabels: { zh: '动态', en: 'Notes' }, movable: false, defaultHomeLimit: undefined },
  projects: { key: 'projects', studio: 'projects', defaultLabels: { zh: '项目', en: 'Projects' }, movable: true, defaultHomeLimit: undefined },
  about: { key: 'about', studio: 'about', defaultLabels: { zh: '关于', en: 'About' }, movable: true, defaultHomeLimit: undefined },
} as const;

export type Section = keyof typeof SECTIONS;
export const homeContentBlocks = Object.values(SECTIONS).filter(section => section.defaultHomeLimit !== undefined).map(section => section.key);
export type HomeContentBlock = typeof homeContentBlocks[number];
export const HOME_COPY_FIELDS = ['homeRecentWriting', 'homeRecentGames', 'homeFeaturedAlbums'] as const;
export const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export const collections = [SECTIONS.writing.studio, SECTIONS.gallery.studio, SECTIONS.games.studio, SECTIONS.notes.studio, 'media'] as const;
export type Collection = typeof collections[number];
export const writingPages = [SECTIONS.about.key, SECTIONS.projects.key] as const;
export type WritingPage = typeof writingPages[number];
export const isWritingPage = (kind: string): kind is WritingPage => writingPages.some(page => page === kind);
export const isWritingCollection = (kind: string): kind is 'articles' | 'gallery' => kind === SECTIONS.writing.studio || kind === SECTIONS.gallery.studio;

export function formatCopyrightYear(copyright: { startYear?: number } | undefined, nowYear: number) {
  const start = copyright?.startYear;
  return start && start > 0 && start < nowYear ? `${start}–${nowYear}` : String(nowYear);
}
