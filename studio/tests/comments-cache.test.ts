import { beforeEach, expect, it, vi } from 'vitest';
import type { ManagedComment, ManagedComments } from '../src/contracts.ts';
import { CommentsCache } from '../src/client/comments-cache.ts';
import { api } from '../src/client/api.ts';

vi.mock('../src/client/api.ts', () => ({ api: vi.fn() }));
const requests = vi.mocked(api);
const row = (id: number, status = 'approved') => ({ id: String(id), status } as ManagedComment);
const result = (comments: ManagedComment[], nextCursor: string | null = null, pending = 0, total = comments.length): ManagedComments => ({ comments, nextCursor, pending, total });
beforeEach(() => requests.mockReset());

it('keeps the initial request singular and filters a complete 31-row list locally', async () => {
  const cache = new CommentsCache('workspace', 'receipt');
  requests.mockResolvedValueOnce(result(Array.from({ length: 30 }, (_, i) => row(i)), '30_29', 1, 31));
  const first = cache.load('all');
  cache.summary();
  expect(cache.load('all')).toBe(first);
  await first;
  expect(requests).toHaveBeenCalledTimes(1);
  requests.mockResolvedValueOnce(result([row(30, 'pending')], null, 1, 31));
  await cache.load('all', { more: true });
  expect(cache.result('all').data?.comments).toHaveLength(31);
  expect(cache.result('pending').data?.comments).toEqual([row(30, 'pending')]);
  await cache.load('pending');
  await cache.load('all');
  cache.summary();
  expect(requests).toHaveBeenCalledTimes(2);
  expect(cache.pending).toBe(1);
});

it('replaces stale pages and ignores in-flight responses after writes or a receipt change', async () => {
  const cache = new CommentsCache('workspace', 'receipt');
  let resolve!: (value: ManagedComments) => void;
  requests.mockImplementationOnce(() => new Promise<ManagedComments>(done => { resolve = done; }));
  const old = cache.load('pending');
  cache.invalidate();
  requests.mockResolvedValueOnce(result([row(1)], null, 0));
  await cache.load('all', { force: true });
  resolve(result([row(2, 'pending')], null, 1));
  await old;
  expect(cache.pending).toBe(0);
  expect(cache.result('pending').data?.comments).toEqual([]);
  requests.mockImplementationOnce(() => new Promise<ManagedComments>(done => { resolve = done; }));
  const late = cache.load('all', { force: true });
  cache.dispose();
  resolve(result([row(3, 'pending')], null, 1));
  await late;
  cache.summary();
  await cache.load('all');
  expect(cache.result('all').data).toBeUndefined();
  expect(cache.pending).toBeUndefined();
  expect(requests).toHaveBeenCalledTimes(3);
});

it('invalidates old tail pages and holds reads during writes', async () => {
  const cache = new CommentsCache('workspace', 'receipt');
  requests.mockResolvedValueOnce(result([row(1), row(2)], '2_2', 0, 4));
  await cache.load('all');
  requests.mockResolvedValueOnce(result([row(3)], '3_3', 0, 4));
  await cache.load('all', { more: true });
  requests.mockResolvedValueOnce(result([row(4)], '4_4'));
  await cache.load('all');
  expect(cache.result('all').data?.comments).toEqual([row(4)]);
  cache.mutating = true;
  cache.invalidate();
  await cache.load('all');
  cache.summary();
  expect(requests).toHaveBeenCalledTimes(3);
  cache.mutating = false;
  requests.mockResolvedValueOnce(result([row(4)]));
  await cache.load('all');
  expect(cache.pending).toBe(0);
});

