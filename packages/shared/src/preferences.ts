import { z } from 'zod';

export const preferencePartitions = ['视觉审美', '写作口吻', '翻译', '禁忌'] as const;
export const preferencePartitionSchema = z.enum(preferencePartitions);
export type PreferencePartition = z.infer<typeof preferencePartitionSchema>;

export const PREFERENCE_SOFT_LINES = 48;
export const PREFERENCE_SOFT_CHARS = 3200;
export const PREFERENCE_HARD_LINES = 60;
export const PREFERENCE_HARD_CHARS = 4000;

export interface PreferenceRule {
  partition: PreferencePartition;
  text: string;
}

export interface PreferencesDocument {
  rules: PreferenceRule[];
  raw: string;
  lines: number;
  chars: number;
  nearLimit: boolean;
  overLimit: boolean;
  injectionPaused: boolean;
  invalidReason?: string;
}

export interface PreferencePlan {
  action: 'noop' | 'add' | 'merge' | 'replace' | 'scope-split' | 'paused' | 'limit';
  partition: PreferencePartition;
  rules: PreferenceRule[];
  before?: string;
  after?: string;
  compressed?: Array<{ partition: PreferencePartition; before: [string, string]; after: string }>;
  reason?: string;
}

export const unicodeLength = (text: string) => Array.from(text).length;

export function lineCount(text: string) {
  const normalized = text.replace(/\r\n?/g, '\n');
  if (!normalized) return 0;
  return (normalized.endsWith('\n') ? normalized.slice(0, -1) : normalized).split('\n').length;
}

const cleanRuleText = (text: string) => text.replace(/\r?\n+/g, ' ').replace(/^\s*[-*+]\s+/, '').trim();

export function formatPreferences(rules: readonly PreferenceRule[]) {
  if (!rules.length) return '';
  const sections = preferencePartitions.map(partition => {
    const items = rules.filter(rule => rule.partition === partition).map(rule => `- ${cleanRuleText(rule.text)}`);
    return items.length ? `## ${partition}\n${items.join('\n')}` : `## ${partition}`;
  });
  return `${sections.join('\n\n')}\n`;
}

export function parsePreferences(raw: string): PreferencesDocument {
  const normalized = raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const lines = lineCount(normalized);
  const chars = unicodeLength(normalized);
  const overLimit = lines > PREFERENCE_HARD_LINES || chars > PREFERENCE_HARD_CHARS;
  const nearLimit = lines >= PREFERENCE_SOFT_LINES || chars >= PREFERENCE_SOFT_CHARS;
  const rules: PreferenceRule[] = [];
  let current: PreferencePartition | undefined;
  let invalidReason: string | undefined;

  for (const rawLine of normalized.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('## ')) {
      const heading = line.slice(3).trim();
      if ((preferencePartitions as readonly string[]).includes(heading)) current = heading as PreferencePartition;
      else {
        current = undefined;
        invalidReason ??= `存在未识别分组「${heading}」`;
      }
      continue;
    }
    if (line.startsWith('#')) {
      invalidReason ??= '存在不支持的标题层级';
      continue;
    }
    if (!current) {
      invalidReason ??= '存在未归入分区的偏好行';
      continue;
    }
    const text = cleanRuleText(line);
    if (text) rules.push({ partition: current, text });
  }

  return {
    rules,
    raw: normalized,
    lines,
    chars,
    nearLimit,
    overLimit,
    injectionPaused: overLimit,
    ...(invalidReason ? { invalidReason } : {}),
  };
}

const knownScopes: Array<[string, RegExp]> = [
  ['首页', /^首页|greeting|tagline|hero/i],
  ['文章正文', /^正文|文章正文|长文|正文区/],
  ['文章标题', /^标题|文章标题|副标题/],
  ['摘要', /^摘要|简介|description/i],
  ['深色模式', /^深色模式|暗色|dark/i],
  ['浅色模式', /^浅色模式|亮色|light/i],
  ['英文翻译', /^英文翻译|英译|翻译.*英文|首页标语/],
  ['专有名词', /^专有名词|术语|技术词|人名/],
  ['代码与链接', /^代码|链接|URL|Markdown/i],
  ['全站', /^全站|全局|所有页面|站点/],
];

