// Per-cascade CSM stagger cadence, static/dynamic shadow layer budget admission,
// changed-bounds frustum invalidation, and per-slot shadow raster accounting.
// Adapted directly onto render-kernel's zero-allocation persistent shadow atlas architecture.

const MAX_SHADOW_SLOTS = 36;

export const DEFAULT_STATIC_SHADOW_BUDGET_BYTES = 64 * 1024 * 1024;
/** UE5 `ComputeWholeSceneShadowCacheModes` settle hysteresis (PR #4979): hold single merged pass for 8 frames after any shadow VP movement before rebuilding a split static shadow layer. */
export const DEFAULT_STATIC_SHADOW_SETTLE_FRAMES = 8;
const MAX_CHANGED_SHADOW_BOXES = 64;
const MATRIX_EPS = 1e-6;

export type ShadowViewInvalidationReason =
  | 'first-publication'
  | 'configuration-changed'
  | 'source-changed'
  | 'content-changed'
  | 'view-changed'
  | 'feature-draws'
  | 'uncached';

export interface ShadowSlotStatistics {
  readonly decisions: number;
  readonly hits: number;
  readonly rebuilds: number;
  readonly invalidations: Readonly<Partial<Record<ShadowViewInvalidationReason, number>>>;
}

export interface ShadowCacheInspection {
  readonly totalDecisions: number;
  readonly totalHits: number;
  readonly totalRebuilds: number;
  readonly staticLayerHits: number;
  readonly staticLayerRebuilds: number;
  readonly skippedSlots: number;
  readonly useStaticLayer: boolean;
  readonly staticAtlasBytes: number;
  readonly staticBudgetBytes: number;
  readonly cadenceFrame: number;
  readonly slots: readonly {
    readonly slot: number;
    readonly cache: 'hit' | 'miss';
    readonly invalidationReason?: ShadowViewInvalidationReason | undefined;
    readonly stale: boolean;
    readonly statistics: ShadowSlotStatistics;
  }[];
}

/**
 * Cascade 0 plus at most one far cascade is due on a content-miss frame:
 * period = 2^c, firing when `frame % period === period / 2`.
 * Frame 0: c0; Frame 1: c0+c1; Frame 2: c0+c2; Frame 3: c0+c1; Frame 4: c0+c3...
 */
export function directionalCascadeDue(cascade: number, frame: number): boolean {
  if (cascade <= 0) return true;
  const period = 2 ** cascade;
  return frame % period === period / 2;
}

/**
 * Budget admission for a persistent static shadow depth atlas.
 * Reserves `floor(budget / 2)` headroom so resizing/replacement never spikes
 * combined live + retiring GPU depth storage over `budgetBytes`.
 */
export function admitStaticShadowAtlas(
  atlasWidth: number,
  atlasHeight: number,
  bytesPerPixel = 4,
  budgetBytes = DEFAULT_STATIC_SHADOW_BUDGET_BYTES,
): { readonly admitted: boolean; readonly bytes: number } {
  const bytes = Math.max(0, atlasWidth) * Math.max(0, atlasHeight) * Math.max(1, bytesPerPixel);
  if (bytes <= 0 || budgetBytes <= 0) return { admitted: false, bytes };
  const headroom = Math.floor(budgetBytes / 2);
  return { admitted: bytes <= headroom, bytes };
}

/**
 * Extracts 6 normalized Gribb-Hartmann frustum planes (`[nx, ny, nz, d]` x 6) from a
 * column-major WebGPU (`z in [0, 1]`) view-projection matrix into `out24`.
 * When `dropNearPlane` is true (Reverse-Z directional ortho casters), plane 5 (`row3 - row2`,
 * Reverse-Z near `z <= w`) is replaced with `(0, 0, 0, 1)` so upstream blockers behind the near
 * plane are admitted for vertex pancaking (`9f09ae2490~1:packages/render/src/shadow-frustum.ts`).
 */
export function extractFrustumPlanes(
  vp: ArrayLike<number>,
  out24: Float32Array,
  dropNearPlane = false,
): void {
  const m0 = vp[0] as number;
  const m1 = vp[1] as number;
  const m2 = vp[2] as number;
  const m3 = vp[3] as number;
  const m4 = vp[4] as number;
  const m5 = vp[5] as number;
  const m6 = vp[6] as number;
  const m7 = vp[7] as number;
  const m8 = vp[8] as number;
  const m9 = vp[9] as number;
  const m10 = vp[10] as number;
  const m11 = vp[11] as number;
  const m12 = vp[12] as number;
  const m13 = vp[13] as number;
  const m14 = vp[14] as number;
  const m15 = vp[15] as number;

  // Left: row3 + row0
  writePlane(out24, 0, m3 + m0, m7 + m4, m11 + m8, m15 + m12);
  // Right: row3 - row0
  writePlane(out24, 4, m3 - m0, m7 - m4, m11 - m8, m15 - m12);
  // Bottom: row3 + row1
  writePlane(out24, 8, m3 + m1, m7 + m5, m11 + m9, m15 + m13);
  // Top: row3 - row1
  writePlane(out24, 12, m3 - m1, m7 - m5, m11 - m9, m15 - m13);
  // Reverse-Z Far (z >= 0): row2
  writePlane(out24, 16, m2, m6, m10, m14);
  // Reverse-Z Near (z <= w): row3 - row2 (disabled for 5-plane directional ortho culling)
  if (dropNearPlane) {
    out24[20] = 0;
    out24[21] = 0;
    out24[22] = 0;
    out24[23] = 1;
  } else {
    writePlane(out24, 20, m3 - m2, m7 - m6, m11 - m10, m15 - m14);
  }
}

