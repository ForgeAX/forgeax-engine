// The World's `mode-projected-gravity/1` ocean patch through `renderWorld` on a real device:
// wave impulses travel as linear gravity waves, and a query region comes back to the patch as
// heights. Both are compared with the same waves summed mode by mode on the CPU.

import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import { quat } from '@forgeax/engine-math';
import { Collider } from '@forgeax/engine-physics';
import { createRenderKernel } from '@forgeax/engine-render-kernel';
import { createShaderModuleImmediate, rhi as webgpuRhi } from '@forgeax/engine-rhi-webgpu';
import {
  propagateTransforms,
  Transform,
  WaterBodyInstance,
  WaterDispersiveMotion,
  WaterShallowCollider,
} from '@forgeax/engine-scene';
import {
  WATER_SYSTEM_RESOURCE,
  type WaterAdvancedRecipe,
  type WaterBodyAsset,
  WaterSystem,
  waterOceanPatchOutputNames,
} from '@forgeax/engine-water';
import { describe, expect, it } from 'vitest';
import { Camera, perspective } from '../../components/camera';
import { DirectionalLight } from '../../components/directional-light';
import { MeshFilter } from '../../components/mesh-filter';
import { MeshRenderer } from '../../components/mesh-renderer';
import { renderFeatureTextureSource } from '../../features/texture-source';
import { Materials } from '../../materials';
import { KernelRenderHost } from '../kernel-render-host';

const N = 32;
const LENGTH = 32;
const DEPTH = 4;
const GRAVITY = 9.81;
const DAMPING = 0.35;
const CENTER = [4, -2] as const;
const RECIPE: WaterAdvancedRecipe = {
  guid: '019ffa97-7000-7000-8000-000000000021',
  contentVersion: 'sha256:ocean-gravity-test',
  asset: {
    kind: 'water-simulation-recipe',
    system: 'water-advanced',
    configurationVersion: 1,
    enabledFeatures: ['oceanPatch'],
    materialGuids: [],
    textureGuids: [],
    oceanPatchConfig: {
      algorithm: 'mode-projected-gravity/1',
      fftResolution: N,
      domainLengthM: LENGTH,
      centerXZ: CENTER,
      baseHeightM: 0,
      referenceDepthM: DEPTH,
      gravityMPerSec2: GRAVITY,
      sourceSlabBoundariesM: [-4, -3, -2, -1, 0],
      collisions: {
        kind: 'simple',
        collisionGroups: 0xffffffff,
        maxElements: 10,
        fieldStepM: 0.1,
        maximumFieldSamplesPerColumn: 128,
      },
      maximumIntervalSeconds: 0.2,
      boundary: { kind: 'periodic' },
      foam: { slopeThreshold: 0.1, emissionPerSecond: 1, decayPerSecond: 0.1 },
      normalRtFormat: 'rgba32float',
      gridMesh: null,
    },
  },
};
const DETAIL_NOISE = '019ffa97-7000-7000-8000-000000000031';
/** The same patch with the version 2 visual normal detail field. */
const DETAILED: WaterAdvancedRecipe = {
  ...RECIPE,
  contentVersion: 'sha256:ocean-gravity-test-detail',
  asset: {
    ...RECIPE.asset,
    configurationVersion: 2,
    textureGuids: [DETAIL_NOISE],
    oceanPatchConfig: {
      ...RECIPE.asset.oceanPatchConfig,
      visualNormalDetailFft: {
        noiseTextureGuid: DETAIL_NOISE,
        fftResolution: 64,
        domainLengthM: 24,
        normalDomainSizeM: 24,
        gravityMPerSec2: GRAVITY,
        phillipsAmplitude: 3e-4,
        windAngleDegrees: 45,
        windSpeedMPerSec: 8,
        windAlignment: 4,
        timeScale: 1,
        slosh: 0.5,
        normalRtFormat: 'rgba16float',
      },
    },
  } as WaterAdvancedRecipe['asset'],
};
const BINDING = {
  worldIdentity: 'world',
  bodyGuid: 'body',
  bodyGeneration: 1,
  maximumAgeSeconds: 0.2,
};

type Impulse = { positionXZ: readonly [number, number]; radiusM: number; velocity: number };

/** The height at a field cell `seconds` after the impulses, summed over the same modes. */
function expected(cell: readonly [number, number], impulses: readonly Impulse[], seconds: number) {
  const spacing = LENGTH / N;
  const atX = CENTER[0] + (cell[0] + 0.5 - N / 2) * spacing;
  const atZ = CENTER[1] + (cell[1] + 0.5 - N / 2) * spacing;
  let height = 0;
  for (const impulse of impulses) {
    const r2 = impulse.radiusM ** 2;
    for (let a = 1 - N / 2; a < N / 2; a++) {
      for (let b = 1 - N / 2; b < N / 2; b++) {
        if (a === 0 && b === 0) continue;
        const kx = (2 * Math.PI * a) / LENGTH;
        const kz = (2 * Math.PI * b) / LENGTH;
        const k = Math.hypot(kx, kz);
        const omega = Math.sqrt(GRAVITY * k * Math.tanh(k * DEPTH));
        const amplitude =
          ((impulse.velocity * Math.PI * r2 * r2 * k * k) / LENGTH ** 2) *
          Math.exp(-0.5 * k * k * r2);
        height +=
          ((amplitude * Math.sin(omega * seconds)) / omega) *
          Math.exp(-DAMPING * seconds) *
          Math.cos(kx * (atX - impulse.positionXZ[0]) + kz * (atZ - impulse.positionXZ[1]));
      }
    }
  }
  return height;
}

