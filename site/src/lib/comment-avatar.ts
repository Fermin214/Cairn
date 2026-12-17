export interface CommentAvatar {
  id: number;
  nick?: string;
  email_encrypted?: string;
  badge_name?: string;
  is_admin?: boolean;
  avatar?: string;
  user_avatar?: string;
}

export function commentAvatar(comment: CommentAvatar, owner: string | undefined, presets: readonly string[]) {
  if (owner && (comment.is_admin || /^(管理员|admin)$/i.test(comment.badge_name ?? ''))) return owner;
  const platform = URL.parse(comment.avatar || comment.user_avatar || '');
  if (platform && /^https?:$/.test(platform.protocol) && !/(^|\.)(gravatar|cravatar)\.(com|cn)$/i.test(platform.hostname)) return platform.href;
  const identity = comment.email_encrypted || comment.nick || String(comment.id);
  let index = 0;
  for (const char of identity) index = (Math.imul(index, 31) + char.codePointAt(0)!) >>> 0;
  return presets[index % presets.length];
}
