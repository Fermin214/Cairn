import { existsSync, rmSync } from 'node:fs';
import { z } from 'zod';
import {
  formatPreferences, parsePreferences, planPreferenceChange, PREFERENCE_HARD_CHARS, PREFERENCE_HARD_LINES,
  preferencePartitionSchema, unicodeLength, lineCount,
} from '@cairn/shared';
import type { PreferencePartition, PreferenceRule } from '@cairn/shared';
import { hash, readJson, readText, StudioError, writeJson, writeText } from './fs-utils.ts';
import { privateDirectory } from './local-settings.ts';
import type { ContentStore } from './store.ts';

export const preferencesFile = '.cairn/preferences.md';
const learningFile = '.cairn/preference-learning.json';
const maxClues = 30;

const authorRequest = z.literal(true).optional();
const clueSchema = z.strictObject({
  signature: z.string().trim().min(1).max(80),
  partition: preferencePartitionSchema,
  statement: z.string().trim().min(1).max(300),
  workKey: z.string().trim().min(1).max(160),
  scope: z.string().trim().max(40).optional(),
  at: z.string().optional(),
});

const learningStateSchema = z.object({
  enabled: z.boolean().default(true),
  clues: z.array(clueSchema).default([]),
  dismissed: z.array(z.string()).default([]),
  unconfirmed: z.array(z.string()).default([]),
});

export type PreferenceClue = z.infer<typeof clueSchema>;
type LearningState = z.infer<typeof learningStateSchema>;

const ruleKey = (partition: PreferencePartition, text: string) => `${partition}\n${text}`;

export const preferenceRuleInput = z.strictObject({
  partition: preferencePartitionSchema,
  text: z.string().trim().min(1).max(300),
  scope: z.string().trim().max(40).optional(),
  expectedRevision: z.string().optional(),
  confirmedReplace: z.boolean().optional(),
  confirmed: z.boolean().optional(),
});

export const preferenceCommandInput = z.discriminatedUnion('subaction', [
  z.strictObject({ subaction: z.literal('get'), partition: preferencePartitionSchema.optional(), forAssistant: z.boolean().optional(), actor: z.enum(['author', 'tool']).optional() }),
  z.strictObject({ subaction: z.literal('propose'), partition: preferencePartitionSchema, text: z.string().trim().min(1).max(300), scope: z.string().trim().max(40).optional(), actor: z.enum(['author', 'tool']).optional() }),
  z.strictObject({ subaction: z.literal('apply'), partition: preferencePartitionSchema, text: z.string().trim().min(1).max(300), scope: z.string().trim().max(40).optional(), expectedRevision: z.string().optional(), confirmedReplace: z.boolean().optional(), confirmed: z.boolean().optional(), actor: z.enum(['author', 'tool']).optional(), authorRequest }),
  z.strictObject({ subaction: z.literal('delete'), partition: preferencePartitionSchema, text: z.string().trim().min(1), actor: z.enum(['author', 'tool']).optional(), authorRequest }),
  z.strictObject({ subaction: z.literal('confirm'), partition: preferencePartitionSchema, text: z.string().trim().min(1), actor: z.enum(['author', 'tool']).optional(), authorRequest }),
  z.strictObject({ subaction: z.literal('save-raw'), raw: z.string().max(20_000), actor: z.enum(['author', 'tool']).optional() }),
  z.strictObject({ subaction: z.literal('clue'), signature: z.string().trim().min(1).max(80), partition: preferencePartitionSchema, statement: z.string().trim().min(1).max(300), workKey: z.string().trim().min(1).max(160), scope: z.string().trim().max(40).optional(), actor: z.enum(['author', 'tool']).optional() }),
  z.strictObject({ subaction: z.literal('suggestion'), signature: z.string().trim().min(1).max(80).optional(), decision: z.enum(['adopt', 'rewrite', 'ignore', 'disable', 'enable']), text: z.string().trim().max(300).optional(), partition: preferencePartitionSchema.optional(), scope: z.string().trim().max(40).optional(), expectedRevision: z.string().optional(), confirmedReplace: z.boolean().optional(), confirmed: z.boolean().optional(), actor: z.enum(['author', 'tool']).optional(), authorRequest }),
]);

