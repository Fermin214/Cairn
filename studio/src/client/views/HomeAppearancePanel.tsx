import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { adjustThemeContrast, defaultColors, safeThemeCss, themeCss, themeKeys, themeSchema, validateTheme } from '@cairn/shared/theme';
import type { Theme } from '@cairn/shared/theme';
import { api, subscribeWorkspace } from '../api.ts';
import { useData, useNavigationGuard, useStudio } from '../context.ts';
import { Button, Check, TextField } from '../components/ui.tsx';
import { useAutosaveTask } from '../components/useAutosave.ts';
import type { SaveStatus } from '../components/useAutosave.ts';

type ColorKey = typeof themeKeys[number];
type Appearance = { theme: Theme; css: string };

const colorLabels: Record<ColorKey, string> = {
  bg: '背景',
  surface: '辅助底色',
  ink: '主文字（标题）',
  'ink-secondary': '正文墨色',
  'ink-muted': '摘要墨色',
  'ink-faint': '日期与图注',
  accent: '强调色',
};
const primaryColors: readonly { key: ColorKey; label: string }[] = [
  { key: 'bg', label: '背景' },
  { key: 'ink', label: '主文字' },
  { key: 'accent', label: '强调色' },
];

function hexForColorInput(value: string, fallback: string) {
  const trimmed = value.trim();
  if (/^#[0-9a-f]{6}$/i.test(trimmed)) return trimmed;
  if (/^#[0-9a-f]{3}$/i.test(trimmed)) {
    return `#${trimmed[1]}${trimmed[1]}${trimmed[2]}${trimmed[2]}${trimmed[3]}${trimmed[3]}`;
  }
  return fallback;
}

function buildPreviewCss(next: Appearance): string | undefined {
  const parsed = themeSchema.safeParse(next.theme);
  if (!parsed.success) return undefined;
  try {
    return themeCss(parsed.data) + (next.theme.customCss === false ? '' : safeThemeCss(next.css));
  } catch {
    return undefined;
  }
}

function syntaxError(theme: Theme): string {
  const parsed = themeSchema.safeParse(theme);
  return parsed.success ? '' : '颜色值格式无效，请检查色值格式（如 #2F5E4E）。';
}

function contrastIssuesFor(theme: Theme) {
  const parsed = themeSchema.safeParse(theme);
  if (!parsed.success) return [];
  return validateTheme(parsed.data).issues;
}

function Editor({
  initial,
  hasHero,
  onJumpToHero,
  ensureHeroSaved,
  onPreview,
  onStatusChange,
  canvasReady,
}: {
  initial: Appearance;
  hasHero: boolean;
  onJumpToHero?(): void;
  ensureHeroSaved?(): Promise<boolean>;
  onPreview?(css: string): void;
  onStatusChange?(status: SaveStatus): void;
  canvasReady: number;
}) {
  const { refresh } = useStudio();
  const [value, setValue] = useState<Appearance>({ theme: initial.theme, css: initial.css });
  const [undoStack, setUndoStack] = useState<Appearance[]>([]);
  const [sampled, setSampled] = useState<Partial<Record<ColorKey, string>>>();
  const [sampling, setSampling] = useState(false);
  const [status, setStatus] = useState<SaveStatus>('saved');
  const [error, setError] = useState('');
  const [validationError, setValidationError] = useState('');
  const [adjustHint, setAdjustHint] = useState('');
  const saved = useRef<Appearance>({ theme: initial.theme, css: initial.css });
  const samplingVersion = useRef(0);
  const gestureBase = useRef<Appearance | undefined>(undefined);
  const latest = useRef(value);
  latest.current = value;

  useEffect(() => { onStatusChange?.(status); }, [status, onStatusChange]);
  useEffect(() => () => { onStatusChange?.('saved'); }, [onStatusChange]);

  const isSameAppearance = (a: Appearance, b: Appearance) => JSON.stringify(a) === JSON.stringify(b);
  const autosave = useAutosaveTask(value, !isSameAppearance(value, saved.current), flush);

  function flush(leaving = false) {
    return autosave.run(async () => {
      if (isSameAppearance(latest.current, saved.current)) return true;
      const snapshot = latest.current;
      const issue = syntaxError(snapshot.theme);
      if (issue) {
        setValidationError(issue);
        setStatus('error');
        return leaving;
      }
      const patch: Record<string, unknown> = {};
      for (const key of ['colors', 'customCss'] as const) {
        if (JSON.stringify(snapshot.theme[key]) !== JSON.stringify(saved.current.theme[key])) {
          patch[key] = snapshot.theme[key] ?? null;
        }
      }
      if (!Object.keys(patch).length) {
        saved.current = snapshot;
        setStatus('saved');
        return true;
      }
      setStatus('saving');
      return api<Appearance>('/appearance', 'PATCH', patch).then(serverSaved => {
        saved.current = serverSaved;
        if (isSameAppearance(latest.current, snapshot)) {
          setValue(serverSaved);
        }
        setError('');
        setValidationError('');
        setStatus(isSameAppearance(latest.current, snapshot) ? 'saved' : 'pending');
        refresh();
        return true;
      }, err => {
        setError((err as Error).message);
        setStatus('error');
        return false;
      });
    });
  }

  useNavigationGuard(leaving => flush(leaving));

  const syncAppearance = useEffectEvent((next: Appearance) => {
    const css = buildPreviewCss(next);
    if (css !== undefined) onPreview?.(css);
  });
  useEffect(() => {
    if (canvasReady) syncAppearance(sampled ? { ...latest.current, theme: { ...latest.current.theme, colors: { ...latest.current.theme.colors, ...sampled } } } : latest.current);
  }, [canvasReady]);
  useEffect(() => subscribeWorkspace(event => {
    if (event.kind !== 'theme') return;
    if (autosave.pending() || autosave.isComposing() || !isSameAppearance(latest.current, saved.current)) return;
    void api<Appearance>('/appearance').then(next => {
      if (!isSameAppearance(latest.current, saved.current)) return;
      const fresh = { theme: next.theme, css: next.css };
      samplingVersion.current++;
      setSampling(false);
      setSampled(undefined);
      saved.current = fresh;
      latest.current = fresh;
      setValue(fresh);
      syncAppearance(fresh);
    }).catch(() => {});
  }), []);

  function applyChange(next: Appearance, recordUndo = true) {
    if (recordUndo && !isSameAppearance(value, next)) {
      const previous = gestureBase.current ?? value;
      gestureBase.current = undefined;
      setUndoStack(stack => [...stack.slice(-19), previous]);
    }
    setSampled(undefined);
    setAdjustHint('');
    setValue(next);
    setError('');
    const issue = syntaxError(next.theme);
    setValidationError(issue);
    setStatus(issue ? 'error' : 'pending');
    const css = buildPreviewCss(next);
    if (css !== undefined) onPreview?.(css);
  }

  function previewColorDrag(key: ColorKey, color: string) {
    if (!gestureBase.current) gestureBase.current = value;
    const next: Appearance = {
      ...value,
      theme: {
        ...value.theme,
        colors: {
          ...value.theme.colors,
          [key]: color,
        },
      },
    };
    setSampled(undefined);
    setAdjustHint('');
    setValue(next);
    const issue = syntaxError(next.theme);
    setValidationError(issue);
    setStatus(issue ? 'error' : 'pending');
    const css = buildPreviewCss(next);
    if (css !== undefined) onPreview?.(css);
  }

  function commitColorGesture() {
    const base = gestureBase.current;
    gestureBase.current = undefined;
    if (base && !isSameAppearance(base, latest.current)) {
      setUndoStack(stack => [...stack.slice(-19), base]);
    }
  }

  const updateTheme = (patch: Partial<Theme>, recordUndo = true) =>
    applyChange({ ...value, theme: { ...value.theme, ...patch } }, recordUndo);

  const setColorValue = (key: ColorKey, color: string) =>
    updateTheme({
      colors: {
        ...value.theme.colors,
        [key]: color,
      },
    });

  async function sampleFromHero() {
    setError('');
    setSampling(true);
    const version = ++samplingVersion.current;
    try {
      if (ensureHeroSaved) {
        const ok = await ensureHeroSaved();
        if (!ok || version !== samplingVersion.current) return;
      }
      const colors = await api<Partial<Record<ColorKey, string>>>('/appearance/sample', 'POST', {});
      if (version !== samplingVersion.current) return;
      setSampled(colors);
      const previewNext: Appearance = {
        ...latest.current,
        theme: {
          ...latest.current.theme,
          colors: { ...latest.current.theme.colors, ...colors },
        },
      };
      const css = buildPreviewCss(previewNext);
      if (css !== undefined) onPreview?.(css);
    } catch (err) {
      if (version === samplingVersion.current) setError((err as Error).message);
    } finally {
      if (version === samplingVersion.current) setSampling(false);
    }
  }

  function applySampled() {
    if (!sampled) return;
    updateTheme({
      colors: {
        ...value.theme.colors,
        ...sampled,
      },
    });
    setSampled(undefined);
  }

  function cancelSampled() {
    setSampled(undefined);
    const css = buildPreviewCss(value);
    if (css !== undefined) onPreview?.(css);
  }

  function handleUndo() {
    const previous = undoStack.at(-1);
    if (!previous) return;
    setUndoStack(stack => stack.slice(0, -1));
    applyChange(previous, false);
  }

  function handleResetDefault() {
    const next: Appearance = {
      theme: {
        version: 1,
        ...(value.theme.customCss !== undefined ? { customCss: value.theme.customCss } : {}),
      },
      css: value.css,
    };
    applyChange(next, true);
  }

  function restoreLastValid() {
    applyChange(saved.current, false);
  }

  function handleAutoAdjustContrast() {
    const { theme: adjusted, unresolvable } = adjustThemeContrast(value.theme);
    applyChange({ ...value, theme: adjusted }, true);
    if (unresolvable.length) {
      setAdjustHint('背景与纸面色明暗差距过大，部分文字色无法单独调至达标，可微调底色或直接保留当前配色。');
    }
  }

  const contrastIssues = contrastIssuesFor(value.theme);
  const currentColor = (key: ColorKey) => value.theme.colors?.[key] ?? defaultColors[key];
  const isDefaultAppearance = !Object.keys(value.theme.colors ?? {}).length;

  return <section className="paper-section form-stack appearance-panel" aria-label="外观"
    onCompositionStart={autosave.composition.onCompositionStart}
    onCompositionEnd={() => { autosave.composition.onCompositionEnd(); void flush(); }}>

    <div className="appearance-group">
      <div className="color-primary-grid">
        {primaryColors.map(({ key, label }) => {
          const val = currentColor(key);
          return <label key={key} className="color-swatch-card">
            <span className="color-swatch-box" style={{ background: val }}>
              <input type="color" aria-label={label}
                value={hexForColorInput(val, defaultColors[key])}
                onInput={event => previewColorDrag(key, (event.target as HTMLInputElement).value)}
                onChange={event => { previewColorDrag(key, event.target.value); commitColorGesture(); }} />
            </span>
            <span className="color-swatch-name">{label}</span>
          </label>;
        })}
      </div>

      <div className="actions">
        {hasHero ? (
          <Button type="button" disabled={sampling} onClick={() => void sampleFromHero()}>
            {sampling ? '正在取色…' : '从图片取色'}
          </Button>
        ) : (
          <Button type="button" className="text-button" onClick={() => onJumpToHero?.()}>先添加主图或头像再取色</Button>
        )}
      </div>

      {sampled && <div className="sample-preview-card form-stack" role="region" aria-label="主图取色预览">
        <div className="split">
          <span>已预览取色结果</span>
        </div>
        <div className="sample-dots">
          {Object.entries(sampled).map(([key, color]) => color && (
            <span key={key} className="sample-dot-item" title={`${colorLabels[key as ColorKey] ?? key} ${color}`}>
              <i style={{ background: color }} />
              <span>{colorLabels[key as ColorKey] ?? key}</span>
            </span>
          ))}
        </div>
        <div className="actions">
          <Button type="button" primary onClick={applySampled}>应用配色</Button>
          <Button type="button" onClick={cancelSampled}>取消</Button>
        </div>
      </div>}

      <details className="appearance-details">
        <summary>展开颜色明细</summary>
        <div className="color-detail-list">
          {themeKeys.map(key => {
            const val = currentColor(key);
            return <div key={key} className="color-detail-row">
              <span className="color-swatch-mini" style={{ background: val }}>
                <input type="color" aria-label={`选择${colorLabels[key]}色块`}
                  value={hexForColorInput(val, defaultColors[key])}
                  onInput={event => previewColorDrag(key, (event.target as HTMLInputElement).value)}
                  onChange={event => { previewColorDrag(key, event.target.value); commitColorGesture(); }} />
              </span>
              <TextField label={colorLabels[key]} value={val}
                onChange={color => setColorValue(key, color)} />
            </div>;
          })}
        </div>
      </details>
    </div>

    {value.css.trim().length > 0 && <div className="appearance-group">
      <Check label="启用自定义样式（theme.css）" value={value.theme.customCss !== false} onChange={customCss => updateTheme({ customCss })} />
    </div>}

    <div className="actions appearance-footer">
      <Button type="button" disabled={!undoStack.length} onClick={handleUndo}>撤销</Button>
      <Button type="button" disabled={isDefaultAppearance} onClick={handleResetDefault}>恢复默认外观</Button>
    </div>

    {contrastIssues.length > 0 && !validationError && <div className="contrast-advisory form-stack">
      <details>
        <summary className="meta">有 {contrastIssues.length} 处文字对比度偏低，阅读可能费眼</summary>
        <ul className="contrast-advisory-list">
          {contrastIssues.map((issue, idx) => {
            const surface = issue.backgrounds?.length ? `在${issue.backgrounds.join('、')}上` : '';
            return <li key={`${issue.use}:${idx}`} className="meta">
              「{colorLabels[issue.use as ColorKey] ?? issue.use}」{surface} {issue.ratio.toFixed(2)}:1（建议 {issue.suggestion}）
            </li>;
          })}
        </ul>
      </details>
      {contrastIssues.length > 0 && <div className="actions">
        <Button type="button" className="text-button" onClick={handleAutoAdjustContrast}>一键微调达标</Button>
      </div>}
      {adjustHint && <p className="meta" role="status">{adjustHint}</p>}
    </div>}

    {validationError && <div className="form-stack">
      <p className="field-error" role="alert">{validationError}</p>
      <Button type="button" className="align-start" onClick={restoreLastValid}>恢复上次有效外观</Button>
    </div>}
    {error && <p className="field-error" role="alert">{error}</p>}
  </section>;
}

export function HomeAppearancePanel({
  hidden,
  hasHero = false,
  onJumpToHero,
  ensureHeroSaved,
  onPreview,
  onStatusChange,
  canvasReady,
}: {
  hidden: boolean;
  hasHero?: boolean;
  onJumpToHero?(): void;
  ensureHeroSaved?(): Promise<boolean>;
  onPreview(css: string): void;
  onStatusChange?(status: SaveStatus): void;
  canvasReady: number;
}) {
  const value = useData<Appearance>('/appearance');
  return <div hidden={hidden}>{value && (
    <Editor
      initial={value}
      hasHero={hasHero}
      onJumpToHero={onJumpToHero}
      ensureHeroSaved={ensureHeroSaved}
      onPreview={onPreview}
      onStatusChange={onStatusChange}
      canvasReady={canvasReady}
    />
  )}</div>;
}
