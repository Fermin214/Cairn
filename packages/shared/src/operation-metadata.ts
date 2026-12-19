import { collections, writingPages } from './sections.ts';

const readExample = { kind: 'site', field: 'description', locale: 'zh' };
const saveExample = { data: { id: 'first-note', text: { zh: '一条动态' }, date: '2026-12-16', status: 'draft' } };
const gamesAddExample = [{ id: 'peak', title: { en: 'PEAK' }, year: 2026, playedAt: '2026-12-16', note: {} }];
const gamesUpdateExample = [{ id: 'peak', changes: { featured: true, note: { zh: '一起爬山。' } } }];

export type Command = { signature: string; constraints: string[]; input?: string; example?: unknown; owner?: true; action?: string };
export const operationTopics = {
  workspace: {
    title: '诊断、初始化、读取状态及校验内容',
    commands: [
      { signature: 'cairn doctor [--dir DIRECTORY] [--video]', constraints: ['只读检查 Node、依赖、站点目录与预览和构建条件。加 --video 检查 FFmpeg。'] },
      { signature: 'cairn init --name NAME [--dir DIRECTORY] [--url URL] [--bilingual]', owner: true, constraints: ['在空目录初始化，已有站点直接打开，选中的目录记入程序目录的 .env。'] },
      { action: 'status', signature: 'cairn status', constraints: ['读取站名、待发布状态和内容问题。'] },
      { action: 'validate', signature: 'cairn validate', constraints: ['校验全站内容、资源引用和主题配置。'] },
    ],
  },
  content: {
    title: '读取和编辑站点、文章、影集与动态',
    commands: [
      { action: 'list', signature: 'cairn list [KIND]', constraints: [`列出指定类别：${collections.join('、')}。`] },
      { action: 'get', signature: 'cairn get KIND [ID]', constraints: [`读取工作稿。单页 ${['site', 'now', ...writingPages, 'appearance'].join('、')} 省略 ID。文章和影集用当前 slug。`] },
      { action: 'read', signature: 'cairn read --target JSON', input: 'target', example: readExample,
        constraints: ['按目标读取指定字段。首页介绍 description 支持加粗、删除线和链接。', '--input 与 --target 等价。'] },
      { action: 'save', signature: 'cairn save KIND [ID] --input JSON', input: 'save',
        example: saveExample,
        constraints: ['data 使用对应的完整内容结构，about 和 projects 用 null。body 保留未提供的语言正文。baseRevision 使用 get 返回的 revision。', '动态 text 支持 Markdown，images 最多 9 张图片或 1 段视频，createdAt 为 ISO 时间戳，纯媒体动态允许 text 为空对象。', '可用类别不含 media，appearance 单独见 appearance 主题。'] },
      { action: 'site-update', signature: 'cairn site update --input JSON', input: 'siteUpdate',
        example: { changes: { greeting: { zh: '你好，我是小林。' }, description: { zh: '**在这里写些东西。**\n[我的文章](/writing/)' } } },
        constraints: ['局部更新站点设置，接受 { changes, baseRevision? } 或扁平字段补丁。双语字段按语言合并，copy 按文案键和语言合并，其他提供的字段整项替换。',
          'null 清空可选字段或单个翻译。baseRevision 可取自 get site。description 按换行分段，支持加粗、删除线和链接。'] },
      { action: 'rename', signature: 'cairn rename articles|gallery ID --input JSON', input: 'rename', example: { slug: 'new-slug' },
        constraints: ['修改 slug 并保留旧网址跳转。'] },
      { action: 'delete', signature: 'cairn delete articles|gallery|games|notes|media ID', constraints: ['删除作品或移除本机媒体，仍被引用时先处理引用。'] },
      { action: 'reorder', signature: 'cairn reorder games|gallery --input JSON', input: 'reorder', example: ['first', 'second'],
        constraints: ['游戏只能在同日或同年未填日期的组内排序。影集传完整 ID 顺序。'] },
    ],
  },
  now: {
    title: '追加首页近况',
    commands: [
      { signature: 'cairn now add TEXT', example: 'cairn now add "最近沉迷 GTA6"', constraints: ['正文存为中文，默认 published。'] },
      { action: 'now-add', signature: 'cairn now add --input JSON', input: 'nowAdd', example: { text: { zh: '最近沉迷 GTA6', en: 'Playing GTA6 lately' } },
        constraints: ['zh 和 en 至少填一种。相同请求返回原条目，显式 ID 已被其他内容占用时返回 409。保留首页开关；结果包含 id、visible 和 preview。'] },
    ],
  },
  games: {
    title: '批量新增或局部更新游戏',
    commands: [
      { action: 'games-add', signature: 'cairn games add --input JSON', input: 'gamesAdd',
        example: gamesAddExample,
        constraints: ['新游戏默认是草稿。游玩日期选填，填写时须与年份一致。note 是可分段的双语感想。', '相同内容重试会跳过，同 ID 不同内容会报冲突。'] },
      { action: 'games-update', signature: 'cairn games update --input JSON', input: 'gamesUpdate',
        example: gamesUpdateExample,
        constraints: ['id 必须存在。省略的字段和语言保持原值。用 null 清空可选字段或单个翻译。baseRevision 可取自 get。', '只修改 playedAt 时同步年份，设为 null 时清空日期并保留年份。', 'coverMediaId 使用图片的媒体 ID，postId 使用文章 ID。按输入顺序逐条返回 saved、skipped、conflict 或 failed。'] },
    ],
  },
  media: {
    title: '导入本机媒体',
    commands: [
      { action: 'import-media', signature: 'cairn import-media FILE', constraints: ['接受绝对路径或已绑定 Obsidian 库内的相对路径。单文件上限 256 MB。'] },
      { signature: 'cairn import-media --input JSON', input: 'mediaBatch', example: [{ path: '附件/封面.jpg' }, '附件/旅途.png'],
        constraints: ['按输入顺序返回来源路径和媒体 ID，已导入的内容会复用。每条独立报告，修正失败项后可单独重试。视频需要 FFmpeg。'] },
    ],
  },
  import: {
    title: '扫描和导入选中的 Markdown 稿件与本地附件',
    commands: [
      { action: 'import', signature: 'cairn import [--source DIRECTORY] [--select JSON] [--input JSON] [--apply] [--draft] [--category ID]',
        input: 'importSelection', example: { rows: [{ path: '文章/旅行.md', category: 'essay', date: '2026-12-16', slug: 'trip' }] },
        constraints: ['--source 可指定本次目录，省略时使用已绑定的库。paths 或 --select 接受相对路径数组，rows 可逐篇覆盖分类、日期和 slug。',
          '确认扫描清单后，请在 --input 的 rows 中保留每行 revision。原稿、附件或目标站点发生变化时，该稿单独报告冲突。',
          '只有 --apply 写入。新文章默认存为草稿，--no-draft 纳入下次发布。扫描列出封面和其他附件的匹配问题。'] },
      { action: 'import-notes', signature: 'cairn import-notes [--source DIRECTORY] [--input JSON] [--apply] [--draft]', input: 'importSelection',
        example: { paths: ['文章/旅行.md'] }, constraints: ['无参数时列出已绑定库中的笔记。有选择时沿用 import 的选稿规则。'] },
    ],
  },
  appearance: {
    title: '读取或修改主题',
    commands: [
      { signature: 'cairn get appearance', constraints: ['读取主题配置和自定义 CSS。'] },
      { signature: 'cairn save appearance --input JSON', input: 'appearance', example: { colors: null },
        constraints: ['省略分组保持原值。null 恢复该主题分组默认值，css 传空字符串清空样式。'] },
    ],
  },
  preview: {
    title: '本机预览和作者分享的页面选区',
    commands: [
      { action: 'preview', signature: 'cairn preview [--route PATH] [--refresh|--stop] [--session ID]',
        constraints: ['同时启动本机公开站预览和工作台，按需构建前端，返回预览 url 和工作台 studioUrl。',
          '缺省会话为 local。--stop 只清理当前会话，可能保留正被其他会话使用的工作台。'] },
      { action: 'selection', signature: 'cairn selection [--clear] [--session ID]', constraints: ['读取作者主动分享给当前会话的选区。'] },
    ],
  },
  preferences: {
    title: '本机私有写作偏好',
    commands: [
      { action: 'preferences', signature: 'cairn preferences [get]', constraints: ['读取当前偏好。'] },
      { signature: 'cairn preferences save --input JSON', input: 'preferences', example: { raw: '' },
        constraints: ['保存整份 Markdown 文本，空字符串清空。'] },
    ],
  },
  publish: {
    title: '发布清单、Cloudflare 授权与作者确认',
    commands: [
      { action: 'publish-plan', signature: 'cairn publish plan [--input JSON] [--full]', input: 'publishTarget',
        example: { accountId: '0123456789abcdef0123456789abcdef', worker: 'cairn' },
        constraints: ['离线读取本地清单，可指定 accountId 和 worker。默认压缩普通变化并保留所有异常。加 --full 查询全部。'] },
      { signature: 'cairn publish login [--device]', owner: true, constraints: ['在交互终端完成 Cloudflare 授权。'] },
      { signature: 'cairn publish run [--input JSON] [--worker NAME] [--account NAME]', input: 'publishTarget', owner: true,
        constraints: ['发布必须由作者在交互终端完成确认。使用 --input - 时从管道读取 JSON，从交互终端读取确认。'] },
    ],
  },
} satisfies Record<string, { title: string; commands: Command[] }>;
export const operationAliases = {
  doctor: 'workspace', init: 'workspace', status: 'workspace', validate: 'workspace',
  list: 'content', get: 'content', read: 'content', save: 'content', rename: 'content', delete: 'content', reorder: 'content',
  articles: 'content', gallery: 'content', notes: 'content', site: 'content', selection: 'preview',
  'import-notes': 'import', 'import-media': 'media', 'publish-plan': 'publish',
} as const;

