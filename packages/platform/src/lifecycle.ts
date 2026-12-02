import { err, ok, type Result, type ResultErr } from '@forgeax/engine-types';
import type { PlatformClock, PlatformEvent, PlatformRelease } from './index.js';

interface Details {
  'platform-unavailable': { readonly operation: string };
  'platform-disposed': { readonly operation: string };
  'platform-clock-invalid': { readonly previous: number | undefined; readonly current: number };
  'platform-display-invalid': { readonly cause: unknown };
  'platform-operation-failed': {
    readonly operation: string;
    readonly cause: unknown;
    readonly cleanupCause?: unknown;
  };
}

export type PlatformErrorCode = keyof Details;
export type PlatformError = {
  [C in PlatformErrorCode]: {
    readonly code: C;
    readonly expected: string;
    readonly hint: string;
    readonly detail: Details[C];
  };
}[PlatformErrorCode];

const guidance: { readonly [C in PlatformErrorCode]: readonly [string, string] } = {
  'platform-unavailable': [
    'the selected realm provides the requested native operation',
    'select a qualified host implementation or enable the named host capability',
  ],
  'platform-disposed': [
    'the platform lease is live',
    'create a new platform instance; do not reuse callbacks from a retired instance',
  ],
  'platform-clock-invalid': [
    'native time is finite, non-negative and monotonic after conversion to milliseconds',
    'check the host clock units and lifetime; a failed clock must not advance the World',
  ],
  'platform-display-invalid': [
    'display dimensions are finite and non-negative and pixelRatio is positive',
    'inspect the native display facts before configuring a rendering surface',
  ],
  'platform-operation-failed': [
    'the native host operation completes successfully',
    'inspect detail.operation and detail.cause, then recover the owning host resource',
  ],
};

export function platformError<C extends PlatformErrorCode>(
  code: C,
  detail: Details[C],
): ResultErr<PlatformError> {
  const [expected, hint] = guidance[code];
  return err({ code, expected, hint, detail } as PlatformError);
}

export function nowMs(): number {
  return globalThis.performance?.now() ?? Date.now();
}

export function createPlatformClock(
  read: () => number,
  unit: 'milliseconds' | 'microseconds',
): PlatformClock {
  let previous: number | undefined;
  return {
    now() {
      let current: number;
      try {
        current = read() / (unit === 'microseconds' ? 1000 : 1);
      } catch (cause) {
        return platformError('platform-operation-failed', { operation: 'clock.now', cause });
      }
      if (
        !Number.isFinite(current) ||
        current < 0 ||
        (previous !== undefined && current < previous)
      )
        return platformError('platform-clock-invalid', { previous, current });
      previous = current;
      return ok(current);
    },
  };
}

/** Attempt every native release, preserving all failures in one structured error. */
export function releasePlatformResources(releases: Iterable<() => void>): void {
  const failures: unknown[] = [];
  for (const release of releases) {
    try {
      release();
    } catch (cause) {
      failures.push(cause);
    }
  }
  if (failures.length !== 0) {
    throw platformError('platform-operation-failed', {
      operation: 'release',
      cause: new AggregateError(failures, 'Native platform cleanup failed'),
    }).error;
  }
}

/** Own the lifetime shared by native Platform bindings. */
export function createPlatformLifecycle() {
  let disposed = false;
  const frames = new Set<PlatformRelease>();
  const nativeReleases: PlatformRelease[] = [];
  const listeners = new Set<(event: PlatformEvent) => void>();

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    listeners.clear();
    releasePlatformResources([...frames, ...nativeReleases.splice(0).reverse()]);
  };

  return {
    /** Record each release before acquisition so partial native failure can roll back. */
    bind(subscribe: (releases: PlatformRelease[]) => void): Result<void, PlatformError> {
      if (disposed) return platformError('platform-disposed', { operation: 'subscribe' });
      try {
        subscribe(nativeReleases);
        return ok(undefined);
      } catch (cause) {
        let cleanupCause: unknown;
        try {
          dispose();
        } catch (failure) {
          cleanupCause = failure;
        }
        return platformError('platform-operation-failed', {
          operation: 'subscribe',
          cause,
          ...(cleanupCause === undefined ? {} : { cleanupCause }),
        });
      }
    },
    get disposed(): boolean {
      return disposed;
    },
    emit(event: PlatformEvent): void {
      if (disposed) return;
      const failures: unknown[] = [];
      for (const listener of [...listeners]) {
        if (disposed || !listeners.has(listener)) continue;
        try {
          listener(event);
        } catch (cause) {
          failures.push(cause);
        }
      }
      if (failures.length > 0) throw new AggregateError(failures, 'Platform event listener failed');
    },
    subscribe(listener: (event: PlatformEvent) => void): Result<PlatformRelease, PlatformError> {
      if (disposed) return platformError('platform-disposed', { operation: 'subscribe' });
      const subscription = (event: PlatformEvent) => listener(event);
      listeners.add(subscription);
      return ok(() => {
        listeners.delete(subscription);
      });
    },
    requestFrame(
      schedule: (callback: () => void) => PlatformRelease,
      callback: () => void,
    ): Result<PlatformRelease, PlatformError> {
      if (disposed) return platformError('platform-disposed', { operation: 'requestFrame' });
      let live = true;
      let cancel: PlatformRelease;
      let requesting = true;
      let synchronous = false;
      const release = () => {
        if (!live) return;
        live = false;
        frames.delete(release);
        releasePlatformResources([cancel]);
      };
      try {
        cancel = schedule(() => {
          if (requesting) {
            synchronous = true;
            return;
          }
          if (!live || disposed) return;
          live = false;
          frames.delete(release);
          callback();
        });
        requesting = false;
        if (synchronous) {
          release();
          throw new Error('Native requestAnimationFrame must invoke asynchronously');
        }
      } catch (cause) {
        live = false;
        return platformError('platform-operation-failed', { operation: 'requestFrame', cause });
      }
      frames.add(release);
      return ok(release);
    },
    dispose,
  };
}
