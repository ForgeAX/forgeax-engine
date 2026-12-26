// A cooked `program` cloud material on the kernel render host: the author's medium function is
// compiled into the kernel trace, its parameters reach it through the frame, and a static switch
// selects its variant.

import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { quat } from '@forgeax/engine-math';
import {
  type RenderQualityLevel,
  resolveRenderQualityBudgets,
} from '@forgeax/engine-render-kernel';
import { Transform } from '@forgeax/engine-scene';
import { ok } from '@forgeax/engine-types';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createOwnedHeadlessKernel } from '../../__tests__/owned-kernel.fixture';
import { KernelRenderHost } from '../../bridge/kernel-render-host';
import { Camera, perspective } from '../../components/camera';
import { DirectionalLight } from '../../components/index';
import { VolumetricCloudLayer } from '../../components/volumetric-cloud-layer';
import { worldRenderResources } from '../../resource-scope';
import { cloudMaterialInstanceKind, cloudMaterialKind } from '../authoring/assets';
import { cloudIdentity } from '../authoring/identity';
import { cloudMediumModule, cloudRendererParameterNames } from '../authoring/renderer-program';
import {
  CLOUD_RENDERER_UNIFORM_ABI_VERSION,
  type CloudMaterialAsset,
  type CloudMaterialInstanceAsset,
  type CloudParameter,
} from '../contracts';

afterEach(() => vi.restoreAllMocks());

const SIZE = 96;

// Cloud fills the half-space on one side of the plane x = splitMeters; `flip` selects the side.
const SOURCE = `fn evaluateCloudMedium(context: CloudMediumContext, params: CloudParameters) -> CloudMediumSample {
  let side = context.positionMeters.x - params.splitMeters;
  let inside = select(side > 0.0, side < 0.0, flip);
  return CloudMediumSample(select(0.0, params.density, inside), params.tint, vec3f(0.0), 1.0);
}`;

const PARAMETERS: Record<string, CloudParameter> = {
  density: { kind: 'scalar', unit: 'm^-1', default: 0.004 },
  splitMeters: { kind: 'scalar', unit: 'm', default: 0 },
  tint: { kind: 'vector', default: [0.95, 0.95, 0.95] },
  flip: { kind: 'static', default: false },
};

/** Mean luminance of the left and right halves of an RGBA8 picture. */
function halves(pixels: Uint8Array): { left: number; right: number } {
  let left = 0;
  let right = 0;
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      const at = (y * SIZE + x) * 4;
      const value = ((pixels[at] ?? 0) + (pixels[at + 1] ?? 0) + (pixels[at + 2] ?? 0)) / 3;
      if (x < SIZE / 2) left += value;
      else right += value;
    }
  }
  const count = (SIZE * SIZE) / 2;
  return { left: left / count, right: right / count };
}