function writePlane(
  out: Float32Array,
  off: number,
  a: number,
  b: number,
  c: number,
  d: number,
): void {
  const len = Math.hypot(a, b, c);
  if (len > 1e-12) {
    const inv = 1 / len;
    out[off] = a * inv;
    out[off + 1] = b * inv;
    out[off + 2] = c * inv;
    out[off + 3] = d * inv;
  } else {
    out[off] = 0;
    out[off + 1] = 0;
    out[off + 2] = 0;
    out[off + 3] = 1;
  }
}

export function aabbIntersectsFrustum(
  minX: number,
  minY: number,
  minZ: number,
  maxX: number,
  maxY: number,
  maxZ: number,
  planes24: Float32Array,
): boolean {
  for (let p = 0; p < 24; p += 4) {
    const nx = planes24[p] as number;
    const ny = planes24[p + 1] as number;
    const nz = planes24[p + 2] as number;
    const d = planes24[p + 3] as number;
    const px = nx >= 0 ? maxX : minX;
    const py = ny >= 0 ? maxY : minY;
    const pz = nz >= 0 ? maxZ : minZ;
    if (nx * px + ny * py + nz * pz + d < 0) return false;
  }
  return true;
}

/**
 * Zero-allocation accumulator for world-space AABBs of shadow casters that moved,
 * were inserted, updated, or removed since the last shadow evaluation.
 * Falls back to `unbounded` once `maxBoxes` is exceeded or an untyped external change occurs.
 */
export class ChangedShadowBoundsTracker {
  private readonly boxes: Float32Array;
  private readonly maxBoxes: number;
  private boxCount = 0;
  private unbounded = false;

  constructor(maxBoxes = MAX_CHANGED_SHADOW_BOXES) {
    this.maxBoxes = Math.max(1, maxBoxes);
    this.boxes = new Float32Array(this.maxBoxes * 6);
  }

  get hasChanges(): boolean {
    return this.unbounded || this.boxCount > 0;
  }

  get isUnbounded(): boolean {
    return this.unbounded;
  }

  get count(): number {
    return this.boxCount;
  }

  get rawBoxes(): Float32Array {
    return this.boxes;
  }

  reset(): void {
    this.boxCount = 0;
    this.unbounded = false;
  }

  markUnbounded(): void {
    this.unbounded = true;
  }

  recordBox(
    minX: number,
    minY: number,
    minZ: number,
    maxX: number,
    maxY: number,
    maxZ: number,
  ): void {
    if (this.unbounded) return;
    if (
      !Number.isFinite(minX) ||
      !Number.isFinite(minY) ||
      !Number.isFinite(minZ) ||
      !Number.isFinite(maxX) ||
      !Number.isFinite(maxY) ||
      !Number.isFinite(maxZ)
    ) {
      this.unbounded = true;
      return;
    }
    if (this.boxCount >= this.maxBoxes) {
      this.unbounded = true;
      return;
    }
    const off = this.boxCount * 6;
    this.boxes[off] = minX;
    this.boxes[off + 1] = minY;
    this.boxes[off + 2] = minZ;
    this.boxes[off + 3] = maxX;
    this.boxes[off + 4] = maxY;
    this.boxes[off + 5] = maxZ;
    this.boxCount += 1;
  }

  /** Transforms a local AABB by a column-major 4x4 matrix stored at `world[offset..offset+16]`. */
  recordTransformedBox(
    localMin: readonly [number, number, number],
    localMax: readonly [number, number, number],
    world: ArrayLike<number>,
    offset = 0,
  ): void {
    if (this.unbounded) return;
    const cx = 0.5 * (localMin[0] + localMax[0]);
    const cy = 0.5 * (localMin[1] + localMax[1]);
    const cz = 0.5 * (localMin[2] + localMax[2]);
    const ex = 0.5 * Math.abs(localMax[0] - localMin[0]);
    const ey = 0.5 * Math.abs(localMax[1] - localMin[1]);
    const ez = 0.5 * Math.abs(localMax[2] - localMin[2]);

    const m0 = world[offset] as number;
    const m1 = world[offset + 1] as number;
    const m2 = world[offset + 2] as number;
    const m4 = world[offset + 4] as number;
    const m5 = world[offset + 5] as number;
    const m6 = world[offset + 6] as number;
    const m8 = world[offset + 8] as number;
    const m9 = world[offset + 9] as number;
    const m10 = world[offset + 10] as number;
    const tx = world[offset + 12] as number;
    const ty = world[offset + 13] as number;
    const tz = world[offset + 14] as number;

    const wcx = m0 * cx + m4 * cy + m8 * cz + tx;
    const wcy = m1 * cx + m5 * cy + m9 * cz + ty;
    const wcz = m2 * cx + m6 * cy + m10 * cz + tz;
    const wex = Math.abs(m0) * ex + Math.abs(m4) * ey + Math.abs(m8) * ez;
    const wey = Math.abs(m1) * ex + Math.abs(m5) * ey + Math.abs(m9) * ez;
    const wez = Math.abs(m2) * ex + Math.abs(m6) * ey + Math.abs(m10) * ez;

    this.recordBox(wcx - wex, wcy - wey, wcz - wez, wcx + wex, wcy + wey, wcz + wez);
  }

