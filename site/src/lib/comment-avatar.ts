export function commentAvatar(identity: string, owner: string | undefined, presets: readonly string[], isOwner = false) {
  if (isOwner && owner) return owner;
  let index = 0;
  for (const char of identity) index = (Math.imul(index, 31) + char.codePointAt(0)!) >>> 0;
  return presets[index % presets.length];
}

export function replaceAvatar(image: HTMLImageElement, candidate: string | undefined, signal: AbortSignal) {
  if (!candidate) return;
  const url = new URL(candidate, location.origin);
  if (url.origin !== location.origin || !url.pathname.startsWith('/api/comments/avatar/')) return;
  const next = new Image();
  next.src = url.href;
  const timer = setTimeout(() => { next.src = ''; }, 4000);
  void next.decode().then(() => {
    if (!signal.aborted && image.isConnected) image.src = next.src;
  }).catch(() => {}).finally(() => clearTimeout(timer));
}
