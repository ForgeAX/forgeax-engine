// @forgeax/engine-render — Stateless Phase 1 Light Function Atlas allocator.
//
// Phase 1 policy (aligned with UE5 stateless full rebake):
// - Physical Atlas texture is reused across frames by `KernelIdLightFunctionAtlas`.
// - Slot table resets and deduplicates by `materialInstanceId` every frame
//   (entity-local video materials isolate per `(materialInstanceId, entityKey)`).
// - All `edgeSize * edgeSize` physical tiles (`0 .. edgeSize^2 - 1`) store active
//   materials; SSBO index `0` remains the reserved white/disabled sentinel.
// - Primary directional light gets highest priority (rank 0); local lights are
//   ranked by minimum squared Euclidean distance across active scene cameras.
// - Lights exceeding `edgeSize * edgeSize` unique slots (or on `<28` sampled-
//   texture capability degradation) fall back to CPU `disabledBrightness`.
// - Emits `LightFunctionAtlasFramePlan` so Phase 2 dirty-slot caching can extend
//   Prepare without changing Record, Pass, or WGSL shaders.

import {
  type LightFunctionAtlasSlotAssignment,
  type LightFunctionAtlasStatsData,
  lightFunctionAtlasBytesPerPixel,
  lightFunctionAtlasFormatFlags,
} from '../../components/light-function';
import { buildLightFunctionWorldToLight } from '../../record/light-function-atlas';
import type { LightRoster } from '../../render-system-extract';
import {
  type LightFunctionAtlasBakeSlot,
  type LightFunctionAtlasCandidate,
  type LightFunctionAtlasFramePlan,
  type LightFunctionAtlasLightRecord,
  LightFunctionAtlasLightType,
  type LightFunctionAtlasLightTypeCode,
  type LightFunctionAtlasPlanInput,
  type LightFunctionLightKind,
} from './types';

const DEG_TO_RAD = Math.PI / 180;

interface MutableSortEntry {
  index: number;
  rank: number;
  distSq: number;
}

interface MutableBakeSlot {
  slotIndex: number;
  gridX: number;
  gridY: number;
  originX: number;
  originY: number;
  slotResolution: 64 | 128 | 256;
  materialHandle: number;
  materialInstanceId: number;
  primaryEntityKey: number;
  materialGuid: string | undefined;
  bakeShaderKey: string | undefined;
}

interface MutableLightRecord {
  lfIndex: number;
  entityKey: number;
  slotIndex: number;
  lightType: LightFunctionAtlasLightTypeCode;
  uvMode: 0 | 1;
  fadeDistance: number;
  disabledBrightness: number;
  minU: number;
  minV: number;
  tanOuter: number;
  readonly worldToLight: Float32Array;
}

interface MutableSlotAssignment {
  slotIndex: number;
  gridX: number;
  gridY: number;
  materialHandle: number;
  materialInstanceId: number;
  materialGuid: string | undefined;
  lightCount: number;
  primaryLightKind: LightFunctionLightKind;
}

function lightTypeCodeOf(kind: LightFunctionLightKind): LightFunctionAtlasLightTypeCode {
  switch (kind) {
    case 'point':
      return LightFunctionAtlasLightType.POINT;
    case 'spot':
      return LightFunctionAtlasLightType.SPOT;
    case 'rect-area':
      return LightFunctionAtlasLightType.RECT;
    case 'directional':
      return LightFunctionAtlasLightType.DIRECTIONAL;
  }
}

function computeTanOuter(candidate: LightFunctionAtlasCandidate): number {
  if (candidate.kind === 'spot') {
    const cosOuter = candidate.cosOuter ?? 0.5;
    const clampedCos = Math.min(0.999999, Math.max(1e-4, cosOuter));
    const sinOuter = Math.sqrt(Math.max(0, 1 - clampedCos * clampedCos));
    return sinOuter / clampedCos;
  }
  if (candidate.kind === 'rect-area') {
    const deg = candidate.lightFunction.rectConeAngleDeg;
    if (deg > 0) {
      return Math.tan(Math.min(89, deg) * DEG_TO_RAD);
    }
    return 0;
  }
  return 0;
}

function compareSortEntries(a: MutableSortEntry, b: MutableSortEntry): number {
  if (a.rank !== b.rank) return a.rank - b.rank;
  if (a.distSq !== b.distSq) return a.distSq - b.distSq;
  return a.index - b.index;
}

