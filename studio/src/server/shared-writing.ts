import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, extname, isAbsolute, join, relative, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { parseMarkdown, splitMarkdown } from '@cairn/shared';
import type { Locale } from '@cairn/shared';
import { visit } from 'unist-util-visit';
import { assertInsideRoot, hash, StudioError, writeJson, writeText } from './fs-utils.ts';
import { decodeImagePath, obsidianEmbed, obsidianImage } from './obsidian.ts';
import type { ContentStore } from './store.ts';

export type WritingRoot = { kind: 'vault'; vault: string; subdirectory: string; attachments?: string } | { kind: 'site'; directory: string };
export type SharedArticle = { source: string; articleId: string; locale: Locale };

function within(root: string, file: string) {
  return !isAbsolute(file) && file !== '..' && !file.startsWith(`..${sep}`) && root.length > 0;
}

function inside(root: string, file: string) {
  if (!within(root, relative(root, file))) throw new StudioError(400, '共享稿路径超出选定目录');
  return file;
}

export function sharedWriting(root: WritingRoot) {
  const vault = realpathSync(root.kind === 'vault' ? root.vault : root.directory);
  const location = root.kind === 'vault' ? root.subdirectory : 'writing';
  const directory = inside(vault, realpathSync(assertInsideRoot(vault, location)));
  if (directory === vault || location.split(/[/\\]/).includes('.obsidian')) throw new StudioError(400, '请选择库内独立的写作子目录');
  const attachments = root.kind === 'vault' && root.attachments
    ? inside(vault, realpathSync(assertInsideRoot(vault, root.attachments))) : directory;
  if (attachments === vault) throw new StudioError(400, '请选择独立的附件目录');
  function sourcePath(source: string) {
    if (extname(source).toLowerCase() !== '.md') throw new StudioError(400, '请选择 Markdown 稿件');
    try { return inside(directory, realpathSync(assertInsideRoot(directory, source))); }
    catch (error) { if (error instanceof StudioError) throw error; throw new StudioError(404, `找不到共享稿 ${source}，请确认位置后重试`); }
  }
  function read(source: string) {
    const text = readFileSync(sourcePath(source), 'utf8');
    return { ...splitMarkdown(text), revision: hash(text), text };
  }
  return {
    directory, attachments, vault, sourcePath, read,
    save(source: string, revision: string, markdownText: string) {
      const original = read(source);
      if (revision !== original.revision) throw new StudioError(409, '共享稿已在另一端保存，请重新读取并合并修改');
      const path = sourcePath(source);
      const ending = original.frontmatter.includes('\r\n') ? '\r\n' : '\n';
      const prefix = original.frontmatter.endsWith('---') ? `${original.frontmatter}${ending}` : original.frontmatter;
      const value = prefix + markdownText;
      const temp = `${path}.${randomUUID()}.tmp`;
      try { writeFileSync(temp, value, 'utf8'); renameSync(temp, path); }
      finally { rmSync(temp, { force: true }); }
      return hash(value);
    },
    async project(link: SharedArticle, destination: ContentStore) {
      const { markdownText } = read(link.source);
      const images: { start: number; end: number; url: string; alt: string; title?: string | null; wiki?: boolean }[] = [];
      const tree = parseMarkdown(markdownText);
      visit(tree, 'image', node => {
        if (node.position?.start.offset === undefined || node.position.end.offset === undefined || /^(?:[a-z][\w+.-]*:|\/)/i.test(node.url)) return;
        images.push({ start: node.position.start.offset, end: node.position.end.offset, url: decodeImagePath(node.url), alt: node.alt ?? '', title: node.title });
      });
      visit(tree, 'text', node => {
        const start = node.position?.start.offset;
        const end = node.position?.end.offset;
        if (start === undefined || end === undefined) return;
        for (const match of markdownText.slice(start, end).matchAll(new RegExp(obsidianEmbed, 'g'))) {
          const url = obsidianImage(match[1]);
          if (url) images.push({ start: start + match.index, end: start + match.index + match[0].length, url, alt: match[2] ?? '', wiki: true });
        }
      });
      const files = new Map<string, { bytes: Buffer; file: string; width: number; height: number; kind: 'image' | 'gif' }>();
      const sourceDirectory = dirname(sourcePath(link.source));
      const assetRoots = [...new Set([directory, attachments])];
      const allowed = (file: string) => assetRoots.some(root => within(root, relative(root, file)));
      let attachmentsByName: Map<string, Set<string>> | undefined;
      function findEmbed(name: string) {
        if (!attachmentsByName) {
          attachmentsByName = new Map();
          for (const root of assetRoots) for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
            if (!entry.isFile()) continue;
            const matches = attachmentsByName.get(entry.name) ?? new Set<string>();
            matches.add(join(entry.parentPath, entry.name));
            attachmentsByName.set(entry.name, matches);
          }
        }
        const matches = attachmentsByName.get(name);
        if (matches?.size === 1) return [...matches][0];
      }
      let projected = markdownText;
      for (const image of images.sort((a, b) => b.start - a.start)) {
        const paths = [join(sourceDirectory, image.url), join(attachments, image.url)];
        if (image.wiki) paths.push(join(vault, image.url));
        const existing = paths.filter(path => existsSync(path)).map(path => realpathSync(path));
        const file = existing.find(allowed) ?? (image.wiki && !image.url.includes('/') ? findEmbed(image.url) : undefined);
        if (!file) throw new StudioError(400, `${link.source}：${existing.length ? '图片超出写作及附件目录' : '找不到图片'} ${image.url}`);
        const bytes = readFileSync(file);
        const digest = hash(bytes);
        const id = `shared-${digest.slice(0, 24)}`;
        const info = await sharp(bytes).metadata();
        const extension = info.format === 'jpeg' ? 'jpg' : info.format;
        files.set(id, { bytes, file: `${id}.${extension}`, kind: info.format === 'gif' ? 'gif' : 'image', width: info.width, height: info.pageHeight ?? info.height });
        const alt = image.alt.replace(/[\\[\]]/g, '\\$&');
        const title = image.title ? ` "${image.title.replace(/["\\]/g, '\\$&')}"` : '';
        projected = `${projected.slice(0, image.start)}![${alt}](media:${id}${title})${projected.slice(image.end)}`;
      }
      if (!destination.get('articles', link.articleId)) throw new StudioError(404, '请先建立作品元数据');
      for (const [id, { bytes, file, ...metadata }] of files) {
        const path = destination.path(`assets/${file}`);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, bytes);
        writeJson(destination.path(`media/${id}.json`), { ...metadata, id, file, status: 'published', hash: hash(bytes) });
      }
      const path = destination.files('articles', link.articleId)[link.locale === 'zh' ? 1 : 2];
      writeText(destination.path(path), projected);
      return { body: projected, media: [...files.keys()] };
    },
  };
}
