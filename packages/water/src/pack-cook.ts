// SI-metric (m, m/s) Water Pack cooker for water runtime components:
// - WaterBody (.h:42-67,124-125,585-695; .cpp:103-159,568-569,2054-2057)
// - WaterBody (lake) & ULakeCollisionComponent (WaterBodyLakeComponent.cpp:50-274; LakeCollisionComponent.cpp:358-443)
// - WaterBody (river) (.cpp:36-140,293-343,479-581)
// - WaterBody (ocean) (.h:70-85; .cpp:37-69,110-116,144-452,512-521)
// - WaterBody (custom) (.h:21-25; .cpp:19-140)
// - WaterZone & WaterMesh (WaterZoneActor.cpp:94-102; WaterMeshComponent.h:63-157)

import { AssetGuid, PackageId } from '@forgeax/engine-pack/guid';
import * as ET from '@forgeax/engine-types';
import * as Geo from './body-geometry.js';
import * as Spline from './body-spline.js';
import * as Content from './content.js';
import type { Vec2, Vec3, WaterBodyType, WaterError } from './contracts.js';
import * as Mat from './material-family.js';
import { inverseTransformPoint } from './mesh-transforms.js';
import { firstRingCrossing } from './polygon.js';
import * as Val from './validate.js';
import * as Wv from './waves.js';

export type WaterMaterialStaticSwitchOptions = Pick<
  ET.MaterialStaticSwitches,
  'waterBakedSimulation' | 'waterFluidSimulation' | 'waterOceanPatch'
>;
export type WaterZoneSourceInput = ET.WaterZoneSource;
export type WaterWaveSetSourceInput = ET.WaterWaveSetSource;
/**
 * Concise or explicit WaterBody authoring input for `buildWaterPackOutputs`.
 * Note on island cutouts (`holes`): Ocean island cutouts are authored via a closed `spline` on
 * `type: 'ocean'` (populating interior `holes` in the cooked footprint), whereas `type: 'lake'`
 * triangulates a single closed outer spline without island/exclusion mesh holes.
 */
export type WaterBodySourceInput = ET.WaterBodySource & {
  readonly staticSwitches?: WaterMaterialStaticSwitchOptions;
  readonly materialOverrides?: Partial<Mat.WaterSurfaceNumericParameters>;
  readonly oceanPatchTextureGuid?: string;
};
export type WaterPackSourceEntry =
  | WaterZoneSourceInput
  | WaterWaveSetSourceInput
  | WaterBodySourceInput
  | ET.Asset;
export type WaterPackCookOptions = {
  readonly packageId?: PackageId | string;
  readonly generateWaves?: Val.WaterWaveGenerator;
  readonly includeMaterialClosure?: boolean;
  readonly staticSwitches?: WaterMaterialStaticSwitchOptions;
  readonly normalResolution?: number;
  readonly noiseResolution?: number;
  readonly riverSegmentSlices?: number;
  readonly bodyWorldTransformsM?: Readonly<Record<string, readonly number[]>>;
  readonly zoneWorldTransformsM?: Readonly<Record<string, readonly number[]>>;
  readonly meshes?: Readonly<Record<string, ET.MeshAsset>>;
  readonly readByGuid?: (
    guid: ET.AssetGuid,
  ) => Promise<ET.Result<unknown, unknown>> | ET.Result<unknown, unknown>;
};

type NormalizedSwitches = Readonly<Required<WaterMaterialStaticSwitchOptions>>;
const ORIGIN_XZ: Vec2 = Object.freeze([0.0, 0.0]);
const DEFAULT_WATER_ZONE_EXTENT_M = Object.freeze({ spanXM: 512.0, spanZM: 512.0 });
const DEFAULT_WATER_INFO_RES = Object.freeze({ widthPx: 512, heightPx: 512 });
const DEFAULT_LOCAL_TESS_EXTENT_M: Vec3 = Object.freeze([512.0, 100.0, 512.0]);
/**  Water authoring defaults default ChannelDepth (WaterEditorSettings.cpp:21, 89, 103): River 2.56 m, Lake 5.0 m, Ocean 20.0 m. */
const RIVER_DEFAULT_CHANNEL_DEPTH_M = 2.56;
const LAKE_DEFAULT_CHANNEL_DEPTH_M = 5.0;
const OCEAN_DEFAULT_CHANNEL_DEPTH_M = 20.0;
/**
 *  WaterBody (custom) (WaterBodyCustomComponent.cpp:20-29 & WaterBodyComponent.cpp:562-576):
 * Unauthored Custom spline points carry zero Depth & zero WaterVelocityScalar so GetConstantDepth()
 * falls through cleanly to FixedWaterDepth = 512.0 cm (5.12 m) and WaveVelocityMask stays 0.
 */
const CUSTOM_ZERO_SPLINE_DEFAULTS: ET.WaterSplineMetadataDefaults = Object.freeze({
  depthM: 0.0,
  widthM: 0.0,
  velocityMPerSec: 0.0,
  audioIntensity: 0.0,
});
const DEFAULT_OPEN_SPLINE_POINTS: readonly Spline.WaterSplinePointInput[] = Object.freeze(
  (
    [
      [0, 0, 0],
      [70, 0, -30],
      [65, 0, 65],
    ] as const
  ).map((positionM) => Object.freeze({ positionM })),
);
const PACK_OWNED_DERIVED_BODY_KEYS =
  'riverSegmentMeshGuids visibleMeshGuid waterInfoMeshGuid dilatedWaterInfoMeshGuid collisionMeshGuid waterGeometryVersion oceanCenterM geometryAuthoringWorldMatrixM geometrySnapshot'.split(
    ' ',
  );
const BODY_COOK_ONLY_KEYS = new Set([
  'staticSwitches',
  'materialOverrides',
  'oceanPatchTextureGuid',
  'queryFootprint',
]);

const isRecord = (val: unknown): val is Record<string, unknown> =>
  typeof val === 'object' && val !== null && !Array.isArray(val);
const isPlainObject = (val: unknown): boolean =>
  typeof val === 'object' && val !== null && !Array.isArray(val);
const deriveGuid = (pkg: PackageId, key: string): string =>
  AssetGuid.format(AssetGuid.derive(pkg, key));
const digestOf = (val: unknown): string => ET.sha256(ET.canonicalJson(val));
const withDigest = <Payload extends object>(payload: Payload) =>
  Object.freeze({ version: 1 as const, digest: digestOf(payload), ...payload });
const cookErr = (code: WaterError['code'], expected: string, hint: string) =>
  ET.err<WaterError>({ code, expected, hint });
const freezeClone = <Obj extends object>(obj: Obj): Readonly<Obj> => Object.freeze({ ...obj });

