// Cloud shadow on surfaces: a lit floor under a cloud layer, rendered by
// `KernelRenderHost.renderWorld` on a real device. The floor fills the view, so the picture's
// brightness is the sun's light on it.

import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import { quat } from '@forgeax/engine-math';
import { Materials } from '@forgeax/engine-render-kernel';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { Transform } from '@forgeax/engine-scene';
import { describe, expect, it } from 'vitest';
import {
  instanceGuid,
  materialGuid,
  programFixture,
} from '../../../../runtime/src/__tests__/helpers/volume-material';
import { createOwnedHeadlessKernel } from '../../__tests__/owned-kernel.fixture';
import { KernelRenderHost } from '../../bridge/kernel-render-host';
import { Camera, perspective, TONEMAP_NONE } from '../../components/camera';
import { DirectionalLight, MeshFilter, MeshRenderer } from '../../components/index';
import { Visibility, VisibilityStateValue } from '../../components/visibility';
import {
  VolumetricCloudLayer,
  VolumetricCloudRendering,
} from '../../components/volumetric-cloud-layer';
import { cloudMaterialInstanceKind, cloudMaterialKind } from '../authoring/assets';
import { cloudSyncPlugin } from '../plugin';

const SIZE = 64;

interface View {
  readonly eye: readonly [number, number, number];
  readonly target: readonly [number, number, number];
  readonly floorMeters: number;
  readonly far: number;
}

/** Close above the floor: the picture is one patch of ground. */
const NEAR_VIEW: View = { eye: [0, 6, 6], target: [0, 0, 0], floorMeters: 400, far: 1000 };
/** Below the cloud base, looking down across kilometres of ground; the horizon is out of view. */
const WIDE_VIEW: View = { eye: [0, 600, 0], target: [0, 0, -1200], floorMeters: 40000, far: 30000 };

async function createScene(view: View) {
  const kernel = await createOwnedHeadlessKernel();
  const host = KernelRenderHost.create(kernel, {
    renderPlugins: [standard3dBrowserPlugin(), cloudSyncPlugin],
    headless: true,
    outputFormat: 'rgba8unorm',
  }).unwrap();
  const { assets } = await programFixture(
    {
      extinction: { kind: 'scalar', unit: 'm^-1', default: view === NEAR_VIEW ? 0.0025 : 0.00065 },
      modulation: { kind: 'scalar', unit: 'm^-1', default: view === NEAR_VIEW ? 0 : 0.0006 },
    },
    { extinction: 0.00015 },
    `
    fn evaluateVolume(ctx:VolumeContext,p:VolumeParameters,d:vec4f)->VolumeSample {
      let phase = (ctx.positionMeters.x + ctx.timeSeconds * 1500.0) * (6.2831853 / 7500.0);
      let density = max(0.0,p.extinction + p.modulation * sin(phase));
      return VolumeSample(vec3f(density),vec3f(1.0),vec3f(0.0),1.0);
    }`,
  );
  const volume = (await assets.load(materialGuid, cloudMaterialKind)).unwrap();
  const sparse = (await assets.load(instanceGuid, cloudMaterialInstanceKind)).unwrap();
  const world = new World({ assets });
  const sun = world
    .spawn({
      component: DirectionalLight,
      data: {
        direction: new Float32Array([-0.3, -0.75, -0.5]),
        color: new Float32Array([1, 1, 1]),
        intensity: 2,
        cloudShadowMapResolutionScale: 1,
        cloudShadowExtentMeters: 40000,
        castCloudShadows: true,
      },
    })
    .unwrap();
  const box = createBoxGeometry(1, 1, 1).unwrap();
  const mesh = assets.create(box).unwrap();
  const material = assets
    .create(Materials.standard({ baseColor: [0.5, 0.5, 0.5, 1], roughness: 1, metallic: 0 }))
    .unwrap();
  host.registerMesh({ key: Number(mesh), vertices: box.vertices, indices: box.indices }).unwrap();
  host
    .registerMaterial({
      key: Number(material),
      baseColor: [0.5, 0.5, 0.5, 1],
      roughness: 1,
      metallic: 0,
    })
    .unwrap();
  world
    .spawn(
      {
        component: Transform,
        data: {
          pos: new Float32Array([0, -0.5, 0]),
          scale: new Float32Array([view.floorMeters, 1, view.floorMeters]),
        },
      },
      { component: MeshFilter, data: { assetHandle: mesh } },
      { component: MeshRenderer, data: { materials: [material] } },
      { component: Visibility, data: { state: VisibilityStateValue.visible } },
    )
    .unwrap();
  const eye: [number, number, number] = [...view.eye];
  world
    .spawn(
      {
        component: Transform,
        data: {
          pos: new Float32Array(eye),
          quat: quat.fromLookAt(quat.create(), eye, [...view.target], [0, 1, 0]),
        },
      },
      {
        component: Camera,
        data: {
          ...perspective({ fov: Math.PI / 4, aspect: 1, near: 0.1, far: view.far }),
          clearColor: new Float32Array([0, 0, 0, 1]),
          tonemap: TONEMAP_NONE,
        },
      },
    )
    .unwrap();
  const layer = world
    .spawn(
      {
        component: VolumetricCloudLayer,
        data: { material: volume, bottomMeters: 800, thicknessMeters: 2500 },
      },
      { component: VolumetricCloudRendering, data: { shadowSpatialFiltering: 1, timeSeconds: 0 } },
    )
    .unwrap();
  let ticket = 9400;
  const frame = async (): Promise<Uint8Array> => {
    ticket++;
    host.renderWorld(world, { width: SIZE, height: SIZE, readbackTicketId: ticket }).unwrap();
    return (await host.readbackTicket(ticket)).unwrap().pixels;
  };
  /** The picture of the floor once the layer's edit has settled. */
  type Exposure = {
    castCloudShadows: boolean;
    cloudShadowOnSurfaceStrength: number;
    timeSeconds?: number;
    sparse?: boolean;
  };
  const picture = async (data: Exposure): Promise<Uint8Array> => {
    world
      .set(sun, DirectionalLight, {
        castCloudShadows: data.castCloudShadows,
        cloudShadowOnSurfaceStrength: data.cloudShadowOnSurfaceStrength,
      })
      .unwrap();
    world.set(layer, VolumetricCloudRendering, { timeSeconds: data.timeSeconds ?? 0 }).unwrap();
    if (data.sparse) world.set(layer, VolumetricCloudLayer, { materialInstance: sparse }).unwrap();
    let pixels = await frame();
    for (let index = 0; index < 3; index++) pixels = await frame();
    return pixels;
  };
  return {
    picture,
    floor: async (data: Exposure) => brightness(await picture(data)).mean,
    cloud: () => host.getSubsystemsStatus().volumetricCloud,
    dispose() {
      host.dispose();
      kernel.dispose();
    },
  };
}

