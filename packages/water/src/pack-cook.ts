import type { PackOutput, PackOutputMap } from '@forgeax/engine-pack';
import {
  AssetGuid,
  type AssetGuid as AssetGuidType,
  type PackageId,
} from '@forgeax/engine-pack/source';
import {
  err,
  type MeshAsset,
  ok,
  type Result,
  type WaterBodyCollisionDescriptorV1,
  type WaterBodyCollisionDescriptorV2,
  type WaterBodyGeometrySnapshot,
} from '@forgeax/engine-types';
import { FillRule, type PathsD, unionD } from 'clipper2-ts';
import { copyFrozenWaterPayload } from './asset-payload.js';
import {
  buildWaterBodyGeometry,
  type WaterBodyGeometry,
  waterBodyCollisionDescriptor,
} from './body-geometry.js';
import type { WaterError, WaterWaveSetAsset } from './contracts.js';
import { inverseTransformPoint } from './mesh-transforms.js';
import { requireWaterValue } from './required-value.js';
import {
  cookWaterAsset,
  waterCollisionDescriptorDigest,
  waterMeshFootprintDigest,
  waterQueryFootprintDigest,
  waterQueryVolume,
  waterQueryVolumeDigest,
} from './validate.js';

export type WaterPackCookOptions = Parameters<typeof cookWaterAsset>[1] & {
  readonly packageId?: PackageId;
  readonly readByGuid?: (guid: AssetGuidType) => Promise<Result<PackOutput, unknown>>;
  readonly bodyWorldTransformsM?: Readonly<Record<string, readonly number[]>>;
};

type CookedBodyAsset = Extract<PackOutputMap[string], { kind: 'water-body' }>;
type OutputResolver = (guid: string) => Promise<PackOutput | undefined>;

const DERIVED_BODY_FIELDS = [
  'riverSegmentMeshGuids',
  'visibleMeshGuid',
  'waterInfoMeshGuid',
  'dilatedWaterInfoMeshGuid',
  'brushShapeMeshGuid',
  'collisionMeshGuid',
  'waterGeometryVersion',
  'geometrySnapshot',
] as const;

const invalid = (expected: string, detail?: unknown): WaterError => ({
  code: 'invalid-source',
  expected,
  hint: 'repair the Water source closure and cook it again',
  ...(detail === undefined ? {} : { detail }),
});

const missingMesh = (expected: string, hint: string, detail: string): Result<never, WaterError> =>
  err({ code: 'missing-dependency', expected, hint, detail });

