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
import type {
  ArtifactRef,
  JsonValue,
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

export type LeaseTerminationReason =
  | 'terminal'
  | 'cancel'
  | 'timeout'
  | 'disconnect'
  | 'provider-exit';

export interface LeaseCleanupFailure {
  readonly owner: string;
  readonly message: string;
}

export interface LeaseTermination {
  readonly terminalId: string;
  readonly reason: LeaseTerminationReason;
  readonly failures: readonly LeaseCleanupFailure[];
}

export interface LexicalLease {
  readonly state: 'active' | 'terminating' | 'terminated';
  readonly register: (owner: string, cleanup: () => void | Promise<void>) => boolean;
  readonly terminate: (reason: LeaseTerminationReason) => Promise<LeaseTermination>;
}

const errMsg = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));

export function createLexicalLease(runId: string): LexicalLease {
  const cleanups: Array<{ readonly owner: string; readonly cleanup: () => void | Promise<void> }> =
    [];
  let state: LexicalLease['state'] = 'active';
  let termination: Promise<LeaseTermination> | undefined;

  return {
    get state() {
      return state;
    },
    register(owner, cleanup) {
      if (state !== 'active') return false;
      cleanups.push({ owner, cleanup });
      return true;
    },
    terminate(reason) {
      if (termination !== undefined) return termination;
      const terminalId = `${runId}:terminal:${crypto.randomUUID()}`;
      state = 'terminating';
      termination = (async () => {
        const failures: LeaseCleanupFailure[] = [];
        for (let index = cleanups.length - 1; index >= 0; index -= 1) {
          const entry = cleanups[index];
          if (entry === undefined) continue;
          try {
            await entry.cleanup();
          } catch (cause) {
            failures.push({ owner: entry.owner, message: errMsg(cause) });
          }
        }
        state = 'terminated';
        return { terminalId, reason, failures };
      })();
      return termination;
    },
  };
}

/** First cleanup failure, including a non-zero post-disposal resource census. */
export function toolCleanupFailure(report: ToolCleanupReport): string | undefined {
  if (report.failures[0] !== undefined) return report.failures[0];
  const live = Object.entries(report.census).filter(([, count]) => count !== 0);
  return live.length === 0
    ? undefined
    : `live resources remain: ${live.map(([kind, count]) => `${kind}=${count}`).join(', ')}`;
}

export interface ExclusiveTimingResult {
  readonly startedAtMs: number;
  readonly endedAtMs: number;
  readonly totalMs: number;
  readonly phases: Readonly<Record<ToolTimingPhase, ToolPhaseObservation>>;
}

export interface ExclusiveTiming {
  begin(phase: ToolTimingPhase): void;
  end(phase: ToolTimingPhase): void;
  record(phase: ToolTimingPhase, durationMs: number): void;
  finish(): ExclusiveTimingResult;
}

const PHASES: readonly ToolTimingPhase[] = [
  'lookup',
  'lease',
  'transport',
  'execute',
  'capture',
  'finalize',
  'analyze',
];

