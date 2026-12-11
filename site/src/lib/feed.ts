import rss from '@astrojs/rss';
import { localize } from '@cairn/shared';
import type { Locale } from '@cairn/shared';
import { content } from './content.ts';
import { href } from './i18n.ts';

export function feed(locale: Locale) {
  return rss({
    title: content.site.name,
    description: localize(content.site.description, locale),
    site: content.site.url,
    customData: `<language>${locale === 'zh' ? 'zh-CN' : 'en'}</language>`,
    items: content.articles.map(post => ({
      title: localize(post.title, locale), description: localize(post.description, locale),
      pubDate: new Date(post.date), link: href(locale, `writing/${post.slug}`),
    })),
  });
}
