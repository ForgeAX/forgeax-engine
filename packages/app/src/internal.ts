// Non-stable implementation seam for engine-owned consumers.

export {
  type CoreEngineProfileOptions,
  coreEngineProfile,
} from './internal/engine-core-profile';
export { type AppLevelCandidate, appLevelOwner } from './levels/app-level-owner';
export {
  createLevelCandidate,
  type LevelCandidate,
  LevelCandidateError,
  type LevelCandidatePhase,
  type LevelCandidateStatus,
} from './levels/candidate';