export type PreferenceSuggestion = {
  signature: string;
  partition: PreferencePartition;
  statement: string;
  scope?: string;
  works: string[];
};

function readRaw(store: ContentStore) {
  return readText(store.path(preferencesFile)) ?? '';
}

function readLearning(store: ContentStore): LearningState {
  if (!existsSync(store.path(learningFile))) return { enabled: true, clues: [], dismissed: [], unconfirmed: [] };
  try { return learningStateSchema.parse(readJson(store.path(learningFile))); }
  catch { return { enabled: true, clues: [], dismissed: [], unconfirmed: [] }; }
}

function writeLearning(store: ContentStore, state: LearningState) {
  privateDirectory(store.root);
  writeJson(store.path(learningFile), { ...state, clues: state.clues.slice(-maxClues) });
}

function writeRawPreferences(store: ContentStore, raw: string) {
  privateDirectory(store.root);
  if (!raw.trim()) {
    rmSync(store.path(preferencesFile), { force: true });
    return;
  }
  writeText(store.path(preferencesFile), raw.endsWith('\n') ? raw : `${raw}\n`);
}

function matchingClue(clue: PreferenceClue, partition: PreferencePartition, text: string) {
  if (clue.partition !== partition) return false;
  return clue.statement === text || text.includes(clue.statement) || clue.statement.includes(text);
}

function computeSuggestions(doc: ReturnType<typeof parsePreferences>, learning: LearningState): PreferenceSuggestion[] {
  if (!learning.enabled || doc.overLimit) return [];
  const grouped = new Map<string, { latest: PreferenceClue; works: Set<string> }>();
  for (const clue of learning.clues) {
    if (learning.dismissed.includes(clue.signature)) continue;
    const item = grouped.get(clue.signature);
    if (item) {
      item.latest = clue;
      item.works.add(clue.workKey);
    } else {
      grouped.set(clue.signature, { latest: clue, works: new Set([clue.workKey]) });
    }
  }
  const suggestions: PreferenceSuggestion[] = [];
  for (const [signature, { latest, works }] of grouped) {
    if (works.size < 2) continue;
    if (doc.rules.some(rule => rule.partition === latest.partition && rule.text === latest.statement)) continue;
    suggestions.push({
      signature,
      partition: latest.partition,
      statement: latest.statement,
      ...(latest.scope ? { scope: latest.scope } : {}),
      works: [...works],
    });
  }
  return suggestions;
}

export function getPreferencesState(store: ContentStore, options?: { partition?: PreferencePartition; forAssistant?: boolean }) {
  const raw = readRaw(store);
  const doc = parsePreferences(raw);
  const learning = readLearning(store);
  const suggestions = computeSuggestions(doc, learning);
  const unconfirmedSet = new Set(learning.unconfirmed);
  const filteredRules = options?.partition ? doc.rules.filter(rule => rule.partition === options.partition) : doc.rules;
  if (options?.forAssistant) {
    return {
      rules: doc.injectionPaused ? [] : filteredRules,
      confirmedRules: doc.injectionPaused ? [] : filteredRules.filter(rule => !unconfirmedSet.has(ruleKey(rule.partition, rule.text))),
      lines: doc.lines,
      chars: doc.chars,
      nearLimit: doc.nearLimit,
      overLimit: doc.overLimit,
      injectionPaused: doc.injectionPaused,
      revision: hash(raw),
      learningEnabled: learning.enabled,
      suggestions,
      ...(options.partition ? { partition: options.partition } : {}),
    };
  }
  return {
    ...doc,
    revision: hash(raw),
    confirmedRules: doc.injectionPaused ? [] : filteredRules.filter(rule => !unconfirmedSet.has(ruleKey(rule.partition, rule.text))),
    unconfirmed: learning.unconfirmed.filter(key => doc.rules.some(rule => ruleKey(rule.partition, rule.text) === key)),
    learningEnabled: learning.enabled,
    suggestions,
  };
}

