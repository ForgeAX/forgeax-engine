import type { AssetRegistry } from '@forgeax/engine/assets-runtime';
import type { EntityHandle, World } from '@forgeax/engine/ecs';
import {
  computeTangentVec4,
  createPlaneGeometry,
  deriveVertexLayoutProjectionFromMask,
  meshAttributeChannels,
  meshAttributeLayout,
  packInterleavedVertexAttributes,
} from '@forgeax/engine/geometry';
import { halfFloat } from '@forgeax/engine/math';
import { decodeClusterLodBin } from '@forgeax/engine/pack';
import {
  ANTIALIAS_FXAA,
  ANTIALIAS_TAA,
  Camera,
  DirectionalLight,
  Fog,
  Materials,
  MeshFilter,
  MeshRenderer,
  ScreenSpaceReflection,
  SkyboxBackground,
  Skylight,
  TONEMAP_ACES_FILMIC,
  Visibility,
  VisibilityStateValue,
} from '@forgeax/engine/render';
import { Name, Transform } from '@forgeax/engine/scene';
import type { AssetHandle, MeshAsset } from '@forgeax/engine/types';
import type { SceneGeometryInventory } from '@forgeax/engine/render-kernel';
import {
  buildFxcrRootOnlyAsset,
  isS02StreamingRequested,
  type S02BridgeSceneBinding,
} from './s02-streaming';
import {
  isS05FullRefRequested,
  isS05FullSceneRequested,
  type S05SceneBinding,
  type S05StreamedAssetBinding,
  shouldLoadS05ExtendedSceneContent,
  spawnS05ExtendedTownAndGroveContent,
} from './s05-fullscene';
type MeshGeometryProvenance = NonNullable<MeshAsset['geometryProvenance']>;

export type AlpineQualityPreset = 'matched-fxaa' | 'high-taa-ssr';
export const ALPINE_CAMERA_FAR = 5600;
export const ALPINE_SHADOW_DISTANCE = 230;
export const ALPINE_SHADOW_CASCADE_COUNT = 2;

export function computeShowcaseExclRockSummary(inv: SceneGeometryInventory) {
  const rock = inv.byCategory.rock;
  const rockObjs = rock?.objects ?? 0;
  const rockTris = rock?.expandedSourceTriangles ?? 0;
  const totalExclObjs = Math.max(0, inv.expandedSource.totalObjects - rockObjs);
  const clusterExclObjs = Math.max(0, inv.expandedSource.clusterObjects - rockObjs);
  const totalExclTris = Math.max(0, inv.expandedSource.expandedSourceTriangles - rockTris);
  const clusterExclTris = Math.max(0, inv.expandedSource.clusterExpandedTriangles - rockTris);
  return {
    totalObjectsExclRock: totalExclObjs,
    clusterObjectsExclRock: clusterExclObjs,
    expandedSourceTrianglesExclRock: totalExclTris,
    clusterExpandedTrianglesExclRock: clusterExclTris,
    clusterObjectRatioExclRock: totalExclObjs > 0 ? clusterExclObjs / totalExclObjs : 0,
    clusterTriangleRatioExclRock: totalExclTris > 0 ? clusterExclTris / totalExclTris : 0,
  };
}
import { type FreeCameraPose, freeCameraQuat, type Rotation } from './drive';
import { forestCells } from './forest';
import { tour } from './tour';

type Tile = { size: number };
type SetInfo = { key: string; vertices: number; indices: number };
type Art = { sets: SetInfo[]; loc: Record<string, number[]>; trees: number };
type Entry = { key: string; faces: number; sourceHash: string };
type Material = AssetHandle<'material'>;

function sample(values: ArrayLike<number>, index: number) {
  const v = values[index];
  if (v === undefined) throw Error(`Invalid scene sample at ${index}`);
  return v;
}

const identity: Rotation = [0, 0, 0, 1];

async function file(path: string) {
  const r = await fetch(path);
  if (!r.ok) throw Error(`${path} ${r.status}`);
  return r;
}

async function read<T>(name: string): Promise<T> {
  return (await file(`data/${name}.json`)).json();
}

async function bytes(name: string) {
  return (await file(`data/${name}`)).arrayBuffer();
}

function classifyClusterCategory(key: string): string {
  if (key.startsWith('land_')) return 'land';
  if (key === 'arch') return 'arch';
  return 'rock';
}

