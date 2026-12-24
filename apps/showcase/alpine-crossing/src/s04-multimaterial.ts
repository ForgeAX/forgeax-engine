import type { AssetRegistry } from '@forgeax/engine/assets-runtime';
import type { EntityHandle, World } from '@forgeax/engine/ecs';
import {
  createBoxGeometry,
  deriveVertexLayoutProjectionFromMask,
  meshAttributeLayout,
} from '@forgeax/engine/geometry';
import { decodeClusterLodBin } from '@forgeax/engine/pack';
import {
  Materials,
  MeshFilter,
  MeshRenderer,
  Visibility,
  VisibilityStateValue,
} from '@forgeax/engine/render';
import { Name, propagateTransforms, Transform } from '@forgeax/engine/scene';
import type { AssetHandle, MaterialAsset, MeshAsset, TextureAsset } from '@forgeax/engine/types';
import { type FreeCameraPose, poseFromLookAt } from './drive';

export type S04MeshMode = 'clustered' | 'ordinary-reference';
export type S04MaterialVariant =
  | 'default-two-tone'
  | 'swapped-house2-gold'
  | 'incompatible-dpdx-roof'
  | 'incompatible-alpha-clip-roof'
  | 'overflow-near-house';

export function isS04MultimaterialRequested(): boolean {
  return new URLSearchParams(location.search).get('s04') === '1';
}

const S04_DPDX_ROOF_WGSL = `
#define_import_path s04_alpine::dpdx_roof
#import forgeax_material::surface_v1::{SurfaceInput, SurfaceData}

fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
  let grad = clamp(abs(dpdx(input.positionWS.x)) * 8.0, 0.0, 0.25);
  return SurfaceData(
    vec3<f32>(0.85, 0.45 + grad, 0.12),
    normalize(input.vertexNormalWS),
    0.05,
    0.55,
    vec3<f32>(0.0),
    1.0,
    1.0,
    0.0,
    0.0,
  );
}
`;

function registerDirectDpdxMaterial(assets: AssetRegistry): AssetHandle<'material'> {
  const mat = Materials.standard({
    surfaceModule: 's04_alpine::dpdx_roof',
    parameters: [],
    values: {},
  });
  const syntheticId = 900_401;
  const handle = syntheticId as unknown as AssetHandle<'material'>;
  const okVoid = { ok: true as const, value: undefined, unwrap: () => undefined };
  Object.defineProperty(assets, 'shaderRegistry', {
    value: {
      materialParamSchemaProjection: () => undefined,
      shaderTemplateSources: () => ({ 's04_alpine::dpdx_roof': S04_DPDX_ROOF_WGSL }),
    },
    configurable: true,
  });
  const origProj = assets.getMaterialProjectionForPayload.bind(assets);
  assets.getMaterialProjectionForPayload = (payload: MaterialAsset) =>
    payload === mat ? undefined : origProj(payload);
  for (const method of ['validate', 'retain', 'release'] as const) {
    const orig = assets[method].bind(assets) as (h: AssetHandle) => unknown;
    (assets as unknown as Record<string, unknown>)[method] = (h: AssetHandle) =>
      Number(h) === syntheticId ? okVoid : orig(h);
  }
  const origRev = assets.revision.bind(assets);
  assets.revision = ((h: AssetHandle) =>
    Number(h) === syntheticId ? { ok: true as const, value: 1 } : origRev(h)) as typeof assets.revision;
  const origSnap = assets.snapshot.bind(assets);
  assets.snapshot = ((h: AssetHandle) =>
    Number(h) === syntheticId
      ? {
          ok: true as const,
          value: { read: () => ({ ok: true as const, value: mat }), dispose: () => {} },
        }
      : origSnap(h)) as typeof assets.snapshot;
  return handle;
}

function createCheckerTexture(
  c0: readonly [number, number, number],
  c1: readonly [number, number, number],
): TextureAsset {
  const width = 8;
  const height = 8;
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const pick = ((x >>> 1) + (y >>> 1)) % 2 === 0 ? c0 : c1;
      const o = (y * width + x) * 4;
      data[o] = pick[0];
      data[o + 1] = pick[1];
      data[o + 2] = pick[2];
      data[o + 3] = 255;
    }
  }
  return {
    kind: 'texture',
    shape: { viewDimension: '2d', extent: { width, height } },
    format: 'rgba8unorm',
    colorSpace: 'linear',
    mips: { kind: 'none' },
    data,
  };
}

