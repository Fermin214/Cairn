import type { ThemeRegistration } from 'shiki';

function paperInkTheme(type: 'light', foreground: string, background: string,
  accent: string, warm: string, muted: string): ThemeRegistration {
  return {
    name: `paper-ink-${type}`, type,
    colors: { 'editor.foreground': foreground, 'editor.background': background },
    settings: [
      { settings: { foreground } },
      { scope: ['keyword', 'storage'], settings: { foreground: accent } },
      { scope: ['string', 'constant'], settings: { foreground: warm } },
      { scope: ['comment'], settings: { foreground: muted, fontStyle: 'italic' } },
    ],
  };
}

export const codeThemes = {
  light: paperInkTheme('light', '#222724', '#F2F0E9', '#2F5E4E', '#A65E46', '#69706B'),
};
