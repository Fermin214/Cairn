import { fieldRevision, locales, siteAuthor } from '@cairn/shared';
import type { EditTarget, Locale, Site } from '@cairn/shared';
import { includeDrafts } from './content.ts';
import { previewRequest } from './preview-request.ts';

export function editable(target: EditTarget, value = '', displayedLocale = target.locale) {
  if (!includeDrafts) return {};
  return { 'data-cairn-field': JSON.stringify({ target, baseRevision: fieldRevision(target, value), displayedLocale }) };
}

function proposedValue(target: EditTarget, rawValue: string | undefined) {
  const changes = includeDrafts ? previewRequest.getStore() : undefined;
  if (!changes) return;
  const revision = fieldRevision(target, rawValue ?? '');
  return changes.find(item => item.baseRevision === revision)?.value;
}

export function previewValue(target: EditTarget, rawValue: string | undefined, displayed: string, fallback: string) {
  const proposed = proposedValue(target, rawValue);
  return proposed === undefined ? displayed : proposed || fallback;
}

export function previewAuthor(site: Site, locale: Locale) {
  if (!includeDrafts || !previewRequest.getStore()) return siteAuthor(site, locale);
  const author = { ...site.author };
  for (const lang of locales) {
    const value = proposedValue({ kind: 'site', field: 'author', locale: lang }, author[lang]);
    if (value === '') delete author[lang];
    else if (value !== undefined) author[lang] = value;
  }
  return siteAuthor({ ...site, author }, locale);
}