/** A change of height with an impulse's profile, made `seconds` before the field is read. */
type HeightSource = { at: readonly [number, number]; heightM: number; seconds: number };

/** The field of height sources, each of `radiusM`, at every cell: the same sum as `expected`. */
function expectedHeights(sources: readonly HeightSource[], radiusM: number): Float64Array {
  const out = new Float64Array(N * N);
  const spacing = LENGTH / N;
  const r2 = radiusM ** 2;
  for (let a = 1 - N / 2; a < N / 2; a++) {
    for (let b = 1 - N / 2; b < N / 2; b++) {
      if (a === 0 && b === 0) continue;
      const kx = (2 * Math.PI * a) / LENGTH;
      const kz = (2 * Math.PI * b) / LENGTH;
      const k = Math.hypot(kx, kz);
      const omega = Math.sqrt(GRAVITY * k * Math.tanh(k * DEPTH));
      const shape = ((Math.PI * r2 * r2 * k * k) / LENGTH ** 2) * Math.exp(-0.5 * k * k * r2);
      // The coefficient of this mode as cosine and sine parts about the world origin.
      let re = 0;
      let im = 0;
      for (const source of sources) {
        const amplitude =
          source.heightM *
          shape *
          Math.cos(omega * source.seconds) *
          Math.exp(-DAMPING * source.seconds);
        const phase = kx * source.at[0] + kz * source.at[1];
        re += amplitude * Math.cos(phase);
        im += amplitude * Math.sin(phase);
      }
      for (let z = 0; z < N; z++) {
        for (let x = 0; x < N; x++) {
          const phase =
            kx * (CENTER[0] + (x + 0.5 - N / 2) * spacing) +
            kz * (CENTER[1] + (z + 0.5 - N / 2) * spacing);
          out[z * N + x] = (out[z * N + x] ?? 0) + re * Math.cos(phase) + im * Math.sin(phase);
        }
      }
    }
  }
  return out;
}

function halfToFloat(bits: number): number {
  const exponent = (bits >> 10) & 0x1f;
  const fraction = bits & 0x3ff;
  const sign = bits & 0x8000 ? -1 : 1;
  if (exponent === 0) return sign * 2 ** -14 * (fraction / 1024);
  if (exponent === 31) return fraction ? Number.NaN : sign * Number.POSITIVE_INFINITY;
  return sign * 2 ** (exponent - 15) * (1 + fraction / 1024);
}

/** Width in meters, and in cells, of the absorbing band: longer than the waves it takes out. */
const BAND = 8;
/** The same patch with a band along its edge that takes waves out. */
const ABSORBING: WaterAdvancedRecipe = {
  ...RECIPE,
  guid: '019ffa97-7000-7000-8000-000000000022',
  asset: {
    ...RECIPE.asset,
    oceanPatchConfig: {
      ...RECIPE.asset.oceanPatchConfig,
      boundary: { kind: 'absorbing', widthM: BAND, dampingPerSecond: 3 },
    },
  } as WaterAdvancedRecipe['asset'],
};

async function createScene(recipe: WaterAdvancedRecipe = RECIPE) {
  const adapter = (await webgpuRhi.requestAdapter()).unwrap();
  const device = (await adapter.requestDevice()).unwrap();
  const kernel = (
    await createRenderKernel({
      device,
      createShaderModuleImmediate: (d, desc) => createShaderModuleImmediate(d, desc),
    })
  ).unwrap();
  const host = KernelRenderHost.create(kernel, {
    headless: true,
    outputFormat: 'rgba8unorm',
  }).unwrap();
  const world = new World({ assets: new AssetRegistry() });
  const water = new WaterSystem(() => undefined);
  world.insertResource(WATER_SYSTEM_RESOURCE, water);
  const eye: [number, number, number] = [0, 2, 5];
  world
    .spawn(
      {
        component: Transform,
        data: {
          pos: new Float32Array(eye),
          quat: quat.fromLookAt(quat.create(), eye, [0, 0, 0], [0, 1, 0]),
        },
      },
      {
        component: Camera,
        data: { ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 100 }) },
      },
    )
    .unwrap();
  const patch = water.requestOceanPatch(recipe).unwrap();
  const native = {};
  let step = 0;
  return {
    host,
    patch,
    world,
    /** The native time of the last frame. */
    time: () => step / 60,
    /** One native step of 1/60 s and one rendered frame. */
    frame() {
      step++;
      patch.update(1 / 60).unwrap();
      patch.bindNativeSourceTime(native, step / 60, step).unwrap();
      host.renderWorld(world, { width: 32, height: 32 }).unwrap();
    },
    /** The foam of the field's cells as the device holds it now. */
    async foam(): Promise<Float32Array> {
      const texture = host.waterOceanField()?.foam;
      if (texture === undefined) throw Error('no foam output');
      host
        .renderWorld(world, {
          width: 32,
          height: 32,
          extraReadbacks: [{ textureId: texture, ticketId: 9960, format: 'rgba16float' }],
        })
        .unwrap();
      const pixels = (await host.readbackTicket(9960)).unwrap().pixels;
      const texels = new Uint16Array(pixels.buffer, pixels.byteOffset, pixels.byteLength >> 1);
      return Float32Array.from({ length: N * N }, (_, at) => halfToFloat(texels[at * 4] ?? 0));
    },
    /** Lets readbacks of submitted frames reach the patch. */
    async settle() {
      for (let turn = 0; turn < 20; turn++) await new Promise((done) => setTimeout(done, 5));
    },
    dispose() {
      host.dispose();
      kernel.dispose();
    },
  };
}

