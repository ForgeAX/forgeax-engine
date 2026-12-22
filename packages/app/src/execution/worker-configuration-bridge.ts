import type { GiDiagnostics, Renderer } from '@forgeax/engine-render';
import { err, ok, type Result } from '@forgeax/engine-types';
import { staleConfiguration } from '../configuration-apply';
import type {
  EngineConfigurationControl,
  EngineConfigurationFrame,
  EngineConfigurationInspection,
} from '../configuration-control';
import {
  type EngineConfigurationDefinition,
  EngineConfigurationError,
  type EngineStartupPlan,
  freezeConfiguration,
  ownConfigurationData,
  type QualitySelection,
  resolveEngineStartup,
} from '../configuration-core';
import type {
  ExecutionConfigurationSetQualityMessage,
  HostConfigurationSetQualityResultMessage,
} from './protocol';
import { serializableDetail } from './worker-error';

export function freezeGiDiagnostics(gi: GiDiagnostics | undefined): GiDiagnostics | undefined {
  if (gi === undefined) return undefined;
  return Object.freeze({
    requestedMode: gi.requestedMode,
    effectiveMode: gi.effectiveMode,
    gather: gi.gather,
    fallbackReason: gi.fallbackReason,
    active: gi.active,
    activePasses: Object.freeze([...gi.activePasses]),
    ...(gi.error === undefined ? {} : { error: gi.error }),
  });
}

export function readLocalGiDiagnostics(renderer: Renderer | undefined): GiDiagnostics | undefined {
  if (
    renderer === undefined ||
    typeof renderer.inspect !== 'function' ||
    renderer.state() !== 'alive'
  )
    return undefined;
  try {
    return freezeGiDiagnostics(renderer.inspect({ fields: ['gi'] }).gi);
  } catch {
    return undefined;
  }
}

export function serializeConfigurationResult(
  requestId: number,
  worldIdentity: string,
  inspection: EngineConfigurationInspection,
  result: Result<EngineStartupPlan, EngineConfigurationError>,
): HostConfigurationSetQualityResultMessage {
  return {
    kind: 'host-configuration-result',
    requestId,
    worldIdentity,
    requested: inspection.requested,
    applied: inspection.applied,
    ...(inspection.pendingRestart === undefined
      ? {}
      : { pendingRestart: inspection.pendingRestart }),
    result: result.ok
      ? { ok: true, value: result.value }
      : {
          ok: false,
          error: {
            code: result.error.code,
            expected: result.error.expected,
            hint: result.error.hint,
            detail: {
              path: result.error.detail.path,
              reason: result.error.detail.reason,
              ...(result.error.detail.cause === undefined
                ? {}
                : { cause: serializableDetail(result.error.detail.cause) }),
            },
          },
        },
  };
}

export interface WorkerRealmConfigurationBridge extends EngineConfigurationControl {
  adoptAppliedPlan(plan: EngineStartupPlan): void;
  observeFrame(kind: 'submitted' | 'completed', frame: EngineConfigurationFrame): void;
  receiveHostResult(message: HostConfigurationSetQualityResultMessage): void;
  dispose(): void;
}

export interface WorkerRealmConfigurationOptions {
  readonly worldIdentity: string;
  readonly definition: EngineConfigurationDefinition;
  readonly startup: EngineStartupPlan;
  isReady(): boolean;
  applyBootstrap(plan: EngineStartupPlan): Result<void, EngineConfigurationError>;
  postToHost(message: ExecutionConfigurationSetQualityMessage): void;
}

interface PendingHostQualityRequest {
  finish(result: Result<EngineStartupPlan, EngineConfigurationError>): void;
}

function parseSelectionSnapshot(
  selection: QualitySelection,
): Result<QualitySelection, EngineConfigurationError> {
  try {
    return ok(ownConfigurationData(selection, 'quality') as QualitySelection);
  } catch (cause) {
    return err(
      cause instanceof EngineConfigurationError
        ? cause
        : new EngineConfigurationError('configuration-invalid', {
            path: 'quality',
            reason: 'quality request could not be copied',
            cause,
          }),
    );
  }
}

