// Material schema and render-state contracts.
/// <reference types="@webgpu/types" />

/** 7 numeric WGSL types — std140-packed into one merged UBO entry. */
export type NumericParamType = 'f32' | 'i32' | 'u32' | 'vec2' | 'vec3' | 'vec4' | 'color';

/** 9 texture-binding-family WGSL types: 7 texture views + 2 sampler kinds. */
export type TextureBindingParamType =
  | 'texture2d'
  | 'texture2d_array'
  | 'texture3d'
  | 'texture_cube'
  | 'texture_depth_2d'
  | 'texture_cube_array'
  | 'texture_external'
  | 'sampler'
  | 'sampler_comparison';

/** 1 storage-binding type (e.g. skin palette buffer). */
export type StorageBindingParamType = 'storage_buffer';

/** Closed union of WGSL material-parameter type literals (17 members). */
export type MaterialParamType =
  | NumericParamType
  | TextureBindingParamType
  | StorageBindingParamType;

/** v2 material parameter type whitelist — 17 ordered literal tuple. */
export const MATERIAL_PARAM_TYPES = [
  'f32',
  'i32',
  'u32',
  'vec2',
  'vec3',
  'vec4',
  'color',
  'texture2d',
  'texture2d_array',
  'texture3d',
  'texture_cube',
  'texture_depth_2d',
  'texture_cube_array',
  'texture_external',
  'sampler',
  'sampler_comparison',
  'storage_buffer',
] as const satisfies readonly MaterialParamType[];

export interface NumericParamSchemaEntry {
  readonly name: string;
  readonly type: NumericParamType;
  /** Asset-side color transfer function; runtime UBO values are always linear. */
  readonly colorSpace?: 'srgb' | 'linear';
  readonly default?: number | readonly number[];
}

// Resource schema entries declare bindings. Defaults belong only to numeric
// UBO entries; resource values and sampler pairing have their own owners.
export interface TextureBindingParamSchemaEntry {
  readonly name: string;
  readonly type: TextureBindingParamType;
  /** Cooked textureLoad-only bindings admit float textures without filtering support. */
  readonly sampleType?: 'float' | 'unfilterable-float';
}

// Storage-binding-family schema entry (storage_buffer).
// Always an independent binding, not merged into the UBO run.
export interface StorageBindingParamSchemaEntry {
  readonly name: string;
  readonly type: StorageBindingParamType;
}

export type {
  DerivedMaterialInterface,
  DerivedNumericMember,
  DeriveOutput,
  ImmutableParamSchemaProjection,
  MaterialBindingSpan,
  MaterialCoordinateRecordLayout,
  MaterialParameterProjection,
  MaterialParameterResourceProjection,
  MaterialParameterTextureProjection,
  MaterialResourceBindingLayout,
  MaterialResourceKind,
  ParamSchemaDeriveObservationKind,
  ParamSchemaDeriveObserver,
  ParamSchemaProjectionOwnerStats,
  UboFieldLayout,
  UboLayout,
} from './derive-paramschema.js';
export {
  derive,
  deriveObserved,
  findUndeclaredSampledTextures,
  getAdmittedParamSchemaInterface,
  inferMaterialParameterKind,
  MATERIAL_NUMERIC_LAYOUT,
  MATERIAL_TEXTURE_LAYOUT,
  ParamSchemaProjectionOwner,
} from './derive-paramschema.js';

export type ParamSchemaEntry =
  | NumericParamSchemaEntry
  | TextureBindingParamSchemaEntry
  | StorageBindingParamSchemaEntry;

/** Standard render queue constants. */
export const RenderQueue = {
  /** Skybox / backdrop draw, processed first. */
  Background: 1000,
  /** Opaque geometry draw — default queue for solid surfaces. */
  Geometry: 2000,
  /** Alpha-tested geometry (clip/discard in fragment shader) — drawn after opaque,
   *  before transparent to avoid overdraw. */
  AlphaTest: 2450,
  /** Transparent / alpha-blended geometry — drawn back-to-front after opaque pass. */
  Transparent: 3000,
  /** Overlay / UI / debug lines — drawn last. */
  Overlay: 4000,
} as const;

/** Type alias for the 5-member RenderQueue value union (1000 | 2000 | 2450 | 3000 | 4000). */
export type RenderQueue = (typeof RenderQueue)[keyof typeof RenderQueue];

export interface StencilFaceState {
  /** Default: `'never'`. */
  readonly compare?: GPUCompareFunction;
  /** Default: `'keep'`. */
  readonly failOp?: GPUStencilOperation;
  /** Default: `'keep'`. */
  readonly depthFailOp?: GPUStencilOperation;
  /** Default: `'keep'`. */
  readonly passOp?: GPUStencilOperation;
}

/** Material render-state POD interface — all fields optional. */
export interface MaterialRenderState {
  /** Projection of the selected MaterialPass outputs; not a second authoring authority. */
  readonly outputs?: readonly import('./material/asset.js').MaterialColorOutput[];
  /** Face culling mode. Default: `'back'` (cull back faces). */
  readonly cullMode?: 'none' | 'front' | 'back';
  /** Depth comparison function. Default: `'less'`. */
  readonly depthCompare?: GPUCompareFunction;
  /** Whether depth writes are enabled. Default: `true`. */
  readonly depthWriteEnabled?: boolean;
  /** RGBA bit mask (R=1, G=2, B=4, A=8). Default: 15; 0 preserves depth-only occlusion. */
  readonly colorWriteMask?: GPUColorWriteFlags;
  /** Constant polygon depth offset, in implementation-defined units. Signed 32-bit integer; default: 0. */
  readonly depthBias?: number;
  /** Polygon depth offset scaled by the maximum depth slope. Default: 0. */
  readonly depthBiasSlopeScale?: number;
  /** Clamp on the polygon depth offset; 0 means unclamped. Default: 0. */
  readonly depthBiasClamp?: number;
  /** Blend state descriptor (spec-aligned with `GPUBlendState`). Default: undefined (no blending). */
  readonly blend?: GPUBlendState;
  readonly fog?: boolean;
  /** Enable alpha-to-coverage when the active camera uses MSAA. Default: `false`. */
  readonly alphaToCoverageEnabled?: boolean;
  /** Stencil face state. Default: undefined (no stencil operations). */
  readonly stencil?: StencilFaceState;
  readonly stencilReadMask?: number;
  readonly stencilWriteMask?: number;
  /** Front-face winding (mirrors GPUPrimitiveState.frontFace). Default: `'ccw'`. */
  readonly frontFace?: 'ccw' | 'cw';
}

/** Render-pass kind -- open string, no longer a closed union. */
export type PassKind = string;

/** Engine-shipped pass kinds -- discoverable constant catalogue. */
export const KNOWN_PASS_KINDS: readonly string[] = [
  'forward',
  'deferred',
  'temporal',
  'lighting',
  'shadow-caster',
  'point-shadow-caster',
  'post-process',
  'skybox',
] as const;

/** Pass selector — maps tag keys to allowed value lists. */
export type PassSelector = Record<string, readonly string[]>;

export { stripWgslComments } from './wgsl-comments.js';