async function createScene() {
  const kernel = await createOwnedHeadlessKernel();
  const host = KernelRenderHost.create(kernel, {
    headless: true,
    outputFormat: 'rgba8unorm',
  }).unwrap();
  const assets = new AssetRegistry();
  const world = new World({ assets });
  world
    .spawn({
      component: DirectionalLight,
      data: {
        direction: new Float32Array([-0.3, -0.75, -0.5]),
        color: new Float32Array([1, 0.96, 0.88]),
        intensity: 3.5,
      },
    })
    .unwrap();
  const eye: [number, number, number] = [0, 2, 0];
  world
    .spawn(
      {
        component: Transform,
        data: {
          pos: new Float32Array(eye),
          quat: quat.fromLookAt(quat.create(), eye, [0, 12, -10], [0, 1, 0]),
        },
      },
      {
        component: Camera,
        data: {
          ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 1000 }),
          clearColor: new Float32Array([0.02, 0.04, 0.08, 1]),
        },
      },
    )
    .unwrap();
  assets.installDecoder(cloudMaterialKind, {
    decode: async ({ envelope }) => ok(envelope.payload as CloudMaterialAsset),
    prepare: (value) => ok(value),
  });
  assets.installDecoder(cloudMaterialInstanceKind, {
    decode: async ({ envelope }) => ok(envelope.payload as CloudMaterialInstanceAsset),
    prepare: (value) => ok(value),
  });
  // What the cook publishes for a textureless program material: one medium module per variant.
  const variants = [false, true].map((flip) => ({
    staticValues: { flip },
    programIdentity: `half-space-flip-${flip}`,
    artifact: `program-${Number(flip)}.wgsl`,
    compilerIdentity: 'fixture',
    programDigest: 'fixture',
    bindings: [],
    renderer: {
      uniformAbiVersion: CLOUD_RENDERER_UNIFORM_ABI_VERSION,
      artifact: `renderer-${Number(flip)}.wgsl`,
      programDigest: 'fixture',
      bindings: [],
      parameterNames: cloudRendererParameterNames(PARAMETERS),
    },
  }));
  const material = assets
    .create(cloudMaterialKind, {
      kind: 'cloud-material',
      version: 2,
      model: 'program',
      cookIdentity: 'program-cook',
      parameters: PARAMETERS,
      variants,
      rendererPrograms: Object.fromEntries(
        variants.map((variant) => [
          variant.programIdentity,
          cloudMediumModule(SOURCE, PARAMETERS, variant.staticValues),
        ]),
      ),
    } satisfies CloudMaterialAsset)
    .unwrap();
  const instanceOf = (overrides: CloudMaterialInstanceAsset['overrides']) =>
    assets
      .create(cloudMaterialInstanceKind, {
        kind: 'cloud-material-instance',
        version: 1,
        material: 'material-guid',
        parameterIdentity: cloudIdentity(PARAMETERS),
        overrides,
      } satisfies CloudMaterialInstanceAsset)
      .unwrap();
  const scope = worldRenderResources(world);
  vi.spyOn(scope, 'sourceForAsset').mockImplementation((handle) =>
    handle === material ? { guid: 'material-guid' } : { guid: `instance-${handle}` },
  );
  let ticket = 9300;
  return {
    world,
    material,
    instanceOf,
    volumeQuality(volumetrics: RenderQualityLevel) {
      host.setQualityBudgets(
        resolveRenderQualityBudgets({
          volumetrics,
          resolution: 'high',
          shadows: 'high',
          ambientOcclusion: 'high',
          reflections: 'high',
          globalIllumination: 'off',
          textures: 'high',
          shading: 'high',
        }),
      );
    },
    cloud: () => host.getSubsystemsStatus().volumetricCloud,
    async frames(count: number): Promise<Uint8Array> {
      for (let index = 1; index < count; index++)
        host.renderWorld(world, { width: SIZE, height: SIZE }).unwrap();
      ticket++;
      host.renderWorld(world, { width: SIZE, height: SIZE, readbackTicketId: ticket }).unwrap();
      return (await host.readbackTicket(ticket)).unwrap().pixels;
    },
    /** Renders one frame and reads the probe texture of diagnostic modes 1 and 2. */
    async probe(): Promise<Float32Array> {
      host.renderWorld(world, { width: SIZE, height: SIZE }).unwrap();
      const probe = host.getSubsystemsStatus().volumetricCloud.feature?.probe;
      if (probe === undefined) throw new Error('the cloud feature publishes no probe');
      ticket++;
      host
        .renderWorld(world, {
          width: SIZE,
          height: SIZE,
          extraReadbacks: [{ textureId: probe.texture, ticketId: ticket, format: 'rgba32float' }],
        })
        .unwrap();
      const { pixels } = (await host.readbackTicket(ticket)).unwrap();
      return new Float32Array(pixels.buffer.slice(pixels.byteOffset, pixels.byteOffset + 32));
    },
    dispose() {
      host.dispose();
      kernel.dispose();
    },
  };
}

