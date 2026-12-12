export type Connection = { port: number; token: string; pid: number; owner: string };
type Call = (connection: Connection, command: Record<string, unknown>) => Promise<unknown>;
type Options = { find(): Promise<Connection | undefined>; start(): Promise<Connection>; call: Call };

export class LocalStudio {
  private connection?: Promise<Connection>;
  private owned?: number;
  private sessions = new Set<string>();
  constructor(options: Options) { this.options = options; }
  private readonly options: Options;

  private async connect() {
    const existing = await this.options.find();
    if (existing) return existing;
    const started = await this.options.start();
    this.owned = started.pid;
    return started;
  }

  async call(session: string, command: Record<string, unknown>) {
    const connection = await (this.connection ??= this.connect().catch(error => { this.connection = undefined; throw error; }));
    this.sessions.add(session);
    try { return await this.options.call(connection, { ...command, ...('session' in command ? { session } : {}) }); }
    catch (error) { if (error instanceof TypeError) this.connection = undefined; throw error; }
  }

  async end(session: string) {
    if (!this.sessions.delete(session)) return;
    const connection = await this.connection;
    if (connection) await this.options.call(connection, { action: 'end-session', session });
  }

  async dispose() {
    const connection = await this.connection;
    for (const session of this.sessions) await this.end(session);
    this.connection = undefined;
    if (connection && connection.pid === this.owned) await this.options.call(connection, { action: 'shutdown' });
  }
}
