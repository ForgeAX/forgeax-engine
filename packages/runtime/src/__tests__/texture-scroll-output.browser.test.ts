import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import { halfFloat } from '@forgeax/engine-math';
import {
  Camera,
  type FrameReceipt,
  Materials,
  MeshFilter,
  MeshRenderer,
  perspective,
  Skylight,
} from '@forgeax/engine-render';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import { expect, it } from 'vitest';
import { drawReadyFrame } from '../../../../scripts/test/ready-render-frame.mjs';
import { createKernelCompatRenderer } from '../createKernelCompatRenderer';

// A camera-facing card samples a horizontal 256-texel linear ramp whose slot
// scrolls at SCROLL UV per second. Under a uniform unit sky, a rough
// non-specular Standard surface outputs its base colour, so the centre pixel
// reads the ramp at u = 0.5 + fract(SCROLL * t). The World advances 1/60 s per
// frame; two frames FRAMES_APART apart must differ by SCROLL * FRAMES_APART / 60.
const SCROLL = 0.1;
const FIRST = 30;
const FRAMES_APART = 30;
const RAMP = 256;

async function scrolledCentre(renderPath: 'forward' | 'deferred'): Promise<readonly number[]> {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 64;
  document.body.append(canvas);
  const host = await createKernelCompatRenderer(canvas, {
    renderPlugins: [standard3dBrowserPlugin()],
  });
  if (!host.ok) throw host.error;
  const { renderer } = host.value;
  const errors: unknown[] = [];
  const stop = renderer.subscribe((event) => {
    if (event.kind === 'error') errors.push(event.error);
  });
  const assets = new AssetRegistry();
  const world = new World({ assets });
  const mesh = assets.create(createBoxGeometry(2, 2, 0.02).unwrap()).unwrap();
  const data = new Uint8Array(RAMP * 4);
  for (let texel = 0; texel < RAMP; texel++) data.set([texel, texel, texel, 255], texel * 4);
  const ramp = assets
    .create({
      kind: 'texture',
      shape: { viewDimension: '2d', extent: { width: RAMP, height: 1 } },
      format: 'rgba8unorm',
      data,
      colorSpace: 'linear',
      mips: { kind: 'none' },
    })
    .unwrap();
  const material = assets
    .create(
      Materials.standard({
        baseColor: [1, 1, 1, 1],
        baseColorTexture: {
          // The default material sampler repeats with linear filtering.
          texture: ramp,
          coordinates: { transform: { scroll: [SCROLL, 0] } },
        },
        metallic: 0,
        roughness: 1,
        specular: 0,
      }),
    )
    .unwrap();
  world
    .spawn(
      { component: Transform, data: {} },
      { component: MeshFilter, data: { assetHandle: mesh } },
      { component: MeshRenderer, data: { materials: [material] } },
    )
    .unwrap();
  world.spawn({ component: Skylight, data: { intensity: 1, color: [1, 1, 1] } }).unwrap();
  world
    .spawn(
      { component: Transform, data: { pos: [0, 0, 4] } },
      {
        component: Camera,
        data: {
          ...perspective({ fov: Math.PI / 3, aspect: 1 }),
          clearColor: [0, 0, 0, 1],
          tonemap: 0,
          antialias: 0,
          bloom: 0,
        },
      },
    )
    .unwrap();
  const attached = renderer.attach(world);
  if (!attached.ok) throw attached.error;
  const lease = attached.value;
  try {
    const profile = renderer.setProfile({
      ...renderer.inspect().profile,
      renderPath,
      ambientOcclusion: { enabled: false },
    });
    if (!profile.ok) throw profile.error;
    const centres: number[] = [];
    const last = FIRST + FRAMES_APART;
    for (let frame = 0; frame <= last; frame++) {
      world.update(1 / 60).unwrap();
      propagateTransforms(world).unwrap();
      const observed = frame === FIRST || frame === last;
      const receipt: FrameReceipt = await drawReadyFrame(
        renderer,
        { source: lease },
        observed ? ['linear-hdr'] : undefined,
      );
      if (!observed) continue;
      const result = await renderer.observe(receipt, { include: ['linear-hdr'] });
      if (!result.ok) throw result.error;
      const row = result.value.observations?.find((entry) => entry.domain === 'linear-hdr');
      if (row === undefined) throw new Error('Scrolling card readback is missing');
      const view = new DataView(row.bytes.buffer, row.bytes.byteOffset, row.bytes.byteLength);
      centres.push(
        halfFloat.f16ToF32(view.getUint16(32 * row.metadata.bytesPerRow + 32 * 8, true)),
      );
    }
    expect(errors).toEqual([]);
    return centres;
  } finally {
    stop();
    lease.dispose();
    await renderer.dispose();
    assets.dispose();
    canvas.remove();
  }
}

it('scrolls a Standard texture slot on the GPU at its authored rate on Forward and Deferred', {
  timeout: 240_000,
}, async () => {
  // Ramp value per UV: texel centres (i + 0.5) / 256 hold i / 255.
  const expectedStep = ((SCROLL * FRAMES_APART) / 60) * (RAMP / (RAMP - 1));
  for (const renderPath of ['forward', 'deferred'] as const) {
    const [first, second] = await scrolledCentre(renderPath);
    if (first === undefined || second === undefined) throw new Error('missing frames');
    // No wrap across the two samples: the ramp stays inside one period.
    expect(first).toBeGreaterThan(0.5);
    expect(second).toBeLessThan(1);
    expect(Math.abs(second - first - expectedStep)).toBeLessThan(0.006);
  }
});
