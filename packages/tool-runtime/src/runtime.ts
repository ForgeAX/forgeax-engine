import { isSerializableValue, validateArtifactRefs } from './artifacts.js';
import {
  artifactIncompleteError,
  cancellationError,
  capabilityUnavailableError,
  cleanupError,
  disconnectedError,
  domainFailureError,
  invalidArgsError,
  terminalError,
  timeoutError,
} from './errors.js';
import { createRandomUuid } from './random-uuid.js';
import type {
  ArtifactRef,
  JsonValue,
  SnapshotRef,
  ToolCapability,
  ToolCleanupReport,
  ToolContribution,
  ToolDescriptor,
  ToolDomainFailure,
  ToolExecutionContext,
  ToolExecutor,
  ToolPhaseObservation,
  ToolRun,
  ToolRunEvent,
  ToolRunOptions,
  ToolRuntimeError,
  ToolSchema,
  ToolTerminal,
  ToolTiming,
  ToolTimingPhase,
} from './types.js';

const errMsg = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));

/** First cleanup failure, including a non-zero post-disposal resource census. */
export function toolCleanupFailure(report: ToolCleanupReport): string | undefined {
  if (report.failures[0] !== undefined) return report.failures[0];
  const live = Object.entries(report.census).filter(([, count]) => count !== 0);
  return live.length === 0
    ? undefined
    : `live resources remain: ${live.map(([kind, count]) => `${kind}=${count}`).join(', ')}`;
}

const NOT_APPLICABLE: ToolPhaseObservation = { status: 'not-applicable' };

function buildToolTiming(
  startedAtMs: number,
  executeMs: number | undefined,
  finalizeMs: number,
): ToolTiming {
  const endedAtMs = performance.now();
  const durationMs = Math.max(0, endedAtMs - startedAtMs);
  const phases: Readonly<Record<ToolTimingPhase, ToolPhaseObservation>> = {
    lookup: NOT_APPLICABLE,
    lease: NOT_APPLICABLE,
    transport: NOT_APPLICABLE,
    execute:
      executeMs === undefined ? NOT_APPLICABLE : { status: 'observed', durationMs: executeMs },
    capture: NOT_APPLICABLE,
    finalize: { status: 'observed', durationMs: finalizeMs },
    analyze: NOT_APPLICABLE,
  };
  return {
    startedAtMs,
    endedAtMs,
    durationMs,
    phases,
    unattributedMs: Math.max(0, durationMs - (executeMs ?? 0) - finalizeMs),
  };
}

interface CleanupEntry {
  readonly owner: string;
  readonly cleanup: () => void | Promise<void>;
}

async function runCleanups(cleanups: readonly CleanupEntry[]): Promise<string | undefined> {
  let firstFailure: string | undefined;
  for (let index = cleanups.length - 1; index >= 0; index -= 1) {
    const entry = cleanups[index];
    if (entry === undefined) continue;
    try {
      await entry.cleanup();
    } catch (cause) {
      firstFailure ??= `${entry.owner}: ${errMsg(cause)}`;
    }
  }
  return firstFailure;
}

export interface ToolRuntime {
  readonly list: () => readonly ToolDescriptor[];
  readonly describe: (id: string) => ToolDescriptor | undefined;
  readonly get: (id: string) => ToolContribution<unknown, unknown> | undefined;
  readonly run: <TArgs, TResult>(
    contribution: ToolContribution<TArgs, TResult>,
    args: TArgs,
    options?: ToolRunOptions,
  ) => ToolRun<TResult>;
}

export function defineTool<TArgs, TResult>(
  descriptor: ToolDescriptor<TArgs, TResult>,
  execute: ToolExecutor<TArgs, TResult>,
): ToolContribution<TArgs, TResult> {
  if (!/^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/.test(descriptor.id)) {
    throw new TypeError(`Tool id must use a stable lower-case path: ${descriptor.id}`);
  }
  if (descriptor.title.trim().length === 0 || descriptor.summary.trim().length === 0) {
    throw new TypeError('Tool title and summary must not be empty');
  }
  if (!Array.isArray(descriptor.evidence)) throw new TypeError('Tool evidence must be an array');
  const argsSchema: ToolSchema<TArgs> = descriptor.argsSchema;
  const resultSchema: ToolSchema<TResult> = descriptor.resultSchema;
  return {
    descriptor: { ...descriptor, argsSchema, resultSchema, evidence: [...descriptor.evidence] },
    execute,
  };
}