  /** Merges another tracker's recorded bounds into this tracker without allocating. */
  mergeFrom(other: ChangedShadowBoundsTracker): void {
    if (this.unbounded) return;
    if (other.unbounded) {
      this.unbounded = true;
      return;
    }
    for (let i = 0; i < other.boxCount; i++) {
      const off = i * 6;
      this.recordBox(
        other.boxes[off] as number,
        other.boxes[off + 1] as number,
        other.boxes[off + 2] as number,
        other.boxes[off + 3] as number,
        other.boxes[off + 4] as number,
        other.boxes[off + 5] as number,
      );
      if (this.unbounded) return;
    }
  }

  intersectsFrustum(planes24: Float32Array): boolean {
    if (this.unbounded) return true;
    if (this.boxCount === 0) return false;
    for (let i = 0; i < this.boxCount; i++) {
      const off = i * 6;
      if (
        aabbIntersectsFrustum(
          this.boxes[off] as number,
          this.boxes[off + 1] as number,
          this.boxes[off + 2] as number,
          this.boxes[off + 3] as number,
          this.boxes[off + 4] as number,
          this.boxes[off + 5] as number,
          planes24,
        )
      ) {
        return true;
      }
    }
    return false;
  }
}

interface MutableSlotStats {
  decisions: number;
  hits: number;
  rebuilds: number;
  invalidations: Partial<Record<ShadowViewInvalidationReason, number>>;
}

export interface ShadowCacheEvaluateInput {
  readonly hasShadowLight: boolean;
  readonly shadowLightIdx: number;
  readonly dirCascadeCount: number;
  readonly slotCount: number;
  readonly atlasWidth: number;
  readonly atlasHeight: number;
  readonly atlasValid: boolean;
  readonly atlasRenderedOnce: boolean;
  readonly staticAtlasValid: boolean;
  readonly cascadeVps: readonly Float32Array[];
  readonly cascadeLayerMasks: Uint32Array;
  readonly externalRev: number | undefined;
  readonly internalRev: number;
  readonly skipShadowRender: boolean;
  readonly allowStaticCache: boolean;
  readonly staggerCascades: boolean;
  readonly hasFeatureShadowDraws: boolean;
  readonly staticCasterCount: number;
  readonly dynamicCasterCount: number;
  readonly staticChanges: ChangedShadowBoundsTracker;
  readonly dynamicChanges: ChangedShadowBoundsTracker;
  readonly staticBudgetBytes: number;
  /** Optional override for the static-layer settle hysteresis frames (defaults to `DEFAULT_STATIC_SHADOW_SETTLE_FRAMES = 8`). */
  readonly staticSettleFrames?: number | undefined;
}

export interface ShadowCacheEvaluation {
  readonly dirtySlotMask: number;
  readonly staticDirtySlotMask: number;
  readonly useStaticLayer: boolean;
  readonly renderShadowPass: boolean;
  readonly clearFullAtlas: boolean;
  readonly clearFullStaticAtlas: boolean;
  readonly staticAtlasBytes: number;
  readonly slotReasons: readonly (ShadowViewInvalidationReason | undefined)[];
  /** True when `skipShadowRender` preserved the previous atlas without consuming pending bounds. */
  readonly skipped?: boolean | undefined;
}

function sameMat4(a: Float32Array, b: Float32Array): boolean {
  for (let i = 0; i < 16; i++) {
    if (Math.abs((a[i] as number) - (b[i] as number)) > MATRIX_EPS) return false;
  }
  return true;
}

/**
 * Per-slot CSM cadence + static/dynamic shadow cache + changed-bounds controller.
 * Keeps all scratch arrays preallocated for zero per-frame JS allocations.
 */
