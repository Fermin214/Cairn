import { useEffect, useRef, useState } from 'react';
import { defaultColors, safeThemeCss, themeCss, themeKeys, themeSchema } from '@cairn/shared/theme';
import type { ColorMode, Theme } from '@cairn/shared/theme';
import { api } from '../api.ts';
import { useData, useNavigationGuard, useStudio } from '../context.ts';
import { Button, Check, SaveState, Select, TextField } from './ui.tsx';
import type { SaveStatus } from './useAutosave.ts';

type Appearance = { theme: Theme; css: string };
type History = Appearance & { at: string };
const colorNames = ['背景', '纸面', '标题', '正文', '摘要', '日期与图注', '强调色'];
const groups = [['all', '整套'], ['colors', '配色'], ['typography', '字体'], ['density', '间距'], ['css', '自定义样式']] as const;

function Editor({ initial, onPreview }: { initial: Appearance & { history: History[] }; onPreview?(css: string): void }) {
  const { refresh } = useStudio();
  const [value, setValue] = useState<Appearance>(initial);
  const [mode, setMode] = useState<ColorMode>('light');
  const [status, setStatus] = useState<SaveStatus>('saved');
  const [error, setError] = useState('');
  const [group, setGroup] = useState<typeof groups[number][0]>('all');
  const [version, setVersion] = useState('default');
  const composing = useRef(false);
  const saved = useRef<Appearance>(initial);
  const pending = useRef<Promise<boolean>>(undefined);
  const changed = value !== saved.current;
  const latest = useRef(value);
  latest.current = value;
  async function flush() {
    if (pending.current) await pending.current;
    if (composing.current) return false;
    if (latest.current === saved.current) return true;
    const snapshot = latest.current;
    setStatus('saving');
    pending.current = api('/appearance', 'PUT', { theme: snapshot.theme, css: snapshot.css }).then(() => {
      saved.current = snapshot; setError(''); setStatus(latest.current === snapshot ? 'saved' : 'pending'); refresh(); return true;
    }, error => { setError(error.message); setStatus('error'); return false; });
    return pending.current.finally(() => { pending.current = undefined; });
  }
  useNavigationGuard(flush);
  useEffect(() => {
    if (!changed) return;
    const timer = setTimeout(() => void flush(), 750);
    return () => clearTimeout(timer);
  }, [value]);
  const update = (next: Appearance) => {
    setStatus('pending'); setValue(next);
    const parsed = themeSchema.safeParse(next.theme);
    if (parsed.success) {
      try { onPreview?.(themeCss(parsed.data) + (next.theme.customCss === false ? '' : safeThemeCss(next.css))); } catch {}
    }
  };
  const theme = (patch: Partial<Theme>) => update({ ...value, theme: { ...value.theme, ...patch } });
  return <section className="paper-section form-stack" aria-label="外观" onCompositionStart={() => { composing.current = true; }}
    onCompositionEnd={() => { composing.current = false; void flush(); }}>
    <div className="split section-head"><h2>外观</h2><SaveState status={status} retry={() => void flush()} /></div>
    <div className="columns"><Select label="字体" value={value.theme.typography ?? 'paper'} options={[[ 'paper', '纸墨'], ['sans', '无衬线']]} onChange={typography => theme({ typography })} />
      <Select label="区块间距" value={value.theme.density ?? 'comfortable'} options={[[ 'comfortable', '舒展'], ['compact', '紧凑']]} onChange={density => theme({ density })} /></div>
    <details className="appearance-details"><summary>昼夜配色</summary><div className="form-stack">
      <div className="split"><Select<ColorMode> label="配色模式" value={mode} options={[[ 'light', '浅色'], ['dark', '深色']]} onChange={setMode} />
        <Button onClick={async () => { try {
          const colors = await api<NonNullable<NonNullable<Theme['colors']>[ColorMode]>>('/appearance/sample', 'POST', { mode });
          theme({ colors: { ...value.theme.colors, [mode]: colors } });
        } catch (error) { setError((error as Error).message); } }}>从主图取色</Button></div>
      <div className="columns">{themeKeys.map((key, i) => <TextField key={key} label={colorNames[i]} value={value.theme.colors?.[mode]?.[key] ?? defaultColors[mode][key]}
        onChange={color => theme({ colors: { ...value.theme.colors, [mode]: { ...value.theme.colors?.[mode], [key]: color } } })} />)}</div>
    </div></details>
    <details className="appearance-details"><summary>自定义样式</summary><div className="form-stack">
      <Check label="启用自定义样式" value={value.theme.customCss !== false} onChange={customCss => theme({ customCss })} />
      <TextField label="CSS" lines={4} value={value.css} onChange={css => update({ ...value, css })} />
    </div></details>
    <details className="appearance-details"><summary>主题历史</summary><div className="form-stack">
      <div className="columns"><Select label="版本" value={version} options={[[ 'default', '默认外观'], ...initial.history.map(({ at }, i) => [String(i), new Date(at).toLocaleString('zh-CN')] as const)]} onChange={setVersion} />
        <Select<typeof groups[number][0]> label="恢复范围" value={group} options={groups} onChange={setGroup} /></div>
      <Button className="align-start" onClick={async () => { try {
        await pending.current;
        const next = await api<Appearance>('/appearance/restore', 'POST', { index: version === 'default' ? undefined : Number(version), group });
        saved.current = next; setValue(next); setError(''); setStatus('saved'); refresh();
      } catch (error) { setError((error as Error).message); } }}>恢复</Button>
    </div></details>
    {error && <p className="field-error" role="alert">{error}</p>}
  </section>;
}

export function AppearanceEditor({ onPreview }: { onPreview?(css: string): void }) {
  const value = useData(() => api<Appearance & { history: History[] }>('/appearance'));
  return value && <Editor initial={value} onPreview={onPreview} />;
}
