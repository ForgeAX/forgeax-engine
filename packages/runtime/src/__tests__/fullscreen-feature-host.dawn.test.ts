import { World } from '@forgeax/engine-ecs';
import { Camera } from '@forgeax/engine-render';
import { Transform } from '@forgeax/engine-scene';
import { buildEngineShaderTemplateManifest } from '@forgeax/engine-vite-plugin-shader';
import { assert, describe, expect, it } from 'vitest';
import { drawReadyFrame } from '../../../../scripts/test/ready-render-frame.mjs';
import { createFullscreenRenderFeature } from '../../../render/src/features/fullscreen';
import { createRenderer } from '../createRenderer';
import { constructRuntimeRendererHost } from '../internal-renderer-host-shim';
import { offscreenCanvas } from './hdr-evidence.fixture';
import { shaderManifestUrl } from './shader-manifest-url.fixture';

const SOURCE = `
@group(0) @binding(0) var inputTex: texture_2d<f32>;
@vertex fn vs_main(@builtin(vertex_index) index: u32) -> @builtin(position) vec4<f32> {
  let x = select(-1.0, 3.0, index == 1u);
  let y = select(-1.0, 3.0, index == 2u);
  return vec4<f32>(x, y, 0.0, 1.0);
}
@fragment fn fs_main() -> @location(0) vec4<f32> {
  let _base = textureLoad(inputTex, vec2<i32>(0, 0), 0);
  return vec4<f32>(1.0, 0.0, 1.0, 1.0) + _base * 0.0;
}`;

const feature = createFullscreenRenderFeature({
  identity: 'test::fullscreen-feature',
  source: SOURCE,
});

const manifestUrl = shaderManifestUrl(await buildEngineShaderTemplateManifest());

describe('fullscreen feature host contract', () => {
  it('keeps the effect declaration inside the producer plan', () => {
    const world = new World();
    const extracted = feature.extract({ world, view: undefined } as never);
    expect(extracted.ok).toBe(true);
    if (!extracted.ok) return;
    const planned = feature.plan(extracted.value, {
      world,
      frameNumber: 1,
      targets: [],
    } as never);
    expect(planned.ok).toBe(true);
    if (!planned.ok) return;
    expect(planned.value.work).toHaveLength(1);
    expect(planned.value.work[0]?.resources[0]).toMatchObject({
      kind: 'fullscreen-program',
      name: 'fullscreen.test--fullscreen-feature',
      source: SOURCE,
    });
    expect(planned.value.work[0]?.passes).toEqual([]);
  });

  it('rejects duplicate producer identities at host construction', async () => {
    const duplicate = createFullscreenRenderFeature({
      identity: feature.identity,
      source: SOURCE,
    });
    const target = offscreenCanvas(32);
    try {
      const host = await createRenderer(
        target.canvas as never,
        { features: [feature, duplicate] },
        { shaderManifestUrl: manifestUrl },
      );
      expect(host.ok).toBe(false);
      if (host.ok) {
        await host.value.dispose();
        return;
      }
      expect('code' in host.error ? host.error.code : undefined).toBe(
        'render-feature-registration-conflict',
      );
    } finally {
      target.destroy();
    }
  });

  it('executes the fullscreen feature through the real Dawn renderer host without errors', async () => {
    const SIZE = 32;
    const target = offscreenCanvas(SIZE);
    let raw: GPUDevice | undefined;
    const constructed = await constructRuntimeRendererHost(
      target.canvas,
      {
        features: [feature],
        gpuDeviceObserver: {
          deviceCreated(device) {
            raw = device;
          },
        },
      },
      { shaderManifestUrl: manifestUrl },
    );
    assert(constructed.ok, constructed.ok ? undefined : String(constructed.error));
    const { renderer, assets } = constructed.value;
    assert(raw);
    const errors: unknown[] = [];
    const stop = renderer.subscribe((event) => {
      if (event.kind === 'error') errors.push(event.error);
    });
    raw.pushErrorScope('validation');
    let validationPopped = false;
    try {
      const world = new World({ assets });
      world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 5] } },
          {
            component: Camera,
            data: {
              fov: Math.PI / 3,
              aspect: 1,
              near: 0.1,
              far: 50,
              antialias: 0,
              bloom: 0,
              clearColor: [0, 0, 0, 1],
            },
          },
        )
        .unwrap();
      const lease = renderer.attach(world);
      assert(lease.ok);
      world.update(1 / 60).unwrap();
      await drawReadyFrame(renderer, { source: lease.value });
      assert(renderer.requestObservation);
      assert(renderer.requestObservation(['final-display']).ok);
      const drawn = renderer.draw({ source: lease.value });
      assert(drawn.ok);
      assert((await drawn.value.completed).ok);
      const observed = await renderer.observe(drawn.value, { include: ['final-display'] });
      assert(observed.ok);
      const image = observed.value.observations?.find((o) => o.domain === 'final-display');
      assert(image);
      const center = Math.floor(SIZE / 2) * image.metadata.bytesPerRow + Math.floor(SIZE / 2) * 4;
      expect(image.bytes[center]).toBeGreaterThan(200);
      expect(image.bytes[center + 1]).toBeLessThan(50);
      expect(image.bytes[center + 2]).toBeGreaterThan(200);
      expect(renderer.inspect().featureDiagnostics).toContainEqual(
        expect.objectContaining({
          identity: feature.identity,
          status: 'active',
          latestError: undefined,
        }),
      );
      expect(await raw.popErrorScope()).toBeNull();
      validationPopped = true;
      expect(errors).toEqual([]);
    } finally {
      stop();
      if (!validationPopped) await raw.popErrorScope();
      await renderer.dispose();
      target.destroy();
    }
  }, 60_000);
});
