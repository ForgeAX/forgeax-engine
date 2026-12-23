// Water fluid simulation on a real Dawn GPU device, through `KernelRenderHost.renderWorld` and
// Stage-2 `EcsWaterFluidSync` (`WaterFluidSimulation` + `WaterFluidImpulseStream` +
// `WATER_SHALLOW_WATER_SETTINGS_RESOURCE` + `WaterZoneInstance` GPU `WaterInfoTexture` bathymetry).

import { runtimeAssetReference } from '@forgeax/engine-assets-runtime/internal';
import { type EntityHandle, World } from '@forgeax/engine-ecs';
import { quat } from '@forgeax/engine-math';
import { AssetGuid, definePackageId } from '@forgeax/engine-pack/source';
import {
  Camera,
  DirectionalLight,
  Materials,
  perspective,
  Skylight,
  samplerContribution,
} from '@forgeax/engine-render';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import { Terrain } from '@forgeax/engine-terrain';
import type { TerrainAsset, TextureAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { createOwnedHeadlessKernel } from '../../../../render/src/kernel/__tests__/owned-kernel.fixture';
import {
  appendImpulseRows,
  type ShallowWaterStreamImpactInput,
  WATER_SHALLOW_WATER_SETTINGS_RESOURCE,
  WaterBodyInstance,
  WaterFluidImpulseStream,
  WaterFluidSimulation,
  WaterZoneInstance,
} from '../../index';
import {
  absorptionPerMToDistanceM,
  createWaterKernelHost,
  publishStage2WaterPack,
  toRuntimeSlwMaterialAsset,
} from './water-host.fixture';
import { createWaterAssetRegistry } from './water-registry.fixture';

const GRID = 64;
const EXTENT_M = 24;
const SIZE = 96;
// Columns from here on lie where the sloping test bed [-2 m .. +1 m] is > 0.5 m above y = 0.
const RIGHT_FROM = 54;

function halfToFloat(bits: number): number {
  const exponent = (bits >> 10) & 0x1f;
  const fraction = bits & 0x3ff;
  const sign = bits & 0x8000 ? -1 : 1;
  if (exponent === 0) return sign * 2 ** -14 * (fraction / 1024);
  if (exponent === 31) return fraction ? Number.NaN : sign * Number.POSITIVE_INFINITY;
  return sign * 2 ** (exponent - 15) * (1 + fraction / 1024);
}

/**
 * Stage-2 `SampleFluidSimulation` `NormalRT` (`rgba16float`) layout:
 *   R (+0) = Normal.x, G (+1) = Normal.z, B (+2) = Height_m, A (+3) = Foam.
 */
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
      const base = (y * GRID + x) * 4;
      const height = halfToFloat(halves[base + 2] ?? 0);
      const foamHere = halfToFloat(halves[base + 3] ?? 0);
      if (!Number.isFinite(height) || !Number.isFinite(foamHere)) finite = false;
      energy += height * height;
      sum += height;
      maxAbs = Math.max(maxAbs, Math.abs(height));
      if (x >= RIGHT_FROM) rightMaxAbs = Math.max(rightMaxAbs, Math.abs(height));
      if (foamHere > foam) {
        foam = foamHere;
        foamAt = [x, y];
      }
      if (Math.abs(height) > 2e-4) {
        reach = Math.max(reach, Math.hypot(x + 0.5 - GRID / 2, y + 0.5 - GRID / 2));
      }
    }
  }
  const centre = halfToFloat(halves[((GRID / 2) * GRID + GRID / 2) * 4 + 2] ?? 0);
  return { energy, reach, foam, foamAt, centre, finite, sum, maxAbs, rightMaxAbs };
}

function makeUniformTexture(size: number, rgb: readonly [number, number, number]): TextureAsset {
  const data = new Uint8Array(size * size * 4);
  for (let i = 0; i < size * size; i++) {
    data[i * 4] = rgb[0];
    data[i * 4 + 1] = rgb[1];
    data[i * 4 + 2] = rgb[2];
    data[i * 4 + 3] = 255;
  }
  return {
    kind: 'texture',
    shape: { viewDimension: '2d', extent: { width: size, height: size } },
    mips: { kind: 'none' },
    width: size,
    height: size,
    format: 'rgba8unorm',
    colorSpace: 'srgb',
    data,
  } as unknown as TextureAsset;
}

function mkPt(inputKey: number, x: number, z: number, depthM = 2) {
  return {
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
    depthM,
    velocityMPerSec: 0,
    audioIntensity: 0,
  };
}

