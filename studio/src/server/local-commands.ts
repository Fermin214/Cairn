import { cloudVersion } from './cloudflare.ts';
import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { z } from 'zod';
import { hash, readJson, StudioError } from './fs-utils.ts';
import { MediaLibrary } from './media.ts';
import { syncWriting, writingPaths } from './writing-sources.ts';
import { CandidatePreview, candidateInput, prepareCandidate, UnresolvedPublishDependencies } from './candidate.ts';
import { discardSession, editsInput, cleanupStaleProposals, listProposals, readField, readProposal, runEdit } from './edits.ts';
import { preferenceCommandInput, runPreferenceCommand } from './preferences.ts';
import { publicationStatus } from './publication-state.ts';
import { privateDirectory } from './local-settings.ts';
import type { Preview } from './preview.ts';
import type { ContentStore } from './store.ts';
import { isExampleWorkspace } from './workspace.ts';
import { operationId, sessionSchema, targetLabel } from '@cairn/shared';

export const connectionSchema = z.object({ port: z.number().int().min(1).max(65535), token: z.string().regex(/^[a-f\d]{64}$/),
  pid: z.number().int().positive(), owner: z.enum(['studio', 'cli', 'plugin']) });
export type Connection = z.infer<typeof connectionSchema>;
export const localCommand = z.union([editsInput, z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('status') }),
  z.strictObject({ action: z.literal('preview'), session: sessionSchema.default('local'), proposal: operationId.optional(), route: z.string().max(400).optional(), scrollY: z.number().min(0).optional() }),
  z.strictObject({ action: z.literal('preview-stop') }),
  z.strictObject({ action: z.literal('publish-prepare'), input: candidateInput }),
  z.strictObject({ action: z.literal('preferences'), input: preferenceCommandInput }),
  z.strictObject({ action: z.literal('shutdown') }),
])]);
export type LocalCommand = z.input<typeof localCommand>;

export function connectionFile(store: ContentStore) { return store.path('.cairn/studio-session.json'); }
export function connectionFor(store: ContentStore) {
  const path = connectionFile(store);
  if (existsSync(path)) return connectionSchema.parse(readJson(path));
}

