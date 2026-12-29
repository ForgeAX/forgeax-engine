import type { HostTransportClient } from '@forgeax/engine-devkit/host';
import type { HostConnection } from '../shell/HostConnectionIndicator';
import { workspaceDiagnosticRecord } from '@forgeax/view-workspace-core/command-error';
type BrowserSession = { transport: Pick<HostTransportClient, 'onDisconnect' | 'connected'>; dispose: (reason?: string) => Promise<unknown> };
export type BrowserConnectionUpdate<TSession> = HostConnection & { session?: TSession };
import { Context } from '@forgeax/engine-plugin';

const terminal = (cause: unknown) => {
  const error = workspaceDiagnosticRecord(cause);
  return /stopped|stopping|unauthorized|forbidden|incompatible|invalid.*assembly|401|403/i.test(
  [error?.code, error?.message, error?.hint].filter(Boolean).join(' '),
);
};

/** Native connection plugin, outside the domain-neutral Host infrastructure. */
export function createBrowserConnection<TSession extends BrowserSession>({ connect, onChange, delays = [250, 500, 1000, 2000, 4000] }: { connect: (signal: AbortSignal) => Promise<TSession | undefined>; onChange: (update: BrowserConnectionUpdate<TSession>) => void; delays?: readonly number[] }) {
  const context = new Context();
  let reconnect: (() => void) | undefined;
  const fiber = context.plugin({
    name: 'forgeax.view.browser-connection',
    apply(ctx) {
      let generation = 0;
      let disposed = false;
      let session: TSession | undefined;
      let removeDisconnect: (() => void) | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let abort: AbortController | undefined;
      let retries = 0;
      let lastPhase: HostConnection['phase'] = 'connecting';
      const publish = (value: BrowserConnectionUpdate<TSession>) => {
        if (!disposed) {
          lastPhase = value.phase;
          onChange({ ...value, onReconnect: reconnect });
        }
      };
      const retry = (error: unknown) => {
        const preparing = Boolean(error && typeof error === 'object' && 'forgeaxPreparing' in error && error.forgeaxPreparing === true);
        const retrying = !terminal(error) && (preparing || retries < delays.length);
        const detail = error instanceof Error ? error.message : typeof error === 'object' ? JSON.stringify(error) : String(error);
        if (!preparing) console.error('ForgeAX Host connection failed:', detail);
        publish({ phase: preparing ? 'connecting' : 'disconnected', detail, reconnectBusy: retrying });
        if (retrying) {
          const delayIndex = Math.min(retries, delays.length - 1);
          retries++;
          timer = setTimeout(() => void attempt(), delays[delayIndex]);
        }
      };
      const attempt = async () => {
        clearTimeout(timer);
        const current = ++generation;
        abort?.abort();
        abort = new AbortController();
        removeDisconnect?.();
        removeDisconnect = undefined;
        const previous = session;
        session = undefined;
        publish({ phase: 'connecting', reconnectBusy: true, session: undefined });
        try {
          await previous?.dispose('View reconnecting');
          if (disposed || current !== generation) return;
          const next = await connect(abort.signal);
          if (disposed || current !== generation) { await next?.dispose('Superseded connection'); return; }
          session = next;
          if (!next) {
            publish({ phase: 'unconfigured', reconnectBusy: false });
            return;
          }
          publish({ phase: 'connected', reconnectBusy: false, session: next });
          const connectedAt = Date.now();
          let disconnected = false;
          removeDisconnect = next.transport.onDisconnect(error => {
            if (disposed || current !== generation || disconnected) return;
            disconnected = true;
            // An immediately accepted then closed socket is still the same outage.
            if (Date.now() - connectedAt >= 30_000) retries = 0;
            retry(error);
          });
          if (next.transport.connected === false && !disconnected) {
            disconnected = true;
            retry(new Error('Host connection closed during activation'));
          }
        } catch (error) {
          if (!disposed && current === generation) retry(error);
        }
      };
      reconnect = () => { retries = 0; void attempt(); };
      const win = typeof globalThis.addEventListener === 'function' ? globalThis : undefined;
      const onOffline = () => {
        if (disposed) return;
        clearTimeout(timer);
        timer = undefined;
        publish({ phase: 'disconnected', detail: 'Browser network is offline', reconnectBusy: false, session });
      };
      const onOnline = () => {
        if (disposed) return;
        if (lastPhase === 'disconnected' || !session || session.transport.connected === false) {
          reconnect?.();
        }
      };
      win?.addEventListener('offline', onOffline);
      win?.addEventListener('online', onOnline);
      ctx.effect(() => () => {
        disposed = true;
        generation++;
        clearTimeout(timer);
        abort?.abort();
        removeDisconnect?.();
        win?.removeEventListener('offline', onOffline);
        win?.removeEventListener('online', onOnline);
        return session?.dispose('View browser owner disposed');
      });
      reconnect();
    },
  });
  return {
    ready: fiber.await(),
    reconnect: () => reconnect?.(),
    dispose: () => context.fiber.dispose(),
  };
}
