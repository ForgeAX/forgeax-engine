import { World } from '@forgeax/engine-ecs';
import { createMeshBuilder, createPlaneGeometry } from '@forgeax/engine-geometry';
import {
  Camera,
  DirectionalLight,
  Instances,
  Materials,
  MeshFilter,
  MeshRenderer,
} from '@forgeax/engine-render';
import type { RendererHostAssembly } from '@forgeax/engine-render/internal/host-contract';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import { expect } from 'vitest';
import { drawReadyFrame } from '../../../../scripts/test/ready-render-frame.mjs';
import { testAssets } from './helpers/runtime-assets';
import { value } from './lod-transition.fixture';
import { readPixel } from './oit.fixture';

export const INSTANCE_LOD_SIZE = 128;

const FOV = Math.PI / 3;

interface Pose {
  readonly name: string;
  readonly camera: readonly [number, number, number];
  /** Pixel -> expected level for every instance the pose must show. */
  readonly expected: readonly { readonly x: number; readonly y: number; readonly level: 0 | 1 }[];
}

/**
 * One `Instances` entity whose root sits at the origin. The near instance and
 * the far (scaled) instance straddle the threshold, so a single root-derived
 * height draws one of them at the wrong level in both camera poses: at the
 * first pose the root is near (everything LOD0), at the second it is far
 * (everything LOD1). Per-instance selection draws each at its own level.
 */
const STRADDLE_POSES: readonly Pose[] = [
  {
    name: 'start',
    camera: [0, 0, 5],
    expected: [
      { x: 31, y: 64, level: 0 },
      { x: 96, y: 64, level: 1 },
    ],
  },
  {
    // The camera moves up to the far instance; no game-side re-split.
    name: 'approached',
    camera: [11.55, 0, -27],
    expected: [{ x: 64, y: 64, level: 0 }],
  },
];

/** Level-0 planes are red, level-1 planes green. */
interface InstanceLodScenario {
  /** `MeshLodLevel.screenSize` introducing the green level. */
  readonly screenSize: number;
  /** Instance rows, column-major 4x4 each. */
  readonly transforms: Float32Array;
  readonly poses: readonly Pose[];
}

export const INSTANCE_LOD_SCENARIOS = {
  /** Near: unit plane 4 m ahead and to the left. Far: twice the size 40 m out. */
  straddle: {
    screenSize: 0.5,
    transforms: Float32Array.of(
      ...[1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -1.2, 0, 1, 1],
      ...[2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, 11.55, 0, -35, 1],
    ),
    poses: STRADDLE_POSES,
  },
  /**
   * A 12 m plane (sphere radius 8.5 m) whose LOD1 starts at screen size 1.5,
   * about 9.8 m out under the 60 degree view: still LOD0 7 m away (screen size
   * 2.1) and LOD1 13 m away while it is taller than the view (screen size 1.1).
   * A threshold above 1 is what lets a big mesh near the camera switch at all.
   */
  'large-near': {
    screenSize: 1.5,
    transforms: Float32Array.of(...[6, 0, 0, 0, 0, 6, 0, 0, 0, 0, 6, 0, 0, 0, 0, 1]),
    poses: [
      { name: 'near', camera: [0, 0, 7], expected: [{ x: 64, y: 64, level: 0 }] },
      { name: 'beyond-threshold', camera: [0, 0, 13], expected: [{ x: 64, y: 64, level: 1 }] },
    ],
  },
} as const satisfies Record<string, InstanceLodScenario>;

