type Sidebar = { openTab(kind: 'browser', options: { params: { url: string } }): unknown };
export const inject = ['sidebarRight', 'shortcuts'];

export function openCairn(sidebar: Sidebar, address: string) {
  const url = new URL(address);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.username || url.password) {
    throw new Error('请输入 Cairn 返回的本机预览地址');
  }
  return sidebar.openTab('browser', { params: { url: url.href } });
}

type Client = {
  sidebarRight: Sidebar;
  shortcuts: { register(config: object): () => void };
  effect(setup: () => () => void): void;
};
export function apply(ctx: Client) {
  ctx.effect(() => ctx.shortcuts.register({
    id: 'cairn.open', label: () => '打开 Cairn 预览', aliases: ['Cairn', 'Cairn preview'], regions: ['page', 'editable'], modals: [],
    resolve: () => ({ status: 'handled', run() {
      const address = window.prompt('粘贴 Cairn 本机预览地址');
      if (!address) return;
      try { openCairn(ctx.sidebarRight, address); }
      catch (error) { window.alert((error as Error).message); }
    } }),
  }));
}
