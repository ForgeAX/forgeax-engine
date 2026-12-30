import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildFrameModel,
  decodeTape,
  decodeToRgba8,
  imageStats,
  readbackImage,
  summarizeFrame,
  summarizePasses,
  type Tape,
  tapeDigest,
  usesAccelerationStructures,
  workOutputs,
} from '@forgeax/engine-rhi-debug';
import {
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
  packKernelMeshChannels,
} from '@forgeax/engine-shader/kernel-frame';
import { describe, expect, it } from 'vitest';
import {
  createNativeStandardSceneRenderer,
  isNativeRenderKernelAvailable,
  openNativeRhiReplaySession,
} from '../desktop/index.js';
import { TemporalHistoryPool } from '../graph/temporal-history.js';
import { createDynamicGiKernelFeature } from '../pipeline/features/dynamic-gi-feature.js';

const REQUIRE_NATIVE_RAY_QUERY = process.env.FORGEAX_REQUIRE_NATIVE_RAY_QUERY === '1';

function openNativeRayQuerySession(
  opts: Parameters<typeof createNativeStandardSceneRenderer>[0],
): ReturnType<typeof createNativeStandardSceneRenderer> extends {
  readonly ok: true;
  readonly value: infer V;
}
  ? V | undefined
  : never {
  if (!isNativeRenderKernelAvailable()) {
    if (REQUIRE_NATIVE_RAY_QUERY) {
      throw new Error(
        'FORGEAX_REQUIRE_NATIVE_RAY_QUERY=1 requires @forgeax/engine-native-runtime native addon to be built and loadable.',
      );
    }
    return undefined;
  }
  const sessionRes = createNativeStandardSceneRenderer(opts);
  if (!sessionRes.ok) {
    if (REQUIRE_NATIVE_RAY_QUERY) {
      throw new Error(
        `FORGEAX_REQUIRE_NATIVE_RAY_QUERY=1 failed to create native renderer: ${sessionRes.error.message}`,
      );
    }
    return undefined;
  }
  const capsRes = sessionRes.value.kernel.getThreadStats();
  if (!capsRes.ok || !capsRes.value.rayQuery) {
    sessionRes.value.dispose();
    if (REQUIRE_NATIVE_RAY_QUERY) {
      throw new Error(
        'FORGEAX_REQUIRE_NATIVE_RAY_QUERY=1 requires a hardware or Lavapipe VK_KHR_ray_query capable adapter.',
      );
    }
    return undefined;
  }
  return sessionRes.value;
}

function createBoxGeometry(
  hx: number,
  hy: number,
  hz: number,
  cx = 0,
  cy = 0,
  cz = 0,
): {
  readonly positions: Float32Array;
  readonly normals: Float32Array;
  readonly uvs: Float32Array;
  readonly indices: Uint16Array;
  readonly boundsMin: readonly [number, number, number];
  readonly boundsMax: readonly [number, number, number];
} {
  const x0 = cx - hx;
  const x1 = cx + hx;
  const y0 = cy - hy;
  const y1 = cy + hy;
  const z0 = cz - hz;
  const z1 = cz + hz;
  const positions = new Float32Array([
    // +Z
    x0,
    y0,
    z1,
    x1,
    y0,
    z1,
    x1,
    y1,
    z1,
    x0,
    y1,
    z1,
    // -Z
    x1,
    y0,
    z0,
    x0,
    y0,
    z0,
    x0,
    y1,
    z0,
    x1,
    y1,
    z0,
    // +Y
    x0,
    y1,
    z1,
    x1,
    y1,
    z1,
    x1,
    y1,
    z0,
    x0,
    y1,
    z0,
    // -Y
    x0,
    y0,
    z0,
    x1,
    y0,
    z0,
    x1,
    y0,
    z1,
    x0,
    y0,
    z1,
    // +X
    x1,
    y0,
    z1,
    x1,
    y0,
    z0,
    x1,
    y1,
    z0,
    x1,
    y1,
    z1,
    // -X
    x0,
    y0,
    z0,
    x0,
    y0,
    z1,
    x0,
    y1,
    z1,
    x0,
    y1,
    z0,
  ]);
  const normals = new Float32Array([
    0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, -1, 0, 0, -1, 0, 0, -1, 0, 0, -1, 0, 1, 0, 0, 1, 0, 0,
    1, 0, 0, 1, 0, 0, -1, 0, 0, -1, 0, 0, -1, 0, 0, -1, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, -1,
    0, 0, -1, 0, 0, -1, 0, 0, -1, 0, 0,
  ]);
  const uvs = new Float32Array([
    0, 1, 1, 1, 1, 0, 0, 0, 0, 1, 1, 1, 1, 0, 0, 0, 0, 1, 1, 1, 1, 0, 0, 0, 0, 1, 1, 1, 1, 0, 0, 0,
    0, 1, 1, 1, 1, 0, 0, 0, 0, 1, 1, 1, 1, 0, 0, 0,
  ]);
  const indices = new Uint16Array(36);
  for (let f = 0; f < 6; f++) {
    const v = f * 4;
    const i = f * 6;
    indices[i] = v;
    indices[i + 1] = v + 1;
    indices[i + 2] = v + 2;
    indices[i + 3] = v;
    indices[i + 4] = v + 2;
    indices[i + 5] = v + 3;
  }
  return {
    positions,
    normals,
    uvs,
    indices,
    boundsMin: [x0, y0, z0],
    boundsMax: [x1, y1, z1],
  };
}

