export type HostReconnectProberOptions = {
  probe: () => Promise<boolean>;
  onReachable: () => void;
  delays?: readonly number[];
  isHidden?: () => boolean;
  subscribeVisibility?: (listener: () => void) => () => void;
  setTimeout?: (callback: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
};

const DEFAULT_DELAYS = [1000, 2000, 4000] as const;

export async function probeHostBootstrapReachable(
  bootstrapUrl = '/__forgeax/view/bootstrap',
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<boolean> {
  if (typeof fetchImpl !== 'function') return false;
  try {
    const response = await fetchImpl(bootstrapUrl, {
      cache: 'no-store',
      headers: { accept: 'application/json' },
    });
    if (!response.ok) return false;
    const payload = (await response.json()) as {
      configured?: unknown;
      phase?: unknown;
      host?: { wsUrl?: unknown };
    };
    if (payload.configured === false || payload.phase === 'offline') return false;
    return typeof payload.host?.wsUrl === 'string' && payload.host.wsUrl.length > 0;
  } catch {
    return false;
  }
}

/**
 * Lightweight bounded-backoff reconnect prober used on the disconnected Host card.
 * Probes only while visible and invokes `onReachable` once the Host responds healthy.
 */
export function createHostReconnectProber({
  probe,
  onReachable,
  delays = DEFAULT_DELAYS,
  isHidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden',
  subscribeVisibility = (listener) => {
    if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') {
      return () => {};
    }
    document.addEventListener('visibilitychange', listener);
    return () => document.removeEventListener('visibilitychange', listener);
  },
  setTimeout: setTimeoutImpl = (cb, ms) => globalThis.setTimeout(cb, ms),
  clearTimeout: clearTimeoutImpl = (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
}: HostReconnectProberOptions) {
  let disposed = false;
  let running = false;
  let attempt = 0;
  let timer: unknown;
  const scheduleDelays = delays.length > 0 ? delays : DEFAULT_DELAYS;

  const clearScheduled = () => {
    if (timer !== undefined) {
      clearTimeoutImpl(timer);
      timer = undefined;
    }
  };

  const scheduleNext = (delayMs?: number) => {
    if (disposed || running || isHidden()) return;
    clearScheduled();
    const wait = delayMs ?? scheduleDelays[Math.min(attempt, scheduleDelays.length - 1)]!;
    timer = setTimeoutImpl(async () => {
      timer = undefined;
      if (disposed || running || isHidden()) return;
      running = true;
      let reachable = false;
      try {
        reachable = await probe();
      } catch {
        reachable = false;
      } finally {
        running = false;
      }
      if (disposed) return;
      if (reachable) {
        onReachable();
        return;
      }
      attempt = Math.min(attempt + 1, scheduleDelays.length - 1);
      scheduleNext();
    }, wait);
  };

  const onVisibility = () => {
    if (disposed) return;
    if (isHidden()) {
      clearScheduled();
    } else if (timer === undefined && !running) {
      attempt = 0;
      scheduleNext(0);
    }
  };

  const unsubscribeVisibility = subscribeVisibility(onVisibility);
  if (!isHidden()) scheduleNext();

  return {
    dispose() {
      if (disposed) return;
      disposed = true;
      clearScheduled();
      unsubscribeVisibility();
    },
  };
}
