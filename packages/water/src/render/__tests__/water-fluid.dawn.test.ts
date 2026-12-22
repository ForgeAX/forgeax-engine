// Water fluid simulation on a real device, through `KernelRenderHost.renderWorld` and the World's
// water system: an impulse raises the field, the ring spreads and decays, a reset clears it, a
// disabled instance releases its textures, and the water surface picture follows the field.

import { World } from '@forgeax/engine-ecs';
import { quat } from '@forgeax/engine-math';
import { AssetGuid, definePackageId } from '@forgeax/engine-pack/source';
import {
  Camera,
  DirectionalLight,
  Materials,
  perspective,
  samplerContribution,
} from '@forgeax/engine-render';
import { Transform, WaterBodyInstance } from '@forgeax/engine-scene';
import { Terrain } from '@forgeax/engine-terrain';
import { describe, expect, it } from 'vitest';
import { createOwnedHeadlessKernel } from '../../../../render/src/kernel/__tests__/owned-kernel.fixture';
import {
  buildWaterPackOutputs,
  WATER_SYSTEM_RESOURCE,
  type WaterBodyAsset,
  type WaterFluidInstanceInput,
  type WaterFluidRecipe,
  WaterSystem,
  type WaterZoneAsset,
} from '../../index';
import { createWaterKernelHost } from './water-host.fixture';
import { createWaterAssetRegistry } from './water-registry.fixture';

const GRID = 64;
const EXTENT_M = 24;
const SIZE = 128;
// Columns from here on lie where the sloping test bed is more than 0.5 m above the water level.
const RIGHT_FROM = 54;

function recipe(
  solverMode: WaterFluidRecipe['solverMode'] = 'ripple',
  patch: Partial<WaterFluidRecipe> = {},
  parameters: Partial<WaterFluidRecipe['parameters']> = {},
): WaterFluidRecipe {
  const target = (channels: WaterFluidRecipe['targets']['height']['channels']) => ({
    format: 'rgba16float' as const,
    filter: 'linear' as const,
    address: 'repeat' as const,
    origin: 'top-left' as const,
    channels,
    clear: [0, 0, 0, 1] as const,
  });
  return {
    kind: 'water-simulation-recipe',
    system: 'fluid-simulation',
    configurationVersion: 1,
    solverMode,
    terrainMode: 'constant-depth',
    resolution: [GRID, GRID],
    virtualFps: 60,
    maxStepsPerFrame: 5,
    gridExtentM: [EXTENT_M, EXTENT_M],
    maxImpulses: 8,
    waveFoam: { resolution: 16, gridExtentM: EXTENT_M },
    impulseNoiseGuid: '00000000-0000-7000-8000-000000000001',
    targets: {
      height: target(solverMode === 'ripple' ? 'ripple-height-m' : 'shallow-depth-bed-m'),
      velocity: target('velocity-xz-m/s'),
      normalHeight: target('normal-xz-height-m'),
      forces: target('height-foam-mask'),
      velocityForces: target('velocity-xz-m/s'),
      wave: target('wave-foam'),
      foam: target('foam'),
    },
    injectionLimits: {
      heightDeltaM: { encodedRange: [-2, 2], unit: 'm' },
      foamStrength: { encodedRange: [0, 4], unit: 'unitless' },
    },
    parameters: {
      travelSpeed: 0.95,
      rippleDamping: 0.012,
      rippleFoamDamping: 0.998,
      rippleFoamErasure: 0.1,
      fluidDampingPerSecond: 0.1,
      gravityMPerSecSquared: 9.8,
      shallowEdgeLengthM: 0.001,
      shallowFadingBackPerSecond: 0.25,
      terrainUseWaterDepthOnly: 0,
      shallowFoamFadePerSecond: 2,
      shallowFoamInjection: 0.5,
      shallowVelocityForFoamMPerSecond: 1.28,
      shallowFoamSlopeMinimum: 0.5,
      shallowFoamSlopeRange: 0.05,
      shallowNormalHeightScale: 5,
      constantWaterDepthM: 2,
      evaporationMPerSecond: 0,
      maskThreshold: 0.5,
      normalHeightScale: 1,
      waveNormalAmount: 10,
      waveNormalBias: 0,
      waveMinimumHeightM: 0.48,
      normalDefaultDepthM: 0,
      normalFoamAmount: 0.01,
      normalFoamHeightScale: 16,
      normalEdgeFalloff: 0.2,
      waveHeightDivisorM: 0.48,
      waveEdgeFalloff: 0.2,
      waveTimeBiasSeconds: 0,
      foamFadePerFrame: 0.006,
      foamDiffusion: 0.5,
      foamEdgeFalloff: 0.2,
      foamWetPerMeter: 2,
      foamWetFadePerFrame: 0.001,
      foamToneMapDensity: 0.1,
      ...parameters,
    },
    shallowFoamEnabled: true,
    foamEnabled: true,
    materialGuids: [],
    textureGuids: [],
    ...patch,
  };
}

