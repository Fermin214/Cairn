import { z } from 'zod';

export const preferencePartitions = ['视觉审美', '写作口吻', '翻译', '禁忌'] as const;
export const preferencePartitionSchema = z.enum(preferencePartitions);
export type PreferencePartition = z.infer<typeof preferencePartitionSchema>;

export function parsePreferences(raw: string) {
  const rules: { partition: PreferencePartition; text: string }[] = [];
  let partition: PreferencePartition | undefined;
  for (const line of raw.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const text = line.trim();
    if (text.startsWith('#')) {
      const heading = preferencePartitionSchema.safeParse(text.replace(/^##\s+/, ''));
      partition = heading.data;
    } else if (partition && text) {
      rules.push({ partition, text: text.replace(/^[-*+]\s+/, '') });
    }
  }
  return { raw, rules };
}