function createStaticBoxMesh(hx: number, hy: number, hz: number) {
  const g = createBoxGeometry(hx, hy, hz);
  const packed = packKernelMeshChannels(g.positions, g.normals, g.uvs);
  return {
    vertices: packed.vertices,
    indices: g.indices,
    boundsMin: g.boundsMin,
    boundsMax: g.boundsMax,
  };
}

function createSkinnedBoxMesh80B(
  hx: number,
  hy: number,
  hz: number,
  cx = 0,
  cy = 0,
  cz = 0,
  jointIndex = 0,
) {
  const g = createBoxGeometry(hx, hy, hz, cx, cy, cz);
  const base = packKernelMeshChannels(g.positions, g.normals, g.uvs).vertices;
  const vCount = base.length / 12;
  const vertices = new Float32Array(vCount * 20);
  for (let v = 0; v < vCount; v++) {
    const src = v * 12;
    const dst = v * 20;
    vertices.set(base.subarray(src, src + 12), dst);
    vertices[dst + 12] = jointIndex;
    vertices[dst + 13] = 0;
    vertices[dst + 14] = 0;
    vertices[dst + 15] = 0;
    vertices[dst + 16] = 1.0;
    vertices[dst + 17] = 0.0;
    vertices[dst + 18] = 0.0;
    vertices[dst + 19] = 0.0;
  }
  return {
    vertices,
    indices: g.indices,
    skinned: true as const,
    boundsMin: [-6, -6, -6] as const,
    boundsMax: [6, 6, 6] as const,
  };
}

function translationMatrix(tx: number, ty: number, tz: number): Float32Array {
  return new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, tx, ty, tz, 1]);
}

function encodeDualQuaternionJoint(
  qxIn: number,
  qyIn: number,
  qzIn: number,
  qwIn: number,
  tx: number,
  ty: number,
  tz: number,
  scale = 1.0,
): Float32Array {
  const len = Math.hypot(qxIn, qyIn, qzIn, qwIn) || 1;
  const qx = qxIn / len;
  const qy = qyIn / len;
  const qz = qzIn / len;
  const qw = qwIn / len;
  const dx = 0.5 * (tx * qw + ty * qz - tz * qy);
  const dy = 0.5 * (-tx * qz + ty * qw + tz * qx);
  const dz = 0.5 * (tx * qy - ty * qx + tz * qw);
  const dw = 0.5 * (-tx * qx - ty * qy - tz * qz);
  return new Float32Array([qx, qy, qz, qw, dx, dy, dz, dw, scale, 0, 0, 0, 0, 0, 0, -1]);
}

function makeCamera(
  eye: readonly [number, number, number],
  target: readonly [number, number, number],
  width: number,
  height: number,
) {
  const view = new Float32Array(16);
  const proj = new Float32Array(16);
  const viewProj = new Float32Array(16);
  kernelMat4LookAt(eye, target, [0, 1, 0], view);
  kernelMat4Perspective(Math.PI / 3, width / height, 0.1, 50, proj);
  kernelMat4Multiply(proj, view, viewProj);
  return {
    position: eye,
    view,
    proj,
    viewProj,
    tonemap: 'aces' as const,
    exposure: 1.0,
  };
}

function measureRoiRgb(
  pixels: Uint8Array,
  width: number,
  x0: number,
  x1: number,
  y0: number,
  y1: number,
): { readonly r: number; readonly g: number; readonly b: number; readonly luma: number } {
  let r = 0;
  let g = 0;
  let b = 0;
  let count = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const o = (y * width + x) * 4;
      r += pixels[o] ?? 0;
      g += pixels[o + 1] ?? 0;
      b += pixels[o + 2] ?? 0;
      count++;
    }
  }
  const inv = count > 0 ? 1 / count : 0;
  const mr = r * inv;
  const mg = g * inv;
  const mb = b * inv;
  return { r: mr, g: mg, b: mb, luma: 0.2126 * mr + 0.7152 * mg + 0.0722 * mb };
}

function findFinalColorWorkIndex(tape: Tape, width: number, height: number): number {
  const model = buildFrameModel(tape);
  const passes = summarizePasses(model);
  for (let pIdx = passes.length - 1; pIdx >= 0; pIdx--) {
    const p = passes[pIdx];
    if (p === undefined || p.kind !== 'render' || p.workRange === null) continue;
    const target = p.colorTargets[0];
    if (
      target !== undefined &&
      target.width === width &&
      target.height === height &&
      target.format === 'rgba8unorm'
    ) {
      return p.workRange[1];
    }
  }
  throw new Error(`no final ${width}x${height} rgba8unorm draw work found in captured tape`);
}

