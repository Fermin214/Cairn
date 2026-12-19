import { z } from 'zod';
import { albumSchema, articleSchema, gameSchema, noteSchema, nowSchema, siteSchema } from '@cairn/shared/schemas';
import { targetSchema } from '@cairn/shared/operations';
import { describeMetadata, operationAliases, operationTopics } from '@cairn/shared/operation-metadata';
import type { Command } from '@cairn/shared/operation-metadata';
import { appearanceInput, gameAddInput, gameUpdateInput, importSelection, mediaBatchItem, nowAddInput,
  preferencesInput, publishTarget, renameInput, reorderInput, saveSchema, siteUpdateInput } from './operation-inputs.ts';

const inputs = {
  target: targetSchema, save: saveSchema, siteUpdate: siteUpdateInput, rename: renameInput, reorder: reorderInput,
  nowAdd: nowAddInput, gamesAdd: z.array(gameAddInput).min(1), gamesUpdate: z.array(gameUpdateInput).min(1),
  mediaBatch: z.array(mediaBatchItem).min(1), importSelection, appearance: appearanceInput,
  preferences: preferencesInput, publishTarget,
} satisfies Record<Extract<(typeof operationTopics)[keyof typeof operationTopics]['commands'][number], { input: string }>['input'], z.ZodType>;
const contentFields = { articles: articleSchema, gallery: albumSchema, games: gameSchema, notes: noteSchema, site: siteSchema, now: nowSchema };

export function describe(topic?: string, all = false) {
  const schema = (input: z.ZodType) => z.toJSONSchema(input, { io: 'input', unrepresentable: 'any' });
  const contract = (key: string, { title, commands }: { title: string; commands: Command[] }) => ({
    topic: key, title,
    commands: commands.map(({ signature, constraints, input, example, owner }) => ({
      signature, constraints, example, permission: owner ? 'owner' : 'assistant',
      inputSchema: input && schema(inputs[input as keyof typeof inputs]),
    })),
    fields: key === 'content' ? Object.fromEntries(Object.entries(contentFields).map(([kind, input]) => [kind, schema(input)])) : undefined,
  });
  if (all) return { ...describeMetadata, topics: Object.entries(operationTopics).map(([key, value]) => contract(key, value)) };
  if (!topic || topic === 'overview') return { ...describeMetadata, topics: Object.entries(operationTopics)
    .map(([topic, { title }]) => ({ topic, title, query: `cairn describe ${topic}` })) };
  const key = (Object.hasOwn(operationAliases, topic) ? operationAliases[topic as keyof typeof operationAliases] : topic) as keyof typeof operationTopics;
  if (!Object.hasOwn(operationTopics, key)) throw new Error(`未知主题 ${topic}。请用 cairn describe 列出主题。`);
  return { ...describeMetadata, ...contract(key, operationTopics[key]) };
}
