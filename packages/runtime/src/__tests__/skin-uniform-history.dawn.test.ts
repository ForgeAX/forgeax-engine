// Real Dawn regression for GPU Skin joint upload and pose-history progression.
// Verifies cold joint palette seeding, unchanged-pose upload skipping across
// accepted submissions, and live joint pose updates on the kernel-owned device.
import { type EntityHandle, World } from '@forgeax/engine-ecs';
import { packInterleavedVertexAttributes } from '@forgeax/engine-geometry';
import { Skin } from '@forgeax/engine-geometry/skinning';
import { Camera, DirectionalLight, MeshFilter, MeshRenderer } from '@forgeax/engine-render';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import { assert, expect, it, vi } from 'vitest';
import { drawSceneFrame } from '../../../../scripts/test/ready-render-frame.mjs';
import { constructRuntimeRendererHost } from '../internal-renderer-host-shim';
import { testAssets } from './helpers/runtime-assets';
import { shaderManifestUrl } from './shader-manifest-url.fixture';

const ENGINE_MANIFEST_URL = shaderManifestUrl(
  await (await import('@forgeax/engine-vite-plugin-shader')).buildEngineShaderTemplateManifest(),
);

function spawnSkin(world: World): { readonly joint: EntityHandle } {
  const attributes = {
    position: new Float32Array([-0.75, 0, 0, 0.75, 0, 0, 0, 1.2, 0]),
    normal: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
    uv: new Float32Array([0, 0, 1, 0, 0.5, 1]),
    tangent: new Float32Array([1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1]),
    skinIndex: new Uint16Array(12),
    skinWeight: new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]),
  };
  const packed = packInterleavedVertexAttributes(attributes, 3).unwrap();
  const assets = testAssets(world);
  const mesh = assets
    .create({
      kind: 'mesh',
      vertices: packed.vertices,
      indices: new Uint16Array([0, 1, 2]),
      attributes,
      aabb: new Float32Array([-0.75, 0, 0, 0.75, 1.2, 0]),
      materialSlots: [{ slotName: 'Default' }],
      submeshes: [
        {
          indexOffset: 0,
          indexCount: 3,
          vertexCount: 3,
          materialSlot: 0,
          topology: 'triangle-list',
        },
      ],
    })
    .unwrap();
  const material = assets
    .create({
      kind: 'material',
      passes: [
        {
          name: 'Forward',
          program: { module: 'forgeax::pbr-skin' },
          renderState: { tags: { LightMode: 'Forward' }, queue: 2000 },
        },
      ],
      values: {
        baseColor: [0.2, 0.5, 0.9, 1],
        emissive: [0.2, 0.5, 0.9],
        emissiveIntensity: 1,
        metallic: 0,
        roughness: 0.6,
      },
    })
    .unwrap();
  const skeleton = assets
    .create({
      kind: 'skeleton',
      inverseBindMatrices: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
      jointCount: 1,
    })
    .unwrap();
  const joint = world.spawn({ component: Transform, data: { pos: [0, 0, 0] } }).unwrap();
  world
    .spawn({
      component: DirectionalLight,
      data: { direction: [0, 0, -1], intensity: 2, castShadow: false },
    })
    .unwrap();
  world
    .spawn(
      { component: Transform, data: {} },
      { component: MeshFilter, data: { assetHandle: mesh } },
      { component: MeshRenderer, data: { materials: [material] } },
      {
        component: Skin,
        data: { skeleton, joints: new Uint32Array([joint as unknown as number]) },
      },
    )
    .unwrap();
  world
    .spawn(
      { component: Transform, data: { pos: [0, 0.6, 4] } },
      {
        component: Camera,
        data: { fov: Math.PI / 4, aspect: 1, near: 0.1, far: 100, antialias: 0, bloom: 0 },
      },
    )
    .unwrap();
  return { joint };
}

