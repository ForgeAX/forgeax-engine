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

it('draws TAAU output coverage for GPU-claimed LOD meshes through indirect rows', {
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
      renderPath: 'forward',
      ambientOcclusion: { enabled: false },
    }),
  );
  try {
    const plane = createPlaneGeometry(2, 2, 1, 1).unwrap();
    const lowerGuid = assets.create(plane).unwrap();
    const mesh = testAssets(world)
      .create({
        ...plane,
        lods: [{ mesh: lowerGuid, screenSize: 0.01 }],
        lodHysteresis: 0,
      })
      .unwrap();
    const material = testAssets(world)
      .create(Materials.standard({ baseColor: [1, 1, 1, 1], renderState: { cullMode: 'none' } }))
      .unwrap();
    world
      .spawn(
        { component: Transform, data: {} },
        { component: MeshFilter, data: { assetHandle: mesh } },
        { component: MeshRenderer, data: { materials: [material] } },
      )
      .unwrap();
    world
      .spawn(
        { component: Transform, data: { pos: [0, 0, 3] } },
        {
          component: Camera,
          data: {
            projection: 1,
            left: -2,
            right: 2,
            bottom: -2,
            top: 2,
            near: 0.1,
            far: 20,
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
    const frame = async (capture: boolean) => {
      world.update(1 / 60).unwrap();
      propagateTransforms(world).unwrap();
      const pending = capture ? recorder.captureFrame() : undefined;
      if (pending) (await recorder.frameBoundary()).unwrap();
      await drawReadyFrame(renderer, { source: lease });
      if (pending) (await recorder.frameBoundary()).unwrap();
      return pending;
    };
    for (let i = 0; i < 4; i++) await frame(false);
    expect(renderer.inspect().directionalShadow).toMatchObject({
      mapSize: testQuality.shadowMapSize,
      cascadeCount: testQuality.cascadeCount,
    });
    expect(renderer.inspect().perFramePassNames).toContain('standard-scene-coverage');
    const pending = await frame(true);
    if (!pending) throw new Error('Missing TAAU coverage capture');
    const tape = decodeTape((await pending).unwrap().bytes).unwrap();
    const model = buildFrameModel(tape);
    const coverage = model.works.filter(
      (work) =>
        work.pipeline.shaders.some((shader) => shader.entryPoint === 'fs_temporal_depth') &&
        JSON.stringify(tape.events[model.passes[work.passIndex]?.beginEventIndex ?? -1]).includes(
          'standard-scene-coverage',
        ),
    );
    // The direct recorder would issue drawIndexed here; the claimed LOD
    // submesh must reuse the culled GPU-driven indirect rows instead: one
    // stable row per LOD level, the unselected one with zero instances.
    expect(coverage.map((work) => work.kind)).toEqual([
      'drawIndexedIndirect',
      'drawIndexedIndirect',
    ]);
    const work = coverage.at(-1);
    if (!work) throw new Error('Missing TAAU coverage work');
    const adapter = (await webgpu.rhi.requestAdapter()).unwrap();
    const device = (
      await adapter.requestDevice(replayDeviceRequest(tape, adapter.features, adapter.limits))
    ).unwrap();
    const replay = (
      await openReplay(tape, { device, createShaderModule: webgpu.createShaderModule })
    ).unwrap();
    try {
      const attachment = (await replay.inspectWork(work.workIndex, ['pixels'])).unwrap().attachment;
      if (!attachment) throw new Error('Missing TAAU coverage readback');
      expect(attachment.format).toBe('rgba16float');
      const row = attachment.bytes.length / LOD_SIZE;
      const at = (x: number, y: number) =>
        new DataView(attachment.bytes.buffer, attachment.bytes.byteOffset).getUint16(
          y * row + x * 8 + 4,
          true,
        );
      // Output-resolution coverage: the plane spans [-1, 1] of a [-2, 2] view.
      for (const [x, y] of [
        [64, 64],
        [40, 40],
        [88, 88],
      ] as const)
        expect(at(x, y), `covered ${x},${y}`).toBeLessThan(0x8000);
      for (const [x, y] of [
        [4, 4],
        [123, 64],
        [64, 123],
      ] as const)
        expect(at(x, y), `uncovered ${x},${y}`).toBe(0xbc00);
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