function selectBakeShaderKey(
  format: LightFunctionAtlasStatsData['format'],
  bakeShaderKeys: LightFunctionAtlasCandidate['lightFunction']['bakeShaderKeys'],
): string | undefined {
  if (format === 'r8unorm') return bakeShaderKeys?.r8unorm;
  if (format === 'rgba8unorm') return bakeShaderKeys?.rgba8unorm;
  return bakeShaderKeys?.rgba16float;
}

function minDistanceSqToViews(
  position: ArrayLike<number> | undefined,
  cameraPosition: ArrayLike<number>,
  cameraPositions: readonly ArrayLike<number>[] | undefined,
): number {
  const px = position?.[0] ?? 0;
  const py = position?.[1] ?? 0;
  const pz = position?.[2] ?? 0;
  if (cameraPositions !== undefined && cameraPositions.length > 0) {
    let minDistSq = Number.POSITIVE_INFINITY;
    for (let v = 0; v < cameraPositions.length; v += 1) {
      const vp = cameraPositions[v];
      if (vp === undefined) continue;
      const dx = px - (vp[0] ?? 0);
      const dy = py - (vp[1] ?? 0);
      const dz = pz - (vp[2] ?? 0);
      const dSq = dx * dx + dy * dy + dz * dz;
      if (dSq < minDistSq) minDistSq = dSq;
    }
    return Number.isFinite(minDistSq) ? minDistSq : 0;
  }
  const dx = px - (cameraPosition[0] ?? 0);
  const dy = py - (cameraPosition[1] ?? 0);
  const dz = pz - (cameraPosition[2] ?? 0);
  return dx * dx + dy * dy + dz * dz;
}

/**
 * Per-renderer stateless Light Function Atlas slot allocator.
 *
 * Reuses internal entry/record pools across frames to keep steady-state
 * per-frame heap allocations at zero within established capacity.
 */
export class LightFunctionAtlasAllocator {
  private readonly sortPool: MutableSortEntry[] = [];
  private readonly activeSortEntries: MutableSortEntry[] = [];
  private readonly slotPool: MutableBakeSlot[] = [];
  private readonly activeSlots: MutableBakeSlot[] = [];
  private readonly recordPool: MutableLightRecord[] = [];
  private readonly activeRecords: MutableLightRecord[] = [];
  private readonly assignmentPool: MutableSlotAssignment[] = [];
  private readonly activeAssignments: MutableSlotAssignment[] = [];
  private readonly slotByMaterialKey = new Map<number, number>();
  private readonly entityVideoSlotsByMaterial = new Map<number, Map<number, number>>();
  private readonly assignmentIndexBySlot = new Map<number, number>();
  private readonly localLfIndexByEntity = new Map<number, number>();
  private readonly fallbackBrightnessByEntity = new Map<number, number>();
  private emittedDegradedDiagnostic = false;

  /** Reset one-shot diagnostic state (for example on device loss / recreation). */
  resetDiagnostics(): void {
    this.emittedDegradedDiagnostic = false;
  }

