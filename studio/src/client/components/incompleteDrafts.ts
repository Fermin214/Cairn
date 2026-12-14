import { siteSchema } from '@cairn/shared/schemas';
import type { NowItem, Site } from '@cairn/shared';
import type { PublishSelection } from '../../contracts.ts';
import { optionalText } from './ui.tsx';

export type IncompletePublishItem = {
  kind: 'site' | 'now';
  label: string;
  targetHash: string;
};

type Drafts = { site: Site; now: NowItem[] };
const drafts = new Map<string, { read(): { data: unknown; base?: { data: unknown } }; discard(): Promise<void> }>();

export function trackIncompleteDraft<K extends keyof Drafts>(directory: string, kind: K,
  read: () => { data: Drafts[K]; base?: { data: Drafts[K] } }, discard: () => Promise<void>) {
  const key = `${directory}:${kind}`;
  drafts.set(key, { read, discard });
  return () => { drafts.delete(key); };
}

function readDraft<K extends keyof Drafts>(directory: string, kind: K) {
  return drafts.get(`${directory}:${kind}`)?.read() as { data: Drafts[K]; base?: { data: Drafts[K] } } | undefined;
}

export function findIncompleteDraftsForPublish(
  directory: string,
  selection: PublishSelection[],
  full: boolean,
): IncompletePublishItem[] {
  const items: IncompletePublishItem[] = [];
  const includesIdentity = full || selection.some(item => item.kind === 'site' && item.id === 'identity');
  const includesNow = full || selection.some(item => item.kind === 'now' || item.kind === 'now-order');

  if (includesIdentity) {
    const siteDraft = readDraft(directory, 'site');
    if (siteDraft) {
      const data = siteDraft.data;
      if (!data.name?.trim()) {
        items.push({ kind: 'site', label: '站点名称尚未填写', targetHash: 'home?panel=card&focus=greeting' });
      }
      const email = data.email?.trim();
      if (email && !siteSchema.shape.email.safeParse(email).success) {
        items.push({ kind: 'site', label: '联系邮箱格式尚未填完', targetHash: 'home?panel=card&focus=links' });
      }
      const badSocial = (data.social ?? []).some(link => {
        const empty = !link.url?.trim() && !optionalText(link.label);
        if (empty) return false;
        return !siteSchema.shape.social.safeParse([{ ...link, url: link.url.trim(), label: optionalText(link.label) }]).success;
      });
      if (badSocial) {
        items.push({ kind: 'site', label: '社交外链有未填完的条目', targetHash: 'home?panel=card&focus=links' });
      }
      const badFooter = (data.footer ?? []).some(link => {
        const empty = !link.label?.trim() && !link.url?.trim();
        if (empty) return false;
        return !siteSchema.shape.footer.safeParse([{ label: link.label.trim(), url: link.url.trim() }]).success;
      });
      if (badFooter) {
        items.push({ kind: 'site', label: '页脚链接有未填完的条目', targetHash: 'home?panel=card&focus=links' });
      }
    }
  }

  if (includesNow) {
    const nowDraft = readDraft(directory, 'now');
    if (nowDraft) {
      const savedIds = new Set((nowDraft.base?.data ?? []).map(row => row.id));
      const badNow = (nowDraft.data ?? []).some(row => !optionalText(row.text) && (savedIds.has(row.id) || row.active || !!row.postId || !!row.gameId));
      if (badNow) {
        items.push({ kind: 'now', label: '首页近况有未填完正文的条目', targetHash: 'home?panel=card&focus=now' });
      }
    }
  }

  return items;
}

export async function discardIncompleteDrafts(directory: string, kinds: Array<'site' | 'now'>) {
  for (const kind of new Set(kinds)) await drafts.get(`${directory}:${kind}`)?.discard();
}