function classifyOrdinaryProvenance(
  key: string,
  downloadedBytes: number,
  decodedBytes: number,
): MeshGeometryProvenance {
  const base = {
    assetLabel: key,
    sourceDownloadKey: `${key}.bin`,
    downloadedSourceBytes: downloadedBytes,
    decodedOrGeneratedBytes: decodedBytes,
    transientInFlightPeakBytes: 'unknown' as const,
    fileBytes: downloadedBytes,
  };
  if (key === 'locomotive' || key === 'coach') {
    return {
      ...base,
      category: 'rail',
      ordinaryReason: 'ordinary-rigid-train-car-unbaked-in-s01',
    };
  }
  if (key === 'catenary') {
    return {
      ...base,
      category: 'rail',
      ordinaryReason: 'ordinary-thin-catenary-wire-unbaked-in-s01',
    };
  }
  if (key === 'portal') {
    return {
      ...base,
      category: 'multi',
      ordinaryReason: 'ordinary-manual-lod-tunnel-portal-control',
    };
  }
  return {
    ...base,
    category: 'multi',
    ordinaryReason: 'multi-material-submeshes:paint+stone',
  };
}

function clodAsset(data: ArrayBuffer, source: Entry): MeshAsset {
  const clusterLod = new Uint8Array(data);
  const { header, vertexBytes, fallbackIndices } = decodeClusterLodBin(clusterLod).unwrap();
  const layout = deriveVertexLayoutProjectionFromMask(header.attributeMask).unwrap();
  if (
    layout.arrayStride !== header.vertexStrideBytes ||
    fallbackIndices.length !== source.faces * 3
  )
    throw Error(`Invalid full mesh ${source.key}`);
  return {
    kind: 'mesh',
    attributeStorage: 'interleaved',
    vertices: new Float32Array(
      vertexBytes.buffer,
      vertexBytes.byteOffset,
      vertexBytes.byteLength / 4,
    ),
    indices: fallbackIndices,
    clusterLod,
    attributes: meshAttributeLayout(layout),
    aabb: Float32Array.of(...header.boundsMin, ...header.boundsMax),
    submeshes: [
      {
        indexOffset: 0,
        indexCount: fallbackIndices.length,
        materialSlot: 0,
        topology: 'triangle-list',
        vertexCount: header.vertexCount,
      },
    ],
    materialSlots: [{ slotName: source.key }],
    geometryProvenance: {
      assetLabel: source.key,
      category: classifyClusterCategory(source.key),
      sourceDownloadKey: `${source.key}.clod`,
      downloadedSourceBytes: data.byteLength,
      decodedOrGeneratedBytes: vertexBytes.byteLength + fallbackIndices.byteLength,
      transientInFlightPeakBytes: 'unknown',
      fileBytes: data.byteLength,
    },
  };
}

function ordinaryMesh(
  buf: ArrayBuffer,
  desc: SetInfo,
  geometryProvenance: MeshGeometryProvenance,
): MeshAsset {
  const n = desc.vertices;
  const raw = new Float32Array(buf, 0, n * 12),
    indices = new Uint32Array(buf, n * 48, desc.indices);
  const position = new Float32Array(3 * n),
    normal = new Float32Array(3 * n),
    uv = new Float32Array(2 * n),
    color = new Float32Array(4 * n);
  const aabb = Float32Array.of(Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity);
  for (let i = 0; i < n; i++) {
    const off = i * 12;
    for (let j = 0; j < 3; j++) {
      const x = sample(raw, off + j);
      position[3 * i + j] = x;
      normal[3 * i + j] = sample(raw, off + 3 + j);
      aabb[j] = Math.min(sample(aabb, j), x);
      aabb[3 + j] = Math.max(sample(aabb, 3 + j), x);
      color[4 * i + j] = Math.max(0, sample(raw, off + 8 + j)) ** 2.2;
    }
    color[i * 4 + 3] = 1;
    uv[i * 2] = sample(raw, off + 6);
    uv[i * 2 + 1] = sample(raw, off + 7);
  }
  const tangent = computeTangentVec4(position, normal, uv, indices).unwrap();
  const packed = packInterleavedVertexAttributes(
    { position, normal, uv, tangent, color },
    n,
  ).unwrap();
  const stone: number[] = [],
    plain: number[] = [];
  for (let i = 0; i < indices.length; i += 3) {
    const kind = raw[sample(indices, i) * 12 + 11];
    const group = kind === 3 || kind === 11 ? stone : plain;
    group.push(sample(indices, i), sample(indices, i + 1), sample(indices, i + 2));
  }
  let offset = 0;
  const groups = [
    { list: plain, slotName: 'paint' },
    { list: stone, slotName: 'stone' },
  ].filter((s) => s.list.length);
  const submeshes = groups.map(({ list }, materialSlot) => {
    indices.set(list, offset);
    const indexOffset = offset;
    offset += list.length;
    return {
      indexOffset,
      indexCount: list.length,
      materialSlot,
      vertexCount: n,
      topology: 'triangle-list' as const,
    };
  });
  return {
    kind: 'mesh',
    attributeStorage: 'interleaved',
    vertices: packed.vertices,
    indices,
    attributes: meshAttributeLayout(packed.projection),
    aabb,
    submeshes,
    materialSlots: groups.map(({ slotName }) => ({ slotName })),
    geometryProvenance,
  };
}

