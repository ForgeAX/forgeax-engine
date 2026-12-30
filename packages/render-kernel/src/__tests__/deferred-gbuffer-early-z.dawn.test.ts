// Real-GPU Dawn acceptance for Deferred GBuffer Hardware Early-Z restoration:
// 1. Prepass-seeded Deferred (`standard-depth-prepass` + `standard-gbuffer`): pure opaque draws
//    compile with `depthCompare: 'greater-equal'`, `depthWriteEnabled: false`, and zero `discard;`,
//    while alpha-masked (`2450`) draws keep `depthWriteEnabled: true` and `discard;` and cut out cleanly.
// 2. Unseeded Deferred (`hasPrepopulatedDepth: false`) keeps `depthWriteEnabled: true` with zero
//    `discard;` on opaque draws, and dynamically switches to the discard-bearing GBuffer shader when
//    a camera clipping plane activates without rebuilding RenderGraph topology.

import { buildFrameModel, decodeTape, kernelDeviceRecorder } from '@forgeax/engine-rhi-debug';
import { describe, expect, it } from 'vitest';
import type { KernelAssetApi } from '../contract.js';
import { TEXTURE_FORMAT_RGBA8_UNORM } from '../dynamic-texture.js';
import { mountRenderPluginsSync } from '../graph/render-plugin-host.js';
import {
  KernelStandardSceneRenderer,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
  packKernelMeshVertices,
} from '../index.js';
import {
  createSceneVelocityKernelFeature,
  type SceneVelocityDrawItem,
  VelocityOutputPass,
} from '../pipeline/features/scene-velocity-feature.js';
import { standard3dBrowserPlugin } from '../plugins/standard-3d-browser.js';
import { createOwnedHeadlessKernel } from './owned-kernel.fixture.js';

function makeQuadMesh(halfW: number, halfH: number) {
  const positions = new Float32Array([
    -halfW,
    -halfH,
    0,
    halfW,
    -halfH,
    0,
    halfW,
    halfH,
    0,
    -halfW,
    halfH,
    0,
  ]);
  const normals = new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]);
  const uvs = new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]);
  const indices = new Uint16Array([0, 1, 2, 0, 2, 3]);
  return {
    positions,
    vertices: packKernelMeshVertices(positions, normals, uvs),
    indices,
  };
}

function translationMat(tx: number, ty: number, tz: number): Float32Array {
  return new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, tx, ty, tz, 1]);
}

function buildCamera(eye: [number, number, number], target: [number, number, number], fov = 50) {
  const view = new Float32Array(16);
  const proj = new Float32Array(16);
  const viewProj = new Float32Array(16);
  kernelMat4LookAt(eye, target, [0, 1, 0], view);
  kernelMat4Perspective((fov * Math.PI) / 180, 1, 0.1, 100, proj);
  kernelMat4Multiply(proj, view, viewProj);
  return { view, proj, viewProj };
}

function findPassWorks(
  tape: ReturnType<typeof decodeTape> extends { value: infer T } ? T : never,
  model: ReturnType<typeof buildFrameModel>,
  label: string,
) {
  const pass = model.passes.find((p) => {
    const ev = tape.events[p.beginEventIndex] as
      | { readonly desc?: { readonly label?: string } }
      | undefined;
    return ev?.desc?.label === label;
  });
  return pass === undefined ? [] : model.works.filter((w) => w.passIndex === pass.passIndex);
}

function asRecord(input: unknown): Readonly<Record<string, unknown>> {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('expected captured descriptor record');
  }
  return input as Readonly<Record<string, unknown>>;
}

