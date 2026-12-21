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

Essays, game reflections, and building notes share one timeline. Game reflections can display a cover thumbnail. The build and local preview use the same Astro pages. An article page picks the body for the requested language, falls back to the available manuscript, and renders that Markdown as HTML.

```ts title="site/src/views/Reading.astro"
import { resolveTranslation } from '@cairn/shared';
import { renderMarkdown } from '../lib/markdown.ts';

const { body, locale: bodyLocale, fallback } = resolveTranslation(post.body, locale);
const { code, metadata: { headings } } = await renderMarkdown(body, bodyLocale);
```

## 3. Quiet Interactions Built to Last

Code blocks reuse the exact warm-paper and pine-green palette, 1080p game clips sit calmly beside 35mm frames in the gallery, and Cloudflare D1 supports native comments. The goal of tinkering is software that steps back and lets the writing breathe.