/**
 * A water system with one Zone, 32 m square around the origin, that holds a small lake at the
 * water level, so the Zone's WaterInfo is captured.
 */
async function zoneWater() {
  const packageId = definePackageId('019a0000-0000-7000-8000-00000000048a');
  const zoneGuid = AssetGuid.format(AssetGuid.derive(packageId, 'zone'));
  const zone: WaterZoneAsset = {
    kind: 'water-zone',
    extentM: { spanXM: 32, spanZM: 32 },
    tileSizeM: 4,
    tessellationFactor: 1,
    lodScale: 1,
    waterInfo: {
      resolution: { widthPx: 128, heightPx: 128 },
      format: 'rgba32f',
      blurRadius: 0,
      localTessellation: false,
    },
  };
  const point = (inputKey: number, x: number, z: number) => ({
    inputKey,
    positionM: [x, 0, z] as const,
    arriveTangentM: [0, 0, 0] as const,
    leaveTangentM: [0, 0, 0] as const,
    up: [0, 1, 0] as const,
    rollAngle: 0,
    angleUnit: 'degrees' as const,
    widthM: 1,
    depthM: 2,
    velocityMPerSec: 0,
    audioIntensity: 0,
  });
  const packed = (
    await buildWaterPackOutputs(
      {
        body: {
          kind: 'water-body',
          type: 'lake',
          zoneGuid,
          spline: {
            closed: true,
            points: [point(0, -10, -2), point(1, -6, -2), point(2, -6, 2), point(3, -10, 2)],
          },
          baseHeightM: 0,
          overlapPriority: 0,
          maxWaveHeightM: 0,
          surfaceMaterialGuid: AssetGuid.format(AssetGuid.derive(packageId, 'material')),
          flags: { affectsWaterInfo: true, affectsWaterMesh: false, affectsLandscape: false },
          collision: { type: 'none', enabled: false },
          queryFootprint: [
            [-10, -2],
            [-6, -2],
            [-6, 2],
            [-10, 2],
          ],
        },
      },
      { packageId },
    )
  ).unwrap();
  const liveZone = {
    guid: zoneGuid,
    generation: 1,
    asset: zone,
    worldMatrixM: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
  };
  /** The Zones in the rendered view; emptied to retire the Zone's capture. */
  const zones = [liveZone];
  const outputByGuid = new Map(
    Object.entries(packed).map(([key, asset]) => [
      AssetGuid.format(AssetGuid.derive(packageId, key)).toLowerCase(),
      asset,
    ]),
  );
  const water = new WaterSystem(
    (guid) => zones.find((zone) => zone.guid === guid),
    (asset) =>
      ['waterInfoMeshGuid', 'dilatedWaterInfoMeshGuid', 'visibleMeshGuid'].flatMap((field) => {
        const guid = asset[field as keyof typeof asset] as string | undefined;
        const payload = guid === undefined ? undefined : outputByGuid.get(guid.toLowerCase());
        return guid === undefined || payload === undefined
          ? []
          : [
              {
                guid,
                field,
                kind: 'mesh' as const,
                status: 'valid' as const,
                payload: payload as never,
              },
            ];
      }),
    () => zones,
  );
  water.mountBody('lake', '1', packed.body as WaterBodyAsset).unwrap();
  return { water, zoneGuid, zones };
}