  planFrame(input: LightFunctionAtlasPlanInput): LightFunctionAtlasFramePlan {
    const { settings, extendedLightingAvailable, cameraPosition, cameraPositions, candidates } =
      input;
    const edgeSize = settings.edgeSize;
    const slotResolution = settings.slotResolution;
    const atlasResolution = edgeSize * slotResolution;
    const maxSlots = edgeSize * edgeSize;
    const format = settings.format;
    const formatFlags = lightFunctionAtlasFormatFlags(format);
    // Power-of-two atlases (up to 32768) have exact u16/65536 minUv encoding and use the
    // exact half-texel span; non-power-of-two edgeSizes deduct 2/65536 to offset ceil rounding.
    const isPowerOfTwoAtlas =
      atlasResolution > 0 && (atlasResolution & (atlasResolution - 1)) === 0;
    const uvScale = isPowerOfTwoAtlas
      ? (slotResolution - 1) / atlasResolution
      : Math.max(0, (slotResolution - 1) / atlasResolution - 2 / 65536);

    this.activeSortEntries.length = 0;
    this.activeSlots.length = 0;
    this.activeRecords.length = 0;
    this.activeAssignments.length = 0;
    this.slotByMaterialKey.clear();
    for (const byEntity of this.entityVideoSlotsByMaterial.values()) {
      byEntity.clear();
    }
    this.assignmentIndexBySlot.clear();
    this.localLfIndexByEntity.clear();
    this.fallbackBrightnessByEntity.clear();

    const activeLights = candidates.length;
    let primaryDirectionalLfIndex = 0;
    let primaryFallbackBrightness = 1;
    let deduplicatedCount = 0;
    let evictedCount = 0;
    let degraded = false;
    let emitDegradedDiagnostic = false;

    if (!settings.enabled || activeLights === 0) {
      const stats = this.buildStats({
        activeLights,
        uniqueSlots: 0,
        deduplicatedCount: 0,
        evictedCount: 0,
        degraded: false,
        enabled: settings.enabled,
        format,
        edgeSize,
        slotResolution,
        atlasResolution,
        maxSlots,
        hasPhysicalAtlas: false,
      });
      return {
        enabled: settings.enabled,
        degraded: false,
        emitDegradedDiagnostic: false,
        format,
        formatFlags,
        edgeSize,
        slotResolution,
        atlasResolution,
        uvScale,
        loadOp: 'clear',
        slotsToBake: this.activeSlots as readonly LightFunctionAtlasBakeSlot[],
        lightRecords: this.activeRecords as readonly LightFunctionAtlasLightRecord[],
        primaryDirectionalLfIndex: 0,
        localLfIndexByEntity: this.localLfIndexByEntity,
        fallbackBrightnessByEntity: this.fallbackBrightnessByEntity,
        primaryFallbackBrightness: 1,
        stats,
      };
    }

    // Capability gate (<28 sampled textures per stage): skip Atlas and attenuate
    // affected lights on CPU by `disabledBrightness` + emit one-shot diagnostic.
    if (!extendedLightingAvailable) {
      degraded = true;
      if (!this.emittedDegradedDiagnostic) {
        this.emittedDegradedDiagnostic = true;
        emitDegradedDiagnostic = true;
      }
      evictedCount = activeLights;
      for (let i = 0; i < activeLights; i += 1) {
        const candidate = candidates[i] as LightFunctionAtlasCandidate;
        const brightness = candidate.lightFunction.disabledBrightness;
        if (candidate.isPrimaryDirectional) {
          primaryFallbackBrightness = brightness;
        } else {
          this.fallbackBrightnessByEntity.set(candidate.entityKey, brightness);
        }
      }
      const stats = this.buildStats({
        activeLights,
        uniqueSlots: 0,
        deduplicatedCount: 0,
        evictedCount,
        degraded: true,
        enabled: true,
        format,
        edgeSize,
        slotResolution,
        atlasResolution,
        maxSlots,
        hasPhysicalAtlas: false,
      });
      return {
        enabled: true,
        degraded,
        emitDegradedDiagnostic,
        format,
        formatFlags,
        edgeSize,
        slotResolution,
        atlasResolution,
        uvScale,
        loadOp: 'clear',
        slotsToBake: this.activeSlots as readonly LightFunctionAtlasBakeSlot[],
        lightRecords: this.activeRecords as readonly LightFunctionAtlasLightRecord[],
        primaryDirectionalLfIndex: 0,
        localLfIndexByEntity: this.localLfIndexByEntity,
        fallbackBrightnessByEntity: this.fallbackBrightnessByEntity,
        primaryFallbackBrightness,
        stats,
      };
    }

    this.sortCandidates(candidates, cameraPosition, cameraPositions, activeLights);

    // Stateless 0-based physical slot assignment with MaterialInstanceId deduplication.
    for (let s = 0; s < this.activeSortEntries.length; s += 1) {
      const entry = this.activeSortEntries[s] as MutableSortEntry;
      const candidate = candidates[entry.index] as LightFunctionAtlasCandidate;
      const lf = candidate.lightFunction;
      let slotIndex = this.lookupAssignedSlot(candidate);

      if (slotIndex !== undefined) {
        deduplicatedCount += 1;
        this.incrementSlotLightCount(slotIndex);
      } else if (this.activeSlots.length >= maxSlots) {
        evictedCount += 1;
        if (candidate.isPrimaryDirectional) {
          primaryFallbackBrightness = lf.disabledBrightness;
        } else {
          this.fallbackBrightnessByEntity.set(candidate.entityKey, lf.disabledBrightness);
        }
        continue;
      } else {
        slotIndex = this.allocateBakeSlot(candidate, edgeSize, slotResolution, format);
      }

      const lfIndex = this.appendLightRecord(
        candidate,
        slotIndex,
        edgeSize,
        slotResolution,
        atlasResolution,
      );
      if (candidate.isPrimaryDirectional) {
        primaryDirectionalLfIndex = lfIndex;
      } else {
        this.localLfIndexByEntity.set(candidate.entityKey, lfIndex);
      }
    }

    const stats = this.buildStats({
      activeLights,
      uniqueSlots: this.activeSlots.length,
      deduplicatedCount,
      evictedCount,
      degraded: false,
      enabled: true,
      format,
      edgeSize,
      slotResolution,
      atlasResolution,
      maxSlots,
      hasPhysicalAtlas: this.activeSlots.length > 0,
    });

    return {
      enabled: true,
      degraded: false,
      emitDegradedDiagnostic: false,
      format,
      formatFlags,
      edgeSize,
      slotResolution,
      atlasResolution,
      uvScale,
      loadOp: 'clear',
      slotsToBake: this.activeSlots as readonly LightFunctionAtlasBakeSlot[],
      lightRecords: this.activeRecords as readonly LightFunctionAtlasLightRecord[],
      primaryDirectionalLfIndex,
      localLfIndexByEntity: this.localLfIndexByEntity,
      fallbackBrightnessByEntity: this.fallbackBrightnessByEntity,
      primaryFallbackBrightness,
      stats,
    };
  }

