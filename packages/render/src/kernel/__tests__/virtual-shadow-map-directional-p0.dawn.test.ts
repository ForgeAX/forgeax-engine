import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
// Real Dawn WebGPU + RHI Debug verification for VSM directional cache-key strictness (P0, R0-02, R0-03):
// - 0.02 deg single turn invalidates old directional depth (hitPages = 0, oldProjectionValidHits = 0)
//   and matches cold-start 0.02 deg reference pixel-for-pixel
// - Continuous 0.02 deg turns -> stop steady cache hit -> A -> B -> A never hits stale A
// - Intensity/color-only edits, 3-frame stepped direction, camera pan, local caster move + removal
// - Large -> small -> large request set & R0-03 failed-submission dual sequences with dirty-box retention
// - Independent regular-mesh and Cluster-LOD paths (without Visibility Buffer)
// - R0-02 same-renderer CSM -> VSM(contact off/on) -> VSM+HWRT -> CSM transitions
//   and native .rhitape RHI Debug frame captures (turn frame, stopped steady frame, VSM-disabled CSM frame)

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import { halfFloat } from '@forgeax/engine-math';
import {
  attachGpuDeviceRecorder,
  buildFrameModel,
  decodeTape,
  openReplay,
  type RecorderAttachment,
  summarizeFrame,
} from '@forgeax/engine-rhi-debug';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import type { MeshAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { encodePng } from '../../../../image/src/png-encoder';
import {
  buildClusterLod,
  createCurvedIrregularBridgeMesh,
} from '../../../../import/src/cluster-lod/index';
import { Camera, perspective } from '../../components/camera';
import {
  DirectionalLight,
  DirectionalShadowFilterValue,
  MeshFilter,
  MeshRenderer,
  ShadowParticipation,
} from '../../components/index';
import { Visibility, VisibilityStateValue } from '../../components/visibility';
import { Materials } from '../../index';
import { KernelRenderHost } from '../kernel-render-host';
import { createOwnedHeadlessKernelWithDevice } from './owned-kernel.fixture';

const SKIP_DAWN = process.env.FORGEAX_SKIP_DAWN === '1';
const VERIFY_DIR = process.env.FORGEAX_VSM_VERIFY_DIR;

function sunDirectionAtDeg(deg: number): Float32Array {
  const az = 0.42 + (deg * Math.PI) / 180;
  const horiz = 0.58;
  return Float32Array.of(Math.sin(az) * horiz, -0.8146, Math.cos(az) * horiz);
}

function lookAtQuat(
  eye: readonly [number, number, number],
  target: readonly [number, number, number],
): Float32Array {
  let fx = eye[0] - target[0];
  let fy = eye[1] - target[1];
  let fz = eye[2] - target[2];
  const fl = Math.hypot(fx, fy, fz) || 1;
  fx /= fl;
  fy /= fl;
  fz /= fl;
  let rx = fz;
  let ry = 0;
  let rz = -fx;
  const rl = Math.hypot(rx, ry, rz) || 1;
  rx /= rl;
  ry /= rl;
  rz /= rl;
  const ux = fy * rz - fz * ry;
  const uy = fz * rx - fx * rz;
  const uz = fx * ry - fy * rx;
  const trace = rx + uy + fz;
  if (trace > 0) {
    const s = 0.5 / Math.sqrt(trace + 1);
    return Float32Array.of((uz - fy) * s, (fx - rz) * s, (ry - ux) * s, 0.25 / s);
  }
  const s = 2 * Math.sqrt(Math.max(1e-6, 1 + fz - rx - uy));
  return Float32Array.of((fx + rz) / s, (fy + uz) / s, 0.25 * s, (ry - ux) / s);
}

function diffPixelsStats(a: Uint8Array, b: Uint8Array) {
  let diffPixels = 0;
  let sum = 0;
  let maxAbsDiff = 0;
  const pxCount = Math.floor(a.byteLength / 4);
  for (let i = 0; i < pxCount; i++) {
    const off = i * 4;
    const dr = Math.abs((a[off] ?? 0) - (b[off] ?? 0));
    const dg = Math.abs((a[off + 1] ?? 0) - (b[off + 1] ?? 0));
    const db = Math.abs((a[off + 2] ?? 0) - (b[off + 2] ?? 0));
    const m = Math.max(dr, dg, db) / 255;
    if (dr > 0 || dg > 0 || db > 0) diffPixels += 1;
    sum += (dr + dg + db) / (3 * 255);
    if (m > maxAbsDiff) maxAbsDiff = m;
  }
  return {
    diffPixels,
    meanAbsDiff: pxCount > 0 ? sum / pxCount : 0,
    maxAbsDiff,
  };
}

function meanLuma(pixels: Uint8Array): number {
  const n = Math.floor(pixels.byteLength / 4);
  if (n === 0) return 0;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const off = i * 4;
    sum +=
      (0.2126 * (pixels[off] ?? 0) +
        0.7152 * (pixels[off + 1] ?? 0) +
        0.0722 * (pixels[off + 2] ?? 0)) /
      255;
  }
  return sum / n;
}

function writeArtifact(name: string, payload: Uint8Array | string): void {
  if (!VERIFY_DIR) return;
  mkdirSync(VERIFY_DIR, { recursive: true });
  writeFileSync(join(VERIFY_DIR, name), payload);
}

async function readTapePassFirstColorOutput(
  replayDevice: GPUDevice,
  tapeBytes: Uint8Array,
  passSubstr: string,
) {
  const decoded = decodeTape(tapeBytes).unwrap();
  const model = buildFrameModel(decoded);
  const summary = summarizeFrame(model);
  const passIdx = summary.passes.findIndex((ps) => (ps.label ?? '').includes(passSubstr));
  if (passIdx < 0) throw new Error(`missing pass ${passSubstr}`);
  const passWorks = model.works.filter((w) => w.passIndex === passIdx);
  const lastWork = passWorks[passWorks.length - 1];
  if (!lastWork) throw new Error(`no work in pass ${passSubstr}`);
  const sess = (await openReplay(decoded, replayDevice)).unwrap();
  try {
    const inspected = (await sess.inspectWork(lastWork.workIndex, ['outputs'])).unwrap();
    const firstOut = inspected.outputs?.[0]?.result.unwrap();
    if (!firstOut) throw new Error(`no output for ${passSubstr}`);
    return firstOut;
  } finally {
    (await sess.dispose()).unwrap();
  }
}

function decodeLinearHdrRed(out: { readonly bytes: Uint8Array }, pixelIndex: number): number {
  const dv = new DataView(out.bytes.buffer, out.bytes.byteOffset, out.bytes.byteLength);
  return halfFloat.f16ToF32(dv.getUint16(pixelIndex * 8, true));
}

function selectDiscriminatingSunlitContactPixel(
  pixelCount: number,
  projBytes: Uint8Array,
  hdrOffOut: { readonly bytes: Uint8Array },
  hdrAmbOut: { readonly bytes: Uint8Array },
) {
  let sunlitAttenuatedCount = 0;
  let fractionalAttenuatedCount = 0;
  let bestIdx = -1;
  let bestScore = -1;
  for (let i = 0; i < pixelCount; i++) {
    const pr = (projBytes[i * 4] ?? 255) / 255;
    const vsmVis = ((projBytes[i * 4 + 1] ?? 255) * 256 + (projBytes[i * 4 + 2] ?? 255)) / 65535;
    const dirSignal = decodeLinearHdrRed(hdrOffOut, i) - decodeLinearHdrRed(hdrAmbOut, i);
    const valid = vsmVis > 0.95 && pr < 0.85 && dirSignal > 0.15;
    if (!valid) continue;
    sunlitAttenuatedCount += 1;
    const isFractional = pr > 0.12;
    if (isFractional) fractionalAttenuatedCount += 1;
    const score = isFractional ? 10 - Math.abs(pr - 0.5) : 1;
    if (score > bestScore) {
      bestScore = score;
      bestIdx = i;
    }
  }
  return { sunlitAttenuatedCount, fractionalAttenuatedCount, bestIdx };
}

