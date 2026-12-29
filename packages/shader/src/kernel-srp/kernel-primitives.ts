// Shared kernel ABI primitive handles, error codes, PSO keys, and texture format tables.
import { err, ok, type Result } from '@forgeax/engine-types';

export { err, ok, type Result };

export type KernelErrorCode =
  | 'kernel-disposed'
  | 'kernel-device-lost'
  | 'kernel-handle-invalid'
  | 'kernel-handle-stale-generation'
  | 'kernel-handle-already-destroyed'
  | 'kernel-protocol-version-mismatch'
  | 'kernel-delta-base-mismatch'
  | 'kernel-delta-malformed'
  | 'kernel-command-stream-malformed'
  | 'kernel-pass-resource-conflict'
  | 'kernel-temp-texture-out-of-scope'
  | 'kernel-capability-unsupported'
  | 'kernel-budget-exceeded'
  | 'kernel-shader-compile-failed'
  | 'kernel-pipeline-create-failed'
  | 'kernel-surface-unavailable'
  | 'kernel-backend-runtime-error';

export class KernelError extends Error {
  readonly code: KernelErrorCode;
  readonly owner: string;
  readonly expected: string;
  readonly hint: string;
  readonly handle?: number;

  constructor(init: {
    readonly code: KernelErrorCode;
    readonly owner: string;
    readonly expected: string;
    readonly hint: string;
    readonly handle?: number;
  }) {
    super(`[${init.code}] (${init.owner}) expected ${init.expected}; ${init.hint}`);
    this.name = 'KernelError';
    this.code = init.code;
    this.owner = init.owner;
    this.expected = init.expected;
    this.hint = init.hint;
    if (init.handle !== undefined) this.handle = init.handle;
  }
}

export function kernelErr<T = never>(
  code: KernelErrorCode,
  owner: string,
  expected: string,
  hint: string,
  handle?: number,
): Result<T, KernelError> {
  return err(
    new KernelError({
      code,
      owner,
      expected,
      hint,
      ...(handle === undefined ? {} : { handle }),
    }),
  );
}

const KNOWN_CODES: ReadonlySet<string> = new Set<KernelErrorCode>([
  'kernel-disposed',
  'kernel-device-lost',
  'kernel-handle-invalid',
  'kernel-handle-stale-generation',
  'kernel-handle-already-destroyed',
  'kernel-protocol-version-mismatch',
  'kernel-delta-base-mismatch',
  'kernel-delta-malformed',
  'kernel-command-stream-malformed',
  'kernel-pass-resource-conflict',
  'kernel-temp-texture-out-of-scope',
  'kernel-capability-unsupported',
  'kernel-budget-exceeded',
  'kernel-shader-compile-failed',
  'kernel-pipeline-create-failed',
  'kernel-surface-unavailable',
  'kernel-backend-runtime-error',
]);

export function parseKernelErrorCode(raw: unknown): KernelErrorCode {
  if (typeof raw === 'string' && KNOWN_CODES.has(raw)) {
    return raw as KernelErrorCode;
  }
  return 'kernel-backend-runtime-error';
}

// 32-bit renderer handles (`tag:1 | generation:11 | slot:20`, 0 = invalid sentinel).

export const INVALID_HANDLE = 0 as const;
export const HANDLE_SLOT_BITS = 20;
export const HANDLE_SLOT_MASK = (1 << HANDLE_SLOT_BITS) - 1;
// The high bit is reserved for frame-local texture handles in command streams.
export const TEMP_TEXTURE_TAG_BIT = 0x8000_0000;
export const HANDLE_GEN_MASK = (TEMP_TEXTURE_TAG_BIT - 1) >>> HANDLE_SLOT_BITS;

export type MeshId = number & { readonly __kernelBrand: 'MeshId' };
export type TextureId = number & { readonly __kernelBrand: 'TextureId' };
export type DynamicTextureId = number & { readonly __kernelBrand: 'DynamicTextureId' };
export type BufferId = number & { readonly __kernelBrand: 'BufferId' };
export type SamplerId = number & { readonly __kernelBrand: 'SamplerId' };
export type ShaderProgramId = number & { readonly __kernelBrand: 'ShaderProgramId' };
export type MaterialId = number & { readonly __kernelBrand: 'MaterialId' };
export type PipelineId = number & { readonly __kernelBrand: 'PipelineId' };
export type RenderObjectId = number & { readonly __kernelBrand: 'RenderObjectId' };
export type LightId = number & { readonly __kernelBrand: 'LightId' };
export type CullId = number & { readonly __kernelBrand: 'CullId' };
export type TempTextureId = number & { readonly __kernelBrand: 'TempTextureId' };
export type BindingSetId = number & { readonly __kernelBrand: 'BindingSetId' };
export type SurfaceId = number & { readonly __kernelBrand: 'SurfaceId' };
export type UniformSliceHandle = number & { readonly __kernelBrand: 'UniformSliceHandle' };

export type TextureOrTempId = TextureId | DynamicTextureId | TempTextureId | SurfaceId;

export function packKernelHandle(slot: number, generation: number): number {
  return (((generation & HANDLE_GEN_MASK) << HANDLE_SLOT_BITS) | (slot & HANDLE_SLOT_MASK)) >>> 0;
}

export function kernelHandleSlot(handle: number): number {
  return handle & HANDLE_SLOT_MASK;
}