describe('Deferred GBuffer Hardware Early-Z Dawn GPU Acceptance', () => {
  it('uses depthWrite=false + GreaterEqual + discard-free WGSL for prepass-seeded opaque draws while preserving depthWrite=true + discard for alpha-masked 2450', async () => {
    const recording = kernelDeviceRecorder();
    const kernel = await createOwnedHeadlessKernel(recording.observer);
    const assets = kernel.assets as KernelAssetApi;
    const size = 64;
    const deviceErrors: string[] = [];
    const offError = kernel.onDeviceError((msg) => deviceErrors.push(msg));
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);
    const vel = createSceneVelocityKernelFeature(assets, {
      velocityOutputPass: VelocityOutputPass.DepthPass,
    }).unwrap();
    const quad = makeQuadMesh(1.0, 1.0);
    const posBuf = assets
      .createBuffer(
        { size: quad.positions.byteLength, usage: 0x20 | 0x08, label: 'earlyz.pos' },
        new Uint8Array(quad.positions.buffer),
      )
      .unwrap();
    const idxBuf = assets
      .createBuffer(
        { size: quad.indices.byteLength, usage: 0x10 | 0x08, label: 'earlyz.idx' },
        new Uint8Array(quad.indices.buffer),
      )
      .unwrap();
    try {
      renderer.ensureMesh({ key: 'quad', vertices: quad.vertices, indices: quad.indices }).unwrap();
      // Left half alpha=0 (discard), right half alpha=255 (opaque).
      const maskBytes = new Uint8Array(8 * 8 * 4);
      for (let y = 0; y < 8; y++) {
        for (let x = 0; x < 8; x++) {
          const off = (y * 8 + x) * 4;
          maskBytes[off] = 255;
          maskBytes[off + 1] = 255;
          maskBytes[off + 2] = 255;
          maskBytes[off + 3] = x >= 4 ? 255 : 0;
        }
      }
      renderer
        .ensureTexture({
          key: 'halfMask',
          width: 8,
          height: 8,
          rgbaBytes: maskBytes,
          format: TEXTURE_FORMAT_RGBA8_UNORM,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'bgGreen',
          baseColor: [0.0, 1.0, 0.0, 1.0],
          roughness: 1.0,
          metallic: 0.0,
          specularIntensity: 0.0,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'midBlue',
          baseColor: [0.0, 0.0, 1.0, 1.0],
          roughness: 1.0,
          metallic: 0.0,
          specularIntensity: 0.0,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'fgMaskedRed',
          baseColor: [1.0, 0.0, 0.0, 1.0],
          baseColorTextureKey: 'halfMask',
          alphaMode: 'mask',
          alphaCutoff: 0.5,
          roughness: 1.0,
          metallic: 0.0,
          specularIntensity: 0.0,
        })
        .unwrap();

      vel.setActive(true);
      renderer.registerFeature(vel.feature).unwrap();

      const bgWorld = translationMat(0, 0, -0.5);
      const midWorld = translationMat(-1.3, 0, 0.0);
      const fgMaskWorld = translationMat(0, 0, 0.3);
      // SceneVelocity prepass covers static opaque objects only (alpha-masked 2450 is excluded).
      const velDraws: SceneVelocityDrawItem[] = [
        {
          vertexBuf: posBuf,
          vertexCount: 4,
          indexBuf: idxBuf,
          indexCount: 6,
          isUint32: false,
          currModel: bgWorld,
          prevModel: bgWorld,
          writeVelocity: false,
          motionValid: true,
          reactive: 0,
        },
        {
          vertexBuf: posBuf,
          vertexCount: 4,
          indexBuf: idxBuf,
          indexCount: 6,
          isUint32: false,
          currModel: midWorld,
          prevModel: midWorld,
          writeVelocity: false,
          motionValid: true,
          reactive: 0,
        },
      ];
      vel.setDraws(velDraws);

      const cam = buildCamera([0, 0, 2.8], [0, 0, 0], 50);
      const capture = recording.recorder.captureFrame();
      (await recording.recorder.frameBoundary()).unwrap();
      renderer
        .renderFrame({
          width: size,
          height: size,
          deferredPath: true,
          compactGbuffer: true,
          camera: {
            ...cam,
            unjitteredViewProj: new Float32Array(cam.viewProj),
            position: [0, 0, 2.8],
            clearColor: [0, 0, 0, 1],
            tonemap: 'none',
            exposure: 1.0,
          },
          lights: [
            {
              id: 1,
              kind: 'directional',
              direction: [0, 0, -1],
              color: [1, 1, 1],
              intensity: 3.0,
            },
          ],
          objects: [
            { entityId: 1, meshKey: 'quad', materialKey: 'bgGreen', worldMatrix: bgWorld },
            { entityId: 2, meshKey: 'quad', materialKey: 'midBlue', worldMatrix: midWorld },
            { entityId: 3, meshKey: 'quad', materialKey: 'fgMaskedRed', worldMatrix: fgMaskWorld },
          ],
          readbackTicketId: 8601,
        })
        .unwrap();
      const img = (await renderer.readbackTicket(8601)).unwrap();
      (await recording.recorder.frameBoundary()).unwrap();

      const graph = renderer.inspectGraph();
      const passNames = graph?.passes.map((p) => p.name) ?? [];
      expect(passNames).toContain('standard-depth-prepass');
      expect(passNames).toContain('standard-gbuffer');

      const captured = (await capture).unwrap();
      const tape = decodeTape(captured.bytes).unwrap();
      const model = buildFrameModel(tape);
      const gbufWorks = findPassWorks(tape, model, 'standard-gbuffer');
      expect(gbufWorks.length).toBeGreaterThanOrEqual(2);

      const opaqueWork = gbufWorks.find((w) => {
        if (w.pipeline.status !== 'available') return false;
        const desc = asRecord(asRecord(w.pipeline.descriptor).desc);
        const ds = desc.depthStencil as
          | { depthCompare?: string; depthWriteEnabled?: boolean }
          | undefined;
        return ds?.depthCompare === 'greater-equal' && ds.depthWriteEnabled === false;
      });
      expect(opaqueWork).toBeDefined();
      if (opaqueWork?.pipeline.status === 'available') {
        const frag = opaqueWork.pipeline.shaders.find((s) => s.stage === 'fragment');
        expect(frag?.source).toBeDefined();
        expect(/\bdiscard\b/.test(frag?.source ?? '')).toBe(false);
      }

      const maskedWork = gbufWorks.find((w) => {
        if (w.pipeline.status !== 'available') return false;
        const desc = asRecord(asRecord(w.pipeline.descriptor).desc);
        const ds = desc.depthStencil as
          | { depthCompare?: string; depthWriteEnabled?: boolean }
          | undefined;
        return ds?.depthCompare === 'greater-equal' && ds.depthWriteEnabled === true;
      });
      expect(maskedWork).toBeDefined();
      if (maskedWork?.pipeline.status === 'available') {
        const frag = maskedWork.pipeline.shaders.find((s) => s.stage === 'fragment');
        expect(frag?.source).toBeDefined();
        expect(/\bdiscard\b/.test(frag?.source ?? '')).toBe(true);
      }

      // Pixel oracle:
      // - Far-left (x=14): midBlue occludes bgGreen through discarded left half of fgMaskedRed.
      // - Mid-left (x=26): bgGreen shows through discarded left half of fgMaskedRed.
      // - Right (x=42): fgMaskedRed solid right half occludes bgGreen.
      const leftBlueOff = (32 * size + 14) * 4;
      const midGreenOff = (32 * size + 26) * 4;
      const rightRedOff = (32 * size + 42) * 4;
      expect(img.pixels[leftBlueOff + 2] ?? 0).toBeGreaterThan(200);
      expect(img.pixels[leftBlueOff + 1] ?? 255).toBeLessThan(20);
      expect(img.pixels[midGreenOff + 1] ?? 0).toBeGreaterThan(200);
      expect(img.pixels[midGreenOff] ?? 255).toBeLessThan(20);
      expect(img.pixels[rightRedOff] ?? 0).toBeGreaterThan(200);
      expect(img.pixels[rightRedOff + 1] ?? 255).toBeLessThan(20);
      expect(deviceErrors).toEqual([]);
    } finally {
      offError();
      vel.dispose();
      assets.destroyBuffer(posBuf);
      assets.destroyBuffer(idxBuf);
      renderer.dispose();
      kernel.dispose();
      await recording.dispose();
    }
  }, 60_000);

  it('keeps depthWrite=true + noDiscard on unseeded Deferred and falls back to discard WGSL on active camera clip plane with zero topology rebuild', async () => {
    const recording = kernelDeviceRecorder();
    const kernel = await createOwnedHeadlessKernel(recording.observer);
    const size = 64;
    const deviceErrors: string[] = [];
    const offError = kernel.onDeviceError((msg) => deviceErrors.push(msg));
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);
    try {
      const quad = makeQuadMesh(1.0, 1.0);
      renderer.ensureMesh({ key: 'quad', vertices: quad.vertices, indices: quad.indices }).unwrap();
      renderer
        .ensureMaterial({
          key: 'opaqueWhite',
          baseColor: [1.0, 1.0, 1.0, 1.0],
          roughness: 1.0,
          metallic: 0.0,
          specularIntensity: 0.0,
        })
        .unwrap();

      const cam = buildCamera([0, 0, 2.5], [0, 0, 0], 50);
      const baseFrame = {
        width: size,
        height: size,
        deferredPath: true,
        compactGbuffer: true,
        lights: [
          {
            id: 1,
            kind: 'directional' as const,
            direction: [0, 0, -1] as const,
            color: [1, 1, 1] as const,
            intensity: 3.0,
          },
        ],
        objects: [
          {
            entityId: 1,
            meshKey: 'quad',
            materialKey: 'opaqueWhite',
            worldMatrix: translationMat(0, 0, 0),
          },
        ],
      };

      // Frame 1: clean unseeded Deferred (no prepass, no clip plane) -> depthWrite=true + zero discard!
      const cap1 = recording.recorder.captureFrame();
      (await recording.recorder.frameBoundary()).unwrap();
      renderer
        .renderFrame({
          ...baseFrame,
          camera: {
            ...cam,
            position: [0, 0, 2.5],
            clearColor: [0, 0, 0, 1],
            tonemap: 'none',
            exposure: 1.0,
          },
          readbackTicketId: 8602,
        })
        .unwrap();
      const img1 = (await renderer.readbackTicket(8602)).unwrap();
      (await recording.recorder.frameBoundary()).unwrap();
      const compilationsAfterF1 = renderer.stats().graphCompilations;

      const tape1 = decodeTape((await cap1).unwrap().bytes).unwrap();
      const model1 = buildFrameModel(tape1);
      const works1 = findPassWorks(tape1, model1, 'standard-gbuffer');
      expect(works1.length).toBeGreaterThanOrEqual(1);
      const w1 = works1[0];
      expect(w1?.pipeline.status).toBe('available');
      if (w1?.pipeline.status === 'available') {
        const ds = asRecord(asRecord(w1.pipeline.descriptor).desc).depthStencil as {
          depthCompare?: string;
          depthWriteEnabled?: boolean;
        };
        expect(ds.depthCompare).toBe('greater-equal');
        expect(ds.depthWriteEnabled).toBe(true);
        const frag = w1.pipeline.shaders.find((s) => s.stage === 'fragment');
        expect(/\bdiscard\b/.test(frag?.source ?? '')).toBe(false);
      }
      // Both left (x=22) and right (x=42) are lit white.
      expect(img1.pixels[(32 * size + 22) * 4] ?? 0).toBeGreaterThan(200);
      expect(img1.pixels[(32 * size + 42) * 4] ?? 0).toBeGreaterThan(200);

      // Frame 2: enable camera clipping plane (x >= 0 kept, x < 0 clipped) -> discard shader, 0 graph recompiles!
      const cap2 = recording.recorder.captureFrame();
      (await recording.recorder.frameBoundary()).unwrap();
      renderer
        .renderFrame({
          ...baseFrame,
          camera: {
            ...cam,
            position: [0, 0, 2.5],
            clearColor: [0, 0, 0, 1],
            tonemap: 'none',
            exposure: 1.0,
            clippingPlane: [1, 0, 0, 0],
          },
          readbackTicketId: 8603,
        })
        .unwrap();
      const img2 = (await renderer.readbackTicket(8603)).unwrap();
      (await recording.recorder.frameBoundary()).unwrap();
      expect(renderer.stats().graphCompilations).toBe(compilationsAfterF1);

      const tape2 = decodeTape((await cap2).unwrap().bytes).unwrap();
      const model2 = buildFrameModel(tape2);
      const works2 = findPassWorks(tape2, model2, 'standard-gbuffer');
      expect(works2.length).toBeGreaterThanOrEqual(1);
      const w2 = works2[0];
      expect(w2?.pipeline.status).toBe('available');
      if (w2?.pipeline.status === 'available') {
        const frag = w2.pipeline.shaders.find((s) => s.stage === 'fragment');
        expect(/\bdiscard\b/.test(frag?.source ?? '')).toBe(true);
      }
      // Left (x=22, world x < 0) is clipped to black; right (x=42, world x > 0) stays lit white.
      expect(img2.pixels[(32 * size + 22) * 4] ?? 255).toBeLessThan(20);
      expect(img2.pixels[(32 * size + 42) * 4] ?? 0).toBeGreaterThan(200);
      expect(deviceErrors).toEqual([]);
    } finally {
      offError();
      renderer.dispose();
      kernel.dispose();
      await recording.dispose();
    }
  }, 60_000);
});