export function confirmedPreferenceRules(store: ContentStore, partition?: PreferencePartition): PreferenceRule[] {
  const doc = parsePreferences(readRaw(store));
  if (doc.injectionPaused) return [];
  const unconfirmed = new Set(readLearning(store).unconfirmed);
  return doc.rules.filter(rule => (!partition || rule.partition === partition) && !unconfirmed.has(ruleKey(rule.partition, rule.text)));
}

export function confirmedBackupPreferences(store: ContentStore) {
  const doc = parsePreferences(readRaw(store));
  if (doc.overLimit || !doc.rules.length) return undefined;
  const unconfirmed = new Set(readLearning(store).unconfirmed);
  const confirmed = doc.rules.filter(rule => !unconfirmed.has(ruleKey(rule.partition, rule.text)));
  return confirmed.length ? formatPreferences(confirmed) : undefined;
}

export function proposePreferenceRule(store: ContentStore, input: { partition: PreferencePartition; text: string; scope?: string }) {
  const raw = readRaw(store);
  const plan = planPreferenceChange(raw, input);
  return {
    revision: hash(raw),
    ...plan,
    ...(plan.action === 'add' || plan.action === 'merge' || plan.action === 'replace' || plan.action === 'scope-split'
      ? { nextRaw: formatPreferences(plan.rules) } : {}),
  };
}

export function applyPreferenceRule(store: ContentStore, input: z.infer<typeof preferenceRuleInput>, signatureToClear?: string, actor: 'author' | 'tool' = 'author') {
  const raw = readRaw(store);
  const revision = hash(raw);
  const confirmed = Boolean(input.confirmedReplace || input.confirmed);
  if (actor === 'tool' && confirmed) throw new StudioError(403, '偏好合并与冲突替换须由作者确认');
  if (input.expectedRevision && input.expectedRevision !== revision) {
    throw new StudioError(409, '偏好文件刚被修改，请刷新后重试');
  }
  const plan = planPreferenceChange(raw, input);
  if (plan.action === 'paused' || plan.action === 'limit') throw new StudioError(409, plan.reason!);
  const requiresConfirm = plan.action === 'replace' || plan.action === 'merge' || Boolean(plan.compressed?.length);
  if (requiresConfirm && !confirmed) {
    return { applied: false, needsConfirmation: true, revision, ...plan };
  }
  const beforeRules = parsePreferences(raw).rules;
  if (plan.action !== 'noop') writeRawPreferences(store, formatPreferences(plan.rules));
  const learning = readLearning(store);
  let nextLearning = { ...learning };
  let learningChanged = false;
  const remainingClues = learning.clues.filter(clue =>
    (signatureToClear ? clue.signature !== signatureToClear : true)
    && !matchingClue(clue, input.partition, plan.after ?? input.text),
  );
  if (remainingClues.length !== learning.clues.length) {
    nextLearning.clues = remainingClues;
    learningChanged = true;
  }
  const targetKey = ruleKey(input.partition, plan.after ?? input.text);
  if (actor === 'tool' && plan.action !== 'noop') {
    if (!nextLearning.unconfirmed.includes(targetKey)) {
      nextLearning.unconfirmed = [...nextLearning.unconfirmed, targetKey];
      learningChanged = true;
    }
  } else if (actor === 'author') {
    const activeKeys = new Set(plan.rules.map(rule => ruleKey(rule.partition, rule.text)));
    const nextUnconfirmed = nextLearning.unconfirmed.filter(key => {
      if (key === targetKey) return false;
      if (!activeKeys.has(key)) return false;
      const changedOld = beforeRules.some(rule => ruleKey(rule.partition, rule.text) === key && !activeKeys.has(key));
      return !changedOld;
    });
    if (nextUnconfirmed.length !== nextLearning.unconfirmed.length) {
      nextLearning.unconfirmed = nextUnconfirmed;
      learningChanged = true;
    }
  }
  if (learningChanged) writeLearning(store, nextLearning);
  return { applied: true, needsConfirmation: false, ...plan, state: getPreferencesState(store, actor === 'tool' ? { partition: input.partition, forAssistant: true } : undefined) };
}

