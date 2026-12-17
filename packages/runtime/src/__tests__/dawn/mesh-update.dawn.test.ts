import { World } from '@forgeax/engine-ecs';
import { copyMeshAttribute } from '@forgeax/engine-geometry';
import { Camera, Materials, MeshFilter, MeshRenderer } from '@forgeax/engine-render';
import { Transform } from '@forgeax/engine-scene';
import type { MeshAsset } from '@forgeax/engine-types';
import { buildEngineShaderTemplateManifest } from '@forgeax/engine-vite-plugin-shader';
import { assert, expect, it } from 'vitest';
import { drawReadyFrame } from '../../../../../scripts/test/ready-render-frame.mjs';
import { constructRuntimeRendererHost } from '../../internal-renderer-host-shim';
import { offscreenCanvas } from '../hdr-evidence.fixture';
import { shaderManifestUrl } from '../shader-manifest-url.fixture';

const SIZE = 64;
const manifestUrl = shaderManifestUrl(await buildEngineShaderTemplateManifest());

function mesh(vertices: number, x0 = -0.6): MeshAsset {
  const positions = new Float32Array(vertices * 3);
  // First triangle keeps front-facing CCW winding even as vertex 0 shifts right;
  // when expanded to 16 vertices a second visible triangle increases pixel coverage.
  positions.set([x0, -0.6, 0, x0 + 0.8, -0.6, 0, x0 + 0.4, 0.6, 0], 0);
  if (vertices > 4) {
    positions.set([-1.3, -0.6, 0, -0.4, -0.6, 0, -0.85, 0.6, 0], 12);
  }
  const indices = vertices > 4 ? Uint16Array.of(0, 1, 2, 4, 5, 6) : Uint16Array.of(0, 1, 2);
  return {
    kind: 'mesh',
    vertices: positions,
    attributes: { position: positions },
    indices,
    submeshes: [
      {
        indexOffset: 0,
        indexCount: indices.length,
        vertexCount: vertices,
        topology: 'triangle-list',
        materialSlot: 0,
      },
    ],
    materialSlots: [{ slotName: 'Default' }],
  };
}

function countRedPixels(rgba: Uint8Array): number {
  let count = 0;
  for (let i = 0; i < rgba.length; i += 4) {
    if ((rgba[i] ?? 0) > 150 && (rgba[i + 1] ?? 255) < 80 && (rgba[i + 2] ?? 255) < 80) {
      count += 1;
    }
  }
  return count;
}

it.each([
  'same-size',
  'expansion',
  'repeated',
] as const)('updates mesh GPU residency through the real RHI (%s)', async (mode) => {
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
  const errors: unknown[] = [];
  const stop = renderer.subscribe((event) => {
    if (event.kind === 'error') errors.push(event.error);
  });
  raw.pushErrorScope('validation');
  let validationPopped = false;
  try {
    const world = new World({ assets });
    const handle = assets.create(mesh(4, -0.6)).unwrap();
    const material = assets.create(Materials.unlit([1, 0, 0, 1])).unwrap();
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

    const drawAndObserve = async () => {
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
      const rgba = new Uint8Array(SIZE * SIZE * 4);
      for (let y = 0; y < SIZE; y++) {
        rgba.set(
          image.bytes.subarray(
            y * image.metadata.bytesPerRow,
            y * image.metadata.bytesPerRow + SIZE * 4,
          ),
          y * SIZE * 4,
        );
      }
      return rgba;
    };

    const beforePixels = await drawAndObserve();
    const beforeRed = countRedPixels(beforePixels);
    expect(beforeRed).toBeGreaterThan(20);

    const frames = mode === 'repeated' ? 60 : 1;
    for (let frame = 0; frame < frames; frame++) {
      const nextX = mode === 'repeated' ? frame + 1 : 1;
      if (mode === 'expansion') {
        const replacement = mesh(16, nextX);
        assert(replacement.indices instanceof Uint16Array);
        assert(replacement.attributes.position instanceof Float32Array);
        assets.replace(handle, replacement).unwrap();
      } else {
        assets
          .writeRange(handle, {
            attribute: 'position',
            first: 0,
            values: Float32Array.of(nextX, -0.6, 0),
          })
          .unwrap();
      }
      world.update(1 / 60).unwrap();
      const drawn = renderer.draw({ source: lease.value });
      assert(drawn.ok);
      assert((await drawn.value.completed).ok);
      await raw.queue.onSubmittedWorkDone();
    }

    const afterPixels = await drawAndObserve();
    const afterRed = countRedPixels(afterPixels);
    let differing = 0;
    for (let i = 0; i < beforePixels.length; i += 4) {
      if (Math.abs((beforePixels[i] ?? 0) - (afterPixels[i] ?? 0)) > 20) differing += 1;
    }
    expect(differing).toBeGreaterThan(20);
    if (mode === 'expansion') {
      expect(afterRed).toBeGreaterThan(beforeRed);
    }

    const positions = copyMeshAttribute(assets.read(handle).unwrap(), 'position');
    assert(positions instanceof Float32Array);
    expect(positions[0]).toBe(mode === 'repeated' ? 60 : 1);
    expect(await raw.popErrorScope()).toBeNull();
    validationPopped = true;
    expect(errors).toEqual([]);
  } finally {
    stop();
    if (!validationPopped) await raw.popErrorScope();
    await renderer.dispose();
    target.destroy();
  }
}, 120_000);