function cameraRotation(eye: number[], target: number[]): Rotation {
  const [x, y, z] = target.map((v, i) => v - sample(eye, i)) as [number, number, number];
  const yaw = Math.atan2(-x, -z) / 2,
    pitch = Math.atan2(y, Math.hypot(x, z)) / 2;
  return [
    Math.cos(yaw) * Math.sin(pitch),
    Math.sin(yaw) * Math.cos(pitch),
    -Math.sin(yaw) * Math.sin(pitch),
    Math.cos(yaw) * Math.cos(pitch),
  ];
}

// Build a periodic normal map from directional wave bands. Using integer
// spatial frequencies keeps all boundaries continuous, including mip levels.
function lakeNormals(size: number) {
  const pixels = new Uint8Array(size * size * 4);
  const slopeX = new Float32Array(size * size),
    slopeY = new Float32Array(size * size);
  const sin = new Float32Array(size),
    cos = new Float32Array(size);
  for (let i = 0; i < size; i++) {
    sin[i] = Math.sin((i * 2 * Math.PI) / size);
    cos[i] = Math.cos((i * 2 * Math.PI) / size);
  }
  for (let j = 0; j < 39; j++) {
    const angle = 1.33 + 0.53 * Math.sin(j * 1.72) + 0.21 * Math.cos(j * 3.923);
    const length = 3 * 1.13 ** j,
      u = Math.round(Math.cos(angle) * length),
      v = Math.round(Math.sin(angle) * length);
    const amp = 0.012 / (1 + 0.032 * j);
    for (let y = 0, k = 0; y < size; y++) {
      const start = y * v + Math.round(137 * j * j);
      for (let x = 0; x < size; x++, k++) {
        const h = sample(cos, (start + x * u) & (size - 1)) * amp;
        slopeX[k] = sample(slopeX, k) + (h * u) / length;
        slopeY[k] = sample(slopeY, k) + (h * v) / length;
      }
    }
  }
  for (let y = 0, k = 0; y < size; y++)
    for (let x = 0; x < size; x++, k++) {
      const gust =
        0.7 +
        0.25 * sample(sin, (3 * x + y) & (size - 1)) +
        0.15 * sample(cos, (x - 2 * y) & (size - 1));
      pixels[4 * k] = 128 + Math.round(127 * sample(slopeX, k) * gust);
      pixels[4 * k + 1] = 128 + Math.round(127 * sample(slopeY, k) * gust);
      pixels[4 * k + 2] = 255;
      pixels[4 * k + 3] = 255;
    }
  return pixels;
}

async function decodeSkyEquirect(assets: AssetRegistry) {
  const sky = await createImageBitmap(await (await file('textures/kloppenheim_06-sky.jpg')).blob());
  const skyCanvas = new OffscreenCanvas(1024, 512),
    skyCtx = skyCanvas.getContext('2d');
  if (!skyCtx) throw Error('Sky conversion unavailable');
  skyCtx.drawImage(sky, 0, 0, 1024, 512);
  sky.close();
  const skyPixels = skyCtx.getImageData(0, 0, 1024, 512).data;
  const hdr = new Uint16Array(skyPixels.length);
  const curve = Uint16Array.from({ length: 256 }, (_, i) =>
    halfFloat.f32ToF16((i / 255) ** 2.4 * 1.23),
  );
  for (let i = 0; i < skyPixels.length; i++)
    hdr[i] = i % 4 === 3 ? 0x3c00 : sample(curve, sample(skyPixels, i));
  return assets
    .create({
      kind: 'equirect',
      width: 1024,
      height: 512,
      format: 'rgba16float',
      data: new Uint8Array(hdr.buffer),
      colorSpace: 'linear',
    })
    .unwrap();
}