export function kernelHandleGeneration(handle: number): number {
  return (handle >>> HANDLE_SLOT_BITS) & HANDLE_GEN_MASK;
}

export function nextKernelGeneration(generation: number): number {
  const next = (generation + 1) & HANDLE_GEN_MASK;
  return next === 0 ? 1 : next;
}

export function isTempTextureHandle(handle: number): boolean {
  return (handle & TEMP_TEXTURE_TAG_BIT) !== 0;
}

export function makeTempTextureHandle(localId: number): TempTextureId {
  return ((TEMP_TEXTURE_TAG_BIT | (localId & 0x7fff_ffff)) >>> 0) as TempTextureId;
}

export type SlotLookupError = 'invalid' | 'stale' | 'destroyed' | 'capacity';

export class GenerationalSlotTable<T> {
  private readonly values: (T | undefined)[] = [];
  private readonly generations: number[] = [];
  private readonly freeList: number[] = [];
  private liveCount = 0;

  get size(): number {
    return this.liveCount;
  }

  insert(value: T): number | null {
    if (this.freeList.length > 0) {
      const slot = this.freeList.pop() as number;
      this.values[slot] = value;
      this.liveCount += 1;
      return packKernelHandle(slot, this.generations[slot] as number);
    }
    if (this.values.length > HANDLE_SLOT_MASK) {
      return null;
    }
    const slot = this.values.length;
    this.values.push(value);
    this.generations.push(1);
    this.liveCount += 1;
    return packKernelHandle(slot, 1);
  }

  get(handle: number): T | undefined {
    if (handle === INVALID_HANDLE || isTempTextureHandle(handle)) return undefined;
    const slot = kernelHandleSlot(handle);
    if (slot >= this.values.length) return undefined;
    if (this.generations[slot] !== kernelHandleGeneration(handle)) return undefined;
    return this.values[slot];
  }

  check(handle: number): SlotLookupError | undefined {
    if (handle === INVALID_HANDLE || isTempTextureHandle(handle)) return 'invalid';
    const slot = kernelHandleSlot(handle);
    if (slot >= this.values.length) return 'invalid';
    if (this.generations[slot] !== kernelHandleGeneration(handle)) return 'stale';
    if (this.values[slot] === undefined) return 'destroyed';
    return undefined;
  }

  remove(
    handle: number,
  ):
    | { readonly ok: true; readonly value: T }
    | { readonly ok: false; readonly reason: SlotLookupError } {
    const fault = this.check(handle);
    if (fault !== undefined) return { ok: false, reason: fault };
    const slot = kernelHandleSlot(handle);
    const value = this.values[slot] as T;
    this.values[slot] = undefined;
    this.generations[slot] = nextKernelGeneration(this.generations[slot] as number);
    this.freeList.push(slot);
    this.liveCount -= 1;
    return { ok: true, value };
  }

  clear(): void {
    this.values.length = 0;
    this.generations.length = 0;
    this.freeList.length = 0;
    this.liveCount = 0;
  }
}

// Fixed 4-BGL binding layout contract and 128-bit integer PSO lookup key.

export const BGL_SLOT_VIEW = 0;
export const BGL_SLOT_MATERIAL = 1;
export const BGL_SLOT_MESH_SCENE = 2;
export const BGL_SLOT_INSTANCES = 3;

/** Explicit fixed 4-BGL scene layout family (`[view, material, scene-objects+lights, instance-rows]`). */
export const LAYOUT_FAMILY_SCENE_4BGL = 2;

/** Explicit 4-BGL deferred lighting layout family (`[view, deferred-gbuffer, scene-objects+lights, instance-rows]`). */
export const LAYOUT_FAMILY_DEFERRED_LIGHTING = 3;

/** Explicit 4-BGL forward screen-shadow receiver layout (`[view+screenShadow+skylight+cookie, material, scene+prefilter, instances]`). */
export const LAYOUT_FAMILY_FORWARD_SCREEN_SHADOW = 10;

/** Explicit 4-BGL position-only depth prepass layout (`[view, material-ubo, objects-only, instances]` — zero texture views). */
export const LAYOUT_FAMILY_DEPTH_POSITION_ONLY = 11;

/** Explicit 2-BGL forward shadow projection layout (`[view+lights+shadowAtlas+projUniform, sceneDepth]`). */
export const LAYOUT_FAMILY_FORWARD_SHADOW_PROJECT = 12;

/** Explicit 4-BGL deferred visible-surface layout (`[view, material, scene, instances+prevObjects+temporalView+visibleSurfaceRows]`). */
export const LAYOUT_FAMILY_DEFERRED_VISIBLE_SURFACE = 13;

/** Reserved TextureId targeting the attached native swapchain surface directly. */
export const SURFACE_SWAPCHAIN_HANDLE = 0x7fff_ffff;