function oceanAsset(): WaterBodyAsset {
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
    maxWaveHeightM: 0.25,
    surfaceMaterialGuid: '00000000-0000-0000-0000-000000000001',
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

function halfToFloat(bits: number): number {
  const exponent = (bits >> 10) & 0x1f;
  const fraction = bits & 0x3ff;
  const sign = bits & 0x8000 ? -1 : 1;
  if (exponent === 0) return sign * 2 ** -14 * (fraction / 1024);
  if (exponent === 31) return fraction ? Number.NaN : sign * Number.POSITIVE_INFINITY;
  return sign * 2 ** (exponent - 15) * (1 + fraction / 1024);
}

/** Measures of a field readback: R height (m), G foam. */
function measure(pixels: Uint8Array) {
  const halves = new Uint16Array(pixels.buffer, pixels.byteOffset, pixels.byteLength >> 1);
  let energy = 0;
  let reach = 0;
  let foam = 0;
  let foamAt: [number, number] = [0, 0];
  let finite = true;
  let sum = 0;
  let maxAbs = 0;
  let rightMaxAbs = 0;
  for (let y = 0; y < GRID; y++) {
    for (let x = 0; x < GRID; x++) {
      const height = halfToFloat(halves[(y * GRID + x) * 4] ?? 0);
      if (!Number.isFinite(height)) finite = false;
      energy += height * height;
      sum += height;
      maxAbs = Math.max(maxAbs, Math.abs(height));
      if (x >= RIGHT_FROM) rightMaxAbs = Math.max(rightMaxAbs, Math.abs(height));
      const foamHere = halfToFloat(halves[(y * GRID + x) * 4 + 1] ?? 0);
      if (foamHere > foam) {
        foam = foamHere;
        foamAt = [x, y];
      }
      if (Math.abs(height) > 2e-4)
        reach = Math.max(reach, Math.hypot(x + 0.5 - GRID / 2, y + 0.5 - GRID / 2));
    }
  }
  const centre = halfToFloat(halves[((GRID / 2) * GRID + GRID / 2) * 4] ?? 0);
  return { energy, reach, foam, foamAt, centre, finite, sum, maxAbs, rightMaxAbs };
}

async function createScene(options: { slopingBed?: boolean; zone?: boolean } = {}) {
  const kernel = await createOwnedHeadlessKernel();
  const host = createWaterKernelHost(kernel, {
    headless: true,
    outputFormat: 'rgba8unorm',
  }).unwrap();
  const assets = createWaterAssetRegistry();
  assets.installDecoder(samplerContribution.kind, samplerContribution.decoder);
  const world = new World({ assets });
  const zoned = options.zone === true ? await zoneWater() : undefined;
  const water = zoned?.water ?? new WaterSystem(() => undefined);
  world.insertResource(WATER_SYSTEM_RESOURCE, water);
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
  if (options.slopingBed === true) {
    // 24 m square bed rising along +X from 2 m below the water level to 1 m above it.
    const side = 16;
    const heights = new Float32Array(side * side);
    for (let z = 0; z < side; z++)
      for (let x = 0; x < side; x++) heights[z * side + x] = -2 + (3 * x) / (side - 1);
    const sand = assets.create(Materials.standard({ baseColor: [0.9, 0.8, 0.6, 1] })).unwrap();
    const terrainAsset = {
      kind: 'terrain',
      columns: side,
      rows: side,
      spacing: EXTENT_M / (side - 1),
      subsectionVertices: side,
      heights,
      weights: new Float32Array(side * side).fill(1),
      layers: [{ material: Number(sand) as never, blend: 'weight' as const }],
    };
    const terrain = assets.create(terrainAsset as never).unwrap();
    const terrainEntity = world
      .spawn(
        {
          component: Transform,
          data: { pos: new Float32Array([-EXTENT_M / 2, 0, -EXTENT_M / 2]) },
        },
        { component: Terrain, data: { asset: terrain } },
      )
      .unwrap();
    // The Zone's accepted ground is the same terrain.
    if (zoned !== undefined)
      zoned.water.observeZoneGroundInputs(zoned.zoneGuid, 1, [
        {
          entity: Number(terrainEntity),
          terrainGuid: '019a0000-0000-7000-8000-00000000048b',
          terrainVersion: 1,
          worldMatrixM: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -EXTENT_M / 2, 0, -EXTENT_M / 2, 1],
          boundsXZ: {
            minM: [-EXTENT_M / 2, -EXTENT_M / 2],
            maxM: [EXTENT_M / 2, EXTENT_M / 2],
          },
          terrainAsset: terrainAsset as never,
        },
      ]);
  }
  const body = world
    .spawn(
      { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
      {
        component: WaterBodyInstance,
        data: {
          body: assets
            .create(
              zoned === undefined ? oceanAsset() : { ...oceanAsset(), zoneGuid: zoned.zoneGuid },
            )
            .unwrap(),
        },
      },
    )
    .unwrap();
  const eye: [number, number, number] = [0, 9, 9];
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
        data: {
          ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 100 }),
          clearColor: new Float32Array([0.5, 0.6, 0.8, 1]),
        },
      },
    )
    .unwrap();
  const instance = (overrides: Partial<WaterFluidInstanceInput> = {}): WaterFluidInstanceInput => ({
    instanceId: 'fluid',
    recipeGuid: 'recipe',
    recipeVersion: '1',
    recipe: recipe(),
    bodyGuid: `scene-entity:${body}`,
    bodyGeneration: 1,
    centerM: [0, 0, 0],
    waveFoamCenterM: [0, 0, 0],
    enabled: true,
    resetRevision: 0,
    impulseNoiseDependency: {
      guid: '00000000-0000-7000-8000-000000000001',
      kind: 'texture',
      status: 'valid',
    },
    ...overrides,
  });
  let ticket = 9100;
  let frames = 0;
  return {
    host,
    world,
    water,
    instance,
    body: Number(body),
    /** Takes the Zone out of the rendered view, which retires its WaterInfo capture. */
    retireZone() {
      return zoned?.zones.splice(0) ?? [];
    },
    restoreZones(restored: NonNullable<typeof zoned>['zones']) {
      zoned?.zones.push(...restored);
    },
    /** Renders up to the frame before `count`, so the next frame is at the same time as its peer's. */
    async catchUp(count: number) {
      while (frames < count - 1) await this.frame();
    },
    get frames() {
      return frames;
    },
    /** Renders one sixtieth of a second; returns the picture and field when asked. */
    async frame(read = false) {
      frames++;
      const options = { width: SIZE, height: SIZE, elapsedSeconds: frames / 60 };
      if (!read) {
        host.renderWorld(world, options).unwrap();
        return undefined;
      }
      const picture = ++ticket;
      const fieldTicket = ++ticket;
      // The field exists from the first simulated frame; ask for it one frame after it appears.
      const field = host.waterSystems.fluidField(Number(body));
      host
        .renderWorld(world, {
          ...options,
          readbackTicketId: picture,
          ...(field === undefined
            ? {}
            : {
                extraReadbacks: [
                  { textureId: field.texture, ticketId: fieldTicket, format: 'rgba16float' },
                ],
              }),
        })
        .unwrap();
      const fieldPixels =
        field === undefined ? undefined : (await host.readbackTicket(fieldTicket)).unwrap().pixels;
      return {
        picture: (await host.readbackTicket(picture)).unwrap().pixels,
        field: fieldPixels === undefined ? undefined : measure(fieldPixels),
        fieldPixels,
      };
    },
    dispose() {
      host.dispose();
      kernel.dispose();
    },
  };
}

