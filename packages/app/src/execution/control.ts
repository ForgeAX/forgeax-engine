import type { AudioState } from '@forgeax/engine-audio';
import type { World } from '@forgeax/engine-ecs';
import type { Renderer, RenderInspection } from '@forgeax/engine-render';
import { err } from '@forgeax/engine-types';
import { makeAppError } from '../errors';
import { createFramePacer, type FramePacer } from '../internal/frame-pacer';
import { readRendererInspection } from './renderer-inspection';
import { executionAudioReport, executionWorldReport } from './report';
import type {
  ExecutionControl,
  ExecutionEngineHealth,
  ExecutionRendererInspectionOptions,
  ExecutionRendererInspectionResult,
  ExecutionReport,
} from './types';
import { readLocalGiDiagnostics } from './worker-configuration-bridge';
import { serializableDetail } from './worker-error';

export function cloneExecutionReport(report: ExecutionReport): ExecutionReport {
  return structuredClone(report);
}

export interface LocalExecutionControl extends ExecutionControl {
  setEngineHealth(health: ExecutionEngineHealth): void;
  /** The main-realm frame loop admits callbacks through this limit. */
  readonly framePacer: FramePacer;
}

export interface LocalExecutionReportProviders {
  readonly audio?: () => AudioState;
  readonly world?: () => World['execution'];
  readonly frame?: () => ExecutionReport['frame'];
  readonly renderer?: () => Renderer | undefined;
}

export function createLocalExecutionControl(
  initial: ExecutionReport,
  providers: LocalExecutionReportProviders = {},
): LocalExecutionControl {
  let current = cloneExecutionReport(initial);
  const framePacer = createFramePacer();
  return {
    framePacer,
    setFrameRateLimit: (framesPerSecond) => framePacer.setLimit(framesPerSecond),
    readGiDiagnostics: () => readLocalGiDiagnostics(providers.renderer?.()),
    inspectRenderer: <K extends keyof RenderInspection = keyof RenderInspection>(
      options?: ExecutionRendererInspectionOptions<K>,
    ): Promise<ExecutionRendererInspectionResult<Pick<RenderInspection, K>>> =>
      Promise.resolve(readRendererInspection(providers.renderer?.(), options?.signal, options)),
    setEngineHealth: (health) => {
      current = { ...current, engine: { ...current.engine, health } };
    },
    report: () => {
      // Sample the World's sealed execution state once so integrity, guidance
      // and the first cause describe the same owner state, even inside onError.
      const world = providers.world?.();
      const fault = world?.fault;
      return cloneExecutionReport({
        ...current,
        engine: fault == null ? current.engine : { ...current.engine, health: 'faulted' },
        world: world === undefined ? current.world : executionWorldReport(world),
        fault:
          world === undefined
            ? current.fault
            : fault == null
              ? null
              : {
                  source: 'world',
                  code: fault.code,
                  expected: 'World remains healthy through update',
                  hint: 'rebuild the poisoned World explicitly',
                  detail: serializableDetail(fault),
                  partialWrite: fault.partialWrite,
                  retryable: fault.retryable,
                },
        frame: providers.frame?.() ?? current.frame,
        audio: executionAudioReport(providers.audio?.()),
      });
    },
    rebuild: async () =>
      err(
        makeAppError('app-execution-rebuild-failed', {
          worldIdentity: current.world.identity,
          cause: new Error('This local assembly has no bootstrap module.'),
        }),
      ),
  };
}
