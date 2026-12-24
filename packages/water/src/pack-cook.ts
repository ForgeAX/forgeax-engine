import type { PackOutput, PackOutputMap } from '@forgeax/engine-pack';
import { AssetGuid, type PackageId } from '@forgeax/engine-pack/source';
import {
  err,
  type MeshAsset,
  ok,
  type Result,
  type WaterBodyGeometrySnapshot,
  type WaterBodySource,
  type WaterCollisionSource,
  type WaterFlags,
  type WaterSplineSourcePoint,
  type WaterVec2,
  type WaterVec3,
  type WaterWaveSetSource,
  type WaterZoneAsset,
} from '@forgeax/engine-types';
import { buildWaterBodyGeometry, type WaterBodyGeometry } from './body-geometry.js';
import { waterQuaternionUp } from './body-spline.js';
import { WaterContent } from './content.js';
import type { WaterBodyType, WaterError, WaterWaveSetAsset } from './contracts.js';
import { requireWaterValue } from './contracts.js';
import { waterMaterialFamilySlots } from './material-family.js';
import { inverseTransformPoint, pointBoundsXZ, rectRingXZ } from './mesh-transforms.js';
import {
  cookWaterAsset,
  resolveWaterWaveSetWaves,
  SIMPLE_GERSTNER_WAVE_GENERATOR_DEFAULTS,
  SIMPLE_GERSTNER_WAVE_GENERATOR_ID,
  SIMPLE_GERSTNER_WAVE_GENERATOR_VERSION,
  type SimpleGerstnerWaveGeneratorConfig,
  type WaterWaveGenerator,
  waterQueryVolume,
} from './validate.js';
import {
  asRecord,
  finite,
  finiteVec,
  isRecord,
  mergeDefined,
  positive,
} from './validation-schema.js';
import { waterWaveAmplitudeBound } from './waves.js';

export type WaterPackCookOptions = Parameters<typeof cookWaterAsset>[1] & {
  readonly packageId?: PackageId;
  readonly readByGuid?: (guid: AssetGuid) => Promise<Result<PackOutput, unknown>>;
  readonly bodyWorldTransformsM?: Readonly<Record<string, readonly number[]>>;
};

/** UE-aligned minimal author input for `water-zone`; `buildWaterPackOutputs` fills omitted defaults. */
export type WaterZoneInput = Omit<
  WaterZoneAsset,
  'tileSizeM' | 'tessellationFactor' | 'lodScale' | 'waterInfo'
> & {
  readonly tileSizeM?: number;
  readonly tessellationFactor?: number;
  readonly lodScale?: number;
  readonly waterInfo?: {
    readonly resolution?: { readonly widthPx?: number; readonly heightPx?: number };
    readonly format?: WaterZoneAsset['waterInfo']['format'];
    readonly blurRadius?: number;
    readonly localTessellation?: boolean;
  };
};

/** UE-aligned minimal author input for `water-wave-set`; `buildWaterPackOutputs` fills generator & bound defaults. */
export type WaterWaveSetInput = Omit<
  WaterWaveSetSource,
  'waveSource' | 'depthMaskM' | 'maxWaveHeightM' | 'timeSource'
> & {
  readonly waveSource:
    | WaterWaveSetSource['waveSource']
    | {
        readonly kind: 'generated';
        readonly seed?: number;
        readonly generatorId?: string;
        readonly generatorVersion?: number;
        readonly generatorConfig?: Partial<SimpleGerstnerWaveGeneratorConfig>;
      };
  readonly depthMaskM?: number;
  readonly maxWaveHeightM?: number;
  readonly timeSource?: WaterWaveSetSource['timeSource'];
};

/** UE-aligned minimal spline point input; only `positionM` is required. */
export type WaterSplinePointInput = { readonly positionM: WaterVec3 } & Partial<
  Omit<WaterSplineSourcePoint, 'positionM'>
>;

/** UE-aligned minimal author input for `water-body`; omitted material slots default to `WaterContent.materials`. */
export type WaterBodyInput = Omit<
  WaterBodySource,
  | 'spline'
  | 'baseHeightM'
  | 'overlapPriority'
  | 'maxWaveHeightM'
  | 'surfaceMaterialGuid'
  | 'flags'
  | 'collision'
  | 'queryFootprint'
> & {
  readonly spline?: {
    readonly closed?: boolean;
    readonly points: readonly WaterSplinePointInput[];
    readonly metadataDefaults?: WaterBodySource['spline']['metadataDefaults'];
    readonly interpolationVersion?: WaterBodySource['spline']['interpolationVersion'];
  };
  readonly baseHeightM?: number;
  readonly overlapPriority?: number;
  readonly maxWaveHeightM?: number;
  readonly surfaceMaterialGuid?: string;
  readonly flags?: Partial<WaterFlags>;
  readonly collision?: Partial<WaterCollisionSource>;
  readonly queryFootprint?: readonly WaterVec2[];
};

