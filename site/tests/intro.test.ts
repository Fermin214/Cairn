import { introDescription, parseIntroMarkdown, stripIntroMarkdown } from '@cairn/shared/text';
import { expect, it } from 'vitest';

it('首页介绍按换行分段，仅渲染加粗、删除线和安全链接', () => {
  const source = '**松间一笔**\r\n\r\n~~旧话~~ [文章](/writing/)\n[来信](mailto:mail@example.test) [站点](https://example.test/?a=1&b=2) [旧站](http://example.test/)';
  expect(parseIntroMarkdown(source)).toEqual({
    html: '<p><strong>松间一笔</strong></p><p><del>旧话</del> <a href="/writing/">文章</a></p>'
      + '<p><a href="mailto:mail@example.test">来信</a> <a href="https://example.test/?a=1&amp;b=2">站点</a> <a href="http://example.test/">旧站</a></p>',
    singleLine: false, rich: true,
  });
  expect(stripIntroMarkdown(source)).toBe('松间一笔 旧话 文章 来信 站点 旧站');
  expect(parseIntroMarkdown('只有一行')).toMatchObject({ singleLine: true, rich: false });
});

it('首页介绍将原始 HTML 和非白名单链接按文本显示', () => {
  const source = '<img src=x onerror=alert(1)> *斜体* [脚本](javascript:alert) [协议相对](//example.test) [反斜线](/\\example.test) [注入](https://example.test/"onmouseover="test)';
  expect(parseIntroMarkdown(source).html).toBe(
    '<p>&lt;img src=x onerror=alert(1)&gt; *斜体* [脚本](javascript:alert) [协议相对](//example.test) [反斜线](/\\example.test) <a href="https://example.test/&quot;onmouseover=&quot;test">注入</a></p>');
});

it('旧签名和介绍分别回退语言再合并，摘要保留纯文本', () => {
  const descriptions = introDescription({ signature: { zh: '松间一笔', en: 'Among the pines' }, description: { zh: '记一些日常。' } });
  expect(descriptions).toEqual({ zh: '**松间一笔**\n记一些日常。', en: '**Among the pines**\n记一些日常。' });
  expect(stripIntroMarkdown(descriptions.en!)).toBe('Among the pines 记一些日常。');
  expect(introDescription({ signature: { zh: '松间一笔' }, description: { en: 'Notes and more.' } })).toEqual({
    zh: '**松间一笔**\nNotes and more.', en: '**松间一笔**\nNotes and more.',
  });
  expect(introDescription({ description: { zh: '记一些日常。' } })).toEqual({ zh: '记一些日常。' });
});
