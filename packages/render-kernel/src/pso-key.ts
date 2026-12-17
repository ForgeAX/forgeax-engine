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
export const VERTEX_LAYOUT_ID_DYNAMIC_FIRST = 10;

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
