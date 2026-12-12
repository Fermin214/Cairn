import { fieldRevision, locales, safeThemeCss, siteAuthor, targetLabel, themeCss, themeSchema } from '@cairn/shared';
import type { EditTarget, Locale, Site } from '@cairn/shared';
import { includeDrafts } from './content.ts';
import { previewRequest } from './preview-request.ts';

export function editable(target: EditTarget, value = '', displayedLocale: Locale = 'locale' in target ? target.locale : 'zh') {
  if (!includeDrafts) return {};
  return {
    'data-cairn-field': JSON.stringify({
      target,
      baseRevision: fieldRevision(target, value),
      displayedLocale,
      label: targetLabel(target, displayedLocale),
      labels: { zh: targetLabel(target, 'zh'), en: targetLabel(target, 'en') },
    }),
  };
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

export function previewAppearance(defaultCss: string) {
  const changes = includeDrafts ? previewRequest.getStore() : undefined;
  const entry = changes?.find(item => item.target.kind === 'theme' && item.target.field === 'appearance');
  if (!entry) return defaultCss;
  try {
    const parsed = JSON.parse(entry.value) as { theme?: unknown; css?: unknown };
    const theme = themeSchema.parse(parsed.theme);
    const custom = theme.customCss === false || typeof parsed.css !== 'string' ? '' : safeThemeCss(parsed.css);
    return [themeCss(theme), custom].filter(Boolean).join('\n');
  } catch {
    return defaultCss;
  }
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