export class KernelShadowCacheController {
  private readonly lastVps: readonly Float32Array[] = Array.from(
    { length: MAX_SHADOW_SLOTS },
    () => new Float32Array(16),
  );
  private readonly lastLayerMasks = new Uint32Array(MAX_SHADOW_SLOTS).fill(0xffff_ffff);
  private readonly stale: boolean[] = Array.from({ length: MAX_SHADOW_SLOTS }, () => false);
  private readonly slotReasons: (ShadowViewInvalidationReason | undefined)[] = Array.from(
    { length: MAX_SHADOW_SLOTS },
    () => undefined,
  );
  private readonly slotStats: MutableSlotStats[] = Array.from({ length: MAX_SHADOW_SLOTS }, () => ({
    decisions: 0,
    hits: 0,
    rebuilds: 0,
    invalidations: {},
  }));
  private readonly frustumScratch = new Float32Array(24);
  private lastLightIdx = -1;
  private lastSlotCount = 0;
  private lastAtlasWidth = 0;
  private lastAtlasHeight = 0;
  private lastExternalRev: number | undefined;
  private lastInternalRev = -1;
  private cadenceFrame = 0;
  private activeSlotCount = 0;
  private lastUseStaticLayer = false;
  private lastHasFeatureShadowDraws = false;
  private pendingUntrackedChange = false;
  private staticSettleCountdown = 0;
  private lastStaticAtlasBytes = 0;
  private lastStaticBudgetBytes = DEFAULT_STATIC_SHADOW_BUDGET_BYTES;
  private totalHits = 0;
  private totalMisses = 0;
  private totalDecisions = 0;
  private staticLayerHits = 0;
  private staticLayerRebuilds = 0;
  private skippedSlots = 0;
  private valid = false;

  get hits(): number {
    return this.totalHits;
  }

  get misses(): number {
    return this.totalMisses;
  }

  get lastShadowVps(): readonly Float32Array[] {
    return this.lastVps;
  }

  invalidate(): void {
    this.valid = false;
    this.lastUseStaticLayer = false;
    this.lastHasFeatureShadowDraws = false;
    this.pendingUntrackedChange = false;
    this.staticSettleCountdown = 0;
    this.stale.fill(false);
  }

  reset(): void {
    this.invalidate();
    this.lastLightIdx = -1;
    this.lastSlotCount = 0;
    this.lastAtlasWidth = 0;
    this.lastAtlasHeight = 0;
    this.lastExternalRev = undefined;
    this.lastInternalRev = -1;
    this.cadenceFrame = 0;
    this.activeSlotCount = 0;
    this.lastStaticAtlasBytes = 0;
    this.slotReasons.fill(undefined);
  }

  private masksCover(cascadeLayerMasks: Uint32Array, slotCount: number): boolean {
    for (let c = 0; c < slotCount; c++) {
      const req = (cascadeLayerMasks[c] ?? 0xffff_ffff) >>> 0;
      const cached = (this.lastLayerMasks[c] ?? 0) >>> 0;
      if ((cached & req) >>> 0 !== req) return false;
    }
    return true;
  }

  private recordSlotDecision(slot: number, reason: ShadowViewInvalidationReason | undefined): void {
    this.slotReasons[slot] = reason;
    this.totalDecisions += 1;
    const st = this.slotStats[slot];
    if (st === undefined) return;
    st.decisions += 1;
    if (reason === undefined) {
      st.hits += 1;
      this.skippedSlots += 1;
    } else {
      st.rebuilds += 1;
      st.invalidations[reason] = (st.invalidations[reason] ?? 0) + 1;
    }
  }

  evaluate(input: ShadowCacheEvaluateInput): ShadowCacheEvaluation {
    const slotCount = Math.max(0, Math.min(MAX_SHADOW_SLOTS, input.slotCount));
    this.activeSlotCount = slotCount;
    this.lastStaticBudgetBytes = input.staticBudgetBytes;

    if (!input.hasShadowLight || slotCount === 0) {
      this.invalidate();
      return {
        dirtySlotMask: 0,
        staticDirtySlotMask: 0,
        useStaticLayer: false,
        renderShadowPass: false,
        clearFullAtlas: false,
        clearFullStaticAtlas: false,
        staticAtlasBytes: 0,
        slotReasons: this.slotReasons,
      };
    }

    const fullMask = ((1 << slotCount) - 1) >>> 0;
    if (this.canSkipShadowRender(input, slotCount)) {
      const revChanged =
        (input.externalRev !== undefined && input.externalRev !== this.lastExternalRev) ||
        input.internalRev !== this.lastInternalRev;
      if (revChanged && !input.staticChanges.hasChanges && !input.dynamicChanges.hasChanges) {
        this.pendingUntrackedChange = true;
      }
      const keepStaticLayer =
        input.allowStaticCache &&
        !input.hasFeatureShadowDraws &&
        input.staticAtlasValid &&
        this.lastUseStaticLayer &&
        admitStaticShadowAtlas(input.atlasWidth, input.atlasHeight, 4, input.staticBudgetBytes)
          .admitted;
      for (let c = 0; c < slotCount; c++) this.recordSlotDecision(c, undefined);
      this.totalHits += 1;
      return {
        dirtySlotMask: 0,
        staticDirtySlotMask: 0,
        useStaticLayer: keepStaticLayer,
        renderShadowPass: false,
        clearFullAtlas: false,
        clearFullStaticAtlas: false,
        staticAtlasBytes: keepStaticLayer ? this.lastStaticAtlasBytes : 0,
        slotReasons: this.slotReasons,
        skipped: true,
      };
    }

    const wantStaticLayer = this.updateStaticSettleState(input, slotCount);

    const hardReason = this.resolveHardInvalidationReason(input, slotCount);
    if (hardReason !== undefined) {
      return this.rebuildAllSlots(input, slotCount, fullMask, wantStaticLayer, hardReason);
    }

    return this.evaluateIncrementalSlots(input, slotCount, fullMask, wantStaticLayer);
  }