function decodeMultiSectionClodAsset(
  data: ArrayBuffer,
  label: string,
  category: string,
  includeClusterPayload: boolean,
): MeshAsset {
  const clusterLod = new Uint8Array(data);
  const decoded = decodeClusterLodBin(clusterLod).unwrap();
  const { header, vertexBytes, fallbackIndices, fallbackSubmeshes, materialSlots } = decoded;
  const layout = deriveVertexLayoutProjectionFromMask(header.attributeMask).unwrap();
  const vCopy = vertexBytes.slice();
  const iCopy = fallbackIndices.slice();
  return {
    kind: 'mesh',
    attributeStorage: 'interleaved',
    vertices: new Float32Array(vCopy.buffer, vCopy.byteOffset, vCopy.byteLength / 4),
    indices: iCopy,
    ...(includeClusterPayload ? { clusterLod } : {}),
    attributes: meshAttributeLayout(layout),
    aabb: Float32Array.of(...header.boundsMin, ...header.boundsMax),
    submeshes: fallbackSubmeshes.map((sub) => ({
      indexOffset: sub.firstIndex,
      indexCount: sub.indexCount,
      materialSlot: sub.materialSlot,
      topology: 'triangle-list' as const,
      vertexCount: header.vertexCount,
    })),
    materialSlots: materialSlots.map((slot, idx) => ({
      slotName: `${label}:slot${slot}_${idx === 0 ? 'wall' : 'roof'}`,
    })),
    geometryProvenance: {
      assetLabel: includeClusterPayload ? label : `${label}_ordinary_ref`,
      category,
      sourceDownloadKey: `${label}.clod`,
      downloadedSourceBytes: data.byteLength,
      decodedOrGeneratedBytes: vertexBytes.byteLength + fallbackIndices.byteLength,
      transientInFlightPeakBytes: 'unknown',
      fileBytes: data.byteLength,
      ...(includeClusterPayload
        ? {}
        : { ordinaryReason: 's04-ordinary-reference-baseline' }),
    },
  };
}