describe('cooked program cloud material on the kernel render host [dawn]', () => {
  it('uses the visible path length, sample floor and reference distance in the GPU loop', async () => {
    const scene = await createScene();
    try {
      const layer = scene.world
        .spawn({
          component: VolumetricCloudLayer,
          data: {
            material: scene.material,
            materialInstance: scene.instanceOf({}) as never,
            bottomMeters: 0,
            thicknessMeters: 1000,
            traceLimitMeters: 350,
            stopTransmittance: 0,
            diagnosticMode: 2,
            diagnosticPixelX: 64,
            diagnosticPixelY: 48,
            castCloudShadows: false,
            selfShadow: false,
          },
        })
        .unwrap();
      for (const [minimum, distance, downsample, expected] of [
        [2, 15000, 4, 2],
        [16, 15000, 4, 16],
        [2, 600, 4, 56],
        [2, 600, 2, 56],
        [2, 15000, 4, 2],
      ] as const) {
        scene.world
          .set(layer, VolumetricCloudLayer, {
            viewMinSamples: minimum,
            viewDistanceToMaxSamplesMeters: distance,
            viewTraceDownsample: downsample,
          })
          .unwrap();
        const counts = await scene.probe();
        expect([...counts.subarray(0, 3)]).toEqual([expected, expected, expected]);
        expect(scene.cloud().feature?.traceSize).toEqual([SIZE / downsample, SIZE / downsample]);
      }
    } finally {
      scene.dispose();
    }
  });

  it('applies live volume tiers to a 350 metre ray without overwriting its author settings', async () => {
    const scene = await createScene();
    try {
      const owner = scene.world
        .spawn({
          component: VolumetricCloudLayer,
          data: {
            material: scene.material,
            materialInstance: scene.instanceOf({}) as never,
            bottomMeters: 0,
            thicknessMeters: 1000,
            traceLimitMeters: 350,
            viewBlueNoise: false,
            stopTransmittance: 0,
            viewSampleCountScale: 8,
            diagnosticMode: 2,
            diagnosticPixelX: 64,
            diagnosticPixelY: 48,
            castCloudShadows: true,
            shadowResolution: 32,
            selfShadow: false,
          },
        })
        .unwrap();
      for (const [tier, expected] of [
        ['low', 0],
        ['medium', 10],
        ['high', 17],
        ['low', 0],
        ['high', 17],
      ] as const) {
        scene.volumeQuality(tier);
        if (expected === 0) {
          await scene.frames(1);
          expect(scene.cloud().active).toBe(false);
          expect(scene.cloud().feature?.probe).toBeUndefined();
          expect(scene.cloud().feature?.shadow).toBeUndefined();
        } else {
          const counts = await scene.probe();
          expect([...counts.subarray(0, 3)]).toEqual([expected, expected, expected]);
        }
      }
      scene.world
        .set(owner, VolumetricCloudLayer, { viewDistanceToMaxSamplesMeters: 15000 })
        .unwrap();
      scene.volumeQuality('medium');
      expect((await scene.probe())[0]).toBe(17);
      scene.world.set(owner, VolumetricCloudLayer, { viewDistanceToMaxSamplesMeters: 0 }).unwrap();
      expect((await scene.probe())[0]).toBe(10);
    } finally {
      scene.dispose();
    }
  });

  it('traces the authored medium, follows its parameters and selects its switch variant', async () => {
    const scene = await createScene();
    try {
      const clear = halves(await scene.frames(1));
      const layer = scene.world
        .spawn({
          component: VolumetricCloudLayer,
          data: {
            material: scene.material,
            materialInstance: scene.instanceOf({}) as never,
            bottomMeters: 800,
            thicknessMeters: 2500,
          },
        })
        .unwrap();
      const authored = halves(await scene.frames(6));
      let status = scene.cloud();
      expect(status.issue).toBeUndefined();
      expect(status.active).toBe(true);
      expect(status.feature?.medium).toBe('program');
      // Cloud on one side of the plane only: that half changes (a dense layer seen from below
      // is darker than the sky), the other stays sky.
      const cloudy =
        Math.abs(authored.right - clear.right) > Math.abs(authored.left - clear.left)
          ? 'right'
          : 'left';
      const empty = cloudy === 'right' ? 'left' : 'right';
      expect(
        Math.abs(authored[cloudy] - clear[cloudy]),
        JSON.stringify({ clear, authored }),
      ).toBeGreaterThan(8);
      expect(Math.abs(authored[empty] - clear[empty])).toBeLessThan(4);

      // A parameter edit reaches the same shader: no density, no cloud.
      const set = (overrides: CloudMaterialInstanceAsset['overrides']) =>
        scene.world
          .set(layer, VolumetricCloudLayer, {
            materialInstance: scene.instanceOf(overrides),
          } as never)
          .unwrap();
      set({ density: 0 });
      const none = halves(await scene.frames(6));
      expect(scene.cloud().issue).toBeUndefined();
      expect(Math.abs(none[cloudy] - clear[cloudy]), JSON.stringify({ clear, none })).toBeLessThan(
        6,
      );

      // The static switch selects the other variant: the cloud is on the other side, which
      // faces the sun and changes less than the shaded side did.
      set({ flip: true });
      const flipped = halves(await scene.frames(6));
      status = scene.cloud();
      expect(status.issue).toBeUndefined();
      expect(status.feature?.medium).toBe('program');
      expect(
        Math.abs(flipped[empty] - clear[empty]),
        JSON.stringify({ clear, flipped }),
      ).toBeGreaterThan(8);
      expect(Math.abs(flipped[cloudy] - clear[cloudy])).toBeLessThan(4);
    } finally {
      scene.dispose();
    }
  });

  it('reports the trace facts of one pixel through diagnostic modes 1 and 2', async () => {
    const scene = await createScene();
    try {
      const spawnLayer = () =>
        scene.world
          .spawn({
            component: VolumetricCloudLayer,
            data: {
              material: scene.material,
              materialInstance: scene.instanceOf({}) as never,
              bottomMeters: 800,
              thicknessMeters: 2500,
            },
          })
          .unwrap();
      const clearSides = halves(await scene.frames(1));
      const layer = spawnLayer();
      const picture = await scene.frames(8);
      const sides = halves(picture);
      const cloudyX =
        Math.abs(sides.right - clearSides.right) > Math.abs(sides.left - clearSides.left) ? 80 : 16;
      const emptyX = SIZE - cloudyX;
      const set = (diagnosticMode: number, diagnosticPixelX: number) =>
        scene.world
          .set(layer, VolumetricCloudLayer, {
            diagnosticMode,
            diagnosticPixelX,
            diagnosticPixelY: 40,
          } as never)
          .unwrap();
      expect(scene.cloud().feature?.probe).toBeUndefined();

      // Mode 1: occupancy and the authored extinction at the witness sample.
      set(1, cloudyX);
      const density = await scene.probe();
      expect(scene.cloud().feature?.probe?.mode).toBe(1);
      expect(density[0]).toBe(1);
      expect(density[4]).toBeCloseTo(0.004, 6);
      expect(density[5]).toBeLessThan(0.5);
      set(1, emptyX);
      const clear = await scene.probe();
      expect(clear[4], JSON.stringify([...clear])).toBe(0);
      expect(clear[5]).toBe(1);

      // Mode 2: sample counts and the distance of the witness, which lies inside the layer.
      set(2, cloudyX);
      const counts = await scene.probe();
      expect(scene.cloud().feature?.probe?.mode).toBe(2);
      const [budget, traversed, fullCalls, occupied] = counts;
      expect(budget).toBeGreaterThan(0);
      expect(traversed).toBeGreaterThan(0);
      expect(traversed).toBeLessThanOrEqual(budget as number);
      expect(fullCalls).toBeGreaterThan(0);
      expect(occupied).toBeGreaterThan(0);
      expect(counts[4], JSON.stringify([...counts])).toBeGreaterThan(800);
      expect(counts[4]).toBeLessThan(20000);

      // The probe does not touch the picture, and leaves with its mode.
      const probed = await scene.frames(8);
      let difference = 0;
      for (let i = 0; i < picture.length; i++)
        difference += Math.abs((picture[i] ?? 0) - (probed[i] ?? 0));
      expect(difference / picture.length).toBeLessThan(1.5);
      set(0, 0);
      await scene.frames(1);
      expect(scene.cloud().feature?.probe).toBeUndefined();
    } finally {
      scene.dispose();
    }
  });
});