  private updateStaticSettleState(input: ShadowCacheEvaluateInput, slotCount: number): boolean {
    const settleWindow = Math.max(
      0,
      Math.trunc(input.staticSettleFrames ?? DEFAULT_STATIC_SHADOW_SETTLE_FRAMES),
    );
    const staticAdmission = admitStaticShadowAtlas(
      input.atlasWidth,
      input.atlasHeight,
      4,
      input.staticBudgetBytes,
    );
    // Check ahead whether any slot VP moved this frame (PR #4979 8-frame settle hysteresis):
    // while shadow matrices are actively moving, merge static + dynamic into one pass rather
    // than paying split-layer raster + copy every frame.
    let anyViewMoved = false;
    if (this.valid && this.lastSlotCount === slotCount) {
      for (let c = 0; c < slotCount; c++) {
        const vp = input.cascadeVps[c] as Float32Array;
        const lastVp = this.lastVps[c] as Float32Array;
        const mask = (input.cascadeLayerMasks[c] ?? 0xffff_ffff) >>> 0;
        if (!sameMat4(lastVp, vp) || this.lastLayerMasks[c] !== mask) {
          anyViewMoved = true;
          break;
        }
      }
    }
    if (anyViewMoved) {
      this.staticSettleCountdown = settleWindow;
    } else if (this.staticSettleCountdown > 0) {
      this.staticSettleCountdown -= 1;
    }
    const wantStaticLayer =
      input.allowStaticCache &&
      !input.hasFeatureShadowDraws &&
      input.staticCasterCount > 0 &&
      input.dynamicCasterCount > 0 &&
      this.staticSettleCountdown === 0 &&
      staticAdmission.admitted;
    this.lastStaticAtlasBytes = wantStaticLayer ? staticAdmission.bytes : 0;
    return wantStaticLayer;
  }

  private canSkipShadowRender(input: ShadowCacheEvaluateInput, slotCount: number): boolean {
    return (
      input.skipShadowRender &&
      input.atlasRenderedOnce &&
      this.lastSlotCount === slotCount &&
      this.lastAtlasWidth === input.atlasWidth &&
      this.lastAtlasHeight === input.atlasHeight &&
      this.masksCover(input.cascadeLayerMasks, slotCount)
    );
  }

  private resolveHardInvalidationReason(
    input: ShadowCacheEvaluateInput,
    slotCount: number,
  ): ShadowViewInvalidationReason | undefined {
    if (input.hasFeatureShadowDraws || this.lastHasFeatureShadowDraws) return 'feature-draws';
    if (!input.allowStaticCache) return 'uncached';
    const configChanged =
      !this.valid ||
      !input.atlasValid ||
      !input.atlasRenderedOnce ||
      this.lastLightIdx !== input.shadowLightIdx ||
      this.lastSlotCount !== slotCount ||
      this.lastAtlasWidth !== input.atlasWidth ||
      this.lastAtlasHeight !== input.atlasHeight;
    if (!configChanged) return undefined;
    return this.lastSlotCount === 0 ? 'first-publication' : 'configuration-changed';
  }

  private rebuildAllSlots(
    input: ShadowCacheEvaluateInput,
    slotCount: number,
    fullMask: number,
    wantStaticLayer: boolean,
    hardReason: ShadowViewInvalidationReason,
  ): ShadowCacheEvaluation {
    for (let c = 0; c < slotCount; c++) {
      (this.lastVps[c] as Float32Array).set(input.cascadeVps[c] as Float32Array, 0);
      this.lastLayerMasks[c] = (input.cascadeLayerMasks[c] ?? 0xffff_ffff) >>> 0;
      this.stale[c] = false;
      this.recordSlotDecision(c, hardReason);
    }
    this.lastLightIdx = input.shadowLightIdx;
    this.lastSlotCount = slotCount;
    this.lastAtlasWidth = input.atlasWidth;
    this.lastAtlasHeight = input.atlasHeight;
    this.lastExternalRev = input.externalRev;
    this.lastInternalRev = input.internalRev;
    this.lastHasFeatureShadowDraws = input.hasFeatureShadowDraws;
    this.pendingUntrackedChange = false;
    this.cadenceFrame = 0;
    this.valid = true;
    this.lastUseStaticLayer = wantStaticLayer;
    this.totalMisses += 1;
    if (wantStaticLayer) this.staticLayerRebuilds += 1;
    return {
      dirtySlotMask: fullMask,
      staticDirtySlotMask: wantStaticLayer ? fullMask : 0,
      useStaticLayer: wantStaticLayer,
      renderShadowPass: true,
      clearFullAtlas: true,
      clearFullStaticAtlas: wantStaticLayer,
      staticAtlasBytes: this.lastStaticAtlasBytes,
      slotReasons: this.slotReasons,
    };
  }