export const describeMetadata = {
  signature: 'cairn describe [topic|--all]', options: ['--dir DIRECTORY', '--json'],
  input: 'JSON 参数接受内联 JSON、@UTF-8 文件或 -（stdin）。文件路径相对于调用目录。',
};

export const toolActions = {
  status: { args: {} },
  describe: { args: { topic: 'games' }, summary: '按主题查询 Cairn 命令签名、JSON 字段格式、示例和约束。省略 topic 查询主题，传 all: true 读取全部契约。' },
  validate: { args: {} },
  list: { args: { kind: 'articles' } },
  get: { args: { kind: 'articles', id: 'hello-world' } },
  read: { args: { target: readExample } },
  save: { args: { kind: 'notes', id: saveExample.data.id, ...saveExample },
    summary: '保存外观时用 kind: appearance，直接传 colors、density、customCss 或 css。' },
  rename: { args: { kind: 'articles', id: 'old-slug', slug: 'new-slug' } },
  delete: { args: { kind: 'notes', id: 'first-note' } },
  reorder: { args: { kind: 'games', ids: ['first-game', 'second-game'] } },
  'now-add': { args: { text: { zh: '刚写完一篇旅行笔记' } } },
  'site-update': { args: { changes: { description: { zh: '**写点日常。**' } } } },
  'games-add': { args: { rows: gamesAddExample } },
  'games-update': { args: { rows: gamesUpdateExample } },
  'import-media': { args: { paths: ['附件/封面.jpg'] }, summary: 'path 为单文件，paths 为批量路径。' },
  import: { args: { source: 'C:\\稿件', paths: ['旅行.md'] }, summary: '用 source 指定本次稿件目录，传 apply: true 才写入。可加 category 和 draft。' },
  'import-notes': { args: { paths: ['文章/旅行.md'] }, summary: '写入须传 apply: true，保留扫描返回的 revision，rows 可覆盖 category、date 和 slug。' },
  'publish-plan': { args: {}, summary: '传 full: true 查看全部明细。' },
  preview: { args: { route: 'en/writing/hello-world', refresh: true }, summary: '打开或刷新本机预览。' },
  selection: { args: {}, summary: '可传 clear 清除。' },
  preferences: { args: { subaction: 'get' }, summary: '传 subaction: save 和完整 raw 可保存偏好。' },
} satisfies Record<string, { args: object; summary?: string }>;
