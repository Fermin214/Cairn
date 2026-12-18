import type { RehypeExpressiveCodeOptions } from 'rehype-expressive-code';

export const codeTheme: RehypeExpressiveCodeOptions = {
  themes: ['github-light', 'github-dark'],
  customizeTheme(theme) {
    const dark = theme.type === 'dark';
    const foreground = dark ? '#E7E4DC' : '#222724';
    theme.colors['editor.foreground'] = foreground;
    theme.colors['editor.background'] = dark ? '#1B221E' : '#F2F0E9';
    theme.fg = foreground;
    theme.bg = theme.colors['editor.background'];
    theme.settings = [
      { settings: { foreground } },
      { scope: ['keyword', 'storage'], settings: { foreground: dark ? '#7EB09B' : '#2F5E4E' } },
      { scope: ['string', 'constant'], settings: { foreground: dark ? '#C9856D' : '#A65E46' } },
      { scope: ['comment'], settings: { foreground: dark ? '#96A099' : '#69706B', fontStyle: 'italic' } },
    ];
  },
  useDarkModeMediaQuery: false,
  themeCssSelector: theme => `[data-theme='${theme.type}']`,
  styleOverrides: {
    borderRadius: 'var(--radius-sm)',
    borderColor: 'var(--ink-ghost)',
    codeBackground: 'color-mix(in srgb, var(--surface) 35%, var(--bg))',
    codeFontFamily: 'var(--font-mono)',
    codeFontSize: '13px',
    codeLineHeight: '1.72',
    codePaddingBlock: '18px',
    codePaddingInline: '20px',
    uiFontFamily: 'var(--font-sans)',
    uiFontSize: '12px',
    uiPaddingBlock: '10px',
    uiPaddingInline: '16px',
    frames: {
      editorBackground: 'color-mix(in srgb, var(--surface) 35%, var(--bg))',
      editorTabBarBackground: 'color-mix(in srgb, var(--surface) 74%, var(--bg))',
      editorActiveTabBackground: 'transparent',
      editorTabBarBorderBottomColor: 'var(--ink-ghost)',
      editorActiveTabForeground: 'var(--ink-muted)',
      editorActiveTabIndicatorBottomColor: 'transparent',
      editorActiveTabIndicatorTopColor: 'transparent',
      editorTabBorderRadius: '0',
      shadowColor: 'transparent',
    },
  },
};
