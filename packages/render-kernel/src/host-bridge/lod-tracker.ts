import type {
  KernelResourceKey,
  KernelStandardRenderObjectInput,
} from '@forgeax/engine-shader/kernel-frame';
import { kernelMat4Multiply } from '../core-index.js';
import type { RenderObjectId } from '../handles.js';
import type { SceneVelocityDrawItem } from '../pipeline/features/scene-velocity-feature.js';
import type { SceneDeltaWriter, SceneObjectInstancePayloadInput } from '../scene-delta.js';
import {
  appendBridgeSubmeshUpserts,
  fillInstanceRandoms,
  isMirroredWorldMatrix,
  type KernelObjectTint,
  KernelRowIdAllocator,
  kernelObjectTint,
  resolveObjectLightingChannels,
  SpatialInstancePartitioner,
  type SpatialInstancePayloadInput,
} from './scene-helpers.js';
import { SceneVelocityData } from './scene-velocity-data.js';
import {
  buildVelocityDrawsFromGlobalSlabs,
  type KernelResolvedSkin,
  SKIN_ID_MAT4,
  type VelocityCollectionOptions,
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

/** `RayTracingMinLOD` helper: picks the requested LOD level (or finest ready fallback). */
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
      // Decoupled RT/Surface Cache proxy row (StaticMeshSceneProxy / SkeletalRenderGPUSkin):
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
          ...(!rec.skin.useEntityWorld ? { shadowBoundsMatrix: rowWorld.slice() } : {}),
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
          ...(!rec.skin.useEntityWorld ? { shadowBoundsMatrix: rowWorld.slice() } : {}),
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
  readonly getMeshLocalAabb?: ((effMeshKey: number) => Float32Array | undefined) | undefined;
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
interface CpuInstanceUpdateSource {
  readonly supportsScene4Bgl?: boolean | undefined;
  getObjectId?(entityId: number): number | undefined;
  updateRowTint?(
    objectId: number,
    r: number,
    g: number,
    b: number,
    a: number,
    writer: SceneDeltaWriter,
  ): boolean;
}

interface CpuInstanceMeta {
  readonly count: number;
  readonly baseTint: KernelObjectTint | undefined;
  readonly nonSurface: boolean;
  readonly holderWorld: Float32Array;
  readonly holderIdentity: boolean;
  readonly instMirrored: Uint8Array;
  readonly rowWorlds: Float32Array;
  readonly instanceTransformsDirty: Uint8Array;
  readonly instanceColorsDirty: Uint8Array;
  colors: Float32Array | undefined;
  numCustomDataFloats: number;
  randomSeed: number | undefined;
  transformsDirty: boolean;
  colorsDirty: boolean;
}

function cloneOwnedCustomData(
  customData: Float32Array | undefined,
  nInst: number,
  numCustom: number,
): Float32Array | undefined {
  if (numCustom <= 0 || customData === undefined) return undefined;
  return Float32Array.from(customData.subarray(0, nInst * numCustom));
}

function float32PrefixDiffers(
  prev: Float32Array | undefined,
  next: Float32Array | undefined,
  len: number,
): boolean {
  if (prev === undefined || next === undefined) return prev !== next;
  if (prev.length < len || next.length < len) return true;
  for (let i = 0; i < len; i++) {
    if (prev[i] !== next[i]) return true;
  }
  return false;
}

function writeCpuRowTintRgba(
  baseTint: KernelObjectTint | undefined,
  colors: Float32Array | undefined,
  index: number,
  out: Float32Array,
): void {
  if (colors !== undefined) {
    const co = index * 3;
    const cr = colors[co] as number;
    const cg = colors[co + 1] as number;
    const cb = colors[co + 2] as number;
    if (baseTint !== undefined) {
      out[0] = baseTint[0] * cr;
      out[1] = baseTint[1] * cg;
      out[2] = baseTint[2] * cb;
      out[3] = baseTint[3];
      return;
    }
    out[0] = cr;
    out[1] = cg;
    out[2] = cb;
    out[3] = 1;
    return;
  }
  if (baseTint !== undefined) {
    out[0] = baseTint[0];
    out[1] = baseTint[1];
    out[2] = baseTint[2];
    out[3] = baseTint[3];
    return;
  }
  out[0] = 0;
  out[1] = 0;
  out[2] = 0;
  out[3] = 0;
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
  private readonly cpuInstanceMeta = new Map<number, CpuInstanceMeta>();
  private readonly pendingCpuTransforms = new Set<number>();
  private readonly pendingCpuColors = new Set<number>();
  private cpuTransformIds: number[] = [];
  private cpuTransformMats = new Float32Array(64 * 16);
  private cpuNextWorldsScratch = new Float32Array(64 * 16);
  private readonly cpuTransformRowScratch = new Float32Array(16);
  private readonly cpuTintScratch = new Float32Array(4);
  private readonly gpuVertexOverrides = new Map<number, KernelResourceKey>();
  private readonly mirroredEntities = new Set<number>();
  // Single scene-level source of truth for per-entity velocity transform history (FSceneVelocityData).
  readonly velocityData = new SceneVelocityData();
  getEffectiveMeshKey(eNum: number, meshKey: number): KernelResourceKey {
    return this.gpuVertexOverrides.get(eNum) ?? meshKey;
  }
  get hasInstancedBatches(): boolean {
    return this.partitioner.size > 0;
  }
  get hasPendingInstances(): boolean {
    return (
      this.pendingInstances.size > 0 ||
      this.pendingCpuTransforms.size > 0 ||
      this.pendingCpuColors.size > 0 ||
      this.pendingCpuPayloads.size > 0
    );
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
  /** Exactly one unbatched, non-LOD row with the same material winding. */
  rigidTransformRow(eNum: number, mirrored: boolean): number | undefined {
    if (
      this.trackedSubmeshes.get(eNum) !== 1 ||
      this.trackedChunks.has(eNum) ||
      this.gpuVertexOverrides.has(eNum) ||
      this.lodTracker.hasEntity(eNum) ||
      this.mirroredEntities.has(eNum) !== mirrored
    )
      return undefined;
    return this.rowIds.get(eNum, 0);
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
    this.velocityData.commitFrame(submitted);
  }
  resetVelocityHistory(): void {
    this.velocityData.resetHistory();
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
          fillInstanceRandoms(randoms, nInst, input.instanceRandomSeed, eNum);
          this.cpuInstancePayloads.set(eNum, {
            count: nInst,
            randoms,
            numCustomDataFloats: numCustom,
            customData: cloneOwnedCustomData(input.instanceCustomData, nInst, numCustom),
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
        input.getMeshLocalAabb?.(effMeshKey),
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

  private clearNonInstancedChunks(eNum: number): void {
    if (this.cpuInstancePayloads.size > 0) this.cpuInstancePayloads.delete(eNum);
    if (this.pendingCpuPayloads.size > 0) this.pendingCpuPayloads.delete(eNum);
    if (this.trackedChunks.has(eNum)) {
      this.trackedChunks.delete(eNum);
      this.partitioner.delete(eNum);
      this.pendingInstances.add(eNum);
    }
  }

  private emitLodEntity(
    input: KernelBridgeEntityEmitInput,
    prevSubs: number,
    prevChunks: number,
  ): void {
    const { eNum, removed, onReleaseRow } = input;
    if (!this.lodTracker.hasEntity(eNum)) {
      this.partitioner.releaseRows(eNum, prevSubs, prevChunks, 0, 0, removed, onReleaseRow);
    }
    this.trackedChunks.delete(eNum);
    this.partitioner.delete(eNum);
    this.pendingInstances.delete(eNum);
    this.trackedSubmeshes.set(eNum, this.lodTracker.upsertEntity(input, removed, onReleaseRow));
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
      this.emitLodEntity(input, prevSubs, prevChunks);
      return;
    }
    this.lodTracker.removeEntity(eNum, removed, onReleaseRow);
    const hasSkin = skin.skinSlot > 0 || skin.skinKey !== undefined;
    const wasBatched = tracked !== undefined && this.partitioner.get(eNum) !== undefined;
    let nextChunks = 1;
    let hasInst = input.hasInstancesComponent;
    let cpuInst: Float32Array | undefined;
    if (input.instanceTransforms && !hasSkin) {
      const resolved = this.resolveChunks(input, Number(effMesh), hasSkin);
      nextChunks = resolved[0];
      hasInst = resolved[1];
      cpuInst = resolved[2];
    } else {
      this.clearNonInstancedChunks(eNum);
    }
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
    this.recordCpuInstanceMeta(eNum, input, cpuInst, emitted, nextChunks);
  }

  private recordCpuInstanceMeta(
    eNum: number,
    input: KernelBridgeEntityEmitInput,
    cpuInst: Float32Array | undefined,
    emitted: number,
    nextChunks: number,
  ): void {
    this.pendingCpuTransforms.delete(eNum);
    this.pendingCpuColors.delete(eNum);
    if (cpuInst === undefined || emitted <= 0 || nextChunks <= 0) {
      this.cpuInstanceMeta.delete(eNum);
      return;
    }
    const holderIdentity = isIdentityMat4(input.worldMatrix);
    const rowWorlds = new Float32Array(nextChunks * 16);
    const instMirrored = new Uint8Array(nextChunks);
    const nonSurface = Boolean(input.nonSurface);
    if (holderIdentity) {
      rowWorlds.set(cpuInst.subarray(0, nextChunks * 16));
    } else {
      for (let c = 0; c < nextChunks; c++) {
        kernelMat4Multiply(
          input.worldMatrix,
          cpuInst.subarray(c * 16, c * 16 + 16),
          rowWorlds.subarray(c * 16, c * 16 + 16),
        );
      }
    }
    if (!nonSurface) {
      for (let c = 0; c < nextChunks; c++) {
        instMirrored[c] = isMirroredWorldMatrix(rowWorlds, c * 16) ? 1 : 0;
      }
    }
    const instColors =
      input.instanceColors !== undefined && input.instanceColors.length >= nextChunks * 3
        ? Float32Array.from(input.instanceColors.subarray(0, nextChunks * 3))
        : undefined;
    const rawNumCustom = Math.max(0, Math.trunc(input.instanceNumCustomDataFloats ?? 0));
    const numCustom =
      rawNumCustom > 0 &&
      input.instanceCustomData !== undefined &&
      input.instanceCustomData.length >= nextChunks * rawNumCustom
        ? rawNumCustom
        : 0;
    this.cpuInstanceMeta.set(eNum, {
      count: nextChunks,
      baseTint: kernelObjectTint(input.tint),
      nonSurface,
      holderWorld: Float32Array.from(input.worldMatrix.subarray(0, 16)),
      holderIdentity,
      instMirrored,
      rowWorlds,
      instanceTransformsDirty: new Uint8Array(nextChunks),
      instanceColorsDirty: new Uint8Array(nextChunks),
      colors: instColors,
      numCustomDataFloats: numCustom,
      randomSeed: input.instanceRandomSeed,
      transformsDirty: false,
      colorsDirty: false,
    });
  }

  private allCpuRowsRegistered(
    eNum: number,
    subs: number,
    nInst: number,
    getObjectId: (entityId: number) => number | undefined,
  ): boolean {
    for (let c = 0; c < nInst; c++) {
      for (let s = 0; s < subs; s++) {
        const rid = this.rowIds.get(eNum, s, c);
        if (rid === undefined || (getObjectId(rid) ?? 0) <= 0) return false;
      }
    }
    return true;
  }

  private stageCpuWorldsAndCheckHandedness(
    meta: CpuInstanceMeta,
    transforms: Float32Array,
    nInst: number,
  ): boolean {
    const needed = nInst * 16;
    if (this.cpuNextWorldsScratch.length < needed) {
      this.cpuNextWorldsScratch = new Float32Array(needed);
    }
    const nextWorlds = this.cpuNextWorldsScratch;
    if (meta.holderIdentity) {
      nextWorlds.set(transforms.subarray(0, needed));
    } else {
      for (let c = 0; c < nInst; c++) {
        kernelMat4Multiply(
          meta.holderWorld,
          transforms.subarray(c * 16, c * 16 + 16),
          nextWorlds.subarray(c * 16, c * 16 + 16),
        );
      }
    }
    if (!meta.nonSurface) {
      for (let c = 0; c < nInst; c++) {
        const mirrored = isMirroredWorldMatrix(nextWorlds, c * 16) ? 1 : 0;
        if (mirrored !== meta.instMirrored[c]) return false;
      }
    }
    return true;
  }

  private commitCpuTransformDelta(eNum: number, meta: CpuInstanceMeta, nInst: number): void {
    const nextWorlds = this.cpuNextWorldsScratch;
    const rowWorlds = meta.rowWorlds;
    let anyChanged = false;
    for (let c = 0; c < nInst; c++) {
      const base = c * 16;
      let changed = false;
      for (let k = 0; k < 16; k++) {
        if (rowWorlds[base + k] !== nextWorlds[base + k]) {
          changed = true;
          break;
        }
      }
      if (!changed) continue;
      for (let k = 0; k < 16; k++) rowWorlds[base + k] = nextWorlds[base + k] as number;
      meta.instanceTransformsDirty[c] = 1;
      anyChanged = true;
    }
    if (anyChanged) {
      meta.transformsDirty = true;
      this.pendingCpuTransforms.add(eNum);
    }
  }

  private commitCpuColorDelta(
    eNum: number,
    meta: CpuInstanceMeta,
    nextColors: Float32Array | undefined,
    nInst: number,
  ): void {
    if (nextColors === undefined) {
      if (meta.colors === undefined) return;
      meta.colors = undefined;
      meta.instanceColorsDirty.fill(1);
      meta.colorsDirty = true;
      this.pendingCpuColors.add(eNum);
      return;
    }
    if (meta.colors === undefined) {
      meta.colors = Float32Array.from(nextColors.subarray(0, nInst * 3));
      meta.instanceColorsDirty.fill(1);
      meta.colorsDirty = true;
      this.pendingCpuColors.add(eNum);
      return;
    }
    let anyChanged = false;
    for (let c = 0; c < nInst; c++) {
      const co = c * 3;
      const r = nextColors[co] as number;
      const g = nextColors[co + 1] as number;
      const b = nextColors[co + 2] as number;
      if (meta.colors[co] === r && meta.colors[co + 1] === g && meta.colors[co + 2] === b) continue;
      meta.colors[co] = r;
      meta.colors[co + 1] = g;
      meta.colors[co + 2] = b;
      meta.instanceColorsDirty[c] = 1;
      anyChanged = true;
    }
    if (anyChanged) {
      meta.colorsDirty = true;
      this.pendingCpuColors.add(eNum);
    }
  }

  private commitCpuCustomPayloadDelta(
    eNum: number,
    meta: CpuInstanceMeta,
    payload: SpatialInstancePayloadInput | undefined,
    nInst: number,
  ): void {
    const rawNumCustom = Math.max(0, Math.trunc(payload?.numCustomDataFloats ?? 0));
    const numCustom =
      rawNumCustom > 0 &&
      payload?.customData !== undefined &&
      payload.customData.length >= nInst * rawNumCustom
        ? rawNumCustom
        : 0;
    if (numCustom !== meta.numCustomDataFloats || payload?.randomSeed !== meta.randomSeed) {
      const randoms = new Float32Array(nInst);
      fillInstanceRandoms(randoms, nInst, payload?.randomSeed, eNum);
      this.cpuInstancePayloads.set(eNum, {
        count: nInst,
        randoms,
        numCustomDataFloats: numCustom,
        customData: cloneOwnedCustomData(payload?.customData, nInst, numCustom),
      });
      this.pendingCpuPayloads.add(eNum);
      meta.numCustomDataFloats = numCustom;
      meta.randomSeed = payload?.randomSeed;
      return;
    }
    if (numCustom <= 0) return;
    const existing = this.cpuInstancePayloads.get(eNum);
    if (
      existing === undefined ||
      !float32PrefixDiffers(existing.customData, payload?.customData, nInst * numCustom)
    ) {
      return;
    }
    this.cpuInstancePayloads.set(eNum, {
      count: existing.count,
      randoms: existing.randoms,
      numCustomDataFloats: numCustom,
      customData: cloneOwnedCustomData(payload?.customData, nInst, numCustom),
    });
    this.pendingCpuPayloads.add(eNum);
  }

  private tryFastUpdateCpuInstances(
    eNum: number,
    transforms: Float32Array,
    payload: SpatialInstancePayloadInput | undefined,
    source: CpuInstanceUpdateSource | undefined,
  ): boolean {
    if (
      source === undefined ||
      source.supportsScene4Bgl !== true ||
      typeof source.getObjectId !== 'function' ||
      typeof source.updateRowTint !== 'function'
    ) {
      return false;
    }
    const meta = this.cpuInstanceMeta.get(eNum);
    const subs = this.trackedSubmeshes.get(eNum) ?? 0;
    const nInst = Math.floor(transforms.length / 16);
    if (
      meta === undefined ||
      subs <= 0 ||
      nInst <= 0 ||
      nInst !== meta.count ||
      nInst !== (this.trackedChunks.get(eNum) ?? 0)
    ) {
      return false;
    }
    if (!this.allCpuRowsRegistered(eNum, subs, nInst, source.getObjectId.bind(source))) {
      return false;
    }
    if (!this.stageCpuWorldsAndCheckHandedness(meta, transforms, nInst)) {
      return false;
    }
    // FISMInstanceUpdateChangeSet semantics: update TransformDelta, ColorDelta, and
    // CustomDataDelta independently without marking transforms dirty on color/custom-only edits.
    this.commitCpuTransformDelta(eNum, meta, nInst);
    const nextColors =
      payload?.colors !== undefined && payload.colors.length >= nInst * 3
        ? payload.colors
        : undefined;
    this.commitCpuColorDelta(eNum, meta, nextColors, nInst);
    this.commitCpuCustomPayloadDelta(eNum, meta, payload, nInst);
    return true;
  }

  handleInstanceUpdate(
    eNum: number,
    meshHandle: number | undefined,
    transforms: Float32Array,
    getMeshLocalAabb: (effKey: number) => Float32Array | undefined,
    payload?: SpatialInstancePayloadInput,
    source?: CpuInstanceUpdateSource,
  ): boolean {
    if (!this.trackedSubmeshes.has(eNum)) return false;
    if (!this.lodTracker.hasEntity(eNum) && this.partitioner.get(eNum) === undefined) {
      return !this.tryFastUpdateCpuInstances(eNum, transforms, payload, source);
    }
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

  private appendCpuTransformRow(objId: number, rowMat: Float32Array): void {
    const dstIdx = this.cpuTransformIds.length;
    if ((dstIdx + 1) * 16 > this.cpuTransformMats.length) {
      const grown = new Float32Array(this.cpuTransformMats.length * 2);
      grown.set(this.cpuTransformMats);
      this.cpuTransformMats = grown;
    }
    this.cpuTransformIds.push(objId);
    this.cpuTransformMats.set(rowMat, dstIdx * 16);
  }

  private flushCpuTransformDeltas(
    source: Parameters<SpatialInstancePartitioner['flushToDelta']>[0] & {
      mirrorObjectWorld?(
        objectId: number,
        matrix: ArrayLike<number>,
        writer?: SceneDeltaWriter,
      ): void;
    },
    writer: SceneDeltaWriter,
    pvtX: number,
    pvtY: number,
    pvtZ: number,
  ): number {
    if (this.pendingCpuTransforms.size === 0) return 0;
    const ids = this.cpuTransformIds;
    ids.length = 0;
    const rowMat = this.cpuTransformRowScratch;
    for (const eNum of this.pendingCpuTransforms) {
      const meta = this.cpuInstanceMeta.get(eNum);
      const subs = this.trackedSubmeshes.get(eNum) ?? 0;
      if (meta === undefined || subs <= 0 || !meta.transformsDirty) continue;
      for (let c = 0; c < meta.count; c++) {
        if (meta.instanceTransformsDirty[c] === 0) continue;
        const srcOff = c * 16;
        for (let k = 0; k < 16; k++) rowMat[k] = meta.rowWorlds[srcOff + k] as number;
        rowMat[12] = (rowMat[12] as number) + pvtX;
        rowMat[13] = (rowMat[13] as number) + pvtY;
        rowMat[14] = (rowMat[14] as number) + pvtZ;
        for (let s = 0; s < subs; s++) {
          const rid = this.rowIds.get(eNum, s, c);
          const objId = rid !== undefined ? (source.getObjectId(rid) ?? 0) : 0;
          if (objId <= 0) continue;
          this.appendCpuTransformRow(objId, rowMat);
          source.mirrorObjectWorld?.(objId, rowMat, writer);
        }
        meta.instanceTransformsDirty[c] = 0;
      }
      meta.transformsDirty = false;
    }
    let movedRows = 0;
    if (ids.length > 0 && typeof writer.setTransforms === 'function') {
      writer.setTransforms(ids, this.cpuTransformMats, ids.length);
      movedRows = ids.length;
    }
    this.pendingCpuTransforms.clear();
    return movedRows;
  }

  private flushCpuColorDeltas(
    source: Parameters<SpatialInstancePartitioner['flushToDelta']>[0] & {
      updateRowTint?(
        objectId: number,
        r: number,
        g: number,
        b: number,
        a: number,
        writer: SceneDeltaWriter,
      ): boolean;
    },
    writer: SceneDeltaWriter,
  ): void {
    if (this.pendingCpuColors.size === 0) return;
    if (typeof source.updateRowTint !== 'function') {
      this.pendingCpuColors.clear();
      return;
    }
    const tint = this.cpuTintScratch;
    for (const eNum of this.pendingCpuColors) {
      const meta = this.cpuInstanceMeta.get(eNum);
      const subs = this.trackedSubmeshes.get(eNum) ?? 0;
      if (meta === undefined || subs <= 0 || !meta.colorsDirty) continue;
      for (let c = 0; c < meta.count; c++) {
        if (meta.instanceColorsDirty[c] === 0) continue;
        writeCpuRowTintRgba(meta.baseTint, meta.colors, c, tint);
        for (let s = 0; s < subs; s++) {
          const rid = this.rowIds.get(eNum, s, c);
          const objId = rid !== undefined ? (source.getObjectId(rid) ?? 0) : 0;
          if (objId <= 0) continue;
          source.updateRowTint(
            objId,
            tint[0] as number,
            tint[1] as number,
            tint[2] as number,
            tint[3] as number,
            writer,
          );
        }
        meta.instanceColorsDirty[c] = 0;
      }
      meta.colorsDirty = false;
    }
    this.pendingCpuColors.clear();
  }

  private flushCpuPayloadDeltas(
    source: Parameters<SpatialInstancePartitioner['flushToDelta']>[0],
    writer: SceneDeltaWriter,
  ): void {
    if (this.pendingCpuPayloads.size === 0) return;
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

  flushInstances(
    source: Parameters<SpatialInstancePartitioner['flushToDelta']>[0] & {
      mirrorObjectWorld?(
        objectId: number,
        matrix: ArrayLike<number>,
        writer?: SceneDeltaWriter,
      ): void;
      updateRowTint?(
        objectId: number,
        r: number,
        g: number,
        b: number,
        a: number,
        writer: SceneDeltaWriter,
      ): boolean;
    },
    writer: SceneDeltaWriter,
    pvtX = 0,
    pvtY = 0,
    pvtZ = 0,
  ): number {
    this.partitioner.flushToDelta(source, this.pendingInstances, this.trackedSubmeshes, writer);
    this.pendingInstances.clear();
    const movedRows = this.flushCpuTransformDeltas(source, writer, pvtX, pvtY, pvtZ);
    this.flushCpuColorDeltas(source, writer);
    this.flushCpuPayloadDeltas(source, writer);
    return movedRows;
  }

  clearEntity(eNum: number, removed: number[], onReleaseRow: (rid: number) => void): void {
    const subs = this.trackedSubmeshes.get(eNum) ?? 0;
    const chunks = this.trackedChunks.get(eNum) ?? 1;
    this.partitioner.releaseRows(eNum, subs, chunks, 0, 0, removed, onReleaseRow);
    this.lodTracker.removeEntity(eNum, removed, onReleaseRow);
    this.velocityData.removeEntity(eNum);
    this.trackedSubmeshes.delete(eNum);
    this.trackedChunks.delete(eNum);
    this.trackedLayerMasks.delete(eNum);
    this.mirroredEntities.delete(eNum);
    this.partitioner.delete(eNum);
    this.pendingInstances.delete(eNum);
    this.cpuInstancePayloads.delete(eNum);
    this.pendingCpuPayloads.delete(eNum);
    this.cpuInstanceMeta.delete(eNum);
    this.pendingCpuTransforms.delete(eNum);
    this.pendingCpuColors.delete(eNum);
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
      settling?: boolean,
    ) => VelocityInstances | undefined,
    collectionOptions?: VelocityCollectionOptions,
  ): SceneVelocityDrawItem[] {
    return buildVelocityDrawsFromGlobalSlabs(
      entities,
      (eNum) => (this.trackedSubmeshes.get(eNum) ?? 0) > 0,
      getSlotMatrix,
      (eNum) => this.gpuVertexOverrides.get(eNum) ?? this.lodTracker.getPrimaryMeshKey(eNum),
      scopeKey,
      getMeshRec,
      this.velocityData,
      skinCtx,
      (eNum) => this.trackedLayerMasks.get(eNum),
      resolveCustomSurface,
      resolveObjectId,
      extra,
      this.trackedChunks.size > 0 && resolveInstances
        ? (entity, base, settling) =>
            this.trackedChunks.has(entity) ? resolveInstances(entity, base, settling) : undefined
        : undefined,
      undefined,
      collectionOptions,
    );
  }

  clear(): void {
    this.velocityData.clear();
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
    this.cpuInstanceMeta.clear();
    this.pendingCpuTransforms.clear();
    this.pendingCpuColors.clear();
  }
}
