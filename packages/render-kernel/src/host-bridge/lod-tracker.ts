import type {
  KernelResourceKey,
  KernelStandardRenderObjectInput,
} from '@forgeax/engine-shader/kernel-srp';
import { kernelMat4Multiply } from '../core-index.js';
import type { RenderObjectId } from '../handles.js';
import type { SceneVelocityDrawItem } from '../pipeline/features/scene-velocity-feature.js';
import type { SceneDeltaWriter, SceneObjectInstancePayloadInput } from '../scene-delta.js';
import {
  appendBridgeSubmeshUpserts,
  fillUe59InstanceRandoms,
  isMirroredWorldMatrix,
  type KernelObjectTint,
  KernelRowIdAllocator,
  kernelObjectTint,
  resolveObjectLightingChannels,
  SpatialInstancePartitioner,
  type SpatialInstancePayloadInput,
} from './scene-helpers.js';
import {
  buildVelocityDrawsFromGlobalSlabs,
  type KernelResolvedSkin,
  SKIN_ID_MAT4,
  type VelocityInstances,
  type VelocitySkinDrawContext,
} from './skin-palette-manager.js';
export interface KernelLodLevelMeta {
  readonly screenSize: number;
  readonly meshKey: number | undefined;
}
export interface KernelLodChainMeta {
  readonly localAabb: Float32Array;
  readonly hysteresis: number;
  readonly levels: readonly KernelLodLevelMeta[];
}
export interface KernelLodCameraParams {
  readonly posX: number;
  readonly posY: number;
  readonly posZ: number;
  readonly projection: 'perspective' | 'orthographic';
  readonly fov: number;
  readonly orthoHeight: number;
}
export interface KernelLodDraw {
  readonly level: number;
  readonly fade: number;
}
export interface KernelLodHistogramRow {
  readonly level: number;
  readonly count: number;
}
export interface KernelLodStats {
  readonly hasActiveTransition: boolean;
  readonly totalLodLevels: number;
  readonly histogram: readonly KernelLodHistogramRow[];
}
export interface KernelTrackedLodInput {
  readonly eNum: number;
  readonly meshKey: number;
  readonly matKeys: readonly KernelResourceKey[];
  readonly worldMatrix: Float32Array;
  readonly instanceTransforms: Float32Array | undefined;
  readonly skin: KernelResolvedSkin;
  readonly castShadow: boolean;
  readonly slotCastsShadow?: ((slotIdx: number) => boolean) | undefined;
  readonly receiveShadow: boolean;
  readonly frustumCulled: boolean;
  readonly rayTracingFarField?: boolean | undefined;
  readonly rayTracingMinLod?: number | undefined;
  readonly renderLayers: number;
  readonly lightingChannels: number | undefined;
  readonly tint: ArrayLike<number> | undefined;
  readonly layerValue: number;
}
interface LodSubmeshEntry {
  readonly subIdx: number;
  readonly matKey: KernelResourceKey;
}
interface ActiveLodSlot {
  meshKey: number;
  fade: number;
  active: boolean;
}
interface TrackedLodRecord {
  readonly eNum: number;
  readonly rowCount: number;
  readonly meshKey: number;
  readonly materials: readonly LodSubmeshEntry[];
  readonly worldMatrix: Float32Array;
  readonly instanceTransforms: Float32Array | undefined;
  readonly skin: KernelResolvedSkin;
  readonly hasSkin: boolean;
  readonly castShadow: boolean;
  readonly slotCastsShadow?: ((slotIdx: number) => boolean) | undefined;
  readonly receiveShadow: boolean;
  readonly frustumCulled: boolean;
  readonly rayTracingFarField?: boolean | undefined;
  readonly rayTracingMinLod: number;
  readonly layerMask: number;
  readonly lightingChannels: number;
  readonly tint: KernelObjectTint | undefined;
  readonly renderOrder: number;
  readonly slots: ActiveLodSlot[];
  readonly rtSlots: ActiveLodSlot[];
  worldDirty: boolean;
}

