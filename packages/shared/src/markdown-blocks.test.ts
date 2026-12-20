import { expect, it } from 'vitest';
import { parseMarkdownBlocks, reorderMarkdownBlocks } from './markdown.ts';

const morning = '![石阶|300](../../assets/morning.jpg "清晨的石阶")';
const bridge = '![桥](../../assets/iron%20bridge.jpg "铁桥侧面")';
const clip = '![篝火](../../assets/fire.mp4)';
const join = (...blocks: string[]) => blocks.join('\n\n');

it('reorders standalone photo and video blocks by index and removes only the selected occurrence', () => {
  const body = join(morning, bridge, clip, bridge);
  expect(parseMarkdownBlocks(body)).toMatchObject([
    { index: 0, kind: 'media', file: 'morning.jpg', preview: '清晨的石阶', source: morning },
    { index: 1, kind: 'media', file: 'iron bridge.jpg', preview: '铁桥侧面', source: bridge },
    { index: 2, kind: 'media', file: 'fire.mp4', preview: '篝火' },
    { index: 3, kind: 'media', file: 'iron bridge.jpg' },
  ]);
  expect(reorderMarkdownBlocks(body, [2, 3, 0])).toBe(join(clip, bridge, morning));
  expect(reorderMarkdownBlocks(morning, [])).toBe('');
});

it('moves media across headings and moves headings and prose as independent blocks', () => {
  const body = join('## 清晨', '**天亮了**。', morning, '## 铁桥', bridge, '河水还在流。');
  expect(parseMarkdownBlocks(body).map(({ kind, preview }) => [kind, preview])).toEqual([
    ['text', '清晨'], ['text', '天亮了。'], ['media', '清晨的石阶'], ['text', '铁桥'], ['media', '铁桥侧面'], ['text', '河水还在流。'],
  ]);
  expect(reorderMarkdownBlocks(body, [0, 1, 2, 4, 3, 5])).toBe(join('## 清晨', '**天亮了**。', morning, bridge, '## 铁桥', '河水还在流。'));
  expect(reorderMarkdownBlocks(body, [3, 5, 4, 0, 1, 2])).toBe(join('## 铁桥', '河水还在流。', bridge, '## 清晨', '**天亮了**。', morning));
});

it('sorts and removes individual consecutive images while keeping mixed paragraphs whole', () => {
  const mixed = `路过 ${bridge} 回家。`;
  const body = join(`${morning}\n${bridge}\n${clip}`, '## 到家', mixed);
  expect(parseMarkdownBlocks(body).map(({ kind, source }) => [kind, source])).toEqual([
    ['media', morning], ['media', bridge], ['media', clip], ['text', '## 到家'], ['text', mixed],
  ]);
  expect(reorderMarkdownBlocks(body, [0, 1, 2, 3, 4])).toBe(body);
  expect(reorderMarkdownBlocks(body, [0, 2, 3, 1, 4])).toBe(join(morning, clip, '## 到家', bridge, mixed));
  expect(reorderMarkdownBlocks(body, [0, 2, 3, 4])).toBe(join(morning, clip, '## 到家', mixed));
});

it('preserves a remaining photo’s trailing space when removing it from a group', () => {
  const photo = `${bridge} `;
  const heading = '## 到家';
  const body = join(`${morning}\n${photo}`, heading);
  expect(reorderMarkdownBlocks(body, [1, 2])).toBe(join(photo, heading));
});

it.each([
  [join('1. 第一组', morning, '1. 第二组'), [0, 2]],
  [join('    第一段', morning, '    第二段'), [0, 2]],
  [join('## 标题', morning, '```md\n未闭合'), [2, 0, 1]],
])('refuses to save a reorder that merges or swallows blocks: %s', (body, indices) => {
  expect(reorderMarkdownBlocks(body, indices)).toBeUndefined();
});

it('leaves definitions at the end and preserves frontmatter, line endings and raw Markdown slices', () => {
  const frontmatter = '---\r\ntitle: 松间\r\n---\r\n';
  const html = '  <aside>原文</aside>';
  const quote = '> 引文\r\n>   保留空格  ';
  const code = '```md\r\n![原文](ignored.jpg)\r\n```';
  const reference = '![桥|300][bridge]';
  const inline = '文字和 ![行内](../../assets/morning.jpg) 不拆开。';
  const definitions = ' [bridge]: ../../assets/iron%20bridge.jpg "铁桥"\r\n[other]: /other';
  const body = frontmatter + '\r\n' + [html, quote, code, reference, inline, definitions].join('\r\n\r\n') + '\r\n';
  expect(parseMarkdownBlocks(body)).toMatchObject([
    { kind: 'text', type: 'html', source: html }, { kind: 'text', type: 'blockquote', source: quote },
    { kind: 'text', type: 'code', source: code }, { kind: 'media', file: 'iron bridge.jpg', preview: '铁桥', source: reference },
    { kind: 'text', type: 'paragraph', source: inline },
  ]);
  expect(reorderMarkdownBlocks(body, [0, 1, 2, 3, 4])).toBe(body);
  expect(reorderMarkdownBlocks(body, [3, 1, 2, 4, 0])).toBe(frontmatter + '\r\n' +
    [reference, quote, code, inline, html, definitions].join('\r\n\r\n') + '\r\n');
});