type OmitUndefinedProps<Rec extends Record<string, unknown>> = {
  readonly [K in keyof Rec as undefined extends Rec[K] ? never : K]: Rec[K];
} & {
  readonly [K in keyof Rec as undefined extends Rec[K] ? K : never]?: Exclude<Rec[K], undefined>;
};

function omitUndefined<Rec extends Record<string, unknown>>(
  record: Rec,
  exclude?: ReadonlySet<string>,
): OmitUndefinedProps<Rec> {
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(record)) {
    if (val !== undefined && !exclude?.has(key)) out[key] = val;
  }
  return Object.freeze(out) as OmitUndefinedProps<Rec>;
}

function parseOptionalPackageId(
  input?: PackageId | string,
): ET.Result<PackageId | undefined, WaterError> {
  if (input === undefined) return ET.ok(undefined);
  if (input instanceof Uint8Array) {
    return input.byteLength === 16
      ? ET.ok(input as PackageId)
      : cookErr('invalid-source', '16-byte PackageId', 'supply a valid UUIDv7 PackageId');
  }
  const parsed = PackageId.parse(input);
  return parsed.ok
    ? ET.ok(parsed.value)
    : cookErr('invalid-source', 'valid UUIDv7 Water Pack PackageId', 'supply a valid PackageId');
}

const normalizeSwitches = (sw?: WaterMaterialStaticSwitchOptions): NormalizedSwitches =>
  Object.freeze({
    waterBakedSimulation: sw?.waterBakedSimulation === true,
    waterFluidSimulation: sw?.waterFluidSimulation === true,
    waterOceanPatch: sw?.waterOceanPatch === true,
  });
const ALL_FALSE_SWITCHES = normalizeSwitches();
const switchesEqual = (left: NormalizedSwitches, right: NormalizedSwitches): boolean =>
  left.waterBakedSimulation === right.waterBakedSimulation &&
  left.waterFluidSimulation === right.waterFluidSimulation &&
  left.waterOceanPatch === right.waterOceanPatch;
function formatSwitchSuffix(sw: NormalizedSwitches, requireNonEmpty = false): string {
  const tags = [
    sw.waterBakedSimulation && 'baked',
    sw.waterFluidSimulation && 'fluid',
    sw.waterOceanPatch && 'ocean',
  ].filter(Boolean);
  return tags.length > 0 ? `--${tags.join('-')}` : requireNonEmpty ? '--base' : '';
}

const FAR_MESH_PINNED_OVERRIDES = Object.freeze({
  refractionDepthBiasM: 0.0,
  enableWaves: 0.0,
  enableRiver: 0.0,
  enableOceanFoam: 0.0,
  enableWaveVelocityMask: 0.0,
  causticsMaxIntensity: 0.0,
} satisfies Partial<Mat.WaterSurfaceNumericParameters>);

const FAR_MESH_PINNED_KEYS = new Set<string>(Object.keys(FAR_MESH_PINNED_OVERRIDES));

function findZoneBoundOceanSource(
  zoneGuidLower: string,
  sources: Readonly<Record<string, WaterPackSourceEntry>>,
): WaterBodySourceInput | undefined {
  let zoneCount = 0;
  let explicitMatch: WaterBodySourceInput | undefined;
  let implicitSingleZoneMatch: WaterBodySourceInput | undefined;
  for (const entry of Object.values(sources)) {
    if (!isPlainObject(entry)) continue;
    if (entry.kind === 'water-zone') {
      zoneCount += 1;
      continue;
    }
    if (entry.kind !== 'water-body') continue;
    const body = entry as WaterBodySourceInput;
    if (body.type !== 'ocean') continue;
    const bodyZone = body.zoneGuid?.toLowerCase();
    if (bodyZone === zoneGuidLower) {
      explicitMatch ??= body;
    } else if (bodyZone === undefined) {
      implicitSingleZoneMatch ??= body;
    }
  }
  if (explicitMatch !== undefined) return explicitMatch;
  return zoneCount === 1 ? implicitSingleZoneMatch : undefined;
}

function hasOpticalFarOverrides(
  overrides: Partial<Mat.WaterSurfaceNumericParameters> | undefined,
): boolean {
  if (overrides === undefined) return false;
  for (const [key, value] of Object.entries(overrides)) {
    if (value !== undefined && !FAR_MESH_PINNED_KEYS.has(key)) return true;
  }
  return false;
}

function resolveZoneFarMaterialGuid(
  zoneKey: string,
  rawZone: WaterZoneSourceInput,
  pkg: PackageId | undefined,
  sources: Readonly<Record<string, WaterPackSourceEntry>>,
  ctx: MaterialClosureContext,
): string {
  if (!pkg || rawZone.farExtentM === undefined || rawZone.farMaterialGuid !== undefined) {
    return ctx.farMaterialGuid;
  }
  const ocean = findZoneBoundOceanSource(deriveGuid(pkg, zoneKey).toLowerCase(), sources);
  if (ocean === undefined) return ctx.farMaterialGuid;
  const oceanSwitches = normalizeSwitches({
    ...ctx.options.staticSwitches,
    ...ocean.staticSwitches,
  });
  const farSwitches = normalizeSwitches({
    waterOceanPatch: oceanSwitches.waterOceanPatch,
    waterFluidSimulation: false,
    waterBakedSimulation: false,
  });
  const patch = ocean.oceanPatchTextureGuid;
  const hasOptical = hasOpticalFarOverrides(ocean.materialOverrides);
  if (!hasOptical && !farSwitches.waterOceanPatch && patch === undefined) {
    return ctx.farMaterialGuid;
  }
  const key = `${zoneKey}/material/far-mesh${formatSwitchSuffix(farSwitches)}`;
  if (ctx.outputs[key] === undefined) {
    const textures = patch ? { ...ctx.textures, waterOceanPatchTexture: patch } : ctx.textures;
    const overrides = { ...ocean.materialOverrides, ...FAR_MESH_PINNED_OVERRIDES };
    ctx.outputs[key] = Mat.createWaterMaterialAsset({
      kind: 'far-mesh',
      textures,
      overrides,
      staticSwitches: farSwitches,
    });
  }
  return deriveGuid(pkg, key);
}