/** UE 5.9.0 `RayTracingMinLOD` helper: picks the requested LOD level (or finest ready fallback). */
export function resolveReadyRtLod(
  levels: readonly KernelLodLevelMeta[],
  requestedLevel: number,
  ready: readonly boolean[],
): number {
  const clamped = Math.max(0, Math.min(levels.length, Math.trunc(requestedLevel)));
  for (let i = clamped; i >= 0; i -= 1) {
    if (ready[i]) return i;
  }
  return 0;
}
export function sphereProjectedHeight(
  radius: number,
  depth: number,
  projection: 'perspective' | 'orthographic',
  fov: number | undefined,
  orthoHeight: number | undefined,
): number {
  if (!Number.isFinite(radius) || radius <= 0 || !Number.isFinite(depth)) return Number.NaN;
  if (projection === 'perspective') {
    if (fov === undefined || !Number.isFinite(fov) || fov <= 0 || depth <= 0) return Number.NaN;
    return radius / (depth * Math.tan(fov / 2));
  }
  if (orthoHeight === undefined || !Number.isFinite(orthoHeight) || orthoHeight <= 0) {
    return Number.NaN;
  }
  return (2 * radius) / orthoHeight;
}
function rawLodLevel(levels: readonly { readonly screenSize: number }[], height: number): number {
  for (let i = 0; i < levels.length; i += 1) {
    const threshold = levels[i]?.screenSize;
    if (threshold !== undefined && height >= threshold) return i;
  }
  return levels.length;
}
function selectReadyLod(
  levels: readonly { readonly screenSize: number }[],
  height: number,
  ready: readonly boolean[],
): number {
  if (!Number.isFinite(height) || height <= 0) return 0;
  const selected = rawLodLevel(levels, height);
  for (let level = selected; level >= 0; level -= 1) {
    if (ready[level] === true) return level;
  }
  return 0;
}
export function lodDraws(input: {
  readonly levels: readonly { readonly screenSize: number }[];
  readonly projectedHeight: number;
  readonly hysteresis: number;
  readonly ready: readonly boolean[];
}): readonly KernelLodDraw[] {
  const height = input.projectedHeight;
  if (Number.isFinite(height) && height > 0 && input.hysteresis > 0) {
    for (let level = 0; level < input.levels.length; level += 1) {
      const threshold = input.levels[level]?.screenSize;
      if (threshold === undefined) continue;
      const previous = input.levels[level - 1]?.screenSize ?? Number.POSITIVE_INFINITY;
      const next = input.levels[level + 1]?.screenSize ?? 0;
      const halfWidth = Math.min(
        threshold * Math.min(input.hysteresis, 0.99),
        (previous - threshold) / 2,
        (threshold - next) / 2,
      );
      if (halfWidth <= 0 || height <= threshold - halfWidth || height >= threshold + halfWidth) {
        continue;
      }
      if (input.ready[level] !== true || input.ready[level + 1] !== true) break;
      const fade = 0.5 + (threshold - height) / (2 * halfWidth);
      return [
        { level, fade },
        { level: level + 1, fade: -fade },
      ];
    }
  }
  return [{ level: selectReadyLod(input.levels, height, input.ready), fade: 0 }];
}
function worldBoundsRadius(aabb: Float32Array, world: Float32Array): number {
  const halfX = Math.abs((aabb[3] as number) - (aabb[0] as number)) * 0.5;
  const halfY = Math.abs((aabb[4] as number) - (aabb[1] as number)) * 0.5;
  const halfZ = Math.abs((aabb[5] as number) - (aabb[2] as number)) * 0.5;
  const wx =
    Math.abs(world[0] as number) * halfX +
    Math.abs(world[4] as number) * halfY +
    Math.abs(world[8] as number) * halfZ;
  const wy =
    Math.abs(world[1] as number) * halfX +
    Math.abs(world[5] as number) * halfY +
    Math.abs(world[9] as number) * halfZ;
  const wz =
    Math.abs(world[2] as number) * halfX +
    Math.abs(world[6] as number) * halfY +
    Math.abs(world[10] as number) * halfZ;
  return Math.hypot(wx, wy, wz);
}
export function computeLodProjectedHeight(
  aabb: Float32Array,
  world: Float32Array,
  cam: KernelLodCameraParams,
): number {
  const cx = ((aabb[0] as number) + (aabb[3] as number)) * 0.5;
  const cy = ((aabb[1] as number) + (aabb[4] as number)) * 0.5;
  const cz = ((aabb[2] as number) + (aabb[5] as number)) * 0.5;
  const dx =
    (world[0] as number) * cx +
    (world[4] as number) * cy +
    (world[8] as number) * cz +
    (world[12] as number) -
    cam.posX;
  const dy =
    (world[1] as number) * cx +
    (world[5] as number) * cy +
    (world[9] as number) * cz +
    (world[13] as number) -
    cam.posY;
  const dz =
    (world[2] as number) * cx +
    (world[6] as number) * cy +
    (world[10] as number) * cz +
    (world[14] as number) -
    cam.posZ;
  return sphereProjectedHeight(
    worldBoundsRadius(aabb, world),
    Math.hypot(dx, dy, dz),
    cam.projection,
    cam.fov,
    cam.orthoHeight,
  );
}
function isIdentityMat4(m: Float32Array): boolean {
  for (let i = 0; i < 16; i += 1) {
    if (m[i] !== (i % 5 === 0 ? 1 : 0)) return false;
  }
  return true;
}
function mat4Changed(a: Float32Array, b: Float32Array): boolean {
  for (let i = 0; i < 16; i += 1) {
    if (Math.abs((a[i] as number) - (b[i] as number)) > 1e-6) return true;
  }
  return false;
}
const EMPTY_LOD_STATS: KernelLodStats = Object.freeze({
  hasActiveTransition: false,
  totalLodLevels: 0,
  histogram: Object.freeze([]),
});
export class KernelLodTracker {
  private readonly rowIds: KernelRowIdAllocator;
  private readonly records = new Map<number, TrackedLodRecord>();
  private readonly worldScratch = new Float32Array(16);
  private readonly rowScratch = new Float32Array(16);
  private stats: KernelLodStats = EMPTY_LOD_STATS;
  constructor(rowIds = new KernelRowIdAllocator()) {
    this.rowIds = rowIds;
  }
  get hasTrackedEntities(): boolean {
    return this.records.size > 0;
  }
  hasEntity(eNum: number): boolean {
    return this.records.has(eNum);
  }
  isInstancedEntity(eNum: number): boolean {
    return this.records.get(eNum)?.instanceTransforms !== undefined;
  }
  getPrimaryMeshKey(eNum: number): number | undefined {
    const slot0 = this.records.get(eNum)?.slots[0];
    return slot0?.active ? slot0.meshKey : undefined;
  }
  getActiveMeshKeys(eNum: number): ReadonlySet<number> | undefined {
    const rec = this.records.get(eNum);
    if (!rec || rec.instanceTransforms !== undefined) return undefined;
    const out = new Set<number>();
    for (const sl of rec.slots) {
      if (sl.active && sl.meshKey > 0) out.add(sl.meshKey);
    }
    return out;
  }
  statsFor(totalTrackedEntities: number): KernelLodStats {
    if (this.records.size > 0) return this.stats;
    return totalTrackedEntities > 0
      ? {
          hasActiveTransition: false,
          totalLodLevels: 0,
          histogram: [{ level: 0, count: totalTrackedEntities }],
        }
      : EMPTY_LOD_STATS;
  }
  upsertEntity(
    input: KernelTrackedLodInput,
    removedOut: number[],
    onReleaseRow: (rid: number) => void,
  ): number {
    this.removeEntity(input.eNum, removedOut, onReleaseRow);
    const materials: LodSubmeshEntry[] = [];
    for (let s = 0; s < input.matKeys.length; s += 1) {
      const mk = input.matKeys[s];
      if (mk !== undefined && mk !== 0 && mk !== '') materials.push({ subIdx: s, matKey: mk });
    }
    const hasSkin = input.skin.skinSlot > 0 || input.skin.skinKey !== undefined;
    const inst =
      !hasSkin && input.instanceTransforms && input.instanceTransforms.length >= 16
        ? input.instanceTransforms.slice()
        : undefined;
    const rowCount = inst ? Math.floor(inst.length / 16) : 1;
    if (rowCount <= 0 || materials.length === 0) return 0;
    const slotCount = rowCount * 2;
    const slots: ActiveLodSlot[] = new Array(slotCount);
    for (let i = 0; i < slotCount; i += 1) {
      slots[i] = { meshKey: 0, fade: 0, active: false };
    }
    const rtSlots: ActiveLodSlot[] = new Array(rowCount);
    for (let i = 0; i < rowCount; i += 1) {
      rtSlots[i] = { meshKey: 0, fade: 0, active: false };
    }
    this.records.set(input.eNum, {
      eNum: input.eNum,
      rowCount,
      meshKey: input.meshKey,
      materials,
      worldMatrix: input.worldMatrix.slice(),
      instanceTransforms: inst,
      skin: input.skin,
      hasSkin,
      castShadow: input.castShadow,
      slotCastsShadow: input.slotCastsShadow,
      receiveShadow: input.receiveShadow,
      frustumCulled: input.frustumCulled && !hasSkin,
      rayTracingFarField: input.rayTracingFarField,
      rayTracingMinLod: Math.max(0, Math.trunc(input.rayTracingMinLod ?? 0)),
      layerMask: input.renderLayers >>> 0 || 1,
      lightingChannels: resolveObjectLightingChannels(input.lightingChannels),
      tint: kernelObjectTint(input.tint),
      renderOrder: Math.max(0, Math.min(65535, Math.trunc(input.layerValue) + 32768)),
      slots,
      rtSlots,
      worldDirty: true,
    });
    return materials.length;
  }
  removeEntity(eNum: number, removedOut: number[], onReleaseRow: (rid: number) => void): boolean {
    const rec = this.records.get(eNum);
    if (!rec) return false;
    for (let slotIdx = 0; slotIdx < rec.slots.length; slotIdx += 1) {
      this.deactivateSlot(
        rec,
        slotIdx,
        rec.slots[slotIdx] as ActiveLodSlot,
        removedOut,
        onReleaseRow,
      );
    }
    for (let rowIdx = 0; rowIdx < rec.rtSlots.length; rowIdx += 1) {
      this.deactivateSlot(
        rec,
        rec.rowCount * 2 + rowIdx,
        rec.rtSlots[rowIdx] as ActiveLodSlot,
        removedOut,
        onReleaseRow,
      );
    }
    this.records.delete(eNum);
    if (this.records.size === 0) this.stats = EMPTY_LOD_STATS;
    return true;
  }
  clear(): void {
    this.records.clear();
    this.stats = EMPTY_LOD_STATS;
  }
  syncFrame(params: {
    readonly cam: KernelLodCameraParams | undefined;
    readonly resolveChain: (meshKey: number) => KernelLodChainMeta | undefined;
    readonly readEntityWorld: (eNum: number, out: Float32Array) => boolean;
    readonly upsertsOut: KernelStandardRenderObjectInput[];
    readonly removedOut: number[];
    readonly onReleaseRow: (rid: number) => void;
  }): void {
    if (this.records.size === 0 || !params.cam) {
      this.stats = EMPTY_LOD_STATS;
      return;
    }
    const levelCounts = new Map<number, number>();
    let hasActiveTransition = false;
    let totalLodLevels = 0;
    for (const rec of this.records.values()) {
      if (params.readEntityWorld(rec.eNum, this.worldScratch)) {
        if (mat4Changed(this.worldScratch, rec.worldMatrix)) {
          rec.worldMatrix.set(this.worldScratch);
          rec.worldDirty = true;
        }
      }
      const chain = params.resolveChain(rec.meshKey);
      if (!chain) continue;
      totalLodLevels += 1 + chain.levels.length;
      if (
        this.syncRecord(
          rec,
          chain,
          params.cam,
          levelCounts,
          params.upsertsOut,
          params.removedOut,
          params.onReleaseRow,
        )
      ) {
        hasActiveTransition = true;
      }
      rec.worldDirty = false;
    }
    const histogram: KernelLodHistogramRow[] = [];
    for (const [level, count] of levelCounts) histogram.push({ level, count });
    histogram.sort((a, b) => a.level - b.level);
    this.stats = { hasActiveTransition, totalLodLevels, histogram };
  }
  private syncRecord(
    rec: TrackedLodRecord,
    chain: KernelLodChainMeta,
    cam: KernelLodCameraParams,
    levelCounts: Map<number, number>,
    upsertsOut: KernelStandardRenderObjectInput[],
    removedOut: number[],
    onReleaseRow: (rid: number) => void,
  ): boolean {
    const ready: boolean[] = [true];
    for (let i = 0; i < chain.levels.length; i += 1) {
      ready.push(chain.levels[i]?.meshKey !== undefined);
    }
    const identityRoot = isIdentityMat4(rec.worldMatrix);
    let transitioning = false;
    for (let rowIdx = 0; rowIdx < rec.rowCount; rowIdx += 1) {
      const rowWorld = this.resolveRowWorld(rec, rowIdx, identityRoot);
      const height = computeLodProjectedHeight(chain.localAabb, rowWorld, cam);
      const draws = lodDraws({
        levels: chain.levels,
        projectedHeight: height,
        hysteresis: rec.hasSkin ? 0 : chain.hysteresis,
        ready,
      });
      for (let slotOffset = 0; slotOffset < 2; slotOffset += 1) {
        const slotIdx = rowIdx * 2 + slotOffset;
        const state = rec.slots[slotIdx] as ActiveLodSlot;
        const draw = draws[slotOffset];
        if (!draw) {
          this.deactivateSlot(rec, slotIdx, state, removedOut, onReleaseRow);
          continue;
        }
        levelCounts.set(draw.level, (levelCounts.get(draw.level) ?? 0) + 1);
        if (draw.fade !== 0) transitioning = true;
        const lodMeshKey =
          draw.level === 0 ? rec.meshKey : (chain.levels[draw.level - 1]?.meshKey ?? rec.meshKey);
        this.activateSlot(rec, slotIdx, state, lodMeshKey, draw.fade, rowWorld, upsertsOut);
      }
      // Decoupled RT/Surface Cache proxy row (UE 5.9.0 StaticMeshSceneProxy / SkeletalRenderGPUSkin):
      // - Static meshes lock to a single view-independent RT LOD (`rayTracingMinLod`) -> zero BLAS/SC churn.
      // - Skinned meshes clamp RT LOD to `max(rasterLevel, rayTracingMinLod)` -> coarser dynamic RT skinning.
      const rtTargetLevel = rec.hasSkin
        ? Math.max(draws[0]?.level ?? 0, rec.rayTracingMinLod)
        : rec.rayTracingMinLod;
      const rtLevel = resolveReadyRtLod(chain.levels, rtTargetLevel, ready);
      const rtMeshKey =
        rtLevel === 0 ? rec.meshKey : (chain.levels[rtLevel - 1]?.meshKey ?? rec.meshKey);
      this.activateRtSlot(
        rec,
        rec.rowCount * 2 + rowIdx,
        rec.rtSlots[rowIdx] as ActiveLodSlot,
        rtMeshKey,
        rowWorld,
        upsertsOut,
      );
    }
    return transitioning;
  }
  private resolveRowWorld(
    rec: TrackedLodRecord,
    rowIdx: number,
    identityRoot: boolean,
  ): Float32Array {
    if (!rec.instanceTransforms) return rec.worldMatrix;
    const off = rowIdx * 16;
    if (identityRoot) return rec.instanceTransforms.subarray(off, off + 16);
    kernelMat4Multiply(
      rec.worldMatrix,
      rec.instanceTransforms.subarray(off, off + 16),
      this.rowScratch,
    );
    return this.rowScratch;
  }
  private deactivateSlot(
    rec: TrackedLodRecord,
    slotIdx: number,
    state: ActiveLodSlot,
    removedOut: number[],
    onReleaseRow: (rid: number) => void,
  ): void {
    if (!state.active) return;
    for (let m = 0; m < rec.materials.length; m += 1) {
      const rid = this.rowIds.release(rec.eNum, m, slotIdx);
      if (rid !== undefined) {
        removedOut.push(rid);
        if (m > 0 || slotIdx > 0) onReleaseRow(rid);
      }
    }
    state.active = false;
    state.meshKey = 0;
    state.fade = 0;
  }
  private activateSlot(
    rec: TrackedLodRecord,
    slotIdx: number,
    state: ActiveLodSlot,
    meshKey: number,
    fade: number,
    rowWorld: Float32Array,
    upsertsOut: KernelStandardRenderObjectInput[],
  ): void {
    if (state.active && !rec.worldDirty && state.meshKey === meshKey && state.fade === fade) {
      return;
    }
    state.active = true;
    state.meshKey = meshKey;
    state.fade = fade;
    const worldOut = rec.hasSkin && !rec.skin.useEntityWorld ? SKIN_ID_MAT4 : rowWorld.slice();
    const skinFields = rec.hasSkin
      ? {
          ...(rec.skin.skinSlot > 0 ? { skinSlot: rec.skin.skinSlot } : {}),
          ...(rec.skin.skinKey !== undefined ? { skinKey: rec.skin.skinKey } : {}),
          ...(rec.skin.skinInLocalSpace ? { skinInLocalSpace: true } : {}),
        }
      : {};
    for (let m = 0; m < rec.materials.length; m += 1) {
      const entry = rec.materials[m] as LodSubmeshEntry;
      upsertsOut.push({
        entityId: this.rowIds.ensure(rec.eNum, m, slotIdx),
        meshKey,
        submeshIndex: entry.subIdx,
        materialKey: entry.matKey,
        worldMatrix: worldOut,
        visible: true,
        castShadow: rec.castShadow && (rec.slotCastsShadow?.(entry.subIdx) ?? true),
        receiveShadow: rec.receiveShadow,
        frustumCulled: rec.frustumCulled,
        skipRayTracing: true,
        layerMask: rec.layerMask,
        lightingChannels: rec.lightingChannels,
        tint: rec.tint,
        renderOrder: rec.renderOrder,
        ...skinFields,
        ...(fade !== 0 ? { lodFade: fade } : {}),
      });
    }
  }
  private activateRtSlot(
    rec: TrackedLodRecord,
    slotIdx: number,
    state: ActiveLodSlot,
    meshKey: number,
    rowWorld: Float32Array,
    upsertsOut: KernelStandardRenderObjectInput[],
  ): void {
    if (state.active && !rec.worldDirty && state.meshKey === meshKey) {
      return;
    }
    state.active = true;
    state.meshKey = meshKey;
    state.fade = 0;
    const worldOut = rec.hasSkin && !rec.skin.useEntityWorld ? SKIN_ID_MAT4 : rowWorld.slice();
    const skinFields = rec.hasSkin
      ? {
          ...(rec.skin.skinSlot > 0 ? { skinSlot: rec.skin.skinSlot } : {}),
          ...(rec.skin.skinKey !== undefined ? { skinKey: rec.skin.skinKey } : {}),
          ...(rec.skin.skinInLocalSpace ? { skinInLocalSpace: true } : {}),
        }
      : {};
    for (let m = 0; m < rec.materials.length; m += 1) {
      const entry = rec.materials[m] as LodSubmeshEntry;
      upsertsOut.push({
        entityId: this.rowIds.ensure(rec.eNum, m, slotIdx),
        meshKey,
        submeshIndex: entry.subIdx,
        materialKey: entry.matKey,
        worldMatrix: worldOut,
        visible: false,
        rayTracingOnly: true,
        castShadow: rec.castShadow && (rec.slotCastsShadow?.(entry.subIdx) ?? true),
        receiveShadow: rec.receiveShadow,
        frustumCulled: false,
        ...(rec.rayTracingFarField === true ? { rayTracingFarField: true } : {}),
        layerMask: rec.layerMask,
        lightingChannels: rec.lightingChannels,
        tint: rec.tint,
        renderOrder: rec.renderOrder,
        ...skinFields,
      });
    }
  }
}
export interface KernelBridgeEntityEmitInput {
  readonly eNum: number;
  readonly meshKey: number;
  readonly matKeys: readonly KernelResourceKey[];
  readonly worldMatrix: Float32Array;
  readonly instanceTransforms: Float32Array | undefined;
  readonly instanceColors?: Float32Array | undefined;
  readonly instanceNumCustomDataFloats?: number | undefined;
  readonly instanceCustomData?: Float32Array | undefined;
  readonly instanceRandomSeed?: number | undefined;
  readonly hasInstancesComponent: boolean;
  readonly requiresInstanceRows?: boolean;
  readonly supportsScene4Bgl: boolean;
  readonly hasLodChain: boolean;
  readonly getMeshLocalAabb: (effMeshKey: number) => Float32Array | undefined;
  readonly skin: KernelResolvedSkin;
  readonly castShadow: boolean;
  readonly slotCastsShadow?: ((slotIdx: number) => boolean) | undefined;
  readonly receiveShadow: boolean;
  readonly frustumCulled: boolean;
  readonly rayTracingFarField?: boolean | undefined;
  readonly rayTracingMinLod?: number | undefined;
  readonly renderLayers: number;
  readonly lightingChannels: number | undefined;
  readonly tint: ArrayLike<number> | undefined;
  readonly layerValue: number;
  readonly mirrored?: boolean | undefined;
  readonly nonSurface?: boolean | undefined;
  readonly resolveMirroredMatKeys?:
    | ((mirrored: boolean) => readonly KernelResourceKey[])
    | undefined;
  readonly resolveSubmeshMeshKey?: ((subIdx: number) => KernelResourceKey) | undefined;
  readonly resolveExtraPassMatKeys?:
    | ((subIdx: number) => readonly KernelResourceKey[] | undefined)
    | undefined;
  readonly upserts: KernelStandardRenderObjectInput[];
  readonly removed: number[];
  readonly onReleaseRow: (rid: number) => void;
}
function requiresCpuExpandedInstances(
  instanceTransforms: Float32Array,
  nInst: number,
  lightingChannels: number | undefined,
  tint: ArrayLike<number> | undefined,
): boolean {
  if (lightingChannels !== undefined && lightingChannels >>> 0 !== 0xffff_ffff) return true;
  if (
    tint !== undefined &&
    (Number(tint[0] ?? 1) !== 1 ||
      Number(tint[1] ?? 1) !== 1 ||
      Number(tint[2] ?? 1) !== 1 ||
      Number(tint[3] ?? 1) !== 1)
  ) {
    return true;
  }
  for (let i = 0; i < nInst; i++) {
    if (isMirroredWorldMatrix(instanceTransforms, i * 16)) return true;
  }
  return false;
}
export class KernelBridgeRowState {
  readonly rowIds = new KernelRowIdAllocator();
  readonly trackedSubmeshes = new Map<number, number>();
  readonly lodTracker = new KernelLodTracker(this.rowIds);
  private readonly trackedChunks = new Map<number, number>();
  private readonly trackedLayerMasks = new Map<number, number>();
  private readonly partitioner = new SpatialInstancePartitioner(this.rowIds);
  private readonly pendingInstances = new Set<number>();
  private readonly cpuInstancePayloads = new Map<
    number,
    {
      readonly count: number;
      readonly randoms: Float32Array;
      readonly numCustomDataFloats: number;
      readonly customData: Float32Array | undefined;
    }
  >();
  private readonly pendingCpuPayloads = new Set<number>();
  private readonly gpuVertexOverrides = new Map<number, KernelResourceKey>();
  private readonly mirroredEntities = new Set<number>();
  // Read only the last submitted pose while building every view or retry.
  // The other bank owns the current draw matrices until the receipt is settled.
  private velocityPrev = new Map<number, Float32Array>();
  private velocityPrepared = new Map<number, Float32Array>();
  private velocityPending = false;
  getEffectiveMeshKey(eNum: number, meshKey: number): KernelResourceKey {
    return this.gpuVertexOverrides.get(eNum) ?? meshKey;
  }
  get hasInstancedBatches(): boolean {
    return this.partitioner.size > 0;
  }
  get hasPendingInstances(): boolean {
    return this.pendingInstances.size > 0 || this.pendingCpuPayloads.size > 0;
  }
  get trackedEntityCount(): number {
    return this.trackedSubmeshes.size;
  }
  get lastLodStats(): KernelLodStats {
    return this.lodTracker.statsFor(this.trackedSubmeshes.size);
  }
  setGpuVertexOverride(eNum: number, key: KernelResourceKey | undefined): void {
    if (key === undefined) this.gpuVertexOverrides.delete(eNum);
    else this.gpuVertexOverrides.set(eNum, key);
  }
  hasExternalGpuVertexOverride(eNum: number): boolean {
    const cur = this.gpuVertexOverrides.get(eNum);
    return typeof cur === 'string' && !cur.startsWith('ecs.deform:');
  }
  collectMirrorFlippedEntities(
    getWorldMatrix: (eNum: number) => ArrayLike<number> | undefined,
    isNonSurface: (eNum: number) => boolean,
    changed: Iterable<number> = this.trackedSubmeshes.keys(),
  ): number[] {
    const flipped: number[] = [];
    for (const eNum of changed) {
      if (!this.isTracked(eNum) || isNonSurface(eNum)) continue;
      const m = getWorldMatrix(eNum);
      if (!m) continue;
      if (isMirroredWorldMatrix(m) !== this.mirroredEntities.has(eNum)) flipped.push(eNum);
    }
    return flipped;
  }
  finishVelocity(submitted: boolean): void {
    if (!this.velocityPending) return;
    this.velocityPending = false;
    if (submitted) {
      const previous = this.velocityPrev;
      this.velocityPrev = this.velocityPrepared;
      this.velocityPrepared = previous;
    }
  }
  resetVelocityHistory(): void {
    this.velocityPending = false;
    this.velocityPrev.clear();
    this.velocityPrepared.clear();
  }
  isTracked(eNum: number): boolean {
    return this.trackedSubmeshes.has(eNum);
  }
  entityNumOfRow(rowId: number): number | undefined {
    return this.rowIds.entityOf(rowId);
  }
  isPrimaryRow(rowId: number): boolean {
    return this.rowIds.isPrimary(rowId);
  }
  flushRetiredRows(): void {
    this.rowIds.flushRetired();
  }
  resolveMemberEntityId(eNum: number, drawItemIndex = 0, instanceOrdinal = 0): number | undefined {
    const subs = this.trackedSubmeshes.get(eNum);
    if (subs === undefined || subs <= 0) return undefined;
    const subIdx = Math.max(0, Math.min(subs - 1, drawItemIndex));
    const chunks = this.trackedChunks.get(eNum);
    if (chunks === undefined || chunks <= 1) {
      return this.rowIds.get(eNum, subIdx, 0);
    }
    const plan = this.partitioner.get(eNum);
    if (!plan) {
      return this.rowIds.get(eNum, subIdx, Math.max(0, Math.min(chunks - 1, instanceOrdinal)));
    }
    let acc = 0;
    for (let c = 0; c < plan.chunkCount; c++) {
      const cnt = plan.chunks[c]?.count ?? 0;
      if (instanceOrdinal < acc + cnt) return this.rowIds.get(eNum, subIdx, c);
      acc += cnt;
    }
    return this.rowIds.get(eNum, subIdx, 0);
  }
  isInstancedLodEntity(eNum: number): boolean {
    return (
      this.lodTracker.isInstancedEntity(eNum) ||
      (this.trackedChunks.has(eNum) && this.partitioner.get(eNum) === undefined)
    );
  }
  hasInstanceRows(eNum: number): boolean {
    return this.trackedChunks.has(eNum) || this.lodTracker.isInstancedEntity(eNum);
  }
  private resolveChunks(
    input: KernelBridgeEntityEmitInput,
    effMeshKey: number,
    hasSkin: boolean,
  ): [number, boolean, Float32Array | undefined] {
    const { eNum, instanceTransforms, lightingChannels, tint } = input;
    // An empty stream has no draw. Removing the component restores the holder mesh.
    if (instanceTransforms && !hasSkin) {
      const nInst = Math.floor(instanceTransforms.length / 16);
      const rawNumCustom = Math.max(0, Math.trunc(input.instanceNumCustomDataFloats ?? 0));
      const numCustom =
        rawNumCustom > 0 &&
        input.instanceCustomData !== undefined &&
        input.instanceCustomData.length >= nInst * rawNumCustom
          ? rawNumCustom
          : 0;
      if (
        input.requiresInstanceRows ||
        !input.supportsScene4Bgl ||
        nInst <= 32 ||
        requiresCpuExpandedInstances(instanceTransforms, nInst, lightingChannels, tint)
      ) {
        if (this.partitioner.get(eNum) !== undefined) {
          this.partitioner.delete(eNum);
          this.pendingInstances.add(eNum);
        }
        if (nInst > 0) {
          const randoms = new Float32Array(nInst);
          fillUe59InstanceRandoms(randoms, nInst, input.instanceRandomSeed, eNum);
          this.cpuInstancePayloads.set(eNum, {
            count: nInst,
            randoms,
            numCustomDataFloats: numCustom,
            customData: numCustom > 0 ? input.instanceCustomData : undefined,
          });
          this.pendingCpuPayloads.add(eNum);
        } else {
          this.cpuInstancePayloads.delete(eNum);
        }
        return [nInst, true, instanceTransforms];
      }
      this.cpuInstancePayloads.delete(eNum);
      this.pendingCpuPayloads.delete(eNum);
      const plan = this.partitioner.update(
        eNum,
        instanceTransforms,
        input.getMeshLocalAabb(effMeshKey),
        {
          colors: input.instanceColors,
          numCustomDataFloats: numCustom,
          customData: input.instanceCustomData,
          randomSeed: input.instanceRandomSeed,
        },
      );
      this.pendingInstances.add(eNum);
      return [Math.max(1, plan.chunkCount), true, undefined];
    }
    this.cpuInstancePayloads.delete(eNum);
    this.pendingCpuPayloads.delete(eNum);
    if (this.trackedChunks.has(eNum)) {
      this.trackedChunks.delete(eNum);
      this.partitioner.delete(eNum);
      this.pendingInstances.add(eNum);
    }
    return [1, input.hasInstancesComponent, undefined];
  }

