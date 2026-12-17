import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import {
  Camera,
  DirectionalLight,
  Materials,
  MeshFilter,
  MeshRenderer,
} from '@forgeax/engine-render';
import { Transform } from '@forgeax/engine-scene';
import { RhiError } from '@forgeax/engine-types/internal/rhi';
import { buildEngineShaderTemplateManifest } from '@forgeax/engine-vite-plugin-shader';
import { assert, expect, it } from 'vitest';
import { drawReadyFrame } from '../../../../scripts/test/ready-render-frame.mjs';
import { constructRuntimeRendererHost } from '../internal-renderer-host-shim';
import { offscreenCanvas } from './hdr-evidence.fixture';
import { shaderManifestUrl } from './shader-manifest-url.fixture';

const manifestUrl = shaderManifestUrl(await buildEngineShaderTemplateManifest());

it('retains directional shadow cache across unrelated assets and invalidates on caster mesh edits and submit rejection recovery', async () => {
  const target = offscreenCanvas(64);
  let reject = false;
  let rejectedSubmissions = 0;
  const fault = new RhiError({
    code: 'webgpu-runtime-error',
    expected: 'accepted test submission',
    hint: 'retry after the deliberate submit rejection',
  });

  let rawDevice: GPUDevice | undefined;
  const constructed = await constructRuntimeRendererHost(
    target.canvas,
    {
      gpuDeviceObserver: {
        deviceCreated(device) {
          rawDevice = device;
        },
      },
      deviceFaults: {
        beforeSubmit: () => {
          if (!reject) return undefined;
          rejectedSubmissions++;
          return fault;
        },
      },
    },
    { shaderManifestUrl: manifestUrl },
  );
  assert(constructed.ok, constructed.ok ? undefined : JSON.stringify(constructed.error));
  const { renderer, assets } = constructed.value;
  assert(rawDevice);
  const errors: unknown[] = [];
  const stop = renderer.subscribe((event) => {
    if (event.kind === 'error') errors.push(event.error);
  });
  let validationScope = false;
  try {
    const world = new World({ assets });
    const mesh = createBoxGeometry(1, 1, 1).unwrap();
    const handle = assets.create(mesh).unwrap();
    const material = assets.create(Materials.standard({ baseColor: [0.8, 0.2, 0.1, 1] })).unwrap();
    world
      .spawn(
        { component: Transform, data: { pos: [0, 2, 6] } },
        {
          component: Camera,
          data: { fov: Math.PI / 3, aspect: 1, near: 0.1, far: 60, antialias: 0, bloom: 0 },
        },
      )
      .unwrap();
    world
      .spawn({
        component: DirectionalLight,
        data: {
          direction: [-0.5, -0.8, -1],
          castShadow: true,
          mapSize: 64,
          cascadeCount: 1,
          shadowDistance: 30,
        },
      })
      .unwrap();
    world
      .spawn(
        { component: Transform, data: {} },
        { component: MeshFilter, data: { assetHandle: handle } },
        { component: MeshRenderer, data: { materials: [material] } },
      )
      .unwrap();
    const attached = renderer.attach(world);
    assert(attached.ok);
    const lease = attached.value;
    const draw = async () => {
      world.update(1 / 60).unwrap();
      return drawReadyFrame(renderer, { source: lease, geometryLane: 'direct' });
    };

    await draw();
    rawDevice.pushErrorScope('validation');
    validationScope = true;
    await draw();

    // 60 steady frames hit the directional shadow cache with zero errors
    for (let frame = 0; frame < 60; frame++) await draw();
    expect(
      renderer
        .inspect()
        .shadowRaster.views.some(
          (view) => view.identity.kind === 'directional' && view.cache === 'hit',
        ),
    ).toBe(true);

    // Creating an unrelated mesh asset does not invalidate the active directional shadow cache
    const other = createBoxGeometry(2, 3, 4).unwrap();
    assets.create(other).unwrap();
    expect(errors).toEqual([]);

    // Deliberate submit rejection surfaces frame-submit-rejected and recovers on next draw
    reject = true;
    await expect(draw()).rejects.toMatchObject({ code: 'render-backend-error' });
    reject = false;
    expect(rejectedSubmissions).toBe(1);
    expect(errors.length).toBeGreaterThanOrEqual(1);

    await draw();
    await draw();
    const unrelatedRaster = renderer
      .inspect()
      .shadowRaster.views.filter((view) => view.identity.kind === 'directional');
    expect(unrelatedRaster.length).toBeGreaterThan(0);
    expect(unrelatedRaster.every((view) => view.cache === 'hit' && view.drawCount === 0)).toBe(
      true,
    );

    // Editing the caster's vertex buffer invalidates the directional shadow even across a rejected submit
    const position = mesh.attributes.position;
    assert(position instanceof Float32Array);
    const [x, y, z] = position;
    assert(x !== undefined && y !== undefined && z !== undefined);
    assets
      .writeRange(handle, {
        attribute: 'position',
        first: 0,
        values: Float32Array.of(x + 0.2, y, z),
      })
      .unwrap();
    reject = true;
    await expect(draw()).rejects.toMatchObject({ code: 'render-backend-error' });
    reject = false;
    expect(rejectedSubmissions).toBe(2);

    // First accepted draw after mesh edit re-renders the directional shadow map
    await draw();
    const raster = renderer
      .inspect()
      .shadowRaster.views.filter((view) => view.identity.kind === 'directional');
    expect(raster.length).toBeGreaterThan(0);

    // Following steady frame settles back to directional shadow cache hit
    await draw();
    const settled = renderer
      .inspect()
      .shadowRaster.views.filter((view) => view.identity.kind === 'directional');
    expect(settled.length).toBe(raster.length);
    expect(settled.every((view) => view.cache === 'hit' && view.drawCount === 0)).toBe(true);

    const validation = await rawDevice.popErrorScope();
    validationScope = false;
    expect(validation).toBeNull();
    expect(rejectedSubmissions).toBe(2);
  } finally {
    reject = false;
    stop();
    try {
      if (validationScope) expect(await rawDevice.popErrorScope()).toBeNull();
    } finally {
      try {
        expect((await renderer.dispose()).ok).toBe(true);
      } finally {
        target.destroy();
      }
    }
  }
}, 120_000);
