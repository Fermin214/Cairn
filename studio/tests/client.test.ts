import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import type { EditTarget } from '@cairn/shared/operations';
import { siteSchema } from '@cairn/shared/schemas';
import { parseIntroMarkdown } from '@cairn/shared/text';
import type { Entry } from '../src/contracts.ts';
import { WritingPaper } from '../src/client/components/WritingPaper.tsx';
import { selectedFiles } from '../src/client/components/ObsidianImport.tsx';
import { savedDraft } from '../src/client/components/useAutosave.ts';
import { runNavigationGuards, Studio } from '../src/client/context.ts';
import * as studioContext from '../src/client/context.ts';
import { formatIntroSelection, scrollInspectorAnchor } from '../src/client/views/home-helpers.ts';

vi.mock('../src/client/components/editor-loader.ts', () => ({
  editor: { MarkdownEditor: ({ value }: { value: string }) => createElement('div', null, value) },
  preloadMarkdownEditor: vi.fn(),
}));

it('介绍的跨段加粗和删除线可以渲染，链接只格式化单段', () => {
  const selection = '第一段\n\n第二段';
  const bold = formatIntroSelection(selection, '**', '**');
  const deleted = formatIntroSelection(selection, '~~', '~~');
  expect(bold).toBe('**第一段**\n\n**第二段**');
  expect(parseIntroMarkdown(bold!).html).toBe('<p><strong>第一段</strong></p><p><strong>第二段</strong></p>');
  expect(parseIntroMarkdown(deleted!).html).toBe('<p><del>第一段</del></p><p><del>第二段</del></p>');
  expect(formatIntroSelection(selection, '[', '](https://)')).toBeUndefined();
  expect(formatIntroSelection('第一段', '[', '](https://)')).toBe('[第一段](https://)');
});

it('自动保存返回裁掉末尾回车的介绍时，输入框保留回车并使用新版本', () => {
  const data = siteSchema.parse({ name: '松间', description: { zh: '第一段', en: 'First paragraph' } });
  const stored: Entry<'site'> = { kind: 'site', key: 'index', saved: true, revision: 'new', data };
  const draft: Entry<'site'> = { ...stored, revision: 'old',
    data: { ...data, description: { zh: '第一段\n', en: 'Different text' } } };

  expect(savedDraft(draft, stored)).toEqual({
    ...stored, data: { ...data, description: { zh: '第一段\n', en: 'First paragraph' } },
  });
});

it('自动保存省略空白翻译字段时，空白介绍框保留刚输入的回车', () => {
  const data = siteSchema.parse({ name: '松间' });
  const stored: Entry<'site'> = { kind: 'site', key: 'index', saved: true, revision: 'new', data };
  const draft = { ...stored, data: { ...data, description: { zh: '\n' } } };

  expect(savedDraft(draft, stored).data.description).toEqual({ zh: '\n' });
});

it.each(['', '旧稿/'])('工作台上传选稿引用的独立封面与无扩展名附件，路径前缀=%s', async prefix => {
  const local = (path: string, content = '') => ({ path: prefix + path, file: new File([content], path) });
  const note = local('稿件.md', '---\ncover: "[[封面 图片.png]]"\n---\n正文\n\n![[无后缀]]');
  const other = local('另稿.md', '---\ncover: "[[无扩展名封面]]"\n---\n另一篇正文');
  const cover = local('封面 图片.png');
  const extensionless = local('无后缀');
  const extensionlessCover = local('无扩展名封面');
  const unselected = local('未选.md', '---\ncover: unused.png\n---\n未选');
  const files = [note, other, cover, extensionless, extensionlessCover, unselected, local('unused.png'), local('不相关')];
  expect(await selectedFiles(files, [note.path, other.path])).toEqual([note, other, cover, extensionless, extensionlessCover]);
});

it('awaits the active editor save before applying a new selection and stops on failure', async () => {
  let completeSave!: (allowed: boolean) => void;
  const saved = new Promise<boolean>(resolve => { completeSave = resolve; });
  const outer = vi.fn(async () => true);
  const editor = vi.fn(() => saved);
  const guards = new Set([outer, editor]);
  const allowed = runNavigationGuards(guards, true);
  expect(editor).toHaveBeenCalledExactlyOnceWith(true);
  expect(outer).not.toHaveBeenCalled();
  completeSave(true);
  await expect(allowed).resolves.toBe(true);
  expect(outer).toHaveBeenCalledExactlyOnceWith(true);
  outer.mockClear();
  editor.mockResolvedValue(false);
  await expect(runNavigationGuards(guards, true)).resolves.toBe(false);
  expect(outer).not.toHaveBeenCalled();
});

it('opens picked English article, about and project bodies on a monolingual site', ({ onTestFinished }) => {
  const appearance = vi.spyOn(studioContext, 'useData').mockReturnValue(undefined);
  onTestFinished(() => { appearance.mockRestore(); });
  const render = (selection?: EditTarget, en = 'English body.') => renderToStaticMarkup(createElement(Studio.Provider, {
    value: { bilingual: false, revision: 0, switchHint: selection ? { selection, locale: 'en' } : undefined,
      clearSwitchHint: vi.fn(), refresh: vi.fn(), reloadWorkspace: vi.fn(), navigate: vi.fn(), setSavedBilingual: vi.fn(),
      setSectionDraft: vi.fn(), flushEdits: vi.fn(), guardNavigation: vi.fn(), notify: vi.fn(), notifyUndo: vi.fn() },
  }, createElement(WritingPaper, {
    label: '写作', status: 'saved', body: { en }, updateBody: vi.fn(), save: vi.fn(), reload: vi.fn(), overwrite: vi.fn(),
    previewPath: vi.fn(), conflict: false, uploads: { busy: false, finish: vi.fn(), track: vi.fn() },
    composition: { onCompositionStart: vi.fn(), onCompositionEnd: vi.fn(), onBlur: vi.fn() },
  })));
  const article = { kind: 'articles', id: 'pine', field: 'body', locale: 'en' } as const;
  for (const selection of [article, { kind: 'about', locale: 'en' }, { kind: 'projects', locale: 'en' }] as const) {
    const paper = render(selection);
    expect(paper).toContain('class="writing-paper" lang="en"');
    expect(paper).toContain('English body.');
  }
  for (const paper of [render(), render(article, ''), render({ ...article, field: 'title' })]) {
    expect(paper).toContain('class="writing-paper" lang="zh"');
    expect(paper).not.toContain('data-typography=');
  }
  appearance.mockReturnValue({ theme: { version: 1, typography: 'sans' } });
  expect(render(article)).toContain('data-typography="sans"');
  expect(appearance).toHaveBeenCalledWith('/appearance');
});

it('measures the footer after the panel is shown and scrolls the inspector immediately', () => {
  const scrollTo = vi.fn();
  const closest = vi.fn().mockReturnValueOnce({ hidden: true }).mockReturnValueOnce(null);
  const bounds = vi.fn(() => ({ top: 610 }));
  const container = { querySelector: () => ({ offsetHeight: 42 }), getBoundingClientRect: () => ({ top: 30 }), scrollTop: 80, scrollTo };
  const footer = { closest, getBoundingClientRect: bounds };
  const scroll = () => scrollInspectorAnchor(container as unknown as HTMLElement, footer as unknown as HTMLElement);
  expect(scroll()).toBe(false);
  expect(bounds).not.toHaveBeenCalled();
  expect(scroll()).toBe(true);
  expect(scrollTo).toHaveBeenCalledExactlyOnceWith({ top: 606, behavior: 'instant' });
});
