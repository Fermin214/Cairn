import { defineCollection } from 'astro:content';
import { loadContent, locales, resolveTranslation } from '@cairn/shared';
import { relative, sep } from 'node:path';

declare const __CAIRN_CONTENT_DIR__: string;
declare const __CAIRN_INCLUDE_DRAFTS__: boolean;

const documents = defineCollection({
  loader: {
    name: 'cairn-markdown',
    async load({ store, renderMarkdown, generateDigest, watcher, logger }) {
      const directory = __CAIRN_CONTENT_DIR__;
      const includeDrafts = __CAIRN_INCLUDE_DRAFTS__;
      const update = async () => {
        const content = loadContent(directory, { includeDrafts });
        const entries = [
          ...content.articles.map(article => ({ id: `post-${article.id}`, body: article.body })),
          ...content.gallery.map(album => ({ id: `album-${album.id}`, body: album.body })),
        ];
        for (const id of ['about', 'projects'] as const) {
          if (includeDrafts || content.sections[id]) entries.push({ id, body: content[id] });
        }
        const mediaVersion = generateDigest({ media: content.media });
        const ids = new Set<string>();
        for (const entry of entries) {
          for (const requested of content.site.bilingual ? locales : ['zh'] as const) {
            const { body, locale, fallback } = resolveTranslation(entry.body, requested);
            const id = `${requested}-${entry.id}`;
            ids.add(id);
            const digest = generateDigest({ body, locale, fallback, mediaVersion });
            if (includeDrafts && store.get(id)?.digest === digest) continue;
            store.set({ id, data: { locale, fallback }, digest, rendered: await renderMarkdown(body) });
          }
        }
        for (const key of store.keys()) if (!ids.has(key)) store.delete(key);
      };
      await update();
      if (!includeDrafts || !watcher) return;
      let pending = Promise.resolve();
      watcher.on('all', (event, file) => {
        const path = relative(directory, file).split(sep).join('/');
        if (!/^(site\.json$|(?:articles|gallery|pages|media|assets|\.cairn\/media-staging)\/)/.test(path)) return;
        if (!['add', 'change', 'unlink'].includes(event)) return;
        pending = pending.then(update).catch(error => logger.error((error as Error).message));
      });
    },
  },
});

export const collections = { documents };
