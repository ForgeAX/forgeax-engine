import type { SceneRosterObservation } from '@forgeax/engine-scene/internal';
import { err, type Result } from '@forgeax/engine-types';
import type { PreparedMeshSource } from './prepared-mesh-source';

export type StagedMeshSourceFailure =
  | 'source'
  | 'session'
  | 'collision'
  | 'material'
  | 'instances'
  | 'successor'
  | 'busy'
  | 'closed'
  | 'native-bridge-unavailable'
  | 'view-obsolete';

export class StagedMeshSourceError extends Error {
  readonly code = 'staged-mesh-source-invalid' as const;
  override readonly name = 'StagedMeshSourceError';
  constructor(
    readonly detail: { readonly reason: StagedMeshSourceFailure },
    cause?: unknown,
  ) {
    super(`Staged mesh source: ${detail.reason}`, cause === undefined ? undefined : { cause });
  }
}

export interface StagedMeshSourceStatus {
  readonly phase:
    | 'extracting'
    | 'reserving-rows'
    | 'preparing-resources'
    | 'admitting'
    | 'resident-input'
    | 'failed'
    | 'retiring'
    | 'retired';
  readonly resources?: Readonly<{
    readonly phase?: string | undefined;
    readonly [key: string]: unknown;
  }>;
  readonly pending?: Promise<void> | undefined;
  readonly members: number;
  readonly admitted: number;
  readonly reserved: number;
}

/** Internal CPU source admission only. This never issues native readiness or opens execution. */
export interface StagedMeshSource {
  readonly group: unknown;
  readonly hasRasterRows: boolean;
  step(): Result<StagedMeshSourceStatus, StagedMeshSourceError>;
  acceptSource(next: SceneRosterObservation): Result<void, StagedMeshSourceError>;
  setActive(active: boolean): Result<void, StagedMeshSourceError>;
  isCurrent(): boolean;
  retireStep(): Result<StagedMeshSourceStatus, StagedMeshSourceError>;
  inspect(): StagedMeshSourceStatus;
}

/** The source owns observation and stop proof. Device state never reads its World. */
export interface MeshSourceStageInput {
  readonly members: readonly number[];
  readonly namespace: object;
  readonly version: object;
  assertCurrent(): void;
  isCurrent(): boolean;
  extract(
    current: () => boolean,
  ): Generator<
    void,
    Result<Pick<PreparedMeshSource, 'renderables' | 'materialSnapshots' | 'isCurrent'>, Error>
  >;
  stopped(): boolean;
  dispose(): void;
}

export class MeshSourceStage<TInput extends MeshSourceStageInput = MeshSourceStageInput> {
  readonly group: unknown = undefined;
  readonly hasRasterRows = false;

  constructor(protected readonly input: TInput) {}

  protected transitionSource(_run: (input: TInput) => void): Result<void, StagedMeshSourceError> {
    return err(new StagedMeshSourceError({ reason: 'closed' }));
  }

  step(): Result<StagedMeshSourceStatus, StagedMeshSourceError> {
    return err(new StagedMeshSourceError({ reason: 'closed' }));
  }

  isActive(): boolean {
    return false;
  }

  setActive(_active: boolean): Result<void, StagedMeshSourceError> {
    return err(new StagedMeshSourceError({ reason: 'closed' }));
  }

  isCurrent(): boolean {
    return this.input.isCurrent();
  }

  retireStep(): Result<StagedMeshSourceStatus, StagedMeshSourceError> {
    return err(new StagedMeshSourceError({ reason: 'closed' }));
  }

  inspect(): StagedMeshSourceStatus {
    return {
      phase: 'retired',
      members: this.input.members.length,
      admitted: 0,
      reserved: 0,
    };
  }
}