type SpawnedPlacementRecord = {
  readonly entity: EntityHandle;
  readonly pos: readonly [number, number, number];
  readonly quat: readonly [number, number, number, number];
  readonly scale: readonly [number, number, number];
};

async function loadBaseLandscapeRoster(args: {
  readonly roster: readonly Entry[];
  readonly s02Mode: boolean;
  readonly s05StreamMode: boolean;
  readonly land: Material;
  readonly stone: Material;
  readonly boulder: Material;
  readonly add: (
    key: string,
    mesh: MeshAsset,
    materials: Material[],
    one?: boolean,
  ) => { readonly handle: AssetHandle<'mesh'>; readonly spawned: SpawnedPlacementRecord[] };
  readonly progress: (label: string, n: number) => void;
}) {
  let rosterIdx = 0;
  let clodBytes = 0;
  let clodFiles = 0;
  let fxcrBytes = 0;
  let fxcrFiles = 0;
  let s02Bridge: S02BridgeSceneBinding | undefined;
  const s05BaseStreamed: S05StreamedAssetBinding[] = [];

  for (const entry of args.roster) {
    const { key } = entry;
    const mat = key.startsWith('land_') ? args.land : key === 'arch' ? args.stone : args.boulder;
    if (args.s02Mode && key === 'arch') {
      const fxcrBuf = await bytes('arch.fxcr');
      fxcrBytes += fxcrBuf.byteLength;
      fxcrFiles++;
      const built = buildFxcrRootOnlyAsset(fxcrBuf, key, classifyClusterCategory(key));
      const added = args.add(key, built.mesh, [mat]);
      const refArch = added.spawned[6] ?? added.spawned[0];
      if (!refArch) throw Error('Missing spawned arch instances');
      s02Bridge = {
        archHandle: added.handle,
        rootPackBytes: built.rootPackBytes,
        stoneMaterial: args.stone,
        archEntityKeys: added.spawned.map((item) => `entity:${Number(item.entity)}`),
        referenceArchTransform: {
          pos: refArch.pos,
          quat: refArch.quat,
          scale: refArch.scale,
        },
      };
    } else if (args.s05StreamMode) {
      const cat = classifyClusterCategory(key);
      const fxcrBuf = await bytes(`${key}.fxcr`);
      fxcrBytes += fxcrBuf.byteLength;
      fxcrFiles++;
      const built = buildFxcrRootOnlyAsset(fxcrBuf, key, cat);
      const added = args.add(key, built.mesh, [mat]);
      s05BaseStreamed.push({
        key,
        category: cat,
        zone: cat === 'arch' ? 'viaduct' : cat === 'rock' ? 'valley-rocks' : 'terrain-grid',
        handle: added.handle,
        entityKeys: added.spawned.map((item) => `entity:${Number(item.entity)}`),
        placements: added.spawned.map((item) => ({
          pos: item.pos,
          quat: item.quat,
          scale: item.scale[0],
        })),
      });
    } else {
      const buf = await bytes(`${key}.clod`);
      clodBytes += buf.byteLength;
      clodFiles++;
      args.add(key, clodAsset(buf, entry), [mat]);
    }
    args.progress('Landscape', 0.16 + 0.66 * (++rosterIdx / args.roster.length));
  }
  return { clodBytes, clodFiles, fxcrBytes, fxcrFiles, s02Bridge, s05BaseStreamed };
}

