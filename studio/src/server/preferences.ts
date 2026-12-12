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
});

export type PreferenceClue = z.infer<typeof clueSchema>;
type LearningState = z.infer<typeof learningStateSchema>;

export const preferenceRuleInput = z.strictObject({
  partition: preferencePartitionSchema,
  text: z.string().trim().min(1).max(300),
  scope: z.string().trim().max(40).optional(),
  expectedRevision: z.string().optional(),
  confirmedReplace: z.boolean().optional(),
});

export const preferenceCommandInput = z.discriminatedUnion('subaction', [
  z.strictObject({ subaction: z.literal('get') }),
  z.strictObject({ subaction: z.literal('propose'), partition: preferencePartitionSchema, text: z.string().trim().min(1).max(300), scope: z.string().trim().max(40).optional() }),
  z.strictObject({ subaction: z.literal('apply'), partition: preferencePartitionSchema, text: z.string().trim().min(1).max(300), scope: z.string().trim().max(40).optional(), expectedRevision: z.string().optional(), confirmedReplace: z.boolean().optional() }),
  z.strictObject({ subaction: z.literal('delete'), partition: preferencePartitionSchema, text: z.string().trim().min(1) }),
  z.strictObject({ subaction: z.literal('save-raw'), raw: z.string().max(20_000) }),
  z.strictObject({ subaction: z.literal('clue'), signature: z.string().trim().min(1).max(80), partition: preferencePartitionSchema, statement: z.string().trim().min(1).max(300), workKey: z.string().trim().min(1).max(160), scope: z.string().trim().max(40).optional() }),
  z.strictObject({ subaction: z.literal('suggestion'), signature: z.string().trim().min(1).max(80).optional(), decision: z.enum(['adopt', 'rewrite', 'ignore', 'disable', 'enable']), text: z.string().trim().max(300).optional(), partition: preferencePartitionSchema.optional(), scope: z.string().trim().max(40).optional(), confirmedReplace: z.boolean().optional() }),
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
  if (!existsSync(store.path(learningFile))) return { enabled: true, clues: [], dismissed: [] };
  try { return learningStateSchema.parse(readJson(store.path(learningFile))); }
  catch { return { enabled: true, clues: [], dismissed: [] }; }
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

export function getPreferencesState(store: ContentStore) {
  const raw = readRaw(store);
  const doc = parsePreferences(raw);
  const learning = readLearning(store);
  return {
    ...doc,
    revision: hash(raw),
    confirmedRules: doc.injectionPaused ? [] : doc.rules,
    learningEnabled: learning.enabled,
    suggestions: computeSuggestions(doc, learning),
  };
}

export function confirmedPreferenceRules(store: ContentStore, partition?: PreferencePartition): PreferenceRule[] {
  const doc = parsePreferences(readRaw(store));
  if (doc.injectionPaused) return [];
  return partition ? doc.rules.filter(rule => rule.partition === partition) : doc.rules;
}

export function confirmedBackupPreferences(store: ContentStore) {
  const doc = parsePreferences(readRaw(store));
  if (doc.overLimit || !doc.rules.length) return undefined;
  return formatPreferences(doc.rules);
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

export function applyPreferenceRule(store: ContentStore, input: z.infer<typeof preferenceRuleInput>, signatureToClear?: string) {
  const raw = readRaw(store);
  const revision = hash(raw);
  if (input.expectedRevision && input.expectedRevision !== revision) {
    throw new StudioError(409, '偏好文件刚被修改，请刷新后重试');
  }
  const plan = planPreferenceChange(raw, input);
  if (plan.action === 'paused' || plan.action === 'limit') throw new StudioError(409, plan.reason!);
  if (plan.action === 'replace' && !input.confirmedReplace) {
    return { applied: false, needsConfirmation: true, revision, ...plan };
  }
  if (plan.action !== 'noop') writeRawPreferences(store, formatPreferences(plan.rules));
  const learning = readLearning(store);
  const remaining = learning.clues.filter(clue =>
    (signatureToClear ? clue.signature !== signatureToClear : true)
    && !matchingClue(clue, input.partition, plan.after ?? input.text),
  );
  if (remaining.length !== learning.clues.length) writeLearning(store, { ...learning, clues: remaining });
  return { applied: true, needsConfirmation: false, ...plan, state: getPreferencesState(store) };
}

export function savePreferencesRaw(store: ContentStore, raw: string) {
  writeRawPreferences(store, raw.replace(/\r\n?/g, '\n'));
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
  if (index < 0) throw new StudioError(404, '找不到这条偏好规则');
  const next = doc.rules.filter((_, i) => i !== index);
  writeRawPreferences(store, formatPreferences(next));
  const learning = readLearning(store);
  const remaining = learning.clues.filter(clue => !matchingClue(clue, partition, text));
  if (remaining.length !== learning.clues.length) writeLearning(store, { ...learning, clues: remaining });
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
  confirmedReplace?: boolean;
}) {
  const learning = readLearning(store);
  if (input.decision === 'disable') {
    writeLearning(store, { enabled: false, clues: [], dismissed: learning.dismissed });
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
    confirmedReplace: input.confirmedReplace,
  }, input.signature);
  if (result.needsConfirmation) return result;
  return getPreferencesState(store);
}

export function runPreferenceCommand(store: ContentStore, command: z.infer<typeof preferenceCommandInput>) {
  switch (command.subaction) {
    case 'get': return getPreferencesState(store);
    case 'propose': return proposePreferenceRule(store, command);
    case 'apply': return applyPreferenceRule(store, command);
    case 'delete': return deletePreferenceRule(store, command.partition, command.text);
    case 'save-raw': return savePreferencesRaw(store, command.raw);
    case 'clue': return recordPreferenceClue(store, command);
    case 'suggestion': return resolvePreferenceSuggestion(store, command);
  }
}

export function preferencesUsageStats(raw: string) {
  return { lines: lineCount(raw), chars: unicodeLength(raw), maxLines: PREFERENCE_HARD_LINES, maxChars: PREFERENCE_HARD_CHARS };
}
