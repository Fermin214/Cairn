import { converter, formatHex, parse } from 'culori';
import { z } from 'zod';

export const themeKeys = ['bg', 'surface', 'ink', 'ink-secondary', 'ink-muted', 'ink-faint', 'accent'] as const;
type ThemeColors = Record<typeof themeKeys[number], string>;
const rgb = converter('rgb');
const oklch = converter('oklch');
const color = z.string().refine(value => !!parse(value), '请输入有效的 CSS 颜色');
export const colorPatch = z.partialRecord(z.enum(themeKeys), color);
export const themeSchema = z.object({ version: z.literal(1), colors: z.preprocess(value => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  if ('light' in value || 'dark' in value) return 'light' in value ? value.light : undefined;
  return value;
}, colorPatch.optional()), customCss: z.boolean().optional() });
export type Theme = z.infer<typeof themeSchema>;

export const defaultColors: ThemeColors = { bg: '#F6F4EF', surface: '#ECE9E0', ink: '#222724', 'ink-secondary': '#434A45', 'ink-muted': '#555D58', 'ink-faint': '#626A65', accent: '#2F5E4E' };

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
  const colors = { ...defaultColors, ...theme.colors };
  const c = colors;
  const canvas = defaultColors.bg;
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
    return ratio < minimum ? [{ use, foreground, background, backgrounds: [surfaceLabel], ratio, minimum, suggestion: defaultColors[use as keyof ThemeColors] ?? defaultColors.accent }] : [];
  };
  const merged = (key: 'ink' | 'ink-secondary' | 'ink-muted' | 'ink-faint' | 'accent') => {
    const failures = [...pair(key, c[key], bg, '背景'), ...pair(key, c[key], surface, '辅助底色')];
    if (failures.length <= 1) return failures;
    const worst = failures[0].ratio <= failures[1].ratio ? failures[0] : failures[1];
    return [{ ...worst, backgrounds: failures.flatMap(item => item.backgrounds) }];
  };
  const issues = [
      ...(['ink', 'ink-secondary', 'ink-muted', 'ink-faint', 'accent'] as const).flatMap(merged),
      ...pair('按钮文字', bg, accent, '强调色'), ...pair('焦点边线', c.accent, surface, '辅助底色', 3),
    ];
  return { colors, issues };
}

export function paletteFromImage(sample: [number, number, number]): ThemeColors {
  const source = oklch({ mode: 'rgb', r: sample[0] / 255, g: sample[1] / 255, b: sample[2] / 255 });
  const hue = Math.min(105, Math.max(55, source.h ?? 80));
  const tone = (l: number, c: number, h = hue) => formatHex({ mode: 'oklch', l, c, h });
  const paperChroma = Math.min(source.c * 0.22, 0.024);
  const base = defaultColors;
  const palette = { ...base, bg: tone(0.966, paperChroma), surface: tone(0.931, paperChroma),
    accent: tone(0.415, 0.065, 162) };
  for (const key of ['ink', 'ink-secondary', 'ink-muted', 'ink-faint', 'accent'] as const) {
    const start = oklch(palette[key])!;
    let lightness = start.l;
    while (Math.min(contrast(palette[key], palette.bg), contrast(palette[key], palette.surface)) < 4.5) {
      lightness -= 0.02;
      palette[key] = tone(lightness, start.c, start.h);
    }
  }
  return palette;
}

export function adjustThemeContrast(theme: Theme) {
  const parsed = themeSchema.parse(theme);
  const base = { ...defaultColors, ...parsed.colors };
  const next: Partial<ThemeColors> = { ...parsed.colors };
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
      colors: next,
    } as Theme,
    unresolvable,
  };
}

export function themeCss(theme: Theme, options?: { strict?: boolean }) {
  const { colors, issues } = validateTheme(theme);
  if (options?.strict && issues.length) throw new Error(issues.map(issue => {
    const surfaceText = issue.backgrounds?.length ? `（在${issue.backgrounds.join('、')}上）` : '';
    return `${issue.use}${surfaceText} 的对比度为 ${issue.ratio.toFixed(3)}∶1，至少需要 ${issue.minimum}∶1，建议 ${issue.suggestion}`;
  }).join('\n'));
  return `[data-theme="light"]{${Object.entries(colors).map(([key, value]) => `--${key}:${value}`).join(';')}}`;
}

export function safeThemeCss(css: string) {
  const normalized = css.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\\([a-f0-9]{1,6})\s?/gi, (_, value) => String.fromCodePoint(Math.min(0x10ffff, parseInt(value, 16))));
  if (/<\/style|@import|url\s*\(|image-set\s*\(|(?:https?:)?\/\//i.test(normalized)) throw new Error('自定义样式不能加载外部资源，请移除外部链接。');
  return css;
}
