import { relative, sep } from 'node:path';
import { z } from 'zod';
import { ContentValidationError } from '@cairn/shared';

const fieldNames: Record<string, string> = {
  name: '站点名称', url: '网址', bilingual: '英文版开关', showReadTime: '阅读时间开关',
  author: '作者署名', greeting: '首屏问候', description: '简介',
  copy: '页面文案', homeRecentWriting: '最近文章标题', homeRecentGames: '近期游戏标题',
  homeFeaturedAlbums: '精选影集标题', gamesTitle: '游戏页标题',
  hero: '昼夜主图', heroAlt: '主图替代文字', alt: '替代文字', size: '主图尺寸',
  copyright: '页脚年份', startYear: '起始年份',
  home: '首页组合', blocks: '首页区块', limit: '展示数量',
  sections: '栏目设置', navPosition: '导航位置',
  email: '联系邮箱', title: '标题', subtitle: '副标题', note: '短评', gotyQuote: '年度寄语', label: '名称', text: '正文', body: '正文',
  slug: '自定义链接', category: '分类', articleCategories: '文章分类', albumCategories: '影集分类', date: '日期', year: '年份',
  whispers: '耳语', social: '社交外链', footer: '页脚链接', icon: '平台', id: '条目标识', keys: '要发布的内容',
  websiteId: 'Umami 网站标识', scriptUrl: '统计脚本地址', umamiToken: 'Umami 访问令牌', mode: '统计模式',
  server: 'Artalk 服务地址', site: '站点标识', worker: '站点标识', baseUrl: '服务地址', token: '访问令牌', tag: '导入标签',
  publicBaseUrl: '公开媒体域名', accountId: '账户标识', bucket: '存储桶', accessKeyId: '访问密钥标识', secretAccessKey: '访问密钥',
  apiKey: '翻译密钥', model: '模型名称', directory: '数据目录', obsidianDirectory: 'Obsidian 仓库目录',
  mediaId: '媒体', coverMediaId: '封面', avatarMediaId: '头像', heroMediaId: '主视觉', posterMediaId: '视频封面',
  featured: '首页精选', status: '发布状态', order: '排序', file: '媒体文件', width: '宽度', height: '高度', duration: '时长',
};

const indexedItemLabels: Record<string, string> = {
  social: '条社交外链',
  footer: '条页脚链接',
  whispers: '条耳语',
  blocks: '个首页区块',
};

function rowPrefix(path: PropertyKey[], source: string) {
  for (let i = 0; i < path.length; i++) {
    const segment = path[i];
    if (typeof segment !== 'number') continue;
    const prev = i > 0 ? path[i - 1] : undefined;
    if (typeof prev === 'string' && Object.hasOwn(indexedItemLabels, prev)) {
      return `第 ${segment + 1} ${indexedItemLabels[prev]}`;
    }
    if (i === 0 && /(?:^|\/)now\.json$/.test(source)) {
      return `第 ${segment + 1} 条近况`;
    }
  }
  return '';
}

export function validationMessage(error: unknown, directory: string) {
  const cause = error instanceof Error ? error.cause : undefined;
  const validation = error instanceof z.ZodError ? error : cause instanceof z.ZodError ? cause : undefined;
  if (!validation) return;
  const source = error instanceof ContentValidationError ? relative(directory, error.source).split(sep).join('/') : '';
  function translate(issue: z.core.$ZodIssue, parent: PropertyKey[] = []): string[] {
    const path = [...parent, ...issue.path];
    if (issue.code === 'invalid_union' && issue.errors.some(errors => errors.length)) {
      const choices = issue.errors.filter(errors => errors.length);
      const closest = choices.find(errors => !errors.some(item => item.path.at(-1) === 'status')) ?? choices[0];
      return closest.flatMap(item => translate(item, path));
    }
    const field = path.findLast(key => typeof key === 'string' && Object.hasOwn(fieldNames, key));
    const name = typeof field === 'string' ? fieldNames[field] : '内容';
    const prefix = rowPrefix(path, source);
    const wrap = (text: string) => prefix && !text.startsWith(prefix) ? `${prefix}：${text}` : text;
    if (issue.code === 'custom') {
      if (issue.message === 'At least one translation is required') {
        return [wrap(name === '内容' ? '请填写正文' : `请填写${name}`)];
      }
      if (issue.message === 'Category identifiers must be unique') return [wrap(`${name}有重复条目`)];
      if (field === 'slug') return [wrap('这个自定义链接已保留，请换一个')];
      if (path.at(-1) === 'moerise') return ['请填写 Moerise 服务地址和令牌'];
    }
    if (issue.code === 'invalid_format') {
      if (issue.format === 'url') return [wrap(`请输入完整的${name}，以 http:// 或 https:// 开头`)];
      if (issue.format === 'email') return [wrap('请输入有效的邮箱地址')];
      if (issue.format === 'date') return [wrap('请选择有效的日期')];
      if (field === 'slug') return [wrap('自定义链接请使用小写字母、数字和连字符')];
      if (field === 'worker') return [wrap('站点标识只能包含小写英文字母、数字和横杠 -')];
      return [wrap(`请检查${name}的格式`)];
    }
    if (issue.code === 'too_small') return [wrap(issue.origin === 'array' ? `请至少选择或填写 ${issue.minimum} 项${name}`
      : issue.origin === 'number' ? `${name}不能小于 ${issue.minimum}` : `请填写${name}`)];
    if (issue.code === 'too_big') return [wrap(`${name}超出允许范围`)];
    if (issue.code === 'invalid_type' && issue.expected === 'string') return [wrap(`请填写${name}`)];
    return [wrap(`请检查${name}`)];
  }
  return [...new Set(validation.issues.flatMap(issue => translate(issue)))].map(message => source ? `${source}：${message}` : message).join('\n');
}