export async function scene(
  world: World,
  assets: AssetRegistry,
  aspect: number,
  progress: (label: string, n: number) => void,
) {
  const [art, roster, tiles] = await Promise.all([
    read<Art>('scenery'),
    read<Entry[]>('scene'),
    read<Tile>('terrain'),
  ]);
  function texture(data: Uint8Array, width: number, height: number, srgb = true) {
    return assets
      .create({
        kind: 'texture',
        shape: { viewDimension: '2d', extent: { width, height } },
        format: srgb ? 'rgba8unorm-srgb' : 'rgba8unorm',
        colorSpace: srgb ? 'srgb' : 'linear',
        data,
        mips: { kind: 'generate' },
      })
      .unwrap();
  }
  async function surface(name: string, srgb = true) {
    const image = await createImageBitmap(await (await file(`textures/${name}.jpg`)).blob());
    const c = new OffscreenCanvas(image.width, image.height),
      ctx = c.getContext('2d');
    if (!ctx) throw Error('Image conversion unavailable');
    ctx.drawImage(image, 0, 0);
    image.close();
    return texture(
      new Uint8Array(ctx.getImageData(0, 0, c.width, c.height).data.buffer),
      c.width,
      c.height,
      srgb,
    );
  }
  const std = (mat: Parameters<typeof Materials.standard>[0]) =>
    assets.create(Materials.standard(mat)).unwrap();
  const [brick, blockNormal, cliff, cliffNormal] = await Promise.all([
    surface('medieval_blocks_03-Diffuse'),
    surface('medieval_blocks_03-nor_gl', false),
    surface('rock_face_03-Diffuse'),
    surface('rock_face_03-nor_gl', false),
  ]);
  const paint = std({
    baseColor: [1, 1, 1, 1],
    roughness: 0.78,
    metallic: 0,
    renderState: { cullMode: 'none' },
  });
  const stone = std({
    baseColor: [1.26, 1.26, 1.26, 1],
    baseColorTexture: { texture: brick },
    normalTexture: { texture: blockNormal },
    roughness: 0.94,
    metallic: 0,
    renderState: { cullMode: 'none' },
  });
  const boulder = std({
    baseColor: [0.52, 0.62, 0.69, 1],
    baseColorTexture: { texture: cliff },
    normalTexture: { texture: cliffNormal },
    roughness: 0.91,
    metallic: 0,
    renderState: { cullMode: 'none' },
  });

  const trains: EntityHandle[] = [];
  const expectedObjectKeys: string[] = [];
  const expectedMaterialSlots = new Map<string, readonly number[]>();
  const categoryInstanceCounters = new Map<string, number>();
  let total = 0,
    clusterCount = 0,
    objects = 0;

  const registerSpawnedEntity = (entity: EntityHandle, mesh: MeshAsset) => {
    const key = `entity:${Number(entity)}`;
    expectedObjectKeys.push(key);
    const slots = mesh.submeshes.map((sub, idx) => sub.materialSlot ?? idx);
    expectedMaterialSlots.set(key, slots.length > 0 ? slots : [0]);
  };

  const add = (key: string, mesh: MeshAsset, materials: Material[], one = false) => {
    const handle = assets.create(mesh).unwrap();
    const moving = key === 'coach' || key === 'locomotive';
    const items = moving
      ? new Array<number>(key === 'coach' ? 40 : 8).fill(0)
      : one
        ? [0, 0, 0, 1, 1, 0, 0, 1]
        : art.loc[key];
    if (!items || items.length % 8 !== 0) throw Error(`Invalid placement ${key}`);
    if (!mesh.indices) throw Error(`Missing indices ${key}`);
    const faces = mesh.indices.length / 3;
    const cat = mesh.geometryProvenance?.category ?? 'ordinary';
    const label = mesh.geometryProvenance?.assetLabel ?? key;
    total += (faces * items.length) / 8;
    if (mesh.clusterLod || mesh.clusterLodRootPack) clusterCount += items.length / 8;
    const spawned: {
      readonly entity: EntityHandle;
      readonly pos: readonly [number, number, number];
      readonly quat: readonly [number, number, number, number];
      readonly scale: readonly [number, number, number];
    }[] = [];
    for (let i = 0; i < items.length; i += 8) {
      const a = -Math.atan2(sample(items, i + 5), sample(items, i + 4)) / 2,
        s = moving ? 1 : sample(items, i + 3);
      const seq = categoryInstanceCounters.get(label) ?? 0;
      categoryInstanceCounters.set(label, seq + 1);
      const pos = [sample(items, i), sample(items, i + 1), sample(items, i + 2)] as const;
      const quat = [0, Math.sin(a), 0, Math.cos(a)] as const;
      const scale = [s, s, s] as const;
      const e = world
        .spawn(
          { component: Name, data: { value: `${cat}:${label}#${seq}` } },
          {
            component: Transform,
            data: { pos: [...pos], quat: [...quat], scale: [...scale] },
          },
          { component: MeshFilter, data: { assetHandle: handle } },
          { component: MeshRenderer, data: { materials } },
          { component: Visibility, data: { state: VisibilityStateValue.visible } },
        )
        .unwrap();
      registerSpawnedEntity(e, mesh);
      spawned.push({ entity: e, pos, quat, scale });
      if (moving) trains[key === 'coach' ? i / 8 + 1 : 0] = e;
      objects++;
    }
    return { handle, spawned };
  };

  let downloadedBinBytes = 0;
  let downloadedForestProtoBytes = 0;
  let runtimeExpandedForestBytes = 0;
  let downloadedClodBytes = 0;
  let downloadedFxcrBytes = 0;
  let downloadedClodFileCount = 0;
  let downloadedFxcrFileCount = 0;
  const s02Mode = isS02StreamingRequested();
  const s05StreamMode = isS05FullSceneRequested();
  const s05FullRefMode = isS05FullRefRequested();
  const s05Extended = shouldLoadS05ExtendedSceneContent();
  let s02Bridge: S02BridgeSceneBinding | undefined;
  const s05BaseStreamed: S05StreamedAssetBinding[] = [];
  const catenaryEntityKeys: string[] = [];

  progress('Railway', 0.07);
  for (const set of art.sets) {
    const buf = await bytes(`${set.key}.bin`);
    downloadedBinBytes += buf.byteLength;
    if (['spruce', 'woodland', 'ridge'].includes(set.key)) {
      downloadedForestProtoBytes += buf.byteLength;
      const placements = art.loc[set.key];
      if (!placements) throw Error('Missing tree placements');
      let cellIdx = 0;
      for (const cell of forestCells(buf, set.vertices, set.indices, placements)) {
        runtimeExpandedForestBytes += cell.bytes.byteLength;
        const cellLabel = `${set.key}_cell_${cellIdx++}`;
        const m = ordinaryMesh(
          cell.bytes,
          { key: set.key, vertices: cell.vertices, indices: cell.indices },
          {
            assetLabel: cellLabel,
            category: 'forest',
            sourceDownloadKey: `${set.key}.bin`,
            downloadedSourceBytes: buf.byteLength,
            decodedOrGeneratedBytes: cell.bytes.byteLength,
            transientInFlightPeakBytes: 'unknown',
            fileBytes: buf.byteLength,
            ordinaryReason: 'ordinary-merged-forest-stand-cell-unbaked-in-s01',
          },
        );
        add(set.key, m, [paint], true);
      }
      continue;
    }
    const decodedEstBytes = set.vertices * 48 + set.indices * 4;
    const mesh = ordinaryMesh(
      buf,
      set,
      classifyOrdinaryProvenance(set.key, buf.byteLength, decodedEstBytes),
    );
    if (!mesh.materialSlots) throw Error(`Missing material slots ${set.key}`);
    const addedOrd = add(
      set.key,
      mesh,
      mesh.materialSlots.map((m) => (m.slotName === 'stone' ? stone : paint)),
    );
    if (set.key === 'catenary') {
      for (const sp of addedOrd.spawned) catenaryEntityKeys.push(`entity:${Number(sp.entity)}`);
    }
  }

  const alpineAtlasBuf = await bytes('alpine.rgba');
  const land = std({
    baseColor: [1, 1, 1, 1],
    baseColorTexture: {
      texture: texture(new Uint8Array(alpineAtlasBuf), tiles.size, tiles.size),
    },
    roughness: 0.98,
    metallic: 0,
    renderState: { cullMode: 'none' },
  });
  const baseLoaded = await loadBaseLandscapeRoster({
    roster,
    s02Mode,
    s05StreamMode,
    land,
    stone,
    boulder,
    add,
    progress,
  });
  downloadedClodBytes += baseLoaded.clodBytes;
  downloadedClodFileCount += baseLoaded.clodFiles;
  downloadedFxcrBytes += baseLoaded.fxcrBytes;
  downloadedFxcrFileCount += baseLoaded.fxcrFiles;
  s02Bridge = baseLoaded.s02Bridge;
  s05BaseStreamed.push(...baseLoaded.s05BaseStreamed);

  let extraClusterAssets = 0;
  let s05TownOut:
    | Awaited<ReturnType<typeof spawnS05ExtendedTownAndGroveContent>>
    | undefined;
  if (s05Extended) {
    s05TownOut = await spawnS05ExtendedTownAndGroveContent({
      world,
      assets,
      fullRefMode: s05FullRefMode,
      chaletTexture: texture(new Uint8Array(await bytes('chalet.rgba')),1024,1024),
      readJson: read,
      fetchBytes: bytes,
      registerEntity: registerSpawnedEntity,
    });
    extraClusterAssets = s05TownOut.addedClusterAssets;
    clusterCount += s05TownOut.addedClusterInstances;
    objects += s05TownOut.addedObjects;
    total += s05TownOut.addedSourceTriangles;
    downloadedFxcrBytes += s05TownOut.downloadedFxcrBytes;
    downloadedClodBytes += s05TownOut.downloadedClodBytes;
    if (s05FullRefMode) downloadedClodFileCount += s05TownOut.addedClusterAssets;
    else downloadedFxcrFileCount += s05TownOut.addedClusterAssets;
  }

  const segments = 96;
  const water = createPlaneGeometry(1580, 1580, segments, segments).unwrap();
  const channels = meshAttributeChannels(water);
  const uv = channels.uv;
  if (!(uv instanceof Float32Array)) throw Error('Water requires floating-point UVs');
  for (let i = 0; i < uv.length; i++) uv[i] = sample(uv, i) * 22;
  const layer = packInterleavedVertexAttributes(channels, (segments + 1) ** 2).unwrap();
  const proceduralLakeBytes = layer.vertices.byteLength + (water.indices?.byteLength ?? 0);
  const lakeMesh: MeshAsset = {
    ...water,
    attributeStorage: 'interleaved',
    vertices: layer.vertices,
    attributes: meshAttributeLayout(layer.projection),
    geometryProvenance: {
      assetLabel: 'lake',
      category: 'lake',
      sourceDownloadKey: 'procedural:lake',
      downloadedSourceBytes: 0,
      decodedOrGeneratedBytes: proceduralLakeBytes,
      transientInFlightPeakBytes: 'unknown',
      fileBytes: 0,
      ordinaryReason: 'ordinary-reflective-water-surface',
    },
  };
  const lake = assets.create(lakeMesh).unwrap();
  const waves = lakeNormals(512);
  const ripple = texture(waves, 512, 512, false);
  const lakeMat = std({
    baseColor: [0.02, 0.108, 0.13, 1],
    normalTexture: { texture: ripple },
    roughness: 0.085,
    metallic: 0.46,
    renderState: { cullMode: 'none' },
  });
  const lakeEntity = world
    .spawn(
      { component: Name, data: { value: 'lake:lake#0' } },
      { component: Transform, data: { pos: [0, 0, 0], quat: [-Math.SQRT1_2, 0, 0, Math.SQRT1_2] } },
      { component: MeshFilter, data: { assetHandle: lake } },
      { component: MeshRenderer, data: { materials: [lakeMat] } },
      { component: Visibility, data: { state: VisibilityStateValue.visible } },
    )
    .unwrap();
  registerSpawnedEntity(lakeEntity, lakeMesh);
  const s05Binding: S05SceneBinding | undefined = s05TownOut
    ? {
        fullRefMode: s05FullRefMode,
        manifest: s05TownOut.manifest,
        streamedAssets: [...s05BaseStreamed, ...s05TownOut.additions],
        trainEntityKeys: trains.map((e) => `entity:${Number(e)}`),
        catenaryEntityKeys,
        lakeEntityKey: `entity:${Number(lakeEntity)}`,
        customBeaconEntity: s05TownOut.customBeaconEntity,
        customBeaconKey: s05TownOut.customBeaconKey,
      }
    : undefined;

  const equirect = await decodeSkyEquirect(assets);
  world
    .spawn({ component: Transform, data: {} }, { component: SkyboxBackground, data: { equirect } })
    .unwrap();
  world
    .spawn(
      { component: Transform, data: { pos: [0, 70, 0] } },
      { component: Skylight, data: { intensity: 0.64, equirect } },
    )
    .unwrap();
  world
    .spawn({
      component: Fog,
      data: {
        mode: 0,
        color: [0.266, 0.424, 0.615],
        density: 0.00091,
        heightFalloff: 0.0032,
        maxOpacity: 0.59,
      },
    })
    .unwrap();
  world
    .spawn({
      component: DirectionalLight,
      data: {
        direction: [0.84, -0.54, -0.33],
        color: [1, 0.906, 0.774],
        intensity: 5.15,
        castShadow: true,
        shadowDistance: ALPINE_SHADOW_DISTANCE,
        cascadeCount: ALPINE_SHADOW_CASCADE_COUNT,
      },
    })
    .unwrap();
  const camera = world
    .spawn(
      { component: Transform, data: { pos: [0, 0, 1], quat: identity } },
      {
        component: Camera,
        data: {
          fov: 0.8,
          aspect,
          near: 0.28,
          far: ALPINE_CAMERA_FAR,
          antialias: ANTIALIAS_FXAA,
          bloom: 0,
          tonemap: TONEMAP_ACES_FILMIC,
          exposure: 0.87,
        },
      },
    )
    .unwrap();

  let reflecting = false;
  const taa = !new URLSearchParams(location.search).has('fxaa');
  const allowReflection = !new URLSearchParams(location.search).has('nossr');
  return {
    expectedObjectKeys,
    expectedMaterialSlots,
    s02Bridge,
    s05Binding,
    content: {
      clusterAssets: roster.length + extraClusterAssets,
      clusterInstances: clusterCount,
      trees: art.trees,
      vehicles: trains.length,
      objects: objects + 1,
      sourceTriangles: total + segments * segments * 2,
      byteAccounting: {
        meshDownloadedSourceBytes: {
          clodFiles: downloadedClodFileCount,
          clodBytes: downloadedClodBytes,
          fxcrFiles: downloadedFxcrFileCount,
          fxcrBytes: downloadedFxcrBytes,
          binFiles: art.sets.length,
          binBytes: downloadedBinBytes,
          forestPrototypeBinBytes: downloadedForestProtoBytes,
          totalMeshDownloadedBytes: downloadedClodBytes + downloadedFxcrBytes + downloadedBinBytes,
        },
        runtimeExpandedOrGeneratedCpuBytes: {
          forestMergedStandCellsBytes: runtimeExpandedForestBytes,
          proceduralLakeMeshBytes: proceduralLakeBytes,
          proceduralLakeNormalMapBytes: waves.byteLength,
        },
        auxiliaryNonMeshDownloadedBytes: {
          terrainColorAtlasRgbaBytes: alpineAtlasBuf.byteLength,
        },
      },
    },
    move(
      t: number,
      ratio: number,
      qualityOrBeauty: AlpineQualityPreset | boolean,
      freePose?: FreeCameraPose,
    ) {
      const preset: AlpineQualityPreset =
        typeof qualityOrBeauty === 'boolean'
          ? qualityOrBeauty
            ? 'high-taa-ssr'
            : 'matched-fxaa'
          : qualityOrBeauty;
      const useHighQuality = preset === 'high-taa-ssr';
      const reflect = useHighQuality && allowReflection;
      if (reflect !== reflecting) {
        if (reflect)
          world
            .addComponent(camera, {
              component: ScreenSpaceReflection,
              data: { maxDistance: 420, thickness: 2.2, maxRoughness: 0.38 },
            })
            .unwrap();
        else world.removeComponent(camera, ScreenSpaceReflection).unwrap();
        reflecting = reflect;
      }
      const { pose, train } = tour(t);
      const eye = freePose ? freePose.eye : pose.eye;
      const quat = freePose
        ? freeCameraQuat(freePose.yaw, freePose.pitch)
        : cameraRotation(pose.eye, pose.to);
      const fovDeg = freePose ? freePose.fov : pose.fov;
      world.set(camera, Transform, { pos: eye, quat }).unwrap();
      world
        .set(camera, Camera, {
          antialias: taa && useHighQuality ? ANTIALIAS_TAA : ANTIALIAS_FXAA,
          fov: (fovDeg * Math.PI) / 180,
          aspect: ratio,
        })
        .unwrap();
      for (const [i, car] of trains.entries()) {
        const x = train + i * 18.28,
          a = -Math.atan(-0.0026 * x) / 2;
        world
          .set(car, Transform, {
            pos: [x, 47.1, 6.928 - 0.0013 * x * x],
            quat: [0, Math.sin(a), 0, Math.cos(a)],
          })
          .unwrap();
      }
    },
  };
}