export function createExclusiveTiming(
  now: () => number = () => performance.now(),
): ExclusiveTiming {
  const phases = Object.fromEntries(
    PHASES.map((phase) => [phase, { status: 'not-applicable' }]),
  ) as Record<ToolTimingPhase, ToolPhaseObservation>;
  let active: { phase: ToolTimingPhase; startedAtMs: number } | undefined;
  let startedAtMs: number | undefined;
  let endedAtMs: number | undefined;
  return {
    begin(phase) {
      if (active !== undefined) throw new TypeError(`phase '${active.phase}' is still open`);
      if (phases[phase].status === 'observed')
        throw new TypeError(`phase '${phase}' was already closed`);
      const at = now();
      startedAtMs ??= at;
      active = { phase, startedAtMs: at };
    },
    end(phase) {
      if (active?.phase !== phase) throw new TypeError(`phase '${phase}' is not the active phase`);
      const at = now();
      phases[phase] = { status: 'observed', durationMs: Math.max(0, at - active.startedAtMs) };
      active = undefined;
      endedAtMs = at;
    },
    record(phase, durationMs) {
      if (!Number.isFinite(durationMs) || durationMs < 0)
        throw new TypeError('phase duration must be finite and non-negative');
      if (phases[phase].status === 'observed')
        throw new TypeError(`phase '${phase}' was already closed`);
      const at = now();
      startedAtMs ??= at - durationMs;
      phases[phase] = { status: 'observed', durationMs };
      endedAtMs = at;
    },
    finish() {
      if (active !== undefined) throw new TypeError(`phase '${active.phase}' is still open`);
      const start = startedAtMs ?? now();
      const end = endedAtMs ?? start;
      return {
        startedAtMs: start,
        endedAtMs: end,
        totalMs: Math.max(0, end - start),
        phases: { ...phases },
      };
    },
  };
}

export function startToolTiming(): number {
  return performance.now();
}