  emitEntity(input: KernelBridgeEntityEmitInput): void {
    const { eNum, meshKey, skin, removed, onReleaseRow } = input;
    if (input.mirrored) this.mirroredEntities.add(eNum);
    else this.mirroredEntities.delete(eNum);
    const hasGpuOverride = this.gpuVertexOverrides.has(eNum);
    const effMesh = this.gpuVertexOverrides.get(eNum) ?? meshKey;
    const prevSubs = this.trackedSubmeshes.get(eNum) ?? 0;
    const tracked = this.trackedChunks.get(eNum);
    const prevChunks = tracked ?? 1;
    this.trackedLayerMasks.set(eNum, input.renderLayers >>> 0 || 1);
    if (!hasGpuOverride && input.hasLodChain) {
      if (!this.lodTracker.hasEntity(eNum)) {
        this.partitioner.releaseRows(eNum, prevSubs, prevChunks, 0, 0, removed, onReleaseRow);
      }
      this.trackedChunks.delete(eNum);
      this.partitioner.delete(eNum);
      this.pendingInstances.delete(eNum);
      const emitted = this.lodTracker.upsertEntity(input, removed, onReleaseRow);
      this.trackedSubmeshes.set(eNum, emitted);
      return;
    }
    this.lodTracker.removeEntity(eNum, removed, onReleaseRow);
    const hasSkin = skin.skinSlot > 0 || skin.skinKey !== undefined;
    const wasBatched = tracked !== undefined && this.partitioner.get(eNum) !== undefined;
    const [nextChunks, hasInst, cpuInst] = this.resolveChunks(input, Number(effMesh), hasSkin);
    const retireBatches = wasBatched && !this.partitioner.get(eNum);
    if (retireBatches) {
      // Batch rows own aggregate bounds and a retained matrix stream. Even chunk
      // zero cannot be reused as a single member with the same mesh/material.
      this.partitioner.releaseRows(eNum, prevSubs, prevChunks, 0, 0, removed, onReleaseRow);
      this.pendingInstances.delete(eNum);
    }
    const emitted = appendBridgeSubmeshUpserts({
      rowIds: this.rowIds,
      eNum,
      effMesh,
      matKeys: input.matKeys,
      worldMatrix: input.worldMatrix,
      cpuInst,
      nextChunks,
      skin,
      castShadow: input.castShadow,
      slotCastsShadow: input.slotCastsShadow,
      receiveShadow: input.receiveShadow,
      frustumCulled: input.frustumCulled,
      rayTracingFarField: input.rayTracingFarField,
      hasGpuOverride,
      renderLayers: input.renderLayers,
      lightingChannels: input.lightingChannels,
      tint: input.tint,
      instanceColors: input.instanceColors,
      layerValue: input.layerValue,
      baseMirrored: input.mirrored,
      nonSurface: input.nonSurface,
      resolveMirroredMatKeys: input.resolveMirroredMatKeys,
      resolveSubmeshMeshKey: input.resolveSubmeshMeshKey,
      resolveExtraPassMatKeys: input.resolveExtraPassMatKeys,
      upserts: input.upserts,
    });
    if (!retireBatches)
      this.partitioner.releaseRows(
        eNum,
        prevSubs,
        prevChunks,
        emitted,
        emitted > 0 ? nextChunks : 0,
        removed,
        onReleaseRow,
      );
    this.trackedSubmeshes.set(eNum, emitted);
    if (nextChunks > 1 || hasInst) this.trackedChunks.set(eNum, nextChunks);
  }