/** Pixels whose colour differs by more than a rounding step or two. */
function changedPixels(a: Uint8Array, b: Uint8Array): number {
  let changed = 0;
  for (let i = 0; i < a.length; i += 4) {
    const distance =
      Math.abs((a[i] ?? 0) - (b[i] ?? 0)) +
      Math.abs((a[i + 1] ?? 0) - (b[i + 1] ?? 0)) +
      Math.abs((a[i + 2] ?? 0) - (b[i + 2] ?? 0));
    if (distance > 6) changed++;
  }
  return changed;
}

const drop = {
  kind: 'direct' as const,
  positionM: [0, 0, 0] as const,
  radiusM: 1.5,
  heightDeltaM: 0.2,
  lifetimeSeconds: 0,
  foamStrength: 0.8,
};

async function warmRippleField(scene: Awaited<ReturnType<typeof createScene>>) {
  scene.water.fluid.reconcile([scene.instance()]).unwrap();
  for (let index = 0; index < 4; index++) await scene.frame();
}

async function sampleDrop(scene: Awaited<ReturnType<typeof createScene>>) {
  scene.water.fluid.enqueueImpulse('fluid', drop).unwrap();
  for (let index = 0; index < 12; index++) await scene.frame();
  return scene.frame(true);
}

describe('water fluid simulation [dawn]', () => {
  it('raises, spreads and decays a ripple field over 440 consecutive frames', async () => {
    const scene = await createScene();
    try {
      await warmRippleField(scene);
      expect(scene.host.waterSystems.fluid.status()).toMatchObject({ active: true, issues: [] });
      expect(scene.host.waterSystems.fluid.status().feature).toMatchObject({
        instances: 1,
        // Two ping-pong states and the field, RGBA16F.
        bytes: 3 * GRID * GRID * 8,
      });
      const quiet = (await scene.frame(true))?.field;
      expect(quiet).toMatchObject({ energy: 0, reach: 0, foam: 0 });

      const early = await sampleDrop(scene);
      for (let index = 0; index < 20; index++) await scene.frame();
      const later = (await scene.frame(true))?.field;
      for (let index = 0; index < 400; index++) await scene.frame();
      const late = (await scene.frame(true))?.field;
      const report = JSON.stringify({ early: early?.field, later, late });

      expect(early?.field?.finite && later?.finite && late?.finite, report).toBe(true);
      expect(early?.field?.energy, report).toBeGreaterThan(1e-3);
      expect(early?.field?.foam, report).toBeGreaterThan(0.3);
      // The drop is 1.5 m wide on a grid of 0.375 m texels: the ring leaves it and keeps going.
      expect(early?.field?.reach, report).toBeGreaterThan(4);
      expect(later?.reach ?? 0, report).toBeGreaterThan((early?.field?.reach ?? 0) + 4);
      expect(late?.energy ?? 1, report).toBeLessThan((early?.field?.energy ?? 0) * 0.05);
      expect(scene.host.waterSystems.fluid.status().issues).toEqual([]);
    } finally {
      scene.dispose();
    }
  }, 120_000);

  // Only the picture checks need a time-matched control. Exercise reset while
  // the first ripple is active, without replaying the long decay on an idle field.
  it('shows the ripple on the surface, resets it and retires the field', async () => {
    const scene = await createScene();
    const still = await createScene();
    try {
      await warmRippleField(scene);
      await warmRippleField(still);
      await scene.frame();
      const early = await sampleDrop(scene);
      await still.catchUp(scene.frames);
      const calm = await still.frame(true);
      const disturbed = changedPixels(early?.picture as Uint8Array, calm?.picture as Uint8Array);
      expect(disturbed, JSON.stringify(early?.field)).toBeGreaterThan(200);
      expect(scene.host.waterSystems.fluid.status().issues).toEqual([]);

      // A reset discards the field.
      expect((await sampleDrop(scene))?.field?.energy).toBeGreaterThan(1e-3);
      scene.water.fluid.reconcile([scene.instance({ resetRevision: 1 })]).unwrap();
      for (let index = 0; index < 3; index++) await scene.frame();
      expect((await scene.frame(true))?.field).toMatchObject({ energy: 0, foam: 0 });

      // A disabled instance stops and gives its textures back.
      scene.water.fluid.reconcile([scene.instance({ resetRevision: 1, enabled: false })]).unwrap();
      await scene.frame();
      expect(scene.host.waterSystems.fluid.status()).toMatchObject({
        active: false,
        feature: { instances: 0, bytes: 0 },
      });
      expect(scene.host.waterSystems.fluidField(scene.body)).toBeUndefined();
      const after = await scene.frame(true);
      await still.catchUp(scene.frames);
      const calmAgain = await still.frame(true);
      const left = changedPixels(after?.picture as Uint8Array, calmAgain?.picture as Uint8Array);
      expect(left).toBeLessThan(16);
    } finally {
      scene.dispose();
      still.dispose();
    }
  }, 120_000);

  it('keeps the field in place in the world while its grid centre moves', async () => {
    const scene = await createScene();
    try {
      scene.water.fluid.reconcile([scene.instance()]).unwrap();
      for (let index = 0; index < 4; index++) await scene.frame();
      scene.water.fluid.enqueueImpulse('fluid', drop).unwrap();
      for (let index = 0; index < 8; index++) await scene.frame();
      const before = (await scene.frame(true))?.field;
      // 0.1 m per frame is about a quarter texel: 30 frames carry the grid 3 m, 8 texels.
      for (let index = 1; index <= 30; index++) {
        scene.water.fluid.reconcile([scene.instance({ centerM: [index * 0.1, 0, 0] })]).unwrap();
        await scene.frame();
      }
      const after = (await scene.frame(true))?.field;
      const report = JSON.stringify({ before, after });
      expect(before?.foamAt, report).toEqual([GRID / 2 - 1, GRID / 2 - 1]);
      // The foam left at world x = 0 is now 8 texels left of the grid's middle.
      expect(after?.foamAt, report).toEqual([GRID / 2 - 9, GRID / 2 - 1]);
      expect(after?.foam ?? 0, report).toBeGreaterThan(0.5);
      expect(scene.host.waterSystems.fluidField(scene.body)?.centerXZ).toEqual([3, 0]);
      expect(scene.host.waterSystems.fluid.status().issues).toEqual([]);
    } finally {
      scene.dispose();
    }
  }, 120_000);

  it('refuses what it cannot simulate and says why', async () => {
    const scene = await createScene();
    try {
      const extra = (index: number) =>
        scene.instance({ instanceId: `fluid-${index}`, bodyGuid: `body-${index}` });
      scene.water.fluid
        .reconcile([
          scene.instance({
            instanceId: 'shallow',
            bodyGuid: 'shallow-body',
            recipe: recipe('shallow'),
          }),
          extra(0),
          extra(1),
          extra(2),
          extra(3),
          extra(4),
        ])
        .unwrap();
      for (let index = 0; index < 3; index++) await scene.frame();
      const status = scene.host.waterSystems.fluid.status();
      expect(status.active).toBe(true);
      expect(status.feature?.instances).toBe(4);
      expect(status.issues).toEqual([
        { kind: 'refused', instanceId: 'shallow', reason: 'solver-unsupported' },
        { kind: 'refused', instanceId: 'fluid-4', reason: 'instance-capacity' },
      ]);
      // A slot freed by one instance goes to the one that was waiting.
      scene.water.fluid.reconcile([extra(1), extra(2), extra(3), extra(4)]).unwrap();
      await scene.frame();
      expect(scene.host.waterSystems.fluid.status()).toMatchObject({
        issues: [],
        feature: { instances: 4, bytes: 4 * 3 * GRID * GRID * 8 },
      });
    } finally {
      scene.dispose();
    }
  }, 120_000);
});

