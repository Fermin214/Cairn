import type { ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import { z } from 'zod';
import { sessionSchema, targetSchema } from '@cairn/shared/operations';
import { assertSiteEngineCurrent, draftEntryFor, engineClientDirectory, ensureSiteEngine } from '@cairn/site/engine';
import type { ContentStore } from './store.ts';

const clearedSelection = z.object({ session: sessionSchema, clear: z.literal(true) });
const viewStateSchema = z.object({
  session: sessionSchema,
  route: z.string().max(400).optional(),
  locale: z.enum(['zh', 'en']).optional(),
  scrollY: z.number().min(0).optional(),
});
const selectionSchema = z.object({
  session: sessionSchema,
  target: targetSchema,
  route: z.string().max(400),
  excerpt: z.string().max(300),
});

type SelectionData = z.infer<typeof selectionSchema> & { shareId: number };
type PendingSelection = { data: SelectionData; expires: number; claimedBy?: string; consumedBy?: string };

export class Preview {
  private readonly assistantPreview: boolean;
  private server?: ReturnType<typeof Fastify>;
  private selections = new Map<string, PendingSelection>();
  private shareId = 0;
  private viewStates = new Map<string, { route?: string; locale?: 'zh' | 'en'; scrollY?: number }>();
  private eventClients = new Set<ServerResponse>();

  constructor(assistantPreview = false) {
    this.assistantPreview = assistantPreview;
  }

  private pending(session: string) {
    const selection = this.selections.get(session);
    if (selection && selection.expires > Date.now()) return selection;
    this.selections.delete(session);
  }

  private selectionFor(session: string) {
    return this.pending(session) ?? this.pending('local');
  }

  selection(session: string) {
    const selection = this.selectionFor(session);
    return { selection: selection?.data ?? null, consumed: !!selection?.consumedBy };
  }

  shareSelection(data: z.infer<typeof selectionSchema>) {
    this.shareId++;
    this.selections.set(data.session, { data: { ...data, shareId: this.shareId }, expires: Date.now() + 30 * 60_000 });
  }

  quoteSelection(session: string, shareId: number, result: 'claim' | 'consumed' | 'retry') {
    const selection = this.selectionFor(session);
    if (!selection || selection.consumedBy || selection.data.shareId !== shareId) return false;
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
    if (existed) this.sendEvent('selection-cleared', { session: owner });
  }

  endSession(session: string) {
    this.clearSelection(session);
    this.viewStates.delete(session);
    const shared = this.pending('local');
    if (shared?.claimedBy === session) shared.claimedBy = undefined;
  }

  private sendEvent(event: string, data = {}) {
    for (const client of this.eventClients) client.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  notifyContentChanged(canvas: 'reload' | 'copy' | 'theme' = 'reload') { this.sendEvent('content-changed', { canvas }); }
  private changing: Promise<unknown> = Promise.resolve();
  private starting?: Promise<string>;
  private homepage?: { content: ReturnType<ContentStore['previewContent']>; html: Promise<string> };
  url?: string;
  instanceId?: string;

  start(store: ContentStore) {
    if (this.starting) return this.starting;
    const task = this.changing.catch(() => {}).then(() => this.open(store));
    this.changing = task;
    this.starting = task;
    const clear = () => { if (this.starting === task) this.starting = undefined; };
    void task.then(clear, clear);
    return task;
  }

  async warm(store: ContentStore) {
    await this.start(store);
    await this.homepage?.html;
  }

  private async open(store: ContentStore) {
    if (this.url) return this.url;
    const engine = await ensureSiteEngine();
    await this.close();
    const server = Fastify({ bodyLimit: 4096, logger: false });
    this.server = server;
    server.addHook('onRequest', async (request, reply) => {
      if (!/^(?:127\.0\.0\.1|localhost)(?::\d+)?$/i.test(request.headers.host ?? '')) return reply.code(403).send();
      assertSiteEngineCurrent();
    });
    server.addHook('preClose', async () => { for (const client of this.eventClients) client.end(); this.eventClients.clear(); });
    server.get('/__cairn_events', (_request, reply) => {
      reply.hijack();
      reply.raw.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      reply.raw.write(': cairn\n\n');
      this.eventClients.add(reply.raw);
      reply.raw.on('close', () => this.eventClients.delete(reply.raw));
    });
    server.get<{ Querystring: { session?: string } }>('/__cairn_selection', request => ({ active: !!this.pending(request.query.session ?? 'local') }));
    server.post('/__cairn_selection', (request, reply) => {
      if (request.headers.origin !== `http://${request.headers.host}` || request.headers['content-type'] !== 'application/json') return reply.code(403).send();
      const view = viewStateSchema.safeParse(request.body);
      if (view.success && (view.data.route !== undefined || view.data.locale !== undefined || view.data.scrollY !== undefined)) {
        const previous = this.viewStates.get(view.data.session);
        this.viewStates.set(view.data.session, {
          route: view.data.route ?? previous?.route,
          locale: view.data.locale ?? previous?.locale,
          scrollY: view.data.scrollY ?? previous?.scrollY,
        });
      }
      const cleared = clearedSelection.safeParse(request.body);
      if (cleared.success) this.clearSelection(cleared.data.session);
      else {
        const selection = selectionSchema.safeParse(request.body);
        if (selection.success) this.shareSelection(selection.data);
      }
      return reply.code(204).send();
    });
    server.register(fastifyStatic, { root: join(engineClientDirectory, '_astro'), prefix: '/_astro/', decorateReply: false, maxAge: '1y', immutable: true });
    server.setNotFoundHandler(async (request, reply) => {
      if (request.method !== 'GET' && request.method !== 'HEAD') return reply.code(404).send();
      const url = new URL(request.url, `http://${request.headers.host}`);
      const requestedDraft = url.searchParams.get('cairn-draft');
      const path = url.pathname.endsWith('/') ? url.pathname : `${url.pathname}/`;
      const draft = requestedDraft && (requestedDraft === path || path.startsWith('/assets/')) ? draftEntryFor(requestedDraft) : undefined;
      const content = draft ? store.draftContent(draft) : store.previewContent();
      const allowDraftRoute = draft && requestedDraft && (!requestedDraft.startsWith('/en/') || content.site.bilingual)
        ? requestedDraft : undefined;
      const studioCanvas = /^http:\/\/(?:localhost|127\.0\.0\.1):\d+$/.test(url.searchParams.get('cairn-studio') ?? '');
      const session = url.searchParams.get('cairn-session');
      const editSelection = !studioCanvas && (this.assistantPreview || !!session && session !== 'local');
      const etag = request.headers['if-none-match'];
      if (!url.search && url.pathname === '/' && !etag && this.homepage?.content === content) {
        return reply.type('text/html; charset=utf-8').send(await this.homepage.html);
      }
      const response = await engine.render(new Request(url, { method: request.method, headers: etag ? { 'If-None-Match': etag } : undefined }), { content, siteUrl: content.site.url || url.origin,
        previewMode: true, studioCanvas, editSelection, allowDraftRoute });
      return reply.send(response);
    });
    try {
      this.url = `${await server.listen({ host: '127.0.0.1', port: Number(process.env.CAIRN_PREVIEW_PORT ?? 0) })}/`;
      this.instanceId = randomUUID();
      const url = new URL(this.url);
      const content = store.previewContent();
      const html = engine.render(new Request(url), { content, siteUrl: content.site.url || url.origin, previewMode: true,
        studioCanvas: false, editSelection: this.assistantPreview }).then(response => {
        if (!response.ok) throw new Error(`首页预览返回 HTTP ${response.status}`);
        return response.text();
      });
      this.homepage = { content, html };
      void html.catch(() => { if (this.homepage?.html === html) this.homepage = undefined; });
      return this.url;
    } catch (error) { await this.close(); throw error; }
  }

  stop() {
    this.starting = undefined;
    return this.changing = this.changing.catch(() => {}).then(() => this.close());
  }

  private async close() {
    this.selections.clear();
    this.viewStates.clear();
    const server = this.server;
    this.server = undefined;
    this.homepage = undefined;
    this.url = undefined;
    this.instanceId = undefined;
    await server?.close();
  }
}
