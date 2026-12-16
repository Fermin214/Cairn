import rss from '@astrojs/rss';
import { introDescription, localize, stripIntroMarkdown } from '@cairn/shared';
import type { Locale } from '@cairn/shared';
import { currentRequest } from './request.ts';
import { siteAuthor } from '@cairn/shared';
import { href } from './i18n.ts';

const xmlEntities: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' };

export function feed(locale: Locale) {
  const { content, siteUrl } = currentRequest();
  const author = siteAuthor(content.site, locale).replace(/[&<>"']/g, char => xmlEntities[char]);
  return rss({
    title: content.site.name,
    description: stripIntroMarkdown(localize(introDescription(content.site), locale)) || content.site.name,
    site: siteUrl,
    xmlns: { dc: 'http://purl.org/dc/elements/1.1/' },
    customData: `<language>${locale === 'zh' ? 'zh-CN' : 'en'}</language>`,
    items: content.articles.map(post => ({
      title: localize(post.title, locale), description: localize(post.description, locale),
      customData: `<dc:creator>${author}</dc:creator>`,
      pubDate: new Date(post.date), link: href(locale, `writing/${post.slug}`),
    })),
  });
}
