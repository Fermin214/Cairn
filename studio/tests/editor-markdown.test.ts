import { readFileSync } from 'node:fs';
import { getSchema } from '@tiptap/core';
import { describe, expect, it } from 'vitest';
import { formatGameEmbedMarkdown, markdownGameReferences, parseMarkdown, parseMarkdownFile } from '@cairn/shared/markdown';
import { markdownExtensions } from '../src/client/components/MarkdownEditor.tsx';
import { editorToMarkdown, markdownToEditor } from '../src/client/components/editor-markdown.ts';

describe('所见即所得 Markdown 边界', () => {
  it('空表头可编辑，正文和列对齐随 Markdown 往返', () => {
    const schema = getSchema(markdownExtensions);
    const document = schema.nodeFromJSON(markdownToEditor('| | |\n| :--- | ---: |\n| Legacy | row |'));
    document.check();
    const table = document.firstChild!;
    expect(table.firstChild!.children.map(cell => [cell.type.name, cell.textContent])).toEqual([['tableHeader', ''], ['tableHeader', '']]);
    const edited = document.toJSON();
    edited.content[0].content[1].content[1].content[0].content[0].text = 'updated row';
    const saved = editorToMarkdown(edited);
    expect(saved).toContain('| Legacy | updated row |');
    expect(schema.nodeFromJSON(markdownToEditor(saved)).toJSON()).toEqual(edited);
  });

  it('媒体的 HTML 使用工作台地址，Markdown 保留正文相对路径', () => {
    const schema = getSchema(markdownExtensions);
    const source = '![松林|400](../../assets/pine.jpg "说明")\n\n![篝火](../../assets/campfire.mp4)\n';
    const document = schema.nodeFromJSON(markdownToEditor(source));
    const toDOM = schema.nodes.mediaFigure.spec.toDOM!;
    expect(toDOM(document.firstChild!)).toMatchObject(['figure', { 'data-src': '../../assets/pine.jpg', 'data-caption': '说明' },
      ['img', { src: '/api/assets/pine.jpg?poster=1' }]]);
    expect(toDOM(document.lastChild!)).toMatchObject(['figure', { 'data-src': '../../assets/campfire.mp4' },
      ['video', { src: '/api/assets/campfire.mp4' }]]);
    expect(editorToMarkdown(document.toJSON())).toBe(source);
  });

  it('图片与斜体图注双向往返，连续图片保持为媒体节点', () => {
    const schema = getSchema(markdownExtensions);
    const source = '![](img.jpg)\n*图注*\n![](a.jpg)\n![](b.jpg)\n*另一条图注*';
    const document = schema.nodeFromJSON(markdownToEditor(source));
    expect(document.toJSON().content?.map((node: { type?: string }) => node.type)).toEqual(['mediaFigure', 'mediaFigure', 'mediaFigure']);
    expect(document.firstChild?.attrs).toMatchObject({ caption: '图注', captionStyle: 'emphasis' });
    expect(document.lastChild?.attrs).toMatchObject({ caption: '另一条图注', captionStyle: 'emphasis' });
    expect(editorToMarkdown(document.toJSON()).trimEnd()).toBe(source);
    const edited = document.toJSON();
    edited.content[0].attrs.caption = '新图注';
    expect(editorToMarkdown(edited)).toContain('![](img.jpg)\n*新图注*');
    edited.content[0].attrs.caption = '';
    expect(editorToMarkdown(edited)).not.toContain('*新图注*');
  });

  it('不把独立斜体段、同行斜体或已有 title 误当图注', () => {
    const schema = getSchema(markdownExtensions);
    expect(markdownToEditor('![](img.jpg)\n\n*独立斜体段*').content?.map(node => node.type)).toEqual(['mediaFigure', 'paragraph']);
    expect(markdownToEditor('![](img.jpg) *同行斜体*').content?.[0].type).toBe('rawMarkdown');
    const titled = schema.nodeFromJSON(markdownToEditor('![](img.jpg "title")\n*文字*'));
    expect(editorToMarkdown(titled.toJSON()).trimEnd()).toBe('![](img.jpg "title")\n*文字*');
    const missing = markdownToEditor('![](cairn-missing:missing.jpg)\n*缺失图注*');
    expect(missing.content?.[0]).toMatchObject({ type: 'missingImage', attrs: { caption: '缺失图注', captionStyle: 'emphasis' } });
  });

  it('剪贴板中的引用式游戏卡片不依赖目标正文的定义', () => {
    const source = '[纸上游戏][game]\n\n[game]: /en/games#game-pine \'「好玩」 "再玩一次"\'';
    const schema = getSchema(markdownExtensions);
    const document = schema.nodeFromJSON(markdownToEditor(source));
    const output = schema.nodes.gameEmbed.spec.toDOM!(document.firstChild!);
    const copied = Array.isArray(output) ? String(output[2]) : '';
    const expected = [{ gameId: 'pine', locale: 'en', title: '纸上游戏', customNote: '「好玩」 "再玩一次"', reference: false }];
    expect(markdownGameReferences(copied)).toMatchObject(expected);
    expect(markdownGameReferences(`${copied}\n\n[game]: /games#game-other`)).toMatchObject(expected);
    expect(editorToMarkdown(document.toJSON()).trimEnd()).toBe(source);
  });

  it('修改真实文章的一段时保留围栏元数据、富对象和原样源码', () => {
    const { body } = parseMarkdownFile(readFileSync(new URL('../../examples/content/articles/rebuilding-cairn-site/index.md', import.meta.url), 'utf8'));
    const customNote = '「重读」时说 "值得一试" \\ again ';
    const game = formatGameEmbedMarkdown({ id: 'g-pine', title: { zh: '松林 [重制版]' } }, { locale: 'zh', bilingual: false, customNote });
    const raw = [
      '![引用图片][pine]', '[![带链接图片](pine.jpg "图注")](https://example.com)',
      '正文 ![行内图片](pine.jpg) 与脚注[^note]。', '<section>\n原始 HTML\n</section>',
      '- [x] 保留任务\n- [ ] 下一步', '[pine]: <pine.jpg> "引用图注"', '[^note]: 纸上笔记。',
      '> [引用\n> 游戏](/games#game-g-pine "引用短评")',
      '**[普通游戏链接](/games#game-g-pine)**',
    ];
    const source = [body, '原来的一段。', ...raw, '| 左 | 右 |\n| :--- | ---: |\n| 明 | **暗** |', game, '[引用游戏][related]',
      '[related]: /en/games#game-g-pine "On paper"'].join('\n\n');
    const schema = getSchema(markdownExtensions);
    const document = schema.nodeFromJSON(markdownToEditor(source));
    document.check();
    const children = [...document.children];
    const edit = children.findIndex(node => node.textContent === '原来的一段。');
    expect(edit).toBeGreaterThanOrEqual(0);
    children[edit] = schema.nodes.paragraph.create(null, schema.text('修改的一段。'));
    const saved = editorToMarkdown(schema.nodes.doc.create(null, children).toJSON());
    expect(saved).toContain('修改的一段。');
    expect(saved).toContain('```ts title="site/src/views/Reading.astro"');
    for (const block of raw) expect(saved).toContain(block);
    expect(saved).toContain('[引用游戏][related]');
    expect(markdownGameReferences(saved)).toMatchObject([
      { title: '引用\n游戏', customNote: '引用短评' }, { title: '松林 [重制版]', customNote }, { locale: 'en', customNote: 'On paper' },
    ]);
    expect(parseMarkdown(saved).children.find(node => node.type === 'table' && node.align?.[0] === 'left')).toMatchObject({ align: ['left', 'right'] });
    expect(schema.nodeFromJSON(markdownToEditor(saved)).toJSON()).toEqual(schema.nodeFromJSON(markdownToEditor(source.replace('原来的一段。', '修改的一段。'))).toJSON());
  });
});