/** Render-state bitmask flags decoded by native wgpu PSO compilation. */
export const RENDER_STATE_DEPTH_WRITE = 1 << 0;
export const RENDER_STATE_DEPTH_LESS_EQUAL = 0 << 1;
export const RENDER_STATE_DEPTH_GREATER_EQUAL = 1 << 1;
export const RENDER_STATE_DEPTH_LESS = 2 << 1;
export const RENDER_STATE_DEPTH_ALWAYS = 3 << 1;
export const RENDER_STATE_CULL_NONE = 0 << 3;
export const RENDER_STATE_CULL_BACK = 1 << 3;
export const RENDER_STATE_CULL_FRONT = 2 << 3;
export const RENDER_STATE_ALPHA_BLEND = 1 << 5;
export const RENDER_STATE_ADDITIVE_BLEND = 1 << 6;
export const RENDER_STATE_DEPTH_COMPARE_HI = 1 << 7;
export const RENDER_STATE_DEPTH_EQUAL = (0 << 1) | (1 << 7);
export const RENDER_STATE_DEPTH_GREATER = (1 << 1) | (1 << 7);
export const RENDER_STATE_PREMULTIPLIED_BLEND = 1 << 8;
export const RENDER_STATE_MULTIPLICATIVE_BLEND = 1 << 9;
export const RENDER_STATE_ALPHA_TO_COVERAGE = 1 << 10;
/** Planner metadata flag on MaterialMeta for EZPMM seeded-depth `Equal` promotion. */
export const RENDER_STATE_SEEDED_EQUAL = 1 << 11;
/** Flips triangle winding to clockwise (`frontFace: 'cw'`) for mirrored/reflected transforms. */
export const RENDER_STATE_FRONT_FACE_CW = 1 << 12;
/** Planner metadata flag indicating bits 16..23 carry a per-material stencil reference (`0..255`). */
export const RENDER_STATE_HAS_STENCIL_REF = 1 << 13;
export const RENDER_STATE_STENCIL_REF_SHIFT = 16;
export const RENDER_STATE_STENCIL_REF_MASK = 0xff << 16;
/** Planner metadata. Only a program declaring fx_pass_variant can opt in. */
export const RENDER_STATE_PASS_VARIANT = 1 << 14;
export const RENDER_STATE_PLANNER_METADATA_MASK =
  RENDER_STATE_SEEDED_EQUAL |
  RENDER_STATE_HAS_STENCIL_REF |
  RENDER_STATE_STENCIL_REF_MASK |
  RENDER_STATE_PASS_VARIANT;

/** Packs a per-material stencil reference (`0..255`) into `renderStateBits` planner metadata. */
export function packRenderStateStencilRef(stencilRef: number): number {
  return (
    (RENDER_STATE_HAS_STENCIL_REF | ((stencilRef & 0xff) << RENDER_STATE_STENCIL_REF_SHIFT)) >>> 0
  );
}

export const VIEW_UNIFORM_BYTES = 2048;
export const VIEW_UNIFORM_SLOT_STRIDE = 2048;

export const PASS_TAG_FORWARD_OPAQUE = 0;
export const PASS_TAG_FORWARD_TRANSPARENT = 1;
export const PASS_TAG_SHADOW_DEPTH = 2;
export const PASS_TAG_DEPTH_PREPASS = 3;
export const PASS_TAG_GBUFFER = 4;
export const PASS_TAG_VELOCITY = 5;
export const PASS_TAG_CUSTOM = 16;

export interface PsoKeyWords {
  readonly w0: number;
  readonly w1: number;
  readonly w2: number;
  readonly w3: number;
}

/**
 * Packs the 128-bit integer PSO key identically to Rust `PsoKey::pack`:
 *   lo = (shaderProgramId:32 << 32) | (vertexLayoutId:8 << 24) | (passAttachmentId:16 << 8) | passTag:8
 *   hi = (layoutFamilyId:16 << 48) | (renderStateBits:32 << 16) | variantFlags:16
 */
export function packPsoKeyInto(
  out: Uint32Array,
  offset: number,
  shaderProgramId: number,
  vertexLayoutId: number,
  passAttachmentId: number,
  passTag: number,
  layoutFamilyId: number,
  renderStateBits: number,
  variantFlags: number,
): void {
  const v = vertexLayoutId & 0xff;
  const a = passAttachmentId & 0xffff;
  const p = passTag & 0xff;
  const l = layoutFamilyId & 0xffff;
  const r = renderStateBits >>> 0;
  const vf = variantFlags & 0xffff;

  // lo low 32 bits: [31:24] v 8b | [23:8] a 16b | [7:0] p 8b
  out[offset] = ((v << 24) | (a << 8) | p) >>> 0;
  // lo high 32 bits: the whole shader program handle, generation included
  out[offset + 1] = shaderProgramId >>> 0;
  // hi low 32 bits: [31:16] r low 16b | [15:0] vf 16b
  out[offset + 2] = (((r & 0xffff) << 16) | vf) >>> 0;
  // hi high 32 bits: [31:16] l 16b | [15:0] r high 16b
  out[offset + 3] = ((l << 16) | (r >>> 16)) >>> 0;
}

export function psoKeyBigInt(w0: number, w1: number, w2: number, w3: number): bigint {
  return (
    BigInt(w0 >>> 0) |
    (BigInt(w1 >>> 0) << 32n) |
    (BigInt(w2 >>> 0) << 64n) |
    (BigInt(w3 >>> 0) << 96n)
  );
}

export type PsoStatus = 'ready' | 'compiling' | 'failed';

export interface PsoTableEntry {
  readonly slotId: number;
  status: PsoStatus;
  readonly w0: number;
  readonly w1: number;
  readonly w2: number;
  readonly w3: number;
}

/** Zero-string integer PSO lookup table matching Rust `PsoTable` slot assignment order. */
export class IntegerPsoTable {
  private readonly byKey = new Map<bigint, PsoTableEntry>();
  private nextSlot = 1;

  get size(): number {
    return this.byKey.size;
  }

