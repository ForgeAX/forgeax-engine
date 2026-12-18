import type { AssetContentLease } from '@forgeax/engine-assets-runtime/internal';
import type { SourceViewPreparation } from '@forgeax/engine-render/internal';
import type {
  StagedMeshSource,
  StagedMeshSourceError,
} from '@forgeax/engine-runtime/internal/publication';
import type { SceneRosterObservation } from '@forgeax/engine-scene/internal';
import type { Result } from '@forgeax/engine-types';

/** Members one Level preparation step makes resident, so a step stays a bounded share of a frame. */
export const PREPARED_MEMBERS_PER_STEP = 16;

export interface LevelRenderSelection {
  readonly active: boolean;
  readonly frameId: number;
  readonly revision: number;
}

export interface CandidateRenderSource extends Omit<StagedMeshSource, 'group' | 'setActive'> {
  setActive(active: boolean): Result<void | Promise<LevelRenderSelection>, StagedMeshSourceError>;
}

export interface CandidateRenderPreparation {
  readonly source: CandidateRenderSource;
  readonly prepareViews?: (current: () => boolean) => SourceViewPreparation;
}

export interface CandidateRenderHost {
  current(): boolean;
  batchSelections?(apply: () => void): void;
  beginStagedGroup(
    observation: SceneRosterObservation,
    content: AssetContentLease,
  ): Result<CandidateRenderPreparation, StagedMeshSourceError>;
}

export class LevelViewObsoleteError extends Error {
  constructor(cause: unknown) {
    super('The current Renderer Views require Level preparation', { cause });
  }
}