async function runControlledFractionalContactGpuProbe(dev: GPUDevice) {
  const backdropTex = dev.createTexture({
    size: [1, 1, 1],
    format: 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  const q16 = Math.round(0.8 * 65535);
  dev.queue.writeTexture(
    { texture: backdropTex },
    new Uint8Array([128, (q16 >> 8) & 255, q16 & 255, 255]),
    { bytesPerRow: 4 },
    [1, 1, 1],
  );
  const outBuf = dev.createBuffer({
    size: 16,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
  });
  const readBuf = dev.createBuffer({
    size: 16,
    usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
  });
  const mod = dev.createShaderModule({
    code: `
      @group(0) @binding(0) var t_scene_backdrop: texture_2d<f32>;
      @group(0) @binding(1) var<storage, read_write> out_vals: array<f32, 3>;
      fn eval_vsm_contact(enable_contact: bool) -> f32 {
        let px = vec2<i32>(0, 0);
        var atten = 1.0;
        var contact_applied = false;
        let dims = vec2<i32>(textureDimensions(t_scene_backdrop, 0));
        let projection = textureLoad(t_scene_backdrop, clamp(px, vec2<i32>(0), dims - vec2<i32>(1)), 0);
        let projected_visibility = dot(round(projection.gb * 255.0), vec2<f32>(256.0, 1.0)) / 65535.0;
        atten = mix(1.0, projected_visibility, 1.0);
        if (!contact_applied) {
          contact_applied = true;
          if (enable_contact) {
            atten = atten * textureLoad(t_scene_backdrop, px, 0).r;
          }
        }
        return atten;
      }
      @compute @workgroup_size(1)
      fn main() {
        out_vals[0] = eval_vsm_contact(false);
        out_vals[1] = eval_vsm_contact(true);
        out_vals[2] = eval_vsm_contact(true) * textureLoad(t_scene_backdrop, vec2<i32>(0, 0), 0).r;
      }
    `,
  });
  const pipe = dev.createComputePipeline({
    layout: 'auto',
    compute: { module: mod, entryPoint: 'main' },
  });
  const bg = dev.createBindGroup({
    layout: pipe.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: backdropTex.createView() },
      { binding: 1, resource: { buffer: outBuf } },
    ],
  });
  const enc = dev.createCommandEncoder();
  const cp = enc.beginComputePass();
  cp.setPipeline(pipe);
  cp.setBindGroup(0, bg);
  cp.dispatchWorkgroups(1);
  cp.end();
  enc.copyBufferToBuffer(outBuf, 0, readBuf, 0, 16);
  dev.queue.submit([enc.finish()]);
  await readBuf.mapAsync(GPUMapMode.READ);
  const vals = new Float32Array(readBuf.getMappedRange().slice(0));
  readBuf.unmap();
  backdropTex.destroy();
  outBuf.destroy();
  readBuf.destroy();
  return {
    c: 128 / 255,
    v: 0.8,
    out0x: vals[0] ?? 0,
    out1x: vals[1] ?? 0,
    out2x: vals[2] ?? 0,
  };
}

function inspectTapePasses(bytes: Uint8Array) {
  const decoded = decodeTape(bytes).unwrap();
  const model = buildFrameModel(decoded);
  const summary = summarizeFrame(model);
  return {
    commandCount: summary.commandCount,
    passCount: summary.passes.length,
    workCount: model.works.length,
    passLabels: summary.passes.map((p) => p.label ?? ''),
  };
}

function buildRegularScene(width: number, height: number) {
  const assets = new AssetRegistry();
  const world = new World({ assets });
  const floorMesh = assets.create(createBoxGeometry(10, 0.4, 10).unwrap()).unwrap();
  const pillarMesh = assets.create(createBoxGeometry(0.45, 3.8, 0.45).unwrap()).unwrap();
  const barMesh = assets.create(createBoxGeometry(4.2, 0.35, 0.35).unwrap()).unwrap();
  const editCubeMesh = assets.create(createBoxGeometry(0.85, 1.3, 0.85).unwrap()).unwrap();
  const stoneMat = assets
    .create(
      Materials.standard({
        baseColor: [0.82, 0.81, 0.78, 1],
        roughness: 0.85,
        metallic: 0.05,
      }),
    )
    .unwrap();

  const spawnBox = (mesh: typeof floorMesh, pos: readonly [number, number, number], cast = true) =>
    world
      .spawn(
        { component: Transform, data: { pos: Float32Array.from(pos) } },
        { component: MeshFilter, data: { assetHandle: mesh } },
        { component: MeshRenderer, data: { materials: [stoneMat] } },
        { component: ShadowParticipation, data: { cast, receive: true } },
        { component: Visibility, data: { state: VisibilityStateValue.visible } },
      )
      .unwrap();

  const floorEntity = spawnBox(floorMesh, [0, -0.2, -2.5], false);
  spawnBox(pillarMesh, [-1.2, 1.9, -2.2]);
  spawnBox(pillarMesh, [1.1, 1.9, -2.6]);
  const moverBar = spawnBox(barMesh, [0, 2.4, -2.4]);
  const offscreenBar = spawnBox(barMesh, [4.2, 2.0, 2.6]);
  const leftEditCube = spawnBox(editCubeMesh, [-18.0, 0.8, -18.0]);
  const rightEditCube = spawnBox(editCubeMesh, [18.0, 0.8, -18.0]);

  const sunEntity = world
    .spawn({
      component: DirectionalLight,
      data: {
        direction: sunDirectionAtDeg(0),
        color: Float32Array.of(1.0, 0.98, 0.95),
        intensity: 3.4,
        castShadow: true,
        cascadeCount: 3,
        mapSize: 1024,
        shadowDistance: 48,
        shadowFilter: DirectionalShadowFilterValue.pcf3,
      },
    })
    .unwrap();

  const eye = [0, 4.6, 3.4] as const;
  const camEntity = world
    .spawn(
      {
        component: Transform,
        data: { pos: Float32Array.from(eye), quat: lookAtQuat(eye, [0, 0.0, -3.2]) },
      },
      {
        component: Camera,
        data: perspective({
          fov: Math.PI / 3.4,
          near: 0.2,
          far: 120,
          aspect: width / height,
        }),
      },
    )
    .unwrap();
  propagateTransforms(world);

  return {
    world,
    sunEntity,
    camEntity,
    floorEntity,
    moverBar,
    offscreenBar,
    leftEditCube,
    rightEditCube,
    setSunVector(
      dir: readonly [number, number, number],
      intensity = 3.4,
      color: readonly [number, number, number] = [1, 0.98, 0.95],
    ) {
      world
        .set(sunEntity, DirectionalLight, {
          direction: Float32Array.from(dir),
          color: Float32Array.from(color),
          intensity,
          castShadow: true,
          cascadeCount: 3,
          mapSize: 1024,
          shadowDistance: 48,
          shadowFilter: DirectionalShadowFilterValue.pcf3,
        })
        .unwrap();
    },
    setSun(
      deg: number,
      intensity = 3.4,
      color: readonly [number, number, number] = [1, 0.98, 0.95],
    ) {
      world
        .set(sunEntity, DirectionalLight, {
          direction: sunDirectionAtDeg(deg),
          color: Float32Array.from(color),
          intensity,
          castShadow: true,
          cascadeCount: 3,
          mapSize: 1024,
          shadowDistance: 48,
          shadowFilter: DirectionalShadowFilterValue.pcf3,
        })
        .unwrap();
    },
  };
}