export async function sendLocal(connection: Connection, command: LocalCommand) {
  const response = await fetch(`http://127.0.0.1:${connection.port}/local/cairn`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${connection.token}` }, body: JSON.stringify(command),
  });
  const data = await response.json();
  if (!response.ok) throw new StudioError(response.status, data.message);
  return data;
}

export function siteStatus(store: ContentStore) {
  const site = store.site();
  const count = (collection: 'articles' | 'gallery') => {
    const path = store.path(collection);
    return existsSync(path) ? readdirSync(path, { withFileTypes: true }).filter(entry => entry.isDirectory()).length : 0;
  };
  return { id: hash(store.root), name: site.name, bilingual: site.bilingual, url: site.url || null,
    publication: publicationStatus(store).state, counts: { articles: count('articles'), gallery: count('gallery') },
    example: isExampleWorkspace(store.root) };
}

export class LocalCommands {
  readonly visitor = new CandidatePreview();
  private binding?: { store: ContentStore; connection: Connection };
  private sessions = new Set<string>();
  private studioWindows = new Set<string>();

  openedStudio(windowId = 'default') { this.studioWindows.add(windowId); }
  closedStudio(windowId = 'default') { this.studioWindows.delete(windowId); }

  bind(store: ContentStore, port: number, owner: Connection['owner']) {
    this.unbind();
    if (isExampleWorkspace(store.root)) return;
    cleanupStaleProposals(store);
    const connection = { port, owner, token: randomBytes(32).toString('hex'), pid: process.pid };
    privateDirectory(store.root);
    writeFileSync(connectionFile(store), JSON.stringify(connection), { mode: 0o600 });
    this.binding = { store, connection };
  }

  unbind() {
    const binding = this.binding;
    this.binding = undefined;
    if (binding) {
      const { store, connection } = binding;
      if (connectionFor(store)?.token === connection.token) rmSync(connectionFile(store), { force: true });
      for (const session of this.sessions) discardSession(store, session);
    }
    this.sessions.clear();
    this.studioWindows.clear();
  }

  async run(store: ContentStore, preview: Preview, header: string | undefined, input: unknown) {
    const binding = this.binding;
    if (binding?.store !== store || header !== `Bearer ${binding.connection.token}`) {
      throw new StudioError(403, '工作台的站点连接已失效，请重新连接');
    }
    const command = localCommand.parse(input);
    switch (command.action) {
      case 'status': return siteStatus(store);
      case 'preview': {
        const proposal = command.proposal && readProposal(store, command.proposal);
        if (proposal && (proposal.session !== command.session || proposal.siteId !== hash(store.root))) throw new StudioError(403, '提案属于另一个站点或会话');
        await syncWriting(new MediaLibrary(store, false));
        const base = await preview.start(store.root, writingPaths(store));
        const address = new URL(command.route ? command.route.replace(/^\/+/, '') : '', base);
        if (proposal) {
          address.searchParams.set('cairn-proposal', proposal.id);
          address.searchParams.set('cairn-session', command.session);
        }
        const hashParams = new URLSearchParams({ 'cairn-session': command.session });
        if (command.scrollY !== undefined && command.scrollY > 0) hashParams.set('cairn-scroll', String(Math.round(command.scrollY)));
        address.hash = hashParams.toString();
        if (this.binding !== binding) throw new StudioError(403, '工作台的站点连接已失效，请重新连接');
        this.sessions.add(command.session);
        return {
          url: address.href,
          studioUrl: `http://127.0.0.1:${binding.connection.port}/`,
          siteId: hash(store.root),
          session: command.session,
          proposals: listProposals(store, command.session, this.sessions).map(item => ({ id: item.id, label: item.label, count: item.changes.length })),
          viewState: preview.viewState(command.session) ?? null,
        };
      }
      case 'preview-stop': await preview.stop(); await this.visitor.stop(); return { stopped: true };
      case 'selection': {
        if (command.clear) {
          preview.clearSelection(command.session);
          return { selection: null, viewState: preview.viewState(command.session) ?? null };
        }
        const selection = preview.selection(command.session);
        if (!selection) return { selection: null, viewState: preview.viewState(command.session) ?? null };
        return {
          selection: { ...selection, label: selection.label ?? targetLabel(selection.target, selection.displayedLocale) },
          current: readField(store, selection.target),
          siteId: hash(store.root),
          viewState: preview.viewState(command.session) ?? null,
        };
      }
      case 'end-session': {
        this.sessions.delete(command.session);
        preview.clearSelection(command.session);
        return runEdit(store, command, this.sessions);
      }
      case 'preferences': {
        if (isExampleWorkspace(store.root) && command.input.subaction !== 'get') throw new StudioError(403, '请先建立自己的站点');
        return runPreferenceCommand(store, command.input);
      }
      case 'publish-prepare': {
        try { return await prepareCandidate(store, this.visitor, command.input, cloudVersion); }
        catch (error) {
          if (!(error instanceof UnresolvedPublishDependencies)) throw error;
          return { status: 'needs-resolutions', dependencies: error.dependencies };
        }
      }
      case 'shutdown': {
        if (!this.binding || this.binding.connection.owner === 'studio') throw new StudioError(403, '请从工作台关闭此进程');
        return { shutdown: !this.sessions.size && !(this.binding.connection.owner === 'plugin' && this.studioWindows.size > 0) };
      }
      default: {
        if (isExampleWorkspace(store.root) && command.action !== 'read') throw new StudioError(403, '请先建立自己的站点');
        const result = runEdit(store, command, this.sessions);
        if (command.action === 'apply') {
          const remaining = result && typeof result === 'object' && 'remaining' in result ? Number(result.remaining) : 0;
          await preview.notifyContentChanged(remaining === 0 ? { clearedProposal: command.id } : undefined);
        } else if (command.action === 'undo') {
          await preview.notifyContentChanged();
        }
        return result;
      }
    }
  }
}
