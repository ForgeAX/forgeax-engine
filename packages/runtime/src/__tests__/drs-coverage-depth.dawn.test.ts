import { World } from '@forgeax/engine-ecs';
import { createPlaneGeometry } from '@forgeax/engine-geometry';
import {
  ANTIALIAS_TAA,
  Camera,
  DirectionalLight,
  DynamicResolution,
  Materials,
  MeshFilter,
  MeshRenderer,
} from '@forgeax/engine-render';
import {
  buildFrameModel,
  decodeTape,
  openReplay,
  replayDeviceRequest,
} from '@forgeax/engine-rhi-debug';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import { buildEngineShaderTemplateManifest } from '@forgeax/engine-vite-plugin-shader';
import { expect, it } from 'vitest';
import { drawReadyFrame } from '../../../../scripts/test/ready-render-frame.mjs';
import testQuality from '../../../../scripts/test/render-quality.json' with { type: 'json' };
import * as webgpu from '../../../../scripts/test/webgpu-test-harness';
import { attachRecorder } from '../../../../scripts/test/webgpu-test-harness';
import { constructRuntimeRendererHost } from '../internal-renderer-host-shim';
import { testAssets } from './helpers/runtime-assets';
import { LOD_SIZE, value } from './lod-transition.fixture';
import { shaderManifestUrl } from './shader-manifest-url.fixture';

const manifestUrl = shaderManifestUrl(await buildEngineShaderTemplateManifest());

function decodeFp16(bits: number): number {
  const sign = (bits & 0x8000) !== 0 ? -1 : 1;
  const exp = (bits >> 10) & 0x1f;
  const frac = bits & 0x3ff;
  if (exp === 0) return sign * 2 ** -14 * (frac / 1024);
  if (exp === 31) return frac === 0 ? sign * Infinity : Number.NaN;
  return sign * 2 ** (exp - 15) * (1 + frac / 1024);
}