  private evaluateIncrementalSlots(
    input: ShadowCacheEvaluateInput,
    slotCount: number,
    fullMask: number,
    wantStaticLayer: boolean,
  ): ShadowCacheEvaluation {
    // Detect external or untracked revision changes (e.g. Three.js direct sink or skinning palette updates)
    const externalRevChanged =
      input.externalRev !== undefined && input.externalRev !== this.lastExternalRev;
    const internalRevChanged = input.internalRev !== this.lastInternalRev;
    const hasLocalBounds = input.staticChanges.hasChanges || input.dynamicChanges.hasChanges;
    const untrackedContentChange =
      this.pendingUntrackedChange ||
      ((externalRevChanged || internalRevChanged) && !hasLocalBounds);
    const staticLayerBootstrap =
      wantStaticLayer && (!input.staticAtlasValid || !this.lastUseStaticLayer);

    let dirtySlotMask = 0;
    let staticDirtySlotMask = 0;
    const nextCadenceFrame = this.cadenceFrame + 1;
    const dirCount = Math.max(0, Math.min(slotCount, input.dirCascadeCount));

    for (let c = 0; c < slotCount; c++) {
      const flags = this.evaluateIncrementalSlot(
        c,
        input,
        wantStaticLayer,
        staticLayerBootstrap,
        untrackedContentChange,
        nextCadenceFrame,
        dirCount,
      );
      const bit = (1 << c) >>> 0;
      if ((flags & 1) !== 0) dirtySlotMask |= bit;
      if ((flags & 2) !== 0) staticDirtySlotMask |= bit;
    }

    this.lastExternalRev = input.externalRev;
    this.lastInternalRev = input.internalRev;
    this.lastHasFeatureShadowDraws = input.hasFeatureShadowDraws;
    this.pendingUntrackedChange = false;
    this.lastUseStaticLayer = wantStaticLayer;
    this.cadenceFrame = nextCadenceFrame;
    this.recordIncrementalFrameTotals(dirtySlotMask, staticDirtySlotMask, wantStaticLayer);

    return {
      dirtySlotMask: dirtySlotMask >>> 0,
      staticDirtySlotMask: staticDirtySlotMask >>> 0,
      useStaticLayer: wantStaticLayer,
      renderShadowPass: dirtySlotMask !== 0,
      clearFullAtlas: dirtySlotMask === fullMask,
      clearFullStaticAtlas: wantStaticLayer && staticDirtySlotMask === fullMask,
      staticAtlasBytes: this.lastStaticAtlasBytes,
      slotReasons: this.slotReasons,
    };
  }

  private evaluateIncrementalSlot(
    c: number,
    input: ShadowCacheEvaluateInput,
    wantStaticLayer: boolean,
    staticLayerBootstrap: boolean,
    untrackedContentChange: boolean,
    nextCadenceFrame: number,
    dirCount: number,
  ): number {
    const vp = input.cascadeVps[c] as Float32Array;
    const lastVp = this.lastVps[c] as Float32Array;
    const mask = (input.cascadeLayerMasks[c] ?? 0xffff_ffff) >>> 0;
    if (!sameMat4(lastVp, vp) || this.lastLayerMasks[c] !== mask) {
      lastVp.set(vp, 0);
      this.lastLayerMasks[c] = mask;
      this.stale[c] = false;
      this.recordSlotDecision(c, 'view-changed');
      return wantStaticLayer ? 3 : 1;
    }

    // View matrix and layer mask are identical: test changed bounds against this slot's frustum.
    const { staticHit, dynamicHit } = this.testSlotContentHits(
      c,
      vp,
      input,
      wantStaticLayer,
      staticLayerBootstrap,
      untrackedContentChange,
      dirCount,
    );

    if (!staticHit && !dynamicHit) {
      if (this.stale[c]) {
        // Quiet frame: catch up deferred far cascade immediately.
        this.stale[c] = false;
        this.recordSlotDecision(c, 'content-changed');
        return 1;
      }
      this.recordSlotDecision(c, undefined);
      return 0;
    }

    if (staticHit && wantStaticLayer) {
      this.stale[c] = false;
      this.recordSlotDecision(c, 'content-changed');
      return 3;
    }

    // Dynamic content changed (or single-layer static+dynamic content changed).
    const isFarDirectionalCascade = c > 0 && c < dirCount;
    if (
      isFarDirectionalCascade &&
      input.staggerCascades &&
      !staticHit &&
      !directionalCascadeDue(c, nextCadenceFrame)
    ) {
      this.stale[c] = true;
      this.recordSlotDecision(c, undefined);
      return 0;
    }

    this.stale[c] = false;
    this.recordSlotDecision(c, 'content-changed');
    return 1;
  }

  private testSlotContentHits(
    c: number,
    vp: Float32Array,
    input: ShadowCacheEvaluateInput,
    wantStaticLayer: boolean,
    staticLayerBootstrap: boolean,
    untrackedContentChange: boolean,
    dirCount: number,
  ): { staticHit: boolean; dynamicHit: boolean } {
    const needPlaneTest =
      !untrackedContentChange &&
      (input.staticChanges.hasChanges || input.dynamicChanges.hasChanges);
    if (needPlaneTest) {
      extractFrustumPlanes(vp, this.frustumScratch, c < dirCount);
    }

    const staticIntersects =
      input.staticChanges.hasChanges && input.staticChanges.intersectsFrustum(this.frustumScratch);
    const staticHit =
      staticLayerBootstrap ||
      (wantStaticLayer ? untrackedContentChange || staticIntersects : staticIntersects);

    const dynamicHit =
      untrackedContentChange ||
      (input.dynamicChanges.hasChanges &&
        input.dynamicChanges.intersectsFrustum(this.frustumScratch));

    return { staticHit, dynamicHit };
  }

