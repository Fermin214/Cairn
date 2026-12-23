import { useSyncExternalStore } from 'react';
import type { ManagedComments, Overview } from '../contracts.ts';
import { api } from './api.ts';

export type CommentStatus = 'all' | 'pending';
type ListState = { data?: ManagedComments; request?: Promise<void>; requestCursor?: string; error?: string; sequence?: number; complete?: boolean };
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
    if (status === 'pending' && all && this.lists.all.complete) {
      return { data: { ...all, comments: all.comments.filter(comment => comment.status === 'pending') } };
    }
    return this.lists[status];
  }
  summary(force = false) {
    if (!this.active || this.mutating || !this.key || (!force && this.pending !== undefined) || this.countRequest || Object.values(this.lists).some(list => list.request)) return;
    const sequence = ++this.countSequence;
    const request = api<{ pending?: number }>('/comments/summary', 'GET', undefined, false, this.workspaceId)
      .then(value => {
        if (this.countRequest !== request || sequence !== this.countSequence || value.pending === undefined) return;
        this.committedCountSequence = sequence;
        if (this.lists.all.data?.pending !== value.pending) this.lists.all.complete = false;
        this.pending = value.pending;
        this.changed();
      }).catch(() => {}).finally(() => { if (this.countRequest === request) this.countRequest = undefined; });
    this.countRequest = request;
    return request;
  }
  load(status: CommentStatus, options: { more?: boolean; force?: boolean } = {}): Promise<void> | undefined {
    const list = this.lists[status];
    if (!this.active || this.mutating || !this.key) return;
    if (list.request && !(options.force && list.requestCursor)) return list.request;
    if (!options.force && !options.more && this.lists.all.complete) return;
    const cursor = options.more ? list.data?.nextCursor : undefined;
    if (options.more && !cursor) return;
    list.error = undefined;
    const sequence = ++this.countSequence;
    list.sequence = sequence;
    let restart = false;
    const request = api<ManagedComments>(`/comments?status=${status}${cursor ? '&cursor=' + encodeURIComponent(cursor) : ''}`, 'GET', undefined, false, this.workspaceId)
      .then(value => {
        if (this.lists[status] !== list || list.request !== request) return;
        const previous = cursor ? list.data : undefined;
        const comments = previous ? [...previous.comments, ...value.comments] : value.comments;
        const expected = status === 'all' ? value.total : value.pending;
        const coherent = new Set(comments.map(comment => comment.id)).size === comments.length
          && (!previous || previous.total === value.total && previous.pending === value.pending)
          && (value.nextCursor !== null || comments.length === expected
            && (status === 'pending' || comments.filter(comment => comment.status === 'pending').length === value.pending));
        if (!coherent && previous) {
          restart = true;
          list.complete = false;
        } else {
          list.data = { ...value, comments };
        }
        const current = sequence >= this.committedCountSequence;
        if (status === 'all') {
          const pendingList = this.lists.pending;
          const newerPending = (pendingList.sequence ?? 0) > sequence;
          list.complete = coherent && value.nextCursor === null && current && !newerPending;
          if (value.nextCursor === null && !current) restart = true;
          if (list.complete) this.lists.pending = {};
        } else if (sequence > (this.lists.all.sequence ?? 0)) {
          this.lists.all.complete = false;
        }
        if (current) {
          this.committedCountSequence = sequence;
          this.pending = value.pending;
        }
      }).catch(error => {
        if (this.lists[status] === list && list.request === request) list.error = error.message;
      }).finally(() => {
        if (this.lists[status] !== list || list.request !== request) return;
        list.request = undefined;
        list.requestCursor = undefined;
        if (restart) return this.load(status, { force: true });
        this.changed();
      });
    list.request = request;
    list.requestCursor = cursor ?? undefined;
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
