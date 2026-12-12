import { relative, sep } from 'node:path';
import { z } from 'zod';
import { ContentValidationError } from '@cairn/shared';

const fieldNames: Record<string, string> = {
  name: '站点名称', url: '网址', bilingual: '英文版开关', showReadTime: '阅读时间开关', greeting: '首屏问候', description: '简介',
  email: '联系邮箱', title: '标题', subtitle: '副标题', note: '短评', gotyQuote: '年度寄语', label: '名称', text: '正文', body: '正文',
  slug: '自定义链接', category: '分类', articleCategories: '文章分类', albumCategories: '影集分类', date: '日期', year: '年份',
  whispers: '耳语', social: '社交外链', footer: '页脚链接', icon: '平台', id: '条目标识', keys: '要发布的内容',
  websiteId: 'Umami 网站标识', scriptUrl: '统计脚本地址', umamiToken: 'Umami 访问令牌', mode: '统计模式',
  server: 'Artalk 服务地址', site: '站点标识', baseUrl: '服务地址', token: '访问令牌', tag: '导入标签',
  publicBaseUrl: '公开媒体域名', accountId: '账户标识', bucket: '存储桶', accessKeyId: '访问密钥标识', secretAccessKey: '访问密钥',
  apiKey: '翻译密钥', model: '模型名称', directory: '数据目录', obsidianDirectory: 'Obsidian 仓库目录',
  mediaId: '媒体', coverMediaId: '封面', avatarMediaId: '头像', heroMediaId: '主视觉', posterMediaId: '视频封面',
  featured: '首页精选', status: '发布状态', order: '排序', file: '媒体文件', width: '宽度', height: '高度', duration: '时长',
};

export function validationMessage(error: unknown, directory: string) {
  const cause = error instanceof Error ? error.cause : undefined;
  const validation = error instanceof z.ZodError ? error : cause instanceof z.ZodError ? cause : undefined;
  if (!validation) return;
  function translate(issue: z.core.$ZodIssue, parent: PropertyKey[] = []): string[] {
    const path = [...parent, ...issue.path];
    if (issue.code === 'invalid_union' && issue.errors.some(errors => errors.length)) {
      const choices = issue.errors.filter(errors => errors.length);
      const closest = choices.find(errors => !errors.some(item => item.path.at(-1) === 'status')) ?? choices[0];
      return closest.flatMap(item => translate(item, path));
    }
    const field = path.findLast(key => typeof key === 'string' && Object.hasOwn(fieldNames, key));
    const name = typeof field === 'string' ? fieldNames[field] : '内容';
    if (issue.code === 'custom') {
      if (issue.message === 'At least one translation is required') return [name === '内容' ? '请填写正文' : `请填写${name}`];
      if (issue.message === 'Category identifiers must be unique') return [`${name}有重复条目`];
      if (field === 'slug') return ['这个自定义链接已保留，请换一个'];
      if (path.at(-1) === 'moerise') return ['请填写 Moerise 服务地址和令牌'];
    }
    if (issue.code === 'invalid_format') {
      if (issue.format === 'url') return [`请输入完整的${name}，以 http:// 或 https:// 开头`];
      if (issue.format === 'email') return ['请输入有效的邮箱地址'];
      if (issue.format === 'date') return ['请选择有效的日期'];
      if (field === 'slug') return ['自定义链接请使用小写字母、数字和连字符'];
      return [`请检查${name}的格式`];
    }
    if (issue.code === 'too_small') return [issue.origin === 'array' ? `请至少选择或填写 ${issue.minimum} 项${name}`
      : issue.origin === 'number' ? `${name}不能小于 ${issue.minimum}` : `请填写${name}`];
    if (issue.code === 'too_big') return [`${name}超出允许范围`];
    if (issue.code === 'invalid_type' && issue.expected === 'string') return [`请填写${name}`];
    return [`请检查${name}`];
  }
  const source = error instanceof ContentValidationError ? relative(directory, error.source).split(sep).join('/') : '';
  return [...new Set(validation.issues.flatMap(issue => translate(issue)))].map(message => source ? `${source}：${message}` : message).join('\n');
}