type Field = NonNullable<NonNullable<ReturnType<WaterSystem['oceanPatch']>>>;
function tile(patch: Field) {
  const field = patch.queryFeedbackSnapshot(BINDING.bodyGuid)?.field;
  if (field === undefined) throw Error('no accepted query field');
  return field;
}

const SURFACE_MATERIAL = '019ffa97-7000-7000-8000-000000000029';

function flatBody(): WaterBodyAsset {
  const point = (inputKey: number, x: number, z: number) => ({
    inputKey,
    interpolationMode: 'linear' as const,
    rotationQuat: [0, 0, 0, 1] as const,
    positionM: [x, 0, z] as const,
    arriveTangentM: [0, 0, 0] as const,
    leaveTangentM: [0, 0, 0] as const,
    up: [0, 1, 0] as const,
    rollAngle: 0,
    angleUnit: 'degrees' as const,
    widthM: 8,
    depthM: 4,
    velocityMPerSec: 0,
    audioIntensity: 0,
  });
  return {
    kind: 'water-body',
    type: 'ocean',
    spline: {
      closed: true,
      points: [point(0, -32, -32), point(1, 32, -32), point(2, 32, 32), point(3, -32, 32)],
      interpolationVersion: 'water-spline/2',
    },
    baseHeightM: 0,
    overlapPriority: 0,
    maxWaveHeightM: 0,
    surfaceMaterialGuid: SURFACE_MATERIAL,
    flags: { affectsWaterInfo: true, affectsWaterMesh: true, affectsLandscape: false },
    collision: { type: 'none', enabled: false },
    queryFootprint: [
      [-32, -32],
      [32, -32],
      [32, 32],
      [-32, 32],
    ],
    oceanExtentM: [64, 64],
    oceanCenterM: [0, 0],
  };
}

/**
 * A lit water body seen from straight above, half a second after an impulse at `impulseX`. Its
 * material names the patch's normal in the shallow slot, or a texture nobody publishes.
 */
async function surfacePicture(
  named: boolean,
  impulseX: number,
  view: 'above' | 'low' = 'above',
  foam = false,
  /** Moves the view from above along x. */
  shiftX = 0,
  /** Runs the version 2 recipe; 'named' also gives its detail field to the material. */
  detail: 'off' | 'runs' | 'named' = 'off',
): Promise<Uint8Array> {
  const adapter = (await webgpuRhi.requestAdapter()).unwrap();
  const device = (await adapter.requestDevice()).unwrap();
  const kernel = (
    await createRenderKernel({
      device,
      createShaderModuleImmediate: (d, desc) => createShaderModuleImmediate(d, desc),
    })
  ).unwrap();
  const host = KernelRenderHost.create(kernel, {
    headless: true,
    outputFormat: 'rgba8unorm',
  }).unwrap();
  try {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    const water = new WaterSystem(() => undefined);
    world.insertResource(WATER_SYSTEM_RESOURCE, water);
    const names = waterOceanPatchOutputNames(RECIPE.guid, world.identity);
    // As in the wind-spectrum test: without a cook, the admitted material value is supplied
    // where the water surface reads the material.
    const material = assets.create(Materials.standard({ baseColor: [1, 1, 1, 1] })).unwrap();
    const patchValues = {
      waterShallowNormalTexture: {
        source: renderFeatureTextureSource(named ? names.materialNormal : 'not-published'),
      },
      ...(foam
        ? { waterShallowFoamTexture: { source: renderFeatureTextureSource(names.foam) } }
        : {}),
      ...(detail === 'named'
        ? { NormalDetailTex: { source: renderFeatureTextureSource(names.visualNormal) } }
        : {}),
    };
    type Snapshot = {
      read(handle: number): {
        ok: boolean;
        value?: { values?: object; staticSwitches?: object };
      };
      dispose(): void;
    };
    const registry = assets as unknown as {
      findByGuid: (guid: string) => unknown;
      snapshot: (handle: unknown) => { ok: boolean; value: Snapshot };
    };
    registry.findByGuid = (guid) => (guid === SURFACE_MATERIAL ? material : undefined);
    const snapshot = registry.snapshot.bind(assets);
    registry.snapshot = (handle) => {
      const taken = snapshot(handle);
      if (!taken.ok || Number(handle) !== Number(material)) return taken;
      const inner = taken.value;
      return {
        ok: true,
        value: {
          read(target) {
            const read = inner.read(target);
            return read.ok && read.value !== undefined
              ? {
                  ok: true,
                  value: {
                    ...read.value,
                    values: { ...read.value.values, ...patchValues },
                    staticSwitches: {
                      ...read.value.staticSwitches,
                      waterVisualNormalDetail: detail === 'named',
                    },
                  },
                }
              : read;
          },
          dispose: () => inner.dispose(),
        },
      };
    };
    world
      .spawn({
        component: DirectionalLight,
        data: {
          direction: new Float32Array([-0.3, -0.85, -0.4]),
          color: new Float32Array([1, 0.98, 0.92]),
          intensity: 2.5,
        },
      })
      .unwrap();
    world
      .spawn(
        { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
        { component: WaterBodyInstance, data: { body: assets.create(flatBody()).unwrap() } },
      )
      .unwrap();
    // `above`: straight down on the patch centre; +x is to the right of the picture.
    // `low`: from just over the water along +x, at a red post standing on the still surface
    // beyond the impulse, so only raised water can come between the eye and the post.
    const low = view === 'low';
    if (low)
      world
        .spawn(
          {
            component: Transform,
            data: {
              pos: new Float32Array([CENTER[0] + 7, 0.3, CENTER[1]]),
              scale: new Float32Array([0.2, 0.6, 5]),
            },
          },
          {
            component: MeshFilter,
            data: { assetHandle: assets.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap() },
          },
          {
            component: MeshRenderer,
            data: { materials: [assets.create(Materials.unlit([1, 0, 0, 1])).unwrap()] },
          },
        )
        .unwrap();
    const eye: [number, number, number] = low
      ? [CENTER[0] - 7, 0.45, CENTER[1]]
      : [CENTER[0] + shiftX, 26, CENTER[1]];
    const target: [number, number, number] = low
      ? [CENTER[0] + 7, 0.3, CENTER[1]]
      : [CENTER[0] + shiftX, 0, CENTER[1]];
    world
      .spawn(
        {
          component: Transform,
          data: {
            pos: new Float32Array(eye),
            quat: quat.fromLookAt(quat.create(), eye, target, low ? [0, 1, 0] : [0, 0, -1]),
          },
        },
        {
          component: Camera,
          data: {
            ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 100 }),
            clearColor: new Float32Array([0.5, 0.6, 0.8, 1]),
          },
        },
      )
      .unwrap();
    const patch = water.requestOceanPatch(detail === 'off' ? RECIPE : DETAILED).unwrap();
    const native = {};
    const frame = (step: number, readbackTicketId?: number) => {
      patch.update(1 / 60).unwrap();
      patch.bindNativeSourceTime(native, step / 60, step).unwrap();
      host
        .renderWorld(world, {
          width: 128,
          height: 128,
          elapsedSeconds: step / 60,
          readbackTicketId,
        })
        .unwrap();
    };
    for (let step = 1; step <= 3; step++) frame(step);
    patch
      .enqueueWaveImpulse({
        positionXZ: [impulseX, CENTER[1]],
        radiusM: 2.5,
        velocityImpulseMps: 8,
        timeSeconds: 3 / 60,
      })
      .unwrap();
    for (let step = 4; step <= 32; step++) frame(step);
    expect(host.inspectWaterOcean().consumers).toBe(named ? 1 : 0);
    frame(33, 9950);
    return (await host.readbackTicket(9950)).unwrap().pixels;
  } finally {
    host.dispose();
    kernel.dispose();
  }
}