  private lookupAssignedSlot(candidate: LightFunctionAtlasCandidate): number | undefined {
    const lf = candidate.lightFunction;
    const materialKey = lf.materialInstanceId;
    if (lf.usesEntityVideo === true) {
      return this.entityVideoSlotsByMaterial
        .get(materialKey)
        ?.get(candidate.sourceEntity ?? candidate.entityKey);
    }
    return this.slotByMaterialKey.get(materialKey);
  }

  private incrementSlotLightCount(slotIndex: number): void {
    const assignmentIdx = this.assignmentIndexBySlot.get(slotIndex);
    if (assignmentIdx !== undefined) {
      (this.activeAssignments[assignmentIdx] as MutableSlotAssignment).lightCount += 1;
    }
  }

  private allocateBakeSlot(
    candidate: LightFunctionAtlasCandidate,
    edgeSize: number,
    slotResolution: 64 | 128 | 256,
    format: LightFunctionAtlasStatsData['format'],
  ): number {
    const lf = candidate.lightFunction;
    const materialKey = lf.materialInstanceId;
    const slotIdxInPool = this.activeSlots.length;
    const slotIndex = slotIdxInPool;
    const gridX = slotIndex % edgeSize;
    const gridY = Math.floor(slotIndex / edgeSize);
    const originX = gridX * slotResolution;
    const originY = gridY * slotResolution;
    const bakeShaderKey = selectBakeShaderKey(format, lf.bakeShaderKeys);
    const sourceEntity = candidate.sourceEntity ?? candidate.entityKey;

    let slot = this.slotPool[slotIdxInPool];
    if (slot === undefined) {
      slot = {
        slotIndex,
        gridX,
        gridY,
        originX,
        originY,
        slotResolution,
        materialHandle: lf.materialHandle,
        materialInstanceId: materialKey,
        primaryEntityKey: sourceEntity,
        materialGuid: lf.materialGuid,
        bakeShaderKey,
      };
      this.slotPool[slotIdxInPool] = slot;
    } else {
      slot.slotIndex = slotIndex;
      slot.gridX = gridX;
      slot.gridY = gridY;
      slot.originX = originX;
      slot.originY = originY;
      slot.slotResolution = slotResolution;
      slot.materialHandle = lf.materialHandle;
      slot.materialInstanceId = materialKey;
      slot.primaryEntityKey = sourceEntity;
      slot.materialGuid = lf.materialGuid;
      slot.bakeShaderKey = bakeShaderKey;
    }
    this.activeSlots.push(slot);

    if (lf.usesEntityVideo === true) {
      let byEntity = this.entityVideoSlotsByMaterial.get(materialKey);
      if (byEntity === undefined) {
        byEntity = new Map<number, number>();
        this.entityVideoSlotsByMaterial.set(materialKey, byEntity);
      }
      byEntity.set(sourceEntity, slotIndex);
    } else {
      this.slotByMaterialKey.set(materialKey, slotIndex);
    }

    let assignment = this.assignmentPool[slotIdxInPool];
    if (assignment === undefined) {
      assignment = {
        slotIndex,
        gridX,
        gridY,
        materialHandle: lf.materialHandle,
        materialInstanceId: materialKey,
        materialGuid: lf.materialGuid,
        lightCount: 1,
        primaryLightKind: candidate.kind,
      };
      this.assignmentPool[slotIdxInPool] = assignment;
    } else {
      assignment.slotIndex = slotIndex;
      assignment.gridX = gridX;
      assignment.gridY = gridY;
      assignment.materialHandle = lf.materialHandle;
      assignment.materialInstanceId = materialKey;
      assignment.materialGuid = lf.materialGuid;
      assignment.lightCount = 1;
      assignment.primaryLightKind = candidate.kind;
    }
    this.assignmentIndexBySlot.set(slotIndex, this.activeAssignments.length);
    this.activeAssignments.push(assignment);
    return slotIndex;
  }

