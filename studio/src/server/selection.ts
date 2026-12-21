import { HOME_COPY_FIELDS, SECTIONS } from '@cairn/shared';
import { targetLabel, targetSchema } from '@cairn/shared/operations';
import { parsePublicRoute } from '@cairn/shared/routes';
import { appearance } from './appearance.ts';
import { StudioError } from './fs-utils.ts';
import type { ContentStore } from './store.ts';

export function studioKeyForRoute(store: ContentStore, route?: string) {
  const entry = parsePublicRoute(route ?? '').entry;
  return entry && store.list(entry.kind, true).find(item => item.data.slug === entry.slug)?.key;
}

export function readTarget(store: ContentStore, input: unknown) {
  const target = targetSchema.parse(input);
  const locale = 'locale' in target ? target.locale : undefined;
  const currentText = (text?: Partial<Record<'zh' | 'en', string>>) => locale ? text?.[locale] ?? '' : text ?? {};
  let value;
  if (target.kind === 'theme') value = appearance(store);
  else if (target.kind === 'site') {
    const site = store.site();
    const copy = HOME_COPY_FIELDS.find(field => field === target.field);
    const { field } = target;
    if (copy) value = currentText(site.copy?.[copy]);
    else if (field.startsWith('sectionTitle:')) {
      const section = field.slice('sectionTitle:'.length) as keyof typeof SECTIONS;
      value = currentText(site.sections?.[section]?.title);
    }
    else if (field === 'description') value = currentText(site.description);
    else if (field === 'author' || field === 'greeting') value = currentText(site[field]);
    else if (field === 'social') value = { links: site.social, email: site.email };
    else if (field === 'copyright' || field === 'hero' || field === 'footer' || field === 'sections') value = site[field] ?? {};
  } else if (target.kind === 'now') {
    const items = store.get('now', 'index')?.data ?? [];
    value = target.id ? items.find(item => item.id === target.id) : items;
    if (!value) throw new StudioError(404, '近况不存在');
  } else if (target.kind === 'about' || target.kind === 'projects') {
    value = currentText(store.get(target.kind, 'index')?.body);
  } else if (target.kind === 'articles') {
    const article = store.get('articles', target.id);
    if (!article) throw new StudioError(404, '文章不存在');
    value = target.field === 'body' ? currentText(article.body)
      : target.field ? currentText(article.data[target.field]) : { data: article.data, body: article.body };
  } else {
    const entry = store.get(target.kind, target.id);
    if (!entry) throw new StudioError(404, '内容不存在');
    value = entry.kind === 'gallery' ? { data: entry.data, body: entry.body } : entry.data;
  }
  return { target, label: targetLabel(target), value };
}
