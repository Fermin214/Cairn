import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { compareGames } from '@cairn/shared';
import type { Game, Theme } from '@cairn/shared';
import type { Entry } from '../../contracts.ts';
import { entryPath } from '../api.ts';
import { useData, useEntries, useEntryOrder, useEntrySelection, useStudio } from '../context.ts';
import { DeleteButton, DraftCheck, Publication, RowDelete, RowDraft } from '../components/EntryControls.tsx';
import { InlineCopy } from '../components/InlineCopy.tsx';
import { MediaThumb } from '../components/MediaPickerModal.tsx';
import { CoverFrame } from '../components/CoverFrame.tsx';
import { useLeavePrompt } from '../components/useLeavePrompt.tsx';
import { Button, Check, Header, Language, Localized, Modal, newKey, optionalText, SaveConflict, SaveState, Select, showText, TextField, useLanguageChoice } from '../components/ui.tsx';
import { SortableList } from '../components/SortableList.tsx';
import { useEntryAction } from '../components/useEntryAction.ts';
import { useAutosave } from '../components/useAutosave.ts';
import { useWritingUploads } from '../components/useWritingUploads.ts';

function newGame(order: number): Entry<'games'> {
  const key = newKey('game');
  return { kind: 'games', key, saved: false, data: { id: key, title: {}, year: new Date().getFullYear(), status: 'published',
    goty: false, note: {}, featured: false, order } };
}

function GameEditor({ initial, close }: { initial: Entry<'games'>; close(): void }) {
  const prepare = (entry: Entry<'games'>) => ({ ...entry, data: { ...entry.data, title: optionalText(entry.data.title) ?? {}, note: optionalText(entry.data.note) ?? {}, gotyQuote: optionalText(entry.data.gotyQuote) } });
  const games = useEntries('games');
  const dateConflict = ({ playedAt, year }: Game) => playedAt && Number(playedAt.slice(0, 4)) !== year;
  const savedGame = initial.saved ? games?.find(({ key }) => key === initial.key)?.data ?? initial.data : undefined;
  const awardConflict = ({ goty, year }: Game, previous?: Game) => goty && (!previous?.goty || year !== previous.year)
    && games?.some(({ key, data }) => key !== initial.key && data.year === year && data.goty);
  const pending = useAutosave({ initial, prepare: (value, previous) =>
    initial.saved && !dateConflict(value.data) && !awardConflict(value.data, previous.data) ? prepare(value) : undefined });
  const { entry, setEntry } = pending;
  const { bilingual, switchHint, clearSwitchHint } = useStudio();
  const [locale, language] = useLanguageChoice(bilingual, switchHint?.locale);
  useEffect(() => { if (switchHint) clearSwitchHint(); }, [switchHint, clearSwitchHint]);
  const media = useEntries('media');
  const articles = useEntries('articles');
  const action = useEntryAction();
  const { busy: uploading, track } = useWritingUploads();
  const busy = action.busy || uploading;
  const data = entry.data;
  const dateError = dateConflict(data);
  const awardError = awardConflict(data, savedGame);
  const update = (item: Partial<Game>) => setEntry(previous => ({ ...previous, data: { ...previous.data, ...item } }));
  const save = async () => {
    if (busy || dateError || awardError) return false;
    return initial.saved ? pending.flush() : action.save<'games'>(prepare(entry), close);
  };
  const { confirm, prompt } = useLeavePrompt({ title: '游戏尚未保存', busy, save, dirty: !initial.saved && JSON.stringify(data) !== JSON.stringify(initial.data) });
  const leave = async () => { if (initial.saved ? !busy && await pending.flush(true) : await confirm()) close(); };
  return <><Modal title={entry.saved ? '编辑游戏' : '新增游戏'} close={() => void leave()} closeDisabled={busy} tools={language} className="game-modal">
    <Language.Provider value={locale}>
    <form className="form-stack" {...pending.composition} noValidate onSubmit={event => { event.preventDefault(); void save(); }}>
      <div className="game-identity"><div className="form-stack"><Localized label="名称" value={data.title} onChange={title => update({ title })} />
        <TextField label="年份" value={data.year || ''} type="number" min={1970} max={9999} required
          aria-invalid={!!dateError} onChange={year => update({ year: Number(year) })} />
        {dateError && <p className="field-error" role="alert">年份应与游玩日期一致。只保留年份时，请清空游玩日期。</p>}
        <div className="game-played-at">
          <TextField label="游玩日期（选填）" type="date" min="1970-01-01" max="9999-12-31" value={data.playedAt}
            onChange={playedAt => update({ playedAt: playedAt || undefined, ...(playedAt ? { year: Number(playedAt.slice(0, 4)) } : {}) })} />
          {data.playedAt && <Button className="text-button" onClick={() => update({ playedAt: undefined })}>清空日期</Button>}
        </div>
      </div><CoverFrame label="游戏封面" ratio="portrait" value={data.coverMediaId} media={media} onChange={coverMediaId => update({ coverMediaId })} trackUpload={track} /></div>
      <div className="game-editor-note"><Localized label="感想" value={data.note} onChange={note => update({ note })} lines={1} translate /></div>
        <Select label="关联玩后感" value={data.postId ?? ''} onChange={postId => update({ postId: postId || undefined })}
          options={[[ '', '无'], ...(articles ?? []).map(({ data }) => [data.id, showText(data.title)] as const)]} />
      <Check label="标记年度游戏" value={data.goty} onChange={goty => update({ goty })} />
      {awardError && <p className="field-error" role="alert">这一年已有年度游戏。请先取消其中一款的年度标记。</p>}
      {data.goty && <Localized label="年度寄语" value={data.gotyQuote} lines={1} onChange={gotyQuote => update({ gotyQuote })} translate />}
      <Check label="首页精选" value={data.featured} onChange={featured => update({ featured })} />
      <DraftCheck value={data.status} onChange={status => update({ status })} />
      <div className="split modal-actions">
        <span>{entry.saved && <DeleteButton title={showText(data.title)} published={data.status === 'published'} disabled={busy} remove={() => void action.remove(entry, close)} />}</span>
        <div className="actions">{initial.saved ? <><SaveConflict {...pending} /><SaveState status={busy ? 'saving' : pending.status} retry={() => void save()} />
          <Button onClick={() => void leave()} disabled={busy}>完成</Button></> : <><Button disabled={busy} onClick={() => void leave()}>取消</Button>
          <Button type="submit" primary disabled={busy || !!dateError || !!awardError}>{uploading ? '上传中…' : '保存'}</Button></>}</div>
      </div>
    </form>
    </Language.Provider>
  </Modal>{prompt}</>;
}

