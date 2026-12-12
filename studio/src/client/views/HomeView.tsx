import type { NowItem, Site } from '@cairn/shared';
import { Trash2 } from 'lucide-react';
import { socialIcons, socialIconPaths } from '@cairn/shared/icons';
import type { Entry } from '../../contracts.ts';
import { homeFieldNames, homeFieldValue } from '../../home-fields.ts';
import { api, getEntry } from '../api.ts';
import { useData, useEntries, useNavigationGuard, useStudio } from '../context.ts';
import { CoverFrame } from '../components/CoverFrame.tsx';
import { useWritingUploads } from '../components/useWritingUploads.ts';
import { Button, Check, Header, Language, Localized, newKey, optionalText, SaveState, Select, showText, SortableList, TextField, useLanguageChoice } from '../components/ui.tsx';
import { useAutosave, useSaveQueue, useSaveShortcut } from '../components/useAutosave.ts';

const homeCopy = [
  ['homeRecentWriting', '最近文章', 'Recent Writing'],
  ['homeRecentGames', '近期游戏', 'Recent Games'],
  ['homeFeaturedAlbums', '精选影集', 'Featured Albums'],
] as const;

const platforms = new Map(socialIcons);
const validUrl = (url: string) => /^https?:\/\//i.test(url) && URL.canParse(url);

function prepareHome(entry: Entry<'site'>, previous: Entry<'site'>): Entry<'site'> {
  const { data } = entry;
  const copy = { ...data.copy };
  for (const [key] of homeCopy) copy[key] = optionalText(copy[key]);
  const email = data.email?.trim();
  const social = data.social.map(link => ({ ...link, url: link.url.trim(), label: optionalText(link.label) }));
  const footer = data.footer.map(link => ({ label: link.label.trim(), url: link.url.trim() }));
  return { ...entry, data: { ...data, copy, heroAlt: optionalText(data.heroAlt),
    author: optionalText(data.author) ?? {}, greeting: optionalText(data.greeting) ?? {}, description: optionalText(data.description) ?? {},
    email: email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? previous.data.email : email || undefined,
    whispers: data.whispers.flatMap(value => optionalText(value) ?? []),
    social: social.some(link => !!link.url && !validUrl(link.url)) ? previous.data.social :
      social.flatMap(link => link.label && validUrl(link.url) ? [{ ...link, label: link.label }] : []),
    footer: footer.some(link => !!link.url && !validUrl(link.url)) ? previous.data.footer : footer.filter(link => link.label && validUrl(link.url)),
  } };
}

function prepareNow(entry: Entry<'now'>, previous: Entry<'now'>): Entry<'now'> {
  return { ...entry, data: entry.data.flatMap(item => {
    const text = optionalText(item.text);
    const saved = previous.data.find(old => old.id === item.id);
    return text ? [{ ...item, text }] : saved ? [saved] : [];
  }) };
}

async function saveHome(entry: Entry<'site'>, previous: Entry<'site'>) {
  const changes = homeFieldNames.flatMap(field => {
    const before = homeFieldValue(previous.data, field);
    const value = homeFieldValue(entry.data, field);
    return JSON.stringify(before) === JSON.stringify(value) ? [] : [{ field, before, value }];
  });
  if (changes.length) await api('/home', 'PATCH', changes);
  return entry;
}