  handleInstanceUpdate(
    eNum: number,
    meshHandle: number | undefined,
    transforms: Float32Array,
    getMeshLocalAabb: (effKey: number) => Float32Array | undefined,
    payload?: SpatialInstancePayloadInput,
  ): boolean {
    if (!this.trackedSubmeshes.has(eNum)) return false;
    if (
      transforms.length <= 32 * 16 ||
      this.lodTracker.hasEntity(eNum) ||
      this.partitioner.get(eNum) === undefined
    )
      return true;
    const effKey =
      meshHandle !== undefined ? Number(this.gpuVertexOverrides.get(eNum) ?? meshHandle) : 0;
    const plan = this.partitioner.update(
      eNum,
      transforms,
      effKey > 0 ? getMeshLocalAabb(effKey) : undefined,
      payload,
    );
    if (Math.max(1, plan.chunkCount) !== (this.trackedChunks.get(eNum) ?? 1)) return true;
    this.pendingInstances.add(eNum);
    return false;
  }

  flushInstances(
    source: Parameters<SpatialInstancePartitioner['flushToDelta']>[0],
    writer: SceneDeltaWriter,
  ): void {
    this.partitioner.flushToDelta(source, this.pendingInstances, this.trackedSubmeshes, writer);
    this.pendingInstances.clear();
    if (this.pendingCpuPayloads.size > 0) {
      const entries: SceneObjectInstancePayloadInput[] = [];
      for (const eNum of this.pendingCpuPayloads) {
        const subs = this.trackedSubmeshes.get(eNum) ?? 0;
        const payload = this.cpuInstancePayloads.get(eNum);
        if (subs <= 0 || !payload || payload.count <= 0) continue;
        const stride = payload.numCustomDataFloats;
        const custom = payload.customData;
        for (let c = 0; c < payload.count; c++) {
          const randomId = payload.randoms[c] ?? 0;
          const slice =
            stride > 0 && custom !== undefined
              ? custom.subarray(c * stride, (c + 1) * stride)
              : undefined;
          for (let s = 0; s < subs; s++) {
            const rid = this.rowIds.get(eNum, s, c);
            const objId = rid !== undefined ? (source.getObjectId(rid) ?? 0) : 0;
            if (objId > 0) {
              entries.push({
                objectId: objId as RenderObjectId,
                randomId,
                ...(slice !== undefined ? { customData: slice } : {}),
              });
            }
          }
        }
      }
      if (entries.length > 0 && typeof writer.setInstancePayloads === 'function') {
        writer.setInstancePayloads(entries);
      }
      this.pendingCpuPayloads.clear();
    }
  }