export function createWorkerRealmConfigurationControl(
  options: WorkerRealmConfigurationOptions,
): WorkerRealmConfigurationBridge {
  const { quality: _initialQuality, ...ownedDefinition } = ownConfigurationData(
    options.definition,
  ) as EngineConfigurationDefinition;
  let requested = options.startup;
  let applied = options.startup;
  let pendingRestart: EngineStartupPlan | undefined;
  let failure: EngineConfigurationError | undefined;
  let submittedRevision: number | undefined;
  let completedRevision: number | undefined;
  let disposed = false;
  let nextRequestId = 0;
  let queue = Promise.resolve();
  const pending = new Map<number, PendingHostQualityRequest>();

  const inspect = (): EngineConfigurationInspection =>
    Object.freeze({
      requested,
      applied,
      ...(pendingRestart === undefined ? {} : { pendingRestart }),
      rendering: Object.freeze({
        ...(submittedRevision === undefined ? {} : { submittedRevision }),
        ...(completedRevision === undefined ? {} : { completedRevision }),
      }),
      ...(failure === undefined ? {} : { failure }),
    });

  const applyBootstrapSelection = (
    snapshot: QualitySelection,
  ): Result<EngineStartupPlan, EngineConfigurationError> => {
    const resolved = resolveEngineStartup(
      ownedDefinition,
      options.startup.facts,
      snapshot,
      requested.revision + 1,
    );
    if (!resolved.ok) return resolved;
    requested = resolved.value;
    failure = undefined;
    if (requested.rendering.textureMipSkip !== applied.rendering.textureMipSkip) {
      pendingRestart = requested;
      failure = new EngineConfigurationError('configuration-recreate-required', {
        path: 'quality.groups.textures',
        reason: 'texture residency must be recreated before this request can apply',
      });
      return err(failure);
    }
    const accepted = options.applyBootstrap(requested);
    if (!accepted.ok) {
      failure = accepted.error;
      return accepted;
    }
    applied = requested;
    pendingRestart = undefined;
    return ok(applied);
  };

  const requestHostSelection = (
    snapshot: QualitySelection,
  ): Promise<Result<EngineStartupPlan, EngineConfigurationError>> => {
    const requestId = ++nextRequestId;
    return new Promise((resolve) => {
      const finish = (result: Result<EngineStartupPlan, EngineConfigurationError>) => {
        if (!pending.delete(requestId)) return;
        clearTimeout(deadline);
        resolve(result);
      };
      const deadline = setTimeout(
        () => finish(err(staleConfiguration('host configuration acknowledgement timed out'))),
        30_000,
      );
      pending.set(requestId, { finish });
      try {
        options.postToHost({
          kind: 'host-configuration-set-quality',
          requestId,
          worldIdentity: options.worldIdentity,
          selection: snapshot,
        });
      } catch (cause) {
        finish(
          err(
            new EngineConfigurationError('configuration-stale', {
              path: 'configuration',
              reason: 'configuration transport failed',
              cause,
            }),
          ),
        );
      }
    });
  };

  return {
    inspect,
    adoptAppliedPlan(plan) {
      if (disposed) return;
      freezeConfiguration(plan);
      requested = plan;
      applied = plan;
      pendingRestart = undefined;
      failure = undefined;
    },
    observeFrame(kind, frame) {
      if (
        disposed ||
        frame.presentation !== 'ready' ||
        frame.configurationRevision !== applied.revision
      )
        return;
      if (kind === 'submitted') submittedRevision = frame.configurationRevision;
      else completedRevision = frame.configurationRevision;
    },
    receiveHostResult(message) {
      if (message.worldIdentity !== options.worldIdentity) return;
      const entry = pending.get(message.requestId);
      if (entry === undefined) return;
      if (!disposed) {
        if (message.requested !== undefined) requested = freezeConfiguration(message.requested);
        if (message.applied !== undefined) applied = freezeConfiguration(message.applied);
        pendingRestart =
          message.pendingRestart === undefined
            ? undefined
            : freezeConfiguration(message.pendingRestart);
      }
      if (message.result.ok) {
        const plan = freezeConfiguration(message.result.value);
        if (!disposed) {
          requested = plan;
          applied = plan;
          failure = undefined;
        }
        entry.finish(
          disposed ? err(staleConfiguration('the owning App has been disposed')) : ok(plan),
        );
        return;
      }
      const reconstructed = new EngineConfigurationError(
        message.result.error.code,
        message.result.error.detail,
      );
      if (!disposed) failure = reconstructed;
      entry.finish(err(reconstructed));
    },
    dispose() {
      disposed = true;
      const closed = err(staleConfiguration('the owning Engine realm has been disposed'));
      for (const entry of [...pending.values()]) entry.finish(closed);
      pending.clear();
    },
    setQuality(selection) {
      const parsed = parseSelectionSnapshot(selection);
      if (!parsed.ok) return Promise.resolve(parsed);
      const snapshot = parsed.value;
      let complete!: (result: Result<EngineStartupPlan, EngineConfigurationError>) => void;
      const result = new Promise<Result<EngineStartupPlan, EngineConfigurationError>>((resolve) => {
        complete = resolve;
      });
      queue = queue
        .then(async () => {
          if (disposed) {
            complete(err(staleConfiguration('the owning Engine realm has been disposed')));
            return;
          }
          const outcome = options.isReady()
            ? await requestHostSelection(snapshot)
            : applyBootstrapSelection(snapshot);
          complete(
            disposed
              ? err(staleConfiguration('the owning Engine realm has been disposed'))
              : outcome,
          );
        })
        .catch((cause) => {
          const unexpected =
            cause instanceof EngineConfigurationError
              ? cause
              : new EngineConfigurationError('configuration-invalid', {
                  path: 'quality',
                  reason: 'configuration application failed',
                  cause,
                });
          failure = unexpected;
          complete(err(unexpected));
        });
      return result;
    },
  };
}
