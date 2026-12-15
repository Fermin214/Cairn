# Cairn

Single-author bilingual personal site system. Workspaces: `packages/shared` (types, Zod schemas, Markdown and preference rules), `site` (Astro static site), `studio` (local studio and the `cairn` CLI). `packages/dsh-plugin` is a separate package outside the workspaces; run its own `npm ci` and scripts inside it.

## Verify

- `npm run check`, `npm test`, `npm run build`, `npm exec -- cf deploy ./site/dist --profile cairn --dry-run`, `npm run build:studio` (same as CI).
- UI changes: run `npm run test:browser` (against a running `npm run preview` or `CAIRN_PREVIEW_URL`) and `npm run test:studio-e2e` with `CAIRN_SCREENSHOTS=<dir>`, then inspect the screenshots.

## Constraints

- Windows 10/11 is the primary platform: resolve paths with `node:path` / `pathToFileURL`, and make sure they work with spaces, backslashes and CJK names.
- The repository ships no personal data. Builds read `CAIRN_CONTENT_DIR` (default `examples/content`). Preferences and local learning clues never reach public output, RSS, sitemap or diagnostics.
- Every feature works without an AI assistant or Git; AI, DSH, translation and external services stay optional.
- No full-site search. Prefer established libraries to custom implementations.
- UI, CSS, copy and layout follow `docs/DESIGN-SYSTEM.md`.
- `skills/cairn/SKILL.md` and `packages/dsh-plugin` are user-facing agent interfaces; update them when CLI or tool behavior changes.