  private appendLightRecord(
    candidate: LightFunctionAtlasCandidate,
    slotIndex: number,
    edgeSize: number,
    slotResolution: number,
    atlasResolution: number,
  ): number {
    const lf = candidate.lightFunction;
    const recPoolIdx = this.activeRecords.length;
    const lfIndex = recPoolIdx + 1;
    const gridX = slotIndex % edgeSize;
    const gridY = Math.floor(slotIndex / edgeSize);
    const minU = (gridX * slotResolution + 0.5) / atlasResolution;
    const minV = (gridY * slotResolution + 0.5) / atlasResolution;
    const tanOuter = computeTanOuter(candidate);
    const lightType = lightTypeCodeOf(candidate.kind);
    const uvMode: 0 | 1 = lf.uvMode === 'clamp' ? 1 : 0;

    let record = this.recordPool[recPoolIdx];
    if (record === undefined) {
      record = {
        lfIndex,
        entityKey: candidate.entityKey,
        slotIndex,
        lightType,
        uvMode,
        fadeDistance: lf.fadeDistance,
        disabledBrightness: lf.disabledBrightness,
        minU,
        minV,
        tanOuter,
        worldToLight: new Float32Array(16),
      };
      this.recordPool[recPoolIdx] = record;
    } else {
      record.lfIndex = lfIndex;
      record.entityKey = candidate.entityKey;
      record.slotIndex = slotIndex;
      record.lightType = lightType;
      record.uvMode = uvMode;
      record.fadeDistance = lf.fadeDistance;
      record.disabledBrightness = lf.disabledBrightness;
      record.minU = minU;
      record.minV = minV;
      record.tanOuter = tanOuter;
    }

    buildLightFunctionWorldToLight(
      {
        kind: candidate.kind,
        position: candidate.position,
        direction: candidate.direction,
        axisX: candidate.axisX,
        axisY: candidate.axisY,
        anchor: lf.anchor,
        scale: lf.scale,
        rollDeg: lf.rollDeg,
      },
      record.worldToLight,
    );
    this.activeRecords.push(record);
    return lfIndex;
  }

  private sortCandidates(
    candidates: LightFunctionAtlasPlanInput['candidates'],
    cameraPosition: LightFunctionAtlasPlanInput['cameraPosition'],
    cameraPositions: LightFunctionAtlasPlanInput['cameraPositions'],
    activeLights: number,
  ): void {
    // Build reusable sort keys: primary directional rank 0, additional directional rank 1,
    // punctual/rect lights rank 2 sorted by minimum squared distance across active scene views.
    for (let i = 0; i < activeLights; i += 1) {
      const candidate = candidates[i] as LightFunctionAtlasCandidate;
      let entry = this.sortPool[i];
      if (entry === undefined) {
        entry = { index: i, rank: 2, distSq: 0 };
        this.sortPool[i] = entry;
      }
      entry.index = i;
      if (candidate.isPrimaryDirectional) {
        entry.rank = 0;
        entry.distSq = 0;
      } else if (candidate.kind === 'directional') {
        entry.rank = 1;
        entry.distSq = 0;
      } else {
        entry.rank = 2;
        entry.distSq = minDistanceSqToViews(candidate.position, cameraPosition, cameraPositions);
      }
      this.activeSortEntries.push(entry);
    }
    if (this.activeSortEntries.length > 1) {
      this.activeSortEntries.sort(compareSortEntries);
    }
  }

