import { homeBlocks, siteSchema } from '@cairn/shared/schemas';
import type { NowItem, Site } from '@cairn/shared';
import { Trash2 } from 'lucide-react';
import { socialIcons, socialIconPaths } from '@cairn/shared/icons';
import type { Entry } from '../../contracts.ts';
import { homeFieldNames, homeFieldValue } from '../../home-fields.ts';
import { api, getEntry } from '../api.ts';
import { useData, useEntries, useNavigationGuard, useStudio } from '../context.ts';
import { AppearanceEditor } from '../components/AppearanceEditor.tsx';
import { CoverFrame } from '../components/CoverFrame.tsx';
import { useWritingUploads } from '../components/useWritingUploads.ts';
import { Button, Check, Header, Language, Localized, newKey, optionalText, SaveState, Select, showText, SortableList, TextField, useLanguageChoice } from '../components/ui.tsx';
import { useAutosave, useSaveQueue, useSaveShortcut } from '../components/useAutosave.ts';

const homeCopy = [
  ['homeRecentWriting', '最近文章', 'Recent Writing'],
  ['homeRecentGames', '近期游戏', 'Recent Games'],
  ['homeFeaturedAlbums', '精选影集', 'Featured Albums'],
] as const;

const blockNames = { intro: '个人介绍', now: '近况', writing: '文章', games: '游戏', gallery: '影集' };
const platforms = new Map(socialIcons);

function prepareHome(entry: Entry<'site'>): Entry<'site'> {
  const { data } = entry;
  const copy = { ...data.copy };
  for (const [key] of homeCopy) copy[key] = optionalText(copy[key]);
  const email = data.email?.trim();
  const social = data.social.map(link => ({ ...link, url: link.url.trim(), label: optionalText(link.label) }));
  const footer = data.footer.map(link => ({ label: link.label.trim(), url: link.url.trim() }));
  return { ...entry, data: { ...data, copy, heroAlt: optionalText(data.heroAlt),
    author: optionalText(data.author) ?? {}, greeting: optionalText(data.greeting) ?? {}, description: optionalText(data.description) ?? {},
    email: email || undefined,
    whispers: data.whispers.flatMap(value => optionalText(value) ?? []),
    social: social.filter(link => link.url || link.label) as Site['social'],
    footer: footer.filter(link => link.label || link.url),
  } };
}

function prepareNow(entry: Entry<'now'>, previous: Entry<'now'>): Entry<'now'> {
  return { ...entry, data: entry.data.flatMap(item => {
    const text = optionalText(item.text);
    const saved = previous.data.find(old => old.id === item.id);
    return text ? [{ ...item, text }] : saved ? [saved] : [];
  }) };
}

function invalidHome(entry: Entry<'site'>) {
  const result = siteSchema.pick({ email: true, social: true, footer: true }).safeParse(prepareHome(entry).data);
  return new Set(result.success ? [] : result.error.issues.map(issue => String(issue.path[0])));
}

async function saveHome(entry: Entry<'site'>, previous: Entry<'site'>) {
  const changes = homeFieldNames.flatMap(field => {
    const before = homeFieldValue(previous.data, field);
    const value = homeFieldValue(entry.data, field);
    return JSON.stringify(before) === JSON.stringify(value) ? [] : [{ field, before, value }];
  });
  const invalid = invalidHome(entry);
  const ready = changes.filter(({ field }) => !invalid.has(field));
  if (ready.length) await api('/home', 'PATCH', ready);
  const data = { ...entry.data };
  for (const field of ['email', 'social', 'footer'] as const) {
    if (invalid.has(field)) Object.assign(data, { [field]: previous.data[field] });
  }
  return { ...entry, data };
}