it('advances GPU Skin joint uploads across accepted submissions and reflects pose updates', async () => {
  const uploads: number[][] = [];
  const skinBuffers = new WeakSet<GPUBuffer>();
  let rawDevice: GPUDevice | undefined;
  const target: { texture?: GPUTexture } = {};
  const canvas = {
    width: 64,
    height: 64,
    getContext: (kind: string) =>
      kind !== 'webgpu'
        ? null
        : {
            configure(descriptor: { device: GPUDevice; format?: GPUTextureFormat }) {
              target.texture ??= descriptor.device.createTexture({
                size: { width: 64, height: 64, depthOrArrayLayers: 1 },
                format: descriptor.format ?? 'rgba8unorm',
                usage: 0x10 | 0x01,
                viewFormats: ['rgba8unorm-srgb'],
              });
            },
            unconfigure() {},
            getCurrentTexture: () => target.texture,
          },
    addEventListener() {},
    removeEventListener() {},
  } as unknown as HTMLCanvasElement;
  const host = await constructRuntimeRendererHost(
    canvas,
    {
      gpuDeviceObserver: {
        deviceCreated(raw) {
          rawDevice = raw;
          const createBuffer = raw.createBuffer.bind(raw);
          raw.createBuffer = (descriptor) => {
            const buffer = createBuffer(descriptor);
            if (descriptor.label === 'kernel.4bgl.skin-joints') skinBuffers.add(buffer);
            return buffer;
          };
          const writeBuffer = raw.queue.writeBuffer.bind(raw.queue);
          raw.queue.writeBuffer = (buffer, bufferOffset, data, dataOffset, size) => {
            if (skinBuffers.has(buffer)) {
              const bytes = ArrayBuffer.isView(data)
                ? new Uint8Array(
                    data.buffer,
                    data.byteOffset + (dataOffset ?? 0),
                    size ?? data.byteLength - (dataOffset ?? 0),
                  )
                : new Uint8Array(data, dataOffset ?? 0, size);
              if (bytes.byteLength >= 64) {
                const view = new DataView(bytes.buffer, bytes.byteOffset, 64);
                uploads.at(-1)?.push(view.getFloat32(48, true));
              }
            }
            return writeBuffer(buffer, bufferOffset, data, dataOffset, size);
          };
        },
      },
    },
    { shaderManifestUrl: ENGINE_MANIFEST_URL },
  );
  if (!host.ok) throw host.error;
  assert(rawDevice, 'Dawn kernel must report its native GPUDevice');
  rawDevice.pushErrorScope('validation');
  let validationPopped = false;
  const renderer = host.value.renderer;
  const errors: unknown[] = [];
  const submissions: { presentation: 'ready' | 'pending'; tx: number[] }[] = [];
  const draw = renderer.draw.bind(renderer);
  const drawSpy = vi.spyOn(renderer, 'draw').mockImplementation((request) => {
    uploads.push([]);
    return draw(request);
  });
  const unsubscribe = renderer.subscribe((event) => {
    if (event.kind === 'error') errors.push(event.error);
    if (event.kind === 'frame-submitted')
      submissions.push({
        presentation: event.receipt.presentation,
        tx: uploads.at(-1)?.slice() ?? [],
      });
  });
  try {
    const world = new World();
    const { joint } = spawnSkin(world);
    const attached = renderer.attach(world);
    if (!attached.ok) throw attached.error;

    const readBlueAt = async (x: number, y: number): Promise<number> => {
      assert(renderer.requestObservation);
      assert(renderer.requestObservation(['final-display']).ok);
      world.update(1 / 60).unwrap();
      propagateTransforms(world).unwrap();
      const receipt = await drawSceneFrame(renderer, attached.value);
      const completed = await receipt.completed;
      if (!completed.ok) throw completed.error;
      const observed = await renderer.observe(receipt, { include: ['final-display'] });
      assert(observed.ok);
      const image = observed.value.observations?.find((o) => o.domain === 'final-display');
      assert(image);
      return image.bytes[y * image.metadata.bytesPerRow + x * 4 + 2] ?? 0;
    };

    // Frame 0 seeds the skin joint palette; frames 1 and 2 keep the pose unchanged.
    const initialCenterBlue = await readBlueAt(32, 32);
    expect(initialCenterBlue).toBeGreaterThan(80);
    for (let frame = 0; frame < 2; frame++) {
      world.update(1 / 60).unwrap();
      propagateTransforms(world).unwrap();
      const receipt = await drawSceneFrame(renderer, attached.value);
      const completed = await receipt.completed;
      if (!completed.ok) throw completed.error;
    }

    // Move the joint right so the next accepted draw uploads the updated pose and shifts pixels.
    world.set(joint, Transform, { pos: [1.1, 0, 0] }).unwrap();
    const movedLeftBlue = await readBlueAt(20, 32);
    expect(movedLeftBlue).toBeLessThan(20);
    const movedRightBlue = await readBlueAt(52, 32);
    expect(movedRightBlue).toBeGreaterThan(80);

    expect(errors).toEqual([]);
    const readyUploads = submissions
      .filter((frame) => frame.presentation === 'ready')
      .map((frame) => frame.tx);
    // Frame 0 uploads joint tx=0; unchanged frames skip re-upload; moved joint uploads tx=1.1; repeat skips.
    expect(readyUploads.length).toBe(5);
    expect(readyUploads[0]).toEqual([0]);
    expect(readyUploads[1]).toEqual([]);
    expect(readyUploads[2]).toEqual([]);
    expect(readyUploads[3]?.length).toBe(1);
    expect(readyUploads[3]?.[0]).toBeCloseTo(1.1, 4);
    expect(readyUploads[4]).toEqual([]);

    expect(await rawDevice.popErrorScope()).toBeNull();
    validationPopped = true;
    attached.value.dispose();
  } finally {
    unsubscribe();
    drawSpy.mockRestore();
    if (!validationPopped) await rawDevice.popErrorScope();
    await renderer.dispose();
    target.texture?.destroy();
  }
});
