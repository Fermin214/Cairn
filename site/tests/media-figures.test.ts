import type { Element, Root } from 'hast';
import { expect, it } from 'vitest';
import { mediaFigures } from '../src/lib/media-figures.ts';

const transform = mediaFigures({
  media: [{ id: 'alley', kind: 'image', status: 'published', file: 'alley.jpg', width: 800, height: 600 }],
});
const image = (src = 'media:alley'): Element => ({ type: 'element', tagName: 'img', properties: { src, alt: '石阶' }, children: [] });
const element = (tagName: string, ...children: Element['children']): Element => ({ type: 'element', tagName, properties: {}, children });

it('renders standalone and inline captions and lightbox links without breaking a paragraph', () => {
  const standalone = image();
  const listItem = image();
  const inline = image();
  inline.properties.title = '午后图注';
  const quote = element('blockquote', element('p', standalone));
  const list = element('ul', element('li', listItem));
  const paragraph = element('p', { type: 'text', value: '午后 ' }, inline, { type: 'text', value: ' 回程。' });
  const tree: Root = { type: 'root', children: [quote, list, paragraph] };

  transform(tree);

  for (const img of [standalone, listItem, inline]) {
    expect(img.properties).toMatchObject({ src: '/assets/alley.jpg', width: 800, height: 600, loading: 'lazy' });
  }
  expect(inline.properties['data-inline-media']).toBe(true);
  expect(listItem.properties['data-inline-media']).toBeUndefined();
  expect(quote.children[0]).toMatchObject({
    tagName: 'figure',
    children: [
      { tagName: 'a', properties: { href: '/assets/alley.jpg', 'data-lightbox': true } },
      { tagName: 'figcaption', children: [{ type: 'text', value: '石阶' }] },
    ],
  });
  expect(tree.children.slice(1)).toEqual([list, paragraph]);
  expect(paragraph.children).toMatchObject([
    { type: 'text', value: '午后 ' },
    { tagName: 'span', children: [
      { tagName: 'a', properties: { href: '/assets/alley.jpg', 'data-lightbox': true, 'data-title': '午后图注' }, children: [inline] },
      { tagName: 'span', properties: { className: ['inline-media-caption'] }, children: [{ type: 'text', value: '午后图注' }] },
    ] },
    { type: 'text', value: ' 回程。' },
  ]);
});

it.each([
  ['1.00', '松枝说明', '', '松枝说明'],
  ['松枝.jpg|0.75', '松枝说明', '松枝.jpg', '松枝说明'],
  ['石阶|0.75', undefined, '石阶', '石阶'],
  ['0.75', undefined, '', ''],
  ['', undefined, '', ''],
])('keeps the caption and removes the Crepe ratio from %s', (sourceAlt, title, alt, caption) => {
  const img = image();
  img.properties = { ...img.properties, alt: sourceAlt, title };
  const tree: Root = { type: 'root', children: [element('p', img)] };
  transform(tree);
  const figure = tree.children[0] as Element;
  expect(img.properties.alt).toBe(alt);
  if (caption) {
    expect(figure.children[0]).toMatchObject({ properties: { 'data-title': caption } });
    expect(figure.children[1]).toMatchObject({ tagName: 'figcaption', children: [{ value: caption }] });
  } else {
    expect(figure.children[0]).not.toHaveProperty('properties.data-title');
    expect(figure.children).toHaveLength(1);
  }
});

it('keeps EXIF without generating a caption from the asset filename', () => {
  const img = image();
  img.properties.alt = '';
  const tree: Root = { type: 'root', children: [element('p', img)] };
  mediaFigures({ media: [{ id: 'alley', kind: 'image', status: 'published', file: 'IMG_0142.jpg', width: 800, height: 600, exif: '35mm' }] })(tree);
  const figure = tree.children[0] as Element;
  expect(figure.children[0]).toMatchObject({ properties: { 'data-meta': '35mm' } });
  expect(figure.children[0]).not.toHaveProperty('properties.data-title');
  expect(figure.children[1]).toMatchObject({ tagName: 'figcaption', children: [{ children: [{ value: '35mm' }] }] });
});

it('rejects unresolved media in nested images', () => {
  const tree: Root = { type: 'root', children: [element('ul', element('li', image('media:missing')))] };
  expect(() => transform(tree)).toThrow('正文找不到已发布的媒体「missing」');
});

it('omits draft images and videos with draft posters from published prose', () => {
  const paragraph = element('p', { type: 'text', value: '已经发布的正文' }, image('media:clip'));
  const tree: Root = { type: 'root', children: [element('p', image('media:draft')), paragraph] };
  mediaFigures({ media: [
    { id: 'clip', kind: 'video', status: 'published', file: 'clip.mp4', width: 1920, height: 1080, duration: 18, posterMediaId: 'draft' },
  ], draftMediaIds: new Set(['draft']) })(tree);
  expect(tree.children).toEqual([element('p', { type: 'text', value: '已经发布的正文' })]);
});

it('shows a local preview placeholder for missing standalone and inline images', () => {
  const tree: Root = { type: 'root', children: [element('p', image('media:missing')), element('li', image('media:missing'))] };
  mediaFigures({ media: [], includeDrafts: true })(tree);
  expect(tree.children[0]).toMatchObject({ tagName: 'p', properties: { className: ['missing-media'] } });
  expect(tree.children[1]).toMatchObject({ children: [{ tagName: 'span', properties: { className: ['missing-media'] } }] });
});

it('renders Markdown videos with a poster, caption and lightbox playback', () => {
  const tree: Root = { type: 'root', children: [element('p', image('media:clip'))] };
  mediaFigures({ media: [
    { id: 'clip', kind: 'video', status: 'published', file: 'clip.mp4', width: 1920, height: 1080, duration: 18, posterMediaId: 'poster' },
    { id: 'poster', kind: 'image', status: 'published', file: 'poster.webp', width: 1920, height: 1080 },
  ] })(tree);
  expect(tree.children[0]).toMatchObject({ tagName: 'figure', children: [
    { tagName: 'div', children: [
      { tagName: 'video', properties: { src: '/assets/clip.mp4', poster: '/assets/poster.webp', controls: true } },
      { tagName: 'a', properties: { 'data-lightbox': true, 'data-duration': 18, 'data-video': '/assets/poster.webp' } },
    ] }, { tagName: 'figcaption' },
  ] });
});
