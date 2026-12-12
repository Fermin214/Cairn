export type Connection = { port: number; token: string; pid: number; owner: string };
type Call = (connection: Connection, command: Record<string, unknown>) => Promise<unknown>;
type Options = { find(): Promise<Connection | undefined>; start(): Promise<Connection>; call: Call };

export class ConnectionRejected extends Error {}
export const disconnected = (error: unknown) => error instanceof ConnectionRejected || error instanceof TypeError;

export class LocalStudio {
  private connection?: Promise<Connection>;
  private owned?: number;
  private sessions = new Set<string>();
  constructor(options: Options) { this.options = options; }
  private readonly options: Options;

  private async connect() {
    const existing = await this.options.find();
    if (existing) {
      this.owned = existing.owner === 'plugin' ? existing.pid : undefined;
      return existing;
    }
    const started = await this.options.start();
    this.owned = started.pid;
    return started;
  }

  reset() {
    this.connection = undefined;
    this.owned = undefined;
  }

  async call(session: string, command: Record<string, unknown>) {
    const pending = this.connection ??= this.connect().catch(error => { this.connection = undefined; throw error; });
    const connection = await pending;
    this.sessions.add(session);
    try { return await this.options.call(connection, { ...command, ...('session' in command ? { session } : {}) }); }
    catch (error) { if (disconnected(error) && this.connection === pending) this.connection = undefined; throw error; }
  }

  async end(session: string, shutdownIfLast = true) {
    if (!this.sessions.delete(session)) return;
    const connection = await this.connection;
    if (connection) {
      await this.options.call(connection, { action: 'end-session', session }).catch(error => {
        if (!disconnected(error)) throw error;
      });
      if (shutdownIfLast && !this.sessions.size && connection.pid === this.owned) {
        const reply = await this.options.call(connection, { action: 'shutdown' }).catch(error => {
          if (!disconnected(error)) throw error;
        }) as { shutdown?: boolean } | undefined;
        if (!reply || reply.shutdown !== false) {
          this.connection = undefined;
          this.owned = undefined;
        }
      }
    }
  }

  async dispose() {
    const connection = await this.connection;
    for (const session of [...this.sessions]) await this.end(session, false);
    this.connection = undefined;
    const owned = this.owned;
    this.owned = undefined;
    if (connection && connection.pid === owned) await this.options.call(connection, { action: 'shutdown' }).catch(error => {
      if (!disconnected(error)) throw error;
    });
  }
}