const negativeCue = /不要|禁止|避免|少用|禁用|去掉|删除|不加|不写|不用|不得|别用|不可|切忌|绝不|无|零/;
const positiveCue = /使用|采用|多用|保留|保持|坚持|偏爱|优先|允许|加上|开启|直译|意译/;
const negatedVerbCue = /(?:不要|禁止|避免|不得|切忌|绝不|别|勿|无需|不再|不|少)\s*(?:使用|采用|保留|保持|加上|开启|启用|写)/;
const numeralPattern = /[零一二两三四五六七八九十百千\d]+/g;
const boundedNumeralPattern = /(?:最多|不超过|至多|至少|少于|超过|控制在|大于|小于)\s*[零一二两三四五六七八九十百千\d]+|[零一二两三四五六七八九十百千\d]+\s*(?:句|字|行|段|篇|天|分钟|秒|小时|px|rem|%)/;
const opposingPairs: Array<[RegExp, RegExp]> = [
  [/保留|不译|原文|不翻/, /全部.*译|全译|音译|改译|全都翻译|一律翻译/],
  [/直译/, /意译/],
  [/口语|轻松|随性/, /书面|克制|严肃|正式/],
  [/简洁|简短|精简|克制/, /详尽|展开|长句|华丽|抒情/],
  [/大号|宽松|留白/, /紧凑|小号|密集/],
  [/加冒号|使用冒号|带冒号|副标题/, /不加冒号|不用冒号|禁用冒号|无副标题/],
  [/圆角/, /直角|零圆角/],
  [/高对比/, /低对比|柔和对比/],
];

function extractScope(text: string, explicit?: string): { scope: string; body: string } {
  const prefix = /^([^：:]{2,12})[：:]\s*(.+)$/.exec(text);
  if (prefix) return { scope: explicit?.trim() || prefix[1].trim(), body: prefix[2].trim() };
  if (explicit?.trim()) return { scope: explicit.trim(), body: text };
  for (const [scope, pattern] of knownScopes) {
    if (pattern.test(text)) return { scope, body: text };
  }
  return { scope: '全局', body: text };
}

function tokens(text: string) {
  const stripped = text.replace(/^(全局|全站|首页|文章正文|文章标题|摘要|深色模式|浅色模式|英文翻译|专有名词|代码与链接)[：:]\s*/, '')
    .replace(/不要|禁止|避免|少用|禁用|去掉|删除|不加|不写|不用|不得|别用|不可|使用|采用|多用|保留|保持|坚持|偏爱|优先|允许|的|与|和|了|中|里|请|要|可/g, ' ')
    .toLowerCase();
  const out = new Set<string>();
  for (const word of stripped.match(/[a-z0-9]+/g) ?? []) out.add(word);
  for (const run of stripped.match(/[\u4e00-\u9fff]+/g) ?? []) {
    if (run.length === 1) out.add(run);
    for (let i = 0; i < run.length - 1; i++) out.add(run.slice(i, i + 2));
  }
  return out;
}

function jaccard(a: Set<string>, b: Set<string>) {
  if (!a.size || !b.size) return 0;
  let shared = 0;
  for (const item of a) if (b.has(item)) shared++;
  return shared / (a.size + b.size - shared);
}

function stance(text: string): -1 | 0 | 1 {
  const neg = negativeCue.exec(text);
  const pos = positiveCue.exec(text);
  if (neg && (!pos || negatedVerbCue.test(text) || neg.index < pos.index)) return -1;
  if (pos) return 1;
  return 0;
}