describe('water fluid shallow solver [dawn]', () => {
  // No fade-back, evaporation or foam injection: what the solver itself conserves.
  const closed = { shallowFadingBackPerSecond: 0, evaporationMPerSecond: 0 };
  const shallow = (
    patch: Partial<WaterFluidRecipe> = {},
    parameters: Partial<WaterFluidRecipe['parameters']> = {},
  ) => {
    const base = recipe(
      'shallow',
      { configurationVersion: 2, ...patch },
      { ...closed, ...parameters },
    );
    return {
      ...base,
      targets: {
        ...base.targets,
        height: { ...base.targets.height, format: 'rgba32float' as const },
      },
    };
  };

  it('keeps still water still, spreads a drop and conserves its volume on a flat bed', async () => {
    const scene = await createScene();
    try {
      scene.water.fluid
        .reconcile([scene.instance({ recipe: shallow({}, { fluidDampingPerSecond: 1 }) })])
        .unwrap();
      for (let index = 0; index < 300; index++) await scene.frame();
      expect(scene.host.waterSystems.fluid.status()).toMatchObject({
        active: true,
        issues: [],
        // Two RGBA32F states and the RGBA16F field.
        feature: { instances: 1, bytes: GRID * GRID * (2 * 16 + 8) },
      });
      const still = (await scene.frame(true))?.field;
      expect(still?.maxAbs, JSON.stringify(still)).toBeLessThan(1e-3);

      scene.water.fluid.enqueueImpulse('fluid', drop).unwrap();
      for (let index = 0; index < 12; index++) await scene.frame();
      const early = (await scene.frame(true))?.field;
      for (let index = 0; index < 20; index++) await scene.frame();
      const later = (await scene.frame(true))?.field;
      for (let index = 0; index < 280; index++) await scene.frame();
      const late = (await scene.frame(true))?.field;
      const report = JSON.stringify({ early, later, late });
      expect(early?.finite && later?.finite && late?.finite, report).toBe(true);
      expect(early?.energy ?? 0, report).toBeGreaterThan(1e-3);
      expect(early?.reach ?? 0, report).toBeGreaterThan(4);
      expect(later?.reach ?? 0, report).toBeGreaterThan((early?.reach ?? 0) + 4);
      // The drop added water; closed walls keep it, and friction calms the surface.
      expect(early?.sum ?? 0, report).toBeGreaterThan(1);
      expect(Math.abs((late?.sum ?? 0) / (early?.sum ?? 1) - 1), report).toBeLessThan(0.005);
      expect(late?.energy ?? 1, report).toBeLessThan((early?.energy ?? 0) * 0.5);
      expect(scene.host.waterSystems.fluid.status().issues).toEqual([]);
    } finally {
      scene.dispose();
    }
  }, 120_000);

  it('rests flat over a sloping terrain bed and keeps the dry shore dry', async () => {
    const scene = await createScene({ slopingBed: true, zone: true });
    try {
      scene.water.fluid
        .reconcile([scene.instance({ recipe: shallow({ terrainMode: 'water-info' }) })])
        .unwrap();
      for (let index = 0; index < 200; index++) await scene.frame();
      const rest = (await scene.frame(true))?.field;
      // The bed comes from the Zone's GPU WaterInfo capture: the level rests flat and dry shore stays dry.
      expect(rest?.maxAbs, JSON.stringify(rest)).toBeLessThan(0.03);
      expect(rest?.rightMaxAbs).toBe(0);

      // A 0.2 m drop in the deep end cannot reach bed more than 0.5 m above the level.
      scene.water.fluid.enqueueImpulse('fluid', { ...drop, positionM: [-6, 0, 0] }).unwrap();
      let wet = 0;
      let dry = 0;
      let finite = true;
      for (let batch = 0; batch < 10; batch++) {
        for (let index = 0; index < 20; index++) await scene.frame();
        const field = (await scene.frame(true))?.field;
        wet = Math.max(wet, field?.maxAbs ?? 0);
        dry = Math.max(dry, field?.rightMaxAbs ?? 1);
        finite &&= field?.finite === true;
      }
      expect(finite).toBe(true);
      expect(wet).toBeGreaterThan(0.01);
      expect(dry).toBe(0);
      expect(scene.host.waterSystems.fluid.status().issues).toEqual([]);
    } finally {
      scene.dispose();
    }
  }, 120_000);

  it('carries a wave over a sloping bed the same whether or not its grid moves', async () => {
    const still = await createScene({ slopingBed: true, zone: true });
    const moving = await createScene({ slopingBed: true, zone: true });
    const heights = (pixels: Uint8Array | undefined) => {
      const halves = new Uint16Array(
        (pixels as Uint8Array).buffer,
        (pixels as Uint8Array).byteOffset,
        (pixels as Uint8Array).byteLength >> 1,
      );
      return (x: number, y: number) => halfToFloat(halves[(y * GRID + x) * 4] ?? 0);
    };
    const SHIFT = 8;
    try {
      const shallowRecipe = shallow({ terrainMode: 'water-info' });
      for (const scene of [still, moving]) {
        scene.water.fluid.reconcile([scene.instance({ recipe: shallowRecipe })]).unwrap();
        for (let index = 0; index < 200; index++) await scene.frame();
        // In the deep end, 7 m from the shoreline.
        scene.water.fluid.enqueueImpulse('fluid', { ...drop, positionM: [-3, 0, 0] }).unwrap();
      }
      // 0.1 m per frame towards the shore: 30 frames carry the grid 3 m, 8 texels.
      for (let index = 1; index <= 30; index++) {
        moving.water.fluid
          .reconcile([moving.instance({ recipe: shallowRecipe, centerM: [index * 0.1, 0, 0] })])
          .unwrap();
        await moving.frame();
        await still.frame();
      }
      const a = heights((await still.frame(true))?.fieldPixels);
      const b = heights((await moving.frame(true))?.fieldPixels);
      expect(moving.host.waterSystems.fluidField(moving.body)?.centerXZ).toEqual([3, 0]);
      let wave = 0;
      let moved = 0;
      let differ = 0;
      let dry = 0;
      for (let y = 0; y < GRID; y++)
        for (let x = 0; x < GRID - SHIFT; x++) {
          // The moved grid's column x is the still grid's column x + SHIFT in the world.
          wave = Math.max(wave, Math.abs(a(x + SHIFT, y)));
          moved = Math.max(moved, Math.abs(b(x, y)));
          differ = Math.max(differ, Math.abs(b(x, y) - a(x + SHIFT, y)));
          if (x + SHIFT >= RIGHT_FROM) dry = Math.max(dry, Math.abs(b(x, y)));
        }
      const report = JSON.stringify({ wave, moved, differ, dry });
      // The wave is in both fields, at the same place in the world and the same height.
      expect(wave, report).toBeGreaterThan(0.04);
      expect(moved, report).toBeGreaterThan(0.04);
      expect(differ, report).toBeLessThan(1e-3);
      // Bed more than 0.5 m above the level stays dry under the moved grid.
      expect(dry, report).toBe(0);
      for (const scene of [still, moving])
        expect(scene.host.waterSystems.fluid.status().issues).toEqual([]);
    } finally {
      still.dispose();
      moving.dispose();
    }
  }, 120_000);

  it("takes the bed exclusively from the captured WaterInfo of the body's Zone without CPU bathymetry fallback", async () => {
    const zoneless = await createScene({ slopingBed: true });
    const captured = await createScene({ slopingBed: true, zone: true });
    try {
      for (const scene of [zoneless, captured])
        scene.water.fluid
          .reconcile([scene.instance({ recipe: shallow({ terrainMode: 'water-info' }) })])
          .unwrap();
      for (let index = 0; index < 200; index++) {
        await zoneless.frame();
        await captured.frame();
      }
      expect(zoneless.host.waterSystems.info.status()).toMatchObject({
        active: false,
        bedReaders: 0,
      });
      const info = captured.host.waterSystems.info.status();
      expect(info, JSON.stringify(info)).toMatchObject({
        active: true,
        issues: [],
        // The water surface and the shallow solver.
        bedReaders: 2,
        feature: { captures: 1, pending: 0, rasterised: 1 },
      });
      const capturedRest = await captured.frame(true);
      expect(capturedRest?.field?.maxAbs, JSON.stringify(capturedRest?.field)).toBeLessThan(0.03);
      expect(capturedRest?.field?.rightMaxAbs).toBe(0);

      for (const scene of [zoneless, captured]) {
        scene.water.fluid.enqueueImpulse('fluid', { ...drop, positionM: [2, 0, 0] }).unwrap();
      }
      let capturedWet = 0;
      let capturedDry = 0;
      let zonelessRight = 0;
      for (let batch = 0; batch < 6; batch++) {
        for (let index = 0; index < 15; index++) {
          await zoneless.frame();
          await captured.frame();
        }
        const capturedField = (await captured.frame(true))?.field;
        const zonelessField = (await zoneless.frame(true))?.field;
        capturedWet = Math.max(capturedWet, capturedField?.maxAbs ?? 0);
        capturedDry = Math.max(capturedDry, capturedField?.rightMaxAbs ?? 1);
        zonelessRight = Math.max(zonelessRight, zonelessField?.rightMaxAbs ?? 0);
      }
      expect(capturedWet).toBeGreaterThan(0.01);
      expect(capturedDry).toBe(0);
      // Without a WaterZone, constantWaterDepthM applies across the whole domain (no CPU 8-bit bathymetry fallback).
      expect(zonelessRight).toBeGreaterThan(0.001);
      expect(captured.host.waterSystems.fluid.status().issues).toEqual([]);
    } finally {
      zoneless.dispose();
      captured.dispose();
    }
  }, 120_000);

  it('retires and restores a Zone WaterInfo bed without restarting the shallow fluid solver', async () => {
    const scene = await createScene({ slopingBed: true, zone: true });
    const beyond = (pixels: Uint8Array | undefined, from: number): number => {
      if (pixels === undefined) return Number.NaN;
      const halves = new Uint16Array(pixels.buffer, pixels.byteOffset, pixels.byteLength >> 1);
      let max = 0;
      for (let y = 0; y < GRID; y++)
        for (let x = from; x < GRID; x++)
          max = Math.max(max, Math.abs(halfToFloat(halves[(y * GRID + x) * 4] ?? 0)));
      return max;
    };
    try {
      scene.water.fluid
        .reconcile([scene.instance({ recipe: shallow({ terrainMode: 'water-info' }) })])
        .unwrap();
      for (let index = 0; index < 200; index++) await scene.frame();
      expect(scene.host.waterSystems.info.status()).toMatchObject({ active: true, bedReaders: 2 });
      scene.water.fluid.enqueueImpulse('fluid', { ...drop, positionM: [2, 0, 0] }).unwrap();
      const restarts = scene.host.waterSystems.fluid.status().feature?.restarts;
      let wave = 0;
      for (let index = 0; index < 30; index++) {
        const read = await scene.frame(true);
        wave = beyond(read?.fieldPixels, 40);
        expect(beyond(read?.fieldPixels, 44)).toBe(0);
      }
      expect(wave).toBeGreaterThan(0.04);

      const retired = scene.retireZone();
      for (let index = 0; index < 6; index++) {
        const read = await scene.frame(true);
        expect(read?.field?.finite, `retired frame ${index}`).toBe(true);
      }
      expect(scene.host.waterSystems.info.status()).toMatchObject({ active: false, bedReaders: 0 });
      expect(scene.host.waterSystems.fluid.status().issues).toEqual([]);
      expect(scene.host.waterSystems.fluid.status().feature?.restarts).toBe(restarts);

      scene.restoreZones(retired);
      for (let index = 0; index < 120; index++) await scene.frame();
      const restoredRead = await scene.frame(true);
      expect(scene.host.waterSystems.info.status()).toMatchObject({ active: true, bedReaders: 2 });
      expect(beyond(restoredRead?.fieldPixels, RIGHT_FROM)).toBe(0);
      expect(scene.host.waterSystems.fluid.status().feature?.restarts).toBe(restarts);
    } finally {
      scene.dispose();
    }
  }, 120_000);
});
