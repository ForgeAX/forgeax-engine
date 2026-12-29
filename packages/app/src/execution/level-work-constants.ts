/** Default time slice (ms) for incremental Level preparation work per frame or turn. */
export const DEFAULT_LEVEL_WORK_SLICE_MS = 2;

/** Members one Level preparation step makes resident so a step stays bounded within a frame. */
export const PREPARED_MEMBERS_PER_STEP = 16;

/** Signals that active Renderer Views require fresh Level preparation before selection. */
export class LevelViewObsoleteError extends Error {
  constructor(cause: unknown) {
    super('The current Renderer Views require Level preparation', { cause });
  }
}
