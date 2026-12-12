import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { splitMarkdown } from '@cairn/shared/markdown';
import type { LocalSettings } from '../contracts.ts';
import { lf, StudioError } from './fs-utils.ts';
import { obsidianVaultRoot } from './local-settings.ts';
import type { MediaLibrary } from './media.ts';

export interface ImportFile { name: string; bytes: Buffer }

export const obsidianEmbed = /(?<!\\)!\[\[([^\]|\n]+)(?:\|([^\]\n]+))?\]\]/;
const imageExtension = /\.(avif|gif|heic|heif|jpe?g|png|svg|tiff?|webp)$/i;

export function decodeImagePath(path: string) {
  try { return decodeURIComponent(path).replaceAll('\\', '/'); }
  catch { return path.replaceAll('%20', ' ').replaceAll('\\', '/'); }
}

export function obsidianImage(path: string) {
  if (/^(?:[\w+-]+:|\/\/|#)/i.test(path)) return;
  const decoded = decodeImagePath(path);
  if (imageExtension.test(decoded)) return decoded;
}

function vaultAttachments(root: string) {
  let files: Map<string, string[]> | undefined;
  const sameName = (name: string) => {
    if (!files) {
      files = new Map();
      for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
        if (!entry.isFile()) continue;
        const matches = files.get(entry.name) ?? [];
        matches.push(join(entry.parentPath, entry.name));
        files.set(entry.name, matches);
      }
    }
    return files.get(name) ?? [];
  };
  function read(candidate: string) {
    try {
      const actual = realpathSync(candidate);
      const path = relative(root, actual);
      if (path === '..' || path.startsWith(`..${sep}`) || isAbsolute(path) || !statSync(actual).isFile()) return;
      return readFileSync(actual);
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    }
  }
  return (note: string, body: string) => {
    let notePath = resolve(root, note);
    if (!note.includes('/')) {
      const candidates = sameName(note);
      if (candidates.length > 1) {
        const matches = candidates.filter(candidate => {
          const bytes = read(candidate);
          return bytes && splitMarkdown(lf(bytes.toString('utf8'))).markdownText === body;
        });
        if (matches.length !== 1) return () => undefined;
        notePath = matches[0];
      } else notePath = candidates[0] ?? notePath;
    }
    return (image: string) => {
      const local = read(resolve(dirname(notePath), image)) ?? read(resolve(root, image));
      if (local || image.includes('/')) return local;
      const matches = sameName(image);
      if (matches.length === 1) return read(matches[0]);
    };
  };
}

export async function importObsidian(files: ImportFile[], library: MediaLibrary, settings: LocalSettings = {}) {
  const paths = new Map(files.map(file => [posix.normalize(file.name.replaceAll('\\', '/')), file.bytes]));
  let vault: ReturnType<typeof vaultAttachments> | undefined;
  const imported = [];
  for (const [path, bytes] of paths) {
    if (!/\.md$/i.test(path)) continue;
    const { frontmatter, markdownText: source } = splitMarkdown(lf(bytes.toString('utf8')));
    const heading = source.match(/^(?:[ \t]*\n)* {0,3}#[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*(?:\n|$)/);
    const title = heading?.[1] ?? source.match(/^#\s+(.+)$/m)?.[1] ?? posix.basename(path).replace(/\.md$/i, '');
    const body = heading ? source.slice(heading[0].length).trimStart() : source;
    const missing = new Set<string>();
    const output = [frontmatter];
    let readFromVault: ((image: string) => Buffer | undefined) | undefined;
    let cursor = 0;
    const matches = body.matchAll(new RegExp(`${obsidianEmbed.source}|${/!\[([^\]]*)\]\((<[^>]+>|[^\n)]+?)([ \t]+"[^"\n]*")?\)/.source}`, 'g'));
    for (const match of matches) {
      const [, wiki, alias, alt, destination, imageTitle = ''] = match;
      const raw = wiki ?? destination.replace(/^<(.+)>$/, '$1');
      if (/^(?:[\w+-]+:|\/\/|#)/i.test(raw)) continue;
      const image = wiki ? obsidianImage(wiki) : decodeImagePath(raw);
      if (!image) continue;
      const relative = posix.normalize(posix.join(posix.dirname(path), image));
      let attachment = paths.get(relative) ?? paths.get(posix.normalize(image));
      if (!attachment && !image.includes('/')) {
        const candidates = [...paths].filter(([path]) => path.endsWith(`/${image}`));
        if (candidates.length === 1) attachment = candidates[0][1];
      }
      if (!attachment && settings.obsidianDirectory) {
        vault ??= vaultAttachments(obsidianVaultRoot(settings.obsidianDirectory));
        readFromVault ??= vault(path, source);
        attachment = readFromVault(image);
      }
      if (!attachment) { missing.add(image); continue; }
      const media = await library.image(attachment, settings.r2).catch(error => {
        if (!(error instanceof StudioError) || error.statusCode !== 400) throw error;
        missing.add(image);
      });
      if (!media) continue;
      const caption = (alt ?? alias ?? '').replace(/[\\\[\]]/g, '\\$&');
      output.push(body.slice(cursor, match.index), `![${caption}](media:${media.data.id}${imageTitle})`);
      cursor = match.index + match[0].length;
    }
    output.push(body.slice(cursor));
    const id = `article-${randomUUID()}`;
    const category = library.store.site().articleCategories[0].id;
    const entry = library.store.save('articles', id, { body: { zh: output.join('') }, data: {
      id, slug: id, category, date: new Date().toISOString().slice(0, 10), status: 'draft',
      title: { zh: title },
    } });
    imported.push({ entry, missing: [...missing] });
  }
  return imported;
}