export function finishToolTiming(
  startedAtMs: number,
  operationTiming?: ExclusiveTiming,
): ToolTiming {
  const endedAtMs = performance.now();
  const result = operationTiming?.finish();
  const durationMs = Math.max(0, endedAtMs - startedAtMs);
  if (result === undefined) return { startedAtMs, endedAtMs, durationMs };
  const attributedMs = Object.values(result.phases).reduce(
    (sum, obs) => (obs.status === 'observed' ? sum + obs.durationMs : sum),
    0,
  );
  return {
    startedAtMs,
    endedAtMs,
    durationMs,
    phases: result.phases,
    unattributedMs: Math.max(0, durationMs - attributedMs),
  };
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
  if (descriptor.preview !== undefined && descriptor.preview.realm !== descriptor.realm) {
    throw new TypeError(
      `Tool ${descriptor.id} preview contract declares ${descriptor.preview.realm} but descriptor declares ${descriptor.realm}`,
    );
  }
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
    const runId = `${contribution.descriptor.id}:${crypto.randomUUID()}`;
    const channel = eventChannel();
    const controller = new AbortController();
    const startedAtMs = startToolTiming();
    const operationTiming = createExclusiveTiming();
    const lookupStartedAtMs = startToolTiming();
    operationTiming.record('lookup', Math.max(0, startToolTiming() - lookupStartedAtMs));
    const lease = createLexicalLease(runId);
    const leaseStartedAtMs = startToolTiming();
    operationTiming.record('lease', Math.max(0, startToolTiming() - leaseStartedAtMs));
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

    const settle = async (
      candidate: ToolTerminal<TResult>,
      reason: LeaseTerminationReason = 'terminal',
    ): Promise<void> => {
      if (terminalStarted) return;
      terminalStarted = true;
      controller.abort();
      const finalizeStartedAtMs = startToolTiming();
      const cleanupResult = await lease.terminate(reason);
      const cleanupFailure = cleanupResult.failures[0];
      const failure =
        cleanupFailure !== undefined
          ? `${cleanupFailure.owner}: ${cleanupFailure.message}`
          : candidate.outcome === 'succeeded'
            ? toolCleanupFailure(cleanupReport)
            : undefined;
      operationTiming.record('finalize', Math.max(0, startToolTiming() - finalizeStartedAtMs));
      const timing = finishToolTiming(startedAtMs, operationTiming);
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
        if (!lease.register(`cleanup:${lease.state}`, cleanup)) void cleanup();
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
        lease.register(`child:${childRun.id}`, () => {
          childRun.cancel('parent terminal');
        });
        return childRun.terminal;
      },
    };

    const failWith = (
      failure: ToolRuntimeError,
      artifacts: readonly ArtifactRef[] = [],
      reason: LeaseTerminationReason = 'terminal',
    ): Promise<void> => settle({ outcome: 'failed', failure, artifacts }, reason);

    const failDomain = (
      code: string,
      expected: string,
      hint: string,
      detail?: import('./types.js').JsonValue,
      reason: LeaseTerminationReason = 'terminal',
    ): Promise<void> => failWith(domainFailureError(code, expected, hint, detail), [], reason);

    const cancel = (reason = 'cancelled by caller'): void => {
      cancelReason = reason;
      void failWith(cancellationError(reason), [], 'cancel');
    };

    const timeout =
      options.deadlineMs === undefined
        ? undefined
        : setTimeout(
            () => void failWith(timeoutError(options.deadlineMs as number), [], 'timeout'),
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
        const executeStartedAtMs = startToolTiming();
        try {
          produced = await contribution.execute(parsedArgs.value, context);
        } finally {
          operationTiming.record('execute', Math.max(0, startToolTiming() - executeStartedAtMs));
          options.signal?.removeEventListener('abort', onAbort);
        }
        if (terminalStarted) return;
        if (controller.signal.aborted) return void failWith(cancellationError(cancelReason));
        let result: unknown = produced;
        let snapshotAfter = options.snapshot;
        let artifacts: readonly ArtifactRef[] = [];
        if (isTerminal<TResult>(produced)) {
          if (produced.outcome === 'failed') return await settle(produced);
          result = produced.result;
          snapshotAfter = produced.snapshotAfter;
          artifacts = produced.artifacts;
          cleanupReport = produced.cleanup ?? cleanupReport;
        } else if (hasOkField(produced)) {
          if (produced.ok === false) {
            const error = Reflect.get(produced, 'error');
            const failureArtifacts = Reflect.get(produced, 'artifacts') ?? [];
            if (!validateArtifactRefs(failureArtifacts))
              return await failDomain(
                'artifact-ref-invalid',
                'failure artifact refs to be serializable ArtifactRef values',
                'Return refs created by createArtifactRef.',
              );
            return await failWith(
              isToolRuntimeError(error) ? error : domainError(error as ToolDomainFailure),
              failureArtifacts,
            );
          }
          result = Reflect.get(produced, 'value');
          snapshotAfter = Reflect.get(produced, 'snapshotAfter');
          artifacts = Reflect.get(produced, 'artifacts') ?? [];
        }
        if (!isSerializableValue(result))
          return await failDomain(
            'terminal-not-serializable',
            'the result to be JSON serializable',
            'Return plain JSON data and ArtifactRef values instead of live handles.',
          );
        const parsedResult = contribution.descriptor.resultSchema.parse(result);
        if (!parsedResult.ok)
          return await failDomain(
            'result-schema-invalid',
            'the result to satisfy resultSchema',
            parsedResult.error,
          );
        if (!validateArtifactRefs(artifacts))
          return await failDomain(
            'artifact-ref-invalid',
            'artifact refs to be serializable ArtifactRef values',
            'Return refs created by createArtifactRef.',
          );
        const requiredEvidence = [
          ...new Set([...(contribution.descriptor.evidence ?? []), ...(options.evidence ?? [])]),
        ];
        const missingEvidence = requiredEvidence.filter(
          (kind) => !artifacts.some((artifact) => artifact.kind === kind),
        );
        if (missingEvidence.length > 0)
          return await failWith(artifactIncompleteError(missingEvidence, runId), artifacts);
        await settle({
          outcome: 'succeeded',
          result: parsedResult.value,
          artifacts,
          ...(snapshotAfter === undefined ? {} : { snapshotAfter }),
        });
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
      disconnect: (transport = 'tool transport') =>
        void failWith(disconnectedError(transport), [], 'disconnect'),
      providerExit: (provider = 'provider') =>
        void failDomain(
          'provider-exit',
          'the provider to remain alive until terminal',
          'Restart the provider and retry from the serialized snapshot.',
          provider,
          'provider-exit',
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