function normalizeZoneInput(raw: WaterZoneSourceInput, farDefaultGuid: string): ET.WaterZoneAsset {
  const { extentM, waterInfo: info, farExtentM, farMaterialGuid, ...rest } = raw;
  const localTessellation = info?.localTessellation ?? false;
  const localExtent =
    info?.localExtentM ?? (localTessellation ? DEFAULT_LOCAL_TESS_EXTENT_M : undefined);
  const waterInfo = omitUndefined({
    ...info,
    resolution: info?.resolution ? freezeClone(info.resolution) : DEFAULT_WATER_INFO_RES,
    format: info?.format ?? 'rgba16f',
    blurRadius: info?.blurRadius ?? 1,
    localTessellation,
    localExtentM: localExtent ? Object.freeze([...localExtent] as const) : undefined,
  });
  return omitUndefined({
    ...rest,
    kind: 'water-zone' as const,
    extentM: extentM ? freezeClone(extentM) : DEFAULT_WATER_ZONE_EXTENT_M,
    tileSizeM: raw.tileSizeM ?? 24.0,
    tessellationFactor: raw.tessellationFactor ?? 6,
    lodScale: raw.lodScale ?? 1.0,
    waterInfo,
    farExtentM: farExtentM ? freezeClone(farExtentM) : undefined,
    farMaterialGuid: farMaterialGuid ?? (farExtentM ? farDefaultGuid : undefined),
    farWaterLevelM: raw.farWaterLevelM ?? (raw.farOwnerBodyGuid !== undefined ? 0 : undefined),
  }) as ET.WaterZoneAsset;
}

function normalizeBodySpline(raw: WaterBodySourceInput) {
  const closed = raw.spline?.closed ?? (raw.type === 'lake' || raw.type === 'ocean');
  const hasExplicitSpline = raw.spline !== undefined;
  const defaultPoints =
    raw.type === 'ocean' ? [] : raw.type === 'custom' ? DEFAULT_OPEN_SPLINE_POINTS : undefined;
  const pointsInput = raw.spline?.points ?? defaultPoints;
  if (!pointsInput) {
    return cookErr('invalid-source', `${raw.type} WaterBody spline.points`, 'supply spline.points');
  }
  const authoredDefaults = raw.spline?.metadataDefaults;
  const baseDefaults =
    raw.type === 'custom' ? CUSTOM_ZERO_SPLINE_DEFAULTS : Spline.WATER_SPLINE_CURVE_DEFAULTS;
  const metadataDefaults = authoredDefaults
    ? Object.freeze({ ...baseDefaults, ...authoredDefaults })
    : undefined;
  const compileDefaults =
    metadataDefaults ??
    (raw.type === 'custom' && !hasExplicitSpline ? CUSTOM_ZERO_SPLINE_DEFAULTS : undefined);
  const compiled = Spline.compileWaterSpline(
    omitUndefined({ points: pointsInput, closed, metadataDefaults: compileDefaults }),
  );
  const points = Object.freeze(
    compiled.points.map((point) =>
      point.interpolationMode === 'constant' || point.interpolationMode === 'curve-break'
        ? Object.freeze({ ...point, interpolationMode: 'curve-custom-tangent' as const })
        : (point as ET.WaterSplineSourcePoint),
    ),
  );
  const { closed: _c, points: _p, metadataDefaults: _m, ...splineRest } = raw.spline ?? {};
  const interpolationVersion = raw.spline?.interpolationVersion ?? ('water-spline/2' as const);
  const spline = omitUndefined({
    ...splineRest,
    closed,
    points,
    interpolationVersion,
    metadataDefaults,
  });
  return ET.ok({ compiled, spline: spline as ET.WaterBodyAsset['spline'] });
}

//  WaterBodyCustomComponent.h:24-25 (.cpp:21): CanEverAffectWaterMesh/Info() == false.
const normalizeBodyFlags = (type: WaterBodyType, raw?: Partial<ET.WaterFlags>): ET.WaterFlags =>
  Object.freeze({
    ...raw,
    affectsWaterInfo: type !== 'custom' && (raw?.affectsWaterInfo ?? true),
    affectsWaterMesh: type !== 'custom' && (raw?.affectsWaterMesh ?? true),
    affectsLandscape:
      type === 'custom' ? raw?.affectsLandscape === true : (raw?.affectsLandscape ?? true),
  });

function normalizeCustomBodyCollision(
  raw: WaterBodySourceInput,
  customCollisionMesh?: ET.MeshAsset,
): ET.Result<ET.WaterCollisionSource, WaterError> {
  const col = raw.collision;
  const meshGuid = col?.meshGuid ?? raw.customMeshOverrideGuid;
  if (!col) {
    return ET.ok(
      Object.freeze(
        meshGuid && customCollisionMesh
          ? { type: 'custom-mesh' as const, enabled: true, meshGuid }
          : { type: 'none' as const, enabled: false },
      ),
    );
  }
  const type = col.type ?? (col.enabled === false ? 'none' : 'custom-mesh');
  const enabled = col.enabled ?? type !== 'none';
  if (enabled && type === 'custom-mesh' && (!meshGuid || !customCollisionMesh)) {
    return cookErr('missing-dependency', 'MeshAsset for Custom collision', 'provide mesh asset');
  }
  const resolvedGuid = type === 'custom-mesh' ? meshGuid : col.meshGuid;
  return ET.ok(
    omitUndefined({ ...col, type, enabled, meshGuid: resolvedGuid }) as ET.WaterCollisionSource,
  );
}

function resolveLakeCollisionChannelDepthM(
  raw: WaterBodySourceInput,
  compiledSpline: Spline.CompiledWaterSpline,
): number {
  const eps = Spline.UE_KINDA_SMALL_NUMBER;
  const authoredDepth =
    raw.channelDepthM !== undefined && raw.channelDepthM > 0 ? raw.channelDepthM : undefined;
  const hasExplicitLakeSplineDepth =
    raw.spline?.metadataDefaults?.depthM !== undefined ||
    (raw.spline?.points?.some((pt) => pt.depthM !== undefined) ?? false);
  const splineDepthM = hasExplicitLakeSplineDepth ? compiledSpline.calcBounds().maxDepthM : 0;
  const fallbackDepth = splineDepthM > 0 ? splineDepthM : LAKE_DEFAULT_CHANNEL_DEPTH_M;
  const baseDepthM = authoredDepth ?? fallbackDepth;
  return Math.max(baseDepthM, eps, -Number(raw.collision?.collisionHeightOffsetM ?? 0) + eps);
}

function normalizeBodyCollision(
  raw: WaterBodySourceInput,
  compiledSpline: Spline.CompiledWaterSpline,
  customCollisionMesh?: ET.MeshAsset,
): ET.Result<ET.WaterCollisionSource, WaterError> {
  if (raw.type === 'custom') {
    return normalizeCustomBodyCollision(raw, customCollisionMesh);
  }
  const col = raw.collision;
  //  WaterBodyComponent.cpp:108 & WaterBodyLakeComponent.cpp:208-274: collision defaults to enabled.
  const defaultType =
    raw.type === 'lake' ? 'polygon' : raw.type === 'river' ? 'river-prism' : 'box';
  const enabled = col?.enabled ?? col?.type !== 'none';
  const type = enabled ? (col?.type ?? defaultType) : (col?.type ?? 'none');
  const channelDepthM =
    raw.type === 'lake' && col?.channelDepthM === undefined && type === 'polygon'
      ? resolveLakeCollisionChannelDepthM(raw, compiledSpline)
      : col?.channelDepthM;
  return ET.ok(omitUndefined({ ...col, type, enabled, channelDepthM }) as ET.WaterCollisionSource);
}

