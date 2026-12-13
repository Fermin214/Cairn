export type Connection = { port: number; token: string; pid: number; owner: string };
type Call = (connection: Connection, command: Record<string, unknown>) => Promise<unknown>;
type Options = { find(): Promise<Connection | undefined>; start(): Promise<Connection>; call: Call };
type Binding = { connection: Connection; owned: boolean };

export class ConnectionRejected extends Error {}
export const disconnected = (error: unknown) => error instanceof ConnectionRejected || error instanceof TypeError;
export const isReadOnlyCommand = (command: Record<string, unknown>) =>
  ['status', 'list', 'get', 'read', 'proposals'].includes(String(command.action)) ||
  command.action === 'preview' && !command.stop && !command.refresh ||
  command.action === 'selection' && !command.clear ||
  command.action === 'import-notes' && !command.rows ||
  command.action === 'publish-check' && !command.input ||
  command.action === 'preferences' && ['get', 'propose'].includes((command.input as { subaction?: string })?.subaction ?? '');

export class LocalStudio {
  private binding?: Promise<Binding>;
  private sessions = new Set<string>();
  private opening = new Map<string, Promise<unknown>>();
  private generation = 0;
  private draining?: Promise<void>;
  private readonly options: Options;
  constructor(options: Options) { this.options = options; }

  private async connect(): Promise<Binding> {
    const connection = await this.options.find();
    return connection ? { connection, owned: false } : { connection: await this.options.start(), owned: true };
  }

  private async drain(binding: Promise<Binding> | undefined, sessions: string[]) {
    const active = await binding?.catch(() => undefined);
    if (!active) return;
    for (const session of sessions) await this.cleanup(active.connection, { action: 'end-session', session });
    if (active.owned) await this.cleanup(active.connection, { action: 'shutdown' });
  }

  private async cleanup(connection: Connection, command: Record<string, unknown>) {
    return this.options.call(connection, command).catch(error => { if (!disconnected(error)) throw error; });
  }

  reset() {
    this.generation++;
    const binding = this.binding;
    const sessions = [...this.sessions];
    this.binding = undefined;
    this.sessions.clear();
    const draining = (this.draining ?? Promise.resolve()).then(() => this.drain(binding, sessions));
    this.draining = draining;
    const clear = () => { if (this.draining === draining) this.draining = undefined; };
    void draining.then(clear, clear);
    return draining;
  }

  call(session: string, command: Record<string, unknown>) {
    const pending = this.invoke(session, command);
    if (!this.sessions.has(session) && !this.opening.has(session)) {
      this.opening.set(session, pending);
      const clear = () => { if (this.opening.get(session) === pending) this.opening.delete(session); };
      void pending.then(clear, clear);
    }
    return pending;
  }

  private async invoke(session: string, command: Record<string, unknown>) {
    const generation = this.generation;
    await this.draining;
    const check = () => { if (this.generation !== generation) throw new Error('站点配置已改变，请重新打开 Cairn 预览。'); };
    async function invoke(this: LocalStudio, retry: boolean): Promise<unknown> {
      check();
      const pending = this.binding ??= this.connect();
      let binding: Binding | undefined;
      try {
        binding = await pending;
        check();
        this.sessions.add(session);
        const result = await this.options.call(binding.connection, { ...command, ...('session' in command ? { session } : {}) });
        check();
        return result;
      } catch (error) {
        if (!binding || disconnected(error)) {
          if (this.binding === pending) this.binding = undefined;
          if (binding && retry && isReadOnlyCommand(command)) return invoke.call(this, false);
          if (binding && !isReadOnlyCommand(command)) throw new Error('Cairn 连接中断，操作结果未知。请先查看工作稿和剩余提案。');
        }
        throw error;
      }
    }
    return invoke.call(this, true);
  }

  async end(session: string) {
    await this.opening.get(session)?.catch(() => {});
    if (!this.sessions.delete(session)) return;
    const binding = this.binding;
    const active = await binding;
    if (!active) return;
    await this.cleanup(active.connection, { action: 'end-session', session });
    if (active.owned && !this.sessions.size && this.binding === binding) {
      const reply = await this.cleanup(active.connection, { action: 'shutdown' }) as { shutdown?: boolean } | undefined;
      if (reply?.shutdown !== false && this.binding === binding) this.binding = undefined;
    }
  }

  dispose() { return this.reset(); }
}
