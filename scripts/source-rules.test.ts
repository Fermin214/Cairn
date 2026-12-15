import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSourceFile, isImportDeclaration, isStringLiteral, ScriptTarget } from 'typescript';
import { describe, expect, it } from 'vitest';

const root = join(import.meta.dirname, '..');

function files(dir: string, extensions: string[]): string[] {
  return readdirSync(join(root, dir), { withFileTypes: true }).flatMap(entry => {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return ['dist', 'dist-ssr', 'node_modules', '.astro'].includes(entry.name) ? [] : files(path, extensions);
    return extensions.some(ext => entry.name.endsWith(ext)) ? [path] : [];
  });
}

function matches(paths: string[], pattern: RegExp) {
  return paths.flatMap(path =>
    readFileSync(join(root, path), 'utf8')
      .split('\n')
      .filter(line => pattern.test(line))
      .map(line => `${path}: ${line.trim()}`),
  );
}

const styles = [...files('site/src', ['.css', '.astro']), ...files('studio/src', ['.css', '.tsx'])];
const ui = [...files('site/src', ['.astro', '.ts']), ...files('studio/src/client', ['.tsx', '.ts'])];
const node = [...files('studio/src/server', ['.ts']), ...files('scripts', ['.ts']), 'site/astro.config.mjs', 'site/engine.ts', 'site/preview-static.ts'].filter(
  path => !path.endsWith('.test.ts'),
);

describe('design system', () => {
  it('keeps headers flat and avoids pure black', () => {
    expect(matches(styles, /backdrop-filter|#000\b|#000000/i)).toEqual([]);
  });

  it('uses type-scale tokens instead of pixel font sizes', () => {
    expect(matches(styles, /font-size:\s*[\d.]+px/)).toEqual([]);
  });

  it('does not use text arrows in interface copy', () => {
    expect(matches(ui, /[←→↑↗]/)).toEqual([]);
  });

  it('shares color tokens between the site and the studio', () => {
    const tokens = (path: string) =>
      [...readFileSync(join(root, path), 'utf8').matchAll(/(--(?:bg|surface|border|ink[\w-]*|accent)):\s*([^;]+);/g)].map(
        ([, name, value]) => `${name}: ${value.trim()}`,
      );
    const site = tokens('site/src/styles/site.css');
    const studio = tokens('studio/src/client/styles/studio.css');
    expect(studio.length).toBeGreaterThan(10);
    expect(studio.filter(token => !site.includes(token))).toEqual([]);
  });
});

describe('child processes', () => {
  it('pass argument arrays instead of shell strings', () => {
    expect(matches(node, /shell:\s*true|(?<![.\w])exec(Sync)?\s*\(/)).toEqual([]);
  });
});

describe('Cairn editing', () => {
  const source = [...ui, ...node, ...files('packages/shared/src', ['.ts']), ...files('packages/dsh-plugin/src', ['.ts', '.tsx'])];

  it('uses the shared API and writes directly to the workspace', () => {
    expect(matches(source, /\/local\/cairn|\b(?:mergeFields|mergeEntry|mergeSave|rebaseDraft|syncWriting|recordArticleRefinementClues)\b|cairn-proposal|\.cairn\/(?:proposals\/|operations\/|theme-history\.json|preference-learning\.json)/)).toEqual([]);
  });

  it('keeps site source independent of Studio', () => {
    expect(matches(files('site/src', ['.astro', '.ts', '.mjs']), /(?:\bfrom\s*|\bimport\s*\(?\s*)['"][^'"]*(?:[/\\]studio(?:[/\\]|['"])|@cairn\/studio\b)/)).toEqual([]);
  });

  it('only allows type imports from the shared root in the Studio client', () => {
    const violations = files('studio/src/client', ['.ts', '.tsx']).flatMap(path => {
      const file = createSourceFile(path, readFileSync(join(root, path), 'utf8'), ScriptTarget.Latest);
      return file.statements.flatMap(statement => {
        if (!isImportDeclaration(statement) || statement.importClause?.isTypeOnly) return [];
        const module = statement.moduleSpecifier;
        return isStringLiteral(module) && module.text === '@cairn/shared' ? [`${path}: ${statement.getText(file)}`] : [];
      });
    });
    expect(violations).toEqual([]);
  });

  it('keeps removed modules and media paths out of business code', () => {
    const removed = ['site/src/content.config.ts', 'site/preview-vite.mjs', ...[
      'local-commands', 'candidate', 'publication-state', 'publish-dependencies', 'shared-writing', 'writing-sources', 'backup', 'theme-history',
    ].map(name => `studio/src/server/${name}.ts`)];
    expect(removed.filter(path => existsSync(join(root, path)))).toEqual([]);
    expect(matches(source, /@vite\/client|CAIRN_PREVIEW_DRAFTS|\.cairn[/\\]media-staging|['"`]media:/)).toEqual([]);
  });

  it('uses Cloudflare child processes solely for OAuth login', () => {
    const server = files('studio/src/server', ['.ts']);
    expect(matches(server, /\bwrangler\b/)).toEqual([]);
    expect(matches(server, /\bCLOUDFLARE_API_TOKEN\b/).filter(line =>
      !/^studio\/src\/server\/cloudflare\.ts: for \(const key of \[.*\]\) delete env\[key\];$/.test(line))).toEqual([]);
    expect(matches(server, /['"]cf(?:\.cmd|\.exe)?['"]|\bcfEntrypoint\b/).filter(line =>
      line !== "studio/src/server/cloudflare.ts: export const cfEntrypoint = join(cfRoot, 'bin', 'cf');" &&
      line !== 'studio/src/server/cloudflare.ts: const child = execFile(process.execPath, [cfEntrypoint, ...cfLoginArgs(mode)], {')).toEqual([]);
  });

  it('denies settings and deployment to a valid assistant token', async () => {
    const { createApp } = await import('../studio/src/server/app.ts');
    const { connectionFor } = await import('../studio/src/server/connection.ts');
    const { ContentStore } = await import('../studio/src/server/store.ts');
    const { initializeWorkspace } = await import('../studio/src/server/workspace.ts');
    const directory = mkdtempSync(join(tmpdir(), 'cairn-source-rules-'));
    initializeWorkspace({ directory, site: { name: '松间', url: '', bilingual: false } });
    const app = await createApp({ directory, localOwner: 'studio', ffmpeg: false, accounts: async () => [] });
    try {
      await app.listen({ host: '127.0.0.1', port: 0 });
      const headers = { authorization: `Bearer ${connectionFor(new ContentStore(directory))!.token}` };
      expect((await app.inject({ method: 'GET', url: '/api/connection', headers })).statusCode).toBe(200);
      expect((await app.inject({ method: 'GET', url: '/api/settings', headers })).statusCode).toBe(403);
      expect((await app.inject({ method: 'POST', url: '/api/publish', headers })).statusCode).toBe(403);
    } finally {
      await app.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