function eventChannel(): {
  readonly emit: (event: ToolRunEvent) => void;
  readonly close: () => void;
  readonly events: AsyncIterable<ToolRunEvent>;
} {
  const queue: ToolRunEvent[] = [];
  const waiters: Array<(result: IteratorResult<ToolRunEvent>) => void> = [];
  let closed = false;
  const emit = (event: ToolRunEvent): void => {
    const waiter = waiters.shift();
    if (waiter !== undefined) waiter({ done: false, value: event });
    else queue.push(event);
  };
  const close = (): void => {
    closed = true;
    while (waiters.length > 0) waiters.shift()?.({ done: true, value: undefined });
  };
  const events: AsyncIterable<ToolRunEvent> = {
    [Symbol.asyncIterator](): AsyncIterator<ToolRunEvent> {
      return {
        next: async (): Promise<IteratorResult<ToolRunEvent>> => {
          const event = queue.shift();
          if (event !== undefined) return { done: false, value: event };
          if (closed) return { done: true, value: undefined };
          return new Promise((resolve) => waiters.push(resolve));
        },
      };
    },
  };
  return { emit, close, events };
}

const isObj = (v: unknown): v is object => typeof v === 'object' && v !== null;

function isTerminal<TResult>(value: unknown): value is ToolTerminal<TResult> {
  if (!isObj(value)) return false;
  const outcome = Reflect.get(value, 'outcome');
  return outcome === 'succeeded' || outcome === 'failed';
}

function serializablePreview(value: unknown): JsonValue {
  return isSerializableValue(value) ? value : null;
}

const DEFAULT_DOMAIN_HINT = 'Inspect detail and repair the owning producer before retrying.';

function domainError(error: ToolDomainFailure): ToolRuntimeError {
  const hint =
    typeof error.hint === 'string'
      ? error.hint
      : error.hint == null
        ? DEFAULT_DOMAIN_HINT
        : (JSON.stringify(error.hint) ?? DEFAULT_DOMAIN_HINT);
  return domainFailureError(
    error.code,
    typeof error.expected === 'string' ? error.expected : 'the producer operation to succeed',
    hint,
    error.detail,
  );
}

function hasOkField(value: unknown): value is { readonly ok: boolean } {
  return isObj(value) && typeof Reflect.get(value, 'ok') === 'boolean';
}

function isToolRuntimeError(value: unknown): value is ToolRuntimeError {
  const code = isObj(value) ? Reflect.get(value, 'code') : undefined;
  return typeof code === 'string' && code.startsWith('tool-');
}

function resolveProducedTerminal<TArgs, TResult>(
  produced: unknown,
  contribution: ToolContribution<TArgs, TResult>,
  options: ToolRunOptions,
  runId: string,
): { readonly terminal: ToolTerminal<TResult>; readonly cleanup?: ToolCleanupReport } {
  let result: unknown = produced;
  let snapshotAfter: SnapshotRef | undefined = options.snapshot;
  let artifacts: readonly ArtifactRef[] = [];
  let cleanup: ToolCleanupReport | undefined;

  if (isTerminal<TResult>(produced)) {
    if (produced.outcome === 'failed') return { terminal: produced };
    result = produced.result;
    snapshotAfter = produced.snapshotAfter;
    artifacts = produced.artifacts;
    cleanup = produced.cleanup;
  } else if (hasOkField(produced)) {
    if (produced.ok === false) {
      const error = Reflect.get(produced, 'error');
      const failureArtifacts = Reflect.get(produced, 'artifacts') ?? [];
      if (!validateArtifactRefs(failureArtifacts)) {
        return {
          terminal: {
            outcome: 'failed',
            failure: domainFailureError(
              'artifact-ref-invalid',
              'failure artifact refs to be serializable ArtifactRef values',
              'Return refs created by createArtifactRef.',
            ),
            artifacts: [],
          },
        };
      }
      return {
        terminal: {
          outcome: 'failed',
          failure: isToolRuntimeError(error) ? error : domainError(error as ToolDomainFailure),
          artifacts: failureArtifacts,
        },
      };
    }
    result = Reflect.get(produced, 'value');
    snapshotAfter = Reflect.get(produced, 'snapshotAfter');
    artifacts = Reflect.get(produced, 'artifacts') ?? [];
  }

  if (!isSerializableValue(result)) {
    return {
      terminal: {
        outcome: 'failed',
        failure: domainFailureError(
          'terminal-not-serializable',
          'the result to be JSON serializable',
          'Return plain JSON data and ArtifactRef values instead of live handles.',
        ),
        artifacts: [],
      },
    };
  }
  const parsedResult = contribution.descriptor.resultSchema.parse(result);
  if (!parsedResult.ok) {
    return {
      terminal: {
        outcome: 'failed',
        failure: domainFailureError(
          'result-schema-invalid',
          'the result to satisfy resultSchema',
          parsedResult.error,
        ),
        artifacts: [],
      },
    };
  }
  if (!validateArtifactRefs(artifacts)) {
    return {
      terminal: {
        outcome: 'failed',
        failure: domainFailureError(
          'artifact-ref-invalid',
          'artifact refs to be serializable ArtifactRef values',
          'Return refs created by createArtifactRef.',
        ),
        artifacts: [],
      },
    };
  }
  const requiredEvidence = [
    ...new Set([...(contribution.descriptor.evidence ?? []), ...(options.evidence ?? [])]),
  ];
  const missingEvidence = requiredEvidence.filter(
    (kind) => !artifacts.some((artifact) => artifact.kind === kind),
  );
  if (missingEvidence.length > 0) {
    return {
      terminal: {
        outcome: 'failed',
        failure: artifactIncompleteError(missingEvidence, runId),
        artifacts,
      },
    };
  }
  return {
    terminal: {
      outcome: 'succeeded',
      result: parsedResult.value,
      artifacts,
      ...(snapshotAfter === undefined ? {} : { snapshotAfter }),
    },
    ...(cleanup === undefined ? {} : { cleanup }),
  };
}