interface MaterialClosureContext {
  readonly options: WaterPackCookOptions;
  readonly hasLocalClosure: boolean;
  readonly baseSwitches: NormalizedSwitches;
  readonly textures: Mat.WaterProceduralTextureBindings;
  readonly outputs: Record<string, ET.Asset>;
  readonly materialsByGuid: ReadonlyMap<string, ET.MaterialAsset>;
  readonly baseSlots: (bodyType: WaterBodyType) => Content.WaterContentMaterialSlots;
  readonly farMaterialGuid: string;
}

function initMaterialClosure(
  pkg: PackageId | undefined,
  options: WaterPackCookOptions,
  outputs: Record<string, ET.Asset>,
  materialsByGuid: ReadonlyMap<string, ET.MaterialAsset>,
): ET.Result<MaterialClosureContext, WaterError> {
  if (options.includeMaterialClosure !== true) {
    return ET.ok({
      options,
      hasLocalClosure: false,
      baseSwitches: ALL_FALSE_SWITCHES,
      textures: Content.WATER_CONTENT_TEXTURE_BINDINGS,
      outputs,
      materialsByGuid,
      farMaterialGuid: Content.WaterContent.materials['far-mesh'],
      baseSlots: Content.waterContentMaterialSlots,
    });
  }
  if (!pkg) return cookErr('invalid-source', 'options.packageId for closure', 'pass packageId');
  const baseSwitches = normalizeSwitches(options.staticSwitches);
  const closure = Mat.createWaterMaterialFamilyClosure(pkg, {
    normalResolution: options.normalResolution,
    noiseResolution: options.noiseResolution,
    staticSwitches: baseSwitches,
  });
  Object.assign(outputs, closure.assetsBySourceKey);
  const infoKey = Content.WATER_CONTENT_SOURCE_KEYS.material('water-info');
  const underwaterKey = Content.WATER_CONTENT_SOURCE_KEYS.material('underwater');
  outputs[infoKey] ??= Content.buildWaterInfoMaterialAsset();
  outputs[underwaterKey] ??= Content.buildUnderwaterPostProcessMaterialAsset();
  const waterInfoMaterialGuid = deriveGuid(pkg, infoKey);
  const underwaterPostProcessMaterialGuid = deriveGuid(pkg, underwaterKey);
  const { guids } = closure;
  const fmt = AssetGuid.format;
  const textures: Mat.WaterProceduralTextureBindings = {
    waterNormalTexture: fmt(guids.tilingNormalHeight),
    riverFlowNormalTexture: fmt(guids.riverFlowNormal),
    waterFoamTexture: fmt(guids.foamTiled),
    riverTimeNoiseTexture: fmt(guids.lowResNoise),
    linearRepeatSampler: fmt(guids.sampler),
  };
  const r2lGuid = fmt(guids.riverToLakeTransition);
  const r2oGuid = fmt(guids.riverToOceanTransition);
  const baseSlots = (bodyType: WaterBodyType) =>
    omitUndefined({
      surfaceMaterialGuid: fmt(guids[bodyType]),
      waterInfoMaterialGuid,
      underwaterPostProcessMaterialGuid,
      riverToLakeTransitionMaterialGuid: bodyType === 'river' ? r2lGuid : undefined,
      riverToOceanTransitionMaterialGuid: bodyType === 'river' ? r2oGuid : undefined,
    }) as Content.WaterContentMaterialSlots;
  return ET.ok({
    options,
    hasLocalClosure: true,
    baseSwitches,
    textures,
    outputs,
    materialsByGuid,
    farMaterialGuid: fmt(guids.farMesh),
    baseSlots,
  });
}

function resolveBodyMaterialSlots(
  sourceKey: string,
  raw: WaterBodySourceInput,
  pkg: PackageId,
  ctx: MaterialClosureContext,
): Partial<Content.WaterContentMaterialSlots> & { readonly surfaceMaterialGuid: string } {
  const defaults = ctx.baseSlots(raw.type);
  const bodySwitches = normalizeSwitches({ ...ctx.options.staticSwitches, ...raw.staticSwitches });
  const switchesDiffer = !switchesEqual(bodySwitches, ctx.baseSwitches);
  const scoped = raw.materialOverrides !== undefined || raw.oceanPatchTextureGuid !== undefined;
  const emitVariant = (kind: Mat.WaterMaterialKind, perBody: boolean): string => {
    const suffix = formatSwitchSuffix(bodySwitches, !perBody);
    const key = perBody
      ? `${sourceKey}/material/${kind}${suffix}`
      : `material/water/${kind}${suffix}`;
    if (ctx.outputs[key] === undefined) {
      const patch = raw.oceanPatchTextureGuid;
      const textures = patch ? { ...ctx.textures, waterOceanPatchTexture: patch } : ctx.textures;
      const overrides = perBody ? raw.materialOverrides : undefined;
      ctx.outputs[key] = Mat.createWaterMaterialAsset(
        omitUndefined({ kind, textures, overrides, staticSwitches: bodySwitches }),
      );
    }
    return deriveGuid(pkg, key);
  };
  let surfaceMaterialGuid = defaults.surfaceMaterialGuid;
  if (raw.surfaceMaterialGuid !== undefined) {
    const inBatch = ctx.materialsByGuid.get(raw.surfaceMaterialGuid);
    const merged = inBatch
      ? normalizeSwitches({
          ...inBatch.staticSwitches,
          ...ctx.options.staticSwitches,
          ...raw.staticSwitches,
        })
      : bodySwitches;
    const hasSwitch = raw.staticSwitches !== undefined || ctx.options.staticSwitches !== undefined;
    if (hasSwitch && inBatch && !switchesEqual(merged, normalizeSwitches(inBatch.staticSwitches))) {
      const key = `${sourceKey}/material/surface${formatSwitchSuffix(merged, true)}`;
      ctx.outputs[key] ??= { ...inBatch, staticSwitches: { ...inBatch.staticSwitches, ...merged } };
      surfaceMaterialGuid = deriveGuid(pkg, key);
    } else {
      surfaceMaterialGuid = raw.surfaceMaterialGuid;
    }
  } else if (scoped || switchesDiffer) {
    surfaceMaterialGuid = emitVariant(raw.type, scoped);
  }
  const resolveTransition = (
    kind: 'river-to-lake-transition' | 'river-to-ocean-transition',
    fallback?: string,
  ) =>
    raw.type !== 'river'
      ? undefined
      : scoped || switchesDiffer
        ? emitVariant(kind, scoped)
        : fallback;
  const r2l = resolveTransition(
    'river-to-lake-transition',
    defaults.riverToLakeTransitionMaterialGuid,
  );
  const r2o = resolveTransition(
    'river-to-ocean-transition',
    defaults.riverToOceanTransitionMaterialGuid,
  );
  return omitUndefined({
    surfaceMaterialGuid,
    waterInfoMaterialGuid: raw.waterInfoMaterialGuid ?? defaults.waterInfoMaterialGuid,
    underwaterPostProcessMaterialGuid:
      raw.underwaterPostProcessMaterialGuid ?? defaults.underwaterPostProcessMaterialGuid,
    riverToLakeTransitionMaterialGuid: raw.riverToLakeTransitionMaterialGuid ?? r2l,
    riverToOceanTransitionMaterialGuid: raw.riverToOceanTransitionMaterialGuid ?? r2o,
  });
}

