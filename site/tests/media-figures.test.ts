import type { Element, Root } from 'hast';
import { expect, it } from 'vitest';
import { mediaFigures } from '../src/lib/media-figures.ts';
import { gameSchema, parseMediaAlt, mediaAlt, markdownReferences } from '@cairn/shared';
import { replaceReference } from '../../studio/src/server/migration.ts';

const transform = mediaFigures({ assetPaths: new Map(),
  media: [{ id: 'alley', kind: 'image', file: 'alley.jpg', width: 800, height: 600 }],
});
const image = (src = '../../assets/alley.jpg'): Element => ({ type: 'element', tagName: 'img', properties: { src, alt: '石阶' }, children: [] });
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

it('promotes next-line emphasis to a portrait figure caption and lightbox title', () => {
  const first = image();
  const tree: Root = { type: 'root', children: [element('p', first, { type: 'text', value: '\n' }, element('em', { type: 'text', value: '图注' }))] };
  mediaFigures({ assetPaths: new Map(), media: [{ id: 'alley', kind: 'image', file: 'alley.jpg', width: 600, height: 800 }] })(tree);
  expect(tree.children).toHaveLength(1);
  expect(tree.children[0]).toMatchObject({ tagName: 'figure', properties: { className: ['media-figure'], 'data-portrait-media': true }, children: [
    { tagName: 'a', properties: { 'data-title': '图注' } }, { tagName: 'figcaption', children: [{ value: '图注' }] },
  ] });
});

