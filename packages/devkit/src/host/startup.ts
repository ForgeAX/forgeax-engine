import { Context, type Fiber, type Plugin } from '@forgeax/engine-plugin';
import { beforeDeadline } from '../startup-budget.js';
import { HostAssemblyError } from './protocol.js';

export interface HostStartupOptions {
  readonly context?: Context;
  readonly startupTimeoutMs?: number | null;
  readonly cleanupTimeoutMs?: number;
  readonly startupPlugins?: readonly Plugin[];
}

export interface HostStartup {
  readonly context: Context;
  readonly ownedContext: boolean;
  dispose(): Promise<void>;
}

export const runHostDeadline = <T>(
  work: Promise<T> | (() => Promise<T>),
  ms: number,
  code: 'host-assembly-activation-timeout' | 'host-assembly-cleanup-timeout',
  expected: string,
  hint: string,
): Promise<T> => {
  if (!Number.isFinite(ms) || ms <= 0)
    throw new RangeError('Host deadline must be positive finite milliseconds');
  return beforeDeadline(work, ms, () => {
    throw new HostAssemblyError(code, expected, hint, { milliseconds: ms });
  });
};

export async function createHostStartup(options: HostStartupOptions = {}): Promise<HostStartup> {
  const ownedContext = options.context === undefined;
  const context = options.context ?? new Context();
  const startupMs = options.startupTimeoutMs === undefined ? 15_000 : options.startupTimeoutMs;
  const cleanupMs = options.cleanupTimeoutMs ?? 5_000;
  const fibers: Fiber[] = [];
  let disposal: Promise<void> | undefined;

  const activate = async () => {
    for (const plugin of options.startupPlugins ?? []) fibers.push(await context.plugin(plugin));
  };

  try {
    await (startupMs === null
      ? activate()
      : runHostDeadline(
          activate,
          startupMs,
          'host-assembly-activation-timeout',
          'Host startup plugins to become ready before the deadline',
          'repair the slow startup plugin or increase startupTimeoutMs',
        ));
  } catch (cause) {
    for (const fiber of fibers.reverse()) await Promise.resolve(fiber.dispose()).catch(() => {});
    if (ownedContext) await Promise.resolve(context.fiber.dispose()).catch(() => {});
    throw cause;
  }

  return {
    context,
    ownedContext,
    dispose() {
      disposal ??= (async () => {
        const failures: unknown[] = [];
        const drain = (work: Promise<unknown>) =>
          runHostDeadline(
            work,
            cleanupMs,
            'host-assembly-cleanup-timeout',
            'Host startup plugins to drain before the cleanup deadline',
            'terminate the hanging startup resource before retrying',
          ).catch((e) => failures.push(e));
        for (const fiber of [...fibers].reverse()) await drain(Promise.resolve(fiber.dispose()));
        if (ownedContext) await drain(Promise.resolve(context.fiber.dispose()));
        if (failures.length > 0) throw new AggregateError(failures, 'Host startup cleanup failed');
      })();
      return disposal;
    },
  };
}
