import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { once } from 'node:events';
import { z } from 'zod';
import { repositoryRoot, sessionSchema, targetSchema } from '@cairn/shared';

const site = join(repositoryRoot, 'site');
const require = createRequire(join(site, 'package.json'));

const clearedSelection = z.object({ session: sessionSchema, clear: z.literal(true) });
const viewStateSchema = z.object({
  session: sessionSchema,
  route: z.string().max(400).optional(),
  locale: z.enum(['zh', 'en']).optional(),
  scrollY: z.number().min(0).optional(),
  proposal: z.string().optional(),
});
const selectionSchema = z.object({
  session: sessionSchema,
  target: targetSchema,
  baseRevision: z.string(),
  displayedLocale: z.enum(['zh', 'en']),
  label: z.string().max(120).optional(),
});

type SelectionData = z.infer<typeof selectionSchema> & { sharedAt: number };
type PendingSelection = { data: SelectionData; expires: number; claimedBy?: string; consumedBy?: string };

export class Preview {
  private readonly writingChanged?: () => void;
  constructor(writingChanged?: () => void) { this.writingChanged = writingChanged; }
  private child?: ChildProcess;
  private directory?: string;
  private writingPaths: string[] = [];
  private selections = new Map<string, PendingSelection>();
  private sharedAt = 0;
  private viewStates = new Map<string, { route?: string; locale?: 'zh' | 'en'; scrollY?: number; proposal?: string }>();
  private invalidationSeq = 0;
  private invalidationWaiters = new Map<number, () => void>();

  private pending(session: string) {
    const selection = this.selections.get(session);
    if (selection && selection.expires > Date.now()) return selection;
    this.selections.delete(session);
  }

  private selectionFor(session: string) {
    const own = this.pending(session);
    if (own) return own;
    const shared = this.pending('local');
    if (!shared || shared.consumedBy && shared.consumedBy !== session) return;
    return shared;
  }

  selection(session: string) {
    const selection = this.selectionFor(session);
    if (selection) return { ...selection.data, consumed: Boolean(selection.consumedBy) };
  }

  shareSelection(data: z.infer<typeof selectionSchema>) {
    this.sharedAt = Math.max(Date.now(), this.sharedAt + 1);
    this.selections.set(data.session, { data: { ...data, sharedAt: this.sharedAt }, expires: Date.now() + 30 * 60_000 });
  }

  quoteSelection(session: string, { sharedAt, baseRevision, result }: { sharedAt: number; baseRevision: string; result: 'claim' | 'consumed' | 'retry' }) {
    const selection = this.selectionFor(session);
    if (!selection || selection.consumedBy || selection.data.sharedAt !== sharedAt || selection.data.baseRevision !== baseRevision) return false;
    if (result === 'claim') {
      if (selection.claimedBy) return false;
      selection.claimedBy = session;
    } else {
      if (selection.claimedBy !== session) return false;
      selection.claimedBy = undefined;
      if (result === 'consumed') selection.consumedBy = session;
    }
    return true;
  }

  viewState(session: string) { return this.viewStates.get(session); }

  clearSelection(session: string, includeShared = false) {
    const owner = (includeShared ? this.selectionFor(session)?.data.session : undefined) ?? session;
    const existed = this.selections.delete(owner);
    if (existed && this.child?.connected) this.child.send({ type: 'selection-cleared', session: owner });
  }

  endSession(session: string) {
    this.clearSelection(session);
    this.viewStates.delete(session);
    const shared = this.pending('local');
    if (shared?.claimedBy === session) shared.claimedBy = undefined;
  }

  notifyContentChanged(options?: { clearedProposal?: string }): Promise<void> {
    const child = this.child;
    if (!child?.connected) return Promise.resolve();
    const seq = ++this.invalidationSeq;
    return new Promise<void>(resolve => {
      const done = () => {
        clearTimeout(timer);
        this.invalidationWaiters.delete(seq);
        resolve();
      };
      const timer = setTimeout(done, 500);
      this.invalidationWaiters.set(seq, done);
      try {
        child.send({ type: 'content-changed', seq, clearedProposal: options?.clearedProposal });
      } catch {
        done();
      }
    });
  }
  private changing: Promise<unknown> = Promise.resolve();
  url?: string;

