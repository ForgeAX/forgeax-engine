import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { validateMeshPayload } from '@forgeax/engine-geometry';
import { Camera, DirectionalLight, MeshFilter, MeshRenderer } from '@forgeax/engine-render';
import { defaultAssetDecoderContributions } from '@forgeax/engine-runtime';
import { constructRuntimeRendererHost } from '@forgeax/engine-runtime/internal/renderer-host';
import { Transform } from '@forgeax/engine-scene';
import type { AssetKind, MeshAsset } from '@forgeax/engine-types';
import {
  buildEngineShaderManifest,
  publishShaderManifest,
} from '@forgeax/engine-vite-plugin-shader';
import { PNG } from 'pngjs';
import { describe, expect, it } from 'vitest';
import { drawSceneFrame } from '../../../../scripts/test/ready-render-frame.mjs';
import {
  batchMeshDeliveryParts,
  type Frame,
  type MeshDeliveryPartInput,
  model,
  path,
} from '../edit/index';
import type { Tuple3 } from '../index';
import type { Point2 } from '../primitives';

const WIDTH = 512;
const HEIGHT = 352;
const PIPE_LEN = 1.6;
const HOSE_RADIUS = 0.042;
const CLAMP_RADIUS = 0.057;
const CLAMP_WIDTH = 0.056;
const CLAMP_COUNT = 8;

const manifest = await buildEngineShaderManifest();
const manifestUrl = URL.createObjectURL(
  new Blob(
    [
      JSON.stringify(
        'toJSON' in manifest
          ? manifest
          : publishShaderManifest(manifest.entries, manifest.materialShaders),
      ),
    ],
    { type: 'application/json' },
  ),
);

function lookAt(
  eye: [number, number, number],
  target: [number, number, number],
): [number, number, number, number] {
  const dx = target[0] - eye[0];
  const dy = target[1] - eye[1];
  const dz = target[2] - eye[2];
  const len = Math.hypot(dx, dy, dz);
  const x = dx / len;
  const y = dy / len;
  const z = dz / len;
  const yaw = Math.atan2(-x, -z);
  const pitch = Math.asin(y);
  const sy = Math.sin(yaw / 2);
  const cy = Math.cos(yaw / 2);
  const sp = Math.sin(pitch / 2);
  const cp = Math.cos(pitch / 2);
  return [cy * sp, sy * cp, -sy * sp, cy * cp];
}

function circleProfile(radius: number, sides: number): Point2[] {
  return Array.from({ length: sides }, (_, i) => {
    const a = (2 * Math.PI * i) / sides;
    return [radius * Math.cos(a), radius * Math.sin(a)];
  });
}

function analyticArcPoint(turnDeg: number, t: number): Tuple3 {
  const A = (turnDeg * Math.PI) / 180;
  const a = (t - 0.5) * A;
  return [(PIPE_LEN / A) * Math.sin(a), (PIPE_LEN / A) * (Math.cos(a) - Math.cos(A / 2)), 0];
}