function HomeEditor({ initial, initialNow }: { initial: Entry<'site'>; initialNow: Entry<'now'> }) {
  const { bilingual, notifyUndo } = useStudio();
  const [locale, language] = useLanguageChoice(bilingual);
  const enqueue = useSaveQueue();
  const site = useAutosave(initial, prepareHome, enqueue, saveHome, entry => invalidHome(entry).size > 0);
  const now = useAutosave(initialNow, prepareNow, enqueue, undefined, entry => entry.data.some(item => !optionalText(item.text)));
  const media = useEntries('media');
  const articles = useEntries('articles');
  const games = useEntries('games');
  const data = site.entry.data;
  const update = (value: Partial<Site>) => site.setEntry(previous => ({ ...previous, data: { ...previous.data, ...value } }));
  const hero = data.hero ?? { light: data.heroMediaId ? { mediaId: data.heroMediaId, alt: data.heroAlt, x: 50, y: 50 } : undefined };
  const updateHero = (mode: 'light' | 'dark', value: NonNullable<Site['hero']>['light']) => update({
    hero: { ...hero, [mode]: value }, heroMediaId: undefined, heroAlt: undefined,
  });
  const home = data.home ?? { mode: 'auto' as const, blocks: homeBlocks.map(key => ({ key, limit: undefined })) };
  const updateNow = (items: NowItem[]) => now.setEntry(previous => ({ ...previous, data: items }));
  const setItem = (id: string, change: Partial<NowItem>) => now.setEntry(previous => ({ ...previous,
    data: previous.data.map(item => item.id === id ? { ...item, ...change, status: 'published' } : item) }));
  const uploads = useWritingUploads();
  const save = async () => await uploads.finish() && (await Promise.all([site.flush(), now.flush()])).every(Boolean);
  useNavigationGuard(save);
  useSaveShortcut(() => void save());
  const states = [site.status, now.status];
  const invalid = invalidHome(site.entry);
  const status = invalid.size ? 'error' : uploads.busy ? 'saving' : (['error', 'saving', 'pending'] as const).find(state => states.includes(state)) ?? 'saved';

  return <Language.Provider value={locale}>
    <Header title="首页" actions={<>{language}{(!site.conflict || now.status === 'error') && <SaveState status={status} retry={() => void save()} />}</>} />
    <div className="settings-stack home-editor" onCompositionStart={() => { site.composition.onCompositionStart(); now.composition.onCompositionStart(); }} onCompositionEnd={() => { site.composition.onCompositionEnd(); now.composition.onCompositionEnd(); }} onBlur={() => { site.composition.onBlur(); now.composition.onBlur(); }}>
      <section className="form-stack">
        <h2>站点名片</h2>
        {site.conflict && <div role="alert">
          <p>{site.conflict}</p>
          <Button onClick={() => void site.reload()}>放弃首页输入并载入已保存版本</Button>
        </div>}
        <Localized label="作者署名" value={data.author} onChange={author => update({ author })} placeholder={data.author[locale === 'zh' ? 'en' : 'zh'] || data.name} />
        <Localized label="首屏问候" value={data.greeting} onChange={greeting => update({ greeting })} />
        <Localized label="站点简介" value={data.description} onChange={description => update({ description })} lines={3} />
      </section>
      <section className="paper-section">
        <div className="split section-head"><h2>首页近况</h2><Button onClick={() => updateNow([...now.entry.data, { id: newKey('now'), active: false, text: {}, status: 'published' }])}>新增一条</Button></div>
        <SortableList items={now.entry.data} identify={item => item.id} onChange={updateNow} render={(item, index, handle) => <div className="now-edit-row">
          {handle}
          <Localized label="近况" hideLabel value={item.text} onChange={text => setItem(item.id, { text })}
            placeholder={locale === 'en' ? 'Lately reading **a book**' : '最近在读《一本书》'} />
          <Button className="icon-button text-button" title="移除近况" aria-label="移除近况" onClick={() => {
            updateNow(now.entry.data.filter(row => row.id !== item.id));
            notifyUndo('已移除近况', () => now.setEntry(previous => ({ ...previous, data: previous.data.toSpliced(index, 0, item) })));
          }}>
            <Trash2 size={17} />
          </Button>
          {now.status === 'error' && !optionalText(item.text) && <p className="field-error" role="alert">请填写近况正文，或移除这条近况。</p>}
          <div className="now-options"><Check label="进行中" value={item.active} onChange={active => setItem(item.id, { active })} />
            <Select label="链接到" inline value={item.postId ? `post/${item.postId}` : item.gameId ? `game/${item.gameId}` : ''}
              onChange={target => {
                const [kind, id] = target.split('/');
                setItem(item.id, { postId: kind === 'post' ? id : undefined, gameId: kind === 'game' ? id : undefined });
              }} options={[[ '', '无'], ...(articles ?? []).map(({ data }) => [`post/${data.id}`, showText(data.title) || '未命名文章'] as const),
                ...(games ?? []).map(({ data }) => [`game/${data.id}`, showText(data.title)] as const)]} /></div>
        </div>} />
      </section>
      <section className="paper-section form-stack">
        <h2>首页组合</h2>
        <Select label="首页版式" value={home.mode} options={[[ 'auto', '自动'], ['card', '固定名片'], ['manual', '手动组合']]} onChange={mode => update({ home: { ...home, mode } })} />
        {home.mode === 'manual' && <>
          <div className="actions">{homeBlocks.map(key => <Check key={key} label={blockNames[key]} value={home.blocks.some(block => block.key === key)}
            onChange={show => update({ home: { ...home, blocks: show ? [...home.blocks, { key }] : home.blocks.filter(block => block.key !== key) } })} />)}</div>
          <SortableList items={home.blocks} identify={block => block.key} onChange={blocks => update({ home: { ...home, blocks } })}
            render={(block, _index, handle) => <div className="actions home-block-row">{handle}<span>{blockNames[block.key]}</span>
              {['writing', 'games', 'gallery'].includes(block.key) && <TextField label={`${blockNames[block.key]}展示数量`} value={block.limit} type="number" min={1} max={20}
                onChange={limit => update({ home: { ...home, blocks: home.blocks.map(item => item.key === block.key ? { ...item, limit: limit ? Number(limit) : undefined } : item) } })} />}
            </div>} />
        </>}
        <h3>区块标题</h3>
        <div className="home-copy">{homeCopy.map(([key, zh, en]) => <Localized key={key} label={zh} placeholder={locale === 'en' ? en : zh}
          value={data.copy?.[key]} onChange={value => update({ copy: { ...data.copy, [key]: value } })} />)}</div>
      </section>
      <section className="paper-section form-stack">
        <h2>头像、主视觉与耳语</h2>
        <div className="columns">
          <CoverFrame ratio="square" label="头像" trackUpload={uploads.track} media={media} value={data.avatarMediaId} onChange={avatarMediaId => update({ avatarMediaId })} />
          {(['light', 'dark'] as const).map(mode => {
            const image = hero[mode];
            const label = mode === 'light' ? '浅色主图' : '深色主图';
            return <div key={mode} className="hero-fields form-stack">
              <CoverFrame ratio="square" label={label} trackUpload={uploads.track} media={media} value={image?.mediaId}
                onChange={id => updateHero(mode, id ? { mediaId: id, x: 50, y: 50 } : undefined)} />
              {image && <><Localized label={`${label}替代文字`} value={image.alt} onChange={alt => updateHero(mode, { ...image, alt: optionalText(alt) })} />
                <TextField label={`${label}水平焦点`} value={image.x} type="range" min={0} max={100} onChange={x => updateHero(mode, { ...image, x: Number(x) })} />
                <TextField label={`${label}垂直焦点`} value={image.y} type="range" min={0} max={100} onChange={y => updateHero(mode, { ...image, y: Number(y) })} />
              </>}
            </div>;
          })}
        </div>
        {data.whispers.map((value, index) => <div className="whisper-row" key={index}>
          <Localized label="耳语" hideLabel value={value} onChange={value => update({ whispers: data.whispers.map((row, i) => i === index ? value : row) })} />
          <Button className="text-button icon-button" aria-label="移除耳语" title="移除耳语" onClick={() => update({ whispers: data.whispers.filter((_, i) => i !== index) })}><Trash2 size={17} aria-hidden="true" /></Button>
        </div>)}
        <Button className="align-start" onClick={() => update({ whispers: [...data.whispers, {}] })}>新增耳语</Button>
      </section>
      <section className="paper-section form-stack">
        <h2>联系与外链</h2>
        <div className="link-group"><h3>联系邮箱</h3><TextField label="联系邮箱" hideLabel type="email" value={data.email} onChange={email => update({ email: email || undefined })} />{invalid.has('email') && <p className="field-error" role="alert">请输入有效的邮箱地址。</p>}</div>
        <div className="link-group"><h3>社交外链</h3>{invalid.has('social') && <p className="field-error" role="alert">请填写社交链接的名称和完整网址。</p>}
        {data.social.map((link, index) => <div className="link-edit-row social-edit-row" data-custom={link.icon === 'link' || undefined} key={index}>
          <svg className="platform-icon" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            {socialIconPaths[link.icon].map(path => <path key={path} d={path} />)}
          </svg>
          <Select label="平台" hideLabel options={socialIcons} value={link.icon} onChange={icon => update({ social: data.social.map((row, i) => {
            if (i !== index) return row;
            const name = platforms.get(icon);
            return { ...row, icon, label: icon === 'link' ? {} : { zh: name } };
          }) })} />
          {link.icon === 'link' && <Localized label="外链名称" hideLabel placeholder="名称" value={link.label}
            onChange={label => update({ social: data.social.map((row, i) => i === index ? { ...row, label } : row) })} />}
          <TextField label="外链地址" hideLabel placeholder="网址" type="url" value={link.url} onChange={url => update({ social: data.social.map((row, i) => i === index ? { ...row, url } : row) })} />
          <Button className="icon-button text-button" aria-label="移除外链" title="移除外链" onClick={() => update({ social: data.social.filter((_, i) => i !== index) })}><Trash2 size={17} /></Button>
        </div>)}
        <Button className="align-start" onClick={() => update({ social: [...data.social, { icon: 'link', label: {}, url: '' }] })}>新增外链</Button></div>
        <div className="link-group"><h3>页脚链接</h3>{invalid.has('footer') && <p className="field-error" role="alert">请填写页脚链接的名称和完整网址。</p>}
        {data.footer.map((link, index) => <div className="link-edit-row" key={index}>
          <TextField label="页脚名称" hideLabel placeholder="名称" value={link.label} onChange={label => update({ footer: data.footer.map((row, i) => i === index ? { ...row, label } : row) })} />
          <TextField label="页脚链接" hideLabel placeholder="网址" type="url" value={link.url} onChange={url => update({ footer: data.footer.map((row, i) => i === index ? { ...row, url } : row) })} />
          <Button className="icon-button text-button" aria-label="移除页脚链接" title="移除页脚链接" onClick={() => update({ footer: data.footer.filter((_, i) => i !== index) })}><Trash2 size={17} /></Button>
        </div>)}
        <Button className="align-start" onClick={() => update({ footer: [...data.footer, { label: '', url: '' }] })}>新增页脚链接</Button></div>
      </section>
      <AppearanceEditor />
    </div>
  </Language.Provider>;
}

export function HomeView() {
  const { overview } = useStudio();
  const site = useData(() => getEntry('site'));
  const now = useData(() => getEntry('now'));
  return overview && site && now ? <HomeEditor initial={site} initialNow={now} /> : <Header title="首页" />;
}
