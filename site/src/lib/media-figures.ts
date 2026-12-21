import { mediaReferenceFile, parseGameEmbedLink, parseMediaAlt } from '@cairn/shared/markdown';
import { localize, publicMediaUrl, resolveMedia } from '@cairn/shared';
import type { Game, Locale, Media } from '@cairn/shared';
import type { Element, ElementContent, Root } from 'hast';
import { href } from './i18n.ts';

const element = (tagName: string, properties: Element['properties'], children: ElementContent[]): Element => ({
  type: 'element', tagName, properties, children,
});

const text = (value: string) => ({ type: 'text' as const, value });

export function mediaFigures({ media, assetPaths, games = [], locale = 'zh', allowMissing = false, mediaUrl = publicMediaUrl, docDir, showPhotoExif = true }: {
  media: Media[]; assetPaths: ReadonlyMap<string, string>; allowMissing?: boolean;
  games?: Game[]; locale?: Locale;
  mediaUrl?: (item: Pick<Media, 'file' | 'url'>) => string;
  docDir?: string;
  showPhotoExif?: boolean;
}) {
  const items = new Map(media.map(item => [item.id, item]));
  const byFile = new Map(media.map(item => [item.file, item]));
  const localFile = (src: string) => mediaReferenceFile(src, docDir, byFile, process.platform === 'win32');
  function visit(parent: Root | Element, inParagraph = false, linked = false) {
    for (let index = 0; index < parent.children.length; index++) {
      const node = parent.children[index];
      if (node.type !== 'element') continue;
      if (node.tagName === 'p' && node.children.length > 1) {
        const groups: ElementContent[][] = [];
        let cursor = 0;
        let validMediaGroups = true;
        let promotedCaption = false;
        while (cursor < node.children.length) {
          const current = node.children[cursor];
          if (current.type === 'text' && /^[\r\n\t ]+$/.test(current.value)) { cursor++; continue; }
          const image = node.children[cursor];
          if (image.type !== 'element' || image.tagName !== 'img' || !localFile(String(image.properties.src))) { validMediaGroups = false; break; }
          cursor++;
          const separator = node.children[cursor];
          if ((separator?.type === 'element' && separator.tagName === 'br') || (separator?.type === 'text' && /^[\r\n\t ]+$/.test(separator.value) && /\r?\n/.test(separator.value))) {
            const emphasis = node.children[cursor + 1];
            if (emphasis?.type === 'element' && emphasis.tagName === 'em' && !image.properties.title && emphasis.children.every(child => child.type === 'text')) {
              const caption = emphasis.children.map(child => child.type === 'text' ? child.value : '').join('').trim();
              if (!caption) { validMediaGroups = false; break; }
              image.properties.title = caption;
              promotedCaption = true;
              cursor += 2;
            } else cursor++;
          }
          groups.push([image]);
        }
        if (validMediaGroups && groups.length && (groups.length > 1 || promotedCaption)) {
          parent.children.splice(index, 1, ...groups.map(group => element('p', {}, group)));
          index--;
          continue;
        }
        const images = node.children.filter(child => child.type !== 'text' || child.value.trim());
        if (images.length && images.every(child => child.type === 'element' && child.tagName === 'img' && localFile(String(child.properties.src)))) {
          parent.children.splice(index, 1, ...images.map(img => element('p', {}, [img])));
          index--;
          continue;
        }
      }
      const img = node.tagName === 'p' && node.children.length === 1 ? node.children[0] : node;
      if (node.properties['data-game-embed']) {
        const link = node.children.find(child => child.type === 'element' && child.tagName === 'a');
        const embed = link?.type === 'element' && parseGameEmbedLink(String(link.properties.href ?? ''), String(link.properties.title ?? ''));
        const game = embed && games.find(item => item.id === embed.gameId);
        if (embed && game) {
          const language = embed.locale ?? locale;
          const title = localize(game.title, language);
          const media = game.coverMediaId ? resolveMedia(game.coverMediaId, items) : undefined;
          const cover = media?.poster ?? media?.item;
          const note = (embed.customNote.trim() || localize(game.note, language)).replace(/\s+/g, ' ').trim();
          const hasNote = !!localize(game.note, language).trim();
          parent.children[index] = element('a', { className: ['game-embed-card'], href: `${href(language, 'games')}#game-${game.id}`,
            'data-game-id': game.id, 'data-game-locale': language, ...(hasNote ? { ariaHasPopup: 'dialog' } : {}) }, [
            element('span', { className: ['game-embed-cover'] }, [
              cover ? element('img', { src: mediaUrl(cover), alt: '', loading: 'lazy' }, [])
                : element('span', { className: ['game-cover-typo'] }, [text(game.typoChar ?? title[0] ?? '')]),
            ]),
            element('span', { className: ['game-embed-copy'] }, [
              element('span', { className: ['game-embed-title'] }, [text(title)]),
              ...(note ? [element('span', { className: ['game-embed-meta'] }, [text(note)])] : []),
            ]),
          ]);
          continue;
        }
        node.tagName = 'p';
        delete node.properties['data-game-embed'];
      }
      if (img.type !== 'element' || img.tagName !== 'img') {
        visit(node, inParagraph || node.tagName === 'p', linked || node.tagName === 'a');
        continue;
      }
      const reference = String(img.properties.src ?? '');
      const file = localFile(reference);
      const { alt, width: sizedWidth, ratio } = parseMediaAlt(String(img.properties.alt ?? ''));
      const size = sizedWidth ? `${sizedWidth}px` : ratio ? `${ratio * 100}%` : undefined;
      const sizing = size ? { style: `max-width: min(100%, ${size})`, 'data-sized-media': true } : {};
      img.properties.alt = alt;
      if (!file) {
        if (size) Object.assign(img.properties, sizing);
        continue;
      }
      const registered = byFile.get(file);
      if (!registered && assetPaths.has(file)) {
        img.properties.src = mediaUrl({ file });
        img.properties.loading = 'lazy';
        if (size) Object.assign(img.properties, sizing);
        continue;
      }
      const media = registered && resolveMedia(registered.id, items);
      const caption = String(img.properties.title ?? '').trim() || alt;
      if (!media) {
        if (!allowMissing) throw new Error(`正文找不到媒体「${file}」`);
        parent.children[index] = element(node === img ? 'span' : 'p', { className: ['missing-media'] }, [
          element('span', { lang: 'zh' }, [text('媒体缺失')]),
          element('span', { lang: 'en' }, [text('Media unavailable')]),
          ...(caption ? [text(` · ${caption}`)] : []),
        ]);
        continue;
      }
      const { item, poster } = media;
      const src = mediaUrl(item);
      const { width, height } = item;
      const displaySizing = size ? { ...sizing, style: `${sizing.style}; width: ${Math.min(width, sizedWidth ?? width * (ratio ?? 1))}px` } : sizing;
      const exif = showPhotoExif && item.exif?.trim();
      const lightbox = { href: src, 'data-lightbox': true, 'data-width': width, 'data-height': height,
        ...(caption ? { 'data-title': caption } : {}), ...(exif ? { 'data-meta': exif } : {}) };
      img.properties = { ...img.properties, src: poster ? mediaUrl(poster) : src, width, height, loading: 'lazy' };
      if (node === img) {
        if (size) Object.assign(img.properties, displaySizing);
        if (parent.type !== 'element' || parent.tagName !== 'li' || parent.children.length !== 1) {
          img.properties['data-inline-media'] = true;
        }
        const video = item.kind === 'video' && poster ? { 'data-video': mediaUrl(poster), 'data-duration': item.duration } : undefined;
        if (linked || (!inParagraph && !video)) continue;
        const link = element('a', { ...lightbox, ...video, ...(caption ? { ariaLabel: caption } : {}) }, [img]);
        if (inParagraph) {
          img.properties.alt = alt;
          delete img.properties.title;
          if (size) { delete img.properties.style; delete img.properties['data-sized-media']; }
          parent.children[index] = element('span', { className: ['inline-media'], ...displaySizing }, [link,
            ...(caption ? [element('span', { className: ['inline-media-caption'] }, [text(caption)])] : []),
          ]);
        } else parent.children[index] = link;
        continue;
      }
      img.properties.alt = alt;
      delete img.properties.title;
      const figcaption = caption ? [element('figcaption', {}, [text(caption)])] : [];
      parent.children[index] = item.kind === 'video' && poster ? element('figure', { className: ['media-figure', 'clip-card'] }, [
        element('div', { className: ['clip-stage'], 'data-clip': true }, [
          element('video', { className: ['clip-video'], src, poster: mediaUrl(poster), width, height, style: `aspect-ratio: ${width} / ${height}`,
            controls: true, loop: true, preload: 'metadata', playsInline: true, ariaLabel: caption }, []),
          element('a', { ...lightbox, className: ['clip-expand-btn'], 'data-video': mediaUrl(poster), 'data-duration': item.duration }, [text(caption)]),
        ]), ...figcaption,
      ]) : element('figure', { className: ['media-figure'], ...displaySizing, ...(!size && height > width ? { 'data-portrait-media': true } : {}), ...(width >= 640 ? { 'data-wide-media': true } : {}) }, [
        element('a', { ...lightbox, ...(caption ? { ariaLabel: caption } : {}) }, [img]), ...figcaption,
      ]);
    }
  }
  return (tree: Root) => visit(tree);
}
