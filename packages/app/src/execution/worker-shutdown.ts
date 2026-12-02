import { err, ok, type Result } from '@forgeax/engine-types';
import { type AppError, makeAppError } from '../errors';

/** Normal shutdown waits for realm cleanup. Termination is always the final step. */
export function shutdownWorker(
  worker: {
    postMessage(message: { kind: 'dispose' }): void;
    addEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
    removeEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
    terminate(): void;
  },
  timeoutMs = 5_000,
): Promise<Result<void, AppError>> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: Result<void, AppError>) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      worker.removeEventListener('message', receive);
      worker.terminate();
      resolve(result);
    };
    const failed = (cause: unknown): Result<void, AppError> =>
      err(makeAppError('app-system-update-failed', { cause }));
    const receive = (event: MessageEvent<{ kind: string; error?: unknown }>) => {
      if (event.data.kind !== 'disposed') return;
      const error = event.data.error as
        | { code?: string; detail?: { phase?: string; timeoutMs?: number } }
        | undefined;
      if (
        error?.code === 'app-execution-deadline-exceeded' &&
        error.detail?.phase === 'dispose' &&
        typeof error.detail.timeoutMs === 'number'
      ) {
        finish(
          err(
            makeAppError('app-execution-deadline-exceeded', {
              phase: 'dispose',
              timeoutMs: error.detail.timeoutMs,
            }),
          ),
        );
      } else finish(error === undefined ? ok(undefined) : failed(error));
    };
    const deadline = setTimeout(
      () =>
        finish(
          err(makeAppError('app-execution-deadline-exceeded', { phase: 'dispose', timeoutMs })),
        ),
      timeoutMs,
    );
    worker.addEventListener('message', receive);
    try {
      worker.postMessage({ kind: 'dispose' });
    } catch (cause) {
      finish(failed(cause));
    }
  });
}
