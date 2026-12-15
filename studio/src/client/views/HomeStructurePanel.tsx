import { ArrowDown, ArrowUp } from 'lucide-react';
import { homeContentBlocks, sectionVisibility } from '@cairn/shared/schemas';
import type { resolveHomeConfig } from '@cairn/shared/schemas';
import type { HomeContentBlock, Locale, Section, Site } from '@cairn/shared';
import type { StudioToCanvasMessage } from '@cairn/shared/frame-messages';
import type { Entry } from '../../contracts.ts';
import { Button, Check, Localized, TextField } from '../components/ui.tsx';
import { SortableList } from '../components/SortableList.tsx';
import { homeCopy } from './home-helpers.ts';
import type { HomeConfigPatch } from './home-helpers.ts';

const allSections: readonly [Section, string, string][] = [
  ['writing', '文章', 'Writing'],
  ['games', '游戏', 'Games'],
  ['gallery', '相册', 'Gallery'],
  ['notes', '动态', 'Notes'],
  ['projects', '项目', 'Projects'],
  ['about', '关于', 'About'],
];

const contentBlockNames: Record<HomeContentBlock, string> = { writing: '文章', games: '游戏', gallery: '影集' };
const defaultBlockLimits: Record<HomeContentBlock, number> = { writing: 5, games: 4, gallery: 2 };

export function HomeStructurePanel({ hidden, data, update, setSiteEntry, isHomePage, locale, resolvedHome, updateHomeConfig, postToCanvas }: {
  hidden: boolean;
  data: Site;
  update(value: Partial<Site>): void;
  setSiteEntry(update: (entry: Entry<'site'>) => Entry<'site'>): void;
  isHomePage: boolean;
  locale: Locale;
  resolvedHome: ReturnType<typeof resolveHomeConfig>;
  updateHomeConfig(patch: HomeConfigPatch): void;
  postToCanvas(message: StudioToCanvasMessage): void;
}) {
  const updateSection = (key: Section, change: NonNullable<Site['sections']>[Section]) =>
    setSiteEntry(previous => {
      const nextSections = { ...previous.data.sections, [key]: { ...previous.data.sections?.[key], ...change } };
      const nextSite = { ...previous.data, sections: nextSections };
      postToCanvas({
        type: 'cairn:nav',
        items: allSections.map(([sectionKey, zh, en]) => {
          const vis = sectionVisibility(nextSite, sectionKey);
          const customLabel = nextSections[sectionKey]?.label?.[locale]?.trim();
          return {
            section: sectionKey,
            visibleInHeader: vis.nav && vis.navPosition === 'header',
            label: customLabel || (locale === 'en' ? en : zh),
          };
        }),
      });
      return { ...previous, data: nextSite };
    });

  const moveBlock = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= resolvedHome.blocks.length) return;
    const next = [...resolvedHome.blocks];
    const [moved] = next.splice(index, 1);
    next.splice(target, 0, moved);
    updateHomeConfig({ blocks: next });
  };

  return <section hidden={hidden} className="paper-section form-stack">
    {isHomePage && <div className="form-stack" data-anchor="home">
      <h3>首页版式</h3>
      <Check label="仅展示个人名片" value={resolvedHome.cardOnly} onChange={cardOnly => updateHomeConfig({ cardOnly })} />
      {!resolvedHome.cardOnly && <>
        <Check label="在首页显示近况" value={resolvedHome.showNow} onChange={showNow => updateHomeConfig({ showNow })} />
        <div className="form-stack">
          <h3>首页内容栏目</h3>
          <div className="actions">
            {homeContentBlocks.map(key => <Check key={key} label={contentBlockNames[key]} value={resolvedHome.blocks.some(block => block.key === key)}
              onChange={show => updateHomeConfig({
                blocks: show
                  ? [...resolvedHome.blocks, { key, limit: defaultBlockLimits[key] }]
                  : resolvedHome.blocks.filter(block => block.key !== key),
              })} />)}
          </div>
          {resolvedHome.blocks.length > 0 && <SortableList items={resolvedHome.blocks} identify={block => block.key}
            onChange={blocks => updateHomeConfig({ blocks })}
            render={(block, index, handle) => <div className="actions home-block-row">
              {handle}
              <span className="home-block-name">{contentBlockNames[block.key]}</span>
              <div className="actions">
                <Button type="button" className="icon-button text-button" aria-label={`上移${contentBlockNames[block.key]}`} disabled={index === 0} onClick={() => moveBlock(index, -1)}><ArrowUp size={15} /></Button>
                <Button type="button" className="icon-button text-button" aria-label={`下移${contentBlockNames[block.key]}`} disabled={index === resolvedHome.blocks.length - 1} onClick={() => moveBlock(index, 1)}><ArrowDown size={15} /></Button>
              </div>
              <TextField label={`${contentBlockNames[block.key]}展示数量`} value={block.limit} type="number" min={1} max={20}
                onChange={limit => updateHomeConfig({
                  blocks: resolvedHome.blocks.map(item => item.key === block.key ? { ...item, limit: limit ? Number(limit) : defaultBlockLimits[block.key] } : item),
                })} />
            </div>} />}
        </div>
      </>}
      <div className="home-copy form-stack">
        <h3>首页区块标题</h3>
        {homeCopy.map(([key, zh, en]) => <Localized key={key} label={zh} placeholder={locale === 'en' ? en : zh}
          value={data.copy?.[key]} onChange={value => {
            update({ copy: { ...data.copy, [key]: value } });
            postToCanvas({ type: 'cairn:sync-copy', values: { [key]: value[locale] ?? '' } });
          }} />)}
      </div>
    </div>}

    <div className={isHomePage ? 'inspector-divider form-stack' : 'form-stack'} data-anchor="nav">
      <h3>导航与栏目</h3>
      <div className="structure-nav-list">
        {allSections.map(([key, zh, en]) => {
          const section = data.sections?.[key];
          const vis = sectionVisibility(data, key);
          const movable = key === 'projects' || key === 'about';
          const pos = vis.nav ? vis.navPosition : 'hidden';
          return <div key={key} className="structure-nav-item">
            <div className="split">
              <TextField label={`${zh}栏目名`} hideLabel placeholder={locale === 'en' ? en : zh}
                value={section?.label?.[locale] ?? ''}
                onChange={val => updateSection(key, { label: { ...section?.label, [locale]: val } })} />
              {!movable && <Check label="显示" value={vis.nav} onChange={nav => updateSection(key, { nav })} />}
            </div>
            {movable && <div className="segmented nav-pos-group" role="group" aria-label={`${zh}导航位置`}>
              <button type="button" aria-pressed={pos === 'header'} onClick={() => updateSection(key, { nav: true, navPosition: 'header' })}>顶栏</button>
              <button type="button" aria-pressed={pos === 'footer'} onClick={() => updateSection(key, { nav: true, navPosition: 'footer' })}>页脚</button>
              <button type="button" aria-pressed={pos === 'hidden'} onClick={() => updateSection(key, { nav: false })}>隐藏</button>
            </div>}
          </div>;
        })}
      </div>
    </div>
  </section>;
}
