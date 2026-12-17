// @forgeax/engine-render/debug-draw -- public barrel.
//
// Immediate-mode wireframe staging: a DebugDrawSource collects line vertices for one frame
// (line / aabb / sphere / frustum / arrow / axes) and hands them to the renderer that draws them.

export {
  createDebugDrawSource,
  DEBUG_OVERLAY_SHADER,
  type DebugDrawShapes,
  DebugDrawSource,
  type DebugDrawSourceOptions,
  type DebugOverlayBatch,
  INITIAL_VERTEX_CAPACITY,
  MAX_VERTEX_CAPACITY,
  VERTEX_STRIDE_BYTES,
} from './source';