async function createScene(
  options: { slopingBed?: boolean; zone?: boolean; maxImpulses?: number } = {},
) {
  const kernel = await createOwnedHeadlessKernel();
  const host = createWaterKernelHost(kernel, {
    headless: true,
    outputFormat: 'rgba8unorm',
  }).unwrap();
  const assets = createWaterAssetRegistry();
  assets.installDecoder(samplerContribution.kind, samplerContribution.decoder);
  const world = new World({ assets });

  world.insertResource(WATER_SHALLOW_WATER_SETTINGS_RESOURCE, {
    shallowWaterSimParameters: {
      worldGridSizeM: EXTENT_M,
      resolutionMaxAxis: GRID,
    },
    maxActivePawnNum: 4,
    maxImpulseForceNum: options.maxImpulses ?? 8,
    outputVelocity: false,
    useDefaultShallowWaterSubsystem: true,
  });

  const pkgId = definePackageId('019a0000-0000-7000-8000-00000000048a', 'water-fluid-dawn');
  const zoneGuid = AssetGuid.format(AssetGuid.derive(pkgId, 'water/zone'));
  const matGuid = AssetGuid.format(AssetGuid.derive(pkgId, 'materials/ocean'));
  const oceanMat = toRuntimeSlwMaterialAsset('ocean', {
    absorptionDistanceM: absorptionPerMToDistanceM([0.8, 0.2, 0.06]),
    absorptionScale: 1.0,
    scatteringScalePerM: 0.04,
    waterRoughness: 0.05,
    enableWaves: 0.0,
    foamOpacity: 0.85,
    simFoamContrast: 1.0,
  });

  const { guidOf } = await publishStage2WaterPack(
    assets,
    pkgId,
    {
      'water/zone': {
        kind: 'water-zone',
        extentM: { spanXM: 32, spanZM: 32 },
        tileSizeM: 4,
        tessellationFactor: 4,
        lodScale: 1,
        waterInfo: {
          resolution: { widthPx: 128, heightPx: 128 },
          format: 'rgba32f',
          blurRadius: 0,
          localTessellation: false,
        },
      },
      'water/ocean': {
        kind: 'water-body',
        type: 'ocean',
        zoneGuid,
        baseHeightM: 0,
        overlapPriority: 0,
        surfaceMaterialGuid: matGuid,
        flags: { affectsWaterInfo: true, affectsWaterMesh: true, affectsLandscape: false },
        collision: { type: 'none', enabled: false },
        queryFootprint: [
          [24, 24],
          [28, 24],
          [28, 28],
          [24, 28],
        ],
        spline: {
          closed: true,
          points: [mkPt(0, 24, 24), mkPt(1, 28, 24), mkPt(2, 28, 28), mkPt(3, 24, 28)],
        },
        oceanExtentM: [64, 64],
        channelDepthM: 2,
        fixedWaterDepthM: 2,
      },
    },
    [{ guid: matGuid, asset: oceanMat }],
  );

  const zoneHandle = runtimeAssetReference(assets, guidOf('water/zone'));
  const bodyGuid = guidOf('water/ocean');
  const bodyHandle = runtimeAssetReference(assets, bodyGuid);

  world
    .spawn({
      component: DirectionalLight,
      data: {
        direction: new Float32Array([-0.3, -0.85, -0.4]),
        color: new Float32Array([1, 0.98, 0.92]),
        intensity: 3.0,
      },
    })
    .unwrap();
  world
    .spawn({
      component: Skylight,
      data: { color: new Float32Array([0.55, 0.7, 0.9]), intensity: 0.7 },
    })
    .unwrap();

  {
    const side = 16;
    const heights = new Float32Array(side * side).fill(-2);
    if (options.slopingBed === true) {
      for (let z = 0; z < side; z++) {
        for (let x = 0; x < side; x++) {
          heights[z * side + x] = -2 + (3 * x) / (side - 1);
        }
      }
    }
    const sandTex = assets.create(makeUniformTexture(16, [230, 205, 155]) as never).unwrap();
    const sand = assets
      .create(
        Materials.standard({
          baseColor: [1, 1, 1, 1],
          baseColorTexture: sandTex as never,
          roughness: 0.9,
          metallic: 0,
        }),
      )
      .unwrap();
    const terrain = assets
      .create({
        kind: 'terrain',
        columns: side,
        rows: side,
        spacing: EXTENT_M / (side - 1),
        subsectionVertices: side,
        heights,
        weights: new Float32Array(side * side).fill(1),
        layers: [{ material: sand, blend: 'weight', period: 4 }],
        materialEncoding: { kind: 'weights' },
        heightRange: [-2.5, 1.5],
        sections: [],
        grids: [],
      } as unknown as TerrainAsset)
      .unwrap();
    world
      .spawn(
        {
          component: Transform,
          data: { pos: new Float32Array([-EXTENT_M / 2, 0, -EXTENT_M / 2]) },
        },
        { component: Terrain, data: { asset: terrain } },
      )
      .unwrap();
  }

  let zoneEntity: EntityHandle | undefined;
  if (options.zone === true) {
    zoneEntity = world
      .spawn(
        { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
        { component: WaterZoneInstance, data: { zone: zoneHandle } },
      )
      .unwrap();
  }

  const bodyEntity = world
    .spawn(
      { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
      { component: WaterBodyInstance, data: { body: bodyHandle } },
    )
    .unwrap();

  let simEnabled = true;
  let resetRevision = 0;
  let impulseSequence = 0;
  let impulseRows: number[] = [];

  const simEntity = world
    .spawn(
      { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
      {
        component: WaterFluidSimulation,
        data: { recipe: 0, body: bodyEntity, enabled: true, resetRevision: 0 },
      },
      {
        component: WaterFluidImpulseStream,
        data: { sequence: 0, rows: [] },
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
  propagateTransforms(world);

  // Prime Frame-0 EcsSceneBridge world bind so subsequent frames retain WaterInfo & Fluid RTs.
  host
    .renderWorld(world, { width: SIZE, height: SIZE, elapsedSeconds: 0, deltaSeconds: 1 / 60 })
    .unwrap();

  let ticket = 9100;
  let frames = 0;

  return {
    host,
    world,
    bodyGuid,
    bodyEntity,
    simEntity,
    enqueueImpact(
      impact: Partial<ShallowWaterStreamImpactInput> & {
        positionM?: readonly [number, number, number];
      } = {},
    ) {
      const pos = impact.positionM ?? [0, 0, 0];
      const entry: ShallowWaterStreamImpactInput = {
        kind: impact.kind ?? 'splash',
        positionM: Array.isArray(pos)
          ? { x: pos[0], y: pos[1], z: pos[2] }
          : (pos as { x: number; y: number; z: number }),
        velocityMps: impact.velocityMps ?? { x: 0, y: -6.0, z: 0 },
        radiusM: impact.radiusM ?? 1.5,
        lifetimeSeconds: impact.lifetimeSeconds ?? 12.0,
        ...(impact.startOffsetSeconds !== undefined
          ? { startOffsetSeconds: impact.startOffsetSeconds }
          : {}),
      };
      const next = appendImpulseRows(impulseRows, [entry]);
      impulseRows = Array.from(next);
      impulseSequence += 1;
      world
        .set(simEntity, WaterFluidImpulseStream, { sequence: impulseSequence, rows: impulseRows })
        .unwrap();
    },
    setCenterXZ(x: number, z: number) {
      world.set(simEntity, Transform, { pos: new Float32Array([x, 0, z]) }).unwrap();
      propagateTransforms(world);
    },
    setSimState(patch: { enabled?: boolean; resetRevision?: number }) {
      if (patch.enabled !== undefined) simEnabled = patch.enabled;
      if (patch.resetRevision !== undefined) {
        resetRevision = patch.resetRevision;
        impulseRows = [];
        impulseSequence = 0;
        world.set(simEntity, WaterFluidImpulseStream, { sequence: 0, rows: [] }).unwrap();
      }
      world
        .set(simEntity, WaterFluidSimulation, {
          recipe: 0,
          body: bodyEntity,
          enabled: simEnabled,
          resetRevision,
        })
        .unwrap();
    },
    retireZone() {
      if (zoneEntity !== undefined) {
        world.despawn(zoneEntity).unwrap();
        zoneEntity = undefined;
      }
    },
    restoreZone() {
      if (zoneEntity === undefined) {
        zoneEntity = world
          .spawn(
            { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
            { component: WaterZoneInstance, data: { zone: zoneHandle } },
          )
          .unwrap();
        propagateTransforms(world);
      }
    },
    async catchUp(count: number) {
      while (frames < count - 1) await this.frame();
    },
    get frames() {
      return frames;
    },
    async frame(read = false) {
      frames++;
      const options = {
        width: SIZE,
        height: SIZE,
        elapsedSeconds: frames / 60,
        deltaSeconds: 1 / 60,
      };
      if (!read) {
        host.renderWorld(world, options).unwrap();
        return undefined;
      }
      const picture = ++ticket;
      const fieldTicket = ++ticket;
      const field = host.waterSystems.fluidSync.field(bodyGuid);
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

describe('water fluid shallow-water simulation [dawn]', () => {
  it('raises, spreads and decays a shallow-water impact wave and foam on Dawn GPU', async () => {
    const scene = await createScene({ zone: true });
    try {
      await scene.frame();
      await scene.frame();
      scene.enqueueImpact({
        positionM: [0, 0, 0],
        velocityMps: { x: 0, y: -8, z: 0 },
        radiusM: 1.5,
      });
      for (let i = 0; i < 8; i++) await scene.frame();
      const early = await scene.frame(true);
      expect(scene.host.waterSystems.fluidSync.status().active).toBe(true);
      expect(scene.host.waterSystems.fluidSync.status().instanceCount).toBe(1);

      for (let i = 0; i < 18; i++) await scene.frame();
      const later = (await scene.frame(true))?.field;

      for (let i = 0; i < 110; i++) await scene.frame();
      const late = (await scene.frame(true))?.field;
      const report = JSON.stringify({ early: early?.field, later, late });

      expect(early?.field?.finite && later?.finite && late?.finite, report).toBe(true);
      expect(early?.field?.energy ?? 0, report).toBeGreaterThan(1e-4);
      expect(early?.field?.foam ?? 0, report).toBeGreaterThan(0.05);
      expect(early?.field?.reach ?? 0, report).toBeGreaterThan(3);
      expect(later?.reach ?? 0, report).toBeGreaterThan((early?.field?.reach ?? 0) + 2);
      expect(late?.energy ?? 1, report).toBeLessThan((early?.field?.energy ?? 0) * 0.65);
    } finally {
      scene.dispose();
    }
  }, 120_000);

  it('disturbs the rendered SLW water surface, resets via resetRevision, and releases VRAM when disabled', async () => {
    const scene = await createScene({ zone: true });
    const still = await createScene({ zone: true });
    try {
      await scene.frame();
      await still.frame();
      scene.enqueueImpact({
        positionM: [0, 0, 0],
        velocityMps: { x: 0, y: -10, z: 0 },
        radiusM: 2.0,
      });
      for (let i = 0; i < 8; i++) await scene.frame();
      const early = await scene.frame(true);
      await still.catchUp(scene.frames);
      const calm = await still.frame(true);

      const disturbed = changedPixels(early?.picture as Uint8Array, calm?.picture as Uint8Array);
      expect(disturbed, JSON.stringify(early?.field)).toBeGreaterThan(40);

      // Reset revision clears history; waking with a zero-velocity tiny ping shows clean rest state.
      scene.setSimState({ resetRevision: 1 });
      scene.enqueueImpact({
        positionM: [0, 0, 0],
        velocityMps: { x: 0, y: 0, z: 0 },
        radiusM: 0.2,
        kind: 'direct',
      });
      for (let i = 0; i < 3; i++) await scene.frame();
      const afterReset = (await scene.frame(true))?.field;
      expect(afterReset?.energy ?? 1).toBeLessThan((early?.field?.energy ?? 0) * 0.05);

      // Disabling the simulation releases dynamic solver RTs and clears fluidField.
      scene.setSimState({ enabled: false, resetRevision: 1 });
      await scene.frame();
      expect(scene.host.waterSystems.fluidSync.status().active).toBe(false);
      expect(scene.host.waterSystems.fluidSync.status().instanceCount).toBe(0);
      expect(scene.host.waterSystems.fluidSync.field(scene.bodyGuid)).toBeUndefined();
    } finally {
      scene.dispose();
      still.dispose();
    }
  }, 120_000);

  it('advects the world-space wave field cleanly as the simulation grid centre moves', async () => {
    const still = await createScene({ slopingBed: true, zone: true });
    const moving = await createScene({ slopingBed: true, zone: true });
    const heights = (pixels: Uint8Array | undefined) => {
      const halves = new Uint16Array(
        (pixels as Uint8Array).buffer,
        (pixels as Uint8Array).byteOffset,
        (pixels as Uint8Array).byteLength >> 1,
      );
      return (x: number, y: number) => halfToFloat(halves[(y * GRID + x) * 4 + 2] ?? 0);
    };
    const SHIFT = 8;
    try {
      for (const s of [still, moving]) {
        for (let i = 0; i < 4; i++) await s.frame();
        s.enqueueImpact({
          positionM: [-3, 0, 0],
          velocityMps: { x: 0, y: -8, z: 0 },
          radiusM: 1.5,
        });
      }
      // 0.1 m per frame towards the shore: 30 frames carry the grid 3 m = 8 texels (24 m / 64 = 0.375 m/texel).
      for (let index = 1; index <= 30; index++) {
        moving.setCenterXZ(index * 0.1, 0);
        await moving.frame();
        await still.frame();
      }
      const a = heights((await still.frame(true))?.fieldPixels);
      const b = heights((await moving.frame(true))?.fieldPixels);
      expect(moving.host.waterSystems.fluidSync.field(moving.bodyGuid)?.centerXZ[0]).toBeCloseTo(
        3,
        3,
      );

      let wave = 0;
      let moved = 0;
      let dry = 0;
      for (let y = 0; y < GRID; y++) {
        for (let x = 0; x < GRID - SHIFT; x++) {
          wave = Math.max(wave, Math.abs(a(x + SHIFT, y)));
          moved = Math.max(moved, Math.abs(b(x, y)));
          if (x + SHIFT >= RIGHT_FROM) dry = Math.max(dry, Math.abs(b(x, y)));
        }
      }
      const report = JSON.stringify({ wave, moved, dry });
      expect(wave, report).toBeGreaterThan(0.01);
      expect(moved, report).toBeGreaterThan(0.01);
      //  SimStage[11] 5x5 wet-to-dry edge extrapolation permits a small bounded apron (< 5% of moved wave).
      expect(dry, report).toBeLessThan(0.05);
      expect(dry, report).toBeLessThan(moved * 0.1);
    } finally {
      still.dispose();
      moving.dispose();
    }
  }, 120_000);

  it('takes bathymetry from Zone GPU WaterInfoTexture, keeps dry shore dry, and retires/restores Zone cleanly', async () => {
    const zoneless = await createScene({ slopingBed: true, zone: false });
    const captured = await createScene({ slopingBed: true, zone: true });
    try {
      for (let i = 0; i < 4; i++) {
        await zoneless.frame();
        await captured.frame();
      }
      expect(zoneless.host.waterSystems.waterInfoStatus().active).toBe(false);
      expect(captured.host.waterSystems.waterInfoStatus().active).toBe(true);
      expect(captured.host.waterSystems.waterInfoStatus().feature?.zones).toHaveLength(1);

      for (const s of [zoneless, captured]) {
        s.enqueueImpact({
          positionM: [0, 0, 0],
          velocityMps: { x: 0, y: 0, z: 0 },
          radiusM: 0.2,
          kind: 'direct',
        });
        await s.frame();
        await s.frame();
        s.enqueueImpact({ positionM: [2, 0, 0], velocityMps: { x: 0, y: -8, z: 0 }, radiusM: 1.5 });
      }
      let capturedWet = 0;
      let capturedDry = 0;
      let zonelessRight = 0;
      for (let batch = 0; batch < 6; batch++) {
        for (let i = 0; i < 15; i++) {
          await zoneless.frame();
          await captured.frame();
        }
        const cf = (await captured.frame(true))?.field;
        const zf = (await zoneless.frame(true))?.field;
        capturedWet = Math.max(capturedWet, cf?.maxAbs ?? 0);
        capturedDry = Math.max(capturedDry, cf?.rightMaxAbs ?? 1);
        zonelessRight = Math.max(zonelessRight, zf?.rightMaxAbs ?? 0);
      }
      expect(capturedWet).toBeGreaterThan(0.01);
      expect(capturedDry).toBe(0);
      // Under SI manningFriction = 0.1, far-field ripple amplitude is damped yet strictly non-zero.
      expect(zonelessRight).toBeGreaterThan(0.0001);

      // Retire and restore the WaterZone without solver NaNs or crashes.
      captured.retireZone();
      for (let i = 0; i < 3; i++) {
        const read = await captured.frame(true);
        expect(read?.field?.finite).toBe(true);
      }
      expect(captured.host.waterSystems.waterInfoStatus().active).toBe(false);

      captured.restoreZone();
      for (let i = 0; i < 4; i++) await captured.frame();
      expect(captured.host.waterSystems.waterInfoStatus().active).toBe(true);
      expect(captured.host.waterSystems.waterInfoStatus().feature?.zones).toHaveLength(1);
    } finally {
      zoneless.dispose();
      captured.dispose();
    }
  }, 120_000);
});