describe.skipIf(SKIP_DAWN)('VSM Directional Cache Key Strictness & R0-02/R0-03 [Dawn]', () => {
  it('eliminates 0.02 deg stale hits, enforces R0-03 abort rollback + pool tail ownership, and captures RHI Debug tapes', async () => {
    const width = 320;
    const height = 240;
    let recorder: RecorderAttachment | undefined;
    let injectPostRecordSubmitFault = false;
    const { kernel, native } = await createOwnedHeadlessKernelWithDevice({
      submitFault: () => {
        if (!injectPostRecordSubmitFault) return undefined;
        injectPostRecordSubmitFault = false;
        return {
          code: 'injected-post-record-submit-failure',
          hint: 'R1-03 post-record submitFrame failure before GPU queue submission',
        };
      },
      async deviceCreated(device) {
        recorder = (await attachGpuDeviceRecorder(device)).unwrap();
      },
    });
    const host = KernelRenderHost.create(kernel, {
      renderPlugins: [standard3dBrowserPlugin()],
      headless: true,
      outputFormat: 'rgba8unorm',
      shadowMapSize: 1024,
    }).unwrap();
    const refKernel = await createOwnedHeadlessKernelWithDevice();
    const refHost = KernelRenderHost.create(refKernel.kernel, {
      renderPlugins: [standard3dBrowserPlugin()],
      headless: true,
      outputFormat: 'rgba8unorm',
      shadowMapSize: 1024,
    }).unwrap();

    const vsmOpts = {
      enabled: true,
      firstLevelExtent: 32,
      maxPhysicalPages: 1024,
      maxRasterWindows: 128,
    } as const;

    try {
      const scene = buildRegularScene(width, height);
      const refScene = buildRegularScene(width, height);
      refScene.setSun(0.02);

      let nextTicket = 1;
      const renderLive = async (
        vsm: boolean | typeof vsmOpts | undefined,
        t: number,
        tapeName?: string,
      ) => {
        propagateTransforms(scene.world);
        await native.queue.onSubmittedWorkDone();
        const pending = tapeName && recorder ? recorder.captureFrame() : undefined;
        if (pending && recorder) (await recorder.frameBoundary()).unwrap();
        const ticket = nextTicket++;
        host
          .renderWorld(scene.world, {
            width,
            height,
            elapsedSeconds: t,
            deltaSeconds: 0.016,
            renderPath: 'deferred',
            virtualShadowMap: vsm,
            readbackTicketId: ticket,
          })
          .unwrap();
        const rb = (await host.readbackTicket(ticket)).unwrap();
        await native.queue.onSubmittedWorkDone();
        let tapeSummary: ReturnType<typeof inspectTapePasses> | undefined;
        if (pending && recorder && tapeName) {
          (await recorder.frameBoundary()).unwrap();
          const tapeBytes = (await pending).unwrap().bytes;
          writeArtifact(tapeName, tapeBytes);
          tapeSummary = inspectTapePasses(tapeBytes);
        }
        const diag = host.getVirtualShadowMapDiagnostics();
        const isVsmOn = vsm !== undefined && vsm !== false;
        const gpu = isVsmOn ? await host.readVirtualShadowMapTelemetry() : undefined;
        const own = isVsmOn ? await host.readVirtualShadowMapOwnership() : undefined;
        const passes = [...host.renderer.getExecutedPassNames()];
        return { pixels: new Uint8Array(rb.pixels), diag, gpu, own, passes, tapeSummary };
      };

      // Fresh cold-start reference at +0.02 deg
      propagateTransforms(refScene.world);
      refHost
        .renderWorld(refScene.world, {
          width,
          height,
          elapsedSeconds: 0.016,
          deltaSeconds: 0.016,
          renderPath: 'deferred',
          virtualShadowMap: vsmOpts,
          readbackTicketId: 1,
        })
        .unwrap();
      const freshRefPixels = new Uint8Array((await refHost.readbackTicket(1)).unwrap().pixels);
      const freshRefGpu = await refHost.readVirtualShadowMapTelemetry();
      writeArtifact('after-p0-fresh-ref-002deg.png', encodePng(width, height, freshRefPixels));

      // 1. Cold start A (0 deg) -> single 0.02 deg turn B (+0.02 deg) with .rhitape capture
      const f1A = await renderLive(vsmOpts, 0.016);
      writeArtifact('after-p0-f1-A-0deg.png', encodePng(width, height, f1A.pixels));
      expect(f1A.diag?.invalidationReasons).toEqual(['cold-start']);
      expect(f1A.diag?.submissionState).toBe('committed');
      expect(f1A.gpu?.hitPages).toBe(0);
      expect(f1A.own?.oldProjectionValidHits).toBe(0);
      expect(f1A.own?.bidirectionalOwnershipErrors).toBe(0);

      scene.setSun(0.02);
      const f2B = await renderLive(vsmOpts, 0.032, 'after-p0-turn-002deg.rhitape');
      writeArtifact('after-p0-f2-B-002deg.png', encodePng(width, height, f2B.pixels));
      const vsFresh002 = diffPixelsStats(f2B.pixels, freshRefPixels);
      expect(f2B.diag?.invalidationReasons).toEqual(['light-direction-changed']);
      expect(f2B.diag?.resetReason).toBe('light-direction-changed');
      expect(f2B.diag?.projectionGeneration).toBe(2);
      expect(f2B.gpu?.hitPages).toBe(0);
      expect(f2B.gpu?.allocatedPages).toBe(f2B.gpu?.requestedPages);
      expect(f2B.own?.oldProjectionValidHits).toBe(0);
      expect(f2B.own?.staleGenerationOccupiedSlots).toBe(0);
      expect(f2B.own?.bidirectionalOwnershipErrors).toBe(0);
      expect(vsFresh002.diffPixels).toBe(0);
      expect(f2B.tapeSummary?.passLabels).toContain('vsm-directional-projection');
      expect(f2B.tapeSummary?.passLabels.some((l) => l.includes('shadow-csm'))).toBe(false);

      // 2. Continuous 0.02 deg turns -> stop steady frame (.rhitape) -> A -> B -> A
      const continuousSteps = [];
      for (let s = 2; s <= 6; s++) {
        scene.setSun(s * 0.02);
        const stepRes = await renderLive(vsmOpts, 0.032 + s * 0.016);
        expect(stepRes.diag?.invalidationReasons).toContain('light-direction-changed');
        expect(stepRes.gpu?.hitPages).toBe(0);
        expect(stepRes.own?.oldProjectionValidHits).toBe(0);
        continuousSteps.push({
          deg: Number((s * 0.02).toFixed(3)),
          gen: stepRes.diag?.projectionGeneration,
          requestedPages: stepRes.gpu?.requestedPages,
          hitPages: stepRes.gpu?.hitPages,
          allocatedPages: stepRes.gpu?.allocatedPages,
        });
      }
      const fStopRebuild = await renderLive(vsmOpts, 0.156);
      expect(fStopRebuild.diag?.invalidationReasons).toEqual(['uncached-stop-rebuild']);
      expect(fStopRebuild.gpu?.hitPages).toBe(0);
      const fStopped = await renderLive(vsmOpts, 0.16, 'after-p0-steady-stop.rhitape');
      expect(fStopped.diag?.invalidationReasons).toEqual([]);
      expect(fStopped.gpu?.hitPages).toBe(fStopped.gpu?.requestedPages);
      expect(fStopped.gpu?.allocatedPages).toBe(0);
      expect(fStopped.gpu?.dirtySlotsCleared).toBe(0);
      expect(fStopped.own?.bidirectionalOwnershipErrors).toBe(0);

      // Return to A (0 deg): must NOT resurrect stale A
      scene.setSun(0);
      const fReturnA = await renderLive(vsmOpts, 0.176);
      expect(fReturnA.diag?.invalidationReasons).toEqual(['light-direction-changed']);
      expect(fReturnA.gpu?.hitPages).toBe(0);
      expect(fReturnA.own?.oldProjectionValidHits).toBe(0);

      // 3. Settle static cache after returning to A, then same direction + intensity/color change -> 0 direction invalidation
      const fReturnASettle = await renderLive(vsmOpts, 0.184);
      expect(fReturnASettle.diag?.invalidationReasons).toEqual(['uncached-stop-rebuild']);
      scene.setSun(0, 4.2, [0.95, 0.97, 1.0]);
      const fIntensityOnly = await renderLive(vsmOpts, 0.192);
      expect(fIntensityOnly.diag?.invalidationReasons).toEqual([]);
      expect(fIntensityOnly.gpu?.hitPages).toBe(fIntensityOnly.gpu?.requestedPages);

      const stepped3Frames = [];
      for (let f = 0; f < 6; f++) {
        const deg = f < 3 ? 0 : 0.05;
        scene.setSun(deg);
        const r = await renderLive(vsmOpts, 0.21 + f * 0.016);
        stepped3Frames.push({
          frame: f,
          deg,
          reasons: r.diag?.invalidationReasons ?? [],
          hitPages: r.gpu?.hitPages ?? 0,
        });
      }
      expect(stepped3Frames[0]?.reasons).toEqual([]);
      expect(stepped3Frames[3]?.reasons).toEqual(['light-direction-changed']);
      expect(stepped3Frames[3]?.hitPages).toBe(0);
      expect(stepped3Frames[4]?.reasons).toEqual(['uncached-stop-rebuild']);
      expect(stepped3Frames[4]?.hitPages).toBe(0);
      expect(stepped3Frames[5]?.reasons).toEqual([]);
      expect(stepped3Frames[5]?.hitPages).toBeGreaterThan(0);

      // 3b. R1-01 live renderer path: collinear uniform scale [1,-1,1] -> [3,-3,3] -> [1,-1,1] never resets
      scene.setSunVector([1, -1, 1]);
      await renderLive(vsmOpts, 0.304); // turn from 0.05 deg -> [1, -1, 1]
      const r1Scale1 = await renderLive(vsmOpts, 0.306); // stop-rebuild settle at [1, -1, 1]
      const scaleGen = r1Scale1.diag?.projectionGeneration;
      scene.setSunVector([3, -3, 3]);
      const r1Scale3 = await renderLive(vsmOpts, 0.31);
      scene.setSunVector([1, -1, 1]);
      const r1ScaleBack1 = await renderLive(vsmOpts, 0.314);
      expect(r1Scale3.diag?.projectionGeneration).toBe(scaleGen);
      expect(r1ScaleBack1.diag?.projectionGeneration).toBe(scaleGen);
      expect(r1Scale3.diag?.invalidationReasons).toEqual([]);
      expect(r1ScaleBack1.diag?.invalidationReasons).toEqual([]);
      expect(r1Scale3.gpu?.hitPages).toBe(r1Scale3.gpu?.requestedPages);
      expect(r1ScaleBack1.gpu?.hitPages).toBe(r1ScaleBack1.gpu?.requestedPages);
      expect(diffPixelsStats(r1Scale1.pixels, r1Scale3.pixels).maxAbsDiff).toBeLessThanOrEqual(
        1 / 255 + 1e-6,
      );
      expect(diffPixelsStats(r1Scale1.pixels, r1ScaleBack1.pixels).diffPixels).toBe(0);

      // Settle back at 0.05 deg as clean base A before R0-03 / R1-03 transactional tests
      scene.setSun(0.05);
      await renderLive(vsmOpts, 0.318);

      // 4a. Pre-record beginFrame rejection (explicitly labeled as pre-record early-return)
      const origBeginFrame = kernel.beginFrame.bind(kernel);
      let injectBeginFrameReject = false;
      kernel.beginFrame = ((...args: Parameters<typeof origBeginFrame>) => {
        if (injectBeginFrameReject) {
          injectBeginFrameReject = false;
          return {
            ok: false as const,
            error: {
              kind: 'kernel-backend-failed' as const,
              operation: 'injectedPreRecordBeginFrameReject',
              expected: 'ok',
              actual: 'aborted',
            },
          };
        }
        return origBeginFrame(...args);
      }) as typeof kernel.beginFrame;

      scene.world
        .set(scene.moverBar, Transform, { pos: Float32Array.of(0.35, 2.4, -2.4) })
        .unwrap();
      propagateTransforms(scene.world);
      scene.setSun(0.07);
      injectBeginFrameReject = true;
      const preRecRejected = host.renderWorld(scene.world, {
        width,
        height,
        elapsedSeconds: 0.32,
        renderPath: 'deferred',
        virtualShadowMap: vsmOpts,
      });
      expect(preRecRejected.ok).toBe(false);
      expect(host.getVirtualShadowMapDiagnostics()?.submissionState).toBe('discarded');
      scene.world.set(scene.moverBar, Transform, { pos: Float32Array.of(0.0, 2.4, -2.4) }).unwrap();
      scene.setSun(0.05);
      await renderLive(vsmOpts, 0.326);

      // 4b. R1-03 post-record kernel.submitFrame failure (after graph.record encoded commands!)
      // with two mutually disjoint dirty shadow regions (leftEditCube vs rightEditCube) compared pixel-for-pixel against cold-start reference
      const origSubmitFrame = kernel.submitFrame.bind(kernel);
      const postRecordSubmitWordCounts: number[] = [];
      kernel.submitFrame = ((rec: Parameters<typeof origSubmitFrame>[0]) => {
        if (injectPostRecordSubmitFault) {
          postRecordSubmitWordCounts.push(rec.commandSlice.length);
        }
        return origSubmitFrame(rec);
      }) as typeof kernel.submitFrame;

      const renderFreshColdRegularRef = async (cfg: {
        readonly deg: number;
        readonly leftPos: readonly [number, number, number];
        readonly rightPos: readonly [number, number, number];
      }) => {
        const freshK = await createOwnedHeadlessKernelWithDevice();
        const freshH = KernelRenderHost.create(freshK.kernel, {
          renderPlugins: [standard3dBrowserPlugin()],
          headless: true,
          outputFormat: 'rgba8unorm',
          shadowMapSize: 1024,
        }).unwrap();
        try {
          const freshS = buildRegularScene(width, height);
          freshS.setSun(cfg.deg);
          freshS.world
            .set(freshS.leftEditCube, Transform, { pos: Float32Array.from(cfg.leftPos) })
            .unwrap();
          freshS.world
            .set(freshS.rightEditCube, Transform, { pos: Float32Array.from(cfg.rightPos) })
            .unwrap();
          propagateTransforms(freshS.world);
          freshH
            .renderWorld(freshS.world, {
              width,
              height,
              elapsedSeconds: 0.016,
              deltaSeconds: 0.016,
              renderPath: 'deferred',
              virtualShadowMap: vsmOpts,
              readbackTicketId: 1,
            })
            .unwrap();
          const px = new Uint8Array((await freshH.readbackTicket(1)).unwrap().pixels);
          await freshK.native.queue.onSubmittedWorkDone();
          return px;
        } finally {
          freshH.dispose();
          freshK.kernel.dispose();
          freshK.native.destroy();
        }
      };

      const baseBeforePostFail = host.getVirtualShadowMapDiagnostics();
      const baseSerial = baseBeforePostFail?.committedSubmissionSerial ?? 0;
      const baseGen = baseBeforePostFail?.committedProjectionGeneration ?? 0;
      const baseDir = baseBeforePostFail?.committedLightDirection;

      // Sequence 1 (post-record submitFrame failure): A(0.05) ok -> edit1 (LEFT [-2.2, 0.7, -1.8]) -> B(0.07) submitFrame fails -> edit2 (RIGHT [+2.2, 0.7, -1.8]) -> A(0.05) ok
      const leftPos1 = [-2.2, 0.7, -1.8] as const;
      const rightPos1 = [2.2, 0.7, -1.8] as const;
      const parkedLeft = [-18.0, 0.8, -18.0] as const;
      const parkedRight = [18.0, 0.8, -18.0] as const;

      scene.world.set(scene.leftEditCube, Transform, { pos: Float32Array.from(leftPos1) }).unwrap();
      propagateTransforms(scene.world);
      scene.setSun(0.07);
      injectPostRecordSubmitFault = true;
      const postSubmitFail1 = host.renderWorld(scene.world, {
        width,
        height,
        elapsedSeconds: 0.332,
        renderPath: 'deferred',
        virtualShadowMap: vsmOpts,
      });
      expect(postSubmitFail1.ok).toBe(false);
      expect(postRecordSubmitWordCounts[0]).toBeGreaterThan(0);
      const afterAbortDiag1 = host.getVirtualShadowMapDiagnostics();
      expect(afterAbortDiag1?.submissionState).toBe('discarded');
      expect(afterAbortDiag1?.committedSubmissionSerial).toBe(baseSerial);
      expect(afterAbortDiag1?.committedProjectionGeneration).toBe(baseGen);
      expect(afterAbortDiag1?.committedLightDirection).toEqual(baseDir);
      const ownAfterAbort1 = await host.readVirtualShadowMapOwnership();
      expect(ownAfterAbort1?.committedSubmissionSerial).toBe(baseSerial);
      expect(ownAfterAbort1?.projectionGeneration).toBe(baseGen);
      expect(ownAfterAbort1?.bidirectionalOwnershipErrors).toBe(0);

      // edit2 on strictly disjoint RIGHT projection region, then resume A(0.05)
      scene.world
        .set(scene.rightEditCube, Transform, { pos: Float32Array.from(rightPos1) })
        .unwrap();
      scene.setSun(0.05);
      const r03Seq1 = await renderLive(vsmOpts, 0.344);
      expect(r03Seq1.diag?.invalidationReasons).toEqual(['bounds-update']);
      expect(r03Seq1.diag?.committedSubmissionSerial).toBe(baseSerial + 1);
      expect(r03Seq1.diag?.committedProjectionGeneration).toBe(baseGen);
      expect(r03Seq1.gpu?.hitPages).toBeGreaterThan(0);
      expect(r03Seq1.gpu?.invalidatedRedrawPages).toBeGreaterThan(0);
      expect(r03Seq1.own?.staleProjectionMappedPages).toBe(0);
      expect(r03Seq1.own?.oldProjectionValidHits).toBe(0);
      expect(r03Seq1.own?.bidirectionalOwnershipErrors).toBe(0);

      const coldBothSeq1 = await renderFreshColdRegularRef({
        deg: 0.05,
        leftPos: leftPos1,
        rightPos: rightPos1,
      });
      const coldMissingEdit1 = await renderFreshColdRegularRef({
        deg: 0.05,
        leftPos: parkedLeft,
        rightPos: rightPos1,
      });
      const coldMissingEdit2 = await renderFreshColdRegularRef({
        deg: 0.05,
        leftPos: leftPos1,
        rightPos: parkedRight,
      });
      writeArtifact('after-r103-seq1-resumed-A.png', encodePng(width, height, r03Seq1.pixels));
      writeArtifact('after-r103-seq1-cold-ref-A.png', encodePng(width, height, coldBothSeq1));
      const seq1VsCold = diffPixelsStats(r03Seq1.pixels, coldBothSeq1);
      const seq1VsNoEdit1 = diffPixelsStats(r03Seq1.pixels, coldMissingEdit1);
      const seq1VsNoEdit2 = diffPixelsStats(r03Seq1.pixels, coldMissingEdit2);
      expect(seq1VsCold.diffPixels).toBe(0);
      expect(seq1VsNoEdit1.diffPixels).toBeGreaterThan(80);
      expect(seq1VsNoEdit2.diffPixels).toBeGreaterThan(80);

      // Sequence 2 (post-record submitFrame failure): A(0.05) ok -> edit1 (LEFT [-1.9, 0.7, -3.1]) -> B(0.07) submitFrame fails -> edit2 (RIGHT [+1.9, 0.7, -3.1]) -> B(0.07) ok
      const leftPos2 = [-1.9, 0.7, -3.1] as const;
      const rightPos2 = [1.9, 0.7, -3.1] as const;
      scene.world.set(scene.leftEditCube, Transform, { pos: Float32Array.from(leftPos2) }).unwrap();
      propagateTransforms(scene.world);
      scene.setSun(0.07);
      injectPostRecordSubmitFault = true;
      const postSubmitFail2 = host.renderWorld(scene.world, {
        width,
        height,
        elapsedSeconds: 0.356,
        renderPath: 'deferred',
        virtualShadowMap: vsmOpts,
      });
      expect(postSubmitFail2.ok).toBe(false);
      expect(postRecordSubmitWordCounts[1]).toBeGreaterThan(0);
      expect(host.getVirtualShadowMapDiagnostics()?.submissionState).toBe('discarded');
      expect(host.getVirtualShadowMapDiagnostics()?.committedSubmissionSerial).toBe(baseSerial + 1);

      scene.world
        .set(scene.rightEditCube, Transform, { pos: Float32Array.from(rightPos2) })
        .unwrap();
      const r03Seq2 = await renderLive(vsmOpts, 0.368);
      expect(r03Seq2.diag?.invalidationReasons).toContain('light-direction-changed');
      expect(r03Seq2.gpu?.hitPages).toBe(0);
      expect(r03Seq2.own?.staleProjectionMappedPages).toBe(0);
      expect(r03Seq2.own?.oldProjectionValidHits).toBe(0);
      expect(r03Seq2.own?.bidirectionalOwnershipErrors).toBe(0);

      const coldBothSeq2B = await renderFreshColdRegularRef({
        deg: 0.07,
        leftPos: leftPos2,
        rightPos: rightPos2,
      });
      writeArtifact('after-r103-seq2-resumed-B.png', encodePng(width, height, r03Seq2.pixels));
      writeArtifact('after-r103-seq2-cold-ref-B.png', encodePng(width, height, coldBothSeq2B));
      const seq2VsColdB = diffPixelsStats(r03Seq2.pixels, coldBothSeq2B);
      expect(seq2VsColdB.diffPixels).toBe(0);
      const r03Seq2Settle = await renderLive(vsmOpts, 0.376);
      expect(r03Seq2Settle.diag?.invalidationReasons).toEqual(['uncached-stop-rebuild']);

      // 5. Camera pan overlap hit, off-screen caster removal, and Large -> Small -> Large request set
      const panEye = [0.8, 4.6, 3.4] as const;
      scene.world
        .set(scene.camEntity, Transform, {
          pos: Float32Array.from(panEye),
          quat: lookAtQuat(panEye, [0.8, 0.0, -3.2]),
        })
        .unwrap();
      const fPan = await renderLive(vsmOpts, 0.384);
      expect(fPan.diag?.invalidationReasons).not.toContain('light-direction-changed');
      expect(fPan.gpu?.hitPages).toBeGreaterThan(0);

      scene.world.despawn(scene.offscreenBar).unwrap();
      const fDespawn = await renderLive(vsmOpts, 0.4);
      expect(fDespawn.own?.bidirectionalOwnershipErrors).toBe(0);

      // Large -> Small (hide floor + turn 0.02 deg so tail slots must vacate!) -> Large (show floor)
      scene.world
        .set(scene.floorEntity, Visibility, { state: VisibilityStateValue.hidden })
        .unwrap();
      scene.setSun(0.09);
      const fSmall = await renderLive(vsmOpts, 0.416);
      expect(fSmall.gpu?.requestedPages).toBeLessThan(f2B.gpu?.requestedPages ?? 0);
      expect(fSmall.own?.staleGenerationOccupiedSlots).toBe(0);
      expect(fSmall.own?.bidirectionalOwnershipErrors).toBe(0);

      scene.world
        .set(scene.floorEntity, Visibility, { state: VisibilityStateValue.visible })
        .unwrap();
      const fLargeAgain = await renderLive(vsmOpts, 0.432);
      expect(fLargeAgain.own?.staleGenerationOccupiedSlots).toBe(0);
      expect(fLargeAgain.own?.oldProjectionValidHits).toBe(0);
      expect(fLargeAgain.own?.bidirectionalOwnershipErrors).toBe(0);

      // 6. Disable VSM -> CSM frame (.rhitape): 0 VSM passes, 0 active VSM bytes
      const fCsmOff = await renderLive(false, 0.448, 'after-p0-vsm-disabled-csm.rhitape');
      expect(fCsmOff.diag).toBeUndefined();
      expect(fCsmOff.passes.some((p) => p.startsWith('vsm-'))).toBe(false);
      expect(fCsmOff.passes.some((p) => p.startsWith('standard-shadow-csm-'))).toBe(true);
      expect(fCsmOff.tapeSummary?.passLabels.some((l) => l.startsWith('vsm-'))).toBe(false);

      writeArtifact(
        'after-p0-regular-summary.json',
        JSON.stringify(
          {
            f1A: { diag: f1A.diag, gpu: f1A.gpu, own: f1A.own },
            f2B_002deg: { diag: f2B.diag, gpu: f2B.gpu, own: f2B.own, tape: f2B.tapeSummary },
            freshRef002deg: { gpu: freshRefGpu },
            vsFresh002,
            continuousSteps,
            fStopped: {
              diag: fStopped.diag,
              gpu: fStopped.gpu,
              own: fStopped.own,
              tape: fStopped.tapeSummary,
            },
            fReturnA: { diag: fReturnA.diag, gpu: fReturnA.gpu, own: fReturnA.own },
            fIntensityOnly: { diag: fIntensityOnly.diag, gpu: fIntensityOnly.gpu },
            stepped3Frames,
            r101CollinearScale: {
              generations: [
                r1Scale1.diag?.projectionGeneration,
                r1Scale3.diag?.projectionGeneration,
                r1ScaleBack1.diag?.projectionGeneration,
              ],
              hitPages: [
                r1Scale1.gpu?.hitPages,
                r1Scale3.gpu?.hitPages,
                r1ScaleBack1.gpu?.hitPages,
              ],
            },
            r103PostRecordSubmitFailure: {
              postRecordSubmitWordCounts,
              seq1VsCold,
              seq1VsNoEdit1,
              seq1VsNoEdit2,
              seq2VsColdB,
            },
            r03Seq1: { diag: r03Seq1.diag, gpu: r03Seq1.gpu, own: r03Seq1.own },
            r03Seq2: { diag: r03Seq2.diag, gpu: r03Seq2.gpu, own: r03Seq2.own },
            fPan: { diag: fPan.diag, gpu: fPan.gpu },
            fSmall: { gpu: fSmall.gpu, own: fSmall.own },
            fLargeAgain: { gpu: fLargeAgain.gpu, own: fLargeAgain.own },
            fCsmOff: { passes: fCsmOff.passes, tape: fCsmOff.tapeSummary },
          },
          null,
          2,
        ),
      );
    } finally {
      recorder?.dispose();
      host.dispose();
      kernel.dispose();
      native.destroy();
      refHost.dispose();
      refKernel.kernel.dispose();
      refKernel.native.destroy();
    }
  }, 120_000);

  it('verifies independent Cluster LOD VSM (without Visibility Buffer) and R0-02 same-renderer mode/contactShadows transitions', async () => {
    const width = 160;
    const height = 120;
    let recorder: RecorderAttachment | undefined;
    const { kernel, native } = await createOwnedHeadlessKernelWithDevice({
      async deviceCreated(device) {
        recorder = (await attachGpuDeviceRecorder(device)).unwrap();
      },
    });
    const host = KernelRenderHost.create(kernel, {
      renderPlugins: [standard3dBrowserPlugin()],
      headless: true,
      outputFormat: 'rgba8unorm',
      shadowMapSize: 1024,
    }).unwrap();

    try {
      const assets = new AssetRegistry();
      const world = new World({ assets });
      const floorMesh = assets.create(createBoxGeometry(10, 0.4, 10).unwrap()).unwrap();
      const rawBridge = createCurvedIrregularBridgeMesh({
        spanSegments: 64,
        crossSegments: 12,
      });
      const builtBridge = buildClusterLod(rawBridge, {
        targetClusterTriangles: 32,
        maxClusterTriangles: 64,
      }).unwrap();
      const clusterMesh = assets
        .create({ ...rawBridge, clusterLod: builtBridge.bytes } satisfies MeshAsset)
        .unwrap();
      const mat = assets
        .create(
          Materials.standard({
            baseColor: [0.8, 0.79, 0.76, 1],
            roughness: 0.8,
            metallic: 0.05,
            doubleSided: true,
          }),
        )
        .unwrap();

      world
        .spawn(
          { component: Transform, data: { pos: Float32Array.of(0, -0.2, 0) } },
          { component: MeshFilter, data: { assetHandle: floorMesh } },
          { component: MeshRenderer, data: { materials: [mat] } },
          { component: ShadowParticipation, data: { cast: false, receive: true } },
          { component: Visibility, data: { state: VisibilityStateValue.visible } },
        )
        .unwrap();

      world
        .spawn(
          { component: Transform, data: { pos: Float32Array.of(0, 1.8, -2.4) } },
          { component: MeshFilter, data: { assetHandle: clusterMesh } },
          { component: MeshRenderer, data: { materials: [mat] } },
          { component: ShadowParticipation, data: { cast: true, receive: true } },
          { component: Visibility, data: { state: VisibilityStateValue.visible } },
        )
        .unwrap();

      // Near-surface contact occluder ridge resting directly on sunlit floor (cast: false so VSM
      // projected visibility .gb behind it remains 1.0 sunlit, while GBuffer depth produces a real
      // non-trivial screen-space contact shadow attenuation in standard-contact-mask .r).
      const contactRidgeMesh = assets.create(createBoxGeometry(2.8, 0.42, 0.24).unwrap()).unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: Float32Array.of(0, 0.21, 0.65) } },
          { component: MeshFilter, data: { assetHandle: contactRidgeMesh } },
          { component: MeshRenderer, data: { materials: [mat] } },
          { component: ShadowParticipation, data: { cast: false, receive: true } },
          { component: Visibility, data: { state: VisibilityStateValue.visible } },
        )
        .unwrap();

      const sun = world
        .spawn({
          component: DirectionalLight,
          data: {
            direction: sunDirectionAtDeg(0),
            color: Float32Array.of(1, 0.98, 0.95),
            intensity: 3.4,
            castShadow: true,
            cascadeCount: 3,
            mapSize: 1024,
            shadowDistance: 48,
            shadowFilter: DirectionalShadowFilterValue.pcf3,
            contactShadowLength: 1.05,
          },
        })
        .unwrap();

      const eye = [0, 4.8, 6.2] as const;
      world
        .spawn(
          {
            component: Transform,
            data: { pos: Float32Array.from(eye), quat: lookAtQuat(eye, [0, 0.6, -1.6]) },
          },
          {
            component: Camera,
            data: perspective({
              fov: Math.PI / 3.2,
              near: 0.2,
              far: 120,
              aspect: width / height,
            }),
          },
        )
        .unwrap();
      propagateTransforms(world);

      const vsmOpts = {
        enabled: true,
        firstLevelExtent: 48,
        maxPhysicalPages: 1024,
        maxRasterWindows: 64,
      } as const;

      let ticketSeq = 1;
      const renderClusterFrame = async (opts: {
        readonly t: number;
        readonly vsm?: boolean | typeof vsmOpts;
        readonly hwrt?: boolean;
        readonly contact?: boolean;
        readonly visibilityBuffer?: boolean;
        readonly tapeName?: string;
      }) => {
        propagateTransforms(world);
        await native.queue.onSubmittedWorkDone();
        const pending = opts.tapeName && recorder ? recorder.captureFrame() : undefined;
        if (pending && recorder) (await recorder.frameBoundary()).unwrap();
        const tk = ticketSeq++;
        host
          .renderWorld(world, {
            width,
            height,
            elapsedSeconds: opts.t,
            deltaSeconds: 0.016,
            renderPath: 'deferred',
            clusterLod: { enabled: true },
            visibilityBuffer: opts.visibilityBuffer ?? false,
            virtualShadowMap: opts.vsm,
            contactShadows: opts.contact ?? false,
            ...(opts.hwrt !== undefined ? { hwrtDirectionalShadow: opts.hwrt } : {}),
            readbackTicketId: tk,
          })
          .unwrap();
        const px = new Uint8Array((await host.readbackTicket(tk)).unwrap().pixels);
        await native.queue.onSubmittedWorkDone();
        let tape: ReturnType<typeof inspectTapePasses> | undefined;
        let tapeBytes: Uint8Array | undefined;
        if (pending && recorder && opts.tapeName) {
          (await recorder.frameBoundary()).unwrap();
          tapeBytes = (await pending).unwrap().bytes;
          writeArtifact(opts.tapeName, tapeBytes);
          tape = inspectTapePasses(tapeBytes);
        }
        const vsmOn = opts.vsm !== undefined && opts.vsm !== false;
        const diag = host.getVirtualShadowMapDiagnostics();
        const gpu = vsmOn ? await host.readVirtualShadowMapTelemetry() : undefined;
        const own = vsmOn ? await host.readVirtualShadowMapOwnership() : undefined;
        const passes = [...host.renderer.getExecutedPassNames()];
        return { px, diag, gpu, own, passes, tape, tapeBytes, luma: meanLuma(px) };
      };

      // Independent Cluster LOD (clusterLod enabled, visibilityBuffer NOT enabled)
      const clCold = await renderClusterFrame({ t: 0.016, vsm: vsmOpts, contact: false });
      writeArtifact('after-p0-cluster-cold-0deg.png', encodePng(width, height, clCold.px));
      expect(clCold.diag?.clusterInstanceCandidateCount).toBe(1);
      expect(clCold.passes.some((p) => p.includes('visibility'))).toBe(false);
      expect(clCold.gpu?.hitPages).toBe(0);

      // 0.02 deg turn on Cluster LOD VSM -> hitPages = 0, oldProjectionValidHits = 0
      world
        .set(sun, DirectionalLight, {
          direction: sunDirectionAtDeg(0.02),
          color: Float32Array.of(1, 0.98, 0.95),
          intensity: 3.4,
          castShadow: true,
          cascadeCount: 3,
          mapSize: 1024,
          shadowDistance: 48,
          shadowFilter: DirectionalShadowFilterValue.pcf3,
          contactShadowLength: 1.05,
        })
        .unwrap();
      const clTurn = await renderClusterFrame({ t: 0.032, vsm: vsmOpts, contact: false });
      writeArtifact('after-p0-cluster-turn-002deg.png', encodePng(width, height, clTurn.px));
      expect(clTurn.diag?.invalidationReasons).toEqual(['light-direction-changed']);
      expect(clTurn.gpu?.hitPages).toBe(0);
      expect(clTurn.own?.oldProjectionValidHits).toBe(0);
      expect(clTurn.own?.bidirectionalOwnershipErrors).toBe(0);

      // Default rebuild-on-stop frame 1 -> steady frame 2 on Cluster LOD VSM -> 100% cache hit
      const clStopRebuild = await renderClusterFrame({ t: 0.04, vsm: vsmOpts, contact: false });
      expect(clStopRebuild.diag?.invalidationReasons).toEqual(['uncached-stop-rebuild']);
      expect(clStopRebuild.gpu?.hitPages).toBe(0);
      const clSteady = await renderClusterFrame({ t: 0.048, vsm: vsmOpts, contact: false });
      expect(clSteady.gpu?.hitPages).toBe(clSteady.gpu?.requestedPages);

      // R0-02 Same-renderer switching: CSM -> VSM(contact off) -> VSM(contact on) -> VSM+HWRT -> CSM
      const mCsm1 = await renderClusterFrame({
        t: 0.08,
        vsm: false,
        contact: false,
        tapeName: 'after-p0-r02-csm-1.rhitape',
      });
      const mVsmNoContact = await renderClusterFrame({
        t: 0.096,
        vsm: vsmOpts,
        contact: false,
        tapeName: 'after-p0-r02-vsm-contact-off.rhitape',
      });
      const mVsmContact = await renderClusterFrame({
        t: 0.112,
        vsm: vsmOpts,
        contact: true,
        tapeName: 'after-p0-r02-vsm-contact-on.rhitape',
      });
      const mVsmPlusHwrt = await renderClusterFrame({
        t: 0.128,
        vsm: vsmOpts,
        hwrt: true,
        contact: true,
        tapeName: 'after-p0-r02-vsm-plus-hwrt.rhitape',
      });
      const mCsm2 = await renderClusterFrame({
        t: 0.144,
        vsm: false,
        contact: false,
        tapeName: 'after-p0-r02-csm-2.rhitape',
      });

      writeArtifact('after-p0-r02-csm-1.png', encodePng(width, height, mCsm1.px));
      writeArtifact('after-p0-r02-vsm-contact-off.png', encodePng(width, height, mVsmNoContact.px));
      writeArtifact('after-p0-r02-vsm-contact-on.png', encodePng(width, height, mVsmContact.px));
      writeArtifact('after-p0-r02-vsm-plus-hwrt.png', encodePng(width, height, mVsmPlusHwrt.px));
      writeArtifact('after-p0-r02-csm-2.png', encodePng(width, height, mCsm2.px));

      expect(mCsm1.passes.some((p) => p.startsWith('standard-shadow-csm-'))).toBe(true);
      expect(mCsm1.passes.some((p) => p.startsWith('vsm-'))).toBe(false);
      expect(mVsmNoContact.passes).not.toContain('standard-contact-mask');
      expect(mVsmNoContact.passes).toContain('vsm-directional-projection');
      expect(mVsmContact.passes).toContain('standard-contact-mask');
      expect(mVsmContact.passes).toContain('vsm-directional-projection');
      const contactVsOffDiff = diffPixelsStats(mVsmNoContact.px, mVsmContact.px);
      const contactVsPlusHwrtDiff = diffPixelsStats(mVsmContact.px, mVsmPlusHwrt.px);
      expect(contactVsOffDiff.diffPixels).toBeGreaterThan(40);
      expect(contactVsOffDiff.maxAbsDiff).toBeGreaterThan(0.05);
      expect(mVsmContact.luma).toBeLessThan(mVsmNoContact.luma - 1e-3);
      expect(contactVsPlusHwrtDiff.diffPixels).toBe(0);
      expect(mVsmPlusHwrt.passes).toContain('vsm-directional-projection');
      expect(mVsmPlusHwrt.passes.some((p) => p.includes('hwrt-dir-shadow'))).toBe(false);
      expect(mVsmPlusHwrt.passes.some((p) => p.startsWith('standard-shadow-csm-'))).toBe(false);
      expect(diffPixelsStats(mCsm1.px, mCsm2.px).maxAbsDiff).toBeLessThan(0.01);

      // Ambient-only (intensity = 0) tape so linear HDR direct-light component (L - L_amb) is isolated exactly
      world
        .set(sun, DirectionalLight, {
          direction: sunDirectionAtDeg(0.02),
          color: Float32Array.of(1, 0.98, 0.95),
          intensity: 0,
          castShadow: true,
          cascadeCount: 3,
          mapSize: 1024,
          shadowDistance: 48,
          shadowFilter: DirectionalShadowFilterValue.pcf3,
          contactShadowLength: 1.05,
        })
        .unwrap();
      const mAmbient = await renderClusterFrame({
        t: 0.16,
        vsm: false,
        contact: false,
        tapeName: 'after-p0-r02-ambient-only.rhitape',
      });

      // Replay captured tapes on an unrecorded GPUDevice to read standard-contact-mask (.r),
      // vsm-directional-projection (.r contact & .gb 16-bit VSM visibility), and standard-deferred-lighting (rgba16float linear HDR)
      const replayK = await createOwnedHeadlessKernelWithDevice();
      let contactAnalysis: unknown;
      try {
        const contactMaskOut = await readTapePassFirstColorOutput(
          replayK.native,
          mVsmContact.tapeBytes as Uint8Array,
          'standard-contact-mask',
        );
        const projOnOut = await readTapePassFirstColorOutput(
          replayK.native,
          mVsmContact.tapeBytes as Uint8Array,
          'vsm-directional-projection',
        );
        const hdrOffOut = await readTapePassFirstColorOutput(
          replayK.native,
          mVsmNoContact.tapeBytes as Uint8Array,
          'standard-deferred-lighting',
        );
        const hdrOnOut = await readTapePassFirstColorOutput(
          replayK.native,
          mVsmContact.tapeBytes as Uint8Array,
          'standard-deferred-lighting',
        );
        const hdrAmbOut = await readTapePassFirstColorOutput(
          replayK.native,
          mAmbient.tapeBytes as Uint8Array,
          'standard-deferred-lighting',
        );
        const picked = selectDiscriminatingSunlitContactPixel(
          width * height,
          projOnOut.bytes,
          hdrOffOut,
          hdrAmbOut,
        );
        expect(picked.sunlitAttenuatedCount).toBeGreaterThan(20);
        expect(picked.bestIdx).toBeGreaterThanOrEqual(0);

        const contactMaskStride = Math.max(
          1,
          Math.floor(contactMaskOut.bytes.byteLength / (width * height)),
        );
        const cmR = (contactMaskOut.bytes[picked.bestIdx * contactMaskStride] ?? 255) / 255;
        const projContactR = (projOnOut.bytes[picked.bestIdx * 4] ?? 255) / 255;
        const projVsmVis =
          ((projOnOut.bytes[picked.bestIdx * 4 + 1] ?? 255) * 256 +
            (projOnOut.bytes[picked.bestIdx * 4 + 2] ?? 255)) /
          65535;
        const hdrAmbR = decodeLinearHdrRed(hdrAmbOut, picked.bestIdx);
        const hdrOffR = decodeLinearHdrRed(hdrOffOut, picked.bestIdx);
        const hdrOnR = decodeLinearHdrRed(hdrOnOut, picked.bestIdx);
        const observedDirectRatio = (hdrOnR - hdrAmbR) / Math.max(1e-5, hdrOffR - hdrAmbR);

        expect(Math.abs(cmR - projContactR)).toBeLessThan(0.015);
        expect(Math.abs(observedDirectRatio - projContactR)).toBeLessThan(0.03);
        expect(Math.abs(observedDirectRatio - 1.0)).toBeGreaterThan(0.15);
        expect(Math.abs(observedDirectRatio - projContactR * projContactR)).toBeGreaterThan(0.08);

        const controlled = await runControlledFractionalContactGpuProbe(replayK.native);
        expect(controlled.out0x).toBeCloseTo(0.8, 3);
        expect(controlled.out1x).toBeCloseTo(0.8 * controlled.c, 3);
        expect(Math.abs(controlled.out1x - controlled.out0x)).toBeGreaterThan(0.35);
        expect(Math.abs(controlled.out1x - controlled.out2x)).toBeGreaterThan(0.18);

        contactAnalysis = {
          ...picked,
          samplePixel: {
            idx: picked.bestIdx,
            contactMaskR: cmR,
            projContactR,
            projVsmVis,
            hdrAmbR,
            hdrOffR,
            hdrOnR,
            observedDirectRatio,
            expected0x: 1.0,
            expected1x: projContactR,
            expected2x: projContactR * projContactR,
          },
          controlledIntermediateGpu: controlled,
        };
      } finally {
        replayK.kernel.dispose();
        replayK.native.destroy();
      }

      writeArtifact(
        'after-p0-cluster-and-r02-summary.json',
        JSON.stringify(
          {
            clusterCold: { diag: clCold.diag, gpu: clCold.gpu },
            clusterTurn002deg: { diag: clTurn.diag, gpu: clTurn.gpu, own: clTurn.own },
            clusterSteady: { gpu: clSteady.gpu },
            r02Transitions: {
              csm1: { passes: mCsm1.passes, luma: mCsm1.luma, tape: mCsm1.tape },
              vsmContactOff: {
                passes: mVsmNoContact.passes,
                luma: mVsmNoContact.luma,
                tape: mVsmNoContact.tape,
              },
              vsmContactOn: {
                passes: mVsmContact.passes,
                luma: mVsmContact.luma,
                tape: mVsmContact.tape,
              },
              vsmPlusHwrt: {
                passes: mVsmPlusHwrt.passes,
                luma: mVsmPlusHwrt.luma,
                tape: mVsmPlusHwrt.tape,
              },
              csm2: { passes: mCsm2.passes, luma: mCsm2.luma, tape: mCsm2.tape },
              contactVsOffDiff,
              contactVsPlusHwrtDiff,
              contactAnalysis,
              csmRoundtripDiff: diffPixelsStats(mCsm1.px, mCsm2.px),
            },
          },
          null,
          2,
        ),
      );
    } finally {
      recorder?.dispose();
      host.dispose();
      kernel.dispose();
      native.destroy();
    }
  }, 120_000);
});
