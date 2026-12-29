// Wave A end-to-end Dawn GPU acceptance suite for KernelStandardSceneRenderer:
//   1. Forward 1x + TAA + SceneVelocity split `standard-depth-prepass` + `standard-depth-velocity` -> `main`
//   2. Forward 1x + TAA unified prepass -> `main` with EZPMM `equal` (non-discard BasePass) & 0 `mrtGBuffer`
//   3. Forward 4x MSAA + AO + transparent: pre-opaque colorless `forward-screen-depth-resolve`,
//      merged `sky + opaque + transparent`, single final resolve + `storeOp: 'discard'`, no `standard-msaa-color-sync`
//   4. Compact Deferred `standard-gbuffer/4` + SSS: 5 MRTs (`rgba16float` + 4x `r32uint` = 24 B/px)
//   5. `LAYOUT_FAMILY_FORWARD_SCREEN_SHADOW`: real non-white 2D `prefilterMap` + non-zero `sky_sh`

import { buildFrameModel, decodeTape, kernelDeviceRecorder } from '@forgeax/engine-rhi-debug';
import { describe, expect, it } from 'vitest';
import { mountRenderPluginsSync } from '../graph/render-plugin-host.js';
import {
  type KernelAssetApi,
  KernelStandardSceneRenderer,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
  packKernelMeshVertices,
  TEXTURE_FORMAT_RGBA8_UNORM,
  textureFormatBytesPerPixel,
} from '../index.js';
import {
  createSceneVelocityKernelFeature,
  type SceneVelocityDrawItem,
} from '../pipeline/features/scene-velocity-feature.js';
import { createSubsurfaceScatterKernelFeature } from '../pipeline/features/subsurface-scatter-feature.js';
import { createTaaKernelFeature, haltonJitterNdc } from '../pipeline/features/taa-feature.js';
import { standard3dBrowserPlugin } from '../plugins/standard-3d-browser.js';
import { createOwnedHeadlessKernel } from './owned-kernel.fixture.js';

interface CapturedBeginRenderPass {
  readonly kind: 'beginRenderPass';
  readonly desc: {
    readonly label?: string;
    readonly colorAttachments?: readonly ({
      readonly loadOp?: string;
      readonly storeOp?: string;
    } | null)[];
    readonly depthStencilAttachment?: {
      readonly depthLoadOp?: string;
      readonly depthStoreOp?: string;
      readonly depthReadOnly?: boolean;
      readonly stencilLoadOp?: string;
      readonly stencilStoreOp?: string;
      readonly stencilReadOnly?: boolean;
    };
  };
  readonly colorAttachmentViewHandleIds?: readonly (string | null | undefined)[];
  readonly colorAttachmentResolveTargetHandleIds?: readonly (string | null | undefined)[];
  readonly depthStencilViewHandleId?: string | null;
}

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
  return { vertices: packKernelMeshVertices(positions, normals, uvs), positions, indices };
}

function translationMat(x: number, y: number, z: number): Float32Array {
  return new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1]);
}

function buildCamera(
  eye: readonly [number, number, number],
  target: readonly [number, number, number],
  fovDeg = 50,
) {
  const view = new Float32Array(16);
  const proj = new Float32Array(16);
  const viewProj = new Float32Array(16);
  kernelMat4LookAt(eye, target, [0, 1, 0], view);
  kernelMat4Perspective((fovDeg * Math.PI) / 180, 1, 0.1, 100, proj);
  kernelMat4Multiply(proj, view, viewProj);
  return { view, proj, viewProj };
}

