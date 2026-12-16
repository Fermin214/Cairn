import { useRef } from 'react';
import { HOME_COPY_FIELDS } from '@cairn/shared/sections';
import { siteSchema } from '@cairn/shared/schemas';
import { introDescription } from '@cairn/shared/text';
import type { resolveHomeConfig } from '@cairn/shared/schemas';
import type { NowItem, Site } from '@cairn/shared';
import type { HomeCopyKey } from '@cairn/shared/frame-messages';
import type { Entry } from '../../contracts.ts';
import { newKey, optionalText } from '../components/ui.tsx';

type RowKind = 'social' | 'footer' | 'whispers';
const rowPrefixes = { social: 'soc', footer: 'ftr', whispers: 'wsp' };
type RowMeta = { [Key in RowKind]: { id: string; saved?: Site[Key][number] }[] };

function homeRowMeta(data: Site): RowMeta {
  return {
    social: data.social.map(saved => ({ id: newKey(rowPrefixes.social), saved })),
    footer: data.footer.map(saved => ({ id: newKey(rowPrefixes.footer), saved })),
    whispers: data.whispers.map(saved => ({ id: newKey(rowPrefixes.whispers), saved })),
  };
}

export function useHomeRows(initial: Site) {
  const meta = useRef<RowMeta>(undefined);
  meta.current ??= homeRowMeta(initial);
  return {
    edit: {
      id: (kind: RowKind, index: number) => meta.current![kind][index]?.id ?? `${rowPrefixes[kind]}-${index}`,
      add: (kind: RowKind) => { meta.current![kind].push({ id: newKey(rowPrefixes[kind]) }); },
      remove: (kind: RowKind, index: number) => { meta.current![kind].splice(index, 1); },
    },
    reset: (data: Site) => { meta.current = homeRowMeta(data); },
    prepare: (entry: Entry<'site'>, previous: Entry<'site'>) => prepareHome(entry, previous, meta.current!),
    invalid: (entry: Entry<'site'>) => invalidHome(entry, meta.current!),
  };
}

export type HomeConfigPatch = Partial<ReturnType<typeof resolveHomeConfig>>;

export function scrollInspectorAnchor(container: HTMLElement, target: HTMLElement) {
  if (target.closest('[hidden]')) return false;
  const headHeight = container.querySelector<HTMLElement>('.home-inspector-head')?.offsetHeight ?? 0;
  const top = target.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop - headHeight - 12;
  container.scrollTo({ top: Math.max(0, top), behavior: 'instant' });
  return true;
}

const homeCopyLabels: Record<HomeCopyKey, readonly [string, string]> = {
  homeRecentWriting: ['最近文章', 'Recent Writing'],
  homeRecentGames: ['近期游戏', 'Recent Games'],
  homeFeaturedAlbums: ['精选影集', 'Featured Albums'],
};
export const homeCopy = HOME_COPY_FIELDS.map(key => [key, ...homeCopyLabels[key]] as const);

export function formatIntroSelection(text: string, before: string, after: string) {
  if (before === '[') return /[\r\n]/.test(text) ? undefined : `${before}${text}${after}`;
  return text.replace(/[^\r\n]+/g, line => line.trim() ? `${before}${line}${after}` : line);
}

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

function prepareHome(entry: Entry<'site'>, previous: Entry<'site'>, { social: socialMeta, footer: footerMeta, whispers: whisperMeta }: RowMeta): Entry<'site'> {
  const { data } = entry;
  const copy = { ...data.copy };
  for (const key of HOME_COPY_FIELDS) copy[key] = optionalText(copy[key]);
  const name = data.name.trim() ? data.name.trim() : previous.data.name;
  const rawEmail = data.email?.trim() || undefined;
  const emailValid = rawEmail === undefined || siteSchema.shape.email.safeParse(rawEmail).success;

  const social: Site['social'] = [];
  data.social.forEach((link, index) => {
    const meta = socialMeta[index];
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
    const meta = footerMeta[index];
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
    const meta = whisperMeta[index];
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
      signature: undefined,
      description: optionalText(introDescription(data)) ?? {},
      email: emailValid ? rawEmail : previous.data.email,
      whispers,
      social,
      footer,
    },
  };
}

function invalidHome(entry: Entry<'site'>, { social: socialMeta, footer: footerMeta, whispers: whisperMeta }: RowMeta) {
  const fields = new Set<string>();
  const { data } = entry;
  if (!data.name.trim()) fields.add('name');
  const email = data.email?.trim();
  if (email && !siteSchema.shape.email.safeParse(email).success) fields.add('email');
  if (data.social.some((link, index) => {
    const meta = socialMeta[index];
    if (!meta?.saved && isSocialRowEmpty(link)) return false;
    return !normalizeSocialRow(link);
  })) fields.add('social');
  if (data.footer.some((link, index) => {
    const meta = footerMeta[index];
    if (!meta?.saved && isFooterRowEmpty(link)) return false;
    return !normalizeFooterRow(link);
  })) fields.add('footer');
  if (data.whispers.some((item, index) => {
    const meta = whisperMeta[index];
    return !!meta?.saved && !optionalText(item);
  })) fields.add('whispers');
  return fields;
}
