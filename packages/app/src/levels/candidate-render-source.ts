import type { AssetContentLease } from '@forgeax/engine-assets-runtime/internal';
import type { SourceViewPreparation } from '@forgeax/engine-render/internal';
import type {
  StagedMeshSource,
  StagedMeshSourceError,
} from '@forgeax/engine-runtime/internal/publication';
import type { SceneRosterObservation } from '@forgeax/engine-scene/internal';
import type { Result } from '@forgeax/engine-types';

export {
  LevelViewObsoleteError,
  PREPARED_MEMBERS_PER_STEP,
} from '../execution/level-work-constants';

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
