import { converter, formatHex, parse } from 'culori';
import { z } from 'zod';

export const themeModes = ['light', 'dark'] as const;
export const themeKeys = ['bg', 'surface', 'ink', 'ink-secondary', 'ink-muted', 'ink-faint', 'accent'] as const;
export type ColorMode = typeof themeModes[number];
type ThemeColors = Record<typeof themeKeys[number], string>;
const rgb = converter('rgb');
const oklch = converter('oklch');
const color = z.string().refine(value => !!parse(value), '请输入有效的 CSS 颜色');
const colorPatch = z.partialRecord(z.enum(themeKeys), color);
export const themeSchema = z.object({ version: z.literal(1), colors: z.object({ light: colorPatch.optional(), dark: colorPatch.optional() }).optional(),
  typography: z.enum(['paper', 'sans']).optional(), density: z.enum(['comfortable', 'compact']).optional(), customCss: z.boolean().optional() });
export type Theme = z.infer<typeof themeSchema>;

export const defaultColors: Record<ColorMode, ThemeColors> = {
  light: { bg: '#F6F4EF', surface: '#ECE9E0', ink: '#222724', 'ink-secondary': '#434A45', 'ink-muted': '#555D58', 'ink-faint': '#626A65', accent: '#2F5E4E' },
  dark: { bg: '#181E1A', surface: '#212924', ink: '#E7E4DC', 'ink-secondary': '#C5C8C1', 'ink-muted': '#A6B0A9', 'ink-faint': '#8C968F', accent: '#7EB09B' },
};

function luminance(foreground: string, background = '#ffffff') {
  const front = rgb(foreground)!;
  const back = rgb(background)!;
  const alpha = front.alpha ?? 1;
  const linear = (value: number) => {
    const clamped = Math.min(1, Math.max(0, value));
    return clamped <= 0.04045 ? clamped / 12.92 : ((clamped + 0.055) / 1.055) ** 2.4;
  };
  return (['r', 'g', 'b'] as const).reduce((sum, channel, index) =>
    sum + [0.2126, 0.7152, 0.0722][index] * linear(front[channel] * alpha + back[channel] * (1 - alpha)), 0);
}

export function contrast(foreground: string, background: string) {
  const high = luminance(foreground, background) + 0.05;
  const low = luminance(background) + 0.05;
  return Math.max(high, low) / Math.min(high, low);
}

export function validateTheme(input: unknown) {
  const theme = themeSchema.parse(input);
  const colors = { light: { ...defaultColors.light, ...theme.colors?.light }, dark: { ...defaultColors.dark, ...theme.colors?.dark } };
  const issues = themeModes.flatMap(mode => {
    const c = colors[mode];
    const canvas = defaultColors[mode].bg;
    const opaque = (value: string, background: string) => {
      const front = rgb(value)!;
      const back = rgb(background)!;
      const a = front.alpha ?? 1;
      return `color(srgb ${front.r * a + back.r * (1 - a)} ${front.g * a + back.g * (1 - a)} ${front.b * a + back.b * (1 - a)})`;
    };
    const bg = opaque(c.bg, canvas);
    const surface = opaque(c.surface, bg);
    const accent = opaque(c.accent, bg);
    const pair = (use: string, foreground: string, background: string, surfaceLabel: string, minimum = 4.5) => {
      const ratio = contrast(foreground, background);
      return ratio < minimum ? [{ mode, use, foreground, background, backgrounds: [surfaceLabel], ratio, minimum, suggestion: defaultColors[mode][use as keyof ThemeColors] ?? defaultColors[mode].accent }] : [];
    };
    const merged = (key: 'ink' | 'ink-secondary' | 'ink-muted' | 'ink-faint' | 'accent') => {
      const failures = [...pair(key, c[key], bg, '背景'), ...pair(key, c[key], surface, '卡片底色')];
      if (failures.length <= 1) return failures;
      const worst = failures[0].ratio <= failures[1].ratio ? failures[0] : failures[1];
      return [{ ...worst, backgrounds: failures.flatMap(item => item.backgrounds) }];
    };
    return [
      ...(['ink', 'ink-secondary', 'ink-muted', 'ink-faint', 'accent'] as const).flatMap(merged),
      ...pair('按钮文字', bg, accent, '强调色'), ...pair('焦点边线', c.accent, surface, '卡片底色', 3),
    ];
  });
  return { colors, issues };
}