export async function verifyInstanceLod(
  host: RendererHostAssembly,
  options: {
    renderPath?: 'forward' | 'deferred';
    scenario?: keyof typeof INSTANCE_LOD_SCENARIOS;
  } = {},
) {
  const scenario: InstanceLodScenario = INSTANCE_LOD_SCENARIOS[options.scenario ?? 'straddle'];
  const { renderer, assets } = host;
  const world = new World({ assets });
  const lease = value(renderer.attach(world));
  const profile = renderer.inspect().profile;
  value(
    renderer.setProfile({
      ...profile,
      renderPath: options.renderPath ?? 'forward',
      ambientOcclusion: { enabled: false },
    }),
  );
  const errors: unknown[] = [];
  const off = renderer.subscribe((event) => {
    if (event.kind === 'error') errors.push(event.error);
  });
  const mesh = (low: boolean) => {
    const base = createPlaneGeometry(2, 2, low ? 1 : 4, low ? 1 : 4).unwrap();
    const count = (base.attributes.position as Float32Array).length / 3;
    const color = Float32Array.from({ length: count * 4 }, (_, i) =>
      i % 4 === (low ? 1 : 0) || i % 4 === 3 ? 1 : 0,
    );
    if (base.indices === undefined) throw new Error('Missing indexed instance LOD fixture');
    return createMeshBuilder({ attributes: { ...base.attributes, color }, indices: base.indices })
      .build()
      .unwrap();
  };
  const lower = assets.create(mesh(true)).unwrap();
  const chain = testAssets(world)
    .create({
      ...mesh(false),
      lods: [{ mesh: lower, screenSize: scenario.screenSize }],
      lodHysteresis: 0,
    })
    .unwrap();
  const material = testAssets(world)
    .create(
      Materials.standard({
        baseColor: [1, 1, 1, 1],
        roughness: 1,
        specular: 0,
        renderState: { cullMode: 'none' },
      }),
    )
    .unwrap();
  const transforms = scenario.transforms.slice();
  world
    .spawn(
      { component: Transform, data: {} },
      { component: MeshFilter, data: { assetHandle: chain } },
      { component: MeshRenderer, data: { materials: [material] } },
      { component: Instances, data: { transforms } },
    )
    .unwrap();
  const camera = world
    .spawn(
      { component: Transform, data: { pos: [0, 0, 5] } },
      {
        component: Camera,
        data: {
          fov: FOV,
          aspect: 1,
          near: 0.1,
          far: 100,
          antialias: 0,
          tonemap: 1,
          bloom: 0,
          clearColor: [0, 0, 0, 1],
        },
      },
    )
    .unwrap();
  world
    .spawn({
      component: DirectionalLight,
      data: {
        direction: [0, 0, -1],
        intensity: 3,
        castShadow: true,
        mapSize: 256,
        cascadeCount: 1,
        shadowDistance: 60,
      },
    })
    .unwrap();
  try {
    for (const pose of scenario.poses) {
      world.set(camera, Transform, { pos: [...pose.camera] }).unwrap();
      let drawn: Awaited<ReturnType<typeof drawReadyFrame>> | undefined;
      // A few frames settle residency of the lower level before sampling.
      for (let frame = 0; frame < 4; frame++) {
        world.update(1 / 60).unwrap();
        propagateTransforms(world).unwrap();
        drawn = await drawReadyFrame(
          renderer,
          { source: lease },
          frame === 3 ? ['linear-hdr'] : undefined,
        );
      }
      if (drawn === undefined) throw new Error('No instance LOD frame');
      const image = value(
        await renderer.observe(drawn, { include: ['linear-hdr'] }),
      ).observations?.find((item) => item.domain === 'linear-hdr');
      if (!image) throw new Error('Missing instance LOD pixels');
      for (const sample of pose.expected) {
        const color = readPixel(image.bytes, image.metadata, sample.x, sample.y);
        const label = `${pose.name} (${sample.x},${sample.y}) wants LOD${sample.level}: ${color}`;
        expect(color[sample.level === 0 ? 0 : 1], label).toBeGreaterThan(0.05);
        expect(color[sample.level === 0 ? 1 : 0], label).toBeLessThan(0.001);
      }
      const inspection = renderer.inspect().renderScene?.gpuDriven;
      if (!inspection) throw new Error('Missing GPU instance LOD inspection');
      // One stable indirect command per level of the one batch.
      expect(inspection.indirectDrawCount).toBe(2);
    }
    expect(errors).toEqual([]);
  } finally {
    off();
    lease.dispose();
    value(renderer.setProfile(profile));
  }
}