  get(w0: number, w1: number, w2: number, w3: number): PsoTableEntry | undefined {
    return this.byKey.get(psoKeyBigInt(w0, w1, w2, w3));
  }

  getOrAdmit(
    w0: number,
    w1: number,
    w2: number,
    w3: number,
    initialStatus: PsoStatus = 'ready',
  ): PsoTableEntry {
    const key = psoKeyBigInt(w0, w1, w2, w3);
    const existing = this.byKey.get(key);
    if (existing !== undefined) return existing;
    const entry: PsoTableEntry = {
      slotId: this.nextSlot++,
      status: initialStatus,
      w0: w0 >>> 0,
      w1: w1 >>> 0,
      w2: w2 >>> 0,
      w3: w3 >>> 0,
    };
    this.byKey.set(key, entry);
    return entry;
  }

  setStatus(w0: number, w1: number, w2: number, w3: number, status: PsoStatus): void {
    const entry = this.byKey.get(psoKeyBigInt(w0, w1, w2, w3));
    if (entry !== undefined) entry.status = status;
  }

  clear(): void {
    this.byKey.clear();
    this.nextSlot = 1;
  }
}

export const VERTEX_LAYOUT_ID_LEGACY_STATIC_48 = 1;
export const VERTEX_LAYOUT_ID_LEGACY_SKINNED_80 = 2;
export const VERTEX_LAYOUT_ID_STATIC_PACKED_24 = 3;
export const VERTEX_LAYOUT_ID_STATIC_PACKED_COLOR_40 = 4;
export const VERTEX_LAYOUT_ID_SKINNED_PACKED_36 = 5;
export const VERTEX_LAYOUT_ID_SKINNED_PACKED_U16_40 = 6;
export const VERTEX_LAYOUT_ID_DEPTH_POS_12 = 7;
export const VERTEX_LAYOUT_ID_DEPTH_MASKED_20 = 8;
export const VERTEX_LAYOUT_ID_SKINNED_DEPTH_24 = 9;
export const VERTEX_LAYOUT_ID_UNIFORM_SINGLE_WEIGHT_52 = 10;
export const VERTEX_LAYOUT_ID_DYNAMIC_FIRST = 11;

export const CANONICAL_VERTEX_LAYOUT_SIGNATURES: readonly (readonly [number, string])[] = [
  [
    VERTEX_LAYOUT_ID_LEGACY_STATIC_48,
    'legacy-static-48:48:0@0:float32x3,1@12:float32x3,2@24:float32x2,3@32:float32x4',
  ],
  [
    VERTEX_LAYOUT_ID_LEGACY_SKINNED_80,
    'legacy-skinned-80:80:0@0:float32x3,1@12:float32x3,2@24:float32x2,3@32:float32x4,4@48:float32x4,5@64:float32x4',
  ],
  [
    VERTEX_LAYOUT_ID_STATIC_PACKED_24,
    'static-packed-24:12:0@0:float32x3|8:2@0:float32x2|4:14@0:uint32',
  ],
  [
    VERTEX_LAYOUT_ID_STATIC_PACKED_COLOR_40,
    'static-packed-color-40:12:0@0:float32x3|8:2@0:float32x2|4:14@0:uint32|16:13@0:float32x4',
  ],
  [
    VERTEX_LAYOUT_ID_SKINNED_PACKED_36,
    'skinned-packed-36:24:0@0:float32x3,4@12:uint16x4,5@20:unorm8x4|8:2@0:float32x2|4:14@0:uint32',
  ],
  [
    VERTEX_LAYOUT_ID_SKINNED_PACKED_U16_40,
    'skinned-packed-u16-40:28:0@0:float32x3,4@12:uint16x4,5@20:unorm16x4|8:2@0:float32x2|4:14@0:uint32',
  ],
  [VERTEX_LAYOUT_ID_DEPTH_POS_12, 'depth-pos-12:12:0@0:float32x3'],
  [VERTEX_LAYOUT_ID_DEPTH_MASKED_20, 'depth-masked-20:12:0@0:float32x3|8:2@0:float32x2'],
  [
    VERTEX_LAYOUT_ID_SKINNED_DEPTH_24,
    'skinned-depth-24:24:0@0:float32x3,4@12:uint16x4,5@20:unorm8x4',
  ],
  [
    VERTEX_LAYOUT_ID_UNIFORM_SINGLE_WEIGHT_52,
    'uniform-single-weight-52:52:0@0:float32x3,1@12:float32x3,2@24:float32x2,3@32:float32x4,4@48:uint8x4',
  ],
];

export function extractPsoKeyVertexLayoutId(w0: number): number {
  return (w0 >>> 24) & 0xff;
}

export function hashVertexLayoutSignature(signature: string): bigint {
  let h = 0xcbf29ce484222325n;
  for (let i = 0; i < signature.length; i++) {
    h ^= BigInt(signature.charCodeAt(i) & 0xff);
    h = (h * 0x0100_0000_01b3n) & 0xffffffffffffffffn;
  }
  return h;
}

export class VertexLayoutProjectionTable {
  private readonly bySig = new Map<string, number>();
  private readonly byId = new Map<number, string>();
  private nextDynamicId = VERTEX_LAYOUT_ID_DYNAMIC_FIRST;

  constructor() {
    for (const [id, sig] of CANONICAL_VERTEX_LAYOUT_SIGNATURES) {
      this.bySig.set(sig, id);
      this.byId.set(id, sig);
    }
  }

