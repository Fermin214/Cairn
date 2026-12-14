---
title: "Why I Rebuilt My Personal Site: From Loose Scripts to Cairn"
subtitle: Notes on tool restraint, content ownership, and keeping personal software calm.
description: Unifying static builds, bilingual schemas, 1080p clip compression,
  and calm paper typography into one quiet system.
---

## 1. Bringing Essays, Games, and Frames Under One Roof

Over the past few years, my essays lived in one blog, game logs in spreadsheets, and 35mm scans in scattered folders. Looking back at a single year meant hopping across four disconnected apps.

When rebuilding Cairn, I set one clear constraint: plain Markdown and local media remain the single source of truth, compiling cleanly into a fast static site with zero heavy runtime databases.

## 2. Loading Bilingual Content

Essays, game reflections, and building notes share one timeline, and only game reflections show a cover thumbnail. The Astro 7 content collection uses a loader to read articles, albums, and standalone pages, then renders their Markdown for each enabled language.

```ts title="src/content.config.ts"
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
```

## 3. Quiet Interactions Built to Last

Code blocks reuse the exact warm-paper and pine-green palette, 1080p game clips sit calmly beside 35mm frames in the gallery, and Artalk handles comments quietly. The goal of tinkering is software that steps back and lets the writing breathe.
