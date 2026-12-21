import { expect, it } from 'vitest';
import { commentAvatar } from '../src/lib/comment-avatar.ts';

it('selects the owner avatar or a stable local preset', () => {
  const presets = ['cat', 'bird', 'shiba', 'fox', 'squirrel', 'deer'];
  expect(commentAvatar('owner', '/owner.webp', presets, true)).toBe('/owner.webp');
  expect(presets).toContain(commentAvatar('owner', undefined, presets, true));
  expect(new Set(['0','1','2','3','4','5'].map(id => commentAvatar(id, undefined, presets)))).toEqual(new Set(presets));
});