export function confirmPreferenceRule(store: ContentStore, partition: PreferencePartition, text: string) {
  const doc = parsePreferences(readRaw(store));
  if (!doc.rules.some(rule => rule.partition === partition && rule.text === text)) throw new StudioError(404, '找不到这条偏好规则');
  const learning = readLearning(store);
  const key = ruleKey(partition, text);
  const next = learning.unconfirmed.filter(item => item !== key);
  if (next.length !== learning.unconfirmed.length) writeLearning(store, { ...learning, unconfirmed: next });
  return getPreferencesState(store);
}

export function savePreferencesRaw(store: ContentStore, raw: string) {
  const previousRules = parsePreferences(readRaw(store)).rules;
  const normalized = raw.replace(/\r\n?/g, '\n');
  writeRawPreferences(store, normalized);
  const nextDoc = parsePreferences(readRaw(store));
  const nextKeys = new Set(nextDoc.rules.map(rule => ruleKey(rule.partition, rule.text)));
  const removed = previousRules.filter(rule => !nextKeys.has(ruleKey(rule.partition, rule.text)));
  const learning = readLearning(store);
  const remainingClues = removed.length && !nextDoc.overLimit
    ? learning.clues.filter(clue => !removed.some(rule => matchingClue(clue, rule.partition, rule.text)))
    : learning.clues;
  const nextUnconfirmed = nextDoc.overLimit ? learning.unconfirmed.filter(key => nextKeys.has(key)) : [];
  if (remainingClues.length !== learning.clues.length || nextUnconfirmed.length !== learning.unconfirmed.length) {
    writeLearning(store, { ...learning, clues: remainingClues, unconfirmed: nextUnconfirmed });
  }
  const state = getPreferencesState(store);
  if (state.overLimit) {
    return {
      saved: true,
      overLimit: true,
      warning: `已保留原文，当前共 ${state.lines} 行 / ${state.chars} 字符，超过 ${PREFERENCE_HARD_LINES} 行或 ${PREFERENCE_HARD_CHARS} 字符上限，自动注入已暂停，请整理缩减。`,
      state,
    };
  }
  return { saved: true, overLimit: false, state };
}

export function deletePreferenceRule(store: ContentStore, partition: PreferencePartition, text: string) {
  const raw = readRaw(store);
  const doc = parsePreferences(raw);
  if (doc.overLimit) {
    throw new StudioError(409, '当前偏好文件超出上限，请直接编辑全文整理后再保存');
  }
  const index = doc.rules.findIndex(rule => rule.partition === partition && rule.text === text);
  if (index < 0) {
    const matches = doc.rules.filter(rule => rule.partition === partition && rule.text.includes(text));
    if (matches.length) throw new StudioError(409, `请选择要删除的完整规则：${matches.map(rule => rule.text).join('；')}`);
    throw new StudioError(404, '找不到这条偏好规则，请先读取该分区');
  }
  const next = doc.rules.filter((_, i) => i !== index);
  writeRawPreferences(store, formatPreferences(next));
  const learning = readLearning(store);
  const remaining = learning.clues.filter(clue => !matchingClue(clue, partition, text));
  const key = ruleKey(partition, text);
  const nextUnconfirmed = learning.unconfirmed.filter(item => item !== key);
  if (remaining.length !== learning.clues.length || nextUnconfirmed.length !== learning.unconfirmed.length) {
    writeLearning(store, { ...learning, clues: remaining, unconfirmed: nextUnconfirmed });
  }
  return getPreferencesState(store);
}

