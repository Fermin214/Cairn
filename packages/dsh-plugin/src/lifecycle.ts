export type Connection = { port: number; token: string; pid: number; owner: string };
export type ApiRequest = { method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'; path: string; body?: unknown };
type Call = (connection: Connection, request: ApiRequest) => Promise<unknown>;
type Options = { find(): Promise<Connection | undefined>; start(): Promise<Connection>; call: Call; idleShutdownMs?: number };
type Binding = { connection: Connection; owned: boolean };

export class ConnectionRejected extends Error {}
export const disconnected = (error: unknown) => error instanceof ConnectionRejected || error instanceof TypeError;
export const isReadOnlyRequest = ({ method, path, body }: ApiRequest) => method === 'GET' || path === '/publish/plan' ||
  method === 'POST' && path === '/obsidian/scan' ||
  method === 'POST' && path === '/preview' && !(body as { refresh?: boolean } | undefined)?.refresh;

export class LocalStudio {
  private binding?: Promise<Binding>;
  private sessions = new Set<string>();
  private opening = new Map<string, Promise<unknown>>();
  private generation = 0;
  private draining?: Promise<void>;
  private idleTimer?: ReturnType<typeof setTimeout>;
  private readonly options: Options;
  constructor(options: Options) { this.options = options; }

  async warm() {
    clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
    const binding = this.binding ??= this.connect();
    await binding;
    if (!this.sessions.size) this.scheduleIdle(binding);
  }

  private scheduleIdle(binding: Promise<Binding>) {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (this.sessions.size || this.binding !== binding) return;
      const draining = this.cleanupBinding(binding);
      this.draining = draining;
      void draining.then(() => { if (this.draining === draining) this.draining = undefined; });
    }, this.options.idleShutdownMs ?? 10 * 60 * 1000).unref();
  }

  private async cleanupBinding(binding: Promise<Binding>) {
    const active = await binding.catch(() => undefined);
    if (!active) return;
    const result = await this.cleanup(active.connection, { method: 'POST', path: '/shutdown' });
    if ((result as { shutdown?: boolean } | undefined)?.shutdown && this.binding === binding) this.binding = undefined;
  }

  private async connect(): Promise<Binding> {
    const connection = await this.options.find();
    return connection ? { connection, owned: false } : { connection: await this.options.start(), owned: true };
  }

  private async drain(binding: Promise<Binding> | undefined, sessions: string[]) {
    const active = await binding?.catch(() => undefined);
    if (!active) return;
    await Promise.all(sessions.map(session => this.cleanup(active.connection, { method: 'POST', path: '/end-session', body: { session } })));
    if (active.owned) await this.cleanup(active.connection, { method: 'POST', path: '/shutdown' });
  }

  private async cleanup(connection: Connection, request: ApiRequest) {
    return this.options.call(connection, request).catch(error => {
      if (!disconnected(error) && !(error instanceof Error && error.name === 'TimeoutError')) throw error;
    });
  }

  reset() {
    clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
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

  call(session: string, request: ApiRequest) {
    clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
    const pending = this.invoke(session, request);
    if (!this.sessions.has(session) && !this.opening.has(session)) {
      this.opening.set(session, pending);
      const clear = () => { if (this.opening.get(session) === pending) this.opening.delete(session); };
      void pending.then(clear, clear);
    }
    return pending;
  }

  private async invoke(session: string, request: ApiRequest) {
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
        const result = await this.options.call(binding.connection, request);
        check();
        return result;
      } catch (error) {
        if (!binding || disconnected(error)) {
          if (this.binding === pending) this.binding = undefined;
          if (binding && retry && isReadOnlyRequest(request)) return invoke.call(this, false);
          if (binding && !isReadOnlyRequest(request)) throw new Error('Cairn 连接中断，操作结果未知。请先查看工作稿。');
        }
        throw error;
      }
    }
    return invoke.call(this, true);
  }

  async end(session: string, stopPreview = false) {
    await this.opening.get(session)?.catch(() => {});
    const binding = this.binding;
    const active = await binding;
    if (!active && this.sessions.has(session)) throw new Error('Cairn 连接中断，无法确认会话是否已关闭。');
    if (!active || !this.sessions.has(session)) return stopPreview ? { stopped: false, message: '当前会话没有打开预览' } : { ended: false };
    const result = stopPreview
      ? await this.options.call(active.connection, { method: 'DELETE', path: '/preview', body: { session } }) as { stopped: boolean; message?: string }
      : await this.options.call(active.connection, { method: 'POST', path: '/end-session', body: { session } }).then(() => ({ ended: true }));
    this.sessions.delete(session);
    if (active.owned && !this.sessions.size && binding && this.binding === binding) {
      clearTimeout(this.idleTimer);
      this.scheduleIdle(binding);
    }
    return result;
  }

  dispose() { return this.reset(); }
}
