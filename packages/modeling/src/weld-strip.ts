/**
 * Diagnostic switch used by weld-strip falsifier tests to disable post-cut seam snapping
 * when executing `pipeNetwork({ weld })` through the Rust kernel.
 */
export const STRIP_TUNING = {
  snap: true,
};