export function recordPreferenceClue(store: ContentStore, input: Omit<PreferenceClue, 'at'>) {
  const parsed = clueSchema.parse(input);
  const learning = readLearning(store);
  if (!learning.enabled) return { recorded: false, learningEnabled: false };
  const doc = parsePreferences(readRaw(store));
  if (doc.rules.some(rule => rule.partition === parsed.partition && rule.text === parsed.statement)) {
    return { recorded: false, alreadyConfirmed: true };
  }
  const filtered = learning.clues.filter(item => !(item.signature === parsed.signature && item.workKey === parsed.workKey));
  const dismissed = learning.dismissed.filter(sig => sig !== parsed.signature);
  filtered.push({ ...parsed, at: new Date().toISOString() });
  writeLearning(store, { ...learning, dismissed, clues: filtered.slice(-maxClues) });
  return { recorded: true, suggestions: pendingSuggestionsCount(store) };
}

function pendingSuggestionsCount(store: ContentStore) {
  const doc = parsePreferences(readRaw(store));
  return computeSuggestions(doc, readLearning(store)).length;
}

export function resolvePreferenceSuggestion(store: ContentStore, input: {
  signature?: string;
  decision: 'adopt' | 'rewrite' | 'ignore' | 'disable' | 'enable';
  text?: string;
  partition?: PreferencePartition;
  scope?: string;
  expectedRevision?: string;
  confirmedReplace?: boolean;
  confirmed?: boolean;
}, actor: 'author' | 'tool' = 'author') {
  const learning = readLearning(store);
  if (input.decision === 'disable') {
    writeLearning(store, { enabled: false, clues: [], dismissed: learning.dismissed, unconfirmed: learning.unconfirmed });
    return getPreferencesState(store);
  }
  if (input.decision === 'enable') {
    writeLearning(store, { ...learning, enabled: true });
    return getPreferencesState(store);
  }
  if (!input.signature) throw new StudioError(400, '缺少建议标识');
  const matching = computeSuggestions(parsePreferences(readRaw(store)), learning).find(item => item.signature === input.signature);
  if (input.decision === 'ignore') {
    writeLearning(store, {
      ...learning,
      clues: learning.clues.filter(clue => clue.signature !== input.signature),
      dismissed: [...new Set([...learning.dismissed, input.signature])],
    });
    return getPreferencesState(store);
  }
  const targetPartition = input.partition ?? matching?.partition;
  const targetText = input.decision === 'rewrite' ? input.text?.trim() : matching?.statement;
  if (!targetPartition || !targetText) throw new StudioError(404, '找不到这条偏好建议或缺少规则内容');
  const result = applyPreferenceRule(store, {
    partition: targetPartition,
    text: targetText,
    scope: input.scope ?? matching?.scope,
    expectedRevision: input.expectedRevision,
    confirmedReplace: input.confirmedReplace,
    confirmed: input.confirmed,
  }, input.signature, actor);
  if (result.needsConfirmation) return result;
  return getPreferencesState(store, actor === 'tool' ? { partition: targetPartition, forAssistant: true } : undefined);
}

export function runPreferenceCommand(store: ContentStore, command: z.infer<typeof preferenceCommandInput>) {
  const actor = command.actor === 'tool' && !('authorRequest' in command && command.authorRequest) ? 'tool' : 'author';
  switch (command.subaction) {
    case 'get':
      return getPreferencesState(store, {
        partition: command.partition,
        forAssistant: actor === 'tool' || command.forAssistant,
      });
    case 'propose': return proposePreferenceRule(store, command);
    case 'apply': {
      if (actor === 'tool') throw new StudioError(403, '写入偏好须由作者明确授意。观察到的模式请使用 clue');
      const { subaction: _, actor: __, authorRequest: ___, ...input } = command;
      return applyPreferenceRule(store, input, undefined, actor);
    }
    case 'delete':
      if (actor === 'tool') throw new StudioError(403, '只有作者在对话中明确要求才能删除。先用 get 查阅，使用分区和完整规则原文');
      return deletePreferenceRule(store, command.partition, command.text);
    case 'confirm':
      if (actor === 'tool') throw new StudioError(403, '只有作者在对话中明确要求才能确认规则');
      return confirmPreferenceRule(store, command.partition, command.text);
    case 'save-raw':
      if (actor === 'tool') throw new StudioError(403, '全文整理须由作者在工作台完成');
      return savePreferencesRaw(store, command.raw);
    case 'clue': {
      const { subaction: _, actor: __, ...clue } = command;
      return recordPreferenceClue(store, clue);
    }
    case 'suggestion': {
      const { subaction: _, actor: __, authorRequest: ___, ...input } = command;
      if (actor === 'tool') {
        throw new StudioError(403, '采纳、改写或调整偏好学习需作者明确授意。观察到的模式请使用 clue');
      }
      return resolvePreferenceSuggestion(store, input, actor);
    }
  }
}

