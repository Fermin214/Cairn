# Cairn Engineering Guide

## Project Overview

Cairn is an open-source, single-author, bilingual (Chinese & English) personal website system built with **TypeScript** across the full stack:

- `packages/shared/`: Shared TypeScript domain types and Zod validation schemas.
- `site/`: Astro 7 static public website (zero VPS dependency, deployed to Cloudflare Workers Static Assets).
- `studio/`: Windows-first local visual studio (React + Vite + Fastify) for low-friction content creation, media processing (Sharp + exifr + FFmpeg), optional Moerise manual import, optional local OpenAI-compatible translation helper, and R2/Git publishing.
- `examples/content/`: Self-contained bilingual demo content so the open-source repository builds cleanly with zero personal data or secrets.

## Architecture & Engineering Rules

1. **Full-Stack TypeScript & npm Workspaces**: Keep all packages, build scripts, and tooling in TypeScript using Node 24 native `npm` workspaces (zero extra package manager requirement for Windows users).
2. **Windows 10/11 First-Class Compatibility**:
   - Always use `node:path` / `pathToFileURL` for filesystem paths; handle backslashes, spaces, and CJK paths cleanly.
   - Never construct shell strings for `git` or `ffmpeg`; pass argument arrays to `execFile` / `spawn`.
   - Enforce LF line endings via `.gitattributes` to prevent CRLF diff noise.
3. **Strict Privacy & Content Separation**:
   - Never commit personal photos, real private domains, secrets, or personal articles into the program repository.
   - Public site builds read content from `CAIRN_CONTENT_DIR` (defaulting to `examples/content`).
4. **Reuse Mature Open-Source Libraries**:
   - Public site uses Astro 7 SSG, `astro-expressive-code`, `@astrojs/rss`, `@astrojs/sitemap`, PhotoSwipe v5 (with native `<video>` slide support), Artalk (optional, Gravatar disabled), and Umami (optional 3-mode config).
   - Do not build full-site search (explicitly excluded).
5. **Visual Craft & Anti-Bloat Discipline**:
   - Authoritative design tokens, visual constraints, and layout specs live in `docs/DESIGN-SYSTEM.md`. Read it before making any UI, CSS, copy, or layout change.
   - Preserve the single pine-green accent, 5-level warm ink scale, 4-tier semantic type scale (≤ 4 sizes per page), flat paper surfaces (no default shadows or header blur), concentric 4-tier radii (`4/6/12/18px`), zero-badge / zero-text-arrow restraint, viewport-anchored darkroom lightbox, and letter-paper comment layout (no avatars).
   - All UI changes must be verified with Playwright screenshots across desktop (`1920x1080` / `1440x900`) and mobile (`390x844`) viewports, light and dark themes, bilingual copy, and key interactive states before completion. Clean up temporary verification screenshots and background processes before finishing.
