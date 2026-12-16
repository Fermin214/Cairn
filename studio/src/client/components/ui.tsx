import { createContext, createElement, useContext, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { ButtonHTMLAttributes, InputHTMLAttributes, ReactNode, TextareaHTMLAttributes } from 'react';
import { Languages, X } from 'lucide-react';
import type { Locale } from '@cairn/shared';
import type { Bilingual } from '../../contracts.ts';
import { api } from '../api.ts';
import { manualSaveEvent, type SaveStatus } from './useAutosave.ts';
import { useStudio } from '../context.ts';

export const showText = (value?: Bilingual) => value?.zh || value?.en || '';
export const optionalText = (value?: Bilingual) => value?.zh?.trim() || value?.en?.trim()
  ? { zh: value.zh?.trim() || undefined, en: value.en?.trim() || undefined } : undefined;
export const today = () => {
  const date = new Date();
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
};
export const newKey = (prefix: string) => `${prefix}-${crypto.randomUUID().slice(0, 12)}`;

export function Button({ primary, className = '', autoFocus, ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { primary?: boolean }) {
  return <button type="button" autoFocus={autoFocus} data-dialog-focus={autoFocus || undefined} className={`button ${primary ? 'primary' : ''} ${className}`} {...props} />;
}

export function Header({ title, beside, actions, back }: { title: ReactNode; beside?: ReactNode; actions?: ReactNode; back?: { label: string; go: () => void } }) {
  return <header className="page-head">
    <div>{back && <Button className="text-button back" onClick={back.go}>{back.label}</Button>}<div className="heading-line"><h1>{title}</h1>{beside}</div></div>
    {actions && <div className="actions">{actions}</div>}
  </header>;
}

export function Tabs<T extends string>({ value, onChange, items, label }: {
  value: T; onChange: (value: T) => void; items: readonly (readonly [T, string])[]; label: string;
}) {
  return <div className="tabs" role="group" aria-label={label}>{items.map(([key, name]) =>
    <button key={key} type="button" aria-pressed={value === key} onClick={() => onChange(key)}>{name}</button>)}</div>;
}

const languages = [['zh', '中文'], ['en', 'EN']] as const;
export const Language = createContext<Locale>('zh');
export const useLanguage = () => useContext(Language);

export function LanguageSwitch({ value, onChange, enabled, split = false }: {
  value: Locale | 'split'; onChange(value: Locale | 'split'): void; enabled?: boolean; split?: boolean;
}) {
  const { bilingual } = useStudio();
  if (!(enabled ?? bilingual)) return null;
  return <div className="language-switch" role="group" aria-label="编辑语言">
    {[...languages, ...(split ? [['split', '对照']] as const : [])].map(([key, name]) =>
      <button key={key} type="button" aria-pressed={value === key} onClick={() => onChange(key)}>{name}</button>)}
  </div>;
}

export function useLanguageChoice(enabled: boolean, preferred?: Locale) {
  const [choice, setChoice] = useState<Locale>(preferred ?? 'zh');
  useLayoutEffect(() => { if (preferred) setChoice(preferred); }, [preferred]);
  return [enabled ? choice : 'zh', <LanguageSwitch key="language" value={choice} enabled={enabled}
    onChange={value => { if (value !== 'split') setChoice(value); }} />] as const;
}

export function Modal({ title, close, children, wide = false, className = '', tools, showClose = true, closeDisabled = false }: {
  title: string; close(): void; children: ReactNode; wide?: boolean; className?: string; tools?: ReactNode; showClose?: boolean; closeDisabled?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    dialog.querySelector<HTMLElement>('[data-dialog-focus]')?.focus();
    return () => { dialog.close(); };
  }, []);
  return <dialog className={`${wide ? 'wide' : ''} ${className}`} ref={ref} aria-labelledby={id} closedby={closeDisabled ? 'none' : undefined}
    onCancel={event => {
      event.preventDefault();
      event.stopPropagation();
      if (!closeDisabled) close();
    }}>
    <div className="modal-head"><h1 id={id}>{title}</h1><div className="actions">
      {tools}
      {showClose && <Button className="icon-button" aria-label="关闭" disabled={closeDisabled} onClick={close}><X size={19} /></Button>}
    </div></div>
    {children}
  </dialog>;
}

export function AutoTextarea({ className = '', ...props }: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return <textarea {...props} rows={1} className={`auto-textarea ${className}`} />;
}

export function TextField({ label, value, onChange, lines, prefix, hideLabel, ...props }: Omit<InputHTMLAttributes<HTMLInputElement>, 'onChange' | 'value'> & {
  label: string; value?: string | number; onChange(value: string): void; lines?: number; prefix?: string; hideLabel?: boolean;
}) {
  const id = useId();
  const field = lines === 1
    ? <AutoTextarea id={id} name={props.name ?? label} placeholder={props.placeholder} value={value ?? ''} onChange={event => onChange(event.target.value)} required={props.required} />
    : lines ? <textarea id={id} name={props.name ?? label} rows={lines} placeholder={props.placeholder} value={value ?? ''} onChange={event => onChange(event.target.value)} required={props.required} />
    : <input {...props} id={id} name={props.name ?? label} value={value ?? ''} onChange={event => onChange(event.target.value)} />;
  return <div className="field"><label htmlFor={id} className={hideLabel ? 'visually-hidden' : undefined}>{label}</label>
    {prefix ? <div className="prefixed-input"><span>{prefix}</span>{field}</div> : field}</div>;
}

export function Select<T extends string>({ label, value, onChange, options, inline, hideLabel }: {
  label: string; value: T; onChange(value: T): void; options: readonly (readonly [T, string])[]; inline?: boolean; hideLabel?: boolean;
}) {
  const id = useId();
  return <div className={`field${inline ? ' inline-select' : ''}`}><label htmlFor={id} className={hideLabel ? 'visually-hidden' : undefined}>{label}</label><select id={id} name={label} value={value}
    title={inline ? options.find(([key]) => key === value)?.[1] : undefined} onChange={event => onChange(event.target.value as T)}>
    {inline && <button type="button">{createElement('selectedcontent')}</button>}
    {options.map(([key, name]) => <option key={key} value={key}>{name}</option>)}
  </select></div>;
}

export function Check({ label, value, onChange, hideLabel, disabled, title }: { label: string; value: boolean; onChange(value: boolean): void; hideLabel?: boolean; disabled?: boolean; title?: string }) {
  return <label className="check" title={title}><input type="checkbox" name={label} checked={value} disabled={disabled} aria-label={hideLabel ? label : undefined} onChange={event => onChange(event.target.checked)} />{!hideLabel && <span>{label}</span>}</label>;
}

export function TranslateButton({ text, translation, onResult, visible = true }: {
  text?: string; translation?: string; onResult(value: string): void | Promise<void>; visible?: boolean;
}) {
  const { overview, bilingual, notify } = useStudio();
  const [busy, setBusy] = useState(false);
  const latest = useRef({ translation, onResult });
  useLayoutEffect(() => { latest.current = { translation, onResult }; }, [translation, onResult]);
  if (!visible || !bilingual || !overview?.translation) return null;
  async function translate() {
    setBusy(true);
    try {
      const result = await api<{ text: string }>('/translate', 'POST', text);
      if (translation !== latest.current.translation) notify('英文稿已变化，已保留现有内容。');
      else await latest.current.onResult(result.text);
    }
    catch (error) { notify((error as Error).message, true); }
    finally { setBusy(false); }
  }
  return <Button disabled={!text?.trim() || busy} className="text-button" onClick={() => void translate()}><Languages size={16} />{busy ? '正在生成…' : 'AI 译自中文'}</Button>;
}

export function Localized({ label, value = {}, onChange, lines, translate, placeholder, hideLabel }: {
  label: string; value?: Bilingual; onChange(value: Bilingual): void; lines?: number; translate?: boolean; placeholder?: string; hideLabel?: boolean;
}) {
  const locale = useLanguage();
  return <div className="localized">
    <TextField label={label} hideLabel={hideLabel} value={value[locale]} onChange={text => onChange({ ...value, [locale]: text })} lines={lines} placeholder={placeholder} />
    {translate && <TranslateButton visible={locale === 'en'} text={value.zh} translation={value.en} onResult={en => onChange({ ...value, en })} />}
  </div>;
}

export function Files({ label, accept, multiple = true, onFiles, disabled }: {
  label: string; accept?: string; multiple?: boolean; onFiles(files: File[]): void; disabled?: boolean;
}) {
  const input = useRef<HTMLInputElement>(null);
  return <><Button disabled={disabled} onClick={() => input.current?.click()}>{label}</Button>
    <input ref={input} type="file" aria-label={label} hidden accept={accept} multiple={multiple}
      onChange={event => { const files = [...(event.target.files ?? [])]; event.target.value = ''; if (files.length) onFiles(files); }} /></>;
}

export function SaveState({ status, retry }: { status: SaveStatus; retry(): void }) {
  const [message, setMessage] = useState<'saving' | 'saved'>();
  const confirmSave = useRef(false);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    function showSaved() {
      confirmSave.current = false;
      clearTimeout(timer);
      setMessage('saved');
      timer = setTimeout(() => setMessage(undefined), 1500);
    }
    if (status === 'saved' && confirmSave.current) showSaved();
    else {
      setMessage(undefined);
      if (status === 'error') confirmSave.current = false;
      if (status === 'saving') timer = setTimeout(() => {
        confirmSave.current = true;
        setMessage('saving');
      }, 1000);
    }
    const manualSave = () => {
      if (status === 'saved') showSaved();
      else confirmSave.current = true;
    };
    window.addEventListener(manualSaveEvent, manualSave);
    return () => {
      clearTimeout(timer);
      window.removeEventListener(manualSaveEvent, manualSave);
    };
  }, [status]);
  if (status === 'error') return <span className="save-state" role="alert">保存失败 <Button className="text-button" onClick={retry}>重试</Button></span>;
  if (status !== message) return null;
  return <span role="status" className="save-state" data-saving={status === 'saving' || undefined}>{status === 'saving' ? '保存中…' : '已保存'}</span>;
}

export function SaveConflict({ conflict, reload, overwrite }: { conflict: boolean; reload(): Promise<void>; overwrite(): Promise<boolean> }) {
  return conflict && <div className="canvas-banner" role="alert">
    <span>文件已在外部修改</span>
    <Button onClick={() => void reload()}>重新载入</Button>
    <Button onClick={() => void overwrite()}>覆盖磁盘</Button>
  </div>;
}