export function createAlpineS04MultimaterialHarness(args: {
  readonly world: World;
  readonly assets: AssetRegistry;
  readonly expectedObjectKeys: string[];
  readonly expectedMaterialSlots: Map<string, readonly number[]>;
}) {
  let active = false;
  let meshMode: S04MeshMode = 'clustered';
  let variant: S04MaterialVariant = 'default-two-tone';
  let terraceEntity: EntityHandle | undefined;
  let pedestalEntity: EntityHandle | undefined;
  let house1Entity: EntityHandle | undefined;
  let house2Entity: EntityHandle | undefined;

  let pedClodHandle: AssetHandle<'mesh'> | undefined;
  let pedOrdHandle: AssetHandle<'mesh'> | undefined;
  let houseClodHandle: AssetHandle<'mesh'> | undefined;
  let houseOrdHandle: AssetHandle<'mesh'> | undefined;

  let redWallMat: AssetHandle<'material'> | undefined;
  let blueRoofMat: AssetHandle<'material'> | undefined;
  let goldMat: AssetHandle<'material'> | undefined;
  let dpdxRoofMat: AssetHandle<'material'> | undefined;
  let alphaClipRoofMat: AssetHandle<'material'> | undefined;

  const defaultCameraPose: FreeCameraPose = poseFromLookAt(
    [-91.9, 68.2, 141.6],
    [-91.9, 64.5, 127.8],
    46,
  );
  const overflowCameraPose: FreeCameraPose = poseFromLookAt(
    [-95.2, 66.2, 136.4],
    [-95.2, 64.3, 127.8],
    48,
  );

  const registerEntity = (entity: EntityHandle, mesh: MeshAsset) => {
    const key = `entity:${Number(entity)}`;
    args.expectedObjectKeys.push(key);
    args.expectedMaterialSlots.set(
      key,
      mesh.submeshes.map((sub, idx) => sub.materialSlot ?? idx),
    );
  };

  async function install(): Promise<void> {
    if (active) return;
    const [houseBuf, pedBuf] = await Promise.all([
      fetch('data/two-tone-house.clod').then((r) => {
        if (!r.ok) throw new Error(`Missing data/two-tone-house.clod (${r.status})`);
        return r.arrayBuffer();
      }),
      fetch('data/s04-pedestal.clod').then((r) => {
        if (!r.ok) throw new Error(`Missing data/s04-pedestal.clod (${r.status})`);
        return r.arrayBuffer();
      }),
    ]);
    const houseClodMesh = decodeMultiSectionClodAsset(
      houseBuf,
      's04_two_tone_house',
      'building',
      true,
    );
    const houseOrdMesh = decodeMultiSectionClodAsset(
      houseBuf,
      's04_two_tone_house',
      'building',
      false,
    );
    const pedClodMesh = decodeMultiSectionClodAsset(pedBuf, 's04_pedestal', 'stone', true);
    const pedOrdMesh = decodeMultiSectionClodAsset(pedBuf, 's04_pedestal', 'stone', false);
    const terraceBox = createBoxGeometry(26, 1.0, 22).unwrap();
    const terraceMesh: MeshAsset = {
      ...terraceBox,
      geometryProvenance: {
        assetLabel: 's04_terrace_receiver',
        category: 'terrain',
        ordinaryReason: 's04-shadow-receiver-slab',
      },
    };

    const wallTex = args.assets
      .create(createCheckerTexture([255, 224, 220], [228, 250, 228]))
      .unwrap();
    const roofTex = args.assets
      .create(createCheckerTexture([220, 236, 255], [248, 240, 222]))
      .unwrap();
    redWallMat = args.assets
      .create(
        Materials.standard({
          baseColor: [0.88, 0.18, 0.15, 1],
          baseColorTexture: wallTex,
          roughness: 0.72,
          metallic: 0.04,
        }),
      )
      .unwrap();
    blueRoofMat = args.assets
      .create(
        Materials.standard({
          baseColor: [0.15, 0.34, 0.88, 1],
          baseColorTexture: roofTex,
          roughness: 0.56,
          metallic: 0.08,
        }),
      )
      .unwrap();
    goldMat = args.assets
      .create(
        Materials.standard({
          baseColor: [0.92, 0.76, 0.2, 1],
          roughness: 0.44,
          metallic: 0.24,
        }),
      )
      .unwrap();
    dpdxRoofMat = registerDirectDpdxMaterial(args.assets);
    alphaClipRoofMat = args.assets
      .create(
        Materials.standard({
          baseColor: [0.22, 0.78, 0.36, 1],
          alphaCutoff: 0.5,
          roughness: 0.65,
        }),
      )
      .unwrap();
    const terraceMat = args.assets
      .create(Materials.standard({ baseColor: [0.74, 0.76, 0.79, 1], roughness: 0.9 }))
      .unwrap();

    const terraceHandle = args.assets.create(terraceMesh).unwrap();
    pedClodHandle = args.assets.create(pedClodMesh).unwrap();
    pedOrdHandle = args.assets.create(pedOrdMesh).unwrap();
    houseClodHandle = args.assets.create(houseClodMesh).unwrap();
    houseOrdHandle = args.assets.create(houseOrdMesh).unwrap();

    terraceEntity = args.world
      .spawn(
        { component: Name, data: { value: 's04:terrace-shadow-receiver' } },
        { component: Transform, data: { pos: Float32Array.of(-91.9, 62.0, 128.0) } },
        { component: MeshFilter, data: { assetHandle: terraceHandle } },
        { component: MeshRenderer, data: { materials: [terraceMat] } },
        { component: Visibility, data: { state: VisibilityStateValue.visible } },
      )
      .unwrap();
    registerEntity(terraceEntity, terraceMesh);

    pedestalEntity = args.world
      .spawn(
        { component: Name, data: { value: 's04:preceding-pedestal#0' } },
        { component: Transform, data: { pos: Float32Array.of(-91.9, 63.2, 132.0) } },
        { component: MeshFilter, data: { assetHandle: pedClodHandle } },
        { component: MeshRenderer, data: { materials: [goldMat] } },
        { component: Visibility, data: { state: VisibilityStateValue.visible } },
      )
      .unwrap();
    registerEntity(pedestalEntity, pedClodMesh);

    house1Entity = args.world
      .spawn(
        { component: Name, data: { value: 's04:house-1-red-wall-blue-roof' } },
        { component: Transform, data: { pos: Float32Array.of(-95.4, 62.5, 127.8) } },
        { component: MeshFilter, data: { assetHandle: houseClodHandle } },
        { component: MeshRenderer, data: { materials: [redWallMat, blueRoofMat] } },
        { component: Visibility, data: { state: VisibilityStateValue.visible } },
      )
      .unwrap();
    registerEntity(house1Entity, houseClodMesh);

    house2Entity = args.world
      .spawn(
        { component: Name, data: { value: 's04:house-2-blue-wall-red-roof' } },
        { component: Transform, data: { pos: Float32Array.of(-88.4, 62.5, 127.8) } },
        { component: MeshFilter, data: { assetHandle: houseClodHandle } },
        { component: MeshRenderer, data: { materials: [blueRoofMat, redWallMat] } },
        { component: Visibility, data: { state: VisibilityStateValue.visible } },
      )
      .unwrap();
    registerEntity(house2Entity, houseClodMesh);
    propagateTransforms(args.world).unwrap();
    active = true;
  }

  function setMeshMode(next: S04MeshMode): void {
    if (!active || !pedestalEntity || !house1Entity || !house2Entity) return;
    if (!pedClodHandle || !pedOrdHandle || !houseClodHandle || !houseOrdHandle) return;
    meshMode = next;
    const pedTarget = next === 'clustered' ? pedClodHandle : pedOrdHandle;
    const houseTarget = next === 'clustered' ? houseClodHandle : houseOrdHandle;
    args.world.set(pedestalEntity, MeshFilter, { assetHandle: pedTarget }).unwrap();
    args.world.set(house1Entity, MeshFilter, { assetHandle: houseTarget }).unwrap();
    args.world.set(house2Entity, MeshFilter, { assetHandle: houseTarget }).unwrap();
  }

  function applyVariantPositions(next: S04MaterialVariant): void {
    if (!house1Entity || !house2Entity) return;
    if (next === 'overflow-near-house') {
      args.world
        .set(house1Entity, Transform, { pos: Float32Array.of(-95.2, 62.5, 127.8) })
        .unwrap();
      args.world
        .set(house2Entity, Transform, { pos: Float32Array.of(-88.0, 62.5, 92.0) })
        .unwrap();
    } else {
      args.world
        .set(house1Entity, Transform, { pos: Float32Array.of(-95.4, 62.5, 127.8) })
        .unwrap();
      args.world
        .set(house2Entity, Transform, { pos: Float32Array.of(-88.4, 62.5, 127.8) })
        .unwrap();
    }
    propagateTransforms(args.world).unwrap();
  }

  function setMaterialVariant(next: S04MaterialVariant): void {
    if (!active || !house1Entity || !house2Entity) return;
    if (!redWallMat || !blueRoofMat || !goldMat || !dpdxRoofMat || !alphaClipRoofMat) return;
    variant = next;
    args.world.set(house1Entity, MeshRenderer, { materials: [redWallMat, blueRoofMat] }).unwrap();
    const h2Mats =
      next === 'swapped-house2-gold'
        ? [goldMat, blueRoofMat]
        : next === 'incompatible-dpdx-roof'
          ? [blueRoofMat, dpdxRoofMat]
          : next === 'incompatible-alpha-clip-roof'
            ? [blueRoofMat, alphaClipRoofMat]
            : [blueRoofMat, redWallMat];
    args.world.set(house2Entity, MeshRenderer, { materials: h2Mats }).unwrap();
    applyVariantPositions(next);
  }

  return {
    install,
    isActive: () => active,
    getCameraPose: () =>
      variant === 'overflow-near-house' ? overflowCameraPose : defaultCameraPose,
    setMeshMode,
    setMaterialVariant,
    getState: () => ({
      active,
      meshMode,
      variant,
      entities: active
        ? {
            terraceKey: `entity:${Number(terraceEntity)}`,
            pedestalKey: `entity:${Number(pedestalEntity)}`,
            house1Key: `entity:${Number(house1Entity)}`,
            house2Key: `entity:${Number(house2Entity)}`,
          }
        : undefined,
    }),
  };
}
