import { mediaReferenceFile, mediaAlt } from '@cairn/shared/markdown';
import { publicMediaUrl, resolveMedia } from '@cairn/shared';
import type { Media } from '@cairn/shared';
import type { Element, ElementContent, Root } from 'hast';

const element = (tagName: string, properties: Element['properties'], children: ElementContent[]): Element => ({
  type: 'element', tagName, properties, children,
});

const text = (value: string) => ({ type: 'text' as const, value });

export function mediaFigures({ media, assetPaths, allowMissing = false, mediaUrl = publicMediaUrl }: {
  media: Media[]; assetPaths: ReadonlyMap<string, string>; allowMissing?: boolean;
  mediaUrl?: (item: Pick<Media, 'file' | 'url'>) => string;
}) {
  const items = new Map(media.map(item => [item.id, item]));
  const byFile = new Map(media.map(item => [item.file, item]));
  const localFile = (src: string) => mediaReferenceFile(src, undefined, byFile, process.platform === 'win32');
  function visit(parent: Root | Element, inParagraph = false, linked = false) {
    for (let index = 0; index < parent.children.length; index++) {
      const node = parent.children[index];
      if (node.type !== 'element') continue;
      if (node.tagName === 'p' && node.children.length > 1) {
        const images = node.children.filter(child => child.type !== 'text' || child.value.trim());
        if (images.length && images.every(child => child.type === 'element' && child.tagName === 'img' && localFile(String(child.properties.src)))) {
          parent.children.splice(index, 1, ...images.map(img => element('p', {}, [img])));
          index--;
          continue;
        }
      }
      const img = node.tagName === 'p' && node.children.length === 1 ? node.children[0] : node;
      if (img.type !== 'element' || img.tagName !== 'img') {
        visit(node, inParagraph || node.tagName === 'p', linked || node.tagName === 'a');
        continue;
      }
      const reference = String(img.properties.src ?? '');
      const file = localFile(reference);
      if (!file) continue;
      const registered = byFile.get(file);
      if (!registered && assetPaths.has(file)) {
        img.properties.src = mediaUrl({ file });
        img.properties.loading = 'lazy';
        continue;
      }
      const media = registered && resolveMedia(registered.id, items);
      const alt = mediaAlt(String(img.properties.alt ?? ''));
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
      const exif = item.exif?.trim();
      const lightbox = { href: src, 'data-lightbox': true, 'data-width': width, 'data-height': height,
        ...(caption ? { 'data-title': caption } : {}), ...(exif ? { 'data-meta': exif } : {}) };
      const credit = [
        ...(caption ? [text(caption)] : []),
        ...(exif ? [element('span', { className: ['frame-meta', 'tabular'] }, [text(exif)])] : []),
      ];
      img.properties = { ...img.properties, src: poster ? mediaUrl(poster) : src, width, height, loading: 'lazy' };
      if (node === img) {
        if (parent.type !== 'element' || parent.tagName !== 'li' || parent.children.length !== 1) {
          img.properties['data-inline-media'] = true;
        }
        const video = item.kind === 'video' && poster ? { 'data-video': mediaUrl(poster), 'data-duration': item.duration } : undefined;
        if (linked || (!inParagraph && !video)) continue;
        const link = element('a', { ...lightbox, ...video, ...(caption ? { ariaLabel: caption } : {}) }, [img]);
        if (inParagraph) {
          img.properties.alt = alt;
          delete img.properties.title;
          parent.children[index] = element('span', { className: ['inline-media'] }, [link,
            ...(credit.length ? [element('span', { className: ['inline-media-caption'] }, credit)] : []),
          ]);
        } else parent.children[index] = link;
        continue;
      }
      img.properties.alt = alt;
      delete img.properties.title;
      const figcaption = credit.length ? [element('figcaption', {}, credit)] : [];
      parent.children[index] = item.kind === 'video' && poster ? element('figure', { className: ['media-figure', 'clip-card'] }, [
        element('div', { className: ['clip-stage'], 'data-clip': true }, [
          element('video', { className: ['clip-video'], src, poster: mediaUrl(poster), width, height, style: `aspect-ratio: ${width} / ${height}`,
            controls: true, loop: true, preload: 'metadata', playsInline: true, ariaLabel: caption }, []),
          element('a', { ...lightbox, className: ['clip-expand-btn'], 'data-video': mediaUrl(poster), 'data-duration': item.duration }, [text(caption)]),
        ]), ...figcaption,
      ]) : element('figure', { className: ['media-figure'], ...(width >= 640 ? { 'data-wide-media': true } : {}) }, [
        element('a', { ...lightbox, ...(caption ? { ariaLabel: caption } : {}) }, [img]), ...figcaption,
      ]);
    }
  }
  return (tree: Root) => visit(tree);
}
