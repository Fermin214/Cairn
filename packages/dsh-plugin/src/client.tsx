import { Button, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives/client';
import { CairnConfigPanel } from './client-config.tsx';
import { callCairnApi } from './client-helpers.ts';
import type { CairnSelection, CairnStatusReply, CairnToolEvent, DshSidebarRight } from './client-helpers.ts';
import { CairnConversationPane } from './client-sidebar.tsx';

export const CAIRN_PACKAGE_ID = 'cairn-dsh-plugin';
export const CAIRN_ROW_CONFIG_KEY = 'cairn-dsh-plugin#cairn';
export const CAIRN_TAB_ID = 'cairn-dsh-plugin/preview';
export const CAIRN_TAB_KIND = 'cairn';
const workbenchTitle = 'Cairn 工作台';

type QuoteSummary = {
  label: string;
  title: string;
  detail?: string;
  body: string;
};

type ConversationScope = {
  get?(service: string): {
    input?: {
      for(actx: unknown): {
        insertQuote?(text: string, summary?: QuoteSummary): boolean;
      };
    };
  };
};

type ClientContext = {
  effect(setup: () => void | (() => void), label?: string): void;
  inject(deps: string[], callback: (scope: ClientContext) => void): void;
  get(name: string): unknown;
  slots?: {
    inject(slot: string, setup: () => () => void): () => void;
    register(options: Record<string, unknown>, component: unknown): () => void;
  };
  shortcuts?: {
    register(command: Record<string, unknown>): () => void;
  };
  sidebarRight?: DshSidebarRight & {
    mounted: { getSnapshot(): string | undefined };
  };
  layout?: {
    selectPanel(panelId: null): void;
  };
  sidebarRightTabs?: {
    get?(kind: string): unknown;
    register(definition: Record<string, unknown>): () => void;
  };
  uiSession?: {
    adapter?: {
      current?: {
        getSnapshot(): { key?: string };
        subscribe(listener: () => void): () => void;
      };
    };
  };
  sessions?: {
    scope(id: string): ConversationScope | undefined;
  };
};

function CairnHeaderButton({ open }: { open: () => void }) {
  return <Tooltip label="打开 Cairn 工作台" side="bottom" delayMs={500}>
    <Button size="sm" variant="ghost" data-cairn-header aria-label="打开 Cairn 工作台" onClick={open}
      style={{ flexShrink: 0, width: 28, minWidth: 28, height: 28, padding: 0 }}>
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.2"
        strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M6 4.4C5.8 3.4 7 2.6 8.2 2.6S10.4 3.5 10.2 4.4Q8.2 5.4 6 4.4Z" />
        <path d="M3.9 8.1C3 7 5.9 6.2 8 6.2S12.6 7 12 8.1Q8 9.2 3.9 8.1Z" />
        <path d="M2.6 12.4C2.6 11.1 5.3 10.3 8 10.3S13.4 11.1 13.4 12.4Q13.4 13.4 8 13.4T2.6 12.4Z" />
      </svg>
    </Button>
  </Tooltip>;
}

export const inject = ['slots'];

export function apply(ctx: ClientContext) {
  ctx.effect(() => {
    const style = document.createElement('style');
    style.textContent = `button[data-cairn-header] { color: var(--dsw-alias-label-secondary); }
      button[data-cairn-header]:is(:hover, :focus-visible) { color: var(--dsw-alias-label-primary); }`;
    document.head.append(style);
    return () => style.remove();
  }, 'cairn: header button style');
  const currentSession = () => (ctx.get('uiSession') as ClientContext['uiSession'])?.adapter?.current?.getSnapshot().key;
  const getStatus = (discover = false) => callCairnApi<CairnStatusReply>(discover ? 'discover' : 'status', {
    sessionId: currentSession(),
  });

  const openCairnPreview = () => {
    const right = ctx.get('sidebarRight') as ClientContext['sidebarRight'];
    if (!right) return;
    if (right.mounted.getSnapshot() !== undefined) {
      right.openTab(CAIRN_TAB_KIND);
      return;
    }
    (ctx.get('layout') as ClientContext['layout'])?.selectPanel(null);
    requestAnimationFrame(() => {
      if (right.mounted.getSnapshot() !== undefined) right.openTab(CAIRN_TAB_KIND);
    });
  };

  ctx.effect(() => {
    const seen = new Map<string, number>();
    let pending: AbortController | undefined;
    const poll = async () => {
      const sessionId = currentSession();
      if (!sessionId || document.hidden || pending) return;
      const controller = pending = new AbortController();
      try {
        const { event } = await callCairnApi<{ event: CairnToolEvent | null }>('tool-event', { sessionId },
          AbortSignal.any([controller.signal, AbortSignal.timeout(4000)]));
        const previous = seen.get(sessionId) ?? 0;
        if (!event || controller.signal.aborted || sessionId !== currentSession() || previous === event.seq) return;
        seen.set(sessionId, event.seq);
        const openedKey = `cairn:opened:${sessionId}`;
        if (event.previewSeq <= previous && sessionStorage.getItem(openedKey)) return;
        sessionStorage.setItem(openedKey, '1');
        openCairnPreview();
      } catch {} finally { pending = undefined; }
    };
    const visibility = () => { if (document.hidden) pending?.abort(); else void poll(); };
    const timer = setInterval(poll, 2000);
    document.addEventListener('visibilitychange', visibility);
    void poll();
    return () => {
      clearInterval(timer);
      pending?.abort();
      document.removeEventListener('visibilitychange', visibility);
    };
  }, 'cairn: tool events');

  const shareToComposer = (sessionId: string, selection: CairnSelection): boolean => {
    const sessions = ctx.get('sessions') as ClientContext['sessions'];
    const actx = sessions?.scope(sessionId);
    const input = actx?.get?.('conversation')?.input?.for(actx);
    if (!input?.insertQuote) return false;
    const label = selection.excerpt || ('field' in selection.target && selection.target.field) || '页面选区';
    const quoteText = `Cairn 页面选区「${label}」\n\`\`\`json\n${JSON.stringify({ shareId: selection.shareId, route: selection.route, target: selection.target, excerpt: selection.excerpt })}\n\`\`\``;
    return input.insertQuote(quoteText, {
      label: 'Cairn：',
      title: `已选择页面对象：${label}`,
      detail: selection.route,
      body: label,
    });
  };

  ctx.inject(['slots', 'sidebarRight', 'sidebarRightTabs'], scope => {
    scope.effect(() => scope.sidebarRightTabs!.register({
      id: CAIRN_TAB_ID,
      kind: CAIRN_TAB_KIND,
      priority: 'extension',
      keepMounted: true,
      title: () => workbenchTitle,
      guide: [{
        id: 'open',
        commandId: 'cairn.open',
        order: 25,
        title: () => '打开 Cairn 站点预览',
        description: () => '在会话旁切换站点预览和工作台，点选内容交给助手',
      }],
    }), 'cairn: sidebar tab definition');

    scope.effect(() => scope.slots!.inject('conversation.session.header.utilities', () => scope.slots!.register({
      name: 'conversation.session.header.utilities',
      id: CAIRN_PACKAGE_ID,
      inject: () => ({ open: openCairnPreview }),
    }, CairnHeaderButton)), 'cairn: conversation header');

    scope.effect(() => scope.slots!.inject('sidebar.right.pane.tab', () => scope.slots!.register({
      name: 'sidebar.right.pane.tab',
      key: CAIRN_TAB_ID,
      inject: (sessionId: string) => ({
        sessionId,
        callApi: callCairnApi,
        getStatus,
        shareToComposer,
      }),
    }, CairnConversationPane)), 'cairn: sidebar tab pane');

    scope.effect(() => scope.slots!.inject('sidebar.right.pane.tab.title', () => scope.slots!.register({
      name: 'sidebar.right.pane.tab.title',
      key: CAIRN_TAB_ID,
    }, () => <span title={workbenchTitle} style={{ paddingInlineEnd: 30 }}>{workbenchTitle}</span>)), 'cairn: sidebar tab title');
  });

  ctx.inject(['slots'], scope => {
    const configProps = () => ({
      getStatus,
      openCairnPreview,
    });

    scope.effect(() => scope.slots!.inject('plugins.bundle.config', () => scope.slots!.register({
      name: 'plugins.bundle.config',
      key: CAIRN_PACKAGE_ID,
      inject: configProps,
    }, CairnConfigPanel)), 'cairn: bundle config');

    scope.effect(() => scope.slots!.inject('plugins.row.config', () => scope.slots!.register({
      name: 'plugins.row.config',
      key: CAIRN_ROW_CONFIG_KEY,
      inject: configProps,
    }, CairnConfigPanel)), 'cairn: row config');

  });

  ctx.inject(['shortcuts', 'sidebarRight'], scope => {
    scope.effect(() => scope.shortcuts!.register({
      id: 'cairn.open',
      label: () => '打开 Cairn 站点预览',
      aliases: ['cairn', 'cairn preview'],
      defaults: {
        'desktop:macos': { code: 'KeyO', modifiers: ['primary', 'alt', 'shift'] },
        'desktop:windows': { code: 'KeyO', modifiers: ['primary', 'alt', 'shift'] },
        'desktop:linux': { code: 'KeyO', modifiers: ['primary', 'alt', 'shift'] },
        'web:macos': { code: 'KeyO', modifiers: ['primary', 'alt', 'shift'] },
        'web:windows': { code: 'KeyO', modifiers: ['primary', 'alt', 'shift'] },
      },
      regions: ['page', 'editable'],
      modals: [],
      resolve: ({ target }: { target: unknown }) => {
        if (!scope.sidebarRight) return { status: 'blocked', reason: '右侧栏未加载' };
        if ((scope.get('sidebarRightTabs') as ClientContext['sidebarRightTabs'])?.get?.(CAIRN_TAB_KIND) && scope.sidebarRight.openTabFromTarget && scope.sidebarRight.commandTarget) {
          const dest = scope.sidebarRight.commandTarget(target);
          if (dest !== undefined) {
            return { status: 'handled', run: () => scope.sidebarRight!.openTabFromTarget!(CAIRN_TAB_KIND, dest) };
          }
        }
        return { status: 'handled', run: openCairnPreview };
      },
    }), 'cairn: shortcut');
  });
}