it('revalidates on entry while retaining the visible list and discarding obsolete pages', async () => {
  const cache = new CommentsCache('workspace', 'receipt');
  requests.mockResolvedValueOnce(result([row(1)], null, 0));
  await cache.load('all');
  requests.mockResolvedValueOnce({ pending: 1 });
  await cache.summary(true);
  expect(cache.pending).toBe(1);
  let resolve!: (value: ManagedComments) => void;
  requests.mockImplementationOnce(() => new Promise<ManagedComments>(done => { resolve = done; }));
  const refresh = cache.load('all', { force: true });
  expect(cache.result('all').data?.comments).toEqual([row(1)]);
  expect(cache.load('all')).toBe(refresh);
  resolve(result([row(2, 'pending'), row(1)], null, 1));
  await refresh;
  await cache.load('pending');
  await cache.load('all');
  expect(cache.result('pending').data?.comments).toEqual([row(2, 'pending')]);
  expect(requests).toHaveBeenCalledTimes(3);
});

it('preserves a newer pending response when an older all response arrives last', async () => {
  const cache = new CommentsCache('workspace', 'receipt');
  let resolve!: (value: ManagedComments) => void;
  requests.mockImplementationOnce(() => new Promise<ManagedComments>(done => { resolve = done; }));
  const older = cache.load('all');
  requests.mockResolvedValueOnce(result([row(2, 'pending')], null, 1, 2));
  await cache.load('pending');
  let refresh!: (value: ManagedComments) => void;
  requests.mockImplementationOnce(() => new Promise<ManagedComments>(done => { refresh = done; }));
  resolve(result([row(1)]));
  await vi.waitFor(() => expect(requests).toHaveBeenCalledTimes(3));
  expect(cache.pending).toBe(1);
  expect(cache.result('pending').data?.comments).toEqual([row(2, 'pending')]);
  refresh(result([row(2, 'pending'), row(1)], null, 1));
  await older;
  await cache.load('all');
  await cache.load('pending');
  expect(requests).toHaveBeenCalledTimes(3);
});

it.each(['approved', 'pending'])('restarts pagination when a new %s comment appears before the cursor', async status => {
  const cache = new CommentsCache('workspace', 'receipt');
  const first = Array.from({ length: 30 }, (_, i) => row(i + 1));
  const newest = row(0, status);
  const pending = Number(status === 'pending');
  requests.mockResolvedValueOnce(result(first, '30_30', 0, 31));
  await cache.load('all');
  requests.mockResolvedValueOnce(result([row(31)], null, pending, 32));
  requests.mockResolvedValueOnce(result([newest, ...first.slice(0, 29)], '29_29', pending, 32));
  await cache.load('all', { more: true });
  expect(requests).toHaveBeenCalledTimes(3);
  expect(cache.result('all').data?.comments[0]).toEqual(newest);
  expect(cache.result('pending').data).toBeUndefined();
  requests.mockResolvedValueOnce(result([row(30), row(31)], null, pending, 32));
  await cache.load('all', { more: true });
  expect(cache.result('all').data?.comments).toHaveLength(32);
  expect(cache.result('pending').data?.comments).toEqual(pending ? [newest] : []);
  await cache.load('pending');
  expect(requests).toHaveBeenCalledTimes(4);
});

it('revalidates the first page on reentry even if a previous tail request remains in flight', async () => {
  const cache = new CommentsCache('workspace', 'receipt');
  requests.mockResolvedValueOnce(result([row(1)], '1_1', 0, 2));
  await cache.load('all');
  let resolve!: (value: ManagedComments) => void;
  requests.mockImplementationOnce(() => new Promise<ManagedComments>(done => { resolve = done; }));
  const tail = cache.load('all', { more: true });
  requests.mockResolvedValueOnce(result([row(3)], '3_3', 0, 3));
  await cache.load('all', { force: true });
  resolve(result([row(2)], null, 0, 2));
  await tail;
  expect(cache.result('all').data?.comments).toEqual([row(3)]);
  expect(requests).toHaveBeenCalledTimes(3);
});

it('retains the last successful count when revalidation fails and retries on the next entry', async () => {
  const cache = new CommentsCache('workspace', 'receipt');
  requests.mockResolvedValueOnce({ pending: 2 });
  await cache.summary();
  requests.mockResolvedValueOnce({});
  await cache.summary(true);
  expect(cache.pending).toBe(2);
  requests.mockResolvedValueOnce({ pending: 3 });
  await cache.summary(true);
  expect(cache.pending).toBe(3);
});