export type WaterPackSourceEntry =
  | WaterZoneInput
  | WaterWaveSetInput
  | WaterBodyInput
  | Readonly<Record<string, unknown>>;
type CookedBodyAsset = Extract<PackOutputMap[string], { kind: 'water-body' }>;
type OutputResolver = (guid: string) => Promise<PackOutput | undefined>;

const IDENTITY_MATRIX = Object.freeze([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
const WATER_BODY_TYPES = new Set<string>(['river', 'lake', 'ocean', 'custom']);

function invalidSource(expected: string, detail?: unknown): WaterError {
  return {
    code: 'invalid-source',
    expected,
    hint: 'repair the Water source closure and cook it again',
    ...(detail === undefined ? {} : { detail }),
  };
}

function defaultZoneTileSizeM(spanXM: number, spanZM: number): number {
  const maxSpanM = Math.max(spanXM, spanZM);
  return Math.max(2, 2 ** Math.floor(Math.log2(Math.max(1, maxSpanM / 32))));
}

function normalizeZoneWaterInfo(rawWaterInfo: unknown): unknown {
  if (rawWaterInfo !== undefined && !isRecord(rawWaterInfo)) return rawWaterInfo;
  const info = rawWaterInfo ?? {};
  const resolution =
    info.resolution !== undefined && !isRecord(info.resolution)
      ? info.resolution
      : mergeDefined({ widthPx: 256, heightPx: 256 }, info.resolution);
  return mergeDefined({ format: 'rgba16f', blurRadius: 2, localTessellation: false }, info, {
    resolution,
  });
}

function normalizeWaterZoneInput(raw: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const extent = asRecord(raw.extentM);
  const tileSizeM =
    extent && positive(extent.spanXM) && positive(extent.spanZM)
      ? defaultZoneTileSizeM(extent.spanXM, extent.spanZM)
      : undefined;
  return mergeDefined(
    {
      tileSizeM,
      farMaterialGuid: raw.farExtentM !== undefined ? WaterContent.materials.far : undefined,
      farWaterLevelM: raw.farOwnerBodyGuid !== undefined ? 0 : undefined,
      tessellationFactor: 6,
      lodScale: 1,
    },
    raw,
    { waterInfo: normalizeZoneWaterInfo(raw.waterInfo) },
  );
}

function normalizeSimpleGerstnerConfig(
  rawConfig: Readonly<Record<string, unknown>> | undefined,
): Record<string, unknown> {
  const defaults = SIMPLE_GERSTNER_WAVE_GENERATOR_DEFAULTS;
  if (!rawConfig) return { ...defaults };
  const wavelengthMinM = finite(rawConfig.wavelengthMaxM)
    ? Math.min(defaults.wavelengthMinM, rawConfig.wavelengthMaxM)
    : defaults.wavelengthMinM;
  const wavelengthMaxM = finite(rawConfig.wavelengthMinM)
    ? Math.max(defaults.wavelengthMaxM, rawConfig.wavelengthMinM)
    : defaults.wavelengthMaxM;
  const amplitudeMinM = finite(rawConfig.amplitudeMaxM)
    ? Math.min(defaults.amplitudeMinM, rawConfig.amplitudeMaxM)
    : defaults.amplitudeMinM;
  const amplitudeMaxM = finite(rawConfig.amplitudeMinM)
    ? Math.max(defaults.amplitudeMaxM, rawConfig.amplitudeMinM)
    : defaults.amplitudeMaxM;
  return mergeDefined(
    defaults,
    { wavelengthMinM, wavelengthMaxM, amplitudeMinM, amplitudeMaxM },
    rawConfig,
  );
}

function normalizeWaveSource(rawWaveSource: unknown): unknown {
  const ws = asRecord(rawWaveSource);
  if (!ws || ws.kind !== 'generated') return rawWaveSource;
  const generatorId = ws.generatorId ?? SIMPLE_GERSTNER_WAVE_GENERATOR_ID;
  const generatorVersion = ws.generatorVersion ?? SIMPLE_GERSTNER_WAVE_GENERATOR_VERSION;
  const rawConfig = asRecord(ws.generatorConfig);
  const useSimpleDefaults =
    generatorId === SIMPLE_GERSTNER_WAVE_GENERATOR_ID &&
    generatorVersion === SIMPLE_GERSTNER_WAVE_GENERATOR_VERSION &&
    (ws.generatorConfig === undefined || rawConfig !== undefined);
  return mergeDefined(
    {
      seed: 0,
      generatorId: SIMPLE_GERSTNER_WAVE_GENERATOR_ID,
      generatorVersion: SIMPLE_GERSTNER_WAVE_GENERATOR_VERSION,
      generatorConfig: {},
    },
    ws,
    useSimpleDefaults ? { generatorConfig: normalizeSimpleGerstnerConfig(rawConfig) } : undefined,
  );
}

function deriveWaveSetMaxHeightM(waveSource: unknown, generateWaves?: WaterWaveGenerator): number {
  const ws = asRecord(waveSource);
  if (!ws || (ws.kind !== 'generated' && ws.kind !== 'predefined')) return 0;
  const resolved = resolveWaterWaveSetWaves(ws as WaterWaveSetSource['waveSource'], generateWaves);
  if (!resolved.ok) return 0;
  const sum = waterWaveAmplitudeBound(resolved.value);
  return sum > 0 ? Math.max(sum, Math.ceil(sum * 1_000_000) / 1_000_000) : 0;
}

function normalizeWaterWaveSetInput(
  raw: Readonly<Record<string, unknown>>,
  generateWaves?: WaterWaveGenerator,
): Record<string, unknown> {
  const waveSource = normalizeWaveSource(raw.waveSource);
  return mergeDefined(
    {
      depthMaskM: 1.5,
      maxWaveHeightM:
        raw.maxWaveHeightM === undefined
          ? deriveWaveSetMaxHeightM(waveSource, generateWaves)
          : undefined,
      timeSource: 'scene-clock',
    },
    raw,
    { waveSource },
  );
}

function rotationQuatFromUpVector(
  up: readonly [number, number, number],
): readonly [number, number, number, number] {
  const len = Math.hypot(up[0], up[1], up[2]);
  if (len <= 1e-12) return [0, 0, 0, 1];
  const ux = up[0] / len;
  const uy = up[1] / len;
  const uz = up[2] / len;
  if (uy >= 0.999999) return [0, 0, 0, 1];
  if (uy <= -0.999999) return [1, 0, 0, 0];
  const s = Math.sqrt(2 * (1 + uy));
  return [uz / s, 0, -ux / s, 0.5 * s];
}

function hasLegacyV1SplinePoint(rawPoints: readonly unknown[]): boolean {
  return rawPoints.some((entry) => {
    const pt = asRecord(entry);
    if (!pt) return false;
    if (typeof pt.rollAngle === 'number' && pt.rollAngle !== 0) return true;
    return (
      ((pt.arriveTangentM !== undefined || pt.leaveTangentM !== undefined) &&
        pt.rotationQuat === undefined) ||
      (pt.interpolationMode === 'curve-custom-tangent' &&
        (!pt.arriveRotationQuat || !pt.leaveRotationQuat))
    );
  });
}

function normalizeSplinePoint(
  entry: unknown,
  index: number,
  isRiver: boolean,
  useVersion2: boolean,
  defaults: Readonly<Record<string, unknown>> | undefined,
): unknown {
  const pt = asRecord(entry);
  if (!pt) return entry;
  const qLen = finiteVec(pt.rotationQuat, 4) ? Math.hypot(...pt.rotationQuat) : 0;
  const hasUp = finiteVec(pt.up, 3) && Math.hypot(...pt.up) > 0;
  const defaultQuat = hasUp
    ? rotationQuatFromUpVector([Number(pt.up[0]), Number(pt.up[1]), Number(pt.up[2])])
    : [0, 0, 0, 1];
  const defaultUp =
    useVersion2 && qLen > 0 && finiteVec(pt.rotationQuat, 4)
      ? waterQuaternionUp([
          Number(pt.rotationQuat[0]) / qLen,
          Number(pt.rotationQuat[1]) / qLen,
          Number(pt.rotationQuat[2]) / qLen,
          Number(pt.rotationQuat[3]) / qLen,
        ])
      : [0, 1, 0];
  return mergeDefined(
    {
      inputKey: index,
      ...(useVersion2
        ? { interpolationMode: isRiver ? 'curve' : 'linear', rotationQuat: defaultQuat }
        : {}),
      up: defaultUp,
      arriveTangentM: [0, 0, 0],
      leaveTangentM: [0, 0, 0],
      rollAngle: 0,
      angleUnit: 'degrees',
      widthM: defaults?.widthM ?? (isRiver ? 20.48 : 1),
      depthM: defaults?.depthM ?? 1.5,
      velocityMPerSec: defaults?.velocityMPerSec ?? (isRiver ? 1.28 : 0),
      audioIntensity: defaults?.audioIntensity ?? (isRiver ? 1 : 0),
    },
    pt,
  );
}

function normalizeBodySpline(
  rawSpline: unknown,
  bodyType: WaterBodyType,
  baseHeightM: number,
): unknown {
  const defaultSpline =
    bodyType === 'ocean'
      ? { closed: true, points: [] }
      : bodyType === 'custom'
        ? {
            closed: false,
            points: [{ positionM: [0, baseHeightM, 0] }, { positionM: [1, baseHeightM, 0] }],
          }
        : undefined;
  const candidate = rawSpline ?? defaultSpline;
  const spline = asRecord(candidate);
  if (!spline || !Array.isArray(spline.points)) return candidate;
  const legacyV1 =
    spline.interpolationVersion === undefined && hasLegacyV1SplinePoint(spline.points);
  const interpolationVersion = legacyV1
    ? undefined
    : (spline.interpolationVersion ?? 'water-spline/2');
  const useVersion2 = interpolationVersion === 'water-spline/2';
  const metadataDefaults = asRecord(spline.metadataDefaults);
  return mergeDefined(
    {
      closed: bodyType === 'lake' || bodyType === 'ocean',
      interpolationVersion,
    },
    spline,
    {
      points: spline.points.map((pt, index) =>
        normalizeSplinePoint(pt, index, bodyType === 'river', useVersion2, metadataDefaults),
      ),
    },
  );
}

function normalizeBodyCollision(rawCollision: unknown, bodyType: WaterBodyType): unknown {
  if (rawCollision !== undefined && !isRecord(rawCollision)) return rawCollision;
  const collision = rawCollision ?? {};
  const enabled =
    collision.enabled ?? (typeof collision.type === 'string' && collision.type !== 'none');
  const defaultType =
    enabled !== true
      ? 'none'
      : bodyType === 'river'
        ? 'river-prism'
        : bodyType === 'custom' && typeof collision.meshGuid === 'string'
          ? 'custom-mesh'
          : 'polygon';
  return mergeDefined({ type: defaultType, enabled }, collision);
}

function deriveBodyQueryFootprint(
  bodyType: WaterBodyType,
  splineValue: unknown,
  oceanExtentM: readonly [number, number] | undefined,
  collisionValue: unknown,
): readonly (readonly [number, number])[] | undefined {
  if (bodyType === 'ocean' && oceanExtentM) {
    return rectRingXZ(
      -oceanExtentM[0] / 2,
      -oceanExtentM[1] / 2,
      oceanExtentM[0] / 2,
      oceanExtentM[1] / 2,
    );
  }
  const collision = asRecord(collisionValue);
  if (bodyType === 'custom' && Array.isArray(collision?.points) && collision.points.length >= 3) {
    return collision.points as readonly (readonly [number, number])[];
  }
  const spline = asRecord(splineValue);
  if (!spline || !Array.isArray(spline.points) || spline.points.length < 2) return undefined;
  const coords: (readonly [number, number])[] = [];
  let maxHalfWidth = 0.5;
  for (const rawPt of spline.points) {
    const pt = asRecord(rawPt);
    if (!pt || !finiteVec(pt.positionM, 3)) return undefined;
    coords.push([Number(pt.positionM[0]), Number(pt.positionM[2])]);
    if (positive(pt.widthM)) maxHalfWidth = Math.max(maxHalfWidth, pt.widthM * 0.5);
  }
  if (spline.closed === true && coords.length >= 3) return coords;
  const [minX, minZ, maxX, maxZ] = pointBoundsXZ(coords, 1);
  return rectRingXZ(
    minX - maxHalfWidth,
    minZ - maxHalfWidth,
    maxX + maxHalfWidth,
    maxZ + maxHalfWidth,
  );
}

function resolveDefaultOceanExtentM(
  raw: Readonly<Record<string, unknown>>,
  localLookup: (guid: string) => PackOutput | undefined,
): readonly [number, number] | undefined {
  if (
    finiteVec(raw.oceanExtentM, 2) &&
    positive(raw.oceanExtentM[0]) &&
    positive(raw.oceanExtentM[1])
  ) {
    return [Number(raw.oceanExtentM[0]), Number(raw.oceanExtentM[1])];
  }
  if (raw.oceanExtentM !== undefined) return undefined;
  const zone = typeof raw.zoneGuid === 'string' ? localLookup(raw.zoneGuid) : undefined;
  const zoneExtent =
    zone?.kind === 'water-zone' && 'extentM' in zone ? asRecord(zone.extentM) : undefined;
  return zoneExtent && positive(zoneExtent.spanXM) && positive(zoneExtent.spanZM)
    ? [zoneExtent.spanXM, zoneExtent.spanZM]
    : [512, 512];
}

async function normalizeWaterBodyInput(
  raw: Readonly<Record<string, unknown>>,
  localLookup: (guid: string) => PackOutput | undefined,
  resolveOutput: OutputResolver,
): Promise<Record<string, unknown>> {
  if (!WATER_BODY_TYPES.has(String(raw.type))) return mergeDefined(raw);
  const bodyType = raw.type as WaterBodyType;
  const baseHeightM = finite(raw.baseHeightM) ? raw.baseHeightM : 0;
  const oceanExtentM =
    bodyType === 'ocean' ? resolveDefaultOceanExtentM(raw, localLookup) : undefined;
  const spline = normalizeBodySpline(raw.spline, bodyType, baseHeightM);
  const collision = normalizeBodyCollision(raw.collision, bodyType);
  const participates = bodyType !== 'custom';
  const flags =
    raw.flags !== undefined && !isRecord(raw.flags)
      ? raw.flags
      : mergeDefined(
          {
            affectsWaterInfo: participates,
            affectsWaterMesh: participates,
            affectsLandscape: false,
          },
          raw.flags,
        );
  let defaultMaxWaveHeightM = 0;
  if (raw.maxWaveHeightM === undefined) {
    const waveSet =
      bodyType !== 'river' && typeof raw.waveSetGuid === 'string'
        ? await resolveOutput(raw.waveSetGuid)
        : undefined;
    const waveBoundM =
      waveSet?.kind === 'water-wave-set' ? (waveSet as WaterWaveSetAsset).maxWaveHeightM : 0;
    defaultMaxWaveHeightM =
      waveBoundM + (finite(raw.maxWaveHeightOffsetM) ? raw.maxWaveHeightOffsetM : 0);
  }
  return mergeDefined(
    raw.surfaceMaterialGuid === undefined
      ? waterMaterialFamilySlots({ guids: WaterContent.materials }, bodyType)
      : undefined,
    {
      baseHeightM: 0,
      overlapPriority: 0,
      maxWaveHeightM: defaultMaxWaveHeightM,
      queryFootprint: deriveBodyQueryFootprint(bodyType, spline, oceanExtentM, collision),
      ...(bodyType === 'ocean'
        ? {
            oceanExtentM,
            centerOnWaterZone: raw.savedZoneLocationWorldXZ === undefined ? false : undefined,
          }
        : {}),
    },
    raw,
    { spline, flags, collision },
  );
}

function accumulateSubmeshBoundsXZ(
  positions: Float32Array,
  indices: MeshAsset['indices'],
  offset: number,
  count: number,
  step: number,
  bounds: { minX: number; minZ: number; maxX: number; maxZ: number; hasTriangle: boolean },
): boolean {
  const vertexCount = positions.length / 3;
  for (let i = 0; i + 2 < count; i += step) {
    const ia = indices ? (indices[offset + i] ?? -1) : offset + i;
    const ib = indices ? (indices[offset + i + 1] ?? -1) : offset + i + 1;
    const ic = indices ? (indices[offset + i + 2] ?? -1) : offset + i + 2;
    if (ia < 0 || ib < 0 || ic < 0 || ia >= vertexCount || ib >= vertexCount || ic >= vertexCount) {
      return false;
    }
    const ax = Number(positions[ia * 3]);
    const az = Number(positions[ia * 3 + 2]);
    const bx = Number(positions[ib * 3]);
    const bz = Number(positions[ib * 3 + 2]);
    const cx = Number(positions[ic * 3]);
    const cz = Number(positions[ic * 3 + 2]);
    if (Math.abs((bx - ax) * (cz - az) - (bz - az) * (cx - ax)) <= 1e-12) continue;
    bounds.hasTriangle = true;
    bounds.minX = Math.min(bounds.minX, ax, bx, cx);
    bounds.maxX = Math.max(bounds.maxX, ax, bx, cx);
    bounds.minZ = Math.min(bounds.minZ, az, bz, cz);
    bounds.maxZ = Math.max(bounds.maxZ, az, bz, cz);
  }
  return true;
}

function readFinitePositions(mesh: MeshAsset): Float32Array | undefined {
  const rawPos = mesh.attributes.position;
  const positions =
    rawPos instanceof Float32Array
      ? rawPos
      : rawPos instanceof ArrayBuffer && rawPos.byteLength % 4 === 0
        ? new Float32Array(rawPos)
        : undefined;
  return positions &&
    positions.length >= 9 &&
    positions.length % 3 === 0 &&
    positions.every(Number.isFinite)
    ? positions
    : undefined;
}

function projectCustomMeshFootprint(
  mesh: MeshAsset,
): readonly (readonly (readonly [number, number])[])[] | undefined {
  const positions = readFinitePositions(mesh);
  if (!positions) return undefined;
  const bounds = {
    minX: Infinity,
    minZ: Infinity,
    maxX: -Infinity,
    maxZ: -Infinity,
    hasTriangle: false,
  };
  let vertexOffset = 0;
  for (const submesh of mesh.submeshes) {
    const step =
      submesh.topology === 'triangle-list' ? 3 : submesh.topology === 'triangle-strip' ? 1 : 0;
    const count = mesh.indices ? submesh.indexCount : submesh.vertexCount;
    const offset = mesh.indices ? submesh.indexOffset : vertexOffset;
    if (!mesh.indices) vertexOffset += submesh.vertexCount;
    if (step === 0) continue;
    if (
      (step === 3 && count % 3 !== 0) ||
      !accumulateSubmeshBoundsXZ(positions, mesh.indices, offset, count, step, bounds)
    ) {
      return undefined;
    }
  }
  return bounds.hasTriangle && bounds.maxX > bounds.minX && bounds.maxZ > bounds.minZ
    ? Object.freeze([Object.freeze(rectRingXZ(bounds.minX, bounds.minZ, bounds.maxX, bounds.maxZ))])
    : undefined;
}

async function resolveOptionalMesh(
  meshGuid: string | undefined,
  fieldLabel: string,
  hintLabel: string,
  resolveOutput: OutputResolver,
): Promise<Result<MeshAsset | undefined, WaterError>> {
  if (!meshGuid) return ok(undefined);
  const resolved = await resolveOutput(meshGuid);
  return resolved?.kind === 'mesh'
    ? ok(resolved as MeshAsset)
    : err({
        code: 'missing-dependency',
        expected: `resolved MeshAsset for ${fieldLabel}`,
        hint: `include Custom ${hintLabel} MeshAsset in Pack`,
        detail: meshGuid,
      });
}

function resolveOceanLocalCenter(
  sourceKey: string,
  asset: CookedBodyAsset,
  worldMatrix: readonly number[] | undefined,
): Result<readonly [number, number], WaterError> {
  if (asset.centerOnWaterZone === false) return ok([0, 0]);
  const savedWorldXZ = asset.savedZoneLocationWorldXZ;
  if (asset.zoneGuid && !savedWorldXZ) {
    return err(invalidSource('savedZoneLocationWorldXZ for a Zone-centered Ocean', { sourceKey }));
  }
  if (!savedWorldXZ) return ok([0, 0]);
  const local = worldMatrix
    ? inverseTransformPoint(worldMatrix, [
        savedWorldXZ[0],
        requireWaterValue(worldMatrix[13]),
        savedWorldXZ[1],
      ])
    : undefined;
  return local
    ? ok([local[0], local[2]])
    : err(
        invalidSource('invertible authoring Body world transform for saved Ocean center', {
          sourceKey,
        }),
      );
}

function resolveBodyAuthoringFrame(
  sourceKey: string,
  asset: CookedBodyAsset,
  options: WaterPackCookOptions,
) {
  const needsMatrix =
    asset.type !== 'custom' && (asset.type !== 'ocean' || asset.centerOnWaterZone !== false);
  const explicitMatrix = options.bodyWorldTransformsM?.[sourceKey];
  const bodyWorldMatrixM = explicitMatrix ?? (needsMatrix ? IDENTITY_MATRIX : undefined);
  if (
    bodyWorldMatrixM &&
    (bodyWorldMatrixM.length !== 16 || !Array.from(bodyWorldMatrixM).every(Number.isFinite))
  ) {
    return err(invalidSource('finite 4x4 authoring Body world transform', { sourceKey }));
  }
  let authoredAsset = asset;
  if (asset.type === 'ocean') {
    const center = resolveOceanLocalCenter(sourceKey, asset, explicitMatrix);
    if (!center.ok) return center;
    authoredAsset = Object.freeze({ ...asset, oceanCenterM: center.value });
  }
  if (bodyWorldMatrixM && needsMatrix) {
    authoredAsset = Object.freeze({
      ...authoredAsset,
      geometryAuthoringWorldMatrixM: Object.freeze([...bodyWorldMatrixM]),
    });
  }
  return ok({ bodyWorldMatrixM, authoredAsset });
}

function buildBodyGeometrySnapshot(
  sourceKey: string,
  authoredAsset: CookedBodyAsset,
  geometry: WaterBodyGeometry,
  customOverride: MeshAsset | undefined,
): Result<WaterBodyGeometrySnapshot, WaterError> {
  const requiresCustomFootprint =
    authoredAsset.type === 'custom' && authoredAsset.flags.affectsWaterMesh;
  const rings =
    requiresCustomFootprint && customOverride
      ? projectCustomMeshFootprint(customOverride)
      : undefined;
  if (requiresCustomFootprint && !rings) {
    return err(
      invalidSource(
        'Custom WaterMesh override with a non-degenerate projected triangle footprint',
        { sourceKey },
      ),
    );
  }
  const collision = geometry.collisionDescriptor;
  const hasRiverCapRoles =
    collision?.riverSegmentConvexes !== undefined &&
    collision.riverSegmentConvexTopCapVertexIndices !== undefined;
  const collisionDescriptor =
    collision === null
      ? null
      : Object.freeze({
          ...(hasRiverCapRoles
            ? { version: 2 as const, digest: 'v2' }
            : { version: 1 as const, digest: 'v1' }),
          ...collision,
        } as WaterBodyGeometrySnapshot['collisionDescriptor']);
  return ok(
    Object.freeze({
      queryFootprint: Object.freeze({
        version: 1 as const,
        digest: 'v1',
        outer: geometry.queryFootprint.outer,
        holes: geometry.queryFootprint.holes,
      }),
      queryVolume: Object.freeze({ ...waterQueryVolume(authoredAsset), digest: 'v1' }),
      ...(rings
        ? { waterMeshFootprint: Object.freeze({ version: 1 as const, digest: 'v1', rings }) }
        : {}),
      collisionDescriptor,
    }),
  );
}

function publishBodyDerivedOutputs(
  output: Record<string, PackOutputMap[string]>,
  packageId: PackageId,
  sourceKey: string,
  authoredAsset: CookedBodyAsset,
  geometry: WaterBodyGeometry,
  snapshot: WaterBodyGeometrySnapshot,
): Result<void, WaterError> {
  const staticMaterial = AssetGuid.parse(
    authoredAsset.lodMaterialGuid ?? authoredAsset.surfaceMaterialGuid,
  );
  if (!staticMaterial.ok) {
    return err(invalidSource('valid generated static Water material GUID', { sourceKey }));
  }
  const bindMaterial = (mesh: MeshAsset): MeshAsset =>
    Object.freeze({
      ...mesh,
      materialSlots: Object.freeze(
        mesh.materialSlots.map((slot) =>
          Object.freeze({ ...slot, defaultMaterial: staticMaterial.value }),
        ),
      ),
    });
  const emitMesh = (suffix: string, mesh: MeshAsset): string => {
    const derivedKey = `${sourceKey}/${suffix}`;
    output[derivedKey] = mesh;
    return AssetGuid.format(AssetGuid.derive(packageId, derivedKey));
  };

  const isVisible = authoredAsset.renderOptions?.visible !== false;
  const derivedGuids: Record<string, unknown> = {};
  if (authoredAsset.type === 'river' && isVisible) {
    derivedGuids.riverSegmentMeshGuids = Object.freeze(
      geometry.riverSegments.map((segment, index) =>
        emitMesh(`river-segment/${index}`, bindMaterial(segment.visibleMesh)),
      ),
    );
  } else if (authoredAsset.type === 'custom' && authoredAsset.customMeshOverrideGuid) {
    derivedGuids.visibleMeshGuid = authoredAsset.customMeshOverrideGuid;
  } else if (isVisible && geometry.visibleMesh) {
    derivedGuids.visibleMeshGuid = emitMesh('visible-mesh', bindMaterial(geometry.visibleMesh));
  }
  if (geometry.waterInfoMesh) {
    derivedGuids.waterInfoMeshGuid = emitMesh('water-info', geometry.waterInfoMesh);
  }
  if (geometry.dilatedWaterInfoMesh) {
    derivedGuids.dilatedWaterInfoMeshGuid = emitMesh(
      'water-info-dilated',
      geometry.dilatedWaterInfoMesh,
    );
  }
  if (geometry.collisionMesh && authoredAsset.collision.type !== 'custom-mesh') {
    derivedGuids.collisionMeshGuid = emitMesh('collision', geometry.collisionMesh);
  }

  output[sourceKey] = Object.freeze({
    ...authoredAsset,
    ...derivedGuids,
    waterGeometryVersion: 2 as const,
    geometrySnapshot: snapshot,
  });
  return ok(undefined);
}

async function cookSinglePackBody(
  output: Record<string, PackOutputMap[string]>,
  sourceKey: string,
  asset: CookedBodyAsset,
  options: WaterPackCookOptions,
  resolveOutput: OutputResolver,
): Promise<Result<void, WaterError>> {
  if (!options.packageId) {
    return err(invalidSource('Pack packageId when publishing Water geometry outputs', sourceKey));
  }
  if (asset.type !== 'river' && asset.waveSetGuid) {
    const waveSet = await resolveOutput(asset.waveSetGuid);
    if (
      waveSet?.kind === 'water-wave-set' &&
      asset.maxWaveHeightM <
        (waveSet as WaterWaveSetAsset).maxWaveHeightM + Number(asset.maxWaveHeightOffsetM || 0)
    ) {
      return err(
        invalidSource('Body maxWaveHeightM covering WaveSet bound and maxWaveHeightOffsetM', {
          sourceKey,
        }),
      );
    }
  }
  const customOverride = await resolveOptionalMesh(
    asset.customMeshOverrideGuid,
    'customMeshOverrideGuid',
    'override',
    resolveOutput,
  );
  if (!customOverride.ok) return customOverride;
  const customCollisionMesh = await resolveOptionalMesh(
    asset.collision.type === 'custom-mesh' && asset.collision.enabled
      ? asset.collision.meshGuid
      : undefined,
    'collision.meshGuid',
    'collision',
    resolveOutput,
  );
  if (!customCollisionMesh.ok) return customCollisionMesh;

  const frame = resolveBodyAuthoringFrame(sourceKey, asset, options);
  if (!frame.ok) return frame;
  const { bodyWorldMatrixM, authoredAsset } = frame.value;

  const geometry = buildWaterBodyGeometry(authoredAsset, {
    ...(bodyWorldMatrixM ? { bodyWorldMatrixM } : {}),
    ...(authoredAsset.oceanCenterM ? { oceanCenterM: authoredAsset.oceanCenterM } : {}),
    ...(authoredAsset.holes ? { exclusionRingsM: authoredAsset.holes } : {}),
    ...(customOverride.value ? { customOverride: customOverride.value } : {}),
    ...(customCollisionMesh.value ? { customCollisionMesh: customCollisionMesh.value } : {}),
  });
  if (!geometry.ok) {
    return err(invalidSource(geometry.error.expected, { sourceKey, cause: geometry.error.detail }));
  }

  const snapshot = buildBodyGeometrySnapshot(
    sourceKey,
    authoredAsset,
    geometry.value,
    customOverride.value,
  );
  if (!snapshot.ok) return snapshot;
  return publishBodyDerivedOutputs(
    output,
    options.packageId,
    sourceKey,
    authoredAsset,
    geometry.value,
    snapshot.value,
  );
}

/** Cook Water assets and their GUID-linked geometry outputs in one deterministic Pack build map. */
export async function buildWaterPackOutputs(
  sources: Readonly<Record<string, WaterPackSourceEntry | unknown>>,
  options: WaterPackCookOptions = {},
): Promise<Result<PackOutputMap, WaterError>> {
  const entries = Object.entries(sources);
  const preCooked = new Map<string, PackOutputMap[string]>();
  const keyByDerivedGuid = new Map<string, string>();

  for (const [sourceKey, source] of entries) {
    if (!sourceKey.trim()) return err(invalidSource('non-empty Pack sourceKey'));
    if (options.packageId) {
      const derivedGuid = AssetGuid.format(AssetGuid.derive(options.packageId, sourceKey));
      keyByDerivedGuid.set(derivedGuid.toLowerCase(), sourceKey);
    }
    if (isRecord(source) && source.kind === 'water-body') continue;
    const normalized = !isRecord(source)
      ? source
      : source.kind === 'water-zone'
        ? normalizeWaterZoneInput(source)
        : source.kind === 'water-wave-set'
          ? normalizeWaterWaveSetInput(source, options.generateWaves)
          : source;
    const cooked = cookWaterAsset(normalized, options);
    if (!cooked.ok) return cooked;
    preCooked.set(sourceKey, cooked.value);
  }

  const output: Record<string, PackOutputMap[string]> = {};
  const localLookup = (guid: string): PackOutput | undefined => {
    const localKey = keyByDerivedGuid.get(guid.toLowerCase());
    return localKey !== undefined ? (output[localKey] ?? preCooked.get(localKey)) : undefined;
  };
  const resolveOutput: OutputResolver = async (guid) => {
    const local = localLookup(guid);
    if (local !== undefined) return local;
    const parsed = options.readByGuid ? AssetGuid.parse(guid) : undefined;
    const read =
      parsed?.ok && options.readByGuid ? await options.readByGuid(parsed.value) : undefined;
    return read?.ok ? read.value : undefined;
  };

  const bodies: { sourceKey: string; asset: CookedBodyAsset }[] = [];
  for (const [sourceKey, source] of entries) {
    const nonBody = preCooked.get(sourceKey);
    if (nonBody !== undefined) {
      output[sourceKey] = nonBody;
      continue;
    }
    const normalizedBody = await normalizeWaterBodyInput(
      source as Record<string, unknown>,
      localLookup,
      resolveOutput,
    );
    const cooked = cookWaterAsset(normalizedBody, options);
    if (!cooked.ok) return cooked;
    output[sourceKey] = cooked.value;
    if (cooked.value.kind === 'water-body') {
      bodies.push({ sourceKey, asset: cooked.value });
    }
  }

  for (const { sourceKey, asset } of bodies) {
    const cookedBody = await cookSinglePackBody(output, sourceKey, asset, options, resolveOutput);
    if (!cookedBody.ok) return cookedBody;
  }
  return ok(Object.freeze(output));
}
