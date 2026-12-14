import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = join(import.meta.dirname, '..');

function files(dir: string, extensions: string[]): string[] {
  return readdirSync(join(root, dir), { recursive: true, encoding: 'utf8' })
    .filter(file => extensions.some(ext => file.endsWith(ext)))
    .map(file => join(dir, file).replaceAll('\\', '/'));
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
const node = [...files('studio/src/server', ['.ts']), ...files('scripts', ['.ts']), ...files('site', ['.mjs'])].filter(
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
  it('uses the shared API and writes directly to the workspace', () => {
    const source = [...ui, ...node, ...files('packages/shared/src', ['.ts']), ...files('packages/dsh-plugin/src', ['.ts', '.tsx'])];
    expect(matches(source, /\/local\/cairn|\b(?:mergeFields|mergeEntry|mergeSave|rebaseDraft|syncWriting|recordArticleRefinementClues)\b|cairn-proposal|\.cairn\/(?:proposals\/|operations\/|theme-history\.json|preference-learning\.json)/)).toEqual([]);
  });
});