function resolveSimpleQueryRing(
  authored: readonly Vec2[] | undefined,
  geomFootprint: Geo.GeneralPolygon2D,
  bounds: Geo.WaterBodyBounds3D,
): readonly Vec2[] {
  if (authored !== undefined) return authored;
  if (geomFootprint.outer.length >= 3) {
    if (firstRingCrossing(geomFootprint.outer) === undefined) return geomFootprint.outer;
    const dissolved = Geo.offsetGeneralPolygons2D(0.0, [geomFootprint]);
    if (dissolved[0] && dissolved[0].outer.length >= 3) return dissolved[0].outer;
  }
  const { minM, maxM } = bounds;
  const x0 = Number.isFinite(minM[0]) ? minM[0] : -0.5;
  const x1 = Number.isFinite(maxM[0]) && maxM[0] > x0 ? maxM[0] : x0 + 1.0;
  const z0 = Number.isFinite(minM[2]) ? minM[2] : -0.5;
  const z1 = Number.isFinite(maxM[2]) && maxM[2] > z0 ? maxM[2] : z0 + 1.0;
  const pt = (posX: number, posZ: number): Vec2 => Object.freeze([posX, posZ]);
  return Object.freeze([pt(x0, z0), pt(x1, z0), pt(x1, z1), pt(x0, z1)]);
}

//  WaterBodyOceanComponent.cpp:513-516: RelativeLocationToZone =
// (bCenterOnWaterZone && !OwningWaterZone.IsNull()) ? ComponentTransform.InverseTransformPosition(SavedZoneLocation) : Zero.
function resolveOceanCenterXZ(
  raw: WaterBodySourceInput,
  zoneMatM?: readonly number[],
  bodyMatM?: readonly number[],
): ET.Result<Vec2, WaterError> {
  if (!(raw.centerOnWaterZone ?? true)) return ET.ok(ORIGIN_XZ);
  const zXZ =
    zoneMatM?.length === 16 ? ([zoneMatM[12] ?? 0, zoneMatM[14] ?? 0] as const) : undefined;
  const zoneWorldXZ = raw.savedZoneLocationWorldXZ ?? zXZ;
  if (!zoneWorldXZ) return ET.ok(ORIGIN_XZ);
  if (!bodyMatM) {
    return cookErr(
      'invalid-source',
      'authoring Body world transform in options.bodyWorldTransformsM',
      'pass bodyWorldTransformsM when centering Ocean on a world-space WaterZone location',
    );
  }
  if (bodyMatM.length !== 16) {
    return cookErr(
      'invalid-source',
      '16-element authoring Body world transform',
      'pass 4x4 matrix',
    );
  }
  const local = inverseTransformPoint(bodyMatM, [zoneWorldXZ[0], 0.0, zoneWorldXZ[1]]);
  return local
    ? ET.ok(Object.freeze([local[0], local[2]] as const))
    : cookErr('invalid-source', 'invertible authoring Body world transform', 'remove zero scale');
}

function validateRawWaterBodySource(raw: WaterBodySourceInput) {
  if (PACK_OWNED_DERIVED_BODY_KEYS.some((field) => Object.hasOwn(raw, field))) {
    return cookErr(
      'invalid-source',
      'WaterBody source without Pack-owned derived geometry fields',
      'remove pre-cooked derived fields before calling buildWaterPackOutputs',
    );
  }
  if (raw.holes !== undefined) {
    return cookErr(
      'invalid-source',
      'WaterBody without input holes (Lake bodies do not support input holes)',
      'use a closed Ocean spline or WaterExclusionVolume for island or interior cutouts',
    );
  }
  return undefined;
}

interface CookedZoneEntry {
  readonly asset: ET.WaterZoneAsset;
  readonly worldMatrixM?: readonly number[];
}

interface IndexedPackSources {
  readonly meshesByGuid: Map<string, ET.MeshAsset>;
  readonly materialsByGuid: Map<string, ET.MaterialAsset>;
  readonly oceanWaveGuids: Set<string>;
  readonly nonOceanWaveGuids: Set<string>;
}

interface PackExternalResolvers {
  readonly resolveMesh: (guidText?: string) => Promise<ET.MeshAsset | undefined>;
  readonly resolveWaveSet: (
    guidText?: string,
    forOcean?: boolean,
  ) => Promise<ET.WaterWaveSetAsset | undefined>;
  readonly resolveZone: (guidText?: string) => Promise<CookedZoneEntry | undefined>;
}

interface WaterBodyCookContext {
  readonly pkg: PackageId;
  readonly options: WaterPackCookOptions;
  readonly matCtx: MaterialClosureContext;
  readonly zones: ReadonlyMap<string, CookedZoneEntry>;
  readonly resolvers: PackExternalResolvers;
  readonly outputs: Record<string, ET.Asset>;
}

function applyOceanWaveDefaults(
  rawWave: WaterWaveSetSourceInput,
  forOcean: boolean,
): WaterWaveSetSourceInput {
  if (!forOcean) return rawWave;
  const ws = rawWave.waveSource;
  if (!ws || ws.kind === 'predefined' || !isRecord(ws)) return rawWave;
  const genId = ws.generatorId ?? Wv.SIMPLE_GERSTNER_WAVE_GENERATOR_ID;
  const genVer = ws.generatorVersion ?? Wv.SIMPLE_GERSTNER_WAVE_GENERATOR_VERSION;
  if (
    genId !== Wv.SIMPLE_GERSTNER_WAVE_GENERATOR_ID ||
    genVer !== Wv.SIMPLE_GERSTNER_WAVE_GENERATOR_VERSION
  ) {
    return rawWave;
  }
  if (isRecord(ws.generatorConfig) && ws.generatorConfig.smallWaveSteepness !== undefined) {
    return rawWave;
  }
  return Object.freeze({
    ...rawWave,
    waveSource: Object.freeze({
      ...ws,
      generatorConfig: Object.freeze({
        ...(isRecord(ws.generatorConfig) ? ws.generatorConfig : {}),
        smallWaveSteepness: Wv.GERSTNER_WAVES_OCEAN_GENERATOR_DEFAULTS.smallWaveSteepness,
      }),
    }),
  });
}

