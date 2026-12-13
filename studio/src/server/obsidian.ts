export interface ImportFile { name: string; bytes: Buffer }

export const obsidianEmbed = /(?<!\\)!\[\[([^\]|\n]+)(?:\|([^\]\n]+))?\]\]/;
export { decodeImagePath, obsidianImage } from '@cairn/shared';
export { importObsidian } from './migration.ts';