  private recordIncrementalFrameTotals(
    dirtySlotMask: number,
    staticDirtySlotMask: number,
    wantStaticLayer: boolean,
  ): void {
    if (dirtySlotMask === 0) {
      this.totalHits += 1;
      if (wantStaticLayer) this.staticLayerHits += 1;
      return;
    }
    this.totalMisses += 1;
    if (!wantStaticLayer) return;
    if (staticDirtySlotMask === 0) this.staticLayerHits += 1;
    else this.staticLayerRebuilds += 1;
  }

  inspect(): ShadowCacheInspection {
    const slots = [];
    for (let c = 0; c < this.activeSlotCount; c++) {
      const reason = this.slotReasons[c];
      const st = this.slotStats[c] as MutableSlotStats;
      slots.push({
        slot: c,
        cache: reason === undefined ? ('hit' as const) : ('miss' as const),
        ...(reason === undefined ? {} : { invalidationReason: reason }),
        stale: this.stale[c] === true,
        statistics: {
          decisions: st.decisions,
          hits: st.hits,
          rebuilds: st.rebuilds,
          invalidations: { ...st.invalidations },
        },
      });
    }
    return {
      totalDecisions: this.totalDecisions,
      totalHits: this.totalHits,
      totalRebuilds: this.totalMisses,
      staticLayerHits: this.staticLayerHits,
      staticLayerRebuilds: this.staticLayerRebuilds,
      skippedSlots: this.skippedSlots,
      useStaticLayer: this.lastUseStaticLayer,
      staticAtlasBytes: this.lastStaticAtlasBytes,
      staticBudgetBytes: this.lastStaticBudgetBytes,
      cadenceFrame: this.cadenceFrame,
      slots,
    };
  }
}

/** Minimum array layer count so wgpu GLES never downgrades `2d-array` views to `2d`. */
export const MIN_SHADOW_ARRAY_LAYERS = 2;
export const MAX_CSM_ARRAY_LAYERS = 4;
export const MAX_SPOT_SHADOW_LAYERS_4BGL = 8;
export const MAX_SPOT_SHADOW_LAYERS_COMPAT = 4;
export const MAX_POINT_SHADOW_CUBES = 4;
export const POINT_SHADOW_FACES_PER_CUBE = 6;
export const MAX_POINT_SHADOW_FACES = MAX_POINT_SHADOW_CUBES * POINT_SHADOW_FACES_PER_CUBE;

export interface TypedShadowArrayShapeRequest {
  readonly cascadeCount: number;
  readonly spotCount: number;
  readonly pointCount: number;
  readonly supportsScene4Bgl: boolean;
  readonly supportsCubeArrayDepth: boolean;
}

export interface TypedShadowArrayShapes {
  readonly activeCsmLayers: number;
  readonly csmArrayLayers: number;
  readonly activeSpotLayers: number;
  readonly spotArrayLayers: number;
  readonly activePointCubes: number;
  readonly activePointFaces: number;
  /** `0` until a point shadow caster is active AND `supportsCubeArrayDepth` is true (lazy 24-face allocation). */
  readonly pointCubeArrayLayers: number;
}

/** Resolves exact array layer counts for CSM `2d-array`, Spot `2d-array`, and lazy Point `cube-array`. */
export function resolveTypedShadowArrayShapes(
  req: TypedShadowArrayShapeRequest,
): TypedShadowArrayShapes {
  const activeCsmLayers = Math.max(0, Math.min(MAX_CSM_ARRAY_LAYERS, req.cascadeCount | 0));
  const csmArrayLayers = Math.max(MIN_SHADOW_ARRAY_LAYERS, activeCsmLayers);
  const maxSpots = req.supportsScene4Bgl
    ? MAX_SPOT_SHADOW_LAYERS_4BGL
    : MAX_SPOT_SHADOW_LAYERS_COMPAT;
  const activeSpotLayers = Math.max(0, Math.min(maxSpots, req.spotCount | 0));
  const spotArrayLayers = Math.max(MIN_SHADOW_ARRAY_LAYERS, activeSpotLayers);
  const activePointCubes = req.supportsCubeArrayDepth
    ? Math.max(0, Math.min(MAX_POINT_SHADOW_CUBES, req.pointCount | 0))
    : 0;
  const activePointFaces = activePointCubes * POINT_SHADOW_FACES_PER_CUBE;
  const pointCubeArrayLayers = activePointCubes > 0 ? MAX_POINT_SHADOW_FACES : 0;
  return {
    activeCsmLayers,
    csmArrayLayers,
    activeSpotLayers,
    spotArrayLayers,
    activePointCubes,
    activePointFaces,
    pointCubeArrayLayers,
  };
}