function indexPackSources(
  sources: Readonly<Record<string, WaterPackSourceEntry>>,
  pkg: PackageId | undefined,
  options: WaterPackCookOptions,
): ET.Result<IndexedPackSources, WaterError> {
  const meshesByGuid = new Map<string, ET.MeshAsset>(
    Object.entries(options.meshes ?? {}).map(([guid, mesh]) => [guid.toLowerCase(), mesh]),
  );
  const materialsByGuid = new Map<string, ET.MaterialAsset>();
  const oceanWaveGuids = new Set<string>();
  const nonOceanWaveGuids = new Set<string>();

  for (const [key, entry] of Object.entries(sources)) {
    if (!isPlainObject(entry)) {
      return cookErr('invalid-source', 'object asset entry', `repair "${key}"`);
    }
    if (entry.kind === 'water-body') {
      const body = entry as WaterBodySourceInput;
      const wg = body.waveSetGuid?.toLowerCase();
      if (wg) {
        if (body.type === 'ocean') oceanWaveGuids.add(wg);
        else nonOceanWaveGuids.add(wg);
      }
    }
    if (!pkg) continue;
    const guid = deriveGuid(pkg, key).toLowerCase();
    if (entry.kind === 'mesh') meshesByGuid.set(guid, entry);
    if (entry.kind === 'material') materialsByGuid.set(guid, entry);
  }

  return ET.ok({ meshesByGuid, materialsByGuid, oceanWaveGuids, nonOceanWaveGuids });
}

function cookNonBodyPackEntries(
  sources: Readonly<Record<string, WaterPackSourceEntry>>,
  pkg: PackageId | undefined,
  options: WaterPackCookOptions,
  matCtx: MaterialClosureContext,
  oceanWaveGuids: ReadonlySet<string>,
  nonOceanWaveGuids: ReadonlySet<string>,
  outputs: Record<string, ET.Asset>,
): ET.Result<
  {
    readonly zones: Map<string, CookedZoneEntry>;
    readonly waveSets: Map<string, ET.WaterWaveSetAsset>;
    readonly bodies: [string, WaterBodySourceInput][];
  },
  WaterError
> {
  const zones = new Map<string, CookedZoneEntry>();
  const waveSets = new Map<string, ET.WaterWaveSetAsset>();
  const bodies: [string, WaterBodySourceInput][] = [];

  for (const [key, entry] of Object.entries(sources)) {
    if (entry.kind === 'water-zone') {
      const rawZone = entry as WaterZoneSourceInput;
      const farDefaultGuid = resolveZoneFarMaterialGuid(key, rawZone, pkg, sources, matCtx);
      const cooked = Val.cookWaterAsset(normalizeZoneInput(rawZone, farDefaultGuid));
      if (!cooked.ok) return cooked;
      const zone = cooked.value as ET.WaterZoneAsset;
      outputs[key] = zone;
      const worldMatrixM = options.zoneWorldTransformsM?.[key];
      if (pkg) {
        zones.set(deriveGuid(pkg, key).toLowerCase(), omitUndefined({ asset: zone, worldMatrixM }));
      }
    } else if (entry.kind === 'water-wave-set') {
      const waveGuid = pkg ? deriveGuid(pkg, key).toLowerCase() : undefined;
      const isOceanOnlyWave =
        waveGuid !== undefined && oceanWaveGuids.has(waveGuid) && !nonOceanWaveGuids.has(waveGuid);
      const cooked = Val.cookWaterAsset(
        applyOceanWaveDefaults(entry as WaterWaveSetSourceInput, isOceanOnlyWave),
        omitUndefined({ generateWaves: options.generateWaves }),
      );
      if (!cooked.ok) return cooked;
      const waveSet = cooked.value as ET.WaterWaveSetAsset;
      outputs[key] = waveSet;
      if (waveGuid) waveSets.set(waveGuid, waveSet);
    } else if (entry.kind === 'water-simulation-recipe') {
      const checked = Val.validateWaterRuntimeAsset(entry);
      if (!checked.ok) return checked;
      outputs[key] = checked.value;
    } else if (entry.kind === 'water-body') {
      bodies.push([key, entry as WaterBodySourceInput]);
    } else {
      outputs[key] = entry as ET.Asset;
    }
  }

  return ET.ok({ zones, waveSets, bodies });
}

function createPackExternalResolvers(
  options: WaterPackCookOptions,
  matCtx: MaterialClosureContext,
  meshesByGuid: Map<string, ET.MeshAsset>,
  waveSets: Map<string, ET.WaterWaveSetAsset>,
  zones: Map<string, CookedZoneEntry>,
): PackExternalResolvers {
  const readExternalByGuid = async (
    guidText?: string,
  ): Promise<Record<string, unknown> | undefined> => {
    if (!guidText || !options.readByGuid) return undefined;
    const parsed = AssetGuid.parse(guidText);
    if (!parsed.ok) return undefined;
    const res = await options.readByGuid(parsed.value as ET.AssetGuid);
    return isRecord(res) && res.ok === true && isRecord(res.value) ? res.value : undefined;
  };
  const resolveMesh = async (guidText?: string): Promise<ET.MeshAsset | undefined> => {
    if (!guidText) return undefined;
    const key = guidText.toLowerCase();
    const cached = meshesByGuid.get(key);
    if (cached) return cached;
    const ext = await readExternalByGuid(guidText);
    if (ext?.kind === 'mesh') {
      const mesh = ext as unknown as ET.MeshAsset;
      meshesByGuid.set(key, mesh);
      return mesh;
    }
    return undefined;
  };
  const resolveWaveSet = async (
    guidText?: string,
    forOcean = false,
  ): Promise<ET.WaterWaveSetAsset | undefined> => {
    if (!guidText) return undefined;
    const key = guidText.toLowerCase();
    const cached = waveSets.get(key);
    if (cached) return cached;
    const ext = await readExternalByGuid(guidText);
    if (ext?.kind !== 'water-wave-set') return undefined;
    const direct = Val.validateWaterRuntimeAsset(ext);
    if (direct.ok && direct.value.kind === 'water-wave-set') {
      waveSets.set(key, direct.value);
      return direct.value;
    }
    const cooked = Val.cookWaterAsset(
      applyOceanWaveDefaults(ext as WaterWaveSetSourceInput, forOcean),
      omitUndefined({ generateWaves: options.generateWaves }),
    );
    if (cooked.ok && cooked.value.kind === 'water-wave-set') {
      waveSets.set(key, cooked.value);
      return cooked.value;
    }
    return undefined;
  };
  const resolveZone = async (guidText?: string): Promise<CookedZoneEntry | undefined> => {
    if (!guidText) return undefined;
    const key = guidText.toLowerCase();
    const cached = zones.get(key);
    if (cached) return cached;
    const ext = await readExternalByGuid(guidText);
    if (ext?.kind !== 'water-zone') return undefined;
    const cooked = Val.cookWaterAsset(
      normalizeZoneInput(ext as WaterZoneSourceInput, matCtx.farMaterialGuid),
    );
    if (!cooked.ok || cooked.value.kind !== 'water-zone') return undefined;
    const entry = { asset: cooked.value };
    zones.set(key, entry);
    return entry;
  };
  return { resolveMesh, resolveWaveSet, resolveZone };
}