function brightness(pixels: Uint8Array): { mean: number; min: number; max: number } {
  let sum = 0;
  let min = 255;
  let max = 0;
  for (let i = 0; i < pixels.length; i += 4) {
    const value = ((pixels[i] ?? 0) + (pixels[i + 1] ?? 0) + (pixels[i + 2] ?? 0)) / 3;
    sum += value;
    min = Math.min(min, value);
    max = Math.max(max, value);
  }
  return { mean: sum / (pixels.length / 4), min, max };
}

function meanDifference(a: Uint8Array, b: Uint8Array): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += Math.abs((a[i] ?? 0) - (b[i] ?? 0));
  return sum / a.length;
}

describe('cloud shadow on surfaces [dawn]', () => {
  it('darkens a sunlit floor by the layer strength and leaves it alone when not cast', async () => {
    const scene = await createScene(NEAR_VIEW);
    try {
      const full = await scene.floor({ castCloudShadows: true, cloudShadowOnSurfaceStrength: 1 });
      expect(scene.cloud().feature?.lighting.lights[0]?.shadowResolution).toBe(256);
      // This device binds the map, so there is nothing to report.
      expect(scene.cloud().issue).toBeUndefined();
      const half = await scene.floor({ castCloudShadows: true, cloudShadowOnSurfaceStrength: 0.5 });
      const none = await scene.floor({ castCloudShadows: true, cloudShadowOnSurfaceStrength: 0 });
      const uncast = await scene.floor({
        castCloudShadows: false,
        cloudShadowOnSurfaceStrength: 1,
      });
      const values = JSON.stringify({ full, half, none, uncast });
      // An overcast layer takes a clearly visible share of the sun off the floor.
      expect(uncast - full, values).toBeGreaterThan(20);
      // Strength scales the Beer factor: half strength lies between the two.
      expect(half, values).toBeGreaterThan(full + 5);
      expect(half, values).toBeLessThan(uncast - 5);
      // This layer passes almost no sun, so half strength halves the light on the floor; the
      // output is sRGB-encoded, which turns a half into about 0.73 of the 8-bit value.
      expect(Math.abs(half - uncast * 0.5 ** (1 / 2.2)), values).toBeLessThan(4);
      // A zero strength and a layer that does not cast both leave the sun as it was.
      expect(Math.abs(none - uncast), values).toBeLessThan(0.5);
    } finally {
      scene.dispose();
    }
  });

  it('shades the ground by the cloud above each point and moves the shade with the wind', async () => {
    const scene = await createScene(WIDE_VIEW);
    try {
      // Broken cloud: the columns above the ground differ in how much cloud they hold.
      const broken = { cloudShadowOnSurfaceStrength: 1 };
      const still = await scene.picture({ ...broken, castCloudShadows: true });
      const blown = await scene.picture({
        ...broken,
        castCloudShadows: true,
        timeSeconds: 1,
      });
      const flat = await scene.picture({ ...broken, castCloudShadows: false });
      const flatBlown = await scene.picture({
        ...broken,
        castCloudShadows: false,
        timeSeconds: 1,
      });
      // Sparse cloud: some of the ground has almost none above it.
      const sparse = brightness(
        await scene.picture({
          sparse: true,
          cloudShadowOnSurfaceStrength: 1,
          castCloudShadows: true,
        }),
      );
      const shaded = brightness(still);
      const unshaded = brightness(flat);
      const values = JSON.stringify({
        shaded,
        sparse,
        unshaded,
        moved: meanDifference(still, blown),
        flatMoved: meanDifference(flat, flatBlown),
      });
      // An uncast floor is evenly lit. Under broken cloud it is darker everywhere and by
      // different amounts; under sparse cloud its clearest part is as bright as the uncast floor.
      expect(unshaded.max - unshaded.min, values).toBeLessThan(5);
      expect(shaded.max, values).toBeLessThan(unshaded.min);
      expect(shaded.max - shaded.min, values).toBeGreaterThan(40);
      expect(sparse.max, values).toBeGreaterThan(unshaded.max - 4);
      expect(sparse.min, values).toBeLessThan(unshaded.min - 15);
      // The pattern follows the cloud field; an uncast floor does not change with the wind.
      expect(meanDifference(still, blown), values).toBeGreaterThan(2);
      expect(meanDifference(flat, flatBlown), values).toBeLessThan(0.5);
    } finally {
      scene.dispose();
    }
  });
});
