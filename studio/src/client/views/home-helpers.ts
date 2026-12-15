import { siteSchema } from '@cairn/shared/schemas';
import type { resolveHomeConfig } from '@cairn/shared/schemas';
import type { NowItem, Site } from '@cairn/shared';
import type { HomeCopyKey } from '@cairn/shared/frame-messages';
import type { Entry } from '../../contracts.ts';
import { optionalText } from '../components/ui.tsx';

type RowMeta<T> = { id: string; saved?: T };
export type HomeRows = {
  socialMeta: { current: RowMeta<Site['social'][number]>[] };
  footerMeta: { current: RowMeta<Site['footer'][number]>[] };
  whisperMeta: { current: RowMeta<Site['whispers'][number]>[] };
};

export type HomeConfigPatch = Partial<ReturnType<typeof resolveHomeConfig>>;

export function scrollInspectorAnchor(container: HTMLElement, target: HTMLElement) {
  if (target.closest('[hidden]')) return false;
  const headHeight = container.querySelector<HTMLElement>('.home-inspector-head')?.offsetHeight ?? 0;
  const top = target.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop - headHeight - 12;
  container.scrollTo({ top: Math.max(0, top), behavior: 'instant' });
  return true;
}

export const homeCopy: readonly [HomeCopyKey, string, string][] = [
  ['homeRecentWriting', '最近文章', 'Recent Writing'],
  ['homeRecentGames', '近期游戏', 'Recent Games'],
  ['homeFeaturedAlbums', '精选影集', 'Featured Albums'],
];

export function isSocialRowEmpty(link: Site['social'][number]) {
  return !link.url.trim() && !optionalText(link.label);
}

export function normalizeSocialRow(link: Site['social'][number]): Site['social'][number] | undefined {
  const normalized = { ...link, url: link.url.trim(), label: optionalText(link.label) };
  return siteSchema.shape.social.safeParse([normalized]).success ? (normalized as Site['social'][number]) : undefined;
}

export function isFooterRowEmpty(link: Site['footer'][number]) {
  return !link.label.trim() && !link.url.trim();
}

export function normalizeFooterRow(link: Site['footer'][number]): Site['footer'][number] | undefined {
  const normalized = { label: link.label.trim(), url: link.url.trim() };
  return siteSchema.shape.footer.safeParse([normalized]).success ? normalized : undefined;
}

export function isNowRowIncomplete(item: NowItem, savedIds: ReadonlySet<string>) {
  if (optionalText(item.text)) return false;
  return savedIds.has(item.id) || !!item.postId || !!item.gameId;
}

export function prepareNow(entry: Entry<'now'>, previous: Entry<'now'>): Entry<'now'> {
  return {
    ...entry,
    data: entry.data.flatMap(item => {
      const text = optionalText(item.text);
      const saved = previous.data.find(old => old.id === item.id);
      if (text) return [{ ...item, text }];
      return saved ? [saved] : [];
    }),
  };
}

export function prepareHome(entry: Entry<'site'>, previous: Entry<'site'>, { socialMeta, footerMeta, whisperMeta }: HomeRows): Entry<'site'> {
  const { data } = entry;
  const copy = { ...data.copy };
  for (const [key] of homeCopy) copy[key] = optionalText(copy[key]);
  const name = data.name.trim() ? data.name.trim() : previous.data.name;
  const rawEmail = data.email?.trim() || undefined;
  const emailValid = rawEmail === undefined || siteSchema.shape.email.safeParse(rawEmail).success;

  const social: Site['social'] = [];
  data.social.forEach((link, index) => {
    const meta = socialMeta.current[index];
    const valid = normalizeSocialRow(link);
    if (valid) {
      if (meta) meta.saved = valid;
      social.push(valid);
    } else if (meta?.saved) {
      social.push(meta.saved);
    }
  });

  const footer: Site['footer'] = [];
  data.footer.forEach((link, index) => {
    const meta = footerMeta.current[index];
    const valid = normalizeFooterRow(link);
    if (valid) {
      if (meta) meta.saved = valid;
      footer.push(valid);
    } else if (meta?.saved) {
      footer.push(meta.saved);
    }
  });

  const whispers: Site['whispers'] = [];
  data.whispers.forEach((item, index) => {
    const meta = whisperMeta.current[index];
    const valid = optionalText(item);
    if (valid) {
      if (meta) meta.saved = valid;
      whispers.push(valid);
    } else if (meta?.saved) {
      whispers.push(meta.saved);
    }
  });

  const sections = data.sections ? Object.fromEntries(
    Object.entries(data.sections).map(([key, value]) => [
      key,
      value ? { ...value, label: optionalText(value.label) } : value,
    ]),
  ) as Site['sections'] : undefined;

  return {
    ...entry,
    data: {
      ...data,
      name,
      copy,
      sections,
      author: optionalText(data.author) ?? {},
      greeting: optionalText(data.greeting) ?? {},
      description: optionalText(data.description) ?? {},
      email: emailValid ? rawEmail : previous.data.email,
      whispers,
      social,
      footer,
    },
  };
}

export function invalidHome(entry: Entry<'site'>, { socialMeta, footerMeta, whisperMeta }: HomeRows) {
  const fields = new Set<string>();
  const { data } = entry;
  if (!data.name.trim()) fields.add('name');
  const email = data.email?.trim();
  if (email && !siteSchema.shape.email.safeParse(email).success) fields.add('email');
  if (data.social.some((link, index) => {
    const meta = socialMeta.current[index];
    if (!meta?.saved && isSocialRowEmpty(link)) return false;
    return !normalizeSocialRow(link);
  })) fields.add('social');
  if (data.footer.some((link, index) => {
    const meta = footerMeta.current[index];
    if (!meta?.saved && isFooterRowEmpty(link)) return false;
    return !normalizeFooterRow(link);
  })) fields.add('footer');
  if (data.whispers.some((item, index) => {
    const meta = whisperMeta.current[index];
    return !!meta?.saved && !optionalText(item);
  })) fields.add('whispers');
  return fields;
}