function quantifiedTemplate(text: string) {
  const values: string[] = [];
  if (!boundedNumeralPattern.test(text)) return { skeleton: '', values };
  const skeleton = text
    .replace(/^(全局|全站|首页|文章正文|文章标题|摘要|深色模式|浅色模式|英文翻译|专有名词|代码与链接)[：:]\s*/, '')
    .replace(numeralPattern, match => { values.push(match); return '\0'; })
    .replace(/\s+/g, '');
  return { skeleton, values };
}

function isConflicting(a: string, b: string, similarity: number) {
  for (const [left, right] of opposingPairs) {
    if ((left.test(a) && right.test(b)) || (right.test(a) && left.test(b))) return true;
  }
  const qa = quantifiedTemplate(a);
  const qb = quantifiedTemplate(b);
  if (qa.values.length && qa.skeleton === qb.skeleton && qa.values.join('\0') !== qb.values.join('\0')) return true;
  const sa = stance(a);
  const sb = stance(b);
  return sa !== 0 && sb !== 0 && sa !== sb && similarity >= 0.2;
}

function mergeTwoTexts(existing: string, incoming: string) {
  if (existing === incoming) return existing;
  if (existing.includes(incoming)) return existing;
  if (incoming.includes(existing)) return incoming;
  const parts = new Set(existing.split(/[；;]+/).map(part => part.trim()).filter(Boolean));
  for (const part of incoming.split(/[；;]+/).map(item => item.trim()).filter(Boolean)) parts.add(part);
  return [...parts].join('；');
}