function buildPipeTierBatched(sides: number, steps: number) {
  const sampled = path.sample(
    path.curve((t) => analyticArcPoint(100, t), { tolerance: 1e-5 }),
    { frame: 'up', up: [0, 0, 1], tolerance: 1e-5 },
  );
  if (!sampled.ok) throw sampled.error;
  const rail = sampled.value;

  const partList: MeshDeliveryPartInput[] = [];
  const pipeModel = model();
  pipeModel.sweep({
    profile: circleProfile(HOSE_RADIUS, sides),
    path: rail,
    steps,
    caps: true,
    sharpAngle: 62,
    material: 'rubber',
  });
  const pipeOut = pipeModel.finish({ key: 'pipe', normals: { mode: 'weighted' } });
  if (!pipeOut.ok) throw pipeOut.error;
  partList.push({ part: 'pipe', mesh: pipeOut.value['mesh/pipe'] as MeshAsset });

  const stations = rail.stations({
    count: CLAMP_COUNT,
    start: 0.1,
    end: rail.length - 0.1,
  });
  if (!stations.ok) throw stations.error;

  for (let i = 0; i < stations.value.length; i++) {
    const pose = stations.value[i] as Frame;
    const half = 0.5 * CLAMP_WIDTH;
    const p0: Tuple3 = [
      pose.point[0] - pose.tangent[0] * half,
      pose.point[1] - pose.tangent[1] * half,
      pose.point[2] - pose.tangent[2] * half,
    ];
    const p1: Tuple3 = [
      pose.point[0] + pose.tangent[0] * half,
      pose.point[1] + pose.tangent[1] * half,
      pose.point[2] + pose.tangent[2] * half,
    ];
    const clampModel = model();
    clampModel.sweep({
      profile: circleProfile(CLAMP_RADIUS, sides),
      path: [p0, p1],
      frame: 'up',
      up: pose.y,
      caps: true,
      sharpAngle: 62,
      material: 'brass',
    });
    const key = `band-${i + 1}`;
    const clampOut = clampModel.finish({ key, normals: { mode: 'weighted' } });
    if (!clampOut.ok) throw clampOut.error;
    partList.push({ part: key, mesh: clampOut.value[`mesh/${key}`] as MeshAsset });
  }

  const batched = batchMeshDeliveryParts(partList);
  if (!batched.ok) throw batched.error;
  return { batched: batched.value };
}

async function readPixels(
  device: GPUDevice,
  texture: GPUTexture,
  width: number,
  height: number,
): Promise<Uint8Array> {
  const bytesPerRow = Math.ceil((width * 4) / 256) * 256;
  const buffer = device.createBuffer({ size: bytesPerRow * height, usage: 0x0001 | 0x0008 });
  const encoder = device.createCommandEncoder();
  encoder.copyTextureToBuffer({ texture }, { buffer, bytesPerRow, rowsPerImage: height }, [
    width,
    height,
    1,
  ]);
  device.queue.submit([encoder.finish()]);
  await device.queue.onSubmittedWorkDone();
  await buffer.mapAsync(0x0001);
  const padded = new Uint8Array(buffer.getMappedRange().slice(0));
  buffer.unmap();
  buffer.destroy();
  const out = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    out.set(padded.subarray(y * bytesPerRow, y * bytesPerRow + width * 4), y * width * 4);
  }
  return out;
}

function summarizeIntervals(samples: readonly number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  const sum = samples.reduce((acc, v) => acc + v, 0);
  const pick = (q: number) =>
    sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] ?? 0;
  return {
    count: samples.length,
    meanMs: Number((sum / Math.max(1, samples.length)).toFixed(3)),
    medianMs: Number(pick(0.5).toFixed(3)),
    p95Ms: Number(pick(0.95).toFixed(3)),
    minMs: Number((sorted[0] ?? 0).toFixed(3)),
    maxMs: Number((sorted[sorted.length - 1] ?? 0).toFixed(3)),
    samplesMs: samples.map((v) => Number(v.toFixed(3))),
  };
}

function isWarmBrassPixel(fg: boolean, r: number, g: number, b: number): number {
  return fg && r > b + 25 && g > b + 10 ? 1 : 0;
}

function writeDiffPixel(
  out: Uint8Array,
  i: number,
  edgeMismatch: boolean,
  dr: number,
  dg: number,
  db: number,
): void {
  out[i] = edgeMismatch ? 255 : Math.min(255, Math.abs(dr) * 4);
  out[i + 1] = edgeMismatch ? 48 : Math.min(255, Math.abs(dg) * 4);
  out[i + 2] = edgeMismatch ? 48 : Math.min(255, Math.abs(db) * 4);
  out[i + 3] = 255;
}

