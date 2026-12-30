import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import { halfFloat } from '@forgeax/engine-math';
import {
  Camera,
  DirectionalLight,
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

// A thin card faces the camera and the sun shines straight through it toward
// the camera, so the visible face only receives the diffuse-transmission lobe
// of `Materials.standard({ diffuseTransmission })` on the default Standard root.
// The environment case replaces the sun with a uniform sky and a black base
// colour, so the visible face carries only the transmitted environment lobe.
const FACTOR = 0.5;
const TINT = [0.4, 0.9, 0.2] as const;
const INTENSITY = 3;

type CardLighting =
  | { readonly kind: 'sun' }
  | { readonly kind: 'sky'; readonly occlusion: number | undefined };

async function backlitCardRadiance(
  renderPath: 'forward' | 'deferred',
  lighting: CardLighting = { kind: 'sun' },
): Promise<readonly number[]> {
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
  const occlusion = lighting.kind === 'sky' ? lighting.occlusion : undefined;
  const occlusionTexture =
    occlusion === undefined
      ? undefined
      : assets
          .create({
            kind: 'texture',
            shape: { viewDimension: '2d', extent: { width: 1, height: 1 } },
            format: 'rgba8unorm',
            data: new Uint8Array([Math.round(occlusion * 255), 255, 255, 255]),
            colorSpace: 'linear',
            mips: { kind: 'none' },
          })
          .unwrap();
  const material = assets
    .create(
      Materials.standard({
        baseColor: lighting.kind === 'sky' ? [0, 0, 0, 1] : [0.1, 0.2, 0.05, 1],
        metallic: 0,
        roughness: lighting.kind === 'sky' ? 1 : 0.9,
        ...(lighting.kind === 'sky' ? { specular: 0 } : {}),
        diffuseTransmission: FACTOR,
        diffuseTransmissionColor: TINT,
        ...(occlusionTexture === undefined ? {} : { occlusionTexture }),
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
  if (lighting.kind === 'sun') {
    world
      .spawn({
        component: DirectionalLight,
        data: { direction: [0, 0, 1], intensity: INTENSITY, castShadow: false },
      })
      .unwrap();
  } else {
    world.spawn({ component: Skylight, data: { intensity: 1, color: [1, 1, 1] } }).unwrap();
  }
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
      ibl: lighting.kind === 'sky',
      ambientOcclusion: { enabled: false },
    });
    if (!profile.ok) throw profile.error;
    let receipt: FrameReceipt | undefined;
    for (let frame = 0; frame < 60; frame++) {
      world.update(1 / 60).unwrap();
      propagateTransforms(world).unwrap();
      receipt = await drawReadyFrame(
        renderer,
        { source: lease },
        frame === 59 ? ['linear-hdr'] : undefined,
      );
    }
    if (receipt === undefined) throw new Error('Back-lit card frame did not complete');
    const observed = await renderer.observe(receipt, { include: ['linear-hdr'] });
    if (!observed.ok) throw observed.error;
    const observation = observed.value.observations?.find((row) => row.domain === 'linear-hdr');
    if (observation === undefined) throw new Error('Back-lit card readback is missing');
    const bytes = observation.bytes;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const offset = 32 * observation.metadata.bytesPerRow + 32 * 8;
    expect(errors).toEqual([]);
    return [0, 1, 2].map((channel) =>
      halfFloat.f16ToF32(view.getUint16(offset + channel * 2, true)),
    );
  } finally {
    stop();
    lease.dispose();
    await renderer.dispose();
    assets.dispose();
    canvas.remove();
  }
}

it('lights a back-lit diffuse-transmission card identically on Forward and Deferred', {
  timeout: 180_000,
}, async () => {
  const forward = await backlitCardRadiance('forward');
  const deferred = await backlitCardRadiance('deferred');
  // Lambertian BTDF: factor * (1 - metallic) * tint * max(-N.L, 0) / pi * E.
  const expected = TINT.map((tint) => (FACTOR * tint * INTENSITY) / Math.PI);
  for (let channel = 0; channel < 3; channel++) {
    const reference = expected[channel] ?? 0;
    // Forward is the reference evaluator; Deferred quantizes factor and tint to 8 bits.
    expect(Math.abs((forward[channel] ?? 0) - reference)).toBeLessThan(reference * 0.03 + 0.002);
    expect(Math.abs((deferred[channel] ?? 0) - (forward[channel] ?? 0))).toBeLessThan(
      reference * 0.03 + 0.002,
    );
  }
});

it('occludes the transmitted environment lobe by material AO on Forward and Deferred', {
  timeout: 240_000,
}, async () => {
  // standard SkyLightDiffuse: SubsurfaceLighting * AmbientOcclusion * SubsurfaceColor,
  // the same material and screen AO as the front indirect diffuse.
  for (const renderPath of ['forward', 'deferred'] as const) {
    const exposed = await backlitCardRadiance(renderPath, { kind: 'sky', occlusion: undefined });
    const occluded = await backlitCardRadiance(renderPath, { kind: 'sky', occlusion: 0.25 });
    for (let channel = 0; channel < 3; channel++) {
      // A uniform unit sky: E(-N) / pi = 1, so the lobe is factor * tint.
      const reference = FACTOR * (TINT[channel] ?? 0);
      const open = exposed[channel] ?? 0;
      expect(Math.abs(open - reference)).toBeLessThan(reference * 0.03 + 0.002);
      expect(Math.abs((occluded[channel] ?? 0) - open * (64 / 255))).toBeLessThan(
        reference * 0.03 + 0.002,
      );
    }
  }
});