  private buildStats(input: {
    readonly activeLights: number;
    readonly uniqueSlots: number;
    readonly deduplicatedCount: number;
    readonly evictedCount: number;
    readonly degraded: boolean;
    readonly enabled: boolean;
    readonly format: LightFunctionAtlasStatsData['format'];
    readonly edgeSize: number;
    readonly slotResolution: LightFunctionAtlasStatsData['slotResolution'];
    readonly atlasResolution: number;
    readonly maxSlots: number;
    readonly hasPhysicalAtlas: boolean;
  }): LightFunctionAtlasStatsData {
    const atlasMemoryBytes = input.hasPhysicalAtlas
      ? input.atlasResolution *
        input.atlasResolution *
        lightFunctionAtlasBytesPerPixel(input.format)
      : 0;
    return {
      activeLights: input.activeLights,
      uniqueSlots: input.uniqueSlots,
      deduplicatedCount: input.deduplicatedCount,
      evictedCount: input.evictedCount,
      degraded: input.degraded,
      enabled: input.enabled,
      format: input.format,
      edgeSize: input.edgeSize,
      slotResolution: input.slotResolution,
      atlasResolution: input.atlasResolution,
      atlasMemoryBytes,
      maxSlots: input.maxSlots,
      slotAssignments: this.activeAssignments as readonly LightFunctionAtlasSlotAssignment[],
    };
  }
}

const EMPTY_LIGHT_FUNCTION_CANDIDATES: readonly LightFunctionAtlasCandidate[] = Object.freeze([]);

function hasLightFunction(
  lights: readonly { readonly lightFunction?: unknown }[] | undefined,
): boolean {
  if (lights === undefined) return false;
  for (let i = 0; i < lights.length; i += 1) {
    if (lights[i]?.lightFunction !== undefined) return true;
  }
  return false;
}

function rosterHasLightFunction(lights: LightRoster): boolean {
  return (
    lights.directional?.lightFunction !== undefined ||
    hasLightFunction(lights.additionalDirectional) ||
    hasLightFunction(lights.point) ||
    hasLightFunction(lights.spot) ||
    hasLightFunction(lights.rect)
  );
}

/**
 * Collect Light Function candidates from an extracted `LightRoster` into an
 * optional reusable scratch buffer (returning a shared empty array when no
 * light attaches a `LightFunction`, keeping zero allocations on inactive scenes).
 */
export function collectLightFunctionCandidates(
  lights: LightRoster,
  scratch?: LightFunctionAtlasCandidate[],
): readonly LightFunctionAtlasCandidate[] {
  if (!rosterHasLightFunction(lights)) {
    if (scratch !== undefined) scratch.length = 0;
    return EMPTY_LIGHT_FUNCTION_CANDIDATES;
  }

  const out = scratch ?? [];
  out.length = 0;
  if (lights.directional?.lightFunction !== undefined) {
    out.push({
      entityKey: Number(lights.directional.entity ?? -1),
      kind: 'directional',
      isPrimaryDirectional: true,
      direction: lights.directional.direction,
      lightFunction: lights.directional.lightFunction,
    });
  }
  const additionalDirectional = lights.additionalDirectional;
  if (additionalDirectional !== undefined) {
    for (const dir of additionalDirectional) {
      if (dir.lightFunction === undefined) continue;
      out.push({
        entityKey: Number(dir.entity ?? -2),
        kind: 'directional',
        direction: dir.direction,
        lightFunction: dir.lightFunction,
      });
    }
  }
  for (const pt of lights.point) {
    if (pt.lightFunction === undefined) continue;
    out.push({
      entityKey: Number(pt.entity ?? -3),
      kind: 'point',
      position: pt.position,
      axisX: pt.axisX,
      axisY: pt.axisY,
      lightFunction: pt.lightFunction,
    });
  }
  for (const sp of lights.spot) {
    if (sp.lightFunction === undefined) continue;
    out.push({
      entityKey: Number(sp.entity ?? -4),
      kind: 'spot',
      position: sp.position,
      direction: sp.direction,
      cosOuter: sp.cosOuter,
      lightFunction: sp.lightFunction,
    });
  }
  for (const rc of lights.rect) {
    if (rc.lightFunction === undefined) continue;
    out.push({
      entityKey: Number(rc.entity ?? -5),
      kind: 'rect-area',
      position: rc.position,
      axisX: rc.axisX,
      axisY: rc.axisY,
      lightFunction: rc.lightFunction,
    });
  }
  return out;
}