function compareSilhouettesAndShading(
  empty: Uint8Array,
  near: Uint8Array,
  far: Uint8Array,
  nearRestored: Uint8Array,
) {
  let nearForeground = 0;
  let farForeground = 0;
  let intersection = 0;
  let union = 0;
  let nearOnly = 0;
  let farOnly = 0;
  let nearBrassPixels = 0;
  let farBrassPixels = 0;
  let rgbAbsSumOnIntersection = 0;
  let restoredDiffPixels = 0;
  const diffRgba = new Uint8Array(near.length);

  for (let i = 0; i < near.length; i += 4) {
    const er = empty[i] as number;
    const eg = empty[i + 1] as number;
    const eb = empty[i + 2] as number;
    const nr = near[i] as number;
    const ng = near[i + 1] as number;
    const nb = near[i + 2] as number;
    const fr = far[i] as number;
    const fg = far[i + 1] as number;
    const fb = far[i + 2] as number;

    const rr = nearRestored[i] as number;
    const rg = nearRestored[i + 1] as number;
    const rb = nearRestored[i + 2] as number;
    if (Math.abs(nr - rr) + Math.abs(ng - rg) + Math.abs(nb - rb) > 0) {
      restoredDiffPixels += 1;
    }

    const inNear = Math.abs(nr - er) + Math.abs(ng - eg) + Math.abs(nb - eb) > 6;
    const inFar = Math.abs(fr - er) + Math.abs(fg - eg) + Math.abs(fb - eb) > 6;
    if (inNear) nearForeground += 1;
    if (inFar) farForeground += 1;
    if (inNear || inFar) union += 1;
    if (inNear && inFar) {
      intersection += 1;
      rgbAbsSumOnIntersection += (Math.abs(nr - fr) + Math.abs(ng - fg) + Math.abs(nb - fb)) / 3;
    } else if (inNear) {
      nearOnly += 1;
    } else if (inFar) {
      farOnly += 1;
    }

    nearBrassPixels += isWarmBrassPixel(inNear, nr, ng, nb);
    farBrassPixels += isWarmBrassPixel(inFar, fr, fg, fb);
    writeDiffPixel(diffRgba, i, inNear !== inFar, nr - fr, ng - fg, nb - fb);
  }

  return {
    metrics: {
      resolution: [WIDTH, HEIGHT] as const,
      totalPixels: WIDTH * HEIGHT,
      nearSilhouettePixels: nearForeground,
      farSilhouettePixels: farForeground,
      silhouetteIntersectionPixels: intersection,
      silhouetteUnionPixels: union,
      silhouetteIoU: Number((intersection / Math.max(1, union)).toFixed(4)),
      nearOnlyPixels: nearOnly,
      farOnlyPixels: farOnly,
      nearBrassPixels,
      farBrassPixels,
      meanForegroundChannelDelta: Number(
        (rgbAbsSumOnIntersection / Math.max(1, intersection)).toFixed(3),
      ),
      restoredNearPixelMismatches: restoredDiffPixels,
    },
    diffRgba,
  };
}

function writePng(filePath: string, width: number, height: number, pixels: Uint8Array): void {
  const png = new PNG({ width, height });
  png.data.set(pixels);
  for (let i = 3; i < png.data.length; i += 4) png.data[i] = 255;
  writeFileSync(filePath, PNG.sync.write(png));
}