export function planPreferenceChange(raw: string, candidate: { partition: PreferencePartition; text: string; scope?: string }): PreferencePlan {
  const doc = parsePreferences(raw);
  const clean = cleanRuleText(candidate.text);
  if (!clean) throw new Error('偏好规则不能为空');
  if (doc.overLimit) {
    return {
      action: 'paused',
      partition: candidate.partition,
      rules: doc.rules,
      reason: '偏好文件已超过 60 行或 4,000 字符上限，已保留原文件并暂停自动注入，请先在设置中整理后再继续。',
    };
  }

  const nextScope = extractScope(clean, candidate.scope);
  const formattedIncoming = candidate.scope?.trim() && !clean.includes('：') && !clean.includes(':')
    ? `${nextScope.scope}：${nextScope.body}` : clean;
  const nextTokens = tokens(clean);
  const rules = doc.rules.map(rule => ({ ...rule }));

  for (let i = 0; i < rules.length; i++) {
    const rule = rules[i];
    if (rule.partition !== candidate.partition) continue;
    const ruleTokens = tokens(rule.text);
    const similarity = jaccard(ruleTokens, nextTokens);
    const conflict = isConflicting(rule.text, clean, similarity);
    const existingScope = extractScope(rule.text);
    const sameScope = existingScope.scope === nextScope.scope;

    if (rule.text === formattedIncoming) {
      return { action: 'noop', partition: candidate.partition, rules, after: formattedIncoming };
    }

    if (!conflict && (similarity >= 0.45 || rule.text.includes(nextScope.body) || nextScope.body.includes(existingScope.body))) {
      const merged = mergeTwoTexts(rule.text, formattedIncoming);
      if (merged === rule.text) return { action: 'noop', partition: candidate.partition, rules, after: rule.text };
      rules[i] = { partition: candidate.partition, text: merged };
      if (unicodeLength(formatPreferences(rules)) > PREFERENCE_HARD_CHARS || lineCount(formatPreferences(rules)) > PREFERENCE_HARD_LINES) {
        return { action: 'limit', partition: candidate.partition, rules: doc.rules, reason: '偏好文件已达 60 行或 4,000 字符上限，请先合并或删除旧规则。' };
      }
      return { action: 'merge', partition: candidate.partition, rules, before: rule.text, after: merged };
    }

    if (conflict) {
      if (sameScope) {
        rules[i] = { partition: candidate.partition, text: formattedIncoming };
        if (unicodeLength(formatPreferences(rules)) > PREFERENCE_HARD_CHARS || lineCount(formatPreferences(rules)) > PREFERENCE_HARD_LINES) {
          return { action: 'limit', partition: candidate.partition, rules: doc.rules, reason: '偏好文件已达 60 行或 4,000 字符上限，请先合并或删除旧规则。' };
        }
        return { action: 'replace', partition: candidate.partition, rules, before: rule.text, after: formattedIncoming };
      }
      const qualifiedExisting = existingScope.scope === '全局' && !rule.text.includes('：') ? rule.text : (rule.text.startsWith(`${existingScope.scope}：`) ? rule.text : `${existingScope.scope}：${existingScope.body}`);
      const qualifiedNext = formattedIncoming.startsWith(`${nextScope.scope}：`) ? formattedIncoming : `${nextScope.scope}：${nextScope.body}`;
      rules[i] = { partition: candidate.partition, text: qualifiedExisting };
      rules.push({ partition: candidate.partition, text: qualifiedNext });
      if (lineCount(formatPreferences(rules)) > PREFERENCE_HARD_LINES || unicodeLength(formatPreferences(rules)) > PREFERENCE_HARD_CHARS) {
        return { action: 'limit', partition: candidate.partition, rules: doc.rules, reason: '偏好文件已达 60 行或 4,000 字符上限，请先合并或删除旧规则。' };
      }
      return { action: 'scope-split', partition: candidate.partition, rules, before: rule.text, after: qualifiedNext };
    }
  }

  const compressed: NonNullable<PreferencePlan['compressed']> = [];
  let candidateList = [...rules, { partition: candidate.partition, text: formattedIncoming }];
  let serialized = formatPreferences(candidateList);

  const needsSoftCompress = doc.nearLimit || lineCount(serialized) >= PREFERENCE_SOFT_LINES || unicodeLength(serialized) >= PREFERENCE_SOFT_CHARS;
  if (needsSoftCompress) {
    const work = [...rules];
    let changed = true;
    while (changed && (lineCount(formatPreferences([...work, { partition: candidate.partition, text: formattedIncoming }])) >= PREFERENCE_SOFT_LINES
      || unicodeLength(formatPreferences([...work, { partition: candidate.partition, text: formattedIncoming }])) >= PREFERENCE_SOFT_CHARS)) {
      changed = false;
      let bestPair: [number, number, number] | undefined;
      for (let i = 0; i < work.length; i++) {
        for (let j = i + 1; j < work.length; j++) {
          if (work[i].partition !== work[j].partition) continue;
          if (isConflicting(work[i].text, work[j].text, jaccard(tokens(work[i].text), tokens(work[j].text)))) continue;
          const score = jaccard(tokens(work[i].text), tokens(work[j].text));
          if (score >= 0.25 && (!bestPair || score > bestPair[2])) bestPair = [i, j, score];
        }
      }
      if (bestPair) {
        const [i, j] = bestPair;
        const merged = mergeTwoTexts(work[i].text, work[j].text);
        compressed.push({ partition: work[i].partition, before: [work[i].text, work[j].text], after: merged });
        work[i] = { partition: work[i].partition, text: merged };
        work.splice(j, 1);
        changed = true;
      }
    }
    candidateList = [...work, { partition: candidate.partition, text: formattedIncoming }];
    serialized = formatPreferences(candidateList);
  }

  if (lineCount(serialized) > PREFERENCE_HARD_LINES || unicodeLength(serialized) > PREFERENCE_HARD_CHARS) {
    return {
      action: 'limit',
      partition: candidate.partition,
      rules: doc.rules,
      reason: '偏好文件已达 60 行或 4,000 字符上限，请先合并或删除旧规则。',
    };
  }

  return {
    action: 'add',
    partition: candidate.partition,
    rules: candidateList,
    after: formattedIncoming,
    ...(compressed.length ? { compressed } : {}),
  };
}
