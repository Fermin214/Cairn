import { expect, it } from 'vitest';
import { commentAvatar } from '../src/lib/comment-avatar.ts';

it('prioritizes the owner and platform avatars, otherwise selects a stable local preset', () => {
  const presets = ['cat', 'bird', 'shiba', 'fox', 'squirrel', 'deer'];
  const owner = '/assets/owner.webp';
  const avatar = 'https://avatars.example/visitor.webp';
  expect(commentAvatar({ id: 1, badge_name: '管理员', avatar }, owner, presets)).toBe(owner);
  expect(commentAvatar({ id: 1, badge_name: '管理员', avatar }, undefined, presets)).toBe(avatar);
  const verifiedVisitor = { id: 2, is_verified: true, user_avatar: avatar };
  expect(commentAvatar(verifiedVisitor, owner, presets)).toBe(avatar);
  const standardComment = { id: 2, is_verified: true, email_encrypted: 'verified-visitor' };
  expect(presets).toContain(commentAvatar(standardComment, owner, presets));
  const visitor = { id: 3, email_encrypted: 'stable', nick: '小鸟' };
  const preset = commentAvatar(visitor, owner, presets);
  expect(presets).toContain(preset);
  expect(commentAvatar({ ...visitor, id: 4, nick: '新昵称', avatar: 'https://secure.gravatar.com/avatar/hash' }, owner, presets)).toBe(preset);
  expect(new Set([0, 1, 2, 3, 4, 5].map(id => commentAvatar({ id }, owner, presets)))).toEqual(new Set(presets));
});