it('keeps same-line, titled and rich emphasis text separate from image captions', () => {
  const sameLine = image();
  const titled = image();
  titled.properties.title = '已有标题';
  const rich = image();
  const tree: Root = { type: 'root', children: [
    element('p', sameLine, { type: 'text', value: ' ' }, element('em', { type: 'text', value: '同行' })),
    element('p', titled, { type: 'text', value: '\n' }, element('em', { type: 'text', value: '另外的文字' })),
    element('p', rich, { type: 'text', value: '\n' }, element('em', element('strong', { type: 'text', value: '加粗' }))),
    element('p', image()), element('p', element('em', { type: 'text', value: '独立段落' })),
  ] };
  transform(tree);
  expect(tree.children.map(node => (node as Element).tagName)).toEqual(['p', 'p', 'p', 'figure', 'p']);
  expect(tree.children[1]).toMatchObject({ children: [
    { tagName: 'span', children: [{ tagName: 'a', properties: { 'data-title': '已有标题' } }, { tagName: 'span', children: [{ value: '已有标题' }] }] },
    { type: 'text' }, { tagName: 'em', children: [{ value: '另外的文字' }] },
  ] });
  expect(tree.children[2]).toMatchObject({ children: [
    { tagName: 'span', children: [{ tagName: 'a', properties: { 'data-title': '石阶' } }, { tagName: 'span', children: [{ value: '石阶' }] }] },
    { type: 'text' }, { tagName: 'em', children: [{ tagName: 'strong' }] },
  ] });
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

it.each([
  ['说明|300', { alt: '说明', width: 300 }, '300px'],
  ['300', { alt: '', width: 300 }, '300px'],
  ['|300', { alt: '', width: 300 }, '300px'],
  ['说明|0.45', { alt: '说明', ratio: 0.45 }, '45%'],
  ['0.45', { alt: '', ratio: 0.45 }, '45%'],
  ['说明|1.25', { alt: '说明', ratio: 1 }, '100%'],
])('parses and renders explicit Markdown image size %s', (source, expected, size) => {
  expect(parseMediaAlt(source)).toEqual(expected);
  expect(mediaAlt(source)).toBe(expected.alt);
  const img = image();
  img.properties.alt = source;
  const tree: Root = { type: 'root', children: [element('p', img)] };
  transform(tree);
  expect(tree.children[0]).toMatchObject({ properties: { style: `max-width: min(100%, ${size}); width: ${'width' in expected ? expected.width : 800 * expected.ratio}px`, 'data-sized-media': true } });
  expect(img.properties.alt).toBe(expected.alt);
});

it('preserves Obsidian image width when importing a reference', () => {
  const body = '![[山路.png|300]]';
  const [ref] = markdownReferences(body);
  expect(replaceReference(body, ref, '../../assets/road.png')).toBe('![|300](../../assets/road.png)');
  expect(mediaAlt(ref.label)).toBe('');
  expect(parseMediaAlt('说明|5000')).toEqual({ alt: '说明|5000' });
});

it('marks portrait figures for the desktop height cap only without an explicit size', () => {
  const portrait = mediaFigures({ assetPaths: new Map(), media: [{ id: 'alley', kind: 'image', file: 'alley.jpg', width: 600, height: 1000 }] });
  const sized = image();
  sized.properties.alt = '|300';
  const tree: Root = { type: 'root', children: [element('p', image()), element('p', sized)] };
  portrait(tree);
  expect(tree.children[0]).toMatchObject({ properties: { 'data-portrait-media': true } });
  expect(tree.children[1]).not.toHaveProperty('properties.data-portrait-media');
});

it('renders standalone game links and leaves missing, external and inline links intact', () => {
  const game = gameSchema.parse({ id: 'pine', title: { zh: '松林', en: 'Pine' }, status: 'published', year: 2026, note: { zh: '林间漫步' }, coverMediaId: 'alley' });
  const link = (href: string): Element => ({ ...element('a', { type: 'text', value: '链接' }), properties: { href } });
  const embed = (href: string): Element => ({ ...element('div', link(href)), properties: { 'data-game-embed': true } });
  const inline = element('p', { type: 'text', value: '试试 ' }, link('/games#game-pine'));
  const missing = element('p', link('/games#game-missing'));
  const external = element('p', link('https://example.com/games#game-pine'));
  const tree: Root = { type: 'root', children: [embed('/games#game-pine'), embed('/en/games#game-pine'),
    embed('games#game-pine'), embed('/games#game-missing'), external, inline] };
  mediaFigures({ assetPaths: new Map(), games: [game], media: [{ id: 'alley', kind: 'image', file: 'alley.jpg', width: 800, height: 600 }] })(tree);
  expect(tree.children[0]).toMatchObject({ tagName: 'a', properties: { className: ['game-embed-card'], href: '/games/#game-pine' },
    children: [{ children: [{ tagName: 'img', properties: { src: '/assets/alley.jpg' } }] }, { children: [{ children: [{ value: '松林' }] }, { children: [{ value: '林间漫步' }] }] }] });
  expect(tree.children[1]).toMatchObject({ properties: { href: '/en/games/#game-pine' } });
  expect(tree.children[2]).toMatchObject({ properties: { href: '/games/#game-pine' } });
  expect(tree.children.slice(3)).toEqual([missing, external, inline]);
});


it('keeps EXIF without generating a caption from the asset filename', () => {
  const img = image();
  img.properties.alt = '';
  const tree: Root = { type: 'root', children: [element('p', img)] };
  mediaFigures({ assetPaths: new Map(), media: [{ id: 'alley', kind: 'image', file: 'alley.jpg', width: 800, height: 600, exif: '35mm' }] })(tree);
  const figure = tree.children[0] as Element;
  expect(figure.children[0]).toMatchObject({ properties: { 'data-meta': '35mm' } });
  expect(figure.children[0]).not.toHaveProperty('properties.data-title');
  expect(figure.children).toHaveLength(1);
});

it('rejects unresolved media in nested images', () => {
  const tree: Root = { type: 'root', children: [element('ul', element('li', image('../../assets/missing.jpg')))] };
  expect(() => transform(tree)).toThrow('正文找不到媒体「missing.jpg」');
});

it('shows a local preview placeholder for missing standalone and inline images', () => {
  const tree: Root = { type: 'root', children: [element('p', image('../../assets/missing.jpg')), element('li', image('../../assets/missing.jpg'))] };
  mediaFigures({ assetPaths: new Map(), media: [], allowMissing: true })(tree);
  expect(tree.children[0]).toMatchObject({ tagName: 'p', properties: { className: ['missing-media'] } });
  expect(tree.children[1]).toMatchObject({ children: [{ tagName: 'span', properties: { className: ['missing-media'] } }] });
});

it('renders Markdown videos with a poster, caption and lightbox playback', () => {
  const tree: Root = { type: 'root', children: [element('p', image('../../assets/clip.mp4'))] };
  mediaFigures({ assetPaths: new Map(), media: [
    { id: 'clip', kind: 'video', file: 'clip.mp4', width: 1920, height: 1080, duration: 18, posterMediaId: 'poster' },
    { id: 'poster', kind: 'image', file: 'poster.webp', width: 1920, height: 1080 },
  ] })(tree);
  expect(tree.children[0]).toMatchObject({ tagName: 'figure', children: [
    { tagName: 'div', children: [
      { tagName: 'video', properties: { src: '/assets/clip.mp4', poster: '/assets/poster.webp', controls: true } },
      { tagName: 'a', properties: { 'data-lightbox': true, 'data-duration': 18, 'data-video': '/assets/poster.webp' } },
    ] }, { tagName: 'figcaption' },
  ] });
});
