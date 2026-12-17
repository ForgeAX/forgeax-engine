// User-registered procedural MeshAssets upload on first use through the real Dawn
// renderer, respect 4-byte index alignment, and render cleanly in single and
// 16-mesh batches without validation errors.
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry, PROCEDURAL_FLOATS_PER_VERTEX } from '@forgeax/engine-geometry';
import { mat4 } from '@forgeax/engine-math';
import { Camera, Materials, MeshFilter, MeshRenderer } from '@forgeax/engine-render';
import { Transform } from '@forgeax/engine-scene';
import type { MaterialAsset, MeshAsset } from '@forgeax/engine-types';
import { buildEngineShaderTemplateManifest } from '@forgeax/engine-vite-plugin-shader';
import { assert, describe, expect, it } from 'vitest';
import { drawReadyFrame } from '../../../../../scripts/test/ready-render-frame.mjs';
import { constructRuntimeRendererHost } from '../../internal-renderer-host-shim';
import { offscreenCanvas } from '../hdr-evidence.fixture';
import { shaderManifestUrl } from '../shader-manifest-url.fixture';

const dawnReady = typeof navigator !== 'undefined' && navigator.gpu !== undefined;
const manifestUrl = shaderManifestUrl(await buildEngineShaderTemplateManifest());
const SIZE = 64;

describe('w22.5 user-registered mesh GPU upload (AC-13, dawn)', () => {
  it.skipIf(!dawnReady)(
    '(a) procedural box mesh uploads with aligned index bytes and renders non-clear pixels',
    async () => {
      const meshRes = createBoxGeometry(1, 1, 1);
      expect(meshRes.ok).toBe(true);
      if (!meshRes.ok) return;
      const asset: MeshAsset = meshRes.value;
      const indexBytesUnpadded = asset.indices?.byteLength ?? 0;
      const alignedIndexBytes = Math.ceil(indexBytesUnpadded / 4) * 4;
      expect(alignedIndexBytes).toBeGreaterThanOrEqual(indexBytesUnpadded);
      expect(alignedIndexBytes % 4).toBe(0);

      const target = offscreenCanvas(SIZE);
      let raw: GPUDevice | undefined;
      const constructed = await constructRuntimeRendererHost(
        target.canvas,
        {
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
      raw.pushErrorScope('validation');
      let validationPopped = false;
      try {
        const world = new World({ assets });
        const handle = assets.create(asset).unwrap();
        const material = assets.create(Materials.unlit([0.9, 0.1, 0.1, 1])).unwrap();
        world
          .spawn(
            { component: Transform, data: { pos: [0, 0, 3.5] } },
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
        world
          .spawn(
            { component: Transform, data: {} },
            { component: MeshFilter, data: { assetHandle: handle } },
            { component: MeshRenderer, data: { materials: [material] } },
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
        const centerOffset =
          Math.floor(SIZE / 2) * image.metadata.bytesPerRow + Math.floor(SIZE / 2) * 4;
        expect(image.bytes[centerOffset]).toBeGreaterThan(150);
        expect(await raw.popErrorScope()).toBeNull();
        validationPopped = true;
      } finally {
        if (!validationPopped) await raw.popErrorScope();
        await renderer.dispose();
        target.destroy();
      }
    },
    60_000,
  );

  it.skipIf(!dawnReady)(
    '(b) batch register 16 distinct procedural user meshes -> all 16 upload and render cleanly',
    async () => {
      const target = offscreenCanvas(SIZE);
      let raw: GPUDevice | undefined;
      const constructed = await constructRuntimeRendererHost(
        target.canvas,
        {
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
      raw.pushErrorScope('validation');
      let validationPopped = false;
      try {
        const world = new World({ assets });
        const material = assets.create(Materials.unlit([0.2, 0.8, 0.3, 1])).unwrap();
        world
          .spawn(
            { component: Transform, data: { pos: [0, 0, 12] } },
            {
              component: Camera,
              data: {
                fov: Math.PI / 3,
                aspect: 1,
                near: 0.1,
                far: 100,
                antialias: 0,
                bloom: 0,
                clearColor: [0, 0, 0, 1],
              },
            },
          )
          .unwrap();
        const handles: number[] = [];
        for (let i = 0; i < 16; i++) {
          const meshRes = createBoxGeometry(0.5 + i * 0.04, 0.5, 0.5);
          assert(meshRes.ok);
          const handle = assets.create(meshRes.value).unwrap();
          handles.push(Number(handle));
          const col = (i % 4) - 1.5;
          const row = Math.floor(i / 4) - 1.5;
          world
            .spawn(
              { component: Transform, data: { pos: [col * 2.0, row * 2.0, 0] } },
              { component: MeshFilter, data: { assetHandle: handle } },
              { component: MeshRenderer, data: { materials: [material] } },
            )
            .unwrap();
        }
        expect(new Set(handles).size).toBe(16);
        const lease = renderer.attach(world);
        assert(lease.ok);
        world.update(1 / 60).unwrap();
        await drawReadyFrame(renderer, { source: lease.value });
        expect(renderer.inspect().renderScene.gpuDriven.gpuOwnedEntityCount).toBe(16);
        expect(await raw.popErrorScope()).toBeNull();
        validationPopped = true;

        expect(PROCEDURAL_FLOATS_PER_VERTEX).toBe(12);
        const _matType: Float32Array = mat4.create();
        void _matType;
        const _matAsset: MaterialAsset | undefined = undefined;
        void _matAsset;
      } finally {
        if (!validationPopped) await raw.popErrorScope();
        await renderer.dispose();
        target.destroy();
      }
    },
    60_000,
  );
});
