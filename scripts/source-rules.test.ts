import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { createSourceFile, forEachChild, isCallExpression, isExportDeclaration, isIdentifier, isImportDeclaration, isImportTypeNode, isLiteralTypeNode, isStringLiteralLike, ScriptTarget, SyntaxKind } from 'typescript';
import type { Node } from 'typescript';
import { describe, expect, it } from 'vitest';
import { defaultColors, themeKeys, themeModes } from '@cairn/shared/theme';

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

function dependencies(path: string) {
  const source = createSourceFile(path, readFileSync(join(root, path), 'utf8'), ScriptTarget.Latest, true);
  const imports: string[] = [];
  let usesProcess = false;
  function visit(node: Node) {
    const specifier = isImportDeclaration(node) || isExportDeclaration(node) ? node.moduleSpecifier
      : isImportTypeNode(node) && isLiteralTypeNode(node.argument) ? node.argument.literal
        : isCallExpression(node) && (node.expression.kind === SyntaxKind.ImportKeyword ||
          isIdentifier(node.expression) && node.expression.text === 'require') ? node.arguments[0] : undefined;
    if (specifier && isStringLiteralLike(specifier)) imports.push(specifier.text);
    if (isIdentifier(node) && node.text === 'process') usesProcess = true;
    forEachChild(node, visit);
  }
  visit(source);
  return { imports, usesProcess };
}

const localImport = (path: string, specifier: string) => relative(root, resolve(root, dirname(path), specifier)).replaceAll('\\', '/');

const styles = [...files('packages/shared/src/styles', ['.css']), ...files('site/src', ['.css', '.astro']), ...files('studio/src', ['.css', '.tsx'])];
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

  it('imports the shared tokens in both applications', () => {
    for (const path of ['site/src/styles/site.css', 'studio/src/client/styles/studio.css']) {
      expect(readFileSync(join(root, path), 'utf8')).toContain("@import '@cairn/shared/styles/tokens.css';");
    }
  });
});

describe('child processes', () => {
  it('pass argument arrays instead of shell strings', () => {
    expect(matches(node, /shell:\s*true|(?<![.\w])exec(Sync)?\s*\(/)).toEqual([]);
  });
});

describe('Cairn editing', () => {
  it('keeps site source independent of Studio', () => {
    expect(matches(files('site/src', ['.astro', '.ts', '.mjs']), /(?:\bfrom\s*|\bimport\s*\(?\s*)['"][^'"]*(?:[/\\]studio(?:[/\\]|['"])|@cairn\/studio\b)/)).toEqual([]);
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
      expect((await app.inject({ method: 'GET', url: '/api/comments/summary', headers })).statusCode).toBe(403);
      expect((await app.inject({ method: 'POST', url: '/api/site/update', headers, payload: { ownerEmail: 'owner@example.com' } })).statusCode).toBe(400);
      expect((await app.inject({ method: 'POST', url: '/api/site/update', headers, payload: { comments: { enabled: true, ownerEmail: 'owner@example.com' } } })).statusCode).toBe(400);
      expect((await app.inject({ method: 'PUT', url: '/api/entities/site/index', headers, payload: { data: { ...new ContentStore(directory).site(), ownerEmail: 'owner@example.com' } } })).statusCode).toBe(400);
    } finally {
      await app.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe('source boundaries', () => {
  it('keeps the comments Worker independent of Node and Studio', () => {
    for (const path of files('packages/comments-worker/src', ['.ts'])) {
      const { imports, usesProcess } = dependencies(path);
      expect(usesProcess, path).toBe(false);
      expect(imports.filter(specifier => isBuiltin(specifier) || specifier.startsWith('node:') || specifier.includes('studio')), path).toEqual([]);
    }
  });
  it('keeps shared theme defaults identical to the shared stylesheet in light and dark mode', () => {
    const css = readFileSync(join(root, 'packages/shared/src/styles/tokens.css'), 'utf8');
    const blocks = { light: /:root\s*\{([^}]+)\}/, dark: /\[data-theme="dark"\]\s*\{([^}]+)\}/ };
    for (const mode of themeModes) {
      const tokens = Object.fromEntries([...css.match(blocks[mode])![1].matchAll(/--([\w-]+):\s*([^;]+);/g)]
        .map(([, key, value]) => [key, value.trim()]));
      if (mode === 'light') expect(tokens['accent-on-dark']).toBe(defaultColors.dark.accent);
      const expected = mode === 'dark' ? { ...defaultColors.dark, accent: 'var(--accent-on-dark)' } : defaultColors.light;
      expect(Object.fromEntries(themeKeys.map(key => [key, tokens[key]])), mode).toEqual(expected);
    }
  });

  it('keeps the shared and Studio server import graphs acyclic', () => {
    const paths = [...files('packages/shared/src', ['.ts']), ...files('studio/src/server', ['.ts'])];
    const graph = new Map(paths.map(path => [path, dependencies(path).imports.filter(specifier => specifier.startsWith('.'))
      .map(specifier => localImport(path, specifier))]));
    const checked = new Set<string>();
    function visit(path: string, trail: string[]) {
      if (checked.has(path) || !graph.has(path)) return;
      expect(trail, [...trail, path].join(' -> ')).not.toContain(path);
      for (const child of graph.get(path)!) visit(child, [...trail, path]);
      checked.add(path);
    }
    for (const path of paths) visit(path, []);
  });

  it('keeps the shared browser entry and Studio client free of Node imports', () => {
    const manifest = 'packages/shared/package.json';
    const { exports }: { exports: Record<string, string> } = JSON.parse(readFileSync(join(root, manifest), 'utf8'));
    const sharedEntries = new Map(Object.entries(exports).map(([subpath, target]) => [
      subpath === '.' ? '@cairn/shared' : `@cairn/shared${subpath.slice(1)}`, localImport(manifest, target),
    ]));
    const checked = new Set<string>();
    function visit(path: string) {
      if (checked.has(path)) return;
      checked.add(path);
      expect(path).not.toBe('packages/shared/src/loader.ts');
      const { imports, usesProcess } = dependencies(path);
      expect(usesProcess, path).toBe(false);
      expect(imports.filter(specifier => isBuiltin(specifier) || specifier.startsWith('node:') || specifier === '@cairn/shared/node'), path).toEqual([]);
      for (const specifier of imports) {
        const dependency = specifier.startsWith('.') ? localImport(path, specifier) : sharedEntries.get(specifier);
        if (dependency && /\.[cm]?tsx?$/.test(dependency)) visit(dependency);
      }
    }
    visit(sharedEntries.get('@cairn/shared')!);
    for (const path of files('studio/src/client', ['.ts', '.tsx'])) visit(path);
    const config = JSON.parse(readFileSync(join(root, 'studio/tsconfig.client.json'), 'utf8'));
    expect(config.compilerOptions.types).toEqual(['vite/client']);
  });

  it('keeps DSH out of Studio source and uses public Cloudflare auth exports', () => {
    const plugin = files('packages/dsh-plugin/src', ['.ts', '.tsx']);
    expect(plugin.flatMap(path => dependencies(path).imports.filter(specifier =>
      /^@cairn\/studio(?:\/|$)/.test(specifier) || /^studio\//.test(localImport(path, specifier)),
    ).map(specifier => `${path}: ${specifier}`))).toEqual([]);
    expect(matches(files('studio/src/server', ['.ts']), /oauth-[\w-]+\.mjs|cf\/dist\//)).toEqual([]);
  });
});
