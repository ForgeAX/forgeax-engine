// AUTO-GENERATED from schema/native-abi.schema.json — DO NOT EDIT BY HAND.
// Run `node packages/native-runtime/codegen/generate.mjs` to regenerate.
// ABI_HASH: 0xdf21935e1a283569

export const FORGEAX_NATIVE_ABI_VERSION = 2 as const;
export const FORGEAX_NATIVE_ABI_HASH = 0xdf21935e1a283569n as const;
export const FORGEAX_NATIVE_ABI_HASH_HEX = '0xdf21935e1a283569' as const;

export const HANDLE_TAG = {
  Kernel: 1,
  UiDoc: 2,
  Canvas2D: 3,
  Video: 4,
  XrSession: 5,
  XrUiLayer: 6,
  PhysicsWorld: 7,
} as const;

export const CANVAS2D_BATCH_MAGIC = 'FXC2' as const;
export const CANVAS2D_BATCH_VERSION = 1 as const;
export const CANVAS2D_OP = {
  SAVE: 1,
  RESTORE: 2,
  SET_TRANSFORM: 3,
  RESET_TRANSFORM: 4,
  TRANSFORM: 5,
  TRANSLATE: 6,
  ROTATE: 7,
  SCALE: 8,
  SET_GLOBAL_ALPHA: 9,
  SET_GLOBAL_COMPOSITE_OPERATION: 10,
  SET_FILL_COLOR: 11,
  SET_STROKE_COLOR: 12,
  SET_FILL_LINEAR_GRADIENT: 13,
  SET_STROKE_LINEAR_GRADIENT: 14,
  SET_FILL_RADIAL_GRADIENT: 15,
  SET_STROKE_RADIAL_GRADIENT: 16,
  SET_LINE_WIDTH: 17,
  SET_LINE_CAP: 18,
  SET_LINE_JOIN: 19,
  SET_MITER_LIMIT: 20,
  SET_LINE_DASH: 21,
  SET_LINE_DASH_OFFSET: 22,
  SET_FONT: 23,
  SET_TEXT_ALIGN: 24,
  SET_TEXT_BASELINE: 25,
  BEGIN_PATH: 26,
  PUSH_PATH: 27,
  POP_PATH: 28,
  CLOSE_PATH: 29,
  MOVE_TO: 30,
  LINE_TO: 31,
  QUADRATIC_CURVE_TO: 32,
  BEZIER_CURVE_TO: 33,
  RECT: 34,
  ROUND_RECT: 35,
  ARC: 36,
  ELLIPSE: 37,
  ARC_TO: 38,
  CLEAR_RECT: 39,
  FILL_RECT: 40,
  STROKE_RECT: 41,
  FILL: 42,
  STROKE: 43,
  CLIP: 44,
  FILL_TEXT: 45,
  STROKE_TEXT: 46,
  DRAW_IMAGE_CANVAS: 47,
  DRAW_IMAGE_RGBA: 48,
  RESIZE: 49,
} as const;

export const UI_BATCH_MAGIC = 'FXU1' as const;
export const UI_BATCH_VERSION = 1 as const;
export const UI_OP = {
  SET_ATTRIBUTE: 1,
  REMOVE_ATTRIBUTE: 2,
  INSERT: 3,
  REMOVE: 4,
  SET_TEXT_CONTENT: 5,
  SET_INNER_HTML: 6,
  SET_STYLE: 7,
  SET_VIEWPORT: 8,
  SET_SAFE_AREA_INSETS: 9,
  SET_REDUCED_MOTION: 10,
  SET_TIME: 11,
  FOCUS: 12,
  SET_HOVER: 13,
  SET_HOVER_AT: 14,
  SET_ACTIVE: 15,
  SCROLL_TO: 16,
  SET_SELECT_INDEX: 17,
  SET_OPTION_SELECTED: 18,
  SET_INPUT_CHECKED: 19,
  SET_INPUT_VALUE: 20,
  SET_INPUT_TEXT: 21,
  SET_INPUT_SELECTION: 22,
  SET_CANVAS_LAYER_PROMOTED: 23,
  SET_CANVAS_TEXTURE: 24,
  SYNC_CANVAS_NODE: 25,
} as const;

export const PHYSICS_BATCH_MAGIC = 'FXP1' as const;
export const PHYSICS_BATCH_VERSION = 1 as const;
export const PHYSICS_OP = {
  SET_WORLD_CONFIG: 1,
  UPSERT_RIGID_BODY: 2,
  REMOVE_RIGID_BODY: 3,
  SET_BODY_POSE_VEL_BATCH: 4,
  APPLY_FORCES_IMPULSES_BATCH: 5,
  UPSERT_SHARED_GEOMETRY: 6,
  UPDATE_VOXEL_REGION_DELTA: 7,
  RELEASE_SHARED_GEOMETRY: 8,
  UPSERT_COLLIDER: 9,
  REMOVE_COLLIDER: 10,
  UPSERT_JOINT: 11,
  UPDATE_JOINT_DRIVE: 12,
  REMOVE_JOINT: 13,
  UPSERT_DEFORMABLE: 14,
  UPDATE_DEFORMABLE_PARAMS: 15,
  REMOVE_DEFORMABLE: 16,
  UPSERT_KCC: 17,
  REMOVE_KCC: 18,
  STEP: 19,
} as const;

export const EVENT_BATCH_MAGIC = 'FXE1' as const;
export const EVENT_BATCH_VERSION = 1 as const;
/** Event kind names indexed by wire opcode; opcode 0 carries its own name. */
export const EVENT_KIND_NAMES = [
  '',
  'close-requested',
  'resized',
  'scale-changed',
  'redraw',
  'focus',
  'visibility',
  'key-down',
  'key-up',
  'pointer-move',
  'pointer-down',
  'pointer-up',
  'pointer-wheel',
  'pointer-pinch',
  'pointer-leave',
  'pointer-relative',
  'ime-preedit',
  'ime-commit',
  'ime-cancel',
] as const;
/** Optional event fields in presence-mask bit order. */
export const EVENT_FIELDS = [
  ['width', 'u32'],
  ['height', 'u32'],
  ['scaleFactor', 'f64'],
  ['focused', 'bool'],
  ['visible', 'bool'],
  ['code', 'str'],
  ['key', 'str'],
  ['text', 'str'],
  ['repeat', 'bool'],
  ['shiftKey', 'bool'],
  ['ctrlKey', 'bool'],
  ['altKey', 'bool'],
  ['metaKey', 'bool'],
  ['x', 'f64'],
  ['y', 'f64'],
  ['dx', 'f64'],
  ['dy', 'f64'],
  ['button', 'str'],
  ['generation', 'u32'],
  ['wheelLines', 'bool'],
  ['magnification', 'f64'],
] as const;
