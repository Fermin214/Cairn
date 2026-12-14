import { defineCollection } from 'astro:content';
import { mediaReferences, loadContent, locales, resolveTranslation } from '@cairn/shared';
import type { Locale } from '@cairn/shared';
import { relative, sep } from 'node:path';

declare const __CAIRN_CONTENT_DIR__: string;
declare const __CAIRN_INCLUDE_DRAFTS__: boolean;

const documents = defineCollection({
  loader: {
    name: 'cairn-markdown',
    async load({ store, renderMarkdown, generateDigest, watcher, logger }) {
      const directory = __CAIRN_CONTENT_DIR__;
      const includeDrafts = __CAIRN_INCLUDE_DRAFTS__;
      const update = async (obsolete = () => false) => {
        const content = loadContent(directory, { includeDrafts });
        const entries: { id: string; body: Partial<Record<Locale, string>>; folder: string }[] = [
          ...content.articles.map(article => ({ id: `post-${article.id}`, body: article.body, folder: `articles/${article.slug}` })),
          ...content.gallery.map(album => ({ id: `album-${album.id}`, body: album.body, folder: `gallery/${album.slug}` })),
        ];
        for (const id of ['about', 'projects'] as const) {
          if (includeDrafts || content.sections[id]) entries.push({ id, body: content[id], folder: `pages/${id}` });
        }
        const media = new Map(content.media.map(item => [item.id, item]));
        const byFile = new Map(content.media.map(item => [item.file, item]));
        const ids = new Set<string>();
        for (const entry of entries) {
          for (const requested of content.site.bilingual ? locales : ['zh'] as const) {
            const { body, locale, fallback } = resolveTranslation(entry.body, requested);
            const id = `${requested}-${entry.id}`;
            ids.add(id);
            const refs = mediaReferences(null, [body], entry.folder, media, byFile);
            const dependencies = [[...refs.ids].map(id => media.get(id)), [...refs.files].map(file => content.assetPaths.get(file))];
            const digest = generateDigest({ body, locale, fallback, dependencies });
            if (includeDrafts && store.get(id)?.digest === digest) continue;
            const rendered = await renderMarkdown(body);
            if (obsolete()) return;
            store.set({ id, data: { locale, fallback }, digest, rendered });
          }
        }
        for (const key of store.keys()) if (!ids.has(key)) store.delete(key);
      };
      await update();
      if (!includeDrafts || !watcher) return;
      let pending = Promise.resolve();
      let timer: ReturnType<typeof setTimeout>;
      let version = 0;
      watcher.on('all', (event, file) => {
        const path = relative(directory, file).split(sep).join('/');
        if (!/^(site\.json$|(?:articles|gallery|pages|media|assets)\/)/.test(path)) return;
        if (!['add', 'change', 'unlink'].includes(event)) return;
        const batch = ++version;
        clearTimeout(timer);
        timer = setTimeout(() => {
          pending = pending.then(() => batch === version ? update(() => batch !== version) : undefined)
            .catch(error => logger.error((error as Error).message));
        }, 80);
      });
    },
  },
});

export const collections = { documents };