describe('S2 in-game Dawn WebGPU near/far LOD switch quality and frame timing', () => {
  it('switches verified near (3,084 tris) and far (492 tris) pipe + 8 clamps in-game at a fixed camera, recording silhouette quality and frame completion intervals', {
    timeout: 180_000,
  }, async () => {
    const nearBuilt = buildPipeTierBatched(24, 48);
    const farBuilt = buildPipeTierBatched(8, 16);

    const nearMesh = nearBuilt.batched.mesh;
    const farMesh = farBuilt.batched.mesh;
    expect(validateMeshPayload(nearMesh, nearMesh.vertices)).toBeNull();
    expect(validateMeshPayload(farMesh, farMesh.vertices)).toBeNull();
    const nearTriangles = (nearMesh.indices?.length ?? 0) / 3;
    const nearVertices = (nearMesh.attributes.position as Float32Array).length / 3;
    const nearRawBytes = nearMesh.vertices.byteLength + (nearMesh.indices?.byteLength ?? 0);
    const farTriangles = (farMesh.indices?.length ?? 0) / 3;
    const farVertices = (farMesh.attributes.position as Float32Array).length / 3;
    const farRawBytes = farMesh.vertices.byteLength + (farMesh.indices?.byteLength ?? 0);
    expect(nearTriangles).toBe(3084);
    expect(nearVertices).toBe(2057);
    expect(nearRawBytes).toBe(117240);
    expect(farTriangles).toBe(492);
    expect(farVertices).toBe(441);
    expect(farRawBytes).toBe(24120);

    let device: GPUDevice | undefined;
    let target: GPUTexture | undefined;
    let adapterDescription = 'dawn-webgpu';
    const gpu = globalThis.navigator.gpu;
    const requestAdapter = gpu.requestAdapter.bind(gpu);
    gpu.requestAdapter = async (options) => {
      const adapter = await requestAdapter(options);
      if (adapter === null) return adapter;
      const info = adapter.info;
      if (info !== undefined) {
        adapterDescription = [info.vendor, info.architecture, info.device, info.description]
          .filter((part) => typeof part === 'string' && part.length > 0)
          .join(' / ');
      }
      const requestDevice = adapter.requestDevice.bind(adapter);
      adapter.requestDevice = async (descriptor) => {
        const created = await requestDevice(descriptor);
        device ??= created;
        return created;
      };
      return adapter;
    };

    const canvas = {
      width: WIDTH,
      height: HEIGHT,
      getContext: () => ({
        configure(options: GPUCanvasConfiguration) {
          target ??= options.device.createTexture({
            size: [WIDTH, HEIGHT],
            format: options.format,
            usage: 0x11,
            viewFormats: [options.format === 'bgra8unorm' ? 'bgra8unorm-srgb' : 'rgba8unorm-srgb'],
          });
        },
        unconfigure() {},
        getCurrentTexture: () => target,
      }),
      addEventListener() {},
      removeEventListener() {},
    } as unknown as HTMLCanvasElement;

    let host: Awaited<ReturnType<typeof constructRuntimeRendererHost>>;
    try {
      host = await constructRuntimeRendererHost(canvas, {}, { shaderManifestUrl: manifestUrl });
    } finally {
      gpu.requestAdapter = requestAdapter;
    }
    if (!host.ok) throw host.error;
    const { renderer } = host.value;

    try {
      const world = new World();
      const assets = new AssetRegistry();
      for (const contribution of defaultAssetDecoderContributions) {
        assets.installDecoder(contribution.kind as AssetKind<unknown>, contribution.decoder);
      }
      world.bindAssets(assets).unwrap();
      const attached = renderer.attach(world);
      if (!attached.ok) throw attached.error;
      const lease = attached.value;

      const rubberMaterial = assets
        .create({
          kind: 'material',
          passes: [
            {
              name: 'Forward',
              program: { module: 'forgeax::default-standard-pbr' },
              renderState: { tags: { LightMode: 'Forward' }, queue: 2000 },
            },
          ],
          values: { baseColor: [0.16, 0.17, 0.2], metallic: 0.05, roughness: 0.75 },
        })
        .unwrap();
      const brassMaterial = assets
        .create({
          kind: 'material',
          passes: [
            {
              name: 'Forward',
              program: { module: 'forgeax::default-standard-pbr' },
              renderState: { tags: { LightMode: 'Forward' }, queue: 2000 },
            },
          ],
          values: { baseColor: [0.92, 0.71, 0.24], metallic: 0.85, roughness: 0.28 },
        })
        .unwrap();

      const nearHandle = assets.create(nearBuilt.batched.mesh).unwrap();
      const farHandle = assets.create(farBuilt.batched.mesh).unwrap();

      world
        .spawn({
          component: DirectionalLight,
          data: { direction: [-0.45, -0.65, -0.61], color: [1, 0.98, 0.94], intensity: 3.0 },
        })
        .unwrap();
      const eye: [number, number, number] = [0.22, 0.42, 1.55];
      const focus: [number, number, number] = [0, 0.12, 0];
      world
        .spawn(
          {
            component: Transform,
            data: { pos: eye, quat: lookAt(eye, focus) },
          },
          {
            component: Camera,
            data: {
              fov: (38 * Math.PI) / 180,
              aspect: WIDTH / HEIGHT,
              near: 0.1,
              far: 25,
            } as never,
          },
        )
        .unwrap();

      const stepCompletedFrameMs = async (): Promise<number> => {
        if (device === undefined) throw new Error('GPU device not captured');
        const t0 = performance.now();
        world.update(1 / 60).unwrap();
        await drawSceneFrame(renderer, lease);
        await device.queue.onSubmittedWorkDone();
        return performance.now() - t0;
      };

      // 1. Empty background capture
      for (let i = 0; i < 3; i++) await stepCompletedFrameMs();
      if (device === undefined || target === undefined) throw new Error('target not ready');
      const emptyPixels = await readPixels(device, target, WIDTH, HEIGHT);

      // 2. Spawn Near LOD and warm up shader pipelines + mesh upload
      const entity = world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 0] } },
          { component: MeshFilter, data: { assetHandle: nearHandle } },
          { component: MeshRenderer, data: { materials: [rubberMaterial, brassMaterial] } },
        )
        .unwrap();
      const nearColdSpawnFrameMs = await stepCompletedFrameMs();
      for (let i = 0; i < 3; i++) await stepCompletedFrameMs();

      // 3. Steady-state Near frames (12 frames)
      const nearIntervals: number[] = [];
      for (let i = 0; i < 12; i++) {
        nearIntervals.push(await stepCompletedFrameMs());
      }
      const nearPixels = await readPixels(device, target, WIDTH, HEIGHT);

      // 4. In-game Near -> Far LOD switch at fixed camera
      const switchStart = performance.now();
      world.set(entity, MeshFilter, { assetHandle: farHandle } as never);
      world.update(1 / 60).unwrap();
      await drawSceneFrame(renderer, lease);
      await device.queue.onSubmittedWorkDone();
      const nearToFarSwitchPeakMs = Number((performance.now() - switchStart).toFixed(3));
      // Settle any deferred frame state across 2 frames before capturing Far pixels and steady intervals
      const postSwitchSettle1Ms = await stepCompletedFrameMs();
      const postSwitchSettle2Ms = await stepCompletedFrameMs();

      const farIntervals: number[] = [];
      for (let i = 0; i < 12; i++) {
        farIntervals.push(await stepCompletedFrameMs());
      }
      const farPixels = await readPixels(device, target, WIDTH, HEIGHT);

      // 5. Switch back Far -> Near across pre-built handles and verify deterministic frame restoration
      const switchBackStart = performance.now();
      world.set(entity, MeshFilter, { assetHandle: nearHandle } as never);
      world.update(1 / 60).unwrap();
      await drawSceneFrame(renderer, lease);
      await device.queue.onSubmittedWorkDone();
      const farToNearSwitchPeakMs = Number((performance.now() - switchBackStart).toFixed(3));
      await stepCompletedFrameMs();
      await stepCompletedFrameMs();
      const nearRestoredPixels = await readPixels(device, target, WIDTH, HEIGHT);

      // 6. Live same-handle AssetRegistry.replace + readback + rendered pixel verification on rejected candidates
      const liveHandleDigest = () => {
        const live = assets.read(nearHandle).unwrap();
        return createHash('sha256')
          .update(
            Buffer.from(live.vertices.buffer, live.vertices.byteOffset, live.vertices.byteLength),
          )
          .update(
            live.indices === undefined
              ? Buffer.alloc(0)
              : Buffer.from(live.indices.buffer, live.indices.byteOffset, live.indices.byteLength),
          )
          .update(JSON.stringify([live.materialSlots, live.submeshes]))
          .digest('hex');
      };
      const countChangedRgbPixels = (a: Uint8Array, b: Uint8Array): number => {
        let changed = 0;
        for (let k = 0; k < a.length; k += 4) {
          if (a[k] !== b[k] || a[k + 1] !== b[k + 1] || a[k + 2] !== b[k + 2]) changed += 1;
        }
        return changed;
      };

      const initialNearHandleDigest = liveHandleDigest();
      assets.replace(nearHandle, farBuilt.batched.mesh).unwrap();
      await stepCompletedFrameMs();
      await stepCompletedFrameMs();
      const sameHandleFarPixels = await readPixels(device, target, WIDTH, HEIGHT);
      const sameHandleFarDigest = liveHandleDigest();
      const nearToFarSameHandleChangedPixels = countChangedRgbPixels(
        nearRestoredPixels,
        sameHandleFarPixels,
      );
      expect(nearToFarSameHandleChangedPixels).toBeGreaterThan(400);

      // Candidate fault A: duplicate 'rubber' materialSlots rejected directly by AssetRegistry.replace
      const corruptedFarMesh: MeshAsset = {
        ...farBuilt.batched.mesh,
        materialSlots: [{ slotName: 'rubber' }, { slotName: 'rubber' }],
      };
      const badMaterialReplace = assets.replace(nearHandle, corruptedFarMesh);
      expect(badMaterialReplace.ok).toBe(false);
      await stepCompletedFrameMs();
      const pixelsAfterRejectedMaterial = await readPixels(device, target, WIDTH, HEIGHT);
      const digestAfterRejectedMaterial = liveHandleDigest();
      const diffAfterRejectedMaterial = countChangedRgbPixels(
        sameHandleFarPixels,
        pixelsAfterRejectedMaterial,
      );
      expect(digestAfterRejectedMaterial).toBe(sameHandleFarDigest);
      expect(diffAfterRejectedMaterial).toBe(0);

      // Candidate fault B: truncated packed vertices rejected directly by AssetRegistry.replace
      const truncatedFarMesh: MeshAsset = {
        ...farBuilt.batched.mesh,
        vertices: farBuilt.batched.mesh.vertices.slice(1),
      };
      const truncatedReplace = assets.replace(nearHandle, truncatedFarMesh);
      expect(truncatedReplace.ok).toBe(false);
      await stepCompletedFrameMs();
      const pixelsAfterRejectedTrunc = await readPixels(device, target, WIDTH, HEIGHT);
      const digestAfterRejectedTrunc = liveHandleDigest();
      const diffAfterRejectedTrunc = countChangedRgbPixels(
        sameHandleFarPixels,
        pixelsAfterRejectedTrunc,
      );
      expect(digestAfterRejectedTrunc).toBe(sameHandleFarDigest);
      expect(diffAfterRejectedTrunc).toBe(0);

      // Restore near mesh on the same handle and verify both readback digest and rendered pixels restore cleanly
      assets.replace(nearHandle, nearBuilt.batched.mesh).unwrap();
      await stepCompletedFrameMs();
      await stepCompletedFrameMs();
      const sameHandleRestoredNearPixels = await readPixels(device, target, WIDTH, HEIGHT);
      const restoredNearHandleDigest = liveHandleDigest();
      const diffAfterSameHandleRestore = countChangedRgbPixels(
        nearPixels,
        sameHandleRestoredNearPixels,
      );
      expect(restoredNearHandleDigest).toBe(initialNearHandleDigest);
      expect(diffAfterSameHandleRestore).toBe(0);

      const sameHandleReplacementVerification = {
        initialNearHandleDigest,
        sameHandleFarDigest,
        nearToFarSameHandleChangedPixels,
        rejectedBadMaterial: {
          registryReplaceError: badMaterialReplace.ok ? 'ok' : badMaterialReplace.error.code,
          readbackDigestAfterRejection: digestAfterRejectedMaterial,
          digestPreserved: digestAfterRejectedMaterial === sameHandleFarDigest,
          renderedPixelDiff: diffAfterRejectedMaterial,
        },
        rejectedTruncatedVertices: {
          registryReplaceError: truncatedReplace.ok ? 'ok' : truncatedReplace.error.code,
          readbackDigestAfterRejection: digestAfterRejectedTrunc,
          digestPreserved: digestAfterRejectedTrunc === sameHandleFarDigest,
          renderedPixelDiff: diffAfterRejectedTrunc,
        },
        restoredNearOnSameHandle: {
          readbackDigest: restoredNearHandleDigest,
          matchesInitialNearDigest: restoredNearHandleDigest === initialNearHandleDigest,
          renderedPixelDiffVsInitialNear: diffAfterSameHandleRestore,
        },
      };

      const visual = compareSilhouettesAndShading(
        emptyPixels,
        nearPixels,
        farPixels,
        nearRestoredPixels,
      );

      expect(visual.metrics.nearSilhouettePixels).toBeGreaterThan(4000);
      expect(visual.metrics.farSilhouettePixels).toBeGreaterThan(4000);
      expect(visual.metrics.silhouetteIoU).toBeGreaterThan(0.9);
      expect(visual.metrics.nearBrassPixels).toBeGreaterThan(500);
      expect(visual.metrics.farBrassPixels).toBeGreaterThan(500);
      expect(visual.metrics.restoredNearPixelMismatches).toBe(0);
      expect(renderer.inspect().state).toBe('alive');

      const evidencePayload = {
        adapter: adapterDescription || 'dawn-native-webgpu',
        camera: { eye, target: focus, fovDeg: 38, viewport: [WIDTH, HEIGHT] },
        tiers: {
          near: {
            triangles: nearTriangles,
            vertices: nearVertices,
            rawBytes: nearRawBytes,
            vertexBytes: nearBuilt.batched.mesh.vertices.byteLength,
            indexBytes: nearBuilt.batched.mesh.indices?.byteLength ?? 0,
            submeshes: nearBuilt.batched.mesh.submeshes.length,
            materials: nearBuilt.batched.mesh.materialSlots.map((s) => s.slotName),
          },
          far: {
            triangles: farTriangles,
            vertices: farVertices,
            rawBytes: farRawBytes,
            vertexBytes: farBuilt.batched.mesh.vertices.byteLength,
            indexBytes: farBuilt.batched.mesh.indices?.byteLength ?? 0,
            submeshes: farBuilt.batched.mesh.submeshes.length,
            materials: farBuilt.batched.mesh.materialSlots.map((s) => s.slotName),
          },
        },
        visualComparison: visual.metrics,
        sameHandleReplacementVerification,
        timing: {
          nearColdSpawnFrameMs: Number(nearColdSpawnFrameMs.toFixed(3)),
          nearSteadyFrames: summarizeIntervals(nearIntervals),
          nearToFarSwitchPeakMs,
          postSwitchSettleFramesMs: [
            Number(postSwitchSettle1Ms.toFixed(3)),
            Number(postSwitchSettle2Ms.toFixed(3)),
          ],
          farSteadyFrames: summarizeIntervals(farIntervals),
          farToNearSwitchPeakMs,
          measurementScopeNote:
            'Host wall-clock ms per completed frame (World.update + drawSceneFrame + queue.onSubmittedWorkDone) on native Dawn WebGPU for one multi-material entity at 512x352. Separates cold first-spawn compilation/upload, single switch frames, and 12-frame steady-state intervals; queue submission wait does not isolate GPU raster time, single switches do not establish a peak distribution, and single-asset offscreen numbers do not establish game-wide speedup.',
        },
      };

      const evidenceDir = process.env.FORGEAX_S2_EVIDENCE_DIR;
      if (evidenceDir) {
        mkdirSync(evidenceDir, { recursive: true });
        writePng(join(evidenceDir, 'lod-near.png'), WIDTH, HEIGHT, nearPixels);
        writePng(join(evidenceDir, 'lod-far.png'), WIDTH, HEIGHT, farPixels);
        writePng(join(evidenceDir, 'lod-near-vs-far-diff.png'), WIDTH, HEIGHT, visual.diffRgba);
        writeFileSync(
          join(evidenceDir, 'ingame-lod-switch-dawn.json'),
          JSON.stringify(evidencePayload, null, 2),
        );
      }
    } finally {
      await renderer.dispose();
    }
  });
});