function HomeEditor({ initial, initialNow }: { initial: Entry<'site'>; initialNow: Entry<'now'> }) {
  const { bilingual, notifyUndo } = useStudio();
  const [locale, language] = useLanguageChoice(bilingual);
  const enqueue = useSaveQueue();
  const site = useAutosave(initial, prepareHome, enqueue, saveHome);
  const now = useAutosave(initialNow, prepareNow, enqueue);
  const media = useEntries('media');
  const articles = useEntries('articles');
  const games = useEntries('games');
  const data = site.entry.data;
  const update = (value: Partial<Site>) => site.setEntry(previous => ({ ...previous, data: { ...previous.data, ...value } }));
  const updateHero = (heroMediaId?: string) => site.setEntry(previous => ({
    ...previous, data: { ...previous.data, heroMediaId, heroAlt: heroMediaId === previous.data.heroMediaId ? previous.data.heroAlt : undefined },
  }));
  const updateNow = (items: NowItem[]) => now.setEntry(previous => ({ ...previous, data: items }));
  const setItem = (id: string, change: Partial<NowItem>) => now.setEntry(previous => ({ ...previous,
    data: previous.data.map(item => item.id === id ? { ...item, ...change, status: 'published' } : item) }));
  const uploads = useWritingUploads();
  const save = async () => await uploads.finish() && (await Promise.all([site.flush(), now.flush()])).every(Boolean);
  useNavigationGuard(save);
  useSaveShortcut(() => void save());
  const states = [site.status, now.status];
  const status = uploads.busy ? 'saving' : (['error', 'saving', 'pending'] as const).find(state => states.includes(state)) ?? 'saved';

  return <Language.Provider value={locale}>
    <Header title="首页" actions={<>{language}{(!site.conflict || now.status === 'error') && <SaveState status={status} retry={() => void save()} />}</>} />
    <div className="settings-stack home-editor">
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
        <h2>首页区块标题</h2>
        <div className="home-copy">{homeCopy.map(([key, zh, en]) => <Localized key={key} label={zh} placeholder={locale === 'en' ? en : zh}
          value={data.copy?.[key]} onChange={value => update({ copy: { ...data.copy, [key]: value } })} />)}</div>
      </section>
      <section className="paper-section form-stack">
        <h2>头像、主视觉与耳语</h2>
        <div className="columns">
          <CoverFrame ratio="square" label="头像" trackUpload={uploads.track} media={media} value={data.avatarMediaId} onChange={avatarMediaId => update({ avatarMediaId })} />
          <div className="hero-fields">
            <CoverFrame ratio="square" label="主视觉" trackUpload={uploads.track} media={media} value={data.heroMediaId} onChange={updateHero} />
          </div>
        </div>
        {data.whispers.map((value, index) => <div className="whisper-row" key={index}>
          <Localized label="耳语" hideLabel value={value} onChange={value => update({ whispers: data.whispers.map((row, i) => i === index ? value : row) })} />
          <Button className="text-button icon-button" aria-label="移除耳语" title="移除耳语" onClick={() => update({ whispers: data.whispers.filter((_, i) => i !== index) })}><Trash2 size={17} aria-hidden="true" /></Button>
        </div>)}
        <Button className="align-start" onClick={() => update({ whispers: [...data.whispers, {}] })}>新增耳语</Button>
      </section>
      <section className="paper-section form-stack">
        <h2>联系与外链</h2>
        <div className="link-group"><h3>联系邮箱</h3><TextField label="联系邮箱" hideLabel type="email" value={data.email} onChange={email => update({ email: email || undefined })} /></div>
        <div className="link-group"><h3>社交外链</h3>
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
        <div className="link-group"><h3>页脚链接</h3>
        {data.footer.map((link, index) => <div className="link-edit-row" key={index}>
          <TextField label="页脚名称" hideLabel placeholder="名称" value={link.label} onChange={label => update({ footer: data.footer.map((row, i) => i === index ? { ...row, label } : row) })} />
          <TextField label="页脚链接" hideLabel placeholder="网址" type="url" value={link.url} onChange={url => update({ footer: data.footer.map((row, i) => i === index ? { ...row, url } : row) })} />
          <Button className="icon-button text-button" aria-label="移除页脚链接" title="移除页脚链接" onClick={() => update({ footer: data.footer.filter((_, i) => i !== index) })}><Trash2 size={17} /></Button>
        </div>)}
        <Button className="align-start" onClick={() => update({ footer: [...data.footer, { label: '', url: '' }] })}>新增页脚链接</Button></div>
      </section>
    </div>
  </Language.Provider>;
}

export function HomeView() {
  const { overview } = useStudio();
  const site = useData(() => getEntry('site'));
  const now = useData(() => getEntry('now'));
  return overview && site && now ? <HomeEditor initial={site} initialNow={now} /> : <Header title="首页" />;
}