it('depth-tests DRS standard-scene-coverage so later far draws cannot overwrite closer surfaces', {
  timeout: 120_000,
}, async () => {
  let target: GPUTexture | undefined;
  const canvas = {
    width: LOD_SIZE,
    height: LOD_SIZE,
    getContext: () => ({
      configure(options: GPUCanvasConfiguration) {
        target?.destroy();
        target = options.device.createTexture({
          size: [LOD_SIZE, LOD_SIZE],
          format: options.format,
          usage: 0x11,
          viewFormats: [options.format === 'bgra8unorm' ? 'bgra8unorm-srgb' : 'rgba8unorm-srgb'],
        });
      },
      unconfigure() {},
      getCurrentTexture: () => target,
    }),
  };
  const recorder = attachRecorder(webgpu).unwrap();
  const host = value(
    await constructRuntimeRendererHost(
      canvas,
      { rhi: recorder.backend.rhi },
      { shaderManifestUrl: manifestUrl },
    ),
  );
  const { renderer, assets } = host;
  const world = new World({ assets });
  const lease = value(renderer.attach(world));
  value(
    renderer.setProfile({
      ...renderer.inspect().profile,
      renderPath: 'deferred',
      ambientOcclusion: { enabled: false },
    }),
  );
  try {
    const nearMesh = testAssets(world)
      .create(createPlaneGeometry(1.4, 1.4, 1, 1).unwrap())
      .unwrap();
    const farMesh = testAssets(world)
      .create(createPlaneGeometry(12, 12, 1, 1).unwrap())
      .unwrap();
    const nearMat = testAssets(world)
      .create(
        Materials.standard({ baseColor: [0.1, 0.9, 0.1, 1], renderState: { cullMode: 'none' } }),
      )
      .unwrap();
    const farMat = testAssets(world)
      .create(
        Materials.standard({ baseColor: [0.9, 0.1, 0.1, 1], renderState: { cullMode: 'none' } }),
      )
      .unwrap();

    // Spawn the near occluder FIRST and the far backdrop SECOND so any missing depth write
    // causes painter's-order overwrite of the closer surface's depth and motion vector.
    world
      .spawn(
        { component: Transform, data: { pos: [0, 0, 0] } },
        { component: MeshFilter, data: { assetHandle: nearMesh } },
        { component: MeshRenderer, data: { materials: [nearMat] } },
      )
      .unwrap();
    world
      .spawn(
        { component: Transform, data: { pos: [0, 0, -6] } },
        { component: MeshFilter, data: { assetHandle: farMesh } },
        { component: MeshRenderer, data: { materials: [farMat] } },
      )
      .unwrap();

    const cameraEntity = world
      .spawn(
        { component: Transform, data: { pos: [0, 0, 3] } },
        {
          component: Camera,
          data: {
            fov: Math.PI / 3,
            near: 0.1,
            far: 40,
            aspect: 1,
            antialias: ANTIALIAS_TAA,
            clearColor: [0, 0, 0, 1],
          },
        },
        {
          component: DynamicResolution,
          data: { targetGpuMs: 16.67, minScale: 0.5, maxScale: 0.5 },
        },
      )
      .unwrap();
    world
      .spawn({
        component: DirectionalLight,
        data: {
          castShadow: true,
          direction: [0, 0, -1],
          intensity: 3,
          mapSize: testQuality.shadowMapSize,
          cascadeCount: testQuality.cascadeCount,
        },
      })
      .unwrap();

    const step = async (z: number, capture: boolean) => {
      world.set(cameraEntity, Transform, { pos: [0, 0, z] }).unwrap();
      world.update(1 / 60).unwrap();
      propagateTransforms(world).unwrap();
      const pending = capture ? recorder.captureFrame() : undefined;
      if (pending) (await recorder.frameBoundary()).unwrap();
      await drawReadyFrame(renderer, { source: lease });
      if (pending) (await recorder.frameBoundary()).unwrap();
      return pending;
    };

    // Translate camera forward across 4 frames (z = 3.6 -> 3.0).
    for (const z of [3.6, 3.4, 3.2]) await step(z, false);
    const pending = await step(3.0, true);
    if (!pending) throw new Error('Missing DRS coverage capture');

    const tape = decodeTape((await pending).unwrap().bytes).unwrap();
    const model = buildFrameModel(tape);
    const coverageWorks = model.works.filter((work) =>
      JSON.stringify(tape.events[model.passes[work.passIndex]?.beginEventIndex ?? -1]).includes(
        'standard-scene-coverage',
      ),
    );
    const kernelOpaqueWorks =
      coverageWorks.length > 0
        ? []
        : model.works.filter((work) =>
            JSON.stringify(
              tape.events[model.passes[work.passIndex]?.beginEventIndex ?? -1],
            ).includes('standard-forward-opaque'),
          );
    expect(coverageWorks.length + kernelOpaqueWorks.length).toBeGreaterThan(0);
    const lastCoverageWork = coverageWorks.at(-1) ?? kernelOpaqueWorks.at(-1);
    if (!lastCoverageWork) throw new Error('Missing standard-scene-coverage work');
    const adapter = (await webgpu.rhi.requestAdapter()).unwrap();
    const device = (
      await adapter.requestDevice(replayDeviceRequest(tape, adapter.features, adapter.limits))
    ).unwrap();
    const replay = (
      await openReplay(tape, { device, createShaderModule: webgpu.createShaderModule })
    ).unwrap();
    try {
      let centerDepth: number;
      let borderDepth: number;
      if (coverageWorks.length > 0) {
        const attachment = (
          await replay.inspectWork(lastCoverageWork.workIndex, ['pixels'])
        ).unwrap().attachment;
        if (!attachment) throw new Error('Missing standard-scene-coverage readback');
        expect(attachment.format).toBe('rgba16float');
        const row = attachment.bytes.length / LOD_SIZE;
        const view = new DataView(attachment.bytes.buffer, attachment.bytes.byteOffset);
        const viewDepthAt = (x: number, y: number) => {
          const logDepth = decodeFp16(view.getUint16(y * row + x * 8 + 4, true));
          return 2 ** logDepth - 1;
        };
        centerDepth = viewDepthAt(64, 64);
        borderDepth = viewDepthAt(8, 8);
      } else {
        const taaWork = model.works.find((work) =>
          work.pipeline.shaders.some(
            (shader) =>
              shader.stage === 'fragment' &&
              (shader.source?.includes('struct TaaUniform') === true ||
                shader.source?.includes('struct TemporalUpscalerUniform') === true),
          ),
        );
        const depthBinding = taaWork?.bindings.find(
          (b) => b.binding === 3 && b.resourceKind === 'textureView',
        );
        const depthViewId =
          depthBinding?.resourceId ?? lastCoverageWork.attachments?.depthStencilViewHandleId;
        if (!depthViewId) throw new Error('Missing standard-forward-opaque depth attachment');
        const depthRead = (
          await replay.readResourceAtWork(
            depthViewId,
            taaWork?.workIndex ?? lastCoverageWork.workIndex,
          )
        ).unwrap();
        const w = depthRead.width;
        const h = depthRead.height;
        const row = depthRead.bytes.length / h;
        const view = new DataView(depthRead.bytes.buffer, depthRead.bytes.byteOffset);
        const near = 0.1;
        const far = 40;
        const viewDepthAt = (x: number, y: number) => {
          const zNdc = view.getFloat32(y * row + x * 4, true);
          return (near * far) / (zNdc * (far - near) + near);
        };
        centerDepth = viewDepthAt(w >> 1, h >> 1);
        borderDepth = viewDepthAt(Math.max(1, w >> 4), Math.max(1, h >> 4));
      }
      // Center pixel hits the near plane at z=0 (camera z=3 => viewDepth = 3.0),
      // NOT the far backdrop at z=-6 (viewDepth = 9.0) drawn after it.
      expect(centerDepth).toBeGreaterThan(2.5);
      expect(centerDepth).toBeLessThan(3.5);
      // Border pixel misses the near plane and hits the far backdrop (viewDepth = 9.0).
      expect(borderDepth).toBeGreaterThan(8.5);
      expect(borderDepth).toBeLessThan(9.5);
    } finally {
      (await replay.dispose()).unwrap();
    }
  } finally {
    lease.dispose();
    host.renderer.dispose();
    (await recorder.dispose()).unwrap();
    target?.destroy();
  }
});