  get size(): number {
    return this.bySig.size;
  }

  projectOrRegister(signature: string): number | undefined {
    const trimmed = signature.trim();
    if (trimmed.length === 0) return undefined;
    const existing = this.bySig.get(trimmed);
    if (existing !== undefined) return existing;
    if (this.nextDynamicId > 255) return undefined;
    const id = this.nextDynamicId++;
    this.bySig.set(trimmed, id);
    this.byId.set(id, trimmed);
    return id;
  }

  idForSignature(signature: string): number | undefined {
    return this.bySig.get(signature.trim());
  }

  signatureForId(id: number): string | undefined {
    return this.byId.get(id & 0xff);
  }
}

export const TEXTURE_FORMAT_RGBA8_UNORM = 1;
export const TEXTURE_FORMAT_RGBA8_UNORM_SRGB = 2;
export const TEXTURE_FORMAT_BGRA8_UNORM = 3;
export const TEXTURE_FORMAT_BGRA8_UNORM_SRGB = 4;
export const TEXTURE_FORMAT_RGBA16_FLOAT = 5;
export const TEXTURE_FORMAT_DEPTH32_FLOAT = 6;
export const TEXTURE_FORMAT_RG11B10_UFLOAT = 7;
export const TEXTURE_FORMAT_R8_UNORM = 8;
export const TEXTURE_FORMAT_RG8_UNORM = 9;
export const TEXTURE_FORMAT_R16_FLOAT = 10;
export const TEXTURE_FORMAT_RG16_FLOAT = 11;
export const TEXTURE_FORMAT_R32_FLOAT = 12;
export const TEXTURE_FORMAT_RGBA32_FLOAT = 13;
export const TEXTURE_FORMAT_DEPTH24_PLUS = 14;
export const TEXTURE_FORMAT_DEPTH24_PLUS_STENCIL8 = 15;
export const TEXTURE_FORMAT_RGB10A2_UNORM = 16;
export const TEXTURE_FORMAT_RG32_FLOAT = 17;
export const TEXTURE_FORMAT_BC7_RGBA_UNORM = 18;
export const TEXTURE_FORMAT_BC7_RGBA_UNORM_SRGB = 19;
export const TEXTURE_FORMAT_BC5_RG_UNORM = 20;
export const TEXTURE_FORMAT_BC4_R_UNORM = 21;
export const TEXTURE_FORMAT_BC6H_RGB_UFLOAT = 22;
export const TEXTURE_FORMAT_ETC2_RGBA8_UNORM = 23;
export const TEXTURE_FORMAT_ETC2_RGBA8_UNORM_SRGB = 24;
export const TEXTURE_FORMAT_EAC_R11_UNORM = 25;
export const TEXTURE_FORMAT_EAC_RG11_UNORM = 26;
export const TEXTURE_FORMAT_ASTC_4X4_UNORM = 27;
export const TEXTURE_FORMAT_ASTC_4X4_UNORM_SRGB = 28;
export const TEXTURE_FORMAT_BC1_RGBA_UNORM = 29;
export const TEXTURE_FORMAT_BC1_RGBA_UNORM_SRGB = 30;
export const TEXTURE_FORMAT_BC2_RGBA_UNORM = 31;
export const TEXTURE_FORMAT_BC2_RGBA_UNORM_SRGB = 32;
export const TEXTURE_FORMAT_BC3_RGBA_UNORM = 33;
export const TEXTURE_FORMAT_BC3_RGBA_UNORM_SRGB = 34;
export const TEXTURE_FORMAT_ETC2_RGB8_UNORM = 35;
export const TEXTURE_FORMAT_ETC2_RGB8_UNORM_SRGB = 36;
export const TEXTURE_FORMAT_ASTC_6X6_UNORM = 37;
export const TEXTURE_FORMAT_ASTC_6X6_UNORM_SRGB = 38;
export const TEXTURE_FORMAT_DEPTH32_FLOAT_STENCIL8 = 39;
export const TEXTURE_FORMAT_R32_UINT = 40;
export const TEXTURE_FORMAT_RG32_UINT = 41;
export const TEXTURE_FORMAT_RGBA32_UINT = 42;

