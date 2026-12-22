import { beforeEach, expect, it, vi } from 'vitest';
import type { ManagedComment, ManagedComments } from '../src/contracts.ts';
import { CommentsCache } from '../src/client/comments-cache.ts';
import { api } from '../src/client/api.ts';

vi.mock('../src/client/api.ts', () => ({ api: vi.fn() }));
const requests = vi.mocked(api);
const row = (id: number, status = 'approved') => ({ id: String(id), status } as ManagedComment);
const result = (comments: ManagedComment[], nextCursor: string | null = null, pending = 0): ManagedComments => ({ comments, nextCursor, pending });
beforeEach(() => requests.mockReset());

it('keeps the initial request singular and filters a complete 31-row list locally', async () => {
  const cache = new CommentsCache('workspace', 'receipt');
  requests.mockResolvedValueOnce(result(Array.from({ length: 30 }, (_, i) => row(i)), '30_29', 1));
  const first = cache.load('all');
  cache.summary();
  expect(cache.load('all')).toBe(first);
  await first;
  expect(requests).toHaveBeenCalledTimes(1);
  requests.mockResolvedValueOnce(result([row(30, 'pending')], null, 1));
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
  requests.mockResolvedValueOnce(result([row(1), row(2)], '2_2'));
  await cache.load('all');
  requests.mockResolvedValueOnce(result([row(3)], '3_3'));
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