function defaultChannelDepthForBodyType(type: WaterBodyType): number | undefined {
  if (type === 'ocean') return OCEAN_DEFAULT_CHANNEL_DEPTH_M;
  if (type === 'lake') return LAKE_DEFAULT_CHANNEL_DEPTH_M;
  if (type === 'river') return RIVER_DEFAULT_CHANNEL_DEPTH_M;
  return undefined;
}

function buildPreGeometryWaterBodySource(
  raw: WaterBodySourceInput,
  spline: ET.WaterBodyAsset['spline'],
  collision: ET.WaterCollisionSource,
  boundZone: CookedZoneEntry | undefined,
  slots: Partial<Content.WaterContentMaterialSlots> & { readonly surfaceMaterialGuid: string },
): ET.WaterBodySource {
  const isOcean = raw.type === 'ocean';
  const rest = omitUndefined(raw as Record<string, unknown>, BODY_COOK_ONLY_KEYS);
  const zoneExtentM = boundZone
    ? Object.freeze([boundZone.asset.extentM.spanXM, boundZone.asset.extentM.spanZM] as const)
    : Geo.WATER_OCEAN_DEFAULT_EXTENT_M;
  const oceanExtentM = isOcean ? (raw.oceanExtentM ?? zoneExtentM) : raw.oceanExtentM;
  const centerOnWaterZone = raw.centerOnWaterZone ?? (isOcean ? true : undefined);
  const ho = raw.heightOffsetM;
  const heightOffsetM =
    isOcean && ho !== undefined && Number.isFinite(ho) && ho >= 0
      ? Geo.clampOceanHeightOffsetM(ho)
      : ho;
  const underwaterSettings = raw.underwaterSettings
    ? (omitUndefined({
        ...ET.WATER_UNDERWATER_POST_PROCESS_DEFAULTS,
        ...omitUndefined(raw.underwaterSettings as Record<string, unknown>),
      }) as ET.WaterBodyAsset['underwaterSettings'])
    : undefined;
  const bodyChannelDepthM =
    raw.channelDepthM ??
    (raw.type === 'lake' ? collision.channelDepthM : undefined) ??
    defaultChannelDepthForBodyType(raw.type);
  return omitUndefined({
    ...rest,
    kind: 'water-body' as const,
    type: raw.type,
    spline,
    baseHeightM: raw.baseHeightM ?? 0.0,
    overlapPriority: raw.overlapPriority ?? 0,
    ...slots,
    underwaterSettings,
    flags: normalizeBodyFlags(raw.type, raw.flags),
    collision,
    channelDepthM: bodyChannelDepthM,
    fixedWaterDepthM: raw.fixedWaterDepthM ?? ET.WATER_BODY_DEFAULT_FIXED_WATER_DEPTH_M,
    targetWaveMaskDepthM:
      raw.targetWaveMaskDepthM ?? ET.WATER_BODY_DEFAULT_TARGET_WAVE_MASK_DEPTH_M,
    shapeDilationM: raw.shapeDilationM ?? ET.WATER_BODY_DEFAULT_SHAPE_DILATION_M,
    oceanExtentM,
    centerOnWaterZone,
    heightOffsetM,
  }) as ET.WaterBodySource;
}

function finalizeCookedWaterBody(
  key: string,
  raw: WaterBodySourceInput,
  pkg: PackageId,
  authored: ET.WaterBodyAsset,
  geom: Geo.WaterBodyGeometry,
  maxWaveM: number,
  oceanCenterM: Vec2,
  bodyMatM: readonly number[] | undefined,
  queryFootprint: readonly Vec2[],
  outputs: Record<string, ET.Asset>,
): ET.Result<ET.WaterBodyAsset, WaterError> {
  const isCustom = raw.type === 'custom';
  const isOcean = raw.type === 'ocean';
  const emitMesh = (subKey: string, mesh: ET.MeshAsset): string => {
    const fullKey = `${key}/${subKey}`;
    outputs[fullKey] = mesh;
    return deriveGuid(pkg, fullKey);
  };
  const emitOptionalMesh = (subKey: string, mesh?: ET.MeshAsset) =>
    mesh ? emitMesh(subKey, mesh) : undefined;
  const visible = raw.renderOptions?.visible !== false;
  const visibleMeshGuid =
    raw.type !== 'river' && !isCustom && visible
      ? emitOptionalMesh('visible-mesh', geom.visibleMesh)
      : undefined;
  const waterInfoMeshGuid = emitOptionalMesh('water-info', geom.waterInfoMesh);
  const dilatedWaterInfoMeshGuid = emitOptionalMesh(
    'water-info-dilated',
    geom.dilatedWaterInfoMesh,
  );
  const riverSegmentMeshGuids =
    raw.type === 'river' && visible
      ? Object.freeze(
          geom.riverSegments.map((seg) =>
            emitMesh(`river-segment/${seg.segmentIndex}`, seg.visibleMesh),
          ),
        )
      : undefined;
  const rawVol = Val.waterQueryVolume({ ...authored, maxWaveHeightOffsetM: maxWaveM });
  const snapOuter =
    geom.queryFootprint.outer.length >= 3 ? geom.queryFootprint.outer : queryFootprint;
  const geometrySnapshot: ET.WaterBodyGeometrySnapshot = Object.freeze({
    queryFootprint: withDigest({ outer: snapOuter, holes: geom.queryFootprint.holes }),
    queryVolume: Object.freeze({ ...rawVol, digest: digestOf(rawVol) }),
    collisionDescriptor: geom.collisionDescriptor ? withDigest(geom.collisionDescriptor) : null,
  });
  const cookedBody = omitUndefined({
    ...authored,
    waterGeometryVersion: 2 as const,
    riverSegmentMeshGuids,
    visibleMeshGuid,
    waterInfoMeshGuid,
    dilatedWaterInfoMeshGuid,
    collisionMeshGuid: emitOptionalMesh('collision-mesh', geom.collisionMesh),
    oceanCenterM: isOcean ? oceanCenterM : undefined,
    geometryAuthoringWorldMatrixM: bodyMatM ? Object.freeze([...bodyMatM]) : undefined,
    geometrySnapshot,
  }) as ET.WaterBodyAsset;
  return Val.validateWaterRuntimeBody(cookedBody);
}