export type TextureFormatCode =
  | typeof TEXTURE_FORMAT_RGBA8_UNORM
  | typeof TEXTURE_FORMAT_RGBA8_UNORM_SRGB
  | typeof TEXTURE_FORMAT_BGRA8_UNORM
  | typeof TEXTURE_FORMAT_BGRA8_UNORM_SRGB
  | typeof TEXTURE_FORMAT_RGBA16_FLOAT
  | typeof TEXTURE_FORMAT_DEPTH32_FLOAT
  | typeof TEXTURE_FORMAT_RG11B10_UFLOAT
  | typeof TEXTURE_FORMAT_R8_UNORM
  | typeof TEXTURE_FORMAT_RG8_UNORM
  | typeof TEXTURE_FORMAT_R16_FLOAT
  | typeof TEXTURE_FORMAT_RG16_FLOAT
  | typeof TEXTURE_FORMAT_R32_FLOAT
  | typeof TEXTURE_FORMAT_RGBA32_FLOAT
  | typeof TEXTURE_FORMAT_DEPTH24_PLUS
  | typeof TEXTURE_FORMAT_DEPTH24_PLUS_STENCIL8
  | typeof TEXTURE_FORMAT_RGB10A2_UNORM
  | typeof TEXTURE_FORMAT_RG32_FLOAT
  | typeof TEXTURE_FORMAT_BC7_RGBA_UNORM
  | typeof TEXTURE_FORMAT_BC7_RGBA_UNORM_SRGB
  | typeof TEXTURE_FORMAT_BC5_RG_UNORM
  | typeof TEXTURE_FORMAT_BC4_R_UNORM
  | typeof TEXTURE_FORMAT_BC6H_RGB_UFLOAT
  | typeof TEXTURE_FORMAT_ETC2_RGBA8_UNORM
  | typeof TEXTURE_FORMAT_ETC2_RGBA8_UNORM_SRGB
  | typeof TEXTURE_FORMAT_EAC_R11_UNORM
  | typeof TEXTURE_FORMAT_EAC_RG11_UNORM
  | typeof TEXTURE_FORMAT_ASTC_4X4_UNORM
  | typeof TEXTURE_FORMAT_ASTC_4X4_UNORM_SRGB
  | typeof TEXTURE_FORMAT_BC1_RGBA_UNORM
  | typeof TEXTURE_FORMAT_BC1_RGBA_UNORM_SRGB
  | typeof TEXTURE_FORMAT_BC2_RGBA_UNORM
  | typeof TEXTURE_FORMAT_BC2_RGBA_UNORM_SRGB
  | typeof TEXTURE_FORMAT_BC3_RGBA_UNORM
  | typeof TEXTURE_FORMAT_BC3_RGBA_UNORM_SRGB
  | typeof TEXTURE_FORMAT_ETC2_RGB8_UNORM
  | typeof TEXTURE_FORMAT_ETC2_RGB8_UNORM_SRGB
  | typeof TEXTURE_FORMAT_ASTC_6X6_UNORM
  | typeof TEXTURE_FORMAT_ASTC_6X6_UNORM_SRGB
  | typeof TEXTURE_FORMAT_DEPTH32_FLOAT_STENCIL8
  | typeof TEXTURE_FORMAT_R32_UINT
  | typeof TEXTURE_FORMAT_RG32_UINT
  | typeof TEXTURE_FORMAT_RGBA32_UINT;

const CODE_TO_GPU_FORMAT: Readonly<Record<number, GPUTextureFormat>> = {
  [TEXTURE_FORMAT_RGBA8_UNORM]: 'rgba8unorm',
  [TEXTURE_FORMAT_RGBA8_UNORM_SRGB]: 'rgba8unorm-srgb',
  [TEXTURE_FORMAT_BGRA8_UNORM]: 'bgra8unorm',
  [TEXTURE_FORMAT_BGRA8_UNORM_SRGB]: 'bgra8unorm-srgb',
  [TEXTURE_FORMAT_RGBA16_FLOAT]: 'rgba16float',
  [TEXTURE_FORMAT_DEPTH32_FLOAT]: 'depth32float',
  [TEXTURE_FORMAT_RG11B10_UFLOAT]: 'rg11b10ufloat',
  [TEXTURE_FORMAT_R8_UNORM]: 'r8unorm',
  [TEXTURE_FORMAT_RG8_UNORM]: 'rg8unorm',
  [TEXTURE_FORMAT_R16_FLOAT]: 'r16float',
  [TEXTURE_FORMAT_RG16_FLOAT]: 'rg16float',
  [TEXTURE_FORMAT_R32_FLOAT]: 'r32float',
  [TEXTURE_FORMAT_RGBA32_FLOAT]: 'rgba32float',
  [TEXTURE_FORMAT_DEPTH24_PLUS]: 'depth24plus',
  [TEXTURE_FORMAT_DEPTH24_PLUS_STENCIL8]: 'depth24plus-stencil8',
  [TEXTURE_FORMAT_RGB10A2_UNORM]: 'rgb10a2unorm',
  [TEXTURE_FORMAT_RG32_FLOAT]: 'rg32float',
  [TEXTURE_FORMAT_BC7_RGBA_UNORM]: 'bc7-rgba-unorm',
  [TEXTURE_FORMAT_BC7_RGBA_UNORM_SRGB]: 'bc7-rgba-unorm-srgb',
  [TEXTURE_FORMAT_BC5_RG_UNORM]: 'bc5-rg-unorm',
  [TEXTURE_FORMAT_BC4_R_UNORM]: 'bc4-r-unorm',
  [TEXTURE_FORMAT_BC6H_RGB_UFLOAT]: 'bc6h-rgb-ufloat',
  [TEXTURE_FORMAT_ETC2_RGBA8_UNORM]: 'etc2-rgba8unorm',
  [TEXTURE_FORMAT_ETC2_RGBA8_UNORM_SRGB]: 'etc2-rgba8unorm-srgb',
  [TEXTURE_FORMAT_EAC_R11_UNORM]: 'eac-r11unorm',
  [TEXTURE_FORMAT_EAC_RG11_UNORM]: 'eac-rg11unorm',
  [TEXTURE_FORMAT_ASTC_4X4_UNORM]: 'astc-4x4-unorm',
  [TEXTURE_FORMAT_ASTC_4X4_UNORM_SRGB]: 'astc-4x4-unorm-srgb',
  [TEXTURE_FORMAT_BC1_RGBA_UNORM]: 'bc1-rgba-unorm',
  [TEXTURE_FORMAT_BC1_RGBA_UNORM_SRGB]: 'bc1-rgba-unorm-srgb',
  [TEXTURE_FORMAT_BC2_RGBA_UNORM]: 'bc2-rgba-unorm',
  [TEXTURE_FORMAT_BC2_RGBA_UNORM_SRGB]: 'bc2-rgba-unorm-srgb',
  [TEXTURE_FORMAT_BC3_RGBA_UNORM]: 'bc3-rgba-unorm',
  [TEXTURE_FORMAT_BC3_RGBA_UNORM_SRGB]: 'bc3-rgba-unorm-srgb',
  [TEXTURE_FORMAT_ETC2_RGB8_UNORM]: 'etc2-rgb8unorm',
  [TEXTURE_FORMAT_ETC2_RGB8_UNORM_SRGB]: 'etc2-rgb8unorm-srgb',
  [TEXTURE_FORMAT_ASTC_6X6_UNORM]: 'astc-6x6-unorm',
  [TEXTURE_FORMAT_ASTC_6X6_UNORM_SRGB]: 'astc-6x6-unorm-srgb',
  [TEXTURE_FORMAT_DEPTH32_FLOAT_STENCIL8]: 'depth32float-stencil8',
  [TEXTURE_FORMAT_R32_UINT]: 'r32uint',
  [TEXTURE_FORMAT_RG32_UINT]: 'rg32uint',
  [TEXTURE_FORMAT_RGBA32_UINT]: 'rgba32uint',
};