export function GamesView() {
  const entries = useEntries('games');
  const appearance = useData<{ theme: Theme }>('/appearance');
  const { ordered, reorder } = useEntryOrder('games', entries);
  const media = useEntries('media');
  const [year, setYear] = useState('all');
  const [edit, setEdit] = useEntrySelection(entries);
  const site = useData<Entry<'site'>>(entryPath('site'));
  const years = [...new Set(entries?.map(({ data }) => data.year) ?? [])].sort((a, b) => b - a);
  const games = (ordered ?? []).filter(({ data }) => year === 'all' || String(data.year) === year)
    .sort((a, b) => compareGames(a.data, b.data));
  const groups = new Map<string, Entry<'games'>[]>();
  for (const game of games) {
    const group = game.data.playedAt ?? String(game.data.year);
    const items = groups.get(group);
    if (items) items.push(game);
    else groups.set(group, [game]);
  }
  const renderGame = (entry: Entry<'games'>, _index: number, handle?: ReactNode) => {
    const { data } = entry;
    const cover = media?.find(item => item.data.id === data.coverMediaId)?.data;
    const note = showText(data.note);
    return <div key={entry.key} className="row-with-delete sorted-content-row">{handle ?? <span aria-hidden="true" />}<button type="button" className="content-row split" onClick={() => setEdit(entry)}>
      <span className="row-with-image">{cover ? <MediaThumb media={cover} /> : <span className="game-initial" data-typography={appearance?.theme.typography} aria-hidden="true">{data.typoChar ?? showText(data.title).slice(0, 1)}</span>}
        <span><strong>{showText(data.title)}<Publication status={data.status} /></strong>
          {note && <span className="row-summary">{note}</span>}</span></span>
      <span className="row-meta"><span>{data.playedAt ?? data.year}</span>
        {data.goty && <span>年度游戏</span>}</span>
    </button><div className="actions row-actions"><RowDraft entry={entry} /><RowDelete entry={entry} title={showText(data.title) || '未命名游戏'} /></div></div>;
  };
  return <>
    <Header title={site ? <InlineCopy initial={site} field="gamesTitle" fallback="游戏记录" label="修改游戏页标题" /> : '游戏记录'} actions={<Button primary onClick={() => setEdit(newGame(Math.max(-1, ...(entries ?? []).map(item => item.data.order)) + 1))}>新增游戏</Button>} />
    <div className="split list-bar"><Select label="按年份筛选" value={year} onChange={setYear}
      options={[[ 'all', '全部年份'], ...years.map(value => [String(value), String(value)] as const)]} />
      {entries && <span className="meta">{games.length} 部</span>}</div>
    <div className="content-rows game-rows">{[...groups].map(([group, items]) => items.length > 1
      ? <SortableList key={group} items={items} identify={item => item.key} onChange={reorder} render={renderGame} />
      : renderGame(items[0], 0))}</div>
    {!!entries?.length && !games.length && <p className="empty">没有匹配的游戏</p>}
    {edit && <GameEditor key={edit.key} initial={edit} close={() => setEdit(undefined)} />}
  </>;
}
