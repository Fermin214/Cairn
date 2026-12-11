import { defineCollection } from 'astro:content';
import { resolveTranslation } from '@cairn/shared';
import { content, enabledLocales, includeDrafts } from './lib/content.ts';

const documents = defineCollection({
  loader: {
    name: 'cairn-markdown',
    async load({ store, renderMarkdown }) {
      store.clear();
      const entries = [
        ...content.articles.map(article => ({ id: `post-${article.id}`, body: article.body })),
        ...content.gallery.map(album => ({ id: `album-${album.id}`, body: album.body })),
      ];
      for (const id of ['about', 'projects'] as const) {
        if (includeDrafts || content.sections[id]) entries.push({ id, body: content[id] });
      }
      for (const entry of entries) {
        for (const requested of enabledLocales) {
          const { body, locale, fallback } = resolveTranslation(entry.body, requested);
          store.set({
            id: `${requested}-${entry.id}`,
            data: { locale, fallback },
            rendered: await renderMarkdown(body),
          });
        }
      }
    },
  },
});

export const collections = { documents };
