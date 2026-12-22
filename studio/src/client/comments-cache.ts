import { useSyncExternalStore } from 'react';
import type { ManagedComments, Overview } from '../contracts.ts';
import { api } from './api.ts';

export type CommentStatus = 'all' | 'pending';
type ListState = { data?: ManagedComments; request?: Promise<void>; error?: string };
export function commentsCacheKey(overview?: Overview) {
  return overview?.commentsEnabled ? JSON.stringify([overview.workspaceId, overview.publication?.last]) : '';
}

export class CommentsCache {
  private lists: Record<CommentStatus, ListState> = { all: {}, pending: {} };
  private listeners = new Set<() => void>();
  private revision = 0;
  private countRequest?: Promise<void>;
  private countSequence = 0;
  pending?: number;
  generation = 0;
  mutating = false;
  readonly workspaceId: string;
  readonly key: string;
  active = true;
  private committedCountSequence = 0;
  constructor(workspaceId: string, key: string) {
    this.workspaceId = workspaceId;
    this.key = key;
  }
  dispose() {
    this.active = false;
    this.invalidate();
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  snapshot = () => this.revision;
  private changed() {
    this.revision++;
    for (const listener of this.listeners) listener();
  }
  result(status: CommentStatus): ListState {
    const all = this.lists.all.data;
    if (status === 'pending' && all?.nextCursor === null) {
      return { data: { ...all, comments: all.comments.filter(comment => comment.status === 'pending') } };
    }
    return this.lists[status];
  }
  summary() {
    if (!this.active || this.mutating || !this.key || this.pending !== undefined || this.countRequest || Object.values(this.lists).some(list => list.request)) return;
    const sequence = ++this.countSequence;
    const request = api<{ pending: number }>('/comments/summary', 'GET', undefined, false, this.workspaceId)
      .then(value => {
        if (this.countRequest !== request || sequence !== this.countSequence) return;
        this.pending = value.pending;
        this.changed();
      }).catch(() => {}).finally(() => { if (this.countRequest === request) this.countRequest = undefined; });
    this.countRequest = request;
  }
  load(status: CommentStatus, options: { more?: boolean; force?: boolean } = {}) {
    const list = this.lists[status];
    if (!this.active || this.mutating || !this.key || list.request) return list.request;
    if (!options.force && !options.more && this.lists.all.data?.nextCursor === null) return;
    const cursor = options.more ? list.data?.nextCursor : undefined;
    if (options.more && !cursor) return;
    list.error = undefined;
    const sequence = ++this.countSequence;
    const request = api<ManagedComments>(`/comments?status=${status}${cursor ? '&cursor=' + encodeURIComponent(cursor) : ''}`, 'GET', undefined, false, this.workspaceId)
      .then(value => {
        if (this.lists[status] !== list || list.request !== request) return;
        list.data = cursor && list.data ? { ...value, comments: [...list.data.comments, ...value.comments] } : value;
        const complete = status === 'all' && list.data.nextCursor === null;
        if (complete) this.lists.pending = {};
        if (complete || sequence >= this.committedCountSequence) {
          this.committedCountSequence = Math.max(sequence, this.committedCountSequence);
          this.pending = value.pending;
        }
      }).catch(error => {
        if (this.lists[status] === list && list.request === request) list.error = error.message;
      }).finally(() => {
        if (this.lists[status] !== list || list.request !== request) return;
        list.request = undefined;
        this.changed();
      });
    list.request = request;
    this.changed();
    return request;
  }
  invalidate() {
    this.generation++;
    this.lists = { all: {}, pending: {} };
    this.countRequest = undefined;
    this.countSequence++;
    this.pending = undefined;
    this.changed();
  }
}

export function useCommentsCache(cache: CommentsCache) {
  useSyncExternalStore(cache.subscribe, cache.snapshot);
  return cache;
}