const GPU_FORMAT_TO_CODE: Readonly<Partial<Record<GPUTextureFormat, TextureFormatCode>>> = {
  rgba8unorm: TEXTURE_FORMAT_RGBA8_UNORM,
  'rgba8unorm-srgb': TEXTURE_FORMAT_RGBA8_UNORM_SRGB,
  bgra8unorm: TEXTURE_FORMAT_BGRA8_UNORM,
  'bgra8unorm-srgb': TEXTURE_FORMAT_BGRA8_UNORM_SRGB,
  rgba16float: TEXTURE_FORMAT_RGBA16_FLOAT,
  depth32float: TEXTURE_FORMAT_DEPTH32_FLOAT,
  rg11b10ufloat: TEXTURE_FORMAT_RG11B10_UFLOAT,
  r8unorm: TEXTURE_FORMAT_R8_UNORM,
  rg8unorm: TEXTURE_FORMAT_RG8_UNORM,
  r16float: TEXTURE_FORMAT_R16_FLOAT,
  rg16float: TEXTURE_FORMAT_RG16_FLOAT,
  r32float: TEXTURE_FORMAT_R32_FLOAT,
  rgba32float: TEXTURE_FORMAT_RGBA32_FLOAT,
  depth24plus: TEXTURE_FORMAT_DEPTH24_PLUS,
  'depth24plus-stencil8': TEXTURE_FORMAT_DEPTH24_PLUS_STENCIL8,
  rgb10a2unorm: TEXTURE_FORMAT_RGB10A2_UNORM,
  rg32float: TEXTURE_FORMAT_RG32_FLOAT,
  'bc7-rgba-unorm': TEXTURE_FORMAT_BC7_RGBA_UNORM,
  'bc7-rgba-unorm-srgb': TEXTURE_FORMAT_BC7_RGBA_UNORM_SRGB,
  'bc5-rg-unorm': TEXTURE_FORMAT_BC5_RG_UNORM,
  'bc4-r-unorm': TEXTURE_FORMAT_BC4_R_UNORM,
  'bc6h-rgb-ufloat': TEXTURE_FORMAT_BC6H_RGB_UFLOAT,
  'etc2-rgba8unorm': TEXTURE_FORMAT_ETC2_RGBA8_UNORM,
  'etc2-rgba8unorm-srgb': TEXTURE_FORMAT_ETC2_RGBA8_UNORM_SRGB,
  'eac-r11unorm': TEXTURE_FORMAT_EAC_R11_UNORM,
  'eac-rg11unorm': TEXTURE_FORMAT_EAC_RG11_UNORM,
  'astc-4x4-unorm': TEXTURE_FORMAT_ASTC_4X4_UNORM,
  'astc-4x4-unorm-srgb': TEXTURE_FORMAT_ASTC_4X4_UNORM_SRGB,
  'bc1-rgba-unorm': TEXTURE_FORMAT_BC1_RGBA_UNORM,
  'bc1-rgba-unorm-srgb': TEXTURE_FORMAT_BC1_RGBA_UNORM_SRGB,
  'bc2-rgba-unorm': TEXTURE_FORMAT_BC2_RGBA_UNORM,
  'bc2-rgba-unorm-srgb': TEXTURE_FORMAT_BC2_RGBA_UNORM_SRGB,
  'bc3-rgba-unorm': TEXTURE_FORMAT_BC3_RGBA_UNORM,
  'bc3-rgba-unorm-srgb': TEXTURE_FORMAT_BC3_RGBA_UNORM_SRGB,
  'etc2-rgb8unorm': TEXTURE_FORMAT_ETC2_RGB8_UNORM,
  'etc2-rgb8unorm-srgb': TEXTURE_FORMAT_ETC2_RGB8_UNORM_SRGB,
  'astc-6x6-unorm': TEXTURE_FORMAT_ASTC_6X6_UNORM,
  'astc-6x6-unorm-srgb': TEXTURE_FORMAT_ASTC_6X6_UNORM_SRGB,
  'depth32float-stencil8': TEXTURE_FORMAT_DEPTH32_FLOAT_STENCIL8,
  r32uint: TEXTURE_FORMAT_R32_UINT,
  rg32uint: TEXTURE_FORMAT_RG32_UINT,
  rgba32uint: TEXTURE_FORMAT_RGBA32_UINT,
};