function findPassLastWork(tape: Tape, pattern: RegExp): number | null {
  const model = buildFrameModel(tape);
  const passes = summarizePasses(model);
  for (let i = passes.length - 1; i >= 0; i--) {
    const p = passes[i];
    if (p === undefined || p.workRange === null) continue;
    const label = p.label ?? '';
    if (
      pattern.test(label) ||
      p.pipelines.some((pl) => pl.label !== null && pattern.test(pl.label))
    ) {
      return p.workRange[1];
    }
  }
  return null;
}

function comparePixels(
  live: Uint8Array,
  replayed: Uint8Array | Uint8ClampedArray,
): { readonly meanAbsDiff: number; readonly nonBlackPixels: number } {
  expect(replayed.byteLength).toBe(live.byteLength);
  let sumDiff = 0;
  let nonBlackPixels = 0;
  for (let i = 0; i < live.byteLength; i += 4) {
    if ((live[i] ?? 0) + (live[i + 1] ?? 0) + (live[i + 2] ?? 0) > 24) {
      nonBlackPixels++;
    }
    for (let c = 0; c < 4; c++) {
      sumDiff += Math.abs((live[i + c] ?? 0) - (replayed[i + c] ?? 0));
    }
  }
  return {
    meanAbsDiff: sumDiff / Math.max(1, live.byteLength),
    nonBlackPixels,
  };
}

async function verifyGiResolveOutputsFinite(
  session: Awaited<ReturnType<typeof openNativeRhiReplaySession>> extends {
    ok: true;
    value: infer V;
  }
    ? V['session']
    : never,
  tape: ReturnType<typeof decodeTape> extends { ok: true; value: infer T } ? T : never,
): Promise<void> {
  const giResolveWork = findPassLastWork(tape, /dynamic-gi\.gi-resolve/);
  expect(giResolveWork).not.toBeNull();
  if (giResolveWork === null) return;
  const workEntry = buildFrameModel(tape).works[giResolveWork];
  if (workEntry === undefined || workOutputs(workEntry).length === 0) return;
  const giInspected = await session.inspectWork(giResolveWork, ['outputs']);
  expect(giInspected.ok).toBe(true);
  if (!giInspected.ok || giInspected.value.outputs === undefined) return;
  for (const out of giInspected.value.outputs) {
    if (!out.result.ok) continue;
    const img = readbackImage(out.result.value);
    expect(img.ok).toBe(true);
    if (img.ok) expect(imageStats(img.value).nonFinite).toBe(0);
  }
}

async function verifySkinnedTapeReplay(
  tapePath: string,
  expectedDigest: string,
  livePixels: Uint8Array,
  width: number,
  height: number,
): Promise<void> {
  const diskBytes = new Uint8Array(await readFile(tapePath));
  expect(tapeDigest(diskBytes)).toBe(expectedDigest);
  const decoded = decodeTape(diskBytes);
  expect(decoded.ok).toBe(true);
  if (!decoded.ok) return;

  const tape = decoded.value;
  expect(usesAccelerationStructures(tape)).toBe(true);

  const summary = summarizeFrame(buildFrameModel(tape));
  expect(summary.passes.some((p) => /kernel\.rt-skin\.vertices/.test(p.label ?? ''))).toBe(true);
  expect(summary.passes.some((p) => /kernel\.rt-skin\.triangles/.test(p.label ?? ''))).toBe(true);

  const opened = await openNativeRhiReplaySession(diskBytes);
  expect(opened.ok).toBe(true);
  if (!opened.ok) return;
  try {
    const finalWorkIdx = findFinalColorWorkIndex(tape, width, height);
    const inspected = await opened.value.session.inspectWork(finalWorkIdx, [
      'pipeline',
      'bindings',
      'pixels',
    ]);
    expect(
      inspected.ok,
      inspected.ok ? '' : `inspectWork failed: ${JSON.stringify(inspected.error)}`,
    ).toBe(true);
    if (!inspected.ok) return;
    const att = inspected.value.attachment;
    expect(att).toBeDefined();
    if (att?.format === undefined || att.width === undefined || att.height === undefined) return;
    const replayedRgba = decodeToRgba8(att.bytes, att.format, att.width, att.height);
    expect(replayedRgba).not.toBeNull();
    if (replayedRgba === null) return;
    const diff = comparePixels(livePixels, replayedRgba);
    expect(diff.nonBlackPixels).toBeGreaterThan(Math.floor(width * height * 0.1));
    expect(diff.meanAbsDiff).toBeLessThanOrEqual(4.0);
    await verifyGiResolveOutputsFinite(opened.value.session, tape);
  } finally {
    await opened.value.session.dispose();
  }
}