export function paletteFromImage(sample: [number, number, number], mode: ColorMode): ThemeColors {
  const source = oklch({ mode: 'rgb', r: sample[0] / 255, g: sample[1] / 255, b: sample[2] / 255 });
  const hue = Math.min(105, Math.max(55, source.h ?? 80));
  const tone = (l: number, c: number, h = hue) => formatHex({ mode: 'oklch', l, c, h });
  const paperChroma = Math.min(source.c * 0.22, 0.024);
  const dark = mode === 'dark';
  const base = defaultColors[mode];
  const palette = { ...base, bg: tone(dark ? 0.224 : 0.966, paperChroma), surface: tone(dark ? 0.273 : 0.931, paperChroma),
    accent: tone(dark ? 0.735 : 0.415, 0.065, 162) };
  for (const key of ['ink', 'ink-secondary', 'ink-muted', 'ink-faint', 'accent'] as const) {
    const start = oklch(palette[key])!;
    let lightness = start.l;
    while (Math.min(contrast(palette[key], palette.bg), contrast(palette[key], palette.surface)) < 4.5) {
      lightness += dark ? 0.02 : -0.02;
      palette[key] = tone(lightness, start.c, start.h);
    }
  }
  return palette;
}

export function adjustThemeContrast(theme: Theme, mode: ColorMode) {
  const parsed = themeSchema.parse(theme);
  const base = { ...defaultColors[mode], ...parsed.colors?.[mode] };
  const next: Partial<ThemeColors> = { ...parsed.colors?.[mode] };
  const unresolvable: (typeof themeKeys[number])[] = [];
  const bg = base.bg;
  const surface = base.surface;

  for (const key of ['ink', 'ink-secondary', 'ink-muted', 'ink-faint', 'accent'] as const) {
    const current = base[key];
    const meets = (candidate: string) => {
      if (Math.min(contrast(candidate, bg), contrast(candidate, surface)) < 4.5) return false;
      if (key === 'accent' && (contrast(bg, candidate) < 4.5 || contrast(candidate, surface) < 3)) return false;
      return true;
    };
    if (meets(current)) continue;
    const start = oklch(current);
    if (!start) { unresolvable.push(key); continue; }
    let best: { hex: string; delta: number } | undefined;
    for (let step = 0; step <= 100; step++) {
      const l = step / 100;
      const hex = formatHex({ mode: 'oklch', l, c: start.c ?? 0, h: start.h });
      if (!hex || !meets(hex)) continue;
      const delta = Math.abs(l - start.l);
      if (!best || delta < best.delta) best = { hex, delta };
    }
    if (best) next[key] = best.hex;
    else unresolvable.push(key);
  }
  return {
    theme: {
      ...parsed,
      colors: { ...parsed.colors, [mode]: next },
    } as Theme,
    unresolvable,
  };
}

export function themeCss(theme: Theme, options?: { strict?: boolean }) {
  const { colors, issues } = validateTheme(theme);
  if (options?.strict && issues.length) throw new Error(issues.map(issue => {
    const surfaceText = issue.backgrounds?.length ? `（在${issue.backgrounds.join('、')}上）` : '';
    return `${issue.mode === 'light' ? '浅色' : '深色'} ${issue.use}${surfaceText} 的对比度为 ${issue.ratio.toFixed(3)}∶1，至少需要 ${issue.minimum}∶1，建议 ${issue.suggestion}`;
  }).join('\n'));
  return themeModes.map(mode => `[data-theme="${mode}"]{${Object.entries(colors[mode]).map(([key, value]) => `--${key}:${value}`).join(';')}}`).join('\n')
    + (theme.typography === 'sans' ? ':root{--font-content:var(--font-sans);--hero-weight:370;--hero-tracking:-0.02em;--text-article-title:28px;--article-title-weight:540;--prose-heading-weight:580;--article-title-tracking:-0.015em;--text-reading:16.5px;--reading-weight:400;--reading-line-height:1.88}@media(max-width:640px){:root{--text-article-title:23px;--article-title-weight:560;--text-reading:16px}}' : '')
    + (theme.density === 'compact'
      ? '.home-hero:not(.home-name-card){--home-hero-density:.75}.home-shelf-section{margin-top:40px}@media (max-width:860px){.home-shelf-section{margin-top:32px}}'
      : '');
}

export function safeThemeCss(css: string) {
  const normalized = css.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\\([a-f0-9]{1,6})\s?/gi, (_, value) => String.fromCodePoint(Math.min(0x10ffff, parseInt(value, 16))));
  if (/<\/style|@import|url\s*\(|image-set\s*\(|(?:https?:)?\/\//i.test(normalized)) throw new Error('自定义样式不能加载外部资源，请移除外部链接。');
  return css;
}