export interface TypedShadowLayerEvalInput {
  readonly activeLayers: number;
  readonly allocatedLayers: number;
  readonly layerDim: number;
  readonly vps: readonly Float32Array[];
  readonly layerMasks: Uint32Array;
  readonly changes: ChangedShadowBoundsTracker;
  readonly forceRebuildAll?: boolean | undefined;
}

export interface TypedShadowLayerEvalResult {
  readonly dirtyLayerMask: number;
  readonly dirtyCount: number;
  readonly reallocated: boolean;
  readonly activeLayers: number;
  readonly allocatedLayers: number;
}

/**
 * Zero-allocation per-layer dirty tracker for one typed shadow depth array
 * (CSM `2d-array`, Spot `2d-array`, or Point `cube-array`).
 */
export class TypedShadowLayerTracker {
  private readonly maxLayers: number;
  private readonly dropNearPlane: boolean;
  private readonly lastVps: readonly Float32Array[];
  private readonly lastLayerMasks: Uint32Array;
  private readonly renderedOnce: Uint8Array;
  private readonly frustumScratch = new Float32Array(24);
  private lastLayerDim = 0;
  private lastAllocatedLayers = 0;

  constructor(maxLayers: number, dropNearPlane: boolean) {
    this.maxLayers = Math.max(1, Math.min(31, maxLayers | 0));
    this.dropNearPlane = dropNearPlane;
    this.lastVps = Array.from({ length: this.maxLayers }, () => new Float32Array(16));
    this.lastLayerMasks = new Uint32Array(this.maxLayers).fill(0xffff_ffff);
    this.renderedOnce = new Uint8Array(this.maxLayers);
  }

  invalidateAll(): void {
    this.renderedOnce.fill(0);
    this.lastLayerDim = 0;
    this.lastAllocatedLayers = 0;
  }

  evaluate(input: TypedShadowLayerEvalInput): TypedShadowLayerEvalResult {
    const active = Math.max(0, Math.min(this.maxLayers, input.activeLayers | 0));
    const allocated = Math.max(0, Math.min(this.maxLayers, input.allocatedLayers | 0));
    const reallocated =
      allocated > 0 &&
      (input.layerDim !== this.lastLayerDim || allocated !== this.lastAllocatedLayers);
    if (reallocated) {
      this.renderedOnce.fill(0);
      this.lastLayerDim = input.layerDim;
      this.lastAllocatedLayers = allocated;
    }
    if (active === 0 || allocated === 0) {
      return {
        dirtyLayerMask: 0,
        dirtyCount: 0,
        reallocated,
        activeLayers: active,
        allocatedLayers: allocated,
      };
    }

    let dirtyMask = 0;
    let dirtyCount = 0;
    const forceAll = input.forceRebuildAll === true || reallocated;
    for (let layer = 0; layer < active; layer++) {
      if (this.isLayerDirty(layer, input, forceAll)) {
        dirtyMask |= (1 << layer) >>> 0;
        dirtyCount += 1;
      }
    }
    return {
      dirtyLayerMask: dirtyMask >>> 0,
      dirtyCount,
      reallocated,
      activeLayers: active,
      allocatedLayers: allocated,
    };
  }

  private isLayerDirty(
    layer: number,
    input: TypedShadowLayerEvalInput,
    forceAll: boolean,
  ): boolean {
    const vp = input.vps[layer] as Float32Array;
    const lastVp = this.lastVps[layer] as Float32Array;
    const mask = (input.layerMasks[layer] ?? 0xffff_ffff) >>> 0;
    const unrendered = this.renderedOnce[layer] === 0;
    const viewChanged = unrendered || !sameMat4(lastVp, vp) || this.lastLayerMasks[layer] !== mask;
    if (forceAll || viewChanged) {
      lastVp.set(vp, 0);
      this.lastLayerMasks[layer] = mask;
      this.renderedOnce[layer] = 1;
      return true;
    }
    if (!input.changes.hasChanges) return false;
    extractFrustumPlanes(vp, this.frustumScratch, this.dropNearPlane);
    return input.changes.intersectsFrustum(this.frustumScratch);
  }
}

/** Combined per-layer cache state for CSM `2d-array`, Spot `2d-array`, and lazy Point `cube-array`. */
export class KernelTypedShadowArrayCache {
  readonly csm = new TypedShadowLayerTracker(MAX_CSM_ARRAY_LAYERS, true);
  readonly spot = new TypedShadowLayerTracker(MAX_SPOT_SHADOW_LAYERS_4BGL, false);
  readonly point = new TypedShadowLayerTracker(MAX_POINT_SHADOW_FACES, false);
  private pointAllocated = false;

  get isPointCubeArrayAllocated(): boolean {
    return this.pointAllocated;
  }

  invalidateAll(): void {
    this.csm.invalidateAll();
    this.spot.invalidateAll();
    this.point.invalidateAll();
    this.pointAllocated = false;
  }

  markPointCubeArrayAllocated(allocated: boolean): void {
    if (!allocated) this.point.invalidateAll();
    this.pointAllocated = allocated;
  }
}