describe('Native RenderKernel DynamicGi HWRT Skinned Mesh Dynamic BLAS', () => {
  for (const skinLocal of [true, false] as const) {
    it(`tracks LBS animated skinned mesh in HWRT mirror reflections and GI bounce (skinLocal=${skinLocal})`, () => {
      const session = openNativeRayQuerySession({
        headless: true,
        maxInFlight: 2,
        hdrFormat: 'rgba16float',
        defaultClearColor: [0, 0, 0, 1],
        defaultAmbientColor: [0, 0, 0],
      });
      if (session === undefined) return;
      const { kernel, renderer } = session;
      const historyPool = new TemporalHistoryPool(kernel.assets);
      const dynamicGi = createDynamicGiKernelFeature(kernel.assets, {
        historyPool,
        mode: 'screen-probe',
        giEnabled: true,
        reflectionsEnabled: true,
        raysPerProbe: 4,
        giIntensity: 1.0,
        reflectionsIntensity: 1.0,
        maxDistance: 24,
        skyColor: [0, 0, 0],
        skyIntensity: 0,
      }).unwrap();

      try {
        renderer.registerFeature(dynamicGi.feature).unwrap();

        // Top half of back wall = smooth mirror (y in [1.05, 2.95]); bottom half = matte white GI receiver (y in [-0.95, 0.95]).
        // Dark matte back wall at z = +2.5 prevents mirror misses from sampling the World Radiance Cache.
        renderer.ensureMesh({ key: 'wall-panel', ...createStaticBoxMesh(3.5, 0.95, 0.1) }).unwrap();
        renderer
          .ensureMesh({ key: 'gi-divider', ...createStaticBoxMesh(0.06, 0.95, 1.3) })
          .unwrap();
        renderer
          .ensureMesh({ key: 'back-enclosure', ...createStaticBoxMesh(6.0, 4.0, 0.1) })
          .unwrap();
        renderer
          .ensureMesh({ key: 'skinned-emitter', ...createSkinnedBoxMesh80B(0.85, 1.4, 0.25) })
          .unwrap();

        renderer
          .ensureMaterial({
            key: 'mirror',
            baseColor: [0.95, 0.95, 0.95, 1],
            metallic: 1.0,
            roughness: 0.04,
          })
          .unwrap();
        renderer
          .ensureMaterial({
            key: 'matte-white',
            baseColor: [0.65, 0.65, 0.65, 1],
            metallic: 0.0,
            roughness: 0.92,
          })
          .unwrap();
        renderer
          .ensureMaterial({
            key: 'dark-matte',
            baseColor: [0.01, 0.01, 0.01, 1],
            metallic: 0.0,
            roughness: 0.95,
          })
          .unwrap();
        renderer
          .ensureMaterial({
            key: 'red-emitter',
            baseColor: [1.0, 0.05, 0.05, 1],
            emissive: [2.4, 0.05, 0.05],
            metallic: 0.0,
            roughness: 0.5,
            skinned: true,
          })
          .unwrap();

        const width = 64;
        const height = 48;
        const camera = makeCamera([0, 1.0, 0.2], [0, 1.0, -2.0], width, height);

        const renderPose = (boneX: number, frames: number): Uint8Array => {
          // For skinLocal=true: object transform places it at (0, 1.0, 0.8), bone shifts local X.
          // For skinLocal=false: object transform is far away (5, 5, 5), world-space bone places it at (boneX, 1.0, 0.8).
          const jointMat = skinLocal
            ? translationMatrix(boneX, 0, 0)
            : translationMatrix(boneX, 1.0, 0.8);
          renderer.setSkinPalette('lbs-skin', jointMat, 1);

          const frame = {
            width,
            height,
            camera,
            objects: [
              {
                entityId: 1,
                meshKey: 'wall-panel',
                materialKey: 'mirror',
                worldMatrix: translationMatrix(0, 2.0, -2.0),
              },
              {
                entityId: 2,
                meshKey: 'wall-panel',
                materialKey: 'matte-white',
                worldMatrix: translationMatrix(0, 0.0, -2.0),
              },
              {
                entityId: 3,
                meshKey: 'skinned-emitter',
                materialKey: 'red-emitter',
                skinKey: 'lbs-skin',
                skinInLocalSpace: skinLocal,
                worldMatrix: skinLocal
                  ? translationMatrix(0, 1.0, 0.8)
                  : translationMatrix(5.0, 5.0, 5.0),
              },
              {
                entityId: 4,
                meshKey: 'back-enclosure',
                materialKey: 'dark-matte',
                worldMatrix: translationMatrix(0, 1.0, 2.5),
              },
              {
                entityId: 5,
                meshKey: 'gi-divider',
                materialKey: 'dark-matte',
                worldMatrix: translationMatrix(0, 0.0, -0.7),
              },
            ],
            lights: [],
            ambientColor: [0, 0, 0] as const,
            mrtGBuffer: true,
          };

          let out = new Uint8Array(0);
          for (let f = 0; f < frames; f++) {
            if (f === frames - 1) {
              out = new Uint8Array(renderer.renderWitnessFrame(frame).unwrap().image.pixels);
            } else {
              expect(renderer.renderFrame(frame).ok).toBe(true);
            }
            historyPool.advanceFrame();
          }
          return out;
        };

        // Pose A: emissive skinned panel behind camera on LEFT (x = -1.6).
        const imgLeft = renderPose(-1.6, 6);
        const mirrorLeftA = measureRoiRgb(imgLeft, width, 6, 26, 4, 20);
        const mirrorRightA = measureRoiRgb(imgLeft, width, 38, 58, 4, 20);
        const giLeftA = measureRoiRgb(imgLeft, width, 6, 26, 28, 44);
        const giRightA = measureRoiRgb(imgLeft, width, 38, 58, 28, 44);

        expect(mirrorLeftA.r).toBeGreaterThan(40);
        expect(mirrorLeftA.r).toBeGreaterThan(mirrorRightA.r * 2.5 + 15);
        expect(giLeftA.r).toBeGreaterThan(10);
        expect(giLeftA.r).toBeGreaterThan(giRightA.r * 1.4 + 4);

        // Pose B: animate bone to RIGHT (x = +1.6) — reflection & GI must jump to right half!
        // Run 20 frames so temporalAlpha = 0.1 GI history settles after the step teleport.
        const imgRight = renderPose(1.6, 20);
        const mirrorLeftB = measureRoiRgb(imgRight, width, 6, 26, 4, 20);
        const mirrorRightB = measureRoiRgb(imgRight, width, 38, 58, 4, 20);
        const giLeftB = measureRoiRgb(imgRight, width, 6, 26, 28, 44);
        const giRightB = measureRoiRgb(imgRight, width, 38, 58, 28, 44);

        expect(mirrorRightB.r).toBeGreaterThan(40);
        expect(mirrorRightB.r).toBeGreaterThan(mirrorLeftB.r * 2.5 + 15);
        expect(giRightB.r).toBeGreaterThan(10);
        expect(giRightB.r).toBeGreaterThan(giLeftB.r * 1.4 + 4);
      } finally {
        dynamicGi.dispose();
        historyPool.dispose();
        session.dispose();
      }
    }, 25_000);
  }

  it('tracks animated skinned occluder in HWRT shadow rays', () => {
    const session = openNativeRayQuerySession({
      headless: true,
      maxInFlight: 2,
      hdrFormat: 'rgba16float',
      defaultClearColor: [0, 0, 0, 1],
      defaultAmbientColor: [0, 0, 0],
    });
    if (session === undefined) return;
    const { kernel, renderer } = session;
    const historyPool = new TemporalHistoryPool(kernel.assets);
    const dynamicGi = createDynamicGiKernelFeature(kernel.assets, {
      historyPool,
      mode: 'screen-probe',
      giEnabled: false,
      reflectionsEnabled: true,
      raysPerProbe: 2,
      reflectionsIntensity: 1.0,
      maxDistance: 24,
      skyColor: [0, 0, 0],
      skyIntensity: 0,
    }).unwrap();

    try {
      renderer.registerFeature(dynamicGi.feature).unwrap();

      renderer.ensureMesh({ key: 'mirror-wall', ...createStaticBoxMesh(4.0, 1.0, 0.1) }).unwrap();
      renderer.ensureMesh({ key: 'big-wall', ...createStaticBoxMesh(4.0, 2.0, 0.1) }).unwrap();
      renderer
        .ensureMesh({ key: 'skinned-blocker', ...createSkinnedBoxMesh80B(1.3, 1.4, 0.2) })
        .unwrap();

      renderer
        .ensureMaterial({
          key: 'mirror',
          baseColor: [0.95, 0.95, 0.95, 1],
          metallic: 1.0,
          roughness: 0.04,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'sunlit-wall',
          baseColor: [0.9, 0.9, 0.9, 1],
          metallic: 0.0,
          roughness: 0.85,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'dark-blocker',
          baseColor: [0.02, 0.02, 0.02, 1],
          metallic: 0.0,
          roughness: 0.9,
          skinned: true,
        })
        .unwrap();

      const width = 64;
      const height = 48;
      // Camera looks at mirror (y in [0, 2], z=-2.0). Behind camera at z=+2.6 is a sunlit white wall facing -Z.
      // Sun shines diagonally from above-front (direction [0, -0.8, 0.6], so shadow rays go toward [0, +0.8, -0.6],
      // clearing the top of the mirror wall at y=2.0). The skinned blocker sits overhead at y=2.7, z=+1.2,
      // casting an HWRT shadow onto the left or right half of the reflected sunlit wall.
      const camera = makeCamera([0, 1.0, 0.0], [0, 1.0, -2.0], width, height);

      const renderShadowPose = (blockerX: number): Uint8Array => {
        renderer.setSkinPalette('shadow-skin', translationMatrix(blockerX, 0, 0), 1);
        const frame = {
          width,
          height,
          camera,
          objects: [
            {
              entityId: 1,
              meshKey: 'mirror-wall',
              materialKey: 'mirror',
              worldMatrix: translationMatrix(0, 1.0, -2.0),
            },
            {
              entityId: 2,
              meshKey: 'big-wall',
              materialKey: 'sunlit-wall',
              worldMatrix: translationMatrix(0, 1.0, 2.6),
            },
            {
              entityId: 3,
              meshKey: 'skinned-blocker',
              materialKey: 'dark-blocker',
              skinKey: 'shadow-skin',
              skinInLocalSpace: true,
              worldMatrix: translationMatrix(0, 2.7, 1.2),
            },
          ],
          lights: [
            {
              id: 1,
              kind: 'directional' as const,
              direction: [0, -0.8, 0.6] as const,
              color: [1.0, 1.0, 1.0] as const,
              intensity: 5.0,
              castShadow: true,
            },
          ],
          ambientColor: [0, 0, 0] as const,
          mrtGBuffer: true,
        };
        let out = new Uint8Array(0);
        for (let f = 0; f < 14; f++) {
          if (f === 13) {
            out = new Uint8Array(renderer.renderWitnessFrame(frame).unwrap().image.pixels);
          } else {
            expect(renderer.renderFrame(frame).ok).toBe(true);
          }
          historyPool.advanceFrame();
        }
        return out;
      };

      const imgBlockLeft = renderShadowPose(-2.0);
      const leftA = measureRoiRgb(imgBlockLeft, width, 6, 22, 12, 36);
      const rightA = measureRoiRgb(imgBlockLeft, width, 42, 58, 12, 36);
      expect(rightA.luma).toBeGreaterThan(40);
      expect(rightA.luma).toBeGreaterThan(leftA.luma * 2.0 + 15);

      const imgBlockRight = renderShadowPose(2.0);
      const leftB = measureRoiRgb(imgBlockRight, width, 6, 22, 12, 36);
      const rightB = measureRoiRgb(imgBlockRight, width, 42, 58, 12, 36);
      expect(leftB.luma).toBeGreaterThan(40);
      expect(leftB.luma).toBeGreaterThan(rightB.luma * 2.0 + 15);
    } finally {
      dynamicGi.dispose();
      historyPool.dispose();
      session.dispose();
    }
  }, 25_000);

  it('tracks Dual-Quaternion encoded skinned mesh rotation and translation in HWRT reflections', () => {
    const session = openNativeRayQuerySession({
      headless: true,
      maxInFlight: 2,
      hdrFormat: 'rgba16float',
      defaultClearColor: [0, 0, 0, 1],
      defaultAmbientColor: [0, 0, 0],
    });
    if (session === undefined) return;
    const { kernel, renderer } = session;
    const historyPool = new TemporalHistoryPool(kernel.assets);
    const dynamicGi = createDynamicGiKernelFeature(kernel.assets, {
      historyPool,
      mode: 'screen-probe',
      giEnabled: false,
      reflectionsEnabled: true,
      raysPerProbe: 2,
      reflectionsIntensity: 1.0,
      maxDistance: 24,
      skyColor: [0, 0, 0],
      skyIntensity: 0,
    }).unwrap();

    try {
      renderer.registerFeature(dynamicGi.feature).unwrap();

      renderer.ensureMesh({ key: 'mirror-wall', ...createStaticBoxMesh(3.5, 2.0, 0.1) }).unwrap();
      // Off-center skinned arm extending along +X (centered at cx = +1.6 in bind pose).
      renderer
        .ensureMesh({ key: 'dq-arm', ...createSkinnedBoxMesh80B(0.85, 1.3, 0.25, 1.6, 0, 0) })
        .unwrap();

      renderer
        .ensureMaterial({
          key: 'mirror',
          baseColor: [0.95, 0.95, 0.95, 1],
          metallic: 1.0,
          roughness: 0.04,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'green-emitter',
          baseColor: [0.05, 1.0, 0.1, 1],
          emissive: [0.2, 14.0, 0.3],
          metallic: 0.0,
          roughness: 0.5,
          skinned: true,
        })
        .unwrap();

      const width = 64;
      const height = 48;
      const camera = makeCamera([0, 1.0, 0.2], [0, 1.0, -2.0], width, height);

      const renderDqPose = (dqSlot: Float32Array): Uint8Array => {
        renderer.setSkinPalette('dq-skin', dqSlot, 1);
        const frame = {
          width,
          height,
          camera,
          objects: [
            {
              entityId: 1,
              meshKey: 'mirror-wall',
              materialKey: 'mirror',
              worldMatrix: translationMatrix(0, 1.0, -2.0),
            },
            {
              entityId: 2,
              meshKey: 'dq-arm',
              materialKey: 'green-emitter',
              skinKey: 'dq-skin',
              skinInLocalSpace: true,
              worldMatrix: translationMatrix(0, 1.0, 0.8),
            },
          ],
          lights: [],
          ambientColor: [0, 0, 0] as const,
          mrtGBuffer: true,
        };
        let out = new Uint8Array(0);
        for (let f = 0; f < 8; f++) {
          if (f === 7) {
            out = new Uint8Array(renderer.renderWitnessFrame(frame).unwrap().image.pixels);
          } else {
            expect(renderer.renderFrame(frame).ok).toBe(true);
          }
          historyPool.advanceFrame();
        }
        return out;
      };

      // Pose A: identity DQ rotation -> arm sits at +X (right side of mirror).
      const dqIdentity = encodeDualQuaternionJoint(0, 0, 0, 1, 0, 0, 0, 1);
      const imgRight = renderDqPose(dqIdentity);
      const leftA = measureRoiRgb(imgRight, width, 6, 26, 10, 38);
      const rightA = measureRoiRgb(imgRight, width, 38, 58, 10, 38);
      expect(rightA.g).toBeGreaterThan(40);
      expect(rightA.g).toBeGreaterThan(leftA.g * 2.5 + 15);

      // Pose B: 180-degree Y DQ rotation (q = (0, 1, 0, 0)) -> arm rotates to -X (left side of mirror)!
      const dqRot180 = encodeDualQuaternionJoint(0, 1, 0, 0, 0, 0, 0, 1);
      const imgLeft = renderDqPose(dqRot180);
      const leftB = measureRoiRgb(imgLeft, width, 6, 26, 10, 38);
      const rightB = measureRoiRgb(imgLeft, width, 38, 58, 10, 38);
      expect(leftB.g).toBeGreaterThan(40);
      expect(leftB.g).toBeGreaterThan(rightB.g * 2.5 + 15);
    } finally {
      dynamicGi.dispose();
      historyPool.dispose();
      session.dispose();
    }
  }, 25_000);

  it('stays stable across idle frames and cleans up cleanly when the skinned object is removed', () => {
    const session = openNativeRayQuerySession({
      headless: true,
      maxInFlight: 2,
      hdrFormat: 'rgba16float',
      defaultClearColor: [0, 0, 0, 1],
      defaultAmbientColor: [0, 0, 0],
    });
    if (session === undefined) return;
    const { kernel, renderer } = session;
    const historyPool = new TemporalHistoryPool(kernel.assets);
    const dynamicGi = createDynamicGiKernelFeature(kernel.assets, {
      historyPool,
      mode: 'screen-probe',
      giEnabled: true,
      reflectionsEnabled: true,
      raysPerProbe: 2,
      reflectionsIntensity: 1.0,
      maxDistance: 24,
      skyColor: [0, 0, 0],
      skyIntensity: 0,
    }).unwrap();

    try {
      renderer.registerFeature(dynamicGi.feature).unwrap();
      renderer.ensureMesh({ key: 'mirror-wall', ...createStaticBoxMesh(3.5, 2.0, 0.1) }).unwrap();
      renderer
        .ensureMesh({ key: 'back-enclosure', ...createStaticBoxMesh(6.0, 4.0, 0.1) })
        .unwrap();
      renderer
        .ensureMesh({ key: 'skinned-box', ...createSkinnedBoxMesh80B(0.85, 1.3, 0.25) })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'mirror',
          baseColor: [0.95, 0.95, 0.95, 1],
          metallic: 1.0,
          roughness: 0.04,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'dark-matte',
          baseColor: [0.01, 0.01, 0.01, 1],
          metallic: 0.0,
          roughness: 0.95,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'blue-emitter',
          baseColor: [0.1, 0.2, 1.0, 1],
          emissive: [0.2, 0.4, 8.0],
          metallic: 0.0,
          roughness: 0.5,
          skinned: true,
        })
        .unwrap();

      const width = 64;
      const height = 48;
      const camera = makeCamera([0, 1.0, 0.2], [0, 1.0, -2.0], width, height);

      renderer.setSkinPalette('idle-skin', translationMatrix(-1.5, 0, 0), 1);
      const frameWithSkin = {
        width,
        height,
        camera,
        objects: [
          {
            entityId: 1,
            meshKey: 'mirror-wall',
            materialKey: 'mirror',
            worldMatrix: translationMatrix(0, 1.0, -2.0),
          },
          {
            entityId: 2,
            meshKey: 'skinned-box',
            materialKey: 'blue-emitter',
            skinKey: 'idle-skin',
            skinInLocalSpace: true,
            worldMatrix: translationMatrix(0, 1.0, 0.8),
          },
          {
            entityId: 3,
            meshKey: 'back-enclosure',
            materialKey: 'dark-matte',
            worldMatrix: translationMatrix(0, 1.0, 2.5),
          },
        ],
        lights: [],
        ambientColor: [0, 0, 0] as const,
        mrtGBuffer: true,
      };

      // Warm up initial skinned pose.
      for (let f = 0; f < 4; f++) {
        expect(renderer.renderFrame(frameWithSkin).ok).toBe(true);
        historyPool.advanceFrame();
      }
      const witnessBeforeIdle = new Uint8Array(
        renderer.renderWitnessFrame(frameWithSkin).unwrap().image.pixels,
      );
      historyPool.advanceFrame();

      // Render 4 idle frames (no setSkinPalette calls) and verify steady-state reflection persists.
      for (let f = 0; f < 3; f++) {
        expect(renderer.renderFrame(frameWithSkin).ok).toBe(true);
        historyPool.advanceFrame();
      }
      const witnessAfterIdle = new Uint8Array(
        renderer.renderWitnessFrame(frameWithSkin).unwrap().image.pixels,
      );
      historyPool.advanceFrame();

      const roiBefore = measureRoiRgb(witnessBeforeIdle, width, 6, 26, 10, 38);
      const roiAfter = measureRoiRgb(witnessAfterIdle, width, 6, 26, 10, 38);
      expect(roiBefore.b).toBeGreaterThan(40);
      expect(roiAfter.b).toBeGreaterThan(40);
      expect(Math.abs(roiAfter.b - roiBefore.b)).toBeLessThan(20);

      // Remove the skinned object from the scene and verify reflection goes dark with zero crash.
      const frameWithoutSkin = {
        ...frameWithSkin,
        objects: frameWithSkin.objects.filter((o) => o.entityId !== 2),
      };
      let witnessRemoved = new Uint8Array(0);
      // Render 24 frames so both Card Radiosity EMA (MaxFramesAccumulated=4) and reflection denoiser settle to dark.
      for (let f = 0; f < 24; f++) {
        if (f === 23) {
          witnessRemoved = new Uint8Array(
            renderer.renderWitnessFrame(frameWithoutSkin).unwrap().image.pixels,
          );
        } else {
          expect(renderer.renderFrame(frameWithoutSkin).ok).toBe(true);
        }
        historyPool.advanceFrame();
      }
      const roiRemoved = measureRoiRgb(witnessRemoved, width, 6, 26, 10, 38);
      expect(roiRemoved.b).toBeLessThan(12);
    } finally {
      dynamicGi.dispose();
      historyPool.dispose();
      session.dispose();
    }
  }, 25_000);

  it('captures an animated skinned BLAS DynamicGi HWRT frame to .rhitape v7 and replays natively', async () => {
    const session = openNativeRayQuerySession({
      headless: true,
      maxInFlight: 2,
      hdrFormat: 'rgba16float',
      defaultClearColor: [0.02, 0.03, 0.05, 1],
      defaultAmbientColor: [0.02, 0.02, 0.03],
    });
    if (session === undefined) return;
    const tmpRoot = await mkdtemp(join(tmpdir(), 'native-rhi-dynamic-gi-skinned-'));
    const { kernel, renderer } = session;
    const historyPool = new TemporalHistoryPool(kernel.assets);
    const dynamicGi = createDynamicGiKernelFeature(kernel.assets, {
      hdrFormat: 'rgba16float',
      historyPool,
      mode: 'screen-probe',
      giEnabled: true,
      reflectionsEnabled: true,
      raysPerProbe: 2,
      maxDistance: 24,
    }).unwrap();

    try {
      renderer.registerFeature(dynamicGi.feature).unwrap();
      renderer.ensureMesh({ key: 'mirror-wall', ...createStaticBoxMesh(3.5, 2.0, 0.1) }).unwrap();
      renderer
        .ensureMesh({ key: 'skinned-hero', ...createSkinnedBoxMesh80B(0.75, 1.1, 0.25) })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'mirror',
          baseColor: [0.92, 0.92, 0.92, 1],
          metallic: 0.95,
          roughness: 0.06,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'amber-emitter',
          baseColor: [1.0, 0.55, 0.1, 1],
          emissive: [10.0, 4.5, 0.5],
          metallic: 0.0,
          roughness: 0.5,
          skinned: true,
        })
        .unwrap();

      const width = 64;
      const height = 48;
      const camera = makeCamera([0, 1.0, 0.2], [0, 1.0, -2.0], width, height);

      const makeFrame = (boneX: number) => {
        renderer.setSkinPalette('capture-skin', translationMatrix(boneX, 0, 0), 1);
        return {
          width,
          height,
          camera,
          objects: [
            {
              entityId: 1,
              meshKey: 'mirror-wall',
              materialKey: 'mirror',
              worldMatrix: translationMatrix(0, 1.0, -2.0),
            },
            {
              entityId: 2,
              meshKey: 'skinned-hero',
              materialKey: 'amber-emitter',
              skinKey: 'capture-skin',
              skinInLocalSpace: true,
              worldMatrix: translationMatrix(0, 1.0, 0.8),
            },
          ],
          lights: [
            {
              id: 1,
              kind: 'directional' as const,
              direction: [0, -0.4, -0.9] as const,
              color: [1.0, 0.96, 0.9] as const,
              intensity: 2.0,
              castShadow: false,
            },
          ],
          ambientColor: [0.02, 0.02, 0.03] as const,
          mrtGBuffer: true,
        };
      };

      // Warm up 3 frames with bone motion.
      for (let f = 0; f < 3; f++) {
        expect(renderer.renderFrame(makeFrame(-1.2 + f * 0.4)).ok).toBe(true);
        historyPool.advanceFrame();
      }

      // Capture frame 4 with active bone update so Pass 1 + Pass 2 + Dynamic BLAS + TLAS + DynamicGi all record!
      const tapePath = join(tmpRoot, 'dynamic-gi-skinned-blas.rhitape');
      const capturePromise = kernel.captureRhiFrame({ frames: 1, outputPath: tapePath });
      const liveWitness = renderer.renderWitnessFrame(makeFrame(1.4)).unwrap();
      const captureRes = await capturePromise;
      expect(captureRes.ok).toBe(true);
      if (!captureRes.ok || captureRes.value.kind !== 'rhi-tape') return;

      await verifySkinnedTapeReplay(
        tapePath,
        captureRes.value.digest,
        liveWitness.image.pixels,
        width,
        height,
      );
    } finally {
      dynamicGi.dispose();
      historyPool.dispose();
      session.dispose();
      await rm(tmpRoot, { recursive: true, force: true });
    }
  }, 30_000);
});