function computeBodyRelativeYawRadians(bodyMatM?: readonly number[]): number {
  return bodyMatM?.length === 16 && Math.hypot(bodyMatM[0] ?? 0, bodyMatM[2] ?? 0) > 1e-8
    ? Math.atan2(bodyMatM[2] ?? 0, bodyMatM[0] ?? 0)
    : 0.0;
}

async function resolveBoundZoneForBody(
  raw: WaterBodySourceInput,
  ctx: WaterBodyCookContext,
): Promise<CookedZoneEntry | undefined> {
  const explicitZone = await ctx.resolvers.resolveZone(raw.zoneGuid);
  if (explicitZone !== undefined) return explicitZone;
  if (raw.type === 'ocean' && raw.zoneGuid === undefined && ctx.zones.size === 1) {
    return ctx.zones.values().next().value;
  }
  return undefined;
}

async function cookWaterBodyEntry(
  key: string,
  raw: WaterBodySourceInput,
  ctx: WaterBodyCookContext,
): Promise<ET.Result<ET.WaterBodyAsset, WaterError>> {
  const rawBodyErr = validateRawWaterBodySource(raw);
  if (rawBodyErr !== undefined) return rawBodyErr;
  const splineRes = normalizeBodySpline(raw);
  if (!splineRes.ok) return splineRes;

  const isCustom = raw.type === 'custom';
  const customOverride = isCustom
    ? await ctx.resolvers.resolveMesh(raw.customMeshOverrideGuid)
    : undefined;
  const colMeshRead = isCustom
    ? await ctx.resolvers.resolveMesh(raw.collision?.meshGuid)
    : undefined;
  const customColMesh = colMeshRead ?? customOverride;
  const { compiled, spline } = splineRes.value;
  const colRes = normalizeBodyCollision(raw, compiled, customColMesh);
  if (!colRes.ok) return colRes;

  const bodyMatM = ctx.options.bodyWorldTransformsM?.[key];
  const isOcean = raw.type === 'ocean';
  const boundZone = await resolveBoundZoneForBody(raw, ctx);
  const centerRes = isOcean
    ? resolveOceanCenterXZ(raw, boundZone?.worldMatrixM, bodyMatM)
    : ET.ok(ORIGIN_XZ);
  if (!centerRes.ok) return centerRes;
  const oceanCenterM = centerRes.value;
  const slots = resolveBodyMaterialSlots(key, raw, ctx.pkg, ctx.matCtx);
  const waveSet = await ctx.resolvers.resolveWaveSet(raw.waveSetGuid, isOcean);
  const maxWaveM = Math.max(
    0.0,
    Wv.waterBodyMaxWaveHeightM(raw.type, waveSet, raw.maxWaveHeightOffsetM ?? 0),
  );
  const relativeYawRadians = computeBodyRelativeYawRadians(bodyMatM);

  const preGeom = buildPreGeometryWaterBodySource(raw, spline, colRes.value, boundZone, slots);
  const { splineToleranceM, collisionToleranceM } = raw.geometryCook ?? {};
  const geomRes = Geo.buildWaterBodyGeometry(
    preGeom,
    omitUndefined({
      maxWaveHeightM: maxWaveM,
      oceanCenterM,
      relativeYawRadians,
      customOverride,
      customCollisionMesh: customColMesh,
      splineToleranceM,
      collisionToleranceM,
      riverSegmentSlices: ctx.options.riverSegmentSlices,
    }),
  );
  if (!geomRes.ok) return geomRes;
  const geom = geomRes.value;
  const queryFootprint = resolveSimpleQueryRing(
    raw.queryFootprint,
    geom.queryFootprint,
    geom.localBoundsM,
  );
  const authored = Object.freeze({ ...preGeom, queryFootprint }) as ET.WaterBodyAsset;
  const authoredCheck = Val.validateWaterAsset(authored);
  if (!authoredCheck.ok) return authoredCheck;

  return finalizeCookedWaterBody(
    key,
    raw,
    ctx.pkg,
    authored,
    geom,
    maxWaveM,
    oceanCenterM,
    bodyMatM,
    queryFootprint,
    ctx.outputs,
  );
}

export async function buildWaterPackOutputs(
  sources: Readonly<Record<string, WaterPackSourceEntry>>,
  options: WaterPackCookOptions = {},
): Promise<ET.Result<Record<string, ET.Asset>, WaterError>> {
  const pkgRes = parseOptionalPackageId(options.packageId);
  if (!pkgRes.ok) return pkgRes;
  const pkg = pkgRes.value;
  const indexedRes = indexPackSources(sources, pkg, options);
  if (!indexedRes.ok) return indexedRes;
  const { meshesByGuid, materialsByGuid, oceanWaveGuids, nonOceanWaveGuids } = indexedRes.value;

  const outputs: Record<string, ET.Asset> = {};
  const matCtxRes = initMaterialClosure(pkg, options, outputs, materialsByGuid);
  if (!matCtxRes.ok) return matCtxRes;
  const matCtx = matCtxRes.value;

  const nonBodyRes = cookNonBodyPackEntries(
    sources,
    pkg,
    options,
    matCtx,
    oceanWaveGuids,
    nonOceanWaveGuids,
    outputs,
  );
  if (!nonBodyRes.ok) return nonBodyRes;
  const { zones, waveSets, bodies } = nonBodyRes.value;
  const resolvers = createPackExternalResolvers(options, matCtx, meshesByGuid, waveSets, zones);

  for (const [key, raw] of bodies) {
    if (!pkg) return cookErr('invalid-source', 'options.packageId for WaterBody', 'pass packageId');
    const cookedRes = await cookWaterBodyEntry(key, raw, {
      pkg,
      options,
      matCtx,
      zones,
      resolvers,
      outputs,
    });
    if (!cookedRes.ok) return cookedRes;
    outputs[key] = cookedRes.value;
  }
  return ET.ok(outputs);
}