describe('gravity-wave ocean patch [dawn]', () => {
  it('draws the waves on the water surface where they are in the world', async () => {
    // Columns of the picture whose pixels differ from the undisturbed surface, as a centroid.
    const centroid = (a: Uint8Array, b: Uint8Array) => {
      let count = 0;
      let sum = 0;
      for (let at = 0; at < a.length; at += 4) {
        const differs =
          Math.abs((a[at] ?? 0) - (b[at] ?? 0)) +
            Math.abs((a[at + 1] ?? 0) - (b[at + 1] ?? 0)) +
            Math.abs((a[at + 2] ?? 0) - (b[at + 2] ?? 0)) >
          6;
        if (!differs) continue;
        count++;
        sum += (at / 4) % 128;
      }
      return { count, column: count === 0 ? Number.NaN : sum / count };
    };
    const plain = await surfacePicture(false, CENTER[0] + 8);
    const right = centroid(plain, await surfacePicture(true, CENTER[0] + 8));
    const left = centroid(plain, await surfacePicture(true, CENTER[0] - 8));
    const report = JSON.stringify({ right, left });
    // The light comes from one side, so the two disturbances are not equally bright.
    expect(right.count, report).toBeGreaterThan(40);
    expect(left.count, report).toBeGreaterThan(40);
    // 8 m either side of the centre under this camera is about 34 pixels from column 64.
    expect(right.column, report).toBeGreaterThan(64 + 20);
    expect(left.column, report).toBeLessThan(64 - 20);
  }, 120_000);

  it('raises the water surface by the height of the field', async () => {
    // Pixels that still show the red post.
    const red = (pixels: Uint8Array) => {
      let count = 0;
      for (let at = 0; at < pixels.length; at += 4)
        if ((pixels[at] ?? 0) > 150 && (pixels[at + 1] ?? 0) < 90 && (pixels[at + 2] ?? 0) < 90)
          count++;
      return count;
    };
    // A material that does not read the field leaves the surface flat under the post.
    const flat = red(await surfacePicture(false, CENTER[0], 'low'));
    const raised = red(await surfacePicture(true, CENTER[0], 'low'));
    const report = JSON.stringify({ flat, raised });
    expect(flat, report).toBeGreaterThan(100);
    // Shading alone cannot reach the post, which stands above the still surface.
    expect(Math.abs(flat - raised), report).toBeGreaterThan(flat * 0.1);
  }, 120_000);

  it('carries wave impulses as linear gravity waves and returns the queried heights', async () => {
    const scene = await createScene();
    try {
      const { patch } = scene;
      patch.configureQueryFeedback(BINDING);
      const ask = () => patch.requestQueryRegion(BINDING.bodyGuid, 1, [[6, 0, -1]]);
      for (let index = 0; index < 3; index++) scene.frame();
      expect(patch.inspect().state.status).toBe('ready');
      expect(scene.host.inspectWaterOcean().issues).toEqual([]);

      // Still water reads back flat.
      ask();
      scene.frame();
      await scene.settle();
      const still = tile(patch);
      expect(still.size).toEqual([N, N]);
      expect(Math.max(...Array.from(still.heightsM, Math.abs))).toBe(0);

      const impulses: Impulse[] = [
        { positionXZ: [6, -1], radiusM: 2.5, velocity: 1.5 },
        { positionXZ: [-3, 4.25], radiusM: 3.5, velocity: -0.8 },
      ];
      const start = scene.time();
      for (const impulse of impulses)
        patch
          .enqueueWaveImpulse({
            positionXZ: impulse.positionXZ,
            radiusM: impulse.radiusM,
            velocityImpulseMps: impulse.velocity,
            timeSeconds: start,
          })
          .unwrap();
      for (let index = 0; index < 45; index++) {
        ask();
        scene.frame();
        if (index % 3 === 2) await scene.settle();
      }
      await scene.settle();
      const moved = tile(patch);
      const seconds = moved.timeSeconds - start;
      expect(seconds).toBeGreaterThan(0.5);
      let worst = 0;
      let peak = 0;
      let sum = 0;
      for (let z = 0; z < N; z++) {
        for (let x = 0; x < N; x++) {
          const cell = [(moved.offset[0] + x) % N, (moved.offset[1] + z) % N] as const;
          const want = expected(cell, impulses, seconds);
          const got = moved.heightsM[z * N + x] ?? Number.NaN;
          worst = Math.max(worst, Math.abs(got - want));
          peak = Math.max(peak, Math.abs(want));
          sum += got;
        }
      }
      // The waves are well above the comparison error, and they added no water.
      expect(peak).toBeGreaterThan(0.05);
      expect(worst, JSON.stringify({ worst, peak, seconds })).toBeLessThan(peak * 0.01);
      expect(Math.abs(sum / (N * N))).toBeLessThan(peak * 1e-3);
      const inspection = patch.inspect().queryFeedback;
      expect(inspection.error).toBeUndefined();
      expect(inspection.completed).toBeGreaterThan(3);
      expect(inspection.inFlight).toBeLessThanOrEqual(3);
      expect(scene.host.inspectWaterOcean().feature?.evolves).toBeGreaterThan(45);

      // A reset returns to still water.
      patch.reset();
      for (let index = 0; index < 3; index++) {
        ask();
        scene.frame();
        await scene.settle();
      }
      expect(Math.max(...Array.from(tile(patch).heightsM, Math.abs))).toBe(0);
    } finally {
      scene.dispose();
    }
  });

  it.each([
    ['a periodic', RECIPE],
    ['an absorbing', ABSORBING],
  ] as const)("leaves a receiver's own waves out of its plane in %s field and refuses a receiver without a field", async (_name, recipe) => {
    const scene = await createScene(recipe);
    try {
      const { patch } = scene;
      patch.configureQueryFeedback(BINDING);
      const quiet = { entity: 7, generation: 1 };
      const loud = { entity: 9, generation: 2 };
      const ask = () => {
        patch.requestQueryRegion(BINDING.bodyGuid, 1, [[6, 0, -1]], quiet);
        patch.requestQueryRegion(BINDING.bodyGuid, 1, [[6, 0, -1]], loud);
      };
      for (let index = 0; index < 3; index++) scene.frame();
      const outside: Impulse = { positionXZ: [6, -1], radiusM: 2.5, velocity: 1.5 };
      const own: Impulse = { positionXZ: [1, 3], radiusM: 3, velocity: -1.2 };
      const start = scene.time();
      for (const [impulse, sourceReceiver] of [
        [outside, undefined],
        [own, loud],
      ] as const)
        patch
          .enqueueWaveImpulse({
            positionXZ: impulse.positionXZ,
            radiusM: impulse.radiusM,
            velocityImpulseMps: impulse.velocity,
            timeSeconds: start,
            ...(sourceReceiver === undefined ? {} : { sourceReceiver }),
          })
          .unwrap();
      for (let index = 0; index < 36; index++) {
        ask();
        scene.frame();
        if (index % 3 === 2) await scene.settle();
      }
      await scene.settle();
      expect(scene.host.inspectWaterOcean().issues).toEqual([]);
      const field = tile(patch);
      expect(field.receivers).toEqual([quiet, loud]);
      const seconds = field.timeSeconds - start;
      const plane = (index: number) =>
        Array.from(field.heightsM).slice(index * N * N, (index + 1) * N * N);
      expect(field.heightsM.length).toBe(3 * N * N);
      // The quiet receiver meets every wave; the loud one meets all but its own.
      expect(plane(1)).toEqual(plane(0));
      let worstWhole = 0;
      let worstOutside = 0;
      let ownPeak = 0;
      for (let z = 0; z < N; z++) {
        for (let x = 0; x < N; x++) {
          const cell = [(field.offset[0] + x) % N, (field.offset[1] + z) % N] as const;
          // Inside the band an absorbing field differs from the periodic sum by design.
          if (
            recipe === ABSORBING &&
            Math.min(cell[0], cell[1], N - 1 - cell[0], N - 1 - cell[1]) < BAND
          )
            continue;
          const at = z * N + x;
          const outsideHeight = expected(cell, [outside], seconds);
          const whole = expected(cell, [outside, own], seconds);
          worstWhole = Math.max(worstWhole, Math.abs((plane(0)[at] ?? Number.NaN) - whole));
          worstOutside = Math.max(
            worstOutside,
            Math.abs((plane(2)[at] ?? Number.NaN) - outsideHeight),
          );
          ownPeak = Math.max(ownPeak, Math.abs(whole - outsideHeight));
        }
      }
      expect(ownPeak).toBeGreaterThan(0.03);
      expect(worstWhole, JSON.stringify({ worstWhole, worstOutside, ownPeak })).toBeLessThan(
        ownPeak * 0.02,
      );
      expect(worstOutside).toBeLessThan(ownPeak * 0.02);

      // Two more receivers make waves: the second receiver field is taken, the third has none.
      const second = { entity: 11, generation: 1 };
      const third = { entity: 12, generation: 1 };
      const accepted = patch.inspect().queryFeedback.completed;
      for (const sourceReceiver of [second, third])
        patch
          .enqueueWaveImpulse({
            positionXZ: [0, 0],
            radiusM: 2.5,
            velocityImpulseMps: 1,
            timeSeconds: scene.time(),
            sourceReceiver,
          })
          .unwrap();
      patch.requestQueryRegion(BINDING.bodyGuid, 1, [[6, 0, -1]], second);
      scene.frame();
      expect(scene.host.inspectWaterOcean().issues).toEqual([]);
      await scene.settle();
      expect(patch.inspect().queryFeedback.completed).toBeGreaterThan(accepted);
      const before = patch.inspect().queryFeedback.completed;
      patch.requestQueryRegion(BINDING.bodyGuid, 1, [[6, 0, -1]], third);
      scene.frame();
      expect(scene.host.inspectWaterOcean().issues).toContainEqual({
        kind: 'query-receiver-waves-unsupported',
        receivers: 1,
      });
      await scene.settle();
      const refused = patch.inspect().queryFeedback;
      expect(refused.completed).toBe(before);
      expect((refused.error?.detail as { reason?: string } | undefined)?.reason).toBe(
        'readback-unavailable',
      );
      expect(refused.inFlight).toBe(0);
    } finally {
      scene.dispose();
    }
  });

  it('keeps the waves exact inside an absorbing boundary and takes out what reaches it', async () => {
    // Root mean square height of the accepted tile outside the band.
    const interior = (field: ReturnType<typeof tile>) => {
      let sum = 0;
      let count = 0;
      for (let z = 0; z < N; z++) {
        for (let x = 0; x < N; x++) {
          const cell = [(field.offset[0] + x) % N, (field.offset[1] + z) % N] as const;
          if (Math.min(cell[0], cell[1], N - 1 - cell[0], N - 1 - cell[1]) < BAND) continue;
          sum += (field.heightsM[z * N + x] ?? Number.NaN) ** 2;
          count++;
        }
      }
      return Math.sqrt(sum / count);
    };
    // At the centre, so every direction ends at an edge 16 m away. Most of it is in waves
    // about 7 m long that travel at about 1.6 m/s: at the band after five seconds.
    const impulse: Impulse = { positionXZ: [CENTER[0], CENTER[1]], radiusM: 1.5, velocity: 2 };
    const run = async (recipe: WaterAdvancedRecipe) => {
      const scene = await createScene(recipe);
      try {
        const { patch } = scene;
        patch.configureQueryFeedback(BINDING);
        const ask = () => patch.requestQueryRegion(BINDING.bodyGuid, 1, [[6, 0, -1]]);
        for (let index = 0; index < 3; index++) scene.frame();
        const start = scene.time();
        patch
          .enqueueWaveImpulse({
            positionXZ: impulse.positionXZ,
            radiusM: impulse.radiusM,
            velocityImpulseMps: impulse.velocity,
            timeSeconds: start,
          })
          .unwrap();
        const advance = async (frames: number) => {
          for (let index = 0; index < frames; index++) {
            ask();
            scene.frame();
            if (index % 3 === 2) await scene.settle();
          }
          await scene.settle();
          return tile(patch);
        };
        const early = await advance(36);
        const earlySeconds = early.timeSeconds - start;
        let worst = 0;
        let peak = 0;
        for (let z = 0; z < N; z++) {
          for (let x = 0; x < N; x++) {
            const cell = [(early.offset[0] + x) % N, (early.offset[1] + z) % N] as const;
            // Inside the band of the absorbing field the two differ by design.
            if (Math.min(cell[0], cell[1], N - 1 - cell[0], N - 1 - cell[1]) < BAND) continue;
            const want = expected(cell, [impulse], earlySeconds);
            worst = Math.max(worst, Math.abs((early.heightsM[z * N + x] ?? Number.NaN) - want));
            peak = Math.max(peak, Math.abs(want));
          }
        }
        const late = await advance(804);
        expect(scene.host.inspectWaterOcean().issues).toEqual([]);
        return {
          worst,
          peak,
          remaining: interior(late),
          seconds: late.timeSeconds - start,
          absorbs: scene.host.inspectWaterOcean().feature?.absorbs ?? 0,
        };
      } finally {
        scene.dispose();
      }
    };
    const periodic = await run(RECIPE);
    const absorbing = await run(ABSORBING);
    const report = JSON.stringify({ periodic, absorbing });
    expect(periodic.absorbs).toBe(0);
    expect(absorbing.absorbs).toBeGreaterThan(800);
    // Before the wave reaches the band both fields are the periodic sum.
    expect(periodic.peak).toBeGreaterThan(0.02);
    expect(periodic.worst, report).toBeLessThan(periodic.peak * 0.01);
    expect(absorbing.worst, report).toBeLessThan(absorbing.peak * 0.03);
    // Fourteen seconds on, the periodic field still holds the waves, which have come back in at
    // the far sides; the absorbing field has lost them at its edges.
    expect(periodic.remaining, report).toBeGreaterThan(1e-4);
    expect(absorbing.remaining, report).toBeLessThan(periodic.remaining * 0.2);
  }, 480000);

  it('gathers foam where the surface is steep and shows it on the water surface', async () => {
    const scene = await createScene();
    try {
      const { patch } = scene;
      for (let index = 0; index < 3; index++) scene.frame();
      expect(Math.max(...(await scene.foam()))).toBe(0);
      const start = scene.time();
      patch
        .enqueueWaveImpulse({
          positionXZ: [CENTER[0], CENTER[1]],
          radiusM: 2.5,
          velocityImpulseMps: 8,
          timeSeconds: start,
        })
        .unwrap();
      for (let index = 0; index < 45; index++) scene.frame();
      const foam = await scene.foam();
      const seconds = scene.time() - start;
      let most = 0;
      let cells = 0;
      let sumX = 0;
      let sumZ = 0;
      for (let z = 0; z < N; z++) {
        for (let x = 0; x < N; x++) {
          const value = foam[z * N + x] ?? Number.NaN;
          expect(value).toBeGreaterThanOrEqual(0);
          most = Math.max(most, value);
          if (value <= 0.05) continue;
          cells++;
          sumX += x + 0.5;
          sumZ += z + 0.5;
        }
      }
      const report = JSON.stringify({ most, cells, at: [sumX / cells, sumZ / cells], seconds });
      // The recipe emits 1 per second above a slope of 0.1 and keeps exp(-0.1) per second.
      expect(most, report).toBeGreaterThan(0.3);
      expect(most, report).toBeLessThanOrEqual(seconds * 1.001);
      // Around the impulse at the field's centre, and not everywhere.
      expect(cells, report).toBeGreaterThan(12);
      expect(cells, report).toBeLessThan((N * N) / 2);
      expect(Math.abs(sumX / cells - N / 2), report).toBeLessThan(1.5);
      expect(Math.abs(sumZ / cells - N / 2), report).toBeLessThan(1.5);
      // Far from it the water has stayed flat enough: no foam.
      expect(foam[0]).toBe(0);
      expect(scene.host.inspectWaterOcean().issues).toEqual([]);
    } finally {
      scene.dispose();
    }

    // The same waves with and without the foam slot: foam only brightens the surface.
    const without = await surfacePicture(true, CENTER[0]);
    const withFoam = await surfacePicture(true, CENTER[0], 'above', true);
    let changed = 0;
    let brighter = 0;
    for (let at = 0; at < without.length; at += 4) {
      const before = (without[at] ?? 0) + (without[at + 1] ?? 0) + (without[at + 2] ?? 0);
      const after = (withFoam[at] ?? 0) + (withFoam[at + 1] ?? 0) + (withFoam[at + 2] ?? 0);
      if (Math.abs(after - before) <= 6) continue;
      changed++;
      if (after > before) brighter++;
    }
    const report = JSON.stringify({ changed, brighter });
    expect(changed, report).toBeGreaterThan(40);
    expect(brighter, report).toBeGreaterThan(changed * 0.8);
  }, 240_000);

  it('makes waves from a collider body that sinks into the water and moves through it', async () => {
    const HALF = 1.5;
    const run = async (motion: number) => {
      const scene = await createScene();
      try {
        const { patch, world } = scene;
        patch.configureQueryFeedback(BINDING);
        const ask = () => patch.requestQueryRegion(BINDING.bodyGuid, 1, [[6, 0, -1]]);
        const at: [number, number, number] = [CENTER[0] + 2, 1.5, CENTER[1] - 1];
        const body = world
          .spawn(
            { component: Transform, data: { pos: new Float32Array(at) } },
            { component: Collider, data: { halfExtents: new Float32Array([HALF, 1, HALF]) } },
            { component: WaterShallowCollider, data: { enabled: true, dispersiveMotion: motion } },
          )
          .unwrap();
        const sources: { at: readonly [number, number]; heightM: number; time: number }[] = [];
        // How deep the 2 m tall body stands in water whose surface is at 0.
        const depth = () => Math.min(Math.max(1 - at[1], 0), 2);
        // One frame with the body moved by `dx` and lowered by `dy`.
        const frame = (dx: number, dy: number) => {
          const before = [at[0], at[2]] as const;
          const draft = depth();
          at[0] += dx;
          at[1] += dy;
          world.set(body, Transform, { pos: new Float32Array(at) }).unwrap();
          propagateTransforms(world).unwrap();
          ask();
          scene.frame();
          const time = scene.time();
          const entered = motion === WaterDispersiveMotion.fullDisplacement ? depth() - draft : 0;
          if (dx !== 0) {
            sources.push({ at: before, heightM: draft, time });
            sources.push({ at: [at[0], at[2]], heightM: -draft - entered, time });
          } else if (entered !== 0) sources.push({ at: before, heightM: -entered, time });
        };
        const read = async () => {
          await scene.settle();
          const field = tile(patch);
          const want = expectedHeights(
            sources
              .map((source) => ({ ...source, seconds: field.timeSeconds - source.time }))
              // The tile can be a frame or two old.
              .filter((source) => source.seconds > -1e-6),
            HALF,
          );
          let worst = 0;
          let peak = 0;
          let most = 0;
          for (let z = 0; z < N; z++) {
            for (let x = 0; x < N; x++) {
              const cx = (field.offset[0] + x) % N;
              const cz = (field.offset[1] + z) % N;
              const got = field.heightsM[z * N + x] ?? Number.NaN;
              const expectedHeight = want[cz * N + cx] ?? Number.NaN;
              worst = Math.max(worst, Math.abs(got - expectedHeight));
              peak = Math.max(peak, Math.abs(expectedHeight));
              most = Math.max(most, Math.abs(got));
            }
          }
          return { worst, peak, most };
        };
        // Above the water, then down to the surface: nothing yet.
        for (let index = 0; index < 3; index++) frame(0, 0);
        frame(0, -0.5);
        frame(0, 0);
        const dry = await read();
        // 0.3 m into the water over ten frames.
        for (let index = 0; index < 10; index++) frame(0, -0.03);
        frame(0, 0);
        const sunk = await read();
        // Half a metre sideways over ten frames, then left alone.
        for (let index = 0; index < 10; index++) frame(0.05, 0);
        for (let index = 0; index < 6; index++) frame(0, 0);
        const moved = await read();
        expect(scene.host.inspectWaterOcean().issues).toEqual([]);
        return { dry, sunk, moved };
      } finally {
        scene.dispose();
      }
    };
    const full = await run(WaterDispersiveMotion.fullDisplacement);
    const transport = await run(WaterDispersiveMotion.surfaceTransport);
    const report = JSON.stringify({ full, transport });
    expect(full.dry.most, report).toBe(0);
    expect(full.sunk.peak, report).toBeGreaterThan(0.05);
    expect(full.sunk.worst, report).toBeLessThan(full.sunk.peak * 0.01);
    expect(full.moved.peak, report).toBeGreaterThan(0.05);
    expect(full.moved.worst, report).toBeLessThan(full.moved.peak * 0.01);
    // Surface transport makes no entry wave, and carries the water it stands in sideways.
    expect(transport.sunk.most, report).toBe(0);
    expect(transport.moved.peak, report).toBeGreaterThan(0.01);
    expect(transport.moved.worst, report).toBeLessThan(transport.moved.peak * 0.01);
  }, 240_000);

  it('draws nothing of the field outside its place in the world', async () => {
    // Pixels that differ from the surface without the field, left and right of a column.
    const differing = async (impulseX: number, shiftX: number, edge: number) => {
      const plain = await surfacePicture(false, impulseX, 'above', false, shiftX);
      const waves = await surfacePicture(true, impulseX, 'above', true, shiftX);
      let outside = 0;
      let inside = 0;
      for (let at = 0; at < plain.length; at += 4) {
        const differs =
          Math.abs((plain[at] ?? 0) - (waves[at] ?? 0)) +
            Math.abs((plain[at + 1] ?? 0) - (waves[at + 1] ?? 0)) +
            Math.abs((plain[at + 2] ?? 0) - (waves[at + 2] ?? 0)) >
          6;
        if (!differs) continue;
        if ((at / 4) % 128 < edge) outside++;
        else inside++;
      }
      return { outside, inside };
    };
    // The view is centred 24 m to the side, so the 32 m field ends at column 98; a repeat of
    // the waves at the field's centre would lie 4 m left of the view's centre.
    const repeat = await differing(CENTER[0], -24, 92);
    // Waves 6 m inside the field's edge, which is at column 81 in a view 20 m to the side.
    const near = await differing(CENTER[0] - 10, -20, 75);
    const report = JSON.stringify({ repeat, near });
    expect(repeat.outside, report).toBe(0);
    expect(near.outside, report).toBe(0);
    expect(near.inside, report).toBeGreaterThan(40);
  }, 120_000);

  it('runs the visual normal detail field of a version 2 recipe and shows it on the surface', async () => {
    const scene = await createScene(DETAILED);
    try {
      const { patch } = scene;
      for (let index = 0; index < 6; index++) scene.frame();
      const status = scene.host.inspectWaterOcean();
      // No noise texture is loaded in this World: the random pairs come from a hash.
      expect(status.issues).toEqual([{ kind: 'noise-unavailable', guid: DETAIL_NOISE }]);
      expect(status.visualDetail).toMatchObject({ size: 64 });
      expect(status.visualDetail?.transforms).toBeGreaterThanOrEqual(5);
      expect(status.feature?.evolves).toBeGreaterThanOrEqual(5);
      const visual = (
        patch.inspect() as {
          visualNormalDetailFft?: { valid: boolean; error?: unknown; output?: { size: number } };
        }
      ).visualNormalDetailFft;
      expect(visual?.error).toBeUndefined();
      expect(visual?.valid).toBe(true);
      expect(visual?.output?.size).toBe(64);
    } finally {
      scene.dispose();
    }

    // Seen from 24 m to the side, where the gravity-wave field ends at column 98: the detail
    // is tiled over the whole body, so it also changes the surface outside the patch.
    const without = await surfacePicture(true, CENTER[0], 'above', false, -24, 'runs');
    const withDetail = await surfacePicture(true, CENTER[0], 'above', false, -24, 'named');
    let outside = 0;
    for (let at = 0; at < without.length; at += 4) {
      const differs =
        Math.abs((without[at] ?? 0) - (withDetail[at] ?? 0)) +
          Math.abs((without[at + 1] ?? 0) - (withDetail[at + 1] ?? 0)) +
          Math.abs((without[at + 2] ?? 0) - (withDetail[at + 2] ?? 0)) >
        6;
      if (differs && (at / 4) % 128 < 92) outside++;
    }
    expect(outside).toBeGreaterThan(200);
  }, 240_000);
});
