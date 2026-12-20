import { useState } from 'react';
import { ArrowDown, ArrowUp } from 'lucide-react';
import { sectionVisibility } from '@cairn/shared/schemas';
import { homeContentBlocks, SECTIONS } from '@cairn/shared/sections';
import type { resolveHomeConfig } from '@cairn/shared/schemas';
import type { HomeContentBlock, Locale, Section, Site } from '@cairn/shared';
import type { Entry } from '../../contracts.ts';
import { Button, Check, Localized, Modal, TextField } from '../components/ui.tsx';
import { SortableList } from '../components/SortableList.tsx';
import { homeCopy } from './home-helpers.ts';

const contentBlockName = (key: HomeContentBlock) => key === 'gallery' ? '影集' : SECTIONS[key].defaultLabels.zh;

export function HomeStructurePanel({ hidden, data, update, setSiteEntry, isHomePage, sectionContext, locale, resolvedHome, updateHomeConfig }: {
  hidden: boolean;
  data: Site;
  update(value: Partial<Site>): void;
  setSiteEntry(update: (entry: Entry<'site'>) => Entry<'site'>): void;
  isHomePage: boolean;
  sectionContext?: Section;
  locale: Locale;
  resolvedHome: ReturnType<typeof resolveHomeConfig>;
  updateHomeConfig(blocks: ReturnType<typeof resolveHomeConfig>['blocks']): void;
}) {
  const [stopping, setStopping] = useState<Section>();
  const updateSection = (key: Section, change: Partial<NonNullable<NonNullable<Site['sections']>[Section]>>) =>
    setSiteEntry(previous => ({
      ...previous,
      data: { ...previous.data, sections: { ...previous.data.sections, [key]: { enabled: true, ...previous.data.sections?.[key], ...change } } },
    }));

  const moveBlock = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= resolvedHome.blocks.length) return;
    const next = [...resolvedHome.blocks];
    const [moved] = next.splice(index, 1);
    next.splice(target, 0, moved);
    updateHomeConfig(next);
  };

  return <section hidden={hidden} className="paper-section form-stack">
    {sectionContext && <div className="form-stack" data-anchor="section-title">
      <h3>页面标题</h3>
      <Localized label="页面标题" placeholder={locale === 'en' ? SECTIONS[sectionContext].defaultLabels.en : SECTIONS[sectionContext].defaultLabels.zh}
        value={data.sections?.[sectionContext]?.title} onChange={value => updateSection(sectionContext, { title: value })} />
    </div>}
    {isHomePage && <div className="form-stack" data-anchor="home">
        <div className="form-stack">
          <h3>首页内容栏目</h3>
          <div className="actions">
            {homeContentBlocks.map(key => <Check key={key} label={contentBlockName(key)} value={resolvedHome.blocks.some(block => block.key === key)}
              onChange={show => updateHomeConfig(show
                  ? [...resolvedHome.blocks, { key, limit: SECTIONS[key].defaultHomeLimit }]
                  : resolvedHome.blocks.filter(block => block.key !== key),
              )} />)}
          </div>
          {resolvedHome.blocks.length > 0 && <SortableList items={resolvedHome.blocks} identify={block => block.key}
            onChange={updateHomeConfig}
            render={(block, index, handle) => <div className="actions home-block-row">
              {handle}
              <span className="home-block-name">{contentBlockName(block.key)}</span>
              <div className="actions">
                <Button type="button" className="icon-button text-button" aria-label={`上移${contentBlockName(block.key)}`} disabled={index === 0} onClick={() => moveBlock(index, -1)}><ArrowUp size={15} /></Button>
                <Button type="button" className="icon-button text-button" aria-label={`下移${contentBlockName(block.key)}`} disabled={index === resolvedHome.blocks.length - 1} onClick={() => moveBlock(index, 1)}><ArrowDown size={15} /></Button>
              </div>
              <TextField label={`${contentBlockName(block.key)}展示数量`} value={block.limit} type="number" min={1} max={20}
                onChange={limit => updateHomeConfig(resolvedHome.blocks.map(item =>
                  item.key === block.key ? { ...item, limit: limit ? Number(limit) : SECTIONS[block.key].defaultHomeLimit } : item,
                ))} />
            </div>} />}
        </div>
      <div className="home-copy form-stack">
        <h3>首页区块标题</h3>
        {homeCopy.map(([key, zh, en]) => <Localized key={key} label={zh} placeholder={locale === 'en' ? en : zh}
          value={data.copy?.[key]} onChange={value => update({ copy: { ...data.copy, [key]: value } })} />)}
      </div>
    </div>}

    <div className={isHomePage ? 'inspector-divider form-stack' : 'form-stack'} data-anchor="nav">
      <h3>导航与栏目</h3>
      <div className="structure-nav-list">
        {Object.values(SECTIONS).map(({ key, defaultLabels: { zh, en }, movable }) => {
          const section = data.sections?.[key];
          const vis = sectionVisibility(data, key);
          const pos = vis.enabled ? vis.navPosition : 'disabled';
          return <div key={key} className="structure-nav-item">
            <div className="split">
              <TextField label={`${zh}栏目名`} hideLabel placeholder={locale === 'en' ? en : zh}
                value={section?.label?.[locale] ?? ''}
                onChange={val => updateSection(key, { label: { ...section?.label, [locale]: val } })} />
              {!movable && <Check label="启用" value={vis.enabled}
                onChange={enabled => enabled ? updateSection(key, { enabled: true }) : setStopping(key)} />}
            </div>
            {movable && <div className="segmented nav-pos-group" role="group" aria-label={`${zh}导航位置`}>
              <button type="button" aria-pressed={pos === 'header'} onClick={() => updateSection(key, { enabled: true, navPosition: 'header' })}>顶栏</button>
              <button type="button" aria-pressed={pos === 'footer'} onClick={() => updateSection(key, { enabled: true, navPosition: 'footer' })}>页脚</button>
              <button type="button" aria-pressed={pos === 'disabled'} onClick={() => { if (vis.enabled) setStopping(key); }}>停用</button>
            </div>}
          </div>;
        })}
      </div>
    </div>
    {stopping && <Modal title={`停用${SECTIONS[stopping].defaultLabels.zh}`} close={() => setStopping(undefined)}>
      <p>发布后，栏目与详情的原网址将无法访问。稿件仍保存在本机。</p>
      <div className="actions modal-actions">
        <Button autoFocus onClick={() => setStopping(undefined)}>取消</Button>
        <Button primary onClick={() => { updateSection(stopping, { enabled: false }); setStopping(undefined); }}>停用</Button>
      </div>
    </Modal>}
  </section>;
}
