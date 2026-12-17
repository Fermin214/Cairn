import { expect, it } from 'vitest';
import { fitGameNote } from '../src/lib/game-note.ts';

it('keeps the longest fitting game note prefix without splitting surrogate pairs', () => {
  const text = '甲乙🐦丙丁狐狸';
  const fits = (lines: number) => (candidate: string) => Math.ceil(Array.from(candidate).length / 2) <= lines;
  expect(fitGameNote(text, fits(2))).toBe('甲乙🐦丙');
  expect(fitGameNote(text, fits(6))).toBe(text);
  expect(fitGameNote('🐦', candidate => candidate.length < 2)).toBe('');
});