export interface TextureFormatBlockLayout {
  readonly blockWidth: number;
  readonly blockHeight: number;
  readonly bytesPerBlock: number;
}

const COMPRESSED_BLOCK_LAYOUTS: Readonly<
  Partial<Record<GPUTextureFormat, TextureFormatBlockLayout>>
> = {
  'bc1-rgba-unorm': { blockWidth: 4, blockHeight: 4, bytesPerBlock: 8 },
  'bc1-rgba-unorm-srgb': { blockWidth: 4, blockHeight: 4, bytesPerBlock: 8 },
  'bc2-rgba-unorm': { blockWidth: 4, blockHeight: 4, bytesPerBlock: 16 },
  'bc2-rgba-unorm-srgb': { blockWidth: 4, blockHeight: 4, bytesPerBlock: 16 },
  'bc3-rgba-unorm': { blockWidth: 4, blockHeight: 4, bytesPerBlock: 16 },
  'bc3-rgba-unorm-srgb': { blockWidth: 4, blockHeight: 4, bytesPerBlock: 16 },
  'bc4-r-unorm': { blockWidth: 4, blockHeight: 4, bytesPerBlock: 8 },
  'bc5-rg-unorm': { blockWidth: 4, blockHeight: 4, bytesPerBlock: 16 },
  'bc6h-rgb-ufloat': { blockWidth: 4, blockHeight: 4, bytesPerBlock: 16 },
  'bc7-rgba-unorm': { blockWidth: 4, blockHeight: 4, bytesPerBlock: 16 },
  'bc7-rgba-unorm-srgb': { blockWidth: 4, blockHeight: 4, bytesPerBlock: 16 },
  'etc2-rgb8unorm': { blockWidth: 4, blockHeight: 4, bytesPerBlock: 8 },
  'etc2-rgb8unorm-srgb': { blockWidth: 4, blockHeight: 4, bytesPerBlock: 8 },
  'etc2-rgba8unorm': { blockWidth: 4, blockHeight: 4, bytesPerBlock: 16 },
  'etc2-rgba8unorm-srgb': { blockWidth: 4, blockHeight: 4, bytesPerBlock: 16 },
  'eac-r11unorm': { blockWidth: 4, blockHeight: 4, bytesPerBlock: 8 },
  'eac-rg11unorm': { blockWidth: 4, blockHeight: 4, bytesPerBlock: 16 },
  'astc-4x4-unorm': { blockWidth: 4, blockHeight: 4, bytesPerBlock: 16 },
  'astc-4x4-unorm-srgb': { blockWidth: 4, blockHeight: 4, bytesPerBlock: 16 },
  'astc-6x6-unorm': { blockWidth: 6, blockHeight: 6, bytesPerBlock: 16 },
  'astc-6x6-unorm-srgb': { blockWidth: 6, blockHeight: 6, bytesPerBlock: 16 },
};

const FORMAT_BYTES_PER_PIXEL: Readonly<Partial<Record<GPUTextureFormat, number>>> = {
  r8unorm: 1,
  rg8unorm: 2,
  r16float: 2,
  rgba8unorm: 4,
  'rgba8unorm-srgb': 4,
  bgra8unorm: 4,
  'bgra8unorm-srgb': 4,
  rg11b10ufloat: 4,
  rgb10a2unorm: 4,
  rg16float: 4,
  r32float: 4,
  r32uint: 4,
  rg32uint: 8,
  rgba32uint: 16,
  depth32float: 4,
  depth24plus: 4,
  'depth24plus-stencil8': 4,
  'depth32float-stencil8': 8,
  rgba16float: 8,
  rg32float: 8,
  rgba32float: 16,
};

export function textureFormatCodeToGPUTextureFormat(code: number): GPUTextureFormat {
  return CODE_TO_GPU_FORMAT[code] ?? 'rgba8unorm';
}

export function gpuTextureFormatToCode(format: GPUTextureFormat): TextureFormatCode {
  return GPU_FORMAT_TO_CODE[format] ?? TEXTURE_FORMAT_RGBA8_UNORM;
}

export function textureFormatBytesPerPixel(format: GPUTextureFormat): number {
  return FORMAT_BYTES_PER_PIXEL[format] ?? 4;
}

export function textureFormatBlockLayout(format: GPUTextureFormat): TextureFormatBlockLayout {
  const compressed = COMPRESSED_BLOCK_LAYOUTS[format];
  if (compressed !== undefined) return compressed;
  return {
    blockWidth: 1,
    blockHeight: 1,
    bytesPerBlock: textureFormatBytesPerPixel(format),
  };
}

export function isCompressedTextureFormat(code: number): boolean {
  return code >= TEXTURE_FORMAT_BC7_RGBA_UNORM && code <= TEXTURE_FORMAT_ASTC_6X6_UNORM_SRGB;
}

export function isDepthTextureFormat(format: GPUTextureFormat): boolean {
  return (
    format === 'depth32float' ||
    format === 'depth24plus' ||
    format === 'depth24plus-stencil8' ||
    format === 'depth16unorm' ||
    format === 'depth32float-stencil8'
  );
}