export function preferencesUsageStats(raw: string) {
  return { lines: lineCount(raw), chars: unicodeLength(raw), maxLines: PREFERENCE_HARD_LINES, maxChars: PREFERENCE_HARD_CHARS };
}

export function preferenceSnapshot(store: ContentStore) {
  return { raw: readRaw(store), learning: readLearning(store) };
}

const preferenceSnapshotSchema = z.object({ raw: z.string(), learning: learningStateSchema });
export const preferenceUndoSchema = z.object({ before: preferenceSnapshotSchema, after: preferenceSnapshotSchema });

export function undoPreferences(store: ContentStore, { before, after }: z.infer<typeof preferenceUndoSchema>) {
  const current = preferenceSnapshot(store);
  const reverted: string[] = [];
  const kept: string[] = [];
  if (current.raw === after.raw && before.raw !== after.raw) {
    writeRawPreferences(store, before.raw);
    reverted.push('preferences');
  } else if (before.raw !== after.raw) {
    const previous = parsePreferences(before.raw).rules;
    const written = parsePreferences(after.raw).rules;
    const rules = parsePreferences(current.raw).rules;
    const removed = previous.filter(rule => !written.some(item => ruleKey(item.partition, item.text) === ruleKey(rule.partition, rule.text)));
    const added = written.filter(rule => !previous.some(item => ruleKey(item.partition, item.text) === ruleKey(rule.partition, rule.text)));
    let raw = current.raw;
    for (const rule of added) {
      if (!rules.some(item => ruleKey(item.partition, item.text) === ruleKey(rule.partition, rule.text))) { kept.push(rule.text); continue; }
      const lines = raw.split('\n');
      let partition = '';
      raw = lines.filter(line => {
        if (line.startsWith('## ')) partition = line.slice(3).trim();
        return partition !== rule.partition || line.trim() !== `- ${rule.text}`;
      }).join('\n');
      reverted.push(rule.text);
    }
    if (!kept.length && removed.length) {
      for (const rule of removed) {
        const heading = `## ${rule.partition}`;
        if (!raw.split('\n').includes(heading)) raw = `${raw.trimEnd()}\n\n${heading}\n- ${rule.text}\n`;
        else if (!parsePreferences(raw).rules.some(item => ruleKey(item.partition, item.text) === ruleKey(rule.partition, rule.text))) {
          raw = raw.split('\n').map(line => line === heading ? `${line}\n- ${rule.text}` : line).join('\n');
        }
        reverted.push(rule.text);
      }
    } else kept.push(...removed.map(rule => rule.text));
    if (raw !== current.raw) writeRawPreferences(store, raw);
  }
  const learning = { ...current.learning };
  const restore = <K extends keyof LearningState>(key: K) => {
    if (JSON.stringify(before.learning[key]) === JSON.stringify(after.learning[key])) return;
    if (JSON.stringify(current.learning[key]) === JSON.stringify(after.learning[key])) {
      learning[key] = before.learning[key];
      reverted.push(`preferences.${key}`);
    } else kept.push(`preferences.${key}`);
  };
  for (const key of ['unconfirmed', 'clues', 'dismissed', 'enabled'] as const) restore(key);
  if (reverted.some(field => field.startsWith('preferences.'))) writeLearning(store, learning);
  return { reverted, kept };
}
