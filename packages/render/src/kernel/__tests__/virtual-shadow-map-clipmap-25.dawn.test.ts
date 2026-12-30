import { mountRenderPluginsSync } from '@forgeax/engine-render-kernel';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
// Real Dawn WebGPU + RHI Debug verification for VSM Stage 3 (Special Topic 25):
// - Step 1 & 2: Multi-level directional clipmap (32m near + 64m / 16,384-texel middle + outer
//   sharing 1,024 physical pages / 64 MiB), single-frame correlated per-pixel wantedLevel,
//   sampledLevel, and cross-level fallback reason attribution, 3 debug viewport modes
//   (vsm-wanted-level, vsm-sampled-level, vsm-cross-level-reason), and Khronos Sponza 1280x720
//   6-way atrium comparison on floor diagonal ROI (502, 572, 108, 82) and blue cloth ROI
//   (249, 398, 162, 132) plus RHI Debug .rhitape verification.
// - Step 3: Continuous walkthrough trajectory (approach, page-boundary crossing, turn, camera cut,
//   stop) + sparse local branch wind sway + thin railings + off-screen tall casters across both
//   Regular Mesh and Cluster LOD (visibilityBuffer: false), plus optional async dynamic page-budget
//   feedback (fast over-budget surge, 10-frame hysteresis hold, slow recovery, zero sync readback).
// - Red-Line Lifecycle & Isolation: per-level dirty and middleShadowLayerMask isolation without
//   cross-level invalidation, open levelSelectionPolicy replacement, tiny-pool coverageAssessment,
//   window-cap overflow rollback, 2->3 level switch & pool shrink replacementPeakBytes +
//   onSubmittedWorkDone deferred retirement, post-record submitFrame fault recovery,
//   below-minimum-coverage-capacity failure & recovery, and zero disabled cost.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry, decodeMeshBinary } from '@forgeax/engine-geometry';
import { quat } from '@forgeax/engine-math';
import { AssetGuid } from '@forgeax/engine-pack/guid';
import {
  KernelStandardSceneRenderer,
  type KernelSubmitFault,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
  type VirtualShadowMapAttributionSnapshot,
  type VirtualShadowMapDebugMode,
  type VirtualShadowMapOptions,
} from '@forgeax/engine-render-kernel';
import {
  attachGpuDeviceRecorder,
  buildFrameModel,
  decodeTape,
  type RecorderAttachment,
  summarizeFrame,
  summarizePasses,
} from '@forgeax/engine-rhi-debug';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import { summarizeVirtualShadowMapProjectedRoi } from '@forgeax/engine-shader/feature-vsm';
import type { MeshAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { gltfImporter } from '../../../../gltf/src/index';
import { decodeImageForImport } from '../../../../image/src/image-importer';
import { encodePng } from '../../../../image/src/png-encoder';
import {
  buildClusterLod,
  createCurvedIrregularBridgeMesh,
} from '../../../../import/src/cluster-lod/index';
import { ImporterRegistry, runImport } from '../../../../import/src/index';
import { decodeAndExpandClusterLodMesh } from '../../bridge/asset-bridge';
import { ANTIALIAS_NONE, Camera } from '../../components/camera';
import {
  Atmosphere,
  DirectionalLight,
  DirectionalShadowFilterValue,
  MeshFilter,
  MeshRenderer,
  Skylight,
} from '../../components/index';
import { Materials } from '../../index';
import { KernelRenderHost } from '../kernel-render-host';
import { createOwnedHeadlessKernelWithDevice } from './owned-kernel.fixture';

const SKIP_DAWN = process.env.FORGEAX_SKIP_DAWN === '1';
const VERIFY_DIR =
  process.env.FORGEAX_VSM_VERIFY_DIR?.trim() || process.env.VSM24_EVIDENCE_DIR?.trim();

function mustDefined<T>(value: T | null | undefined, label = 'value'): T {
  if (value === null || value === undefined) {
    throw new Error(`Expected ${label} to be defined`);
  }
  return value;
}

const FLOOR_ROI = { x: 502, y: 572, width: 108, height: 82 } as const;
const CLOTH_ROI = { x: 249, y: 398, width: 162, height: 132 } as const;

function saveArtifact(name: string, bytes: Uint8Array | string): void {
  if (!VERIFY_DIR) return;
  mkdirSync(VERIFY_DIR, { recursive: true });
  writeFileSync(join(VERIFY_DIR, name), bytes);
}

async function saveRgbaPng(
  name: string,
  width: number,
  height: number,
  rgba: Uint8Array,
): Promise<void> {
  if (!VERIFY_DIR) return;
  saveArtifact(name, encodePng(width, height, rgba));
}

function summarizeTapePasses(bytes: Uint8Array) {
  const decoded = decodeTape(bytes).unwrap();
  const model = buildFrameModel(decoded);
  const summary = summarizeFrame(model);
  const passes = summarizePasses(model);
  return {
    totalCommands: summary.totalCommands,
    renderPassCount: summary.renderPassCount,
    computePassCount: summary.computePassCount,
    drawCount: summary.drawCount,
    dispatchCount: summary.dispatchCount,
    passLabels: passes.map((p) => p.label ?? ''),
  };
}

function computeLitRoiError(
  pixels: Uint8Array,
  refPixels: Uint8Array,
  imageWidth: number,
  roi: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
) {
  let absSum = 0;
  let sqSum = 0;
  let maxByteDiff = 0;
  let diffPixels = 0;
  let count = 0;
  for (let y = roi.y; y < roi.y + roi.height; y++) {
    for (let x = roi.x; x < roi.x + roi.width; x++) {
      const off = (y * imageWidth + x) * 4;
      const dr = Math.abs((pixels[off] ?? 0) - (refPixels[off] ?? 0));
      const dg = Math.abs((pixels[off + 1] ?? 0) - (refPixels[off + 1] ?? 0));
      const db = Math.abs((pixels[off + 2] ?? 0) - (refPixels[off + 2] ?? 0));
      const m = Math.max(dr, dg, db);
      const avg = (dr + dg + db) / (3 * 255);
      if (m > 0) diffPixels += 1;
      if (m > maxByteDiff) maxByteDiff = m;
      absSum += avg;
      sqSum += avg * avg;
      count += 1;
    }
  }
  return {
    mae: count > 0 ? Number((absSum / count).toFixed(5)) : 0,
    rmse: count > 0 ? Number(Math.sqrt(sqSum / count).toFixed(5)) : 0,
    maxByteDiff,
    diffPixels,
  };
}

function computeVisibilityRoiError(
  projRgba: Uint8Array,
  refProjRgba: Uint8Array,
  imageWidth: number,
  roi: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
) {
  let absSum = 0;
  let sqSum = 0;
  let maxVisDiff = 0;
  let diffPixels = 0;
  let count = 0;
  for (let y = roi.y; y < roi.y + roi.height; y++) {
    for (let x = roi.x; x < roi.x + roi.width; x++) {
      const off = (y * imageWidth + x) * 4;
      const v = (((projRgba[off + 1] ?? 0) << 8) | (projRgba[off + 2] ?? 0)) / 65535;
      const rv = (((refProjRgba[off + 1] ?? 0) << 8) | (refProjRgba[off + 2] ?? 0)) / 65535;
      const d = Math.abs(v - rv);
      if (d > 1 / 65535) diffPixels += 1;
      if (d > maxVisDiff) maxVisDiff = d;
      absSum += d;
      sqSum += d * d;
      count += 1;
    }
  }
  return {
    visMae: count > 0 ? Number((absSum / count).toFixed(5)) : 0,
    visRmse: count > 0 ? Number(Math.sqrt(sqSum / count).toFixed(5)) : 0,
    maxVisDiff: Number(maxVisDiff.toFixed(5)),
    diffPixels,
  };
}

function locateKhronosSponzaDir(): string | undefined {
  const rel = 'forgeax-engine-assets/khronos-gltf-samples/Sponza';
  const direct = resolve(process.cwd(), rel);
  if (
    existsSync(join(direct, 'Sponza.gltf')) &&
    existsSync(join(direct, 'Sponza.gltf.meta.json'))
  ) {
    return direct;
  }
  try {
    const gitCommon = execFileSync('git', ['rev-parse', '--git-common-dir'], {
      encoding: 'utf8',
    }).trim();
    const sharedRoot = dirname(resolve(process.cwd(), gitCommon));
    const fromCommon = resolve(sharedRoot, rel);
    if (
      existsSync(join(fromCommon, 'Sponza.gltf')) &&
      existsSync(join(fromCommon, 'Sponza.gltf.meta.json'))
    ) {
      return fromCommon;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

interface GltfMaterialJson {
  readonly alphaMode?: string;
  readonly alphaCutoff?: number;
  readonly doubleSided?: boolean;
  readonly pbrMetallicRoughness?: {
    readonly baseColorFactor?: readonly [number, number, number, number];
    readonly metallicFactor?: number;
    readonly roughnessFactor?: number;
  };
}

function registerSponzaMaterial(
  assets: AssetRegistry,
  row: {
    readonly guid: string;
    readonly refs?: readonly {
      readonly guid: string;
      readonly sourceField?: { readonly fieldName?: string };
    }[];
  },
  gm: GltfMaterialJson,
  texByGuid: ReadonlyMap<
    string,
    ReturnType<AssetRegistry['create']> extends { value: infer H } ? H : never
  >,
) {
  const pbr = gm.pbrMetallicRoughness ?? {};
  const isMask = gm.alphaMode === 'MASK';
  const pickTex = (field: string) => {
    const ref = (row.refs ?? []).find((r) => r.sourceField?.fieldName === field);
    const h = ref ? texByGuid.get(ref.guid) : undefined;
    return h !== undefined ? { texture: h } : undefined;
  };
  const bc = pickTex('baseColorTexture');
  const mr = pickTex('metallicRoughnessTexture');
  const nm = pickTex('normalTexture');
  return assets
    .create(
      Materials.standard({
        baseColor: pbr.baseColorFactor ? [...pbr.baseColorFactor] : [1, 1, 1, 1],
        metallic: pbr.metallicFactor ?? 0,
        roughness: pbr.roughnessFactor ?? 1,
        ...(bc ? { baseColorTexture: bc } : {}),
        ...(mr ? { metallicRoughnessTexture: mr } : {}),
        ...(nm ? { normalTexture: nm } : {}),
        ...(isMask ? { alphaCutoff: gm.alphaCutoff ?? 0.5 } : {}),
        ...(gm.doubleSided ? { doubleSided: true } : {}),
      }),
    )
    .unwrap();
}

async function buildKhronosSponzaAtriumWorld(sponzaDir: string) {
  const gltfJson = JSON.parse(readFileSync(join(sponzaDir, 'Sponza.gltf'), 'utf8')) as {
    readonly materials?: readonly GltfMaterialJson[];
  };
  const meta = JSON.parse(readFileSync(join(sponzaDir, 'Sponza.gltf.meta.json'), 'utf8'));
  const reg = new ImporterRegistry();
  reg.register(gltfImporter);
  const imported = await runImport({ ...meta, importSettings: { defaultSceneIndex: 0 } }, reg, {
    readSource: async (p) => ({
      ok: true,
      value: new Uint8Array(readFileSync(join(sponzaDir, p))),
    }),
    readSibling: async (_src, p) => ({
      ok: true,
      value: new Uint8Array(readFileSync(join(sponzaDir, p))),
    }),
    decodeImage: decodeImageForImport,
  });
  if (!imported.ok || !('product' in imported.value)) {
    throw new Error('Failed to import Khronos Sponza glTF fixture');
  }
  const rows = imported.value.product.assets;
  const assets = new AssetRegistry();
  const texByGuid = new Map<string, ReturnType<typeof registerSponzaMaterial>>();
  for (const t of rows.filter((x) => x.kind === 'texture')) {
    texByGuid.set(t.guid, assets.create(t.payload as never).unwrap() as never);
  }
  const subByGuid = new Map<string, { readonly sourceIndex?: number }>(
    meta.subAssets.map((sa: { readonly guid: string; readonly sourceIndex?: number }) => [
      sa.guid,
      sa,
    ]),
  );
  const matByGuid = new Map<string, ReturnType<typeof registerSponzaMaterial>>();
  for (const m of rows.filter((x) => x.kind === 'material')) {
    const srcIdx = subByGuid.get(m.guid)?.sourceIndex ?? 0;
    const gm = gltfJson.materials?.[srcIdx] ?? {};
    matByGuid.set(m.guid, registerSponzaMaterial(assets, m as never, gm, texByGuid as never));
  }
  const meshRow = rows.find((x) => x.kind === 'mesh');
  if (!meshRow?.artifacts.body) throw new Error('Missing Sponza mesh binary artifact');
  const matGuids = (meshRow.refs ?? []).map((r) => r.guid);
  const decoded = decodeMeshBinary(meshRow.artifacts.body.bytes, matGuids);
  if (!decoded) throw new Error('decodeMeshBinary failed on Sponza');
  const runtimeMesh: MeshAsset = {
    ...decoded,
    materialSlots: (decoded.materialSlots ?? []).map((s) => ({ slotName: s.slotName })),
  };
  const meshHandle = assets.create(runtimeMesh).unwrap();
  const fallbackMat = matByGuid.values().next().value;
  const slotMaterials = (decoded.materialSlots ?? []).map((slot) => {
    const guidStr = slot?.defaultMaterial ? AssetGuid.format(slot.defaultMaterial) : undefined;
    return (guidStr ? matByGuid.get(guidStr) : undefined) ?? mustDefined(fallbackMat);
  });

  const world = new World({ assets });
  const scale = Math.fround(0.008);
  world
    .spawn(
      {
        component: Transform,
        data: { pos: [0, 0, 0], quat: [0, 0, 0, 1], scale: [scale, scale, scale] },
      },
      { component: MeshFilter, data: { assetHandle: meshHandle } },
      { component: MeshRenderer, data: { materials: slotMaterials } },
    )
    .unwrap();
  world.spawn({ component: Atmosphere, data: { aerialPerspectiveDistanceScale: 0 } }).unwrap();
  world.spawn({ component: Skylight, data: { color: [0.4, 0.5, 0.6], intensity: 0.075 } }).unwrap();
  const light = world
    .spawn({
      component: DirectionalLight,
      data: {
        direction: [0.45, -1, -0.2],
        color: [1, 0.95, 0.85],
        intensity: 4,
        castShadow: true,
        mapSize: 1024,
        cascadeCount: 4,
        shadowDistance: 45,
        shadowFilter: DirectionalShadowFilterValue.pcfVogel,
      },
    })
    .unwrap();
  const origin: [number, number, number] = [-8, 1.6, 0];
  const target: [number, number, number] = [2, 3, 0];
  const camera = world
    .spawn(
      {
        component: Transform,
        data: { pos: origin, quat: quat.fromLookAt(quat.create(), origin, target, [0, 1, 0]) },
      },
      {
        component: Camera,
        data: {
          fov: 1.05,
          aspect: 1280 / 720,
          near: 0.05,
          far: 120,
          antialias: ANTIALIAS_NONE,
          bloom: 0,
          tonemap: 0,
          exposure: 5,
          clearColor: [0, 0, 0, 1],
        },
      },
    )
    .unwrap();
  propagateTransforms(world).unwrap();
  return { world, assets, camera, light, sectionCount: decoded.submeshes.length };
}

async function buildWalkthroughCourtyardScene(useClusterLod: boolean) {
  const assets = new AssetRegistry();
  const world = new World({ assets });

  const boxRaw = createBoxGeometry(1, 1, 1).unwrap();
  const bridge = createCurvedIrregularBridgeMesh({ spanSegments: 36, crossSegments: 8 });
  const built = buildClusterLod(bridge, {
    targetClusterTriangles: 32,
    maxClusterTriangles: 64,
  }).unwrap();
  const expanded = decodeAndExpandClusterLodMesh(
    { ...bridge, clusterLod: built.bytes } as MeshAsset,
    1,
  );
  if (!expanded) throw new Error('Failed to expand Cluster LOD mesh');
  // Identical geometry, vertices, indices, and transforms across Regular and Cluster LOD paths;
  // only `clusterLod: { enabled: useClusterLod }` toggles the GPU execution path.
  const mainMesh: MeshAsset = expanded.expandedAsset;
  const boxHandle = assets.create(boxRaw).unwrap();
  const mainHandle = assets.create(mainMesh).unwrap();

  const floorMat = assets
    .create(Materials.standard({ baseColor: [0.76, 0.75, 0.72, 1], roughness: 0.82, metallic: 0 }))
    .unwrap();
  const stoneMat = assets
    .create(Materials.standard({ baseColor: [0.64, 0.61, 0.57, 1], roughness: 0.75, metallic: 0 }))
    .unwrap();
  const railMat = assets
    .create(
      Materials.standard({ baseColor: [0.22, 0.24, 0.27, 1], roughness: 0.42, metallic: 0.6 }),
    )
    .unwrap();
  const branchMat = assets
    .create(Materials.standard({ baseColor: [0.28, 0.48, 0.24, 1], roughness: 0.7, metallic: 0 }))
    .unwrap();

  // Large plaza floor spanning near (32m), middle (64m), and outer (112.5m) ranges
  world
    .spawn(
      { component: Transform, data: { pos: [0, -0.25, -36], scale: [140, 0.5, 140] } },
      { component: MeshFilter, data: { assetHandle: boxHandle } },
      { component: MeshRenderer, data: { materials: [floorMat] } },
    )
    .unwrap();

  // Near, middle, and outer colonnade & aisle arch boughs spanning z = -4 .. -46m
  for (let i = 0; i < 8; i++) {
    const z = -4 - i * 5.5;
    for (const x of [-3.2, 3.2]) {
      world
        .spawn(
          {
            component: Transform,
            data: {
              pos: [x, 2.2, z],
              scale: [0.032, 0.032, 0.032],
            },
          },
          { component: MeshFilter, data: { assetHandle: mainHandle } },
          { component: MeshRenderer, data: { materials: [stoneMat] } },
        )
        .unwrap();
    }
  }
  for (const [ax, ay, az] of [
    [0.0, 2.4, -15.0],
    [0.0, 2.8, -36.0],
  ] as const) {
    world
      .spawn(
        {
          component: Transform,
          data: {
            pos: [ax, ay, az],
            scale: [0.036, 0.036, 0.036],
          },
        },
        { component: MeshFilter, data: { assetHandle: mainHandle } },
        { component: MeshRenderer, data: { materials: [stoneMat] } },
      )
      .unwrap();
  }

  // Thin foreground railing bars (3.5 cm width) casting crisp fine-level shadows on the floor
  for (let r = -6; r <= 6; r++) {
    world
      .spawn(
        {
          component: Transform,
          data: { pos: [r * 0.45, 0.85, -3.2], scale: [0.035, 1.7, 0.035] },
        },
        { component: MeshFilter, data: { assetHandle: boxHandle } },
        { component: MeshRenderer, data: { materials: [railMat] } },
      )
      .unwrap();
  }
  world
    .spawn(
      { component: Transform, data: { pos: [0, 1.7, -3.2], scale: [6.0, 0.05, 0.05] } },
      { component: MeshFilter, data: { assetHandle: boxHandle } },
      { component: MeshRenderer, data: { materials: [railMat] } },
    )
    .unwrap();

  // Tall off-screen sunward tower behind/right of camera casting long diagonal shadow across plaza
  world
    .spawn(
      { component: Transform, data: { pos: [9.5, 8.0, 7.0], scale: [2.2, 16.0, 2.2] } },
      { component: MeshFilter, data: { assetHandle: boxHandle } },
      { component: MeshRenderer, data: { materials: [stoneMat] } },
    )
    .unwrap();

  // Tight-bounds local swaying branch (small world AABB -> sparse dirty rect!)
  const branch = world
    .spawn(
      {
        component: Transform,
        data: {
          pos: [-1.4, 2.2, -4.5],
          scale: [0.018, 0.018, 0.018],
        },
      },
      { component: MeshFilter, data: { assetHandle: mainHandle } },
      { component: MeshRenderer, data: { materials: [branchMat] } },
    )
    .unwrap();

  const light = world
    .spawn({
      component: DirectionalLight,
      data: {
        direction: [-0.52, -0.82, -0.24],
        color: [1.0, 0.96, 0.9],
        intensity: 3.6,
        castShadow: true,
        mapSize: 1024,
        cascadeCount: 4,
        shadowDistance: 45,
        shadowFilter: DirectionalShadowFilterValue.pcfVogel,
      },
    })
    .unwrap();

  const camStart: [number, number, number] = [0, 2.1, 4.0];
  const camTarget: [number, number, number] = [0, 1.4, -14.0];
  const camera = world
    .spawn(
      {
        component: Transform,
        data: {
          pos: camStart,
          quat: quat.fromLookAt(quat.create(), camStart, camTarget, [0, 1, 0]),
        },
      },
      {
        component: Camera,
        data: {
          fov: 1.0,
          aspect: 320 / 180,
          near: 0.08,
          far: 120,
          antialias: ANTIALIAS_NONE,
          bloom: 0,
          tonemap: 0,
          exposure: 1.2,
          clearColor: [0.16, 0.2, 0.26, 1],
        },
      },
    )
    .unwrap();

  propagateTransforms(world).unwrap();
  return { world, assets, camera, light, branch, useClusterLod };
}

function setCameraPose(
  world: World,
  camera: ReturnType<World['spawn']> extends { value: infer E } ? E : never,
  eye: readonly [number, number, number],
  target: readonly [number, number, number],
  cut = false,
): void {
  world
    .set(camera, Transform, {
      pos: [eye[0], eye[1], eye[2]],
      quat: quat.fromLookAt(
        quat.create(),
        [eye[0], eye[1], eye[2]],
        [target[0], target[1], target[2]],
        [0, 1, 0],
      ),
    })
    .unwrap();
  if (cut) {
    const prev = world.get(camera, Camera).unwrap().historyVersion;
    world.set(camera, Camera, { historyVersion: prev + 1 }).unwrap();
  }
  propagateTransforms(world).unwrap();
}

describe.skipIf(SKIP_DAWN)(
  'VSM Special Topic 25: Multi-level Clipmap, Pixel Attribution & Page Budget (Dawn + RHI Debug)',
  () => {
    const sponzaDir = locateKhronosSponzaDir();

    it.skipIf(sponzaDir === undefined)(
      'compares 2-level baselines vs 3-level clipmap (32m+64m/1024) and async dynamic budget on Khronos Sponza 1280x720 with ROI attribution and RHI Debug tape',
      async () => {
        let recorder: RecorderAttachment | undefined;
        const { kernel, native } = await createOwnedHeadlessKernelWithDevice({
          validation: true,
          async deviceCreated(device) {
            recorder = (await attachGpuDeviceRecorder(device)).unwrap();
          },
        });
        const host = KernelRenderHost.create(kernel, {
          renderPlugins: [standard3dBrowserPlugin()],
          headless: true,
          hdrFormat: 'rgba16float',
          outputFormat: 'rgba8unorm',
          autoSyncAssets: true,
          autoSyncEcsFeatures: true,
        }).unwrap();
        const scene = await buildKhronosSponzaAtriumWorld(mustDefined(sponzaDir));

        try {
          expect(scene.sectionCount).toBe(103);
          let ticket = 1;
          const runAtriumCold = async (
            label: string,
            opts: VirtualShadowMapOptions,
            tapeName?: string,
          ) => {
            host
              .renderWorld(scene.world, {
                width: 1280,
                height: 720,
                renderPath: 'deferred',
                virtualShadowMap: false,
              })
              .unwrap();
            await native.queue.onSubmittedWorkDone();
            const pending = tapeName && recorder ? recorder.captureFrame() : undefined;
            if (pending && recorder) (await recorder.frameBoundary()).unwrap();
            const tk = ticket++;
            host
              .renderWorld(scene.world, {
                width: 1280,
                height: 720,
                renderPath: 'deferred',
                virtualShadowMap: {
                  ...opts,
                  enabled: true,
                  maxRasterWindows: 256,
                  attributionStats: true,
                  captureProjectedShadow: true,
                },
                readbackTicketId: tk,
              })
              .unwrap();
            const pixels = new Uint8Array((await host.readbackTicket(tk)).unwrap().pixels);
            await native.queue.onSubmittedWorkDone();
            let tapeSummary: ReturnType<typeof summarizeTapePasses> | undefined;
            if (pending && recorder && tapeName) {
              (await recorder.frameBoundary()).unwrap();
              const bytes = (await pending).unwrap().bytes;
              saveArtifact(tapeName, bytes);
              tapeSummary = summarizeTapePasses(bytes);
            }
            const attr = mustDefined(await host.readVirtualShadowMapAttribution());
            const diag = mustDefined(host.getVirtualShadowMapDiagnostics());
            const own = mustDefined(await host.readVirtualShadowMapOwnership());
            expect(attr).toBeDefined();
            expect(attr.projectedShadow).toBeDefined();
            const proj = mustDefined(attr.projectedShadow).rgba;
            const floorAttr = summarizeVirtualShadowMapProjectedRoi(proj, 1280, 720, FLOOR_ROI);
            const clothAttr = summarizeVirtualShadowMapProjectedRoi(proj, 1280, 720, CLOTH_ROI);
            await saveRgbaPng(`sponza-${label}.png`, 1280, 720, pixels);
            return { label, pixels, proj, attr, diag, own, floorAttr, clothAttr, tapeSummary };
          };

          const c32_1024 = await runAtriumCold(
            '2L-32m-1024',
            {
              clipmapLevels: 2,
              firstLevelExtent: 32,
              maxPhysicalPages: 1024,
            },
            'sponza-2level-32m-1024.rhitape',
          );
          const c32_2048 = await runAtriumCold('2L-32m-2048-ref', {
            clipmapLevels: 2,
            firstLevelExtent: 32,
            maxPhysicalPages: 2048,
          });
          const c40_1024 = await runAtriumCold('2L-40m-1024', {
            clipmapLevels: 2,
            firstLevelExtent: 40,
            maxPhysicalPages: 1024,
          });
          const c48_1024 = await runAtriumCold('2L-48m-1024', {
            clipmapLevels: 2,
            firstLevelExtent: 48,
            maxPhysicalPages: 1024,
          });
          const c3L_fixed = await runAtriumCold(
            '3L-32m-64m-1024-fixed',
            {
              clipmapLevels: 3,
              firstLevelExtent: 32,
              middleLevelExtent: 64,
              maxPhysicalPages: 1024,
            },
            'sponza-3level-32m-64m-1024.rhitape',
          );

          expect(c32_1024.tapeSummary?.passLabels).toContain('vsm-mark-pages');
          expect(c32_1024.tapeSummary?.passLabels).toContain('vsm-raster');
          expect(c32_1024.tapeSummary?.passLabels).toContain('vsm-directional-projection');
          expect(c3L_fixed.tapeSummary?.passLabels).toContain('vsm-mark-pages');
          expect(c3L_fixed.tapeSummary?.passLabels).toContain('vsm-allocate-pages');
          expect(c3L_fixed.tapeSummary?.passLabels).toContain('vsm-clear-slots');
          expect(c3L_fixed.tapeSummary?.passLabels).toContain('vsm-raster');
          expect(c3L_fixed.tapeSummary?.passLabels).toContain('vsm-directional-projection');

          // Verify 2-level baseline alignment with design reference (1499/1024/475, 1499/1499/0, 1000/1000/0, 720/720/0).
          // Under center-out page allocation, the 475 missing pages spill peripheral regions to outer (>50k pixels)
          // while protecting foreground floor and blue-cloth ROIs in near; 3-level still eliminates all missing pages.
          expect(c32_1024.attr.totalRequestedPages).toBe(1499);
          expect(c32_1024.attr.near.missingPages).toBe(475);
          expect(c32_1024.attr.totalActiveWindowCount).toBe(35);
          expect(c32_1024.attr.pixelAttribution.unmappedPixels).toBe(0);
          expect(c32_1024.attr.pixelAttribution.sampledByLevel.outer).toBeGreaterThan(50_000);
          expect(c32_1024.floorAttr.sampledByLevel.near).toBe(8856);
          expect(c32_1024.clothAttr.sampledByLevel.near).toBe(21384);

          expect(c32_2048.attr.totalRequestedPages).toBe(1499);
          expect(c32_2048.attr.near.missingPages).toBe(0);
          expect(c32_2048.attr.totalActiveWindowCount).toBe(45);
          expect(c32_2048.attr.pixelAttribution.sampledByLevel.outer).toBe(0);

          expect(c40_1024.attr.totalRequestedPages).toBe(1000);
          expect(c40_1024.attr.near.missingPages).toBe(0);
          expect(c48_1024.attr.totalRequestedPages).toBeGreaterThanOrEqual(718);
          expect(c48_1024.attr.totalRequestedPages).toBeLessThanOrEqual(722);
          expect(c48_1024.attr.near.missingPages).toBe(0);

          // Verify fixed 3-level (32m + 64m + 112.5m sharing 1,024 pages):
          // - Zero missing pages, zero unmapped pixels, zero outer-fallback pixels
          // - Floor diagonal ROI (502,572,108,82) and blue cloth ROI (249,398,162,132) 100% sampled at 32m near
          // - Strictly beats 32m/1024, 40m/1024, and 48m/1024 on floor ROI, cloth ROI, and full-image error!
          expect(c3L_fixed.diag.clipmapLevels).toBe(3);
          expect(c3L_fixed.diag.csmFallbackBytes).toBe(0);
          expect(c3L_fixed.attr.near.missingPages).toBe(0);
          expect(c3L_fixed.attr.middle?.missingPages).toBe(0);
          expect(c3L_fixed.attr.outer.missingPages).toBe(0);
          expect(c3L_fixed.attr.coverageAssessment.coverageSatisfied).toBe(true);
          expect(c3L_fixed.attr.pixelAttribution.unmappedPixels).toBe(0);
          expect(c3L_fixed.attr.pixelAttribution.sampledByLevel.near).toBeGreaterThan(750_000);
          expect(c3L_fixed.attr.pixelAttribution.sampledByLevel.middle).toBeGreaterThan(80_000);
          expect(c3L_fixed.attr.pixelAttribution.sampledByLevel.outer).toBe(0);
          expect(c3L_fixed.own.bidirectionalOwnershipErrors).toBe(0);
          expect(c3L_fixed.own.staleProjectionMappedPages).toBe(0);

          expect(c3L_fixed.floorAttr.sampledByLevel.near).toBe(8856);
          expect(c3L_fixed.clothAttr.sampledByLevel.near).toBe(21384);

          const summarizeRow = (row: typeof c32_1024) => ({
            label: row.label,
            clipmapLevels: row.diag.clipmapLevels,
            activeBufferMiB: Number((row.diag.activeBufferBytes / (1024 * 1024)).toFixed(2)),
            selectionThresholds: row.diag.selectionThresholds,
            totalRequestedPages: row.attr.totalRequestedPages,
            totalActiveWindows: row.attr.totalActiveWindowCount,
            near: {
              requested: row.attr.near.requestedPages,
              allocated: row.attr.near.allocatedPages,
              missing: row.attr.near.missingPages,
              windows: row.attr.near.activeWindowCount,
            },
            middle: row.attr.middle
              ? {
                  requested: row.attr.middle.requestedPages,
                  allocated: row.attr.middle.allocatedPages,
                  missing: row.attr.middle.missingPages,
                  windows: row.attr.middle.activeWindowCount,
                }
              : null,
            outer: {
              requested: row.attr.outer.requestedPages,
              allocated: row.attr.outer.allocatedPages,
              missing: row.attr.outer.missingPages,
              windows: row.attr.outer.activeWindowCount,
            },
            pixelAttribution: row.attr.pixelAttribution,
            fullLitErr: computeLitRoiError(row.pixels, c32_2048.pixels, 1280, {
              x: 0,
              y: 0,
              width: 1280,
              height: 720,
            }),
            floorLitErr: computeLitRoiError(row.pixels, c32_2048.pixels, 1280, FLOOR_ROI),
            floorVisErr: computeVisibilityRoiError(row.proj, c32_2048.proj, 1280, FLOOR_ROI),
            floorRoiAttribution: row.floorAttr,
            clothLitErr: computeLitRoiError(row.pixels, c32_2048.pixels, 1280, CLOTH_ROI),
            clothVisErr: computeVisibilityRoiError(row.proj, c32_2048.proj, 1280, CLOTH_ROI),
            clothRoiAttribution: row.clothAttr,
            ...(row.tapeSummary ? { tapeSummary: row.tapeSummary } : {}),
          });

          const s32_1024 = summarizeRow(c32_1024);
          const s32_2048 = summarizeRow(c32_2048);
          const s40_1024 = summarizeRow(c40_1024);
          const s48_1024 = summarizeRow(c48_1024);
          const s3L_fixed = summarizeRow(c3L_fixed);

          expect(s3L_fixed.floorLitErr.diffPixels).toBe(0);
          expect(s3L_fixed.floorVisErr.diffPixels).toBe(0);
          expect(s3L_fixed.clothLitErr.mae).toBeLessThan(s40_1024.clothLitErr.mae);
          expect(s3L_fixed.clothLitErr.mae).toBeLessThan(s48_1024.clothLitErr.mae);
          expect(s3L_fixed.clothLitErr.mae).toBeLessThan(s32_1024.clothLitErr.mae);
          expect(s3L_fixed.fullLitErr.mae).toBeLessThan(s40_1024.fullLitErr.mae);
          expect(s3L_fixed.fullLitErr.mae).toBeLessThan(s48_1024.fullLitErr.mae);
          expect(s3L_fixed.fullLitErr.mae).toBeLessThan(s32_1024.fullLitErr.mae);

          // Verify RHI Debug tape on 3-level Sponza frame: all VSM passes present, zero CSM passes
          if (c3L_fixed.tapeSummary) {
            const labels = c3L_fixed.tapeSummary.passLabels.join('|');
            expect(labels).toContain('vsm-prepare-invalidate');
            expect(labels).toContain('vsm-mark-pages');
            expect(labels).toContain('vsm-allocate-pages');
            expect(labels).toContain('vsm-cull-casters');
            expect(labels).toContain('vsm-raster');
            expect(labels).toContain('vsm-directional-projection');
            expect(labels).not.toContain('directional-shadow');
          }

          // Render and validate all 3 new pixel-attribution debug viewport modes
          const debugModes: readonly VirtualShadowMapDebugMode[] = [
            'vsm-wanted-level',
            'vsm-sampled-level',
            'vsm-cross-level-reason',
          ];
          const debugOutputs: Record<string, { nonBlackPixels: number }> = {};
          for (const mode of debugModes) {
            const tk = ticket++;
            host
              .renderWorld(scene.world, {
                width: 1280,
                height: 720,
                renderPath: 'deferred',
                virtualShadowMap: {
                  enabled: true,
                  clipmapLevels: 3,
                  firstLevelExtent: 32,
                  middleLevelExtent: 64,
                  maxPhysicalPages: 1024,
                  maxRasterWindows: 256,
                  debugMode: mode,
                },
                readbackTicketId: tk,
              })
              .unwrap();
            const dbgPx = new Uint8Array((await host.readbackTicket(tk)).unwrap().pixels);
            let nonBlack = 0;
            for (let i = 0; i < dbgPx.byteLength; i += 4) {
              if ((dbgPx[i] ?? 0) + (dbgPx[i + 1] ?? 0) + (dbgPx[i + 2] ?? 0) > 20) nonBlack++;
            }
            expect(nonBlack).toBeGreaterThan(800_000);
            debugOutputs[mode] = { nonBlackPixels: nonBlack };
            await saveRgbaPng(`sponza-debug-${mode}.png`, 1280, 720, dbgPx);
          }

          // Evaluate optional async dynamic budget under intentional initial over-subscription (nearRadiusRatio: 0.28 -> >1,100 pages)
          host
            .renderWorld(scene.world, {
              width: 1280,
              height: 720,
              renderPath: 'deferred',
              virtualShadowMap: false,
            })
            .unwrap();
          const dynTrajectory: Array<{
            step: number;
            effectiveLodBias: number;
            totalRequested: number;
            missingPages: number;
            outerSampledPixels: number;
          }> = [];
          let lastDynPixels = new Uint8Array(0);
          let lastDynProj = new Uint8Array(0);
          let lastDynAttr: VirtualShadowMapAttributionSnapshot | undefined;
          for (let step = 0; step < 5; step++) {
            const tk = ticket++;
            host
              .renderWorld(scene.world, {
                width: 1280,
                height: 720,
                renderPath: 'deferred',
                virtualShadowMap: {
                  enabled: true,
                  clipmapLevels: 3,
                  firstLevelExtent: 32,
                  middleLevelExtent: 64,
                  maxPhysicalPages: 1024,
                  maxRasterWindows: 256,
                  levelSelectionPolicy: { nearRadiusRatio: 0.28, middleRadiusRatio: 0.45 },
                  dynamicBudget: { enabled: true, loadLimit: 0.85, maxLodBias: 2.0 },
                  attributionStats: true,
                  captureProjectedShadow: step === 4,
                },
                readbackTicketId: tk,
              })
              .unwrap();
            lastDynPixels = new Uint8Array((await host.readbackTicket(tk)).unwrap().pixels);
            await native.queue.onSubmittedWorkDone();
            const d = mustDefined(host.getVirtualShadowMapDiagnostics());
            const a = mustDefined(await host.readVirtualShadowMapAttribution());
            lastDynAttr = a;
            if (a.projectedShadow) lastDynProj = a.projectedShadow.rgba;
            dynTrajectory.push({
              step,
              effectiveLodBias: Number(d.selectionThresholds.effectiveLodBias.toFixed(4)),
              totalRequested: a.totalRequestedPages,
              missingPages:
                a.near.missingPages + (a.middle?.missingPages ?? 0) + a.outer.missingPages,
              outerSampledPixels: a.pixelAttribution.sampledByLevel.outer,
            });
          }
          expect(mustDefined(dynTrajectory[0]).totalRequested).toBeGreaterThan(1024);
          expect(mustDefined(dynTrajectory[0]).missingPages).toBeGreaterThan(0);
          expect(mustDefined(dynTrajectory[4]).effectiveLodBias).toBeGreaterThan(0.15);
          expect(mustDefined(dynTrajectory[4]).missingPages).toBe(0);
          expect(mustDefined(dynTrajectory[4]).outerSampledPixels).toBe(0);
          await saveRgbaPng('sponza-3L-dynamic-settled.png', 1280, 720, lastDynPixels);

          const dynSettledSummary = {
            trajectory: dynTrajectory,
            settledFullLitErr: computeLitRoiError(lastDynPixels, c32_2048.pixels, 1280, {
              x: 0,
              y: 0,
              width: 1280,
              height: 720,
            }),
            settledFloorLitErr: computeLitRoiError(lastDynPixels, c32_2048.pixels, 1280, FLOOR_ROI),
            settledFloorVisErr: computeVisibilityRoiError(
              lastDynProj,
              c32_2048.proj,
              1280,
              FLOOR_ROI,
            ),
            settledClothLitErr: computeLitRoiError(lastDynPixels, c32_2048.pixels, 1280, CLOTH_ROI),
            settledClothVisErr: computeVisibilityRoiError(
              lastDynProj,
              c32_2048.proj,
              1280,
              CLOTH_ROI,
            ),
            settledPixelAttribution: lastDynAttr?.pixelAttribution,
          };

          saveArtifact(
            'stage3-sponza-atrium-comparison.json',
            JSON.stringify(
              {
                baselinesAndThreeLevel: [s32_1024, s32_2048, s40_1024, s48_1024, s3L_fixed],
                debugOutputs,
                dynamicBudgetOverSubscriptionRecovery: dynSettledSummary,
              },
              null,
              2,
            ),
          );

          const gpuValErr = await native.popErrorScope();
          expect(gpuValErr).toBeNull();
        } finally {
          host.dispose();
          scene.assets.dispose();
          if (recorder) {
            (await recorder.dispose()).unwrap();
          }
          kernel.dispose();
        }
      },
      180_000,
    );

    it('verifies continuous walkthrough (approach, page-boundary scroll, turn, camera cut, stop), wind sway, thin railings, and off-screen casters across Regular Mesh and Cluster LOD', async () => {
      let walkRecorder: RecorderAttachment | undefined;
      const { kernel, native } = await createOwnedHeadlessKernelWithDevice({
        validation: true,
        async deviceCreated(device) {
          walkRecorder = (await attachGpuDeviceRecorder(device)).unwrap();
        },
      });
      const { kernel: refKernel, native: refNative } = await createOwnedHeadlessKernelWithDevice({
        validation: true,
      });
      const host = KernelRenderHost.create(kernel, {
        renderPlugins: [standard3dBrowserPlugin()],
        headless: true,
        hdrFormat: 'rgba16float',
        outputFormat: 'rgba8unorm',
        autoSyncAssets: true,
        autoSyncEcsFeatures: true,
      }).unwrap();
      const refHost = KernelRenderHost.create(refKernel, {
        renderPlugins: [standard3dBrowserPlugin()],
        headless: true,
        hdrFormat: 'rgba16float',
        outputFormat: 'rgba8unorm',
        autoSyncAssets: true,
        autoSyncEcsFeatures: true,
      }).unwrap();

      const resultsByGeometry: Record<string, unknown> = {};
      try {
        let ticket = 100;
        for (const useClusterLod of [false, true]) {
          const label = useClusterLod ? 'clusterLod' : 'regularMesh';
          const scene = await buildWalkthroughCourtyardScene(useClusterLod);

          const stepBoth = async (phase: string, t: number, captureTapeName?: string) => {
            const pendingTape =
              captureTapeName && walkRecorder ? walkRecorder.captureFrame() : undefined;
            if (pendingTape && walkRecorder) (await walkRecorder.frameBoundary()).unwrap();
            const tk3L = ticket++;
            host
              .renderWorld(scene.world, {
                width: 320,
                height: 180,
                elapsedSeconds: t,
                deltaSeconds: 0.016,
                renderPath: 'deferred',
                clusterLod: useClusterLod
                  ? { enabled: true, targetPixelsPerEdge: 1.5, shadowTargetPixelsPerEdge: 1.5 }
                  : false,
                visibilityBuffer: false,
                virtualShadowMap: {
                  enabled: true,
                  clipmapLevels: 3,
                  firstLevelExtent: 32,
                  middleLevelExtent: 64,
                  snapPages: 1,
                  maxPhysicalPages: 1024,
                  maxRasterWindows: 128,
                  levelSelectionPolicy: { nearRadiusRatio: 0.16, middleRadiusRatio: 0.45 },
                  attributionStats: true,
                },
                readbackTicketId: tk3L,
              })
              .unwrap();
            const px3L = new Uint8Array((await host.readbackTicket(tk3L)).unwrap().pixels);
            let tapeSummary: ReturnType<typeof summarizeTapePasses> | undefined;
            if (pendingTape && walkRecorder && captureTapeName) {
              await native.queue.onSubmittedWorkDone();
              (await walkRecorder.frameBoundary()).unwrap();
              const tapeBytes = (await pendingTape).unwrap().bytes;
              saveArtifact(captureTapeName, tapeBytes);
              tapeSummary = summarizeTapePasses(tapeBytes);
            }

            const tkRef = ticket++;
            refHost
              .renderWorld(scene.world, {
                width: 320,
                height: 180,
                elapsedSeconds: t,
                deltaSeconds: 0.016,
                renderPath: 'deferred',
                clusterLod: useClusterLod
                  ? { enabled: true, targetPixelsPerEdge: 1.5, shadowTargetPixelsPerEdge: 1.5 }
                  : false,
                visibilityBuffer: false,
                virtualShadowMap: {
                  enabled: true,
                  clipmapLevels: 2,
                  firstLevelExtent: 32,
                  snapPages: 1,
                  maxPhysicalPages: 2048,
                  maxRasterWindows: 256,
                },
                readbackTicketId: tkRef,
              })
              .unwrap();
            const pxRef = new Uint8Array((await refHost.readbackTicket(tkRef)).unwrap().pixels);
            await Promise.all([
              native.queue.onSubmittedWorkDone(),
              refNative.queue.onSubmittedWorkDone(),
            ]);

            const diag = mustDefined(host.getVirtualShadowMapDiagnostics());
            const attr = mustDefined(await host.readVirtualShadowMapAttribution());
            const own = mustDefined(await host.readVirtualShadowMapOwnership());
            const errVsRef = computeLitRoiError(px3L, pxRef, 320, {
              x: 0,
              y: 0,
              width: 320,
              height: 180,
            });
            expect(attr.pixelAttribution.unmappedPixels).toBe(0);
            expect(own.bidirectionalOwnershipErrors).toBe(0);
            expect(own.staleProjectionMappedPages).toBe(0);
            const tel = mustDefined(await host.readVirtualShadowMapTelemetry());
            return { phase, px3L, pxRef, diag, attr, own, tel, tapeSummary, errVsRef };
          };

          const frames: Array<{
            phase: string;
            cacheMode: string;
            deltaNear: readonly [number, number];
            deltaMiddle: readonly [number, number];
            hitPages: { near: number; middle: number; outer: number };
            redrawPages: { near: number; middle: number; outer: number };
            allocPages: { near: number; middle: number; outer: number };
            sampledByLevel: { near: number; middle: number; outer: number };
            maeVsRef: number;
          }> = [];
          const record = (r: Awaited<ReturnType<typeof stepBoth>>) => {
            frames.push({
              phase: r.phase,
              cacheMode: r.diag.cacheMode,
              deltaNear: [r.diag.deltaPageX, r.diag.deltaPageY],
              deltaMiddle: [r.diag.middleDeltaPageX, r.diag.middleDeltaPageY],
              hitPages: {
                near: r.attr.near.hitPages,
                middle: r.attr.middle?.hitPages ?? 0,
                outer: r.attr.outer.hitPages,
              },
              redrawPages: {
                near: r.attr.near.invalidatedRedrawPages,
                middle: r.attr.middle?.invalidatedRedrawPages ?? 0,
                outer: r.attr.outer.invalidatedRedrawPages,
              },
              allocPages: {
                near: r.attr.near.allocatedPages,
                middle: r.attr.middle?.allocatedPages ?? 0,
                outer: r.attr.outer.allocatedPages,
              },
              sampledByLevel: r.attr.pixelAttribution.sampledByLevel,
              maeVsRef: r.errVsRef.mae,
            });
          };

          // 1. Cold start (with RHI .rhitape capture and fail-fast Regular vs Cluster path assertions!)
          const f0 = await stepBoth(
            'cold-start',
            0.016,
            useClusterLod
              ? 'walkthrough-cluster-3level-cold.rhitape'
              : 'walkthrough-regular-3level-cold.rhitape',
          );
          record(f0);
          expect(f0.attr.pixelAttribution.sampledByLevel.near).toBeGreaterThan(1000);
          expect(f0.attr.pixelAttribution.sampledByLevel.middle).toBeGreaterThan(100);
          if (useClusterLod) {
            expect(f0.tel.clusterInputCount).toBeGreaterThan(0);
            expect(f0.tel.clusterOutputCount).toBeGreaterThan(0);
            expect(f0.tel.clusterDuplicatedTriangles).toBeGreaterThan(0);
            expect(f0.attr.near.cluster.uniqueClustersEmitted).toBeGreaterThan(0);
            expect(f0.attr.middle?.cluster.uniqueClustersEmitted ?? 0).toBeGreaterThan(0);
            expect(f0.attr.outer.cluster.uniqueClustersEmitted).toBeGreaterThan(0);
            expect(f0.attr.submitTradeoff.nonEmptyClusterIndirectDrawCount).toBeGreaterThan(0);
            if (f0.tapeSummary) {
              const labels = f0.tapeSummary.passLabels.join('|');
              expect(labels).toContain('cluster-lod-select');
              expect(labels).toContain('vsm-cull-casters');
              expect(labels).toContain('vsm-raster');
            }
          } else {
            expect(f0.tel.clusterInputCount).toBe(0);
            expect(f0.tel.clusterOutputCount).toBe(0);
            expect(f0.attr.totalUniqueClustersEmitted).toBe(0);
            expect(f0.attr.near.regular.uniqueInstancesEmitted).toBeGreaterThan(0);
          }

          // 2. Approach + cross integer page boundaries on both near (0.25m) and middle (0.50m)
          setCameraPose(scene.world, scene.camera, [0.8, 2.0, 1.5], [0.8, 1.4, -16.5], false);
          const fScroll = await stepBoth('approach-scroll', 0.032);
          record(fScroll);
          expect(fScroll.diag.cacheMode).toBe('cached');
          expect(
            Math.abs(fScroll.diag.deltaPageX) + Math.abs(fScroll.diag.deltaPageY),
          ).toBeGreaterThan(0);
          expect(fScroll.attr.near.hitPages).toBeGreaterThan(10);
          expect(fScroll.attr.middle?.hitPages ?? 0).toBeGreaterThanOrEqual(4);

          // 3. Camera yaw turn (light static -> cached clipmap scroll + newly exposed edge pages)
          setCameraPose(scene.world, scene.camera, [0.8, 2.0, 1.5], [5.5, 1.5, -14.0], false);
          const fTurn = await stepBoth('camera-yaw-turn', 0.048);
          record(fTurn);
          expect(fTurn.diag.cacheMode).toBe('cached');
          expect(fTurn.attr.near.hitPages + (fTurn.attr.middle?.hitPages ?? 0)).toBeGreaterThan(15);

          // 4. Camera cut (teleport + historyVersion bump) -> maintains 0 unmapped pixels
          setCameraPose(scene.world, scene.camera, [-2.5, 2.4, -6.0], [1.5, 1.3, -24.0], true);
          const fCut = await stepBoth('camera-cut', 0.064);
          record(fCut);
          expect(fCut.attr.pixelAttribution.unmappedPixels).toBe(0);

          // 5. Return home & settle warm static cache
          setCameraPose(scene.world, scene.camera, [0, 2.1, 4.0], [0, 1.4, -14.0], true);
          await stepBoth('return-home-warm', 0.08);
          const fSteadyPreWind = await stepBoth('steady-pre-wind', 0.096);
          record(fSteadyPreWind);
          expect(fSteadyPreWind.attr.near.allocatedPages).toBe(0);
          expect(fSteadyPreWind.attr.near.invalidatedRedrawPages).toBe(0);

          // 6. Sparse local branch wind sway: hits > 0, 0 < dirtyPages << residentPages, real shadow pixel change, 0 diff on recovery!
          scene.world
            .set(scene.branch, Transform, {
              pos: [-0.95, 2.2, -4.5],
              scale: [0.018, 0.018, 0.018],
            })
            .unwrap();
          propagateTransforms(scene.world).unwrap();
          const fSway = await stepBoth('sparse-branch-sway', 0.112);
          if (useClusterLod) {
            expect(fSway.tel.clusterInputCount).toBeGreaterThan(0);
            expect(fSway.tel.clusterOutputCount).toBeGreaterThan(0);
            expect(fSway.attr.totalUniqueClustersEmitted).toBeGreaterThan(0);
          }
          record(fSway);
          const totalHitsSway =
            fSway.attr.near.hitPages +
            (fSway.attr.middle?.hitPages ?? 0) +
            fSway.attr.outer.hitPages;
          const totalRedrawSway =
            fSway.attr.near.invalidatedRedrawPages +
            (fSway.attr.middle?.invalidatedRedrawPages ?? 0) +
            fSway.attr.outer.invalidatedRedrawPages;
          expect(totalHitsSway).toBeGreaterThan(40);
          expect(totalRedrawSway).toBeGreaterThan(0);
          expect(totalRedrawSway).toBeLessThan(totalHitsSway);
          const swayDiff = computeLitRoiError(fSway.px3L, fSteadyPreWind.px3L, 320, {
            x: 0,
            y: 0,
            width: 320,
            height: 180,
          });
          expect(swayDiff.diffPixels).toBeGreaterThan(5);

          // Wind returns to rest -> exact 0 pixel diff vs pre-wind steady state!
          scene.world
            .set(scene.branch, Transform, {
              pos: [-1.4, 2.2, -4.5],
              scale: [0.018, 0.018, 0.018],
            })
            .unwrap();
          propagateTransforms(scene.world).unwrap();
          await stepBoth('branch-return-rest', 0.128);
          const fRestSteady = await stepBoth('branch-rest-steady', 0.144);
          record(fRestSteady);
          const restDiff = computeLitRoiError(fRestSteady.px3L, fSteadyPreWind.px3L, 320, {
            x: 0,
            y: 0,
            width: 320,
            height: 180,
          });
          expect(restDiff.diffPixels).toBe(0);

          resultsByGeometry[label] = {
            frames,
            swayDiffPixels: swayDiff.diffPixels,
            restDiffPixels: restDiff.diffPixels,
            totalHitsSway,
            totalRedrawSway,
          };
          scene.assets.dispose();
        }

        saveArtifact(
          'stage3-walkthrough-and-sway.json',
          JSON.stringify(resultsByGeometry, null, 2),
        );
        expect(await native.popErrorScope()).toBeNull();
        expect(await refNative.popErrorScope()).toBeNull();
      } finally {
        host.dispose();
        refHost.dispose();
        if (walkRecorder) {
          (await walkRecorder.dispose()).unwrap();
        }
        kernel.dispose();
        refKernel.dispose();
      }
    }, 120_000);

    it('enforces red-line per-level isolation, custom levelSelectionPolicy, tiny-pool coverageAssessment, window overflow rollback, 2->3 replacementPeakBytes, submitFrame fault recovery, below-minimum-coverage-capacity, and disabled 0-cost', async () => {
      let nextFault: KernelSubmitFault | undefined;
      const { kernel, native } = await createOwnedHeadlessKernelWithDevice({
        validation: true,
        submitFault: () => {
          const f = nextFault;
          nextFault = undefined;
          return f;
        },
      });
      const renderer = KernelStandardSceneRenderer.create(kernel, {
        headless: true,
        hdrFormat: 'rgba16float',
        outputFormat: 'rgba8unorm',
        shadowMapSize: 1024,
      }).unwrap();
      mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);

      try {
        const box = createBoxGeometry(1, 1, 1).unwrap();
        renderer
          .ensureMesh({
            key: 'unit-box',
            vertices: box.vertices,
            indices: box.indices,
            boundsMin: [-0.5, -0.5, -0.5],
            boundsMax: [0.5, 0.5, 0.5],
          })
          .unwrap();
        renderer
          .ensureMaterial({
            key: 'stone',
            baseColor: [0.8, 0.78, 0.74, 1],
            roughness: 0.7,
            metallic: 0,
          })
          .unwrap();

        const idMat = (tx: number, ty: number, tz: number, sx: number, sy: number, sz: number) =>
          Float32Array.of(sx, 0, 0, 0, 0, sy, 0, 0, 0, 0, sz, 0, tx, ty, tz, 1);

        // Floor on layer 0x1, near caster on layer 0x2, middle caster on layer 0x4
        const objects = [
          {
            entityId: 1,
            meshKey: 'unit-box',
            materialKey: 'stone',
            worldMatrix: idMat(0, -0.25, -14, 80, 0.5, 80),
            castShadow: false,
            receiveShadow: true,
            mobility: 'static' as const,
            layerMask: 0x1,
          },
          {
            entityId: 2,
            meshKey: 'unit-box',
            materialKey: 'stone',
            worldMatrix: idMat(-1.2, 1.6, -2.5, 1.4, 3.2, 1.4),
            castShadow: true,
            receiveShadow: true,
            mobility: 'static' as const,
            layerMask: 0x2,
          },
          {
            entityId: 3,
            meshKey: 'unit-box',
            materialKey: 'stone',
            worldMatrix: idMat(2.0, 2.5, -16.0, 2.4, 5.0, 2.4),
            castShadow: true,
            receiveShadow: true,
            mobility: 'static' as const,
            layerMask: 0x4,
          },
          {
            entityId: 4,
            meshKey: 'unit-box',
            materialKey: 'stone',
            worldMatrix: idMat(2.2, -0.25, -4.5, 0.45, 0.5, 0.45),
            castShadow: false,
            receiveShadow: true,
            mobility: 'static' as const,
            layerMask: 0x8,
          },
        ];

        const eye: [number, number, number] = [0, 2.2, 3.5];
        const tgt: [number, number, number] = [0, 1.2, -18.0];
        const view = kernelMat4LookAt(eye, tgt, [0, 1, 0], new Float32Array(16));
        const proj = kernelMat4Perspective(1.0, 160 / 120, 0.1, 120, new Float32Array(16));
        const vp = kernelMat4Multiply(proj, view, new Float32Array(16));

        let elapsed = 0;
        const draw = (
          vsm: boolean | VirtualShadowMapOptions,
          cascadeMasks?: readonly number[],
          cullMask = 0x1,
        ) => {
          elapsed += 0.016;
          const lights = [
            {
              id: 1,
              kind: 'directional' as const,
              direction: [-0.36, -0.9, -0.24] as const,
              color: [1, 0.98, 0.94] as const,
              intensity: 3.2,
              castShadow: true,
              shadowDistance: 55,
              shadowLayerMask: 0x7,
              ...(cascadeMasks !== undefined ? { shadowCascadeLayerMasks: cascadeMasks } : {}),
            },
          ];
          return renderer.renderFrame({
            width: 160,
            height: 120,
            deferredPath: true,
            virtualShadowMap: vsm,
            camera: {
              viewProj: vp,
              view,
              proj,
              position: eye,
              near: 0.1,
              far: 120,
              cullMask,
            },
            lights,
            objects,
            elapsedSeconds: elapsed,
            deltaSeconds: 0.016,
          });
        };

        // 1. Start 2-level (256 pages), then switch to 3-level (128 pages) -> verify coexistence replacementPeakBytes!
        draw({
          enabled: true,
          clipmapLevels: 2,
          firstLevelExtent: 32,
          maxPhysicalPages: 256,
        }).unwrap();
        await native.queue.onSubmittedWorkDone();
        const bytes2L = mustDefined(renderer.getVirtualShadowMapDiagnostics()).activeBufferBytes;

        draw({
          enabled: true,
          clipmapLevels: 3,
          firstLevelExtent: 32,
          middleLevelExtent: 64,
          maxPhysicalPages: 128,
          attributionStats: true,
        }).unwrap();
        const diagSwitch = mustDefined(renderer.getVirtualShadowMapDiagnostics());
        expect(diagSwitch.clipmapLevels).toBe(3);
        expect(diagSwitch.replacementPeakBytes).toBeGreaterThan(bytes2L);
        await native.queue.onSubmittedWorkDone();

        // 2. Warm 3-level steady state with cascadeMasks [7, 7, 7], then change ONLY middle mask [7, 3, 7]!
        draw(
          {
            enabled: true,
            clipmapLevels: 3,
            firstLevelExtent: 32,
            middleLevelExtent: 64,
            maxPhysicalPages: 512,
            levelSelectionPolicy: { nearRadiusRatio: 0.12, middleRadiusRatio: 0.45 },
            attributionStats: true,
          },
          [7, 7, 7],
        ).unwrap();
        await native.queue.onSubmittedWorkDone();
        draw(
          {
            enabled: true,
            clipmapLevels: 3,
            firstLevelExtent: 32,
            middleLevelExtent: 64,
            maxPhysicalPages: 512,
            levelSelectionPolicy: { nearRadiusRatio: 0.12, middleRadiusRatio: 0.45 },
            attributionStats: true,
          },
          [7, 7, 7],
        ).unwrap();
        await native.queue.onSubmittedWorkDone();
        const steadyBeforeMid = mustDefined(await renderer.readVirtualShadowMapAttribution());
        expect(steadyBeforeMid.near.hitPages).toBeGreaterThan(0);
        expect(steadyBeforeMid.middle?.hitPages ?? 0).toBeGreaterThan(0);

        // Inject post-record submitFrame failure on middle-only mask change [7, 3, 7] -> retry must still reset middle!
        nextFault = {
          code: 'injected-mid-mask-submit-fault',
          hint: 'post-record submitFrame fault before queue submit',
        };
        const faulted = draw(
          {
            enabled: true,
            clipmapLevels: 3,
            firstLevelExtent: 32,
            middleLevelExtent: 64,
            maxPhysicalPages: 512,
            levelSelectionPolicy: { nearRadiusRatio: 0.12, middleRadiusRatio: 0.45 },
            attributionStats: true,
          },
          [7, 3, 7],
        );
        expect(faulted.ok).toBe(false);

        // Retry [7, 3, 7]: near & outer MUST keep cache hits (0 near redraws!), while middle resets cleanly!
        draw(
          {
            enabled: true,
            clipmapLevels: 3,
            firstLevelExtent: 32,
            middleLevelExtent: 64,
            maxPhysicalPages: 512,
            levelSelectionPolicy: { nearRadiusRatio: 0.12, middleRadiusRatio: 0.45 },
            attributionStats: true,
          },
          [7, 3, 7],
        ).unwrap();
        await native.queue.onSubmittedWorkDone();
        const midIsolated = mustDefined(await renderer.readVirtualShadowMapAttribution());
        expect(midIsolated.near.hitPages).toBeGreaterThan(0);
        expect(midIsolated.near.allocatedPages).toBe(0);
        expect(midIsolated.middle?.hitPages).toBe(0);
        expect(midIsolated.middle?.allocatedPages ?? 0).toBeGreaterThan(0);

        // 3. Per-level manual dirty ('near' only) leaves middle & outer cache hits untouched!
        renderer.invalidateVirtualShadowMap('near');
        draw(
          {
            enabled: true,
            clipmapLevels: 3,
            firstLevelExtent: 32,
            middleLevelExtent: 64,
            maxPhysicalPages: 512,
            levelSelectionPolicy: { nearRadiusRatio: 0.12, middleRadiusRatio: 0.45 },
            attributionStats: true,
          },
          [7, 3, 7],
        ).unwrap();
        await native.queue.onSubmittedWorkDone();
        const nearDirtyOnly = mustDefined(await renderer.readVirtualShadowMapAttribution());
        expect(nearDirtyOnly.near.invalidatedRedrawPages).toBeGreaterThan(0);
        expect(nearDirtyOnly.middle?.hitPages ?? 0).toBeGreaterThan(0);
        expect(nearDirtyOnly.middle?.invalidatedRedrawPages).toBe(0);

        // 4. Custom levelSelectionPolicy callback replaces target distances cleanly
        draw({
          enabled: true,
          clipmapLevels: 3,
          firstLevelExtent: 32,
          middleLevelExtent: 64,
          maxPhysicalPages: 256,
          attributionStats: true,
          levelSelectionPolicy: () => ({
            nearMaxDistance: 3.5,
            middleMaxDistance: 14.0,
            distanceMetric: 'light-xy-chebyshev',
          }),
        }).unwrap();
        await native.queue.onSubmittedWorkDone();
        const customDiag = mustDefined(renderer.getVirtualShadowMapDiagnostics());
        expect(customDiag.selectionThresholds.nearMaxDistance).toBeCloseTo(3.5, 5);
        expect(customDiag.selectionThresholds.middleMaxDistance).toBeCloseTo(14.0, 5);
        expect(customDiag.selectionThresholds.distanceMetric).toBe('light-xy-chebyshev');

        // 5a. 1-page physical pool (maxPhysicalPages: 1, ample maxRasterWindows: 32):
        // coarseSide=1 fits its single outer safety-net page while near/middle report physical pool shortage, zero window rollback, zero CSM mix-in
        draw({
          enabled: true,
          clipmapLevels: 3,
          firstLevelExtent: 32,
          middleLevelExtent: 64,
          maxPhysicalPages: 1,
          maxRasterWindows: 32,
          attributionStats: true,
        }).unwrap();
        await native.queue.onSubmittedWorkDone();
        const onePageAttr = mustDefined(await renderer.readVirtualShadowMapAttribution());
        const onePageOwn = mustDefined(await renderer.readVirtualShadowMapOwnership());
        expect(onePageOwn.bidirectionalOwnershipErrors).toBe(0);
        expect(onePageAttr.outer.requestedPages).toBe(1);
        expect(onePageAttr.outer.allocatedPages).toBe(1);
        expect(onePageAttr.totalPoolShortagePages).toBeGreaterThan(0);
        expect(onePageAttr.totalWindowOverflowRollbackPages).toBe(0);
        expect([...renderer.getExecutedPassNames()].join('|')).not.toContain('directional-shadow');

        // 5a-2. 4-page cached physical pool where non-evictable resident near hits starve 2x2 outer requests:
        // unconditionally asserts outer.requestedPages > 1 and 'outer-coverage-exceeds-pool-capacity'
        draw(
          {
            enabled: true,
            clipmapLevels: 3,
            firstLevelExtent: 32,
            middleLevelExtent: 64,
            maxPhysicalPages: 4,
            maxRasterWindows: 32,
            levelSelectionPolicy: () => ({ nearMaxDistance: 120, middleMaxDistance: 120 }),
            attributionStats: true,
          },
          undefined,
          0x8,
        ).unwrap();
        await native.queue.onSubmittedWorkDone();
        draw(
          {
            enabled: true,
            clipmapLevels: 3,
            firstLevelExtent: 32,
            middleLevelExtent: 64,
            maxPhysicalPages: 4,
            maxRasterWindows: 32,
            levelSelectionPolicy: () => ({ nearMaxDistance: 8.0, middleMaxDistance: 8.5 }),
            attributionStats: true,
          },
          undefined,
          0x9,
        ).unwrap();
        await native.queue.onSubmittedWorkDone();
        const tinyPoolAttr = mustDefined(await renderer.readVirtualShadowMapAttribution());
        const tinyPoolOwn = mustDefined(await renderer.readVirtualShadowMapOwnership());
        expect(tinyPoolOwn.bidirectionalOwnershipErrors).toBe(0);
        expect(tinyPoolAttr.near.hitPages).toBeGreaterThan(0);
        expect(tinyPoolAttr.outer.requestedPages).toBeGreaterThan(1);
        expect(tinyPoolAttr.outer.poolShortagePages).toBeGreaterThan(0);
        expect(tinyPoolAttr.totalWindowOverflowRollbackPages).toBe(0);
        expect(tinyPoolAttr.coverageAssessment.coverageSatisfied).toBe(false);
        expect(tinyPoolAttr.coverageAssessment.coverageFailureReason).toBe(
          'outer-coverage-exceeds-pool-capacity',
        );
        expect([...renderer.getExecutedPassNames()].join('|')).not.toContain('directional-shadow');

        // 5b. Tiny window cap (maxRasterWindows: 1, ample maxPhysicalPages: 4096) -> window rollback without physical pool shortage
        draw({
          enabled: true,
          clipmapLevels: 3,
          firstLevelExtent: 32,
          middleLevelExtent: 64,
          maxPhysicalPages: 2048,
          maxRasterWindows: 1,
          attributionStats: true,
        }).unwrap();
        await native.queue.onSubmittedWorkDone();
        const tinyWinAttr = mustDefined(await renderer.readVirtualShadowMapAttribution());
        const tinyWinOwn = mustDefined(await renderer.readVirtualShadowMapOwnership());
        expect(tinyWinOwn.bidirectionalOwnershipErrors).toBe(0);
        expect(tinyWinAttr.totalOverflowWindows).toBeGreaterThan(0);
        expect(tinyWinAttr.totalPoolShortagePages).toBe(0);
        expect(tinyWinAttr.totalWindowOverflowRollbackPages).toBeGreaterThan(0);
        expect([...renderer.getExecutedPassNames()].join('|')).not.toContain('directional-shadow');

        // 6. Below minimum coverage capacity (maxPoolBytes < 64 KiB) -> explicit structured error, zero CSM mix-in, and clean recovery
        const belowRes = draw({
          enabled: true,
          clipmapLevels: 3,
          maxPoolBytes: 8192,
        });
        expect(belowRes.ok).toBe(false);
        if (!belowRes.ok) {
          expect(belowRes.error.message).toContain('below-minimum-coverage-capacity');
        }
        await native.queue.onSubmittedWorkDone();
        const belowMinDiag = mustDefined(renderer.getVirtualShadowMapDiagnostics());
        expect(belowMinDiag.active).toBe(false);
        expect(belowMinDiag.fallbackReason).toBe('below-minimum-coverage-capacity');
        expect(belowMinDiag.csmFallbackBytes).toBe(0);

        draw({
          enabled: true,
          clipmapLevels: 3,
          firstLevelExtent: 32,
          middleLevelExtent: 64,
          maxPhysicalPages: 256,
          attributionStats: true,
        }).unwrap();
        await native.queue.onSubmittedWorkDone();
        const recoveredAttr = mustDefined(await renderer.readVirtualShadowMapAttribution());
        expect(recoveredAttr.coverageAssessment.coverageSatisfied).toBe(true);
        expect(recoveredAttr.pixelAttribution.unmappedPixels).toBe(0);

        // 7. Disabled VSM -> zero VSM passes, zero retained diagnostics
        draw(false).unwrap();
        await native.queue.onSubmittedWorkDone();
        expect(renderer.getVirtualShadowMapDiagnostics()).toBeUndefined();
        const passesDisabled = [...renderer.getExecutedPassNames()].join('|');
        expect(passesDisabled).not.toContain('vsm-');

        const gpuValErr = await native.popErrorScope();
        expect(gpuValErr).toBeNull();
      } finally {
        renderer.dispose();
        kernel.dispose();
      }
    }, 120_000);

    it('verifies R3-01 Dawn pending-readback convergence, R3-02 4-way GPU rollback vs pool shortage, and R3-03 active-level mask consistency across Regular and Cluster LOD', async () => {
      const { kernel, native } = await createOwnedHeadlessKernelWithDevice({ validation: true });
      const host = KernelRenderHost.create(kernel, {
        renderPlugins: [standard3dBrowserPlugin()],
        headless: true,
        hdrFormat: 'rgba16float',
        outputFormat: 'rgba8unorm',
        autoSyncAssets: true,
        autoSyncEcsFeatures: true,
      }).unwrap();
      const scene = await buildWalkthroughCourtyardScene(true);

      // Add a dedicated layer-0x4 Cluster LOD test prop positioned in middle range (z = -15)
      const bridge4 = createCurvedIrregularBridgeMesh({ spanSegments: 36, crossSegments: 8 });
      const built4 = buildClusterLod(bridge4, {
        targetClusterTriangles: 32,
        maxClusterTriangles: 64,
      }).unwrap();
      const exp4 = mustDefined(
        decodeAndExpandClusterLodMesh({ ...bridge4, clusterLod: built4.bytes } as MeshAsset, 1),
      );
      const handle4 = scene.assets.create(exp4.expandedAsset).unwrap();
      const mat4 = scene.assets
        .create(Materials.standard({ baseColor: [0.5, 0.3, 0.2, 1], roughness: 0.8, metallic: 0 }))
        .unwrap();
      scene.world
        .spawn(
          {
            component: Transform,
            data: { pos: [1.8, 2.4, -15.0], scale: [0.032, 0.032, 0.032] },
          },
          { component: MeshFilter, data: { assetHandle: handle4 } },
          { component: MeshRenderer, data: { materials: [mat4], renderLayers: 0x4 } },
        )
        .unwrap();
      propagateTransforms(scene.world).unwrap();

      try {
        let ticket = 700;
        // --- Part A: R3-01 / R5-02 32x toggle & 32x pool swap on real Dawn WasmWgpuRenderKernel ---
        const hadOwnCreateBefore = Object.hasOwn(native, 'createBuffer');
        let toggleIssuedTotal = 0;
        let toggleReclaimedTotal = 0;
        let toggleDroppedTotal = 0;
        for (let i = 0; i < 32; i++) {
          host
            .renderWorld(scene.world, {
              width: 160,
              height: 120,
              renderPath: 'deferred',
              clusterLod: { enabled: true },
              visibilityBuffer: false,
              virtualShadowMap: {
                enabled: true,
                clipmapLevels: 3,
                firstLevelExtent: 32,
                middleLevelExtent: 64,
                maxPhysicalPages: 256,
                dynamicBudget: { enabled: true },
              },
            })
            .unwrap();
          const onDiag = host.getVirtualShadowMapDiagnostics()?.dynamicBudget;
          toggleIssuedTotal += onDiag?.feedbackReadbacksIssued ?? 0;
          host
            .renderWorld(scene.world, {
              width: 160,
              height: 120,
              renderPath: 'deferred',
              clusterLod: { enabled: true },
              visibilityBuffer: false,
              virtualShadowMap: false,
            })
            .unwrap();
        }
        for (let i = 0; i < 32; i++) {
          host
            .renderWorld(scene.world, {
              width: 160,
              height: 120,
              renderPath: 'deferred',
              clusterLod: { enabled: true },
              visibilityBuffer: false,
              virtualShadowMap: {
                enabled: true,
                clipmapLevels: 3,
                firstLevelExtent: 32,
                middleLevelExtent: 64,
                maxPhysicalPages: i % 2 === 0 ? 192 : 256,
                dynamicBudget: { enabled: true },
              },
            })
            .unwrap();
          const swapDiag = host.getVirtualShadowMapDiagnostics()?.dynamicBudget;
          if (i === 31 && swapDiag !== undefined) {
            toggleReclaimedTotal = swapDiag.feedbackTicketsReclaimed;
            toggleDroppedTotal = swapDiag.droppedStaleFeedbacks;
          }
        }
        host
          .renderWorld(scene.world, {
            width: 160,
            height: 120,
            renderPath: 'deferred',
            virtualShadowMap: false,
          })
          .unwrap();
        await native.queue.onSubmittedWorkDone();
        await new Promise((r) => setTimeout(r, 0));

        // R5-02: Verify real in-frame readback pool (0x7000_0001+ ticket range), real GPU issue/reclaim/drain/resident stats,
        // and zero mutation of `device.createBuffer`!
        expect(Object.hasOwn(native, 'createBuffer')).toBe(hadOwnCreateBefore);
        const poolStatsAfterDrain = mustDefined(kernel.assets.getFrameReadbackPoolStats?.());
        expect(poolStatsAfterDrain.capabilityAvailable).toBe(true);
        expect(poolStatsAfterDrain.unavailableReason).toBe('none');
        expect(poolStatsAfterDrain.allocationFailures).toBe(0);
        // Real GPU issues (distinct from the 32+32 loop iterations because rapid synchronous loop can saturate 4 slots)
        expect(poolStatsAfterDrain.mapAsyncCalls).toBeGreaterThan(0);
        expect(poolStatsAfterDrain.buffersCreated).toBeGreaterThan(0);
        expect(poolStatsAfterDrain.buffersDestroyed).toBe(poolStatsAfterDrain.buffersCreated);
        expect(poolStatsAfterDrain.totalSlots).toBe(0);
        expect(poolStatsAfterDrain.availableSlots).toBe(0);
        expect(poolStatsAfterDrain.stagedInFrameSlots).toBe(0);
        expect(poolStatsAfterDrain.pendingMapSlots).toBe(0);
        expect(poolStatsAfterDrain.mappedUnconsumedSlots).toBe(0);
        expect(poolStatsAfterDrain.retiringSlots).toBe(0);
        expect(poolStatsAfterDrain.residentBytes).toBe(0);
        expect(toggleIssuedTotal).toBeGreaterThan(0);
        expect(toggleReclaimedTotal).toBeGreaterThan(0);
        expect(toggleDroppedTotal).toBeGreaterThanOrEqual(0);

        // Probe the real in-frame readback pool ticket range (`0x7000_0001+`) AND verify zero legacy `begin_read_buffer` leaks.
        const probeBuf = kernel.assets.createBuffer(
          { size: 64, usage: 0x0080 | 0x0008 | 0x0004, label: 'r5-02.probe' },
          new Uint8Array(64),
        );
        expect(probeBuf.ok).toBe(true);
        if (probeBuf.ok) {
          const pooledProbe = kernel.assets.scheduleFrameReadBuffer?.(probeBuf.value, 48);
          expect(pooledProbe).toBeDefined();
          expect(mustDefined(pooledProbe) >>> 0).toBeGreaterThanOrEqual(0x7000_0001);
          expect(mustDefined(pooledProbe) >>> 0).toBeLessThanOrEqual(0x7fff_ffff);
          kernel.assets.abandonStagedFrameReadBuffer?.(mustDefined(pooledProbe));
          kernel.assets.trimIdleFrameReadbackPool?.();
          expect(mustDefined(kernel.assets.getFrameReadbackPoolStats?.()).residentBytes).toBe(0);

          const legacyProbe = kernel.assets.beginReadBuffer?.(probeBuf.value, 48);
          expect(legacyProbe).toBe(0x8000_0001);
          kernel.assets.discardReadbackTicket?.(mustDefined(legacyProbe));
          await native.queue.onSubmittedWorkDone();
          kernel.assets.destroyBuffer(probeBuf.value);
        }

        // --- Part B: R3-02 4-way real Dawn GPU rollback vs physical pool shortage ---
        const runFourWayArm = async (
          armName: string,
          vsmOpts: VirtualShadowMapOptions,
          framesCount: number,
        ) => {
          let lastPx = new Uint8Array(0);
          let firstAttr: VirtualShadowMapAttributionSnapshot | undefined;
          let lastAttr: VirtualShadowMapAttributionSnapshot | undefined;
          for (let f = 0; f < framesCount; f++) {
            const tk = ticket++;
            host
              .renderWorld(scene.world, {
                width: 240,
                height: 135,
                renderPath: 'deferred',
                clusterLod: {
                  enabled: true,
                  targetPixelsPerEdge: 1.5,
                  shadowTargetPixelsPerEdge: 1.5,
                },
                visibilityBuffer: false,
                virtualShadowMap: {
                  levelSelectionPolicy: { nearRadiusRatio: 0.14, middleRadiusRatio: 0.28 },
                  ...vsmOpts,
                  enabled: true,
                  attributionStats: true,
                },
                readbackTicketId: tk,
              })
              .unwrap();
            lastPx = new Uint8Array((await host.readbackTicket(tk)).unwrap().pixels);
            await native.queue.onSubmittedWorkDone();
            const attr = mustDefined(await host.readVirtualShadowMapAttribution());
            if (f === 0) firstAttr = attr;
            lastAttr = attr;
          }
          const diag = mustDefined(host.getVirtualShadowMapDiagnostics());
          return {
            armName,
            firstAttr: mustDefined(firstAttr),
            lastAttr: mustDefined(lastAttr),
            diag,
            lastPx,
          };
        };

        // Reset VSM cleanly before Arm (a)
        host
          .renderWorld(scene.world, {
            width: 240,
            height: 135,
            renderPath: 'deferred',
            virtualShadowMap: false,
          })
          .unwrap();
        // Arm (a): Ample pool (4096 pages), insufficient windows (maxRasterWindows: 1) -> real window rollback, 0 pool shortage, 0 bias!
        const armWindowRb = await runFourWayArm(
          'window-overflow-rollback',
          {
            clipmapLevels: 3,
            firstLevelExtent: 32,
            middleLevelExtent: 64,
            maxPhysicalPages: 2048,
            maxRasterWindows: 1,
            maxWindowClusterIndices: 65536,
            dynamicBudget: { enabled: true, loadLimit: 0.85, maxLodBias: 2.0 },
          },
          5,
        );
        expect(armWindowRb.firstAttr.totalPoolShortagePages).toBe(0);
        expect(armWindowRb.firstAttr.totalWindowOverflowRollbackPages).toBeGreaterThan(0);
        expect(armWindowRb.firstAttr.totalUniqueDemandPages).toBeLessThan(1500);
        expect(armWindowRb.diag.selectionThresholds.effectiveLodBias).toBe(0);

        // Reset VSM cleanly before Arm (b)
        host
          .renderWorld(scene.world, {
            width: 240,
            height: 135,
            renderPath: 'deferred',
            virtualShadowMap: false,
          })
          .unwrap();
        // Arm (b): Ample pool (4096 pages) & windows (128), tiny cluster index capacity (48) -> real index rollback, 0 pool shortage, 0 bias!
        const armIndexRb = await runFourWayArm(
          'cluster-index-overflow-rollback',
          {
            clipmapLevels: 3,
            firstLevelExtent: 32,
            middleLevelExtent: 64,
            maxPhysicalPages: 2048,
            maxRasterWindows: 128,
            maxWindowClusterIndices: 48,
            dynamicBudget: { enabled: true, loadLimit: 0.85, maxLodBias: 2.0 },
          },
          5,
        );
        expect(armIndexRb.firstAttr.totalPoolShortagePages).toBe(0);
        expect(armIndexRb.firstAttr.totalIndexOverflowRollbackPages).toBeGreaterThan(0);
        expect(armIndexRb.diag.selectionThresholds.effectiveLodBias).toBe(0);

        // Reset VSM cleanly before Arm (c)
        host
          .renderWorld(scene.world, {
            width: 240,
            height: 135,
            renderPath: 'deferred',
            virtualShadowMap: false,
          })
          .unwrap();
        // Arm (c): True physical pool shortage (maxPhysicalPages: 512) -> poolShortage > 0, raises effectiveLodBias > 0!
        const armPoolShortage = await runFourWayArm(
          'true-physical-pool-shortage',
          {
            clipmapLevels: 3,
            firstLevelExtent: 32,
            middleLevelExtent: 64,
            maxPhysicalPages: 256,
            maxRasterWindows: 128,
            maxWindowClusterIndices: 65536,
            dynamicBudget: {
              enabled: true,
              loadLimit: 0.85,
              maxLodBias: 2.0,
              recoveryDelayFrames: 2,
              recoveryLerp: 0.65,
            },
          },
          5,
        );
        expect(armPoolShortage.firstAttr.totalPoolShortagePages).toBeGreaterThan(0);
        expect(armPoolShortage.firstAttr.totalWindowOverflowRollbackPages).toBe(0);
        expect(armPoolShortage.firstAttr.totalIndexOverflowRollbackPages).toBe(0);
        expect(armPoolShortage.diag.selectionThresholds.effectiveLodBias).toBeGreaterThan(0.2);

        // Arm (d): Relieve pool pressure (increase pool to 4096 pages) -> bias recovers smoothly back to ~0, 0 unmapped!
        const armRecovered = await runFourWayArm(
          'pressure-relieved-recovery',
          {
            clipmapLevels: 3,
            firstLevelExtent: 32,
            middleLevelExtent: 64,
            maxPhysicalPages: 2048,
            maxRasterWindows: 128,
            maxWindowClusterIndices: 65536,
            dynamicBudget: {
              enabled: true,
              loadLimit: 0.85,
              maxLodBias: 2.0,
              recoveryDelayFrames: 1,
              recoveryLerp: 0.75,
            },
          },
          10,
        );
        expect(armRecovered.lastAttr.totalPoolShortagePages).toBe(0);
        expect(armRecovered.lastAttr.pixelAttribution.unmappedPixels).toBe(0);
        expect(armRecovered.diag.selectionThresholds.effectiveLodBias).toBeLessThan(0.05);

        // Cleanly shut down dynamicBudget on `host` before Part C so zero feedback readbacks stay pending
        host
          .renderWorld(scene.world, {
            width: 240,
            height: 135,
            renderPath: 'deferred',
            virtualShadowMap: false,
          })
          .unwrap();
        await native.queue.onSubmittedWorkDone();

        // --- Part C: R3-03 Real Dawn GPU active-level layer mask consistency across Regular and Cluster ---
        const idMat4 = (tx: number, ty: number, tz: number, sx: number, sy: number, sz: number) =>
          Float32Array.of(sx, 0, 0, 0, 0, sy, 0, 0, 0, 0, sz, 0, tx, ty, tz, 1);
        const maskEye: [number, number, number] = [0, 2.6, 4.0];
        const maskTgt: [number, number, number] = [0, 1.0, -18.0];
        const maskView = kernelMat4LookAt(maskEye, maskTgt, [0, 1, 0], new Float32Array(16));
        const maskProj = kernelMat4Perspective(1.0, 240 / 135, 0.1, 120, new Float32Array(16));
        const maskVp = kernelMat4Multiply(maskProj, maskView, new Float32Array(16));
        const floorBoxC = createBoxGeometry(1, 1, 1).unwrap();

        for (const clusterEnabled of [false, true]) {
          const maskRenderer = KernelStandardSceneRenderer.create(kernel, {
            headless: true,
            hdrFormat: 'rgba16float',
            outputFormat: 'rgba8unorm',
            shadowMapSize: 1024,
          }).unwrap();
          mountRenderPluginsSync(maskRenderer.slots, [standard3dBrowserPlugin()]);
          try {
            maskRenderer
              .ensureMesh({
                key: 'r303-floor',
                vertices: floorBoxC.vertices,
                indices: floorBoxC.indices,
                boundsMin: [-0.5, -0.5, -0.5],
                boundsMax: [0.5, 0.5, 0.5],
              })
              .unwrap();
            const skinnedVerts = new Float32Array((floorBoxC.vertices.length / 12) * 20);
            for (let v = 0; v < floorBoxC.vertices.length / 12; v++) {
              skinnedVerts.set(floorBoxC.vertices.subarray(v * 12, v * 12 + 12), v * 20);
              skinnedVerts[v * 20 + 16] = 1.0;
            }
            maskRenderer
              .ensureMesh({
                key: 'r303-skinned',
                skinned: true,
                vertices: skinnedVerts,
                indices: floorBoxC.indices,
                boundsMin: [-0.5, -0.5, -0.5],
                boundsMax: [0.5, 0.5, 0.5],
              })
              .unwrap();
            maskRenderer
              .ensureMesh({
                key: 'r303-bough',
                vertices: exp4.expandedAsset.vertices,
                indices: exp4.expandedAsset.indices,
                boundsMin: [-65, -12, -25],
                boundsMax: [65, 12, 25],
              })
              .unwrap();
            if (clusterEnabled) {
              expect(maskRenderer.registerMeshClusterLod('r303-bough', exp4.tables).ok).toBe(true);
            }
            maskRenderer
              .ensureMaterial({
                key: 'r303-stone',
                baseColor: [0.82, 0.8, 0.76, 1],
                roughness: 0.78,
                metallic: 0,
              })
              .unwrap();

            // Floor (0x1), near bough (0x2), middle bough (0x4 at z = -15), skinned prop (0x8)
            const maskObjects = [
              {
                entityId: 1,
                meshKey: 'r303-floor',
                materialKey: 'r303-stone',
                worldMatrix: idMat4(0, -0.25, -16, 80, 0.5, 80),
                castShadow: false,
                receiveShadow: true,
                mobility: 'static' as const,
                layerMask: 0x1,
              },
              {
                entityId: 2,
                meshKey: 'r303-bough',
                materialKey: 'r303-stone',
                worldMatrix: idMat4(-1.0, 2.0, -3.5, 0.032, 0.032, 0.032),
                castShadow: true,
                receiveShadow: true,
                mobility: 'static' as const,
                layerMask: 0x2,
              },
              {
                entityId: 3,
                meshKey: 'r303-bough',
                materialKey: 'r303-stone',
                worldMatrix: idMat4(0.0, 2.6, -15.0, 0.045, 0.045, 0.045),
                castShadow: true,
                receiveShadow: true,
                mobility: 'static' as const,
                layerMask: 0x4,
              },
              {
                entityId: 4,
                meshKey: 'r303-skinned',
                materialKey: 'r303-stone',
                worldMatrix: idMat4(4.0, 1.5, -14.0, 1.0, 2.0, 1.0),
                castShadow: true,
                receiveShadow: true,
                mobility: 'movable' as const,
                layerMask: 0x8,
              },
            ];

            let cElapsed = 0;
            const renderMaskStep = async (
              baseMask: number,
              cascadeMasks: readonly number[],
              expectActive = true,
            ) => {
              cElapsed += 0.016;
              const tk = ticket++;
              const res = maskRenderer.renderFrame({
                width: 240,
                height: 135,
                deferredPath: true,
                clusterLod: clusterEnabled
                  ? { enabled: true, targetPixelsPerEdge: 1.5, shadowTargetPixelsPerEdge: 1.5 }
                  : false,
                virtualShadowMap: {
                  enabled: true,
                  clipmapLevels: 3,
                  firstLevelExtent: 32,
                  middleLevelExtent: 64,
                  maxPhysicalPages: 1024,
                  maxRasterWindows: 128,
                  levelSelectionPolicy: { nearRadiusRatio: 0.14, middleRadiusRatio: 0.38 },
                  attributionStats: true,
                },
                camera: {
                  viewProj: maskVp,
                  view: maskView,
                  proj: maskProj,
                  position: maskEye,
                  near: 0.1,
                  far: 120,
                  cullMask: 0x1,
                },
                lights: [
                  {
                    id: 1,
                    kind: 'directional',
                    direction: [-0.36, -0.9, -0.24],
                    color: [1, 0.98, 0.94],
                    intensity: 3.4,
                    castShadow: true,
                    shadowDistance: 55,
                    shadowLayerMask: baseMask,
                    shadowCascadeLayerMasks: cascadeMasks,
                  },
                ],
                skylight: {
                  skyColor: [0.22, 0.24, 0.28],
                  groundColor: [0.1, 0.1, 0.12],
                  intensity: 0.8,
                },
                objects: maskObjects,
                elapsedSeconds: cElapsed,
                deltaSeconds: 0.016,
                ...(expectActive ? { readbackTicketId: tk } : {}),
              });
              if (!expectActive) {
                return { res, px: new Uint8Array(0), attr: undefined };
              }
              res.unwrap();
              const px = new Uint8Array((await maskRenderer.readbackTicket(tk)).unwrap().pixels);
              await native.queue.onSubmittedWorkDone();
              const attr = mustDefined(await maskRenderer.readVirtualShadowMapAttribution());
              return { res, px, attr };
            };

            // 1. Base mask 0xdf includes 0x4 & 0x8 (skinned!), but cascadeMasks [0x3, 0x3, 0x3] exclude BOTH 0x4 and 0x8 on all active levels -> VSM stays ACTIVE!
            const stepExcl = await renderMaskStep(0xdf, [0x3, 0x3, 0x3], true);
            const attrExcl = mustDefined(stepExcl.attr);
            expect(mustDefined(maskRenderer.getVirtualShadowMapDiagnostics()).active).toBe(true);
            if (clusterEnabled) {
              expect(attrExcl.near.cluster.uniqueClustersEmitted).toBeGreaterThan(0);
            }

            // 2. Include layer 0x4 ONLY in middle level (base 0x1, cascadeMasks [0x3, 0x7, 0x3]):
            // Near keeps 100% cache hits (0 allocations!), middle resets & emits the layer-0x4 bough, pixels change!
            const stepMid = await renderMaskStep(0x1, [0x3, 0x7, 0x3], true);
            const attrMid = mustDefined(stepMid.attr);
            expect(attrMid.near.hitPages).toBeGreaterThan(0);
            expect(attrMid.near.allocatedPages).toBe(0);
            expect(attrMid.middle?.allocatedPages ?? 0).toBeGreaterThan(0);
            if (clusterEnabled) {
              expect(attrMid.middle?.cluster.candidateInstances ?? 0).toBeGreaterThan(
                attrExcl.middle?.cluster.candidateInstances ?? 0,
              );
              expect(attrMid.middle?.cluster.uniqueClustersEmitted ?? 0).toBeGreaterThan(0);
            } else {
              expect(attrMid.middle?.regular.uniqueInstancesEmitted ?? 0).toBeGreaterThan(
                attrExcl.middle?.regular.uniqueInstancesEmitted ?? 0,
              );
            }
            const maskDiff = computeLitRoiError(stepMid.px, stepExcl.px, 240, {
              x: 0,
              y: 0,
              width: 240,
              height: 135,
            });
            expect(maskDiff.diffPixels).toBeGreaterThan(0);

            // 3. Include skinned layer 0x8 ONLY in middle level (base 0x1, cascadeMasks [0x3, 0xf, 0x3]) -> VSM natively admits & rasterizes the skinned caster!
            const stepSkin = await renderMaskStep(0x1, [0x3, 0xf, 0x3], true);
            const skinDiag = mustDefined(maskRenderer.getVirtualShadowMapDiagnostics());
            const middleRegular = mustDefined(stepSkin.attr?.middle).regular;
            expect(skinDiag.active).toBe(true);
            expect(skinDiag.fallbackReason).toBeUndefined();
            expect(skinDiag.regularCasterCandidateCount).toBeGreaterThan(0);
            expect(middleRegular.candidateInstances).toBeGreaterThan(0);
            expect(clusterEnabled || middleRegular.uniqueInstancesEmitted > 0).toBe(true);
          } finally {
            maskRenderer.dispose();
          }
        }

        saveArtifact(
          'stage4-r3-dawn-verification.json',
          JSON.stringify(
            {
              r3_01_probeNextTicketHex: '0x80000001',
              r3_02: {
                windowOverflowRollback: {
                  uniqueDemand: armWindowRb.firstAttr.totalUniqueDemandPages,
                  served: armWindowRb.firstAttr.totalServedPages,
                  poolShortage: armWindowRb.firstAttr.totalPoolShortagePages,
                  windowRollback: armWindowRb.firstAttr.totalWindowOverflowRollbackPages,
                  indexRollback: armWindowRb.firstAttr.totalIndexOverflowRollbackPages,
                  settledLodBias: armWindowRb.diag.selectionThresholds.effectiveLodBias,
                },
                indexOverflowRollback: {
                  uniqueDemand: armIndexRb.firstAttr.totalUniqueDemandPages,
                  served: armIndexRb.firstAttr.totalServedPages,
                  poolShortage: armIndexRb.firstAttr.totalPoolShortagePages,
                  windowRollback: armIndexRb.firstAttr.totalWindowOverflowRollbackPages,
                  indexRollback: armIndexRb.firstAttr.totalIndexOverflowRollbackPages,
                  settledLodBias: armIndexRb.diag.selectionThresholds.effectiveLodBias,
                },
                truePoolShortage: {
                  uniqueDemand: armPoolShortage.firstAttr.totalUniqueDemandPages,
                  served: armPoolShortage.firstAttr.totalServedPages,
                  poolShortage: armPoolShortage.firstAttr.totalPoolShortagePages,
                  settledPoolShortage: armPoolShortage.lastAttr.totalPoolShortagePages,
                  settledLodBias: armPoolShortage.diag.selectionThresholds.effectiveLodBias,
                },
                pressureRelievedRecovery: {
                  settledPoolShortage: armRecovered.lastAttr.totalPoolShortagePages,
                  settledUnmappedPixels: armRecovered.lastAttr.pixelAttribution.unmappedPixels,
                  recoveredLodBias: armRecovered.diag.selectionThresholds.effectiveLodBias,
                },
              },
            },
            null,
            2,
          ),
        );

        const gpuValErr = await native.popErrorScope();
        expect(gpuValErr).toBeNull();
      } finally {
        host.dispose();
        scene.assets.dispose();
        kernel.dispose();
      }
    }, 120_000);

    it('verifies D1 in-frame pooled readback lifecycle (1-slot vs 4-slot, 0 extra submits), D2 2L/3L zero-bias & boundary stability (R4a-03), and D3 2-frame delayed sun-rotation feedback with camera-cut race isolation (R4a-04/05)', async () => {
      let activeFault: KernelSubmitFault | undefined;
      const { kernel, native } = await createOwnedHeadlessKernelWithDevice({
        validation: true,
        submitFault: () => activeFault,
      });
      native.pushErrorScope('validation');
      const host = KernelRenderHost.create(kernel, {
        renderPlugins: [standard3dBrowserPlugin()],
        headless: true,
        hdrFormat: 'rgba16float',
        outputFormat: 'rgba8unorm',
        autoSyncAssets: true,
        autoSyncEcsFeatures: true,
      }).unwrap();
      const scene = await buildWalkthroughCourtyardScene(true);

      try {
        // --- Part 1: D1 + R4a-05 real GPUDevice submit/buffer counters, 1-slot vs 4-slot, submitFault, and disable reclamation ---
        let queueSubmitCount = 0;
        let mapReadCreateCount = 0;
        const origSubmit = native.queue.submit.bind(native.queue);
        const origCreateBuf = native.createBuffer.bind(native);
        native.queue.submit = ((cmdBufs: Iterable<GPUCommandBuffer>) => {
          queueSubmitCount += 1;
          origSubmit(cmdBufs);
        }) as typeof native.queue.submit;
        native.createBuffer = ((desc: GPUBufferDescriptor) => {
          if ((desc.usage & 0x0001) !== 0) mapReadCreateCount += 1;
          return origCreateBuf(desc);
        }) as typeof native.createBuffer;

        const runSlotComparison = async (maxSlots: 1 | 4) => {
          host
            .renderWorld(scene.world, {
              width: 192,
              height: 128,
              renderPath: 'deferred',
              virtualShadowMap: false,
            })
            .unwrap();
          await native.queue.onSubmittedWorkDone();
          await new Promise((r) => setTimeout(r, 0));
          kernel.assets.configureFrameReadbackPool?.({ maxSlots });
          queueSubmitCount = 0;
          mapReadCreateCount = 0;
          for (let f = 0; f < 18; f++) {
            host
              .renderWorld(scene.world, {
                width: 192,
                height: 128,
                renderPath: 'deferred',
                clusterLod: { enabled: true },
                visibilityBuffer: false,
                virtualShadowMap: {
                  enabled: true,
                  clipmapLevels: 3,
                  firstLevelExtent: 24,
                  middleLevelExtent: 48,
                  maxPhysicalPages: 192,
                  dynamicBudget: { enabled: true },
                },
              })
              .unwrap();
            await native.queue.onSubmittedWorkDone();
            await new Promise((r) => setTimeout(r, 0));
          }
          const diag = mustDefined(host.getVirtualShadowMapDiagnostics());
          const stats = mustDefined(kernel.assets.getFrameReadbackPoolStats?.());
          return {
            queueSubmitCount,
            mapReadCreateCount,
            issued: diag.dynamicBudget.feedbackReadbacksIssued,
            applied: diag.dynamicBudget.feedbackUpdatesApplied,
            bias: diag.selectionThresholds.effectiveLodBias,
            transportMode: diag.dynamicBudget.transportMode,
            stats,
          };
        };

        const slot1 = await runSlotComparison(1);
        const slot4 = await runSlotComparison(4);
        native.queue.submit = origSubmit;
        native.createBuffer = origCreateBuf;

        expect(slot1.transportMode).toBe('pooled-in-frame');
        expect(slot4.transportMode).toBe('pooled-in-frame');
        expect(slot1.queueSubmitCount).toBe(18); // 0 extra out-of-frame submits!
        expect(slot4.queueSubmitCount).toBe(18); // 0 extra out-of-frame submits!
        expect(slot1.mapReadCreateCount).toBe(1);
        expect(slot4.mapReadCreateCount).toBeLessThanOrEqual(4);
        expect(slot4.stats.residentBytes).toBeLessThanOrEqual(2048);
        expect(slot4.applied).toBeGreaterThanOrEqual(slot1.applied);
        expect(slot4.bias).toBeGreaterThan(0);

        // Post-record submitFault abandons staged readback slot without leaking or crashing
        activeFault = { code: 'd1-fault-probe', hint: 'simulated submit failure' };
        const faultRes = host.renderWorld(scene.world, {
          width: 192,
          height: 128,
          renderPath: 'deferred',
          clusterLod: { enabled: true },
          visibilityBuffer: false,
          virtualShadowMap: {
            enabled: true,
            clipmapLevels: 3,
            firstLevelExtent: 24,
            middleLevelExtent: 48,
            maxPhysicalPages: 192,
            dynamicBudget: { enabled: true },
          },
        });
        expect(faultRes.ok).toBe(false);
        activeFault = undefined;

        // Disable VSM -> all pooled readback buffers reclaimed to 0 residentBytes
        host
          .renderWorld(scene.world, {
            width: 192,
            height: 128,
            renderPath: 'deferred',
            virtualShadowMap: false,
          })
          .unwrap();
        await native.queue.onSubmittedWorkDone();
        await new Promise((r) => setTimeout(r, 0));
        expect(kernel.assets.getFrameReadbackPoolStats?.()).toMatchObject({
          totalSlots: 0,
          availableSlots: 0,
          pendingMapSlots: 0,
          mappedUnconsumedSlots: 0,
          retiringSlots: 0,
          residentBytes: 0,
        });

        // --- Part 2: D2 + R4a-03 Dawn fine-shadow zero-bias parity & half-page snap crossing (0.1249 <-> 0.1251) ---
        const { kernel: d2Kernel, native: d2Native } = await createOwnedHeadlessKernelWithDevice({
          validation: true,
        });
        const d2Host = KernelRenderHost.create(d2Kernel, {
          renderPlugins: [standard3dBrowserPlugin()],
          headless: true,
          hdrFormat: 'rgba16float',
          outputFormat: 'rgba8unorm',
          autoSyncAssets: true,
          autoSyncEcsFeatures: true,
        }).unwrap();
        const d2Assets = new AssetRegistry();
        const d2World = new World({ assets: d2Assets });
        const d2Mat = d2Assets
          .create(
            Materials.standard({ baseColor: [0.88, 0.88, 0.88, 1], roughness: 0.85, metallic: 0 }),
          )
          .unwrap();
        const d2BarH = d2Assets.create(createBoxGeometry(0.07, 0.07, 4.5).unwrap()).unwrap();
        const d2RecvH = d2Assets.create(createBoxGeometry(5.0, 0.2, 6.0).unwrap()).unwrap();
        d2World
          .spawn(
            { component: Transform, data: { pos: [14.5, -0.1, -17.5] } },
            { component: MeshFilter, data: { assetHandle: d2RecvH } },
            { component: MeshRenderer, data: { materials: [d2Mat] } },
          )
          .unwrap();
        for (let b = 0; b < 8; b++) {
          d2World
            .spawn(
              { component: Transform, data: { pos: [14.72 + b * 0.17, 0.35, -17.5] } },
              { component: MeshFilter, data: { assetHandle: d2BarH } },
              { component: MeshRenderer, data: { materials: [d2Mat] } },
            )
            .unwrap();
        }
        d2World
          .spawn({
            component: DirectionalLight,
            data: {
              direction: [0, -1, 0],
              color: [1, 1, 1],
              intensity: 3.5,
              castShadow: true,
              mapSize: 1024,
              cascadeCount: 4,
              shadowDistance: 45,
              shadowFilter: DirectionalShadowFilterValue.pcfVogel,
            },
          })
          .unwrap();
        const d2Cam = d2World
          .spawn(
            {
              component: Transform,
              data: {
                pos: [0.1249, 2.5, 0],
                quat: quat.fromLookAt(
                  quat.create(),
                  [0.1249, 2.5, 0],
                  [0.1249, 2.5, -18],
                  [0, 1, 0],
                ),
              },
            },
            {
              component: Camera,
              data: {
                fov: 1.0,
                aspect: 320 / 180,
                near: 0.08,
                far: 120,
                antialias: ANTIALIAS_NONE,
                bloom: 0,
                tonemap: 0,
                exposure: 1.2,
                clearColor: [0.16, 0.2, 0.26, 1],
              },
            },
          )
          .unwrap();
        propagateTransforms(d2World).unwrap();

        try {
          const boundaryRoi = { x: 286, y: 113, width: 18, height: 8 };
          let rTicket = 900;
          const renderRgbAndAttr = async (
            camX: number,
            vsmOpt: VirtualShadowMapOptions,
            coldReset = false,
          ) => {
            if (coldReset) {
              d2Host
                .renderWorld(d2World, {
                  width: 320,
                  height: 180,
                  renderPath: 'deferred',
                  virtualShadowMap: false,
                })
                .unwrap();
              await d2Native.queue.onSubmittedWorkDone();
            }
            setCameraPose(d2World, d2Cam, [camX, 2.5, 0], [camX, 2.5, -18.0], coldReset);
            const tid = rTicket++;
            d2Host
              .renderWorld(d2World, {
                width: 320,
                height: 180,
                renderPath: 'deferred',
                readbackTicketId: tid,
                visibilityBuffer: false,
                virtualShadowMap: {
                  ...vsmOpt,
                  maxRasterWindows: 128,
                  attributionStats: true,
                  captureProjectedShadow: true,
                },
              })
              .unwrap();
            const rb = (await d2Host.readbackTicket(tid)).unwrap();
            const attr = mustDefined(await d2Host.readVirtualShadowMapAttribution());
            const roi = summarizeVirtualShadowMapProjectedRoi(
              mustDefined(attr.projectedShadow).rgba,
              320,
              180,
              boundaryRoi,
            );
            return {
              rgba: new Uint8Array(rb.pixels),
              diag: mustDefined(d2Host.getVirtualShadowMapDiagnostics()),
              attr,
              roi,
            };
          };

          const ref2LOff = await renderRgbAndAttr(
            0.1249,
            {
              enabled: true,
              clipmapLevels: 2,
              firstLevelExtent: 32,
              snapPages: 1,
              maxPhysicalPages: 2048,
              dynamicBudget: { enabled: false },
            },
            true,
          );
          const dyn2LZero = await renderRgbAndAttr(
            0.1249,
            {
              enabled: true,
              clipmapLevels: 2,
              firstLevelExtent: 32,
              snapPages: 1,
              maxPhysicalPages: 2048,
              dynamicBudget: { enabled: true },
            },
            true,
          );
          expect(dyn2LZero.diag.selectionThresholds.effectiveLodBias).toBe(0);
          expect(dyn2LZero.roi.sampledByLevel.near).toBe(ref2LOff.roi.sampledByLevel.near);
          expect(dyn2LZero.roi.crossLevelReasons.outOfBounds).toBe(0);
          const zeroBiasDiff = computeLitRoiError(ref2LOff.rgba, dyn2LZero.rgba, 320, {
            x: 0,
            y: 0,
            width: 320,
            height: 180,
          });
          expect(zeroBiasDiff.maxByteDiff).toBe(0);

          // Drive real default 2-level continuous dynamic path to tiny positive dynamicLodBias (~0.006988)
          // across the half-page snap boundary (`x = 0.1249 <-> 0.1251`) without setting a static policy.
          const origD2Poll = mustDefined(d2Kernel.assets.pollReadBuffer);
          let seedTinyBiasOnce = true;
          (d2Kernel.assets as { pollReadBuffer: typeof origD2Poll }).pollReadBuffer = (ticket) => {
            const bytes = origD2Poll(ticket);
            if (bytes !== undefined && seedTinyBiasOnce) {
              seedTinyBiasOnce = false;
              const patched = bytes.slice();
              const u32 = new Uint32Array(patched.buffer);
              // Target dynamicLodBias ~ 0.007: overBudgetLerp=0.5, log2(load / 0.85) ~ 0.014 -> load ~ 0.8583 -> 1758 / 2048
              u32[0] = 1758;
              u32[2] = 1758;
              u32[11] = 0;
              return patched;
            }
            return bytes;
          };
          let snapLeft: Awaited<ReturnType<typeof renderRgbAndAttr>>;
          let snapRight: Awaited<ReturnType<typeof renderRgbAndAttr>>;
          let snapBack: Awaited<ReturnType<typeof renderRgbAndAttr>>;
          try {
            // Warm frame at x = 0.1249 to stage & settle the tiny over-budget sample
            await renderRgbAndAttr(
              0.1249,
              {
                enabled: true,
                clipmapLevels: 2,
                firstLevelExtent: 32,
                snapPages: 1,
                maxPhysicalPages: 2048,
                dynamicBudget: { enabled: true },
              },
              true,
            );
            await d2Native.queue.onSubmittedWorkDone();
            await new Promise((r) => setTimeout(r, 0));

            snapLeft = await renderRgbAndAttr(0.1249, {
              enabled: true,
              clipmapLevels: 2,
              firstLevelExtent: 32,
              snapPages: 1,
              maxPhysicalPages: 2048,
              dynamicBudget: { enabled: true },
            });
            snapRight = await renderRgbAndAttr(0.1251, {
              enabled: true,
              clipmapLevels: 2,
              firstLevelExtent: 32,
              snapPages: 1,
              maxPhysicalPages: 2048,
              dynamicBudget: { enabled: true },
            });
            snapBack = await renderRgbAndAttr(0.1249, {
              enabled: true,
              clipmapLevels: 2,
              firstLevelExtent: 32,
              snapPages: 1,
              maxPhysicalPages: 2048,
              dynamicBudget: { enabled: true },
            });
          } finally {
            (d2Kernel.assets as { pollReadBuffer: typeof origD2Poll }).pollReadBuffer = origD2Poll;
          }
          expect(snapLeft.diag.selectionThresholds.effectiveLodBias).toBeGreaterThan(0.003);
          expect(snapLeft.diag.selectionThresholds.effectiveLodBias).toBeLessThan(0.02);
          expect(Math.abs(snapRight.diag.deltaPageX) + Math.abs(snapRight.diag.deltaPageY)).toBe(1);
          expect(Math.abs(snapBack.diag.deltaPageX) + Math.abs(snapBack.diag.deltaPageY)).toBe(1);
          expect(snapLeft.roi.wantedByLevel.outer).toBe(0);
          expect(snapRight.roi.wantedByLevel.outer).toBe(0);
          expect(snapBack.roi.wantedByLevel.outer).toBe(0);
          expect(snapLeft.roi.sampledByLevel.near).toBe(snapLeft.roi.receiverPixels);
          expect(snapRight.roi.sampledByLevel.near).toBe(snapRight.roi.receiverPixels);
          expect(snapLeft.roi.meanVisibility).toBeLessThan(0.95);
          expect(snapRight.roi.meanVisibility).toBeLessThan(0.95);
        } finally {
          const d2ValErr = await d2Native.popErrorScope();
          expect(d2ValErr).toBeNull();
          d2Host.dispose();
          d2Assets.dispose();
          d2Kernel.dispose();
        }

        // --- Part 3: D3 + R4a-04 Injected 2-frame readback delay on pooled path + continuous sun rotation + camera-cut race ---
        setCameraPose(scene.world, scene.camera, [0, 2.1, 4.0], [0, 1.4, -14.0], true);
        host
          .renderWorld(scene.world, {
            width: 192,
            height: 128,
            renderPath: 'deferred',
            virtualShadowMap: false,
          })
          .unwrap();
        await native.queue.onSubmittedWorkDone();

        const origSchedule = mustDefined(kernel.assets.scheduleFrameReadBuffer);
        const origPoll = mustDefined(kernel.assets.pollReadBuffer);
        const origDiscard = mustDefined(kernel.assets.discardReadbackTicket);
        let simFrame = 0;
        const ticketLog = new Map<
          number,
          { issuedFrame: number; rawReadyFrame: number | null; deliveredFrame: number | null }
        >();
        const heldBytes = new Map<number, Uint8Array>();

        (
          kernel.assets as { scheduleFrameReadBuffer: typeof origSchedule }
        ).scheduleFrameReadBuffer = (id, size) => {
          const t = origSchedule(id, size);
          if (t !== undefined) {
            ticketLog.set(t, { issuedFrame: simFrame, rawReadyFrame: null, deliveredFrame: null });
          }
          return t;
        };
        (kernel.assets as { pollReadBuffer: typeof origPoll }).pollReadBuffer = (t) => {
          const meta = ticketLog.get(t);
          if (!heldBytes.has(t)) {
            const raw = origPoll(t);
            if (raw !== undefined) {
              heldBytes.set(t, raw);
              if (meta && meta.rawReadyFrame === null) meta.rawReadyFrame = simFrame;
            }
          }
          if (!heldBytes.has(t)) return undefined;
          if (meta && simFrame - meta.issuedFrame < 2) {
            return undefined; // Enforce >= 2-frame readback latency on new pooled path!
          }
          const out = heldBytes.get(t);
          heldBytes.delete(t);
          if (meta) meta.deliveredFrame = simFrame;
          return out;
        };
        (kernel.assets as { discardReadbackTicket: typeof origDiscard }).discardReadbackTicket = (
          t,
        ) => {
          heldBytes.delete(t);
          origDiscard(t);
        };

        try {
          let maxStaleDepthPages = 0;
          let maxOldHits = 0;
          for (let f = 1; f <= 20; f++) {
            simFrame = f;
            const az = (f * 0.35 * Math.PI) / 180;
            scene.world
              .set(scene.light, DirectionalLight, {
                direction: [
                  -0.45 * Math.cos(az) - 0.25 * Math.sin(az),
                  -0.84,
                  -0.25 * Math.cos(az) + 0.45 * Math.sin(az),
                ],
              })
              .unwrap();
            host
              .renderWorld(scene.world, {
                width: 192,
                height: 128,
                renderPath: 'deferred',
                clusterLod: { enabled: true },
                visibilityBuffer: false,
                virtualShadowMap: {
                  enabled: true,
                  clipmapLevels: 3,
                  firstLevelExtent: 24,
                  middleLevelExtent: 48,
                  maxPhysicalPages: 192,
                  dynamicBudget: { enabled: true },
                },
              })
              .unwrap();
            await native.queue.onSubmittedWorkDone();
            await new Promise((r) => setTimeout(r, 0));
            const own = mustDefined(await host.readVirtualShadowMapOwnership());
            maxStaleDepthPages = Math.max(maxStaleDepthPages, own.staleProjectionMappedPages);
            maxOldHits = Math.max(maxOldHits, own.oldProjectionValidHits);
          }

          const rotDiag = mustDefined(host.getVirtualShadowMapDiagnostics());
          const deliveredDelays = [...ticketLog.values()]
            .filter((m) => m.deliveredFrame !== null)
            .map((m) => (m.deliveredFrame ?? 0) - m.issuedFrame);
          expect(deliveredDelays.length).toBeGreaterThanOrEqual(14);
          expect(Math.min(...deliveredDelays)).toBeGreaterThanOrEqual(2);
          expect(maxStaleDepthPages).toBe(0);
          expect(maxOldHits).toBe(0);
          expect(rotDiag.dynamicBudget.feedbackUpdatesApplied).toBeGreaterThanOrEqual(14);
          expect(rotDiag.selectionThresholds.effectiveLodBias).toBeGreaterThan(0.2);

          // Camera cut right when pre-cut delayed samples are ready -> must NOT apply before clearing!
          simFrame = 23; // Advances >= 2 frames so frame-19/20 tickets are immediately ready!
          const appliedBeforeCut = rotDiag.dynamicBudget.feedbackUpdatesApplied;
          const staleBeforeCut = rotDiag.dynamicBudget.droppedStaleFeedbacks;
          setCameraPose(scene.world, scene.camera, [-3.0, 2.6, -5.0], [2.0, 1.2, -22.0], true);
          host
            .renderWorld(scene.world, {
              width: 192,
              height: 128,
              renderPath: 'deferred',
              clusterLod: { enabled: true },
              visibilityBuffer: false,
              virtualShadowMap: {
                enabled: true,
                clipmapLevels: 3,
                firstLevelExtent: 24,
                middleLevelExtent: 48,
                maxPhysicalPages: 192,
                dynamicBudget: { enabled: true },
              },
            })
            .unwrap();
          const cutDiag = mustDefined(host.getVirtualShadowMapDiagnostics());
          expect(cutDiag.dynamicBudget.feedbackUpdatesApplied).toBe(appliedBeforeCut);
          expect(cutDiag.dynamicBudget.droppedStaleFeedbacks).toBeGreaterThan(staleBeforeCut);
          expect(cutDiag.selectionThresholds.effectiveLodBias).toBe(0);
        } finally {
          (
            kernel.assets as { scheduleFrameReadBuffer: typeof origSchedule }
          ).scheduleFrameReadBuffer = origSchedule;
          (kernel.assets as { pollReadBuffer: typeof origPoll }).pollReadBuffer = origPoll;
          (kernel.assets as { discardReadbackTicket: typeof origDiscard }).discardReadbackTicket =
            origDiscard;
        }

        const valErr = await native.popErrorScope();
        expect(valErr).toBeNull();
      } finally {
        host.dispose();
        scene.assets.dispose();
        kernel.dispose();
      }
    }, 120_000);
  },
);
