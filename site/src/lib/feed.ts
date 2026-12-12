import rss from '@astrojs/rss';
import { localize } from '@cairn/shared';
import type { Locale } from '@cairn/shared';
import { content } from './content.ts';
import { previewAuthor } from './editable.ts';
import { href } from './i18n.ts';

const xmlEntities: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' };

export function feed(locale: Locale, origin: string) {
  const author = previewAuthor(content.site, locale).replace(/[&<>"']/g, char => xmlEntities[char]);
  return rss({
    title: content.site.name,
    description: localize(content.site.description, locale) || content.site.name,
    site: content.site.url || origin,
    xmlns: { dc: 'http://purl.org/dc/elements/1.1/' },
    customData: `<language>${locale === 'zh' ? 'zh-CN' : 'en'}</language>`,
    items: content.articles.map(post => ({
      title: localize(post.title, locale), description: localize(post.description, locale),
      customData: `<dc:creator>${author}</dc:creator>`,
      pubDate: new Date(post.date), link: href(locale, `writing/${post.slug}`),
    })),
  });
}