export function createToolRuntime<TArgs, TResult>(
  contributions: readonly ToolContribution<TArgs, TResult>[],
): ToolRuntime;
export function createToolRuntime(contributions: readonly unknown[]): ToolRuntime;
export function createToolRuntime(contributions: readonly unknown[]): ToolRuntime {
  const byId = new Map<string, ToolContribution<unknown, unknown>>();
  for (const candidate of contributions) {
    if (typeof candidate !== 'object' || candidate === null) {
      throw new TypeError('Tool contributions must be objects');
    }
    const contribution = candidate as ToolContribution<unknown, unknown>;
    if (typeof contribution.execute !== 'function') {
      throw new TypeError('Tool contributions must provide an executor');
    }
    const id = contribution.descriptor.id;
    if (byId.has(id)) throw new TypeError(`Duplicate tool contribution id: ${id}`);
    byId.set(id, contribution);
  }

  const list = (): readonly ToolDescriptor[] =>
    [...byId.values()].map((contribution) => contribution.descriptor);

  const run = <TArgs, TResult>(
    contribution: ToolContribution<TArgs, TResult>,
    args: TArgs,
    options: ToolRunOptions = {},
  ): ToolRun<TResult> => {
    const runId = `${contribution.descriptor.id}:${createRandomUuid()}`;
    const channel = eventChannel();
    const controller = new AbortController();
    const startedAtMs = performance.now();
    const cleanups: CleanupEntry[] = [];
    let executeMs: number | undefined;
    let terminalStarted = false;
    let cleanupReport: ToolCleanupReport = {
      census: { worlds: 0, renderers: 0, canvases: 0, leases: 0 },
      failures: [],
    };
    let cancelReason = 'cancelled by caller';
    let resolveTerminal!: (terminal: ToolTerminal<TResult>) => void;
    const terminal = new Promise<ToolTerminal<TResult>>((resolve) => {
      resolveTerminal = resolve;
    });
    let resolveExecutorExited!: () => void;
    const executorExited = new Promise<void>((resolve) => {
      resolveExecutorExited = resolve;
    });

    const settle = async (candidate: ToolTerminal<TResult>): Promise<void> => {
      if (terminalStarted) return;
      terminalStarted = true;
      controller.abort();
      const finalizeStartedAtMs = performance.now();
      const cleanupFailure = await runCleanups(cleanups);
      const failure =
        cleanupFailure !== undefined
          ? cleanupFailure
          : candidate.outcome === 'succeeded'
            ? toolCleanupFailure(cleanupReport)
            : undefined;
      const finalizeMs = Math.max(0, performance.now() - finalizeStartedAtMs);
      const timing = buildToolTiming(startedAtMs, executeMs, finalizeMs);
      const finalTerminal: ToolTerminal<TResult> =
        failure !== undefined
          ? {
              outcome: 'failed',
              failure: cleanupError(runId, failure),
              artifacts: candidate.artifacts,
              cleanup: cleanupReport,
              ...(candidate.snapshotAfter === undefined
                ? {}
                : { snapshotAfter: candidate.snapshotAfter }),
              timing,
            }
          : { ...candidate, cleanup: cleanupReport, timing };
      resolveTerminal(finalTerminal);
      channel.emit({
        kind: 'terminal',
        runId,
        outcome: finalTerminal.outcome,
        atMs: performance.now(),
      });
      channel.close();
    };

    const context: ToolExecutionContext = {
      runId,
      signal: controller.signal,
      ...(options.owner === undefined ? {} : { owner: options.owner }),
      ...(options.caller === undefined ? {} : { caller: options.caller }),
      ...(options.snapshot === undefined ? {} : { snapshot: options.snapshot }),
      emit: (event) => {
        if (!terminalStarted) channel.emit({ ...event, runId });
      },
      addCleanup: (cleanup) => {
        if (terminalStarted) {
          void cleanup();
          return;
        }
        cleanups.push({ owner: 'cleanup:active', cleanup });
      },
      setCleanupReport: (report) => {
        cleanupReport = {
          census: { ...report.census },
          failures: [...report.failures],
        };
      },
      require: <T>(capability: ToolCapability<T>) => {
        if (terminalStarted) {
          return { ok: false as const, error: terminalError(runId, 'succeeded') };
        }
        const resolved = options.capabilityResolver?.(capability);
        if (resolved !== undefined) return resolved;
        return {
          ok: false as const,
          error: capabilityUnavailableError(capability.id, contribution.descriptor.realm),
        };
      },
      runChild: async (childContribution, childArgs, childOptions = {}) => {
        if (terminalStarted) {
          return {
            outcome: 'failed',
            failure: terminalError(runId, 'failed'),
            artifacts: [],
          };
        }
        const childRun = runtime.run(childContribution, childArgs, {
          ...childOptions,
          signal: controller.signal,
          ...(childOptions.capabilityResolver === undefined &&
          options.capabilityResolver !== undefined
            ? { capabilityResolver: options.capabilityResolver }
            : {}),
          ...(options.snapshot === undefined ? {} : { snapshot: options.snapshot }),
        });
        channel.emit({
          kind: 'child-started',
          runId,
          childRunId: childRun.id,
          atMs: performance.now(),
        });
        if (!terminalStarted) {
          cleanups.push({
            owner: `child:${childRun.id}`,
            cleanup: () => {
              childRun.cancel('parent terminal');
            },
          });
        }
        return childRun.terminal;
      },
    };

    const failWith = (
      failure: ToolRuntimeError,
      artifacts: readonly ArtifactRef[] = [],
    ): Promise<void> => settle({ outcome: 'failed', failure, artifacts });

    const failDomain = (
      code: string,
      expected: string,
      hint: string,
      detail?: JsonValue,
    ): Promise<void> => failWith(domainFailureError(code, expected, hint, detail), []);

    const cancel = (reason = 'cancelled by caller'): void => {
      cancelReason = reason;
      void failWith(cancellationError(reason), []);
    };

    const timeout =
      options.deadlineMs === undefined
        ? undefined
        : setTimeout(
            () => void failWith(timeoutError(options.deadlineMs as number), []),
            options.deadlineMs,
          );

    channel.emit({ kind: 'started', runId, atMs: performance.now() });
    void (async () => {
      try {
        let parsedArgs: ReturnType<typeof contribution.descriptor.argsSchema.parse>;
        try {
          parsedArgs = contribution.descriptor.argsSchema.parse(args);
        } catch (cause) {
          return await failWith(invalidArgsError(errMsg(cause), serializablePreview(args)));
        }
        if (!parsedArgs.ok)
          return void failWith(invalidArgsError(parsedArgs.error, serializablePreview(args)));
        if (options.signal?.aborted) {
          cancelReason = 'aborted by caller';
          return void failWith(cancellationError(cancelReason));
        }
        const onAbort = (): void => cancel('aborted by caller');
        options.signal?.addEventListener('abort', onAbort, { once: true });
        let produced: unknown;
        const executeStartedAtMs = performance.now();
        try {
          produced = await contribution.execute(parsedArgs.value, context);
        } finally {
          executeMs = Math.max(0, performance.now() - executeStartedAtMs);
          options.signal?.removeEventListener('abort', onAbort);
        }
        if (terminalStarted) return;
        if (controller.signal.aborted) return void failWith(cancellationError(cancelReason));
        const resolved = resolveProducedTerminal(produced, contribution, options, runId);
        if (resolved.cleanup !== undefined) cleanupReport = resolved.cleanup;
        await settle(resolved.terminal);
      } catch (cause) {
        await failDomain(
          'executor-threw',
          'the contribution executor to return a result',
          errMsg(cause),
        );
      } finally {
        if (timeout !== undefined) clearTimeout(timeout);
        resolveExecutorExited();
      }
    })();

    return {
      id: runId,
      events: channel.events,
      terminal,
      executorExited,
      cancel,
      disconnect: (transport = 'tool transport') => void failWith(disconnectedError(transport), []),
      providerExit: (provider = 'provider') =>
        void failDomain(
          'provider-exit',
          'the provider to remain alive until terminal',
          'Restart the provider and retry from the serialized snapshot.',
          provider,
        ),
    };
  };

  const runtime: ToolRuntime = {
    list,
    describe: (id) => byId.get(id)?.descriptor,
    get: (id) => byId.get(id),
    run,
  };
  return runtime;
}
