import { useEffect, useEffectEvent, useId, useRef, useState } from 'react';
import { Link2, Trash2 } from 'lucide-react';
import type { Locale, NowItem, Site } from '@cairn/shared';
import type { StudioToCanvasMessage } from '@cairn/shared/frame-messages';
import { socialIcons, socialIconPaths } from '@cairn/shared/icons';
import type { Entry } from '../../contracts.ts';
import { useEntries, useStudio } from '../context.ts';
import { CoverFrame } from '../components/CoverFrame.tsx';
import { Button, Localized, newKey, Select, showText, TextField } from '../components/ui.tsx';
import { SortableList } from '../components/SortableList.tsx';
import { formatIntroSelection, isFooterRowEmpty, isNowRowIncomplete, isSocialRowEmpty, normalizeFooterRow, normalizeSocialRow } from './home-helpers.ts';
import type { useHomeRows } from './home-helpers.ts';
import { EntityPicker } from '../components/EntityPicker.tsx';

const platforms = new Map(socialIcons);

export function HomeCardPanel({ hidden, data, update, setSiteEntry, invalid, locale,
  rows, postToCanvas, canvasReady, setShowEmptyCard, trackUpload, nowEntry, setNowEntry, savedNowIds }: {
  hidden: boolean;
  data: Site;
  update(value: Partial<Site>): void;
  setSiteEntry(update: (entry: Entry<'site'>) => Entry<'site'>): void;
  invalid: ReadonlySet<string>;
  locale: Locale;
  rows: ReturnType<typeof useHomeRows>['edit'];
  postToCanvas(message: StudioToCanvasMessage): void;
  canvasReady: number;
  setShowEmptyCard(show: boolean): void;
  trackUpload(task: Promise<boolean>): void;
  nowEntry: Entry<'now'>;
  setNowEntry(update: (entry: Entry<'now'>) => Entry<'now'>): void;
  savedNowIds: ReadonlySet<string>;
}) {
  const { notifyUndo } = useStudio();
  const media = useEntries('media');
  const articles = useEntries('articles');
  const games = useEntries('games');
  const [touchedEmail, setTouchedEmail] = useState(false);
  const [touchedSocial, setTouchedSocial] = useState<Set<string>>(() => new Set());
  const [touchedFooter, setTouchedFooter] = useState<Set<string>>(() => new Set());
  const [focalDraft, setFocalDraft] = useState<{ mediaId: string; x: number; y: number }>();
  const descriptionId = useId();
  const descriptionInput = useRef<HTMLTextAreaElement>(null);
  const descriptions = data.description;
  const formatButtons = [
    ['B', '加粗', '**', '**', '文字'],
    ['S', '删除线', '~~', '~~', '文字'],
    ['链接', '链接', '[', '](https://)', '链接文字'],
  ] as const;
  const updateDescription = (text: string) => {
    setShowEmptyCard(true);
    update({ description: { ...descriptions, [locale]: text } });
  };

  const hero = data.hero;
  const focal = focalDraft?.mediaId === hero?.mediaId && focalDraft ? focalDraft : hero;
  const replayFocus = useEffectEvent(() => { if (focal) postToCanvas({ type: 'cairn:hero-position', ...focal }); });
  useEffect(() => { if (canvasReady) replayFocus(); }, [canvasReady]);
  const copyrightMode = data.copyright?.hidden ? 'hidden'
    : data.copyright?.startYear ? 'range' : 'auto';
  const updateCopyright = (next?: Site['copyright']) => {
    postToCanvas({ type: 'cairn:copyright', copyright: next ?? {} });
    update({ copyright: next });
  };
  const updateNow = (items: NowItem[]) => setNowEntry(previous => ({ ...previous, data: items }));
  const setItem = (id: string, change: Partial<NowItem>) => setNowEntry(previous => ({
    ...previous,
    data: previous.data.map(item => item.id === id ? { ...item, ...change, status: 'published' } : item),
  }));


  return <section hidden={hidden} className="paper-section form-stack">
    <div className="form-stack">
      <TextField label="站点名称" value={data.name} onChange={name => update({ name })} required aria-invalid={invalid.has('name')} />
      {invalid.has('name') && <p className="field-error" role="alert">请填写站点名称。</p>}
      <div data-anchor="greeting"><Localized label="开场" value={data.greeting} onChange={greeting => {
        setShowEmptyCard(true);
        update({ greeting });
      }} /></div>
      <div className="field" data-anchor="description">
        <div className="split">
          <label htmlFor={descriptionId}>介绍</label>
          <div className="intro-format" role="group" aria-label="介绍格式">
            {formatButtons.map(([label, title, before, after, placeholder]) => (
              <Button key={label} className="text-button" title={title} aria-label={title} onMouseDown={event => event.preventDefault()} onClick={() => {
                const input = descriptionInput.current!;
                const { value, selectionStart, selectionEnd } = input;
                const selection = value.slice(selectionStart, selectionEnd);
                const text = selection || placeholder;
                const formatted = formatIntroSelection(text, before, after);
                if (formatted === undefined || formatted === selection) return;
                updateDescription(`${value.slice(0, selectionStart)}${formatted}${value.slice(selectionEnd)}`);
                const multiline = /[\r\n]/.test(text);
                const selectUrl = label === '链接' && !!selection;
                const start = selectionStart + (multiline ? 0 : before.length) + (selectUrl ? text.length + ']('.length : 0);
                requestAnimationFrame(() => {
                  input.focus();
                  input.setSelectionRange(start, start + (selectUrl ? 'https://'.length : multiline ? formatted.length : text.length));
                });
              }}>{label === '链接' ? <Link2 size={14} strokeWidth={1.75} aria-hidden="true" /> : label}</Button>
            ))}
          </div>
        </div>
        <textarea className="auto-textarea" id={descriptionId} ref={descriptionInput} rows={1}
          value={descriptions[locale] ?? ''} onChange={event => updateDescription(event.target.value)} />
      </div>
    </div>

    <div className="inspector-divider form-stack" data-anchor="hero">
      <h3>头像与主图</h3>
      <CoverFrame ratio="square" label="头像" trackUpload={trackUpload} media={media}
        value={data.avatarMediaId} onChange={avatarMediaId => update({ avatarMediaId })} />

      <CoverFrame ratio="square" label="主图" trackUpload={trackUpload} media={media}
        value={hero?.mediaId} onChange={id => {
          setFocalDraft(undefined);
          update({ hero: id ? { mediaId: id, x: 50, y: 50 } : undefined });
        }} />
      {hero && focal && <div className="focal-sliders">
        {(['x', 'y'] as const).map(axis => <label className="field" key={axis}>
          <span>{axis === 'x' ? '水平' : '垂直'}焦点 {focal[axis]}%</span>
          <input type="range" min={0} max={100} value={focal[axis]}
            onInput={event => {
              const next = { ...focal, [axis]: Number(event.currentTarget.value) };
              setFocalDraft(next);
              postToCanvas({ type: 'cairn:hero-position', ...next });
            }}
            onChange={event => {
              const next = { ...focal, [axis]: Number(event.currentTarget.value) };
              setFocalDraft(undefined);
              update({ hero: next });
            }} />
        </label>)}
      </div>}
    </div>

    <div className="inspector-divider form-stack" data-anchor="now">
      <div className="split section-head">
        <h3>首页近况</h3>
        <Button type="button" onClick={() => updateNow([...nowEntry.data, { id: newKey('now'), text: {}, status: 'published' }])}>新增一条</Button>
      </div>
      <SortableList items={nowEntry.data} identify={item => item.id} onChange={updateNow} render={(item, index, handle) => <div className="now-edit-row" data-anchor={`now-${item.id}`}>
        {handle}
        <Localized label="近况" hideLabel value={item.text} onChange={text => setItem(item.id, { text })}
          placeholder={locale === 'en' ? 'Lately reading **a book**' : '最近在读《一本书》'} />
        <Button type="button" className="icon-button text-button" title="移除近况" aria-label="移除近况" onClick={() => {
          updateNow(nowEntry.data.filter(row => row.id !== item.id));
          notifyUndo('已移除近况', () => setNowEntry(previous => ({ ...previous, data: previous.data.toSpliced(index, 0, item) })));
        }}><Trash2 size={17} /></Button>
        {isNowRowIncomplete(item, savedNowIds) && <p className="field-error" role="alert">请填写近况正文，或移除这条近况。</p>}
        <div className="now-options">
          <EntityPicker label="链接到" value={item.postId ? `post/${item.postId}` : item.gameId ? `game/${item.gameId}` : ''}
            onChange={target => {
              const [kind, id] = target.split('/');
              setItem(item.id, { postId: kind === 'post' ? id : undefined, gameId: kind === 'game' ? id : undefined });
            }} options={[...(articles ?? []).map(({ data: post }) => ({ value: `post/${post.id}`, label: showText(post.title) || '未命名文章', searchText: Object.values(post.title).join(' ') })),
              ...(games ?? []).map(({ data: game }) => ({ value: `game/${game.id}`, label: showText(game.title) || '未命名游戏', searchText: Object.values(game.title).join(' ') }))]} />
        </div>
      </div>} />
    </div>

    <div className="inspector-divider form-stack" data-anchor="links">
      <h3>联系与外链</h3>
      <div className="link-group" onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setTouchedEmail(true); }}>
        <TextField label="联系邮箱" type="email" value={data.email} onChange={email => update({ email: email || undefined })} />
        {touchedEmail && invalid.has('email') && <p className="field-error" role="alert">请输入有效的邮箱地址。</p>}
      </div>
      <div className="link-group">
        <h3>社交外链</h3>
        {data.social.map((link, index) => {
          const rowId = rows.id('social', index);
          const showRowError = touchedSocial.has(rowId) && !isSocialRowEmpty(link) && !normalizeSocialRow(link);
          return <div className="form-stack" key={rowId} onBlur={event => {
            if (!event.currentTarget.contains(event.relatedTarget)) {
              setTouchedSocial(prev => new Set(prev).add(rowId));
            }
          }}>
            <div className="link-edit-row social-edit-row" data-custom={link.icon === 'link' || undefined}>
              <svg className="platform-icon" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                {socialIconPaths[link.icon].map(path => <path key={path} d={path} />)}
              </svg>
              <Select label="平台" hideLabel options={socialIcons} value={link.icon} onChange={icon => update({
                social: data.social.map((row, i) => {
                  if (i !== index) return row;
                  const name = platforms.get(icon);
                  return { ...row, icon, label: icon === 'link' ? {} : { zh: name } };
                }),
              })} />
              {link.icon === 'link' && <Localized label="外链名称" hideLabel placeholder="名称" value={link.label}
                onChange={label => update({ social: data.social.map((row, i) => i === index ? { ...row, label } : row) })} />}
              <TextField label="外链地址" hideLabel placeholder="https://…" type="url" value={link.url}
                onChange={url => update({ social: data.social.map((row, i) => i === index ? { ...row, url } : row) })} />
              <Button type="button" className="icon-button text-button" aria-label="移除外链" title="移除外链"
                onClick={() => {
                  rows.remove('social', index);
                  setTouchedSocial(prev => { const next = new Set(prev); next.delete(rowId); return next; });
                  update({ social: data.social.filter((_, i) => i !== index) });
                }}><Trash2 size={17} /></Button>
            </div>
            {showRowError && <p className="field-error" role="alert">请填写名称和以 http:// 或 https:// 开头的完整网址，或移除这一行。</p>}
          </div>;
        })}
        <Button type="button" className="align-start" onClick={() => {
          rows.add('social');
          update({ social: [...data.social, { icon: 'link', label: {}, url: '' }] });
        }}>新增外链</Button>
      </div>

    </div>

    <div className="inspector-divider form-stack">
      <h3>页脚</h3>
      <div data-anchor="author"><Localized label="页脚署名" placeholder={data.name} value={data.author} onChange={author => update({ author })} /></div>
      <div className="copyright-controls" data-anchor="copyright">
        <span className="field-label">页脚年份</span>
        <div className="segmented align-start" role="group" aria-label="页脚年份">
          <button type="button" aria-pressed={copyrightMode === 'auto'} onClick={() => updateCopyright(undefined)}>自动当年</button>
          <button type="button" aria-pressed={copyrightMode === 'range'} onClick={() => updateCopyright({ startYear: data.copyright?.startYear ?? new Date().getFullYear() })}>起始至今</button>
          <button type="button" aria-pressed={copyrightMode === 'hidden'} onClick={() => updateCopyright({ hidden: true })}>隐藏</button>
        </div>
        {copyrightMode === 'range' && <div className="copyright-year-input">
          <TextField label="起始年份" type="number" min={1970} max={9999} value={data.copyright?.startYear ?? ''}
            onChange={raw => {
              const parsed = Number(raw);
              if (Number.isInteger(parsed) && parsed >= 1970 && parsed <= 9999) updateCopyright({ startYear: parsed });
              else if (!raw) updateCopyright({ startYear: undefined });
            }} />
        </div>}
      </div>
      <div className="link-group" data-anchor="footer">
        <h3>页脚链接</h3>
        {data.footer.map((link, index) => {
          const rowId = rows.id('footer', index);
          const showRowError = touchedFooter.has(rowId) && !isFooterRowEmpty(link) && !normalizeFooterRow(link);
          return <div className="form-stack" key={rowId} onBlur={event => {
            if (!event.currentTarget.contains(event.relatedTarget)) {
              setTouchedFooter(prev => new Set(prev).add(rowId));
            }
          }}>
            <div className="link-edit-row">
              <TextField label="页脚名称" hideLabel placeholder="名称" value={link.label}
                onChange={label => update({ footer: data.footer.map((row, i) => i === index ? { ...row, label } : row) })} />
              <TextField label="页脚链接" hideLabel placeholder="https://…" type="url" value={link.url}
                onChange={url => update({ footer: data.footer.map((row, i) => i === index ? { ...row, url } : row) })} />
              <Button type="button" className="icon-button text-button" aria-label="移除页脚链接" title="移除页脚链接"
                onClick={() => {
                  rows.remove('footer', index);
                  setTouchedFooter(prev => { const next = new Set(prev); next.delete(rowId); return next; });
                  update({ footer: data.footer.filter((_, i) => i !== index) });
                }}><Trash2 size={17} /></Button>
            </div>
            {showRowError && <p className="field-error" role="alert">请填写名称和以 http:// 或 https:// 开头的完整网址，或移除这一行。</p>}
          </div>;
        })}
        <Button type="button" className="align-start" onClick={() => {
          rows.add('footer');
          update({ footer: [...data.footer, { label: '', url: '' }] });
        }}>新增页脚链接</Button>
      </div>

    </div>
  </section>;
}