  clearEntity(eNum: number, removed: number[], onReleaseRow: (rid: number) => void): void {
    const subs = this.trackedSubmeshes.get(eNum) ?? 0;
    const chunks = this.trackedChunks.get(eNum) ?? 1;
    this.partitioner.releaseRows(eNum, subs, chunks, 0, 0, removed, onReleaseRow);
    this.lodTracker.removeEntity(eNum, removed, onReleaseRow);
    this.velocityPrev.delete(eNum);
    this.velocityPrepared.delete(eNum);
    this.trackedSubmeshes.delete(eNum);
    this.trackedChunks.delete(eNum);
    this.trackedLayerMasks.delete(eNum);
    this.mirroredEntities.delete(eNum);
    this.partitioner.delete(eNum);
    this.pendingInstances.delete(eNum);
    this.cpuInstancePayloads.delete(eNum);
    this.pendingCpuPayloads.delete(eNum);
  }

  collectVelocityDraws<TEntry extends { readonly meshHandle: number }>(
    entities: Iterable<[number, TEntry]>,
    getSlotMatrix: (eNum: number) => Float32Array | undefined,
    scopeKey: (k: KernelResourceKey) => KernelResourceKey,
    getMeshRec: Parameters<typeof buildVelocityDrawsFromGlobalSlabs>[5],
    skinCtx: VelocitySkinDrawContext | undefined,
    resolveCustomSurface?: (
      eNum: number,
      entry: TEntry,
      mode: 'rigid' | 'skinned',
    ) => import('./skin-palette-manager.js').VelocityCustomSurfaceResolution | undefined,
    resolveObjectId?: (eNum: number, entry: TEntry) => number | undefined,
    extra?: import('./skin-palette-manager.js').VelocityEntityExtraContext<TEntry>,
    resolveInstances?: (
      entity: number,
      base: SceneVelocityDrawItem,
    ) => VelocityInstances | undefined,
  ): SceneVelocityDrawItem[] {
    this.velocityPending = false;
    const draws = buildVelocityDrawsFromGlobalSlabs(
      entities,
      (eNum) => (this.trackedSubmeshes.get(eNum) ?? 0) > 0,
      getSlotMatrix,
      (eNum) => this.gpuVertexOverrides.get(eNum) ?? this.lodTracker.getPrimaryMeshKey(eNum),
      scopeKey,
      getMeshRec,
      this.velocityPrev,
      skinCtx,
      (eNum) => this.trackedLayerMasks.get(eNum),
      resolveCustomSurface,
      resolveObjectId,
      extra,
      this.trackedChunks.size > 0 && resolveInstances
        ? (entity, base) =>
            this.trackedChunks.has(entity) ? resolveInstances(entity, base) : undefined
        : undefined,
      this.velocityPrepared,
    );
    this.velocityPending = true;
    return draws;
  }

  clear(): void {
    this.resetVelocityHistory();
    this.rowIds.clear();
    this.trackedSubmeshes.clear();
    this.trackedChunks.clear();
    this.trackedLayerMasks.clear();
    this.mirroredEntities.clear();
    this.lodTracker.clear();
    this.partitioner.clear();
    this.pendingInstances.clear();
    this.cpuInstancePayloads.clear();
    this.pendingCpuPayloads.clear();
  }
}
