import { CommentsCache } from '../src/client/comments-cache.ts';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import type { EditTarget } from '@cairn/shared/operations';
import { siteSchema } from '@cairn/shared/schemas';
import { parseIntroMarkdown } from '@cairn/shared/text';
import type { Entry } from '../src/contracts.ts';
import { WritingPaper } from '../src/client/components/WritingPaper.tsx';
import { SaveState } from '../src/client/components/ui.tsx';
import { selectedFiles } from '../src/client/components/ObsidianImport.tsx';
import { savedDraft } from '../src/client/components/useAutosave.ts';
import { runNavigationGuards, Studio } from '../src/client/context.ts';
import { formatIntroSelection, scrollInspectorAnchor } from '../src/client/views/home-helpers.ts';

it('保存态在静默、慢保存、手动回响和报错状态下输出正确标记', () => {
  const retry = vi.fn();
  const silent = renderToStaticMarkup(createElement(SaveState, { status: 'saved', retry }));
  expect(silent).toContain('data-status="saved"');
  expect(silent).not.toContain('data-visible');
  expect(silent).not.toContain('已保存');

  const saving = renderToStaticMarkup(createElement(SaveState, { status: 'saving', retry }));
  expect(saving).toContain('data-status="saving"');
  expect(saving).toContain('data-saving="true"');
  expect(saving).not.toContain('保存中…');

  const pulse = renderToStaticMarkup(createElement(SaveState, { status: 'saved', retry, pulse: 1 }));
  expect(pulse).toContain('data-status="saved"');
  expect(pulse).not.toContain('已保存');

  const error = renderToStaticMarkup(createElement(SaveState, { status: 'error', retry }));
  expect(error).toContain('role="alert"');
  expect(error).toContain('保存失败');
  expect(error).toContain('重试');
});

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

it('opens picked English article, about and project bodies on a monolingual site', () => {
  const render = (selection?: EditTarget, en = 'English body.') => renderToStaticMarkup(createElement(Studio.Provider, {
    value: { commentCache: new CommentsCache('', ''), bilingual: false, revision: 0, switchHint: selection ? { selection, locale: 'en' } : undefined,
      clearSwitchHint: vi.fn(), refresh: vi.fn(), confirm: vi.fn(), reloadWorkspace: vi.fn(), navigate: vi.fn(), setSavedBilingual: vi.fn(),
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
  }
  for (const paper of [render(), render(article, ''), render({ ...article, field: 'title' })]) {
    expect(paper).toContain('class="writing-paper" lang="zh"');
  }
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