function parseTapeResources(
  tape: ReturnType<typeof decodeTape> extends { value: infer T } ? T : never,
) {
  const texFormats = new Map<string, string>();
  const texSamples = new Map<string, number>();
  const texLabels = new Map<string, string>();
  const viewToTex = new Map<string, string>();
  const shaderCodes = new Map<string, string>();
  for (const rawEvent of [...tape.bootstrap.map((b) => b.create), ...tape.events]) {
    const ev = rawEvent as Record<string, unknown>;
    if (ev.kind === 'createTexture' && typeof ev.handleId === 'string') {
      const desc = ev.desc as { format?: string; sampleCount?: number; label?: string } | undefined;
      if (typeof desc?.format === 'string') texFormats.set(ev.handleId, desc.format);
      if (typeof desc?.sampleCount === 'number') texSamples.set(ev.handleId, desc.sampleCount);
      if (typeof desc?.label === 'string') texLabels.set(ev.handleId, desc.label);
    } else if (
      ev.kind === 'createTextureView' &&
      typeof ev.resultHandleId === 'string' &&
      typeof ev.sourceHandleId === 'string'
    ) {
      viewToTex.set(ev.resultHandleId, ev.sourceHandleId);
    } else if (ev.kind === 'createShaderModule' && typeof ev.handleId === 'string') {
      const desc = ev.desc as { code?: string } | undefined;
      if (typeof desc?.code === 'string') shaderCodes.set(ev.handleId, desc.code);
    }
  }
  const renderPasses = tape.events.filter(
    (e): e is CapturedBeginRenderPass & typeof e => e.kind === 'beginRenderPass',
  );
  const colorFormatsOf = (pass: CapturedBeginRenderPass): (string | undefined)[] =>
    (pass.colorAttachmentViewHandleIds ?? []).map((viewId) => {
      const texId = typeof viewId === 'string' ? viewToTex.get(viewId) : undefined;
      return texId === undefined ? undefined : texFormats.get(texId);
    });
  const depthFormatOf = (pass: CapturedBeginRenderPass): string | undefined => {
    const viewId = pass.depthStencilViewHandleId;
    const texId = typeof viewId === 'string' ? viewToTex.get(viewId) : undefined;
    return texId === undefined ? undefined : texFormats.get(texId);
  };
  const depthSamplesOf = (pass: CapturedBeginRenderPass): number | undefined => {
    const viewId = pass.depthStencilViewHandleId;
    const texId = typeof viewId === 'string' ? viewToTex.get(viewId) : undefined;
    return texId === undefined ? undefined : texSamples.get(texId);
  };
  return {
    texFormats,
    texSamples,
    texLabels,
    viewToTex,
    shaderCodes,
    renderPasses,
    colorFormatsOf,
    depthFormatOf,
    depthSamplesOf,
  };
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

describe('Wave A End-to-End Dawn GPU Acceptance', () => {
  it('keeps occlusion when the same Forward view switches between prepass and opaque depth writes', async () => {
    const kernel = await createOwnedHeadlessKernel();
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);
    const errors: string[] = [];
    const stop = kernel.onDeviceError((msg) => errors.push(msg));
    try {
      const quad = makeQuadMesh(0.8, 0.8);
      renderer.ensureMesh({ key: 'quad', vertices: quad.vertices, indices: quad.indices }).unwrap();
      renderer.ensureMaterial({ key: 'near', baseColor: [1, 0, 0, 1], unlit: true }).unwrap();
      renderer.ensureMaterial({ key: 'far', baseColor: [0, 1, 0, 1], unlit: true }).unwrap();
      const camera = buildCamera([0, 0, 3], [0, 0, 0]);
      let reference: Uint8Array | undefined;
      let ticket = 8120;
      for (const forwardPrepass of [true, 'auto', false, true] as const) {
        ticket++;
        renderer
          .renderFrame({
            width: 64,
            height: 64,
            forwardPrepass,
            camera: {
              ...camera,
              position: [0, 0, 3],
              clearColor: [0, 0, 0, 1],
              tonemap: 'none',
              exposure: 1,
            },
            lights: [],
            objects: [
              {
                entityId: 1,
                meshKey: 'quad',
                materialKey: 'near',
                worldMatrix: translationMat(-0.4, 0, 0.3),
              },
              {
                entityId: 2,
                meshKey: 'quad',
                materialKey: 'far',
                worldMatrix: translationMat(0.4, 0, -0.3),
              },
            ],
            readbackTicketId: ticket,
          })
          .unwrap();
        const { pixels } = (await renderer.readbackTicket(ticket)).unwrap();
        const passes = renderer.inspectGraph()?.passes ?? [];
        expect(passes.some((p) => p.name === 'standard-scene-surface-data')).toBe(
          forwardPrepass === true,
        );
        expect(
          passes.find((p) => p.name === 'standard-forward-opaque')?.depthAttachment?.loadOp,
        ).toBe(forwardPrepass === true ? 'load' : 'clear');
        expect(pixels[4 * (32 * 64 + 32)]).toBeGreaterThan(220);
        expect(pixels[4 * (32 * 64 + 50) + 1]).toBeGreaterThan(220);
        reference ??= Uint8Array.from(pixels);
        expect(pixels.every((v, i) => v === reference?.[i])).toBe(true);
      }
      expect(errors).toEqual([]);
    } finally {
      stop();
      renderer.dispose();
      kernel.dispose();
    }
  }, 60_000);

  it('Forward 1x + TAA splits static colorless standard-depth-prepass + moving standard-depth-velocity -> main with 0 mrtGBuffer', async () => {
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
    const vel = createSceneVelocityKernelFeature(assets).unwrap();
    const taa = createTaaKernelFeature(assets, { blendFactor: 0.8 }).unwrap();
    const quad = makeQuadMesh(0.45, 0.45);
    const posBuf = assets
      .createBuffer(
        { size: quad.positions.byteLength, usage: 0x20 | 0x08, label: 'test.vel.pos' },
        new Uint8Array(quad.positions.buffer),
      )
      .unwrap();
    const idxBuf = assets
      .createBuffer(
        { size: quad.indices.byteLength, usage: 0x10 | 0x08, label: 'test.vel.idx' },
        new Uint8Array(quad.indices.buffer),
      )
      .unwrap();
    try {
      renderer.ensureMesh({ key: 'quad', vertices: quad.vertices, indices: quad.indices }).unwrap();
      renderer
        .ensureMaterial({ key: 'staticRed', baseColor: [0.9, 0.01, 0.01, 1], unlit: true })
        .unwrap();
      renderer
        .ensureMaterial({ key: 'movingBlue', baseColor: [0.01, 0.01, 0.95, 1], unlit: true })
        .unwrap();
      vel.setActive(true);
      renderer.registerFeature(vel.feature).unwrap();
      renderer.registerFeature(taa.feature).unwrap();

      const staticWorld = translationMat(-0.6, 0, 0);
      const prevMovingWorld = translationMat(0.45, 0, 0);
      const currMovingWorld = translationMat(0.6, 0, 0);

      const jitter: [number, number] = [0, 0];
      let capturedBytes: Uint8Array | undefined;
      for (let f = 0; f < 2; f++) {
        const cam = buildCamera([0, 0, 3.2], [0, 0, 0], 50);
        const unjitteredViewProj = new Float32Array(cam.viewProj);
        haltonJitterNdc(f, size, size, jitter, 16);
        cam.proj[8] = (cam.proj[8] ?? 0) + jitter[0];
        cam.proj[9] = (cam.proj[9] ?? 0) + jitter[1];
        kernelMat4Multiply(cam.proj, cam.view, cam.viewProj);
        const velDraws: SceneVelocityDrawItem[] = [
          {
            vertexBuf: posBuf,
            vertexCount: 4,
            indexBuf: idxBuf,
            indexCount: 6,
            isUint32: false,
            currModel: staticWorld,
            prevModel: staticWorld,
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
            currModel: currMovingWorld,
            prevModel: f === 0 ? currMovingWorld : prevMovingWorld,
            writeVelocity: true,
            motionValid: true,
            reactive: 0,
          },
        ];
        vel.setDraws(velDraws);

        let capture: ReturnType<typeof recording.recorder.captureFrame> | undefined;
        if (f === 1) {
          capture = recording.recorder.captureFrame();
          (await recording.recorder.frameBoundary()).unwrap();
        }
        renderer
          .renderFrame({
            width: size,
            height: size,
            camera: {
              ...cam,
              unjitteredViewProj,
              jitterNdc: jitter,
              position: [0, 0, 3.2],
              clearColor: [0, 0, 0, 1],
              tonemap: 'none',
              exposure: 1.0,
            },
            lights: [],
            objects: [
              { entityId: 1, meshKey: 'quad', materialKey: 'staticRed', worldMatrix: staticWorld },
              {
                entityId: 2,
                meshKey: 'quad',
                materialKey: 'movingBlue',
                worldMatrix: currMovingWorld,
              },
            ],
            ...(f === 1 ? { readbackTicketId: 8101 } : {}),
          })
          .unwrap();
        if (f === 1 && capture !== undefined) {
          (await recording.recorder.frameBoundary()).unwrap();
          capturedBytes = (await capture).unwrap().bytes;
        }
      }

      const graph = renderer.inspectGraph();
      expect(graph).toBeDefined();
      const passNames = graph?.passes.map((p) => p.name) ?? [];
      expect(passNames).toContain('standard-depth-prepass');
      expect(passNames).toContain('standard-depth-velocity');
      expect(passNames).toContain('standard-forward-opaque');
      expect(passNames).not.toContain('standard-scene-surface-data');
      expect(passNames).not.toContain('standard-forward-depth-prepass');
      expect(passNames.some((n) => n.includes('gbuf'))).toBe(false);
      expect((graph?.resources ?? []).some((r) => r.name.startsWith('standard-gbuf'))).toBe(false);

      expect(capturedBytes).toBeDefined();
      const tape = decodeTape(capturedBytes as Uint8Array).unwrap();
      const parsed = parseTapeResources(tape);

      const prepass = parsed.renderPasses.find((p) => p.desc.label === 'standard-depth-prepass');
      const velPass = parsed.renderPasses.find((p) => p.desc.label === 'standard-depth-velocity');
      const mainPass = parsed.renderPasses.find((p) => p.desc.label === 'standard-forward-opaque');
      expect(prepass).toBeDefined();
      expect(velPass).toBeDefined();
      expect(mainPass).toBeDefined();
      if (prepass === undefined || velPass === undefined || mainPass === undefined) return;

      // Static depth prepass: colorless (0 color attachments), clears depth
      expect((prepass.desc.colorAttachments ?? []).filter((a) => a !== null)).toHaveLength(0);
      expect(prepass.desc.depthStencilAttachment?.depthLoadOp).toBe('clear');

      // Moving velocity pass: 1 r32uint (4 B/px) color target, LOADS primed depth (never clears!)
      expect(parsed.colorFormatsOf(velPass)).toEqual(['r32uint']);
      expect(velPass.desc.depthStencilAttachment?.depthLoadOp).toBe('load');

      // Main forward opaque pass: LOADS primed depth (never wipes prepass depth with 'clear'!)
      expect(mainPass.desc.depthStencilAttachment?.depthLoadOp).toBe('load');

      // Pixel verification: left quad red, right quad blue
      const img = (await renderer.readbackTicket(8101)).unwrap();
      const leftPx = (32 * size + 20) * 4;
      const rightPx = (32 * size + 44) * 4;
      expect(img.pixels[leftPx] ?? 0).toBeGreaterThan(180);
      expect(img.pixels[leftPx + 2] ?? 255).toBeLessThan(60);
      expect(img.pixels[rightPx + 2] ?? 0).toBeGreaterThan(180);
      expect(img.pixels[rightPx] ?? 255).toBeLessThan(60);
      expect(deviceErrors).toEqual([]);
    } finally {
      offError();
      vel.dispose();
      taa.dispose();
      assets.destroyBuffer(posBuf);
      assets.destroyBuffer(idxBuf);
      renderer.dispose();
      kernel.dispose();
      await recording.dispose();
    }
  }, 60_000);

  it('Forward 1x + TAA unified prepass runs EZPMM equal (non-discard BasePass) on alpha-masked material with 0 mrtGBuffer', async () => {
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
    const taa = createTaaKernelFeature(assets, { blendFactor: 0.0 }).unwrap();
    try {
      const quad = makeQuadMesh(1.0, 1.0);
      renderer.ensureMesh({ key: 'quad', vertices: quad.vertices, indices: quad.indices }).unwrap();

      // 8x8 mask texture: left half (x < 4) alpha = 0 (discarded), right half (x >= 4) alpha = 255 (kept)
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
      renderer.registerFeature(taa.feature).unwrap();

      const cam = buildCamera([0, 0, 2.5], [0, 0, 0], 50);
      const capture = recording.recorder.captureFrame();
      (await recording.recorder.frameBoundary()).unwrap();
      renderer
        .renderFrame({
          width: size,
          height: size,
          camera: {
            ...cam,
            position: [0, 0, 2.5],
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
            {
              entityId: 1,
              meshKey: 'quad',
              materialKey: 'bgGreen',
              worldMatrix: translationMat(0, 0, -0.5),
            },
            {
              entityId: 2,
              meshKey: 'quad',
              materialKey: 'fgMaskedRed',
              worldMatrix: translationMat(0, 0, 0.25),
            },
          ],
          readbackTicketId: 8102,
        })
        .unwrap();
      const img = (await renderer.readbackTicket(8102)).unwrap();
      (await recording.recorder.frameBoundary()).unwrap();

      const graph = renderer.inspectGraph();
      const passNames = graph?.passes.map((p) => p.name) ?? [];
      expect(passNames.filter((n) => n === 'standard-scene-surface-data')).toHaveLength(1);
      expect(passNames.some((n) => n.includes('gbuf'))).toBe(false);
      expect((graph?.resources ?? []).some((r) => r.name.startsWith('standard-gbuf'))).toBe(false);

      const captured = (await capture).unwrap();
      const tape = decodeTape(captured.bytes).unwrap();
      const parsed = parseTapeResources(tape);
      const model = buildFrameModel(tape);

      const prepass = parsed.renderPasses.find(
        (p) => p.desc.label === 'standard-scene-surface-data',
      );
      const mainPass = parsed.renderPasses.find((p) => p.desc.label === 'standard-forward-opaque');
      expect(prepass).toBeDefined();
      expect(mainPass).toBeDefined();
      expect((prepass?.desc.colorAttachments ?? []).filter((a) => a !== null)).toHaveLength(0);
      expect(prepass?.desc.depthStencilAttachment?.depthLoadOp).toBe('clear');
      expect(mainPass?.desc.depthStencilAttachment?.depthLoadOp).toBe('load');

      // Inspect actual GPU RenderPipelines used inside `standard-forward-opaque`:
      // Verify EZPMM alpha-masked draw uses depthCompare === 'equal', depthWriteEnabled === false,
      // and a discard-free fragment shader!
      const mainWorks = findPassWorks(tape, model, 'standard-forward-opaque');
      expect(mainWorks.length).toBeGreaterThanOrEqual(2);
      const ezpmmWork = mainWorks.find((w) => {
        if (w.pipeline.status !== 'available') return false;
        const desc = asRecord(asRecord(w.pipeline.descriptor).desc);
        const ds = desc.depthStencil as
          | { depthCompare?: string; depthWriteEnabled?: boolean }
          | undefined;
        return ds?.depthCompare === 'equal' && ds.depthWriteEnabled === false;
      });
      expect(ezpmmWork).toBeDefined();
      if (ezpmmWork?.pipeline.status === 'available') {
        const fragShader = ezpmmWork.pipeline.shaders.find((s) => s.stage === 'fragment');
        expect(fragShader?.source).toBeDefined();
        expect(fragShader?.source ?? '').not.toContain('discard;');
      }

      const opaqueWork = mainWorks.find((w) => {
        if (w.pipeline.status !== 'available') return false;
        const desc = asRecord(asRecord(w.pipeline.descriptor).desc);
        const ds = desc.depthStencil as
          | { depthCompare?: string; depthWriteEnabled?: boolean }
          | undefined;
        return ds?.depthCompare === 'greater-equal' && ds.depthWriteEnabled === false;
      });
      expect(opaqueWork).toBeDefined();

      // Pixel oracle: left half (x=22) shows green background through masked cutout;
      // right half (x=42) shows red masked foreground!
      const leftOff = (32 * size + 22) * 4;
      const rightOff = (32 * size + 42) * 4;
      expect(img.pixels[leftOff] ?? 255).toBeLessThan(20);
      expect(img.pixels[leftOff + 1] ?? 0).toBeGreaterThan(220);
      expect(img.pixels[rightOff] ?? 0).toBeGreaterThan(220);
      expect(img.pixels[rightOff + 1] ?? 255).toBeLessThan(20);
      expect(deviceErrors).toEqual([]);
    } finally {
      offError();
      taa.dispose();
      renderer.dispose();
      kernel.dispose();
      await recording.dispose();
    }
  }, 60_000);

  it('Forward 4x MSAA + AO + transparent runs pre-opaque colorless depth resolve, merges sky+opaque+transparent with single final resolve & discard, and emits no standard-msaa-color-sync', async () => {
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
      const quad = makeQuadMesh(0.8, 0.8);
      renderer.ensureMesh({ key: 'quad', vertices: quad.vertices, indices: quad.indices }).unwrap();
      renderer
        .ensureMaterial({ key: 'opaqueRed', baseColor: [0.9, 0.1, 0.1, 1.0], unlit: true })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'transGreen',
          baseColor: [0.0, 1.0, 0.0, 0.5],
          transparent: true,
          alphaMode: 'blend',
          depthWrite: false,
          unlit: true,
        })
        .unwrap();

      const cam = buildCamera([0, 0, 3.0], [0, 0, 0], 50);
      const capture = recording.recorder.captureFrame();
      (await recording.recorder.frameBoundary()).unwrap();
      renderer
        .renderFrame({
          width: size,
          height: size,
          skybox: {
            zenithColor: [0.05, 0.1, 0.6],
            horizonColor: [0.2, 0.3, 0.8],
            intensity: 1.0,
          },
          camera: {
            ...cam,
            position: [0, 0, 3.0],
            sampleCount: 4,
            ao: { enabled: true, radius: 0.5, intensity: 1.0, samples: 8 },
            clearColor: [0, 0, 0, 1],
            tonemap: 'none',
            exposure: 1.0,
          },
          lights: [],
          objects: [
            {
              entityId: 1,
              meshKey: 'quad',
              materialKey: 'opaqueRed',
              worldMatrix: translationMat(0, 0, -0.2),
            },
            {
              entityId: 2,
              meshKey: 'quad',
              materialKey: 'transGreen',
              worldMatrix: translationMat(0, 0, 0.3),
            },
          ],
          readbackTicketId: 8103,
        })
        .unwrap();
      const img = (await renderer.readbackTicket(8103)).unwrap();
      (await recording.recorder.frameBoundary()).unwrap();

      const graph = renderer.inspectGraph();
      expect(graph).toBeDefined();
      const passNames = graph?.passes.map((p) => p.name) ?? [];
      expect(passNames).not.toContain('standard-msaa-color-sync');
      expect(passNames).toContain('standard-scene-surface-data');
      expect(passNames).toContain('forward-screen-depth-resolve');
      expect(passNames).toContain('standard-skybox');
      expect(passNames).toContain('standard-forward-opaque');
      expect(passNames).toContain('standard-forward-transparent');

      // Pre-opaque ordering: prepass -> forward-screen-depth-resolve -> skybox -> opaque -> transparent
      const prepassIdx = passNames.indexOf('standard-scene-surface-data');
      const resolveIdx = passNames.indexOf('forward-screen-depth-resolve');
      const skyIdx = passNames.indexOf('standard-skybox');
      const opaqueIdx = passNames.indexOf('standard-forward-opaque');
      const transIdx = passNames.indexOf('standard-forward-transparent');
      expect(prepassIdx).toBeGreaterThanOrEqual(0);
      expect(resolveIdx).toBeGreaterThan(prepassIdx);
      expect(skyIdx).toBeGreaterThan(resolveIdx);
      expect(opaqueIdx).toBeGreaterThan(skyIdx);
      expect(transIdx).toBeGreaterThan(opaqueIdx);

      // Compiled raster batch merges sky + opaque + transparent into ONE batch with auto-discard!
      const mergedBatch = graph?.rasterBatches.find((b) =>
        b.names.includes('standard-forward-opaque'),
      );
      expect(mergedBatch?.names).toEqual([
        'standard-skybox',
        'standard-forward-opaque',
        'standard-forward-transparent',
      ]);
      expect(mergedBatch?.colorAttachments[0]?.storeOp).toBe('discard');
      expect(mergedBatch?.colorAttachments[0]?.resolveTarget).toBe('standard-hdr-color');

      // Verify on actual GPU RHI tape!
      const captured = (await capture).unwrap();
      const tape = decodeTape(captured.bytes).unwrap();
      const parsed = parseTapeResources(tape);

      const depthResolvePass = parsed.renderPasses.find(
        (p) => p.desc.label === 'forward-screen-depth-resolve',
      );
      expect(depthResolvePass).toBeDefined();
      // Colorless pre-opaque MSAA depth resolve (0 color attachments)
      expect(
        (depthResolvePass?.desc.colorAttachments ?? []).filter((a) => a !== null),
      ).toHaveLength(0);
      expect(parsed.depthFormatOf(depthResolvePass as CapturedBeginRenderPass)).toBe(
        'depth32float',
      );

      // Exactly 1 physical MSAA color render pass covering sky + opaque + transparent with single resolve + discard!
      const msaaColorPasses = parsed.renderPasses.filter((p) => {
        const viewId = p.colorAttachmentViewHandleIds?.[0];
        const texId = typeof viewId === 'string' ? parsed.viewToTex.get(viewId) : undefined;
        return texId !== undefined && (parsed.texSamples.get(texId) ?? 1) === 4;
      });
      expect(msaaColorPasses).toHaveLength(1);
      const mergedGpuPass = msaaColorPasses[0] as CapturedBeginRenderPass;
      expect(mergedGpuPass.desc.colorAttachments?.[0]?.storeOp).toBe('discard');
      const resolveHandles = (mergedGpuPass.colorAttachmentResolveTargetHandleIds ?? []).filter(
        (id): id is string => typeof id === 'string',
      );
      expect(resolveHandles).toHaveLength(1);
      expect(parsed.renderPasses.some((p) => p.desc.label === 'standard-msaa-color-sync')).toBe(
        false,
      );

      // Center pixel: 50% green over red opaque quad -> both R and G noticeably lit
      const centerOff = (32 * size + 32) * 4;
      expect(img.pixels[centerOff] ?? 0).toBeGreaterThan(80);
      expect(img.pixels[centerOff + 1] ?? 0).toBeGreaterThan(80);
      // Corner pixel: blue skybox visible
      const cornerOff = (2 * size + 2) * 4;
      expect(img.pixels[cornerOff + 2] ?? 0).toBeGreaterThan(40);
      expect(deviceErrors).toEqual([]);
    } finally {
      offError();
      renderer.dispose();
      kernel.dispose();
      await recording.dispose();
    }
  }, 60_000);

  it('Compact Deferred standard-gbuffer/4 + SSS binds r32uint gbuffer-a at 24 B/px across 5 MRTs', async () => {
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
    const sss = createSubsurfaceScatterKernelFeature(assets, { hdrFormat: 'rgba16float' }).unwrap();
    try {
      const quad = makeQuadMesh(0.9, 0.9);
      renderer.ensureMesh({ key: 'quad', vertices: quad.vertices, indices: quad.indices }).unwrap();
      renderer
        .ensureMaterial({
          key: 'skinSss',
          baseColor: [0.85, 0.55, 0.45, 1.0],
          roughness: 0.45,
          metallic: 0.0,
          subsurfaceProfileMm: [4.0, 2.0, 1.0],
          subsurfaceScatterMask: 0.85,
        })
        .unwrap();
      sss.setParams({
        active: true,
        quality: 'low',
        radiusPx: 6,
        strength: 1.0,
        profileRgb: [4.0, 2.0, 1.0],
      });
      renderer.registerFeature(sss.feature).unwrap();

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
              color: [1, 0.95, 0.9],
              intensity: 2.5,
            },
          ],
          objects: [
            {
              entityId: 1,
              meshKey: 'quad',
              materialKey: 'skinSss',
              worldMatrix: translationMat(0, 0, 0),
            },
          ],
          readbackTicketId: 8104,
        })
        .unwrap();
      const img = (await renderer.readbackTicket(8104)).unwrap();
      (await recording.recorder.frameBoundary()).unwrap();

      const graph = renderer.inspectGraph();
      expect(graph).toBeDefined();
      const gbufA = graph?.resources.find((r) => r.name === 'gbuffer-a');
      expect(gbufA?.format).toBe('r32uint');

      const captured = (await capture).unwrap();
      const tape = decodeTape(captured.bytes).unwrap();
      const parsed = parseTapeResources(tape);

      const gbufPass = parsed.renderPasses.find((p) => p.desc.label === 'standard-gbuffer');
      expect(gbufPass).toBeDefined();
      if (gbufPass === undefined) return;
      const gbufFormats = parsed.colorFormatsOf(gbufPass);
      expect(gbufFormats).toEqual(['rgba16float', 'r32uint', 'r32uint', 'r32uint', 'r32uint']);
      const totalBytesPerPixel = gbufFormats.reduce(
        (sum, fmt) => sum + textureFormatBytesPerPixel(fmt as GPUTextureFormat),
        0,
      );
      expect(totalBytesPerPixel).toBe(24);

      // Lit SSS surface at center should be warm, visibly shaded, and non-black
      const centerOff = (32 * size + 32) * 4;
      expect(img.pixels[centerOff] ?? 0).toBeGreaterThan(80);
      expect((img.pixels[centerOff] ?? 0) > (img.pixels[centerOff + 2] ?? 0)).toBe(true);
      expect(deviceErrors).toEqual([]);
    } finally {
      offError();
      sss.dispose();
      renderer.dispose();
      kernel.dispose();
      await recording.dispose();
    }
  }, 60_000);

  it('LAYOUT_FAMILY_FORWARD_SCREEN_SHADOW binds real non-white 2D prefilterMap and non-zero sky_sh irradiance', async () => {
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

    // Distinct colors so any fallback is immediately caught:
    // - envCubeTextureId (6-layer cubemap): solid RED (255, 12, 12)
    // - envPrefilter2dTextureId (2D CubeUV PMREM): solid CYAN (12, 180, 230)
    // - envSkySh (L2 SH polynomial): constant GREEN irradiance (0.05, 0.85, 0.1)
    const cubeFaceBytes = new Uint8Array(4 * 4 * 6 * 4);
    for (let i = 0; i < 4 * 4 * 6; i++) {
      cubeFaceBytes[i * 4] = 255;
      cubeFaceBytes[i * 4 + 1] = 12;
      cubeFaceBytes[i * 4 + 2] = 12;
      cubeFaceBytes[i * 4 + 3] = 255;
    }
    const envCubeId = assets
      .createTexture(
        {
          width: 4,
          height: 4,
          arrayLayerCount: 6,
          format: TEXTURE_FORMAT_RGBA8_UNORM,
          textureBindingViewDimension: 'cube',
          label: 'test.fss.env-cube-red',
        },
        cubeFaceBytes,
      )
      .unwrap();

    const prefilterBytes = new Uint8Array(16 * 16 * 4);
    for (let i = 0; i < 16 * 16; i++) {
      prefilterBytes[i * 4] = 12;
      prefilterBytes[i * 4 + 1] = 180;
      prefilterBytes[i * 4 + 2] = 230;
      prefilterBytes[i * 4 + 3] = 255;
    }
    const envPrefilter2dId = assets
      .createTexture(
        {
          width: 16,
          height: 16,
          format: TEXTURE_FORMAT_RGBA8_UNORM,
          label: 'test.fss.prefilter-2d-cyan',
        },
        prefilterBytes,
      )
      .unwrap();

    // SkyShPolynomial: 7 vec4<f32> (28 floats).
    // dot(coeffs[c], vec4(n, 1.0)) -> coeffs[c].w is L0 constant irradiance for RGB channel c!
    const envSkySh = new Float32Array(28);
    envSkySh[3] = 0.05; // R L0
    envSkySh[7] = 0.85; // G L0
    envSkySh[11] = 0.1; // B L0
    envSkySh[27] = 1.0; // coeffs[6].w > 0.5 valid flag

    try {
      const quad = makeQuadMesh(0.42, 0.6);
      renderer.ensureMesh({ key: 'quad', vertices: quad.vertices, indices: quad.indices }).unwrap();
      renderer
        .ensureMaterial({
          key: 'pureMetal',
          baseColor: [1.0, 1.0, 1.0, 1.0],
          metallic: 1.0,
          roughness: 0.1,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'matteDielectric',
          baseColor: [1.0, 1.0, 1.0, 1.0],
          metallic: 0.0,
          roughness: 1.0,
        })
        .unwrap();

      const cam = buildCamera([0, 0, 3.0], [0, 0, 0], 50);
      const capture = recording.recorder.captureFrame();
      (await recording.recorder.frameBoundary()).unwrap();
      renderer
        .renderFrame({
          width: size,
          height: size,
          forwardScreenShadow: { enabled: true },
          envCubeTextureId: envCubeId,
          envCubeIntensity: 1.0,
          envPrefilter2dTextureId: envPrefilter2dId,
          envSkySh,
          camera: {
            ...cam,
            position: [0, 0, 3.0],
            clearColor: [0, 0, 0, 1],
            tonemap: 'none',
            exposure: 1.0,
          },
          lights: [
            {
              // Directional light pointing along +Z (away from +Z normal -> NdotL = 0)
              // activates forwardScreenShadow without contaminating pure IBL / sky_sh readback.
              id: 1,
              kind: 'directional',
              direction: [0, 0, 1],
              color: [1, 1, 1],
              intensity: 1.0,
              castShadow: true,
            },
          ],
          objects: [
            {
              entityId: 1,
              meshKey: 'quad',
              materialKey: 'pureMetal',
              worldMatrix: translationMat(-0.55, 0, 0),
            },
            {
              entityId: 2,
              meshKey: 'quad',
              materialKey: 'matteDielectric',
              worldMatrix: translationMat(0.55, 0, 0),
            },
          ],
          readbackTicketId: 8105,
        })
        .unwrap();
      const img = (await renderer.readbackTicket(8105)).unwrap();
      (await recording.recorder.frameBoundary()).unwrap();

      const graph = renderer.inspectGraph();
      const passNames = graph?.passes.map((p) => p.name) ?? [];
      expect(passNames).toContain('forward-directional-shadow');
      expect(passNames).toContain('standard-forward-opaque');

      const captured = (await capture).unwrap();
      const tape = decodeTape(captured.bytes).unwrap();
      const parsed = parseTapeResources(tape);
      const model = buildFrameModel(tape);
      expect(parsed.renderPasses.some((p) => p.desc.label === 'forward-directional-shadow')).toBe(
        true,
      );

      // Verify in RHI tape that LAYOUT_FAMILY_FORWARD_SCREEN_SHADOW bound the real 2D prefilterMap
      // at @group(2) @binding(32) and the sky_sh uniform buffer at @group(0) @binding(34).
      const fssWorks = findPassWorks(tape, model, 'standard-forward-opaque');
      expect(fssWorks.length).toBeGreaterThanOrEqual(2);
      const firstFssWork = fssWorks[0];
      const prefilterBinding = firstFssWork?.bindings.find(
        (b) => b.groupIndex === 2 && b.binding === 32,
      );
      const skyShBinding = firstFssWork?.bindings.find(
        (b) => b.groupIndex === 0 && b.binding === 34,
      );
      expect(prefilterBinding?.resourceId).toBeDefined();
      expect(skyShBinding?.resourceId).toBeDefined();
      const prefilterTexId =
        typeof prefilterBinding?.resourceId === 'string'
          ? parsed.viewToTex.get(prefilterBinding.resourceId)
          : undefined;
      const prefilterLabel =
        prefilterTexId === undefined ? undefined : parsed.texLabels.get(prefilterTexId);

      // Left pure metallic quad: reflects 2D prefilterMap (cyan: G & B strong, R low).
      // Fails if binding 32 falls back to default_white_view (R~G~B) or red envCubeTextureId (R >> B)!
      const metalOff = (32 * size + 20) * 4;
      const mr = img.pixels[metalOff] ?? 0;
      const mg = img.pixels[metalOff + 1] ?? 0;
      const mb = img.pixels[metalOff + 2] ?? 0;
      // Right pure matte dielectric quad: lit by sky_sh (green: G dominates R & B).
      // Fails if binding 34 sky_sh is zeroed (falls back to cyan prefilterMap where B > G)!
      const diffOff = (32 * size + 44) * 4;
      const dr = img.pixels[diffOff] ?? 0;
      const dg = img.pixels[diffOff + 1] ?? 0;
      const db = img.pixels[diffOff + 2] ?? 0;

      expect(
        prefilterLabel,
        `binding 32 prefilterMap bound "${String(prefilterLabel)}" instead of 2D prefilter "test.fss.prefilter-2d-cyan" (metal RGB=[${mr},${mg},${mb}], dielectric RGB=[${dr},${dg},${db}])`,
      ).toBe('test.fss.prefilter-2d-cyan');
      expect(mb, `metal RGB=[${mr},${mg},${mb}]`).toBeGreaterThan(100);
      expect(mg, `metal RGB=[${mr},${mg},${mb}]`).toBeGreaterThan(80);
      expect(mb, `metal RGB=[${mr},${mg},${mb}]`).toBeGreaterThan(mr * 2);
      expect(mg, `metal RGB=[${mr},${mg},${mb}]`).toBeGreaterThan(mr * 2);

      expect(dg, `dielectric RGB=[${dr},${dg},${db}]`).toBeGreaterThan(100);
      expect(dg, `dielectric RGB=[${dr},${dg},${db}]`).toBeGreaterThan(dr * 2);
      expect(dg, `dielectric RGB=[${dr},${dg},${db}]`).toBeGreaterThan(db * 2);
      expect(deviceErrors).toEqual([]);
    } finally {
      offError();
      assets.destroyTexture(envCubeId);
      assets.destroyTexture(envPrefilter2dId);
      renderer.dispose();
      kernel.dispose();
      await recording.dispose();
    }
  }, 60_000);
});