const identityMatrix = Object.freeze([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

function emitTriangleSequence(
  positions: Float32Array,
  vertexCount: number,
  paths: PathsD,
  sequence: readonly number[],
  topology: string,
): boolean {
  if (topology === 'triangle-list' && sequence.length % 3 !== 0) return false;
  const step = topology === 'triangle-list' ? 3 : topology === 'triangle-strip' ? 1 : 0;
  if (step === 0) return true;
  for (let i = 0; i + 2 < sequence.length; i += step) {
    const a = requireWaterValue(sequence[i]),
      b = requireWaterValue(sequence[i + 1]),
      c = requireWaterValue(sequence[i + 2]);
    if (![a, b, c].every((idx) => Number.isSafeInteger(idx) && idx >= 0 && idx < vertexCount))
      return false;
    const pa = {
      x: requireWaterValue(positions[a * 3]),
      y: requireWaterValue(positions[a * 3 + 2]),
    };
    let pb = { x: requireWaterValue(positions[b * 3]), y: requireWaterValue(positions[b * 3 + 2]) };
    let pc = { x: requireWaterValue(positions[c * 3]), y: requireWaterValue(positions[c * 3 + 2]) };
    const area = (pb.x - pa.x) * (pc.y - pa.y) - (pb.y - pa.y) * (pc.x - pa.x);
    if (Math.abs(area) <= 1e-12) continue;
    if (area < 0) [pb, pc] = [pc, pb];
    paths.push([pa, pb, pc]);
  }
  return true;
}

function readPositionBuffer(mesh: MeshAsset): Float32Array | undefined {
  const src = mesh.attributes.position;
  const positions =
    src instanceof Float32Array
      ? src
      : src instanceof ArrayBuffer && src.byteLength % 4 === 0
        ? new Float32Array(src)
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
  const positions = readPositionBuffer(mesh);
  if (!positions) return undefined;
  const vertexCount = positions.length / 3;
  const paths: PathsD = [];
  try {
    let vertexOffset = 0;
    for (const submesh of mesh.submeshes) {
      const tri = submesh.topology === 'triangle-list' || submesh.topology === 'triangle-strip';
      if (mesh.indices) {
        if (!tri) continue;
        const end = submesh.indexOffset + submesh.indexCount;
        if (
          !Number.isSafeInteger(submesh.indexOffset) ||
          !Number.isSafeInteger(submesh.indexCount) ||
          submesh.indexOffset < 0 ||
          end > mesh.indices.length ||
          !emitTriangleSequence(
            positions,
            vertexCount,
            paths,
            Array.from(mesh.indices.subarray(submesh.indexOffset, end)),
            submesh.topology,
          )
        )
          return undefined;
      } else {
        if (
          tri &&
          !emitTriangleSequence(
            positions,
            vertexCount,
            paths,
            Array.from({ length: submesh.vertexCount }, (_, idx) => vertexOffset + idx),
            submesh.topology,
          )
        )
          return undefined;
        vertexOffset += submesh.vertexCount;
        if (vertexOffset > vertexCount) return undefined;
      }
    }
    if (paths.length === 0) return undefined;
    const projected = unionD(paths, [], FillRule.NonZero, 6)
      .filter((ring) => ring.length >= 3)
      .map((ring) => Object.freeze(ring.map(({ x, y }) => Object.freeze([x, y] as const))));
    return projected.length > 0 ? Object.freeze(projected) : undefined;
  } catch {
    return undefined;
  }
}

function publishCollisionDescriptor(
  asset: Parameters<typeof waterCollisionDescriptorDigest>[0],
  collision: ReturnType<typeof waterBodyCollisionDescriptor>,
): WaterBodyGeometrySnapshot['collisionDescriptor'] {
  if (collision === null) return null;
  if (collision.riverSegmentConvexTopCapVertexIndices !== undefined) {
    if (collision.riverSegmentConvexes === undefined)
      throw new Error('River cap roles require their cooker-owned convex geometry');
    const descriptor: Omit<WaterBodyCollisionDescriptorV2, 'digest'> = {
      version: 2,
      footprint: collision.footprint,
      minimumYM: collision.minimumYM,
      maximumYM: collision.maximumYM,
      riverSegmentConvexes: collision.riverSegmentConvexes,
      riverSegmentConvexTopCapVertexIndices: collision.riverSegmentConvexTopCapVertexIndices,
    };
    return { ...descriptor, digest: waterCollisionDescriptorDigest(asset, descriptor) };
  }
  const { riverSegmentConvexTopCapVertexIndices: _roles, ...geometry } = collision;
  const descriptor: Omit<WaterBodyCollisionDescriptorV1, 'digest'> = { version: 1, ...geometry };
  return { ...descriptor, digest: waterCollisionDescriptorDigest(asset, descriptor) };
}

async function resolveBodyCustomMeshes(
  sourceKey: string,
  asset: CookedBodyAsset,
  resolve: OutputResolver,
): Promise<Result<{ customOverride?: MeshAsset; customCollisionMesh?: MeshAsset }, WaterError>> {
  if (
    asset.type === 'custom' &&
    (asset.flags.affectsWaterInfo || asset.flags.affectsWaterMesh) &&
    !asset.customMeshOverrideGuid
  )
    return err(
      invalid(
        'Custom WaterInfo or WaterMesh participation requires customMeshOverrideGuid',
        sourceKey,
      ),
    );
  let customOverride: MeshAsset | undefined;
  if (asset.customMeshOverrideGuid) {
    const resolved = await resolve(asset.customMeshOverrideGuid);
    if (resolved?.kind !== 'mesh')
      return missingMesh(
        'resolved MeshAsset for customMeshOverrideGuid',
        'include or read the Custom body override MeshAsset in the Pack closure',
        asset.customMeshOverrideGuid,
      );
    customOverride = resolved as MeshAsset;
  }
  let customCollisionMesh: MeshAsset | undefined;
  if (
    asset.collision.type === 'custom-mesh' &&
    asset.collision.enabled &&
    asset.collision.meshGuid
  ) {
    const resolved = await resolve(asset.collision.meshGuid);
    if (resolved?.kind !== 'mesh')
      return missingMesh(
        'resolved MeshAsset for collision.meshGuid',
        'include or read the Custom collision MeshAsset in the Pack closure',
        asset.collision.meshGuid,
      );
    customCollisionMesh = resolved as MeshAsset;
  }
  return ok({
    ...(customOverride === undefined ? {} : { customOverride }),
    ...(customCollisionMesh === undefined ? {} : { customCollisionMesh }),
  });
}

function resolveBodyAuthoringFrame(
  sourceKey: string,
  asset: CookedBodyAsset,
  options: WaterPackCookOptions,
): Result<{ bodyWorldMatrixM?: readonly number[]; authoredAsset: CookedBodyAsset }, WaterError> {
  const needsMatrix =
    asset.type === 'river' ||
    asset.type === 'lake' ||
    (asset.type === 'ocean' && asset.centerOnWaterZone !== false);
  const bodyWorldMatrixM =
    options.bodyWorldTransformsM?.[sourceKey] ?? (needsMatrix ? identityMatrix : undefined);
  if (
    bodyWorldMatrixM &&
    (bodyWorldMatrixM.length !== 16 || !Array.from(bodyWorldMatrixM).every(Number.isFinite))
  )
    return err(
      invalid('finite 4x4 authoring Body world transform', { sourceKey, bodyWorldMatrixM }),
    );
  let authoredAsset = asset;
  if (asset.type === 'ocean') {
    const saved = asset.savedZoneLocationWorldXZ;
    const centerOnZone = asset.centerOnWaterZone !== false;
    let oceanCenterM: readonly [number, number] = [0, 0];
    if (centerOnZone && asset.zoneGuid && !saved)
      return err(
        invalid('savedZoneLocationWorldXZ for a Zone-centered Ocean', {
          sourceKey,
          zoneGuid: asset.zoneGuid,
        }),
      );
    if (centerOnZone && saved) {
      const worldMatrix = options.bodyWorldTransformsM?.[sourceKey];
      if (!worldMatrix)
        return err(
          invalid('authoring Body world transform when cooking a saved world-space Ocean center', {
            sourceKey,
            savedZoneLocationWorldXZ: saved,
          }),
        );
      const local = inverseTransformPoint(worldMatrix, [
        saved[0],
        requireWaterValue(worldMatrix[13]),
        saved[1],
      ]);
      if (!local)
        return err(
          invalid('invertible authoring Body world transform for saved Ocean center', {
            sourceKey,
            worldMatrix,
          }),
        );
      oceanCenterM = [local[0], local[2]];
    }
    authoredAsset = Object.freeze({ ...asset, oceanCenterM });
  }
  if (bodyWorldMatrixM && needsMatrix)
    authoredAsset = Object.freeze({
      ...authoredAsset,
      geometryAuthoringWorldMatrixM: Object.freeze([...bodyWorldMatrixM]),
    });
  return ok({
    ...(bodyWorldMatrixM === undefined ? {} : { bodyWorldMatrixM }),
    authoredAsset,
  });
}

function captureBodyGeometrySnapshot(
  sourceKey: string,
  asset: CookedBodyAsset,
  authoredAsset: CookedBodyAsset,
  acceptedGeometry: WaterBodyGeometry,
  bodyWorldMatrixM: readonly number[] | undefined,
  customOverride?: MeshAsset,
  customCollisionMesh?: MeshAsset,
): Result<WaterBodyGeometrySnapshot, WaterError> {
  const queryFootprint = {
    version: 1 as const,
    outer: acceptedGeometry.queryFootprint.outer,
    holes: acceptedGeometry.queryFootprint.holes,
  };
  const publishedCollision = publishCollisionDescriptor(
    asset,
    waterBodyCollisionDescriptor(authoredAsset, undefined, customCollisionMesh, bodyWorldMatrixM),
  );
  const queryVolume = waterQueryVolume(authoredAsset);
  const rings =
    authoredAsset.type === 'custom' && authoredAsset.flags.affectsWaterMesh && customOverride
      ? projectCustomMeshFootprint(customOverride)
      : undefined;
  if (authoredAsset.type === 'custom' && authoredAsset.flags.affectsWaterMesh && !rings)
    return err(
      invalid('Custom WaterMesh override with a non-degenerate projected triangle footprint', {
        sourceKey,
        customMeshOverrideGuid: authoredAsset.customMeshOverrideGuid,
      }),
    );
  return ok(
    copyFrozenWaterPayload({
      queryFootprint: {
        ...queryFootprint,
        digest: waterQueryFootprintDigest(authoredAsset, queryFootprint, {
          ...(authoredAsset.type !== 'ocean' || authoredAsset.oceanCenterM === undefined
            ? {}
            : { oceanCenterM: authoredAsset.oceanCenterM }),
          ...(authoredAsset.geometryAuthoringWorldMatrixM === undefined
            ? {}
            : { geometryAuthoringWorldMatrixM: authoredAsset.geometryAuthoringWorldMatrixM }),
        }),
      },
      queryVolume: { ...queryVolume, digest: waterQueryVolumeDigest(asset, queryVolume) },
      ...(rings
        ? {
            waterMeshFootprint: {
              version: 1 as const,
              rings,
              digest: waterMeshFootprintDigest(authoredAsset, { version: 1, rings }),
            },
          }
        : {}),
      collisionDescriptor: publishedCollision,
    }),
  );
}

function publishBodyDerivedOutputs(
  output: Record<string, PackOutputMap[string]>,
  packageId: PackageId,
  sourceKey: string,
  asset: CookedBodyAsset,
  authoredAsset: CookedBodyAsset,
  acceptedGeometry: WaterBodyGeometry,
  geometrySnapshot: WaterBodyGeometrySnapshot,
): Result<void, WaterError> {
  const staticMaterial = AssetGuid.parse(asset.lodMaterialGuid ?? asset.surfaceMaterialGuid);
  if (!staticMaterial.ok)
    return err(invalid('valid generated static Water material GUID', { sourceKey }));
  const staticMesh = (mesh: MeshAsset): MeshAsset =>
    Object.freeze({
      ...mesh,
      materialSlots: Object.freeze(
        mesh.materialSlots.map((slot) =>
          Object.freeze({ ...slot, defaultMaterial: staticMaterial.value }),
        ),
      ),
    });
  const publishMesh = (suffix: string, mesh: MeshAsset): string => {
    const key = `${sourceKey}/${suffix}`;
    if (Object.hasOwn(output, key)) throw new Error(`Water output key collision: ${key}`);
    const guid = AssetGuid.format(AssetGuid.derive(packageId, key));
    output[key] = mesh;
    return guid;
  };
  try {
    const guids: Record<string, unknown> = {};
    if (asset.type === 'river' && asset.renderOptions?.visible !== false)
      guids.riverSegmentMeshGuids = Object.freeze(
        acceptedGeometry.riverSegments.map((s, i) =>
          publishMesh(`river-segment/${i}`, staticMesh(s.visibleMesh)),
        ),
      );
    else if (asset.type === 'custom' && asset.customMeshOverrideGuid)
      guids.visibleMeshGuid = asset.customMeshOverrideGuid;
    else if (asset.renderOptions?.visible !== false && acceptedGeometry.visibleMesh)
      guids.visibleMeshGuid = publishMesh('visible-mesh', staticMesh(acceptedGeometry.visibleMesh));
    if (acceptedGeometry.waterInfoMesh)
      guids.waterInfoMeshGuid = publishMesh('water-info', acceptedGeometry.waterInfoMesh);
    if (acceptedGeometry.dilatedWaterInfoMesh)
      guids.dilatedWaterInfoMeshGuid = publishMesh(
        'water-info-dilated',
        acceptedGeometry.dilatedWaterInfoMesh,
      );
    if (acceptedGeometry.brushShapeMesh)
      guids.brushShapeMeshGuid = publishMesh('brush-shape', acceptedGeometry.brushShapeMesh);
    if (acceptedGeometry.collisionMesh && asset.collision.type !== 'custom-mesh')
      guids.collisionMeshGuid = publishMesh('collision', acceptedGeometry.collisionMesh);
    output[sourceKey] = Object.freeze({
      ...authoredAsset,
      ...guids,
      waterGeometryVersion: 2 as const,
      geometrySnapshot,
    });
    return ok(undefined);
  } catch (cause) {
    return err(invalid('unique Water-derived Pack output sourceKeys', String(cause)));
  }
}

async function validateBodyWaveBound(
  sourceKey: string,
  asset: CookedBodyAsset,
  resolve: OutputResolver,
): Promise<Result<void, WaterError>> {
  if (asset.type === 'river' || !asset.waveSetGuid) return ok(undefined);
  const resolved = await resolve(asset.waveSetGuid);
  if (resolved?.kind !== 'water-wave-set') return ok(undefined);
  const waves = resolved as WaterWaveSetAsset;
  const offset = asset.maxWaveHeightOffsetM ?? 0;
  return asset.maxWaveHeightM < waves.maxWaveHeightM + offset
    ? err(
        invalid(
          'Body maxWaveHeightM covering the WaveSet bound and authored component-bound offset',
          {
            sourceKey,
            maxWaveHeightM: asset.maxWaveHeightM,
            waveSetBoundM: waves.maxWaveHeightM,
            maxWaveHeightOffsetM: offset,
          },
        ),
      )
    : ok(undefined);
}

/** Cook Water assets and their GUID-linked geometry outputs in one Pack build map. */
export async function buildWaterPackOutputs(
  sources: Readonly<Record<string, unknown>>,
  options: WaterPackCookOptions = {},
): Promise<Result<PackOutputMap, WaterError>> {
  const output: Record<string, PackOutputMap[string]> = {};
  const bodies: { sourceKey: string; asset: CookedBodyAsset }[] = [];
  for (const [sourceKey, source] of Object.entries(sources)) {
    if (!sourceKey.trim()) return err(invalid('non-empty Pack sourceKey'));
    const cooked = cookWaterAsset(source, options);
    if (!cooked.ok) return cooked;
    if (
      cooked.value.kind === 'water-body' &&
      DERIVED_BODY_FIELDS.some((field) => Object.hasOwn(source as object, field))
    )
      return err(invalid('derived Water geometry GUIDs generated by the Pack cooker', sourceKey));
    output[sourceKey] = cooked.value;
    if (cooked.value.kind === 'water-body') bodies.push({ sourceKey, asset: cooked.value });
  }
  const resolve: OutputResolver = async (guid) => {
    if (options.packageId)
      for (const [key, value] of Object.entries(output))
        if (
          AssetGuid.format(AssetGuid.derive(options.packageId, key)).toLowerCase() ===
          guid.toLowerCase()
        )
          return value;
    if (!options.readByGuid) return undefined;
    const parsed = AssetGuid.parse(guid);
    if (!parsed.ok) return undefined;
    const read = await options.readByGuid(parsed.value);
    return read.ok ? read.value : undefined;
  };
  for (const { sourceKey, asset } of bodies) {
    if (!options.packageId)
      return err(invalid('Pack packageId when publishing Water geometry outputs', sourceKey));
    const waveBound = await validateBodyWaveBound(sourceKey, asset, resolve);
    if (!waveBound.ok) return waveBound;
    const meshes = await resolveBodyCustomMeshes(sourceKey, asset, resolve);
    if (!meshes.ok) return meshes;
    const { customOverride, customCollisionMesh } = meshes.value;
    const frame = resolveBodyAuthoringFrame(sourceKey, asset, options);
    if (!frame.ok) return frame;
    const { bodyWorldMatrixM, authoredAsset } = frame.value;
    const geometry = buildWaterBodyGeometry(authoredAsset, {
      ...(bodyWorldMatrixM ? { bodyWorldMatrixM } : {}),
      ...(authoredAsset.type === 'ocean' && authoredAsset.oceanCenterM
        ? { oceanCenterM: authoredAsset.oceanCenterM }
        : {}),
      ...(customOverride ? { customOverride } : {}),
      ...(customCollisionMesh ? { customCollisionMesh } : {}),
    });
    if (!geometry.ok)
      return err(invalid(geometry.error.expected, { sourceKey, cause: geometry.error.detail }));
    const snapshot = captureBodyGeometrySnapshot(
      sourceKey,
      asset,
      authoredAsset,
      geometry.value,
      bodyWorldMatrixM,
      customOverride,
      customCollisionMesh,
    );
    if (!snapshot.ok) return snapshot;
    const published = publishBodyDerivedOutputs(
      output,
      options.packageId,
      sourceKey,
      asset,
      authoredAsset,
      geometry.value,
      snapshot.value,
    );
    if (!published.ok) return published;
  }
  return ok(Object.freeze(output));
}