  start(contentDirectory: string, writingPaths: string[] = []) {
    const task = this.changing.catch(() => {}).then(() => this.open(contentDirectory, writingPaths));
    this.changing = task;
    return task;
  }

  private async open(contentDirectory: string, writingPaths: string[]) {
    if (this.url && this.directory === contentDirectory && JSON.stringify(this.writingPaths) === JSON.stringify(writingPaths)) return this.url;
    await this.close();
    const astroPackage = require.resolve('astro/package.json');
    const astro = join(dirname(astroPackage), require(astroPackage).bin.astro);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CAIRN_CONTENT_DIR: contentDirectory,
      CAIRN_PREVIEW_DRAFTS: '1',
      CAIRN_PREVIEW_WRITING: JSON.stringify(writingPaths),
      ASTRO_DEV_BACKGROUND: '0',
      ASTRO_TELEMETRY_DISABLED: '1',
      NO_COLOR: '1',
    };
    for (const key of Object.keys(env)) {
      if (key === 'VITEST' || key.startsWith('VITEST_')) delete env[key];
    }
    const child = spawn(process.execPath, [astro, 'dev', '--host', '127.0.0.1', '--port', process.env.CAIRN_PREVIEW_PORT || '4323'], {
      cwd: site, env,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true,
    });
    this.child = child;
    this.directory = contentDirectory;
    this.writingPaths = writingPaths;
    child.on('message', (message: { type?: string; data?: unknown; seq?: number }) => {
      if (child !== this.child) return;
      if (message?.type === 'content-invalidated' && typeof message.seq === 'number') {
        this.invalidationWaiters.get(message.seq)?.();
        return;
      }
      if (message?.type === 'writing-change') { this.writingChanged?.(); return; }
      if (message?.type !== 'selection') return;
      const view = viewStateSchema.safeParse(message.data);
      if (view.success && (view.data.route !== undefined || view.data.locale !== undefined || view.data.scrollY !== undefined || view.data.proposal !== undefined)) {
        const previous = this.viewStates.get(view.data.session);
        this.viewStates.set(view.data.session, {
          route: view.data.route ?? previous?.route,
          locale: view.data.locale ?? previous?.locale,
          scrollY: view.data.scrollY ?? previous?.scrollY,
          proposal: view.data.proposal,
        });
      }
      const cleared = clearedSelection.safeParse(message.data);
      if (cleared.success) { this.clearSelection(cleared.data.session); return; }
      const selection = selectionSchema.safeParse(message.data);
      if (selection.success) this.shareSelection(selection.data);
    });
    child.once('close', () => { if (child === this.child) { this.child = undefined; this.url = undefined; } });
    try {
      return await new Promise<string>((resolve, reject) => {
        let output = '';
        const timeout = setTimeout(() => reject(new Error('本地预览启动超时')), 30_000);
        child.once('error', reject);
        child.once('close', () => {
          clearTimeout(timeout);
          const message = output.trim();
          const detail = message.startsWith('Another astro dev server is already running.')
            ? message.split(/\r?\n\s*Location:/, 1)[0]
            : message;
          reject(new Error(detail || '本地预览已退出'));
        });
        child.stderr!.on('data', chunk => { output += chunk; });
        child.stdout!.on('data', chunk => {
          if (this.url) return;
          output += chunk;
          const url = output.match(/http:\/\/(?:127\.0\.0\.1|localhost):\d+\//)?.[0];
          if (url) { clearTimeout(timeout); this.url = url.replace('localhost', '127.0.0.1'); resolve(this.url); }
        });
      });
    } catch (error) { await this.close(); throw error; }
  }

  stop() {
    return this.changing = this.changing.catch(() => {}).then(() => this.close());
  }

  private async close() {
    this.selections.clear();
    this.viewStates.clear();
    for (const done of [...this.invalidationWaiters.values()]) done();
    this.invalidationWaiters.clear();
    const child = this.child;
    if (!child) return;
    child.kill();
    await once(child, 'close');
  }
}
