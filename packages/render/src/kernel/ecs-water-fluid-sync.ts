// Runs the World's water fluid plans and advanced shallow simulations on the kernel fluid feature.
//
// The water system owns instances, impulses and the fixed-step plan. Each frame this asks it for
// the plans, hands the ones the feature admits to the GPU, and confirms them back to the water
// system once the frame was submitted, so the plan advances exactly with what was simulated.
//
// An advanced simulation hands over a frame of named stages. One solver serves it: the frame's
// sources, sinks and impacts and its `Advect Water` substeps become one grid of the feature, and
// the frame is confirmed with all its stages when that grid was submitted.

import type { World } from '@forgeax/engine-ecs';
import { Collider, ColliderShapeValue } from '@forgeax/engine-physics';
import type { KernelError, Result, TextureId } from '@forgeax/engine-render-kernel';
import {
  GlobalTransform,
  WaterDispersiveMotion,
  WaterShallowCollider,
} from '@forgeax/engine-scene';
import {
  WATER_SYSTEM_RESOURCE,
  type WaterAdvancedError,
  type WaterAdvancedFrame,
  type WaterAdvancedSimulation,
  type WaterFluidError,
  type WaterFluidFrame,
  type WaterSystem,
  waterAdvancedOutputNames,
} from '@forgeax/engine-water';
import {
  MAX_WATER_FLUID_COLLIDERS,
  WATER_FLUID_KERNEL_FEATURE,
  type WaterFluidBed,
  type WaterFluidExecutionMode,
  type WaterFluidField,
  type WaterFluidGrid,
  type WaterFluidGridCollider,
  type WaterFluidGridSource,
  type WaterFluidKernelFeatureHandle,
  type WaterFluidKernelFeatureOptions,
  type WaterFluidKernelInspection,
  type WaterFluidRefusal,
} from '../water/fluid-kernel-feature';

export interface WaterFluidSyncHostAdapter {
  enableWaterFluid(
    options?: WaterFluidKernelFeatureOptions,
  ): Result<WaterFluidKernelFeatureHandle, KernelError>;
  setFeatureEnabled(name: string, enabled: boolean): boolean;
  /** Optional explicit device capability facts driving compute vs raster vs disabled fluid mode. */
  readonly fluidCapabilities?: WaterFluidKernelFeatureOptions | undefined;
  /** The terrain bed under a water body, named as the fluid plans name bodies. */
  waterFluidBed(bodyGuid: string): WaterFluidBed | undefined;
  /** The pixels of a texture named in `readbacks()` for the submitted frame. */
  readbackTicket(
    ticketId: number,
  ): Promise<
    Result<
      { readonly width: number; readonly height: number; readonly pixels: Uint8Array },
      KernelError
    >
  >;
}

export type WaterFluidSyncIssue =
  /** The water system could not plan the frame. */
  | { readonly kind: 'plan-failed'; readonly error: WaterFluidError }
  /** The feature does not simulate this instance; its plan is not confirmed. */
  | { readonly kind: 'refused'; readonly instanceId: string; readonly reason: WaterFluidRefusal }
  | { readonly kind: 'feature-failed'; readonly error: KernelError }
  /** Device lacks both compute+storage and float render targets; fluid simulation is disabled. */
  | { readonly kind: 'capability-unsupported'; readonly mode: 'disabled' }
  /** The water system rejected a simulated frame as stale. */
  | { readonly kind: 'submit-failed'; readonly error: WaterFluidError }
  /** More opted-in rigid bodies than a grid takes, or shapes without a column form; these do not displace water. */
  | { readonly kind: 'colliders-ignored'; readonly capacity: number; readonly shape: number }
  /** The water system rejected a simulated advanced frame. */
  | { readonly kind: 'advanced-submit-failed'; readonly error: WaterAdvancedError };

export interface WaterFluidSyncStatus {
  readonly active: boolean;
  readonly mode: WaterFluidExecutionMode;
  readonly issues: readonly WaterFluidSyncIssue[];
  readonly feature: WaterFluidKernelInspection | undefined;
}

const NO_ISSUES: readonly WaterFluidSyncIssue[] = Object.freeze([]);
const NO_FRAMES: readonly WaterFluidFrame[] = Object.freeze([]);

interface AdvancedPending {
  readonly id: string;
  readonly simulation: WaterAdvancedSimulation;
  readonly frame: WaterAdvancedFrame;
  /** Readback tickets and pixel format of the frame's bake pair: grid, normal. */
  bake?: {
    readonly name: string;
    readonly tickets: readonly [number, number];
    readonly format: 'rgba16float' | 'rgba32float';
  };
}

/** A texture the host reads back with the frame, for `readbackTicket`. */
export interface WaterFluidReadback {
  readonly textureId: TextureId;
  readonly ticketId: number;
  readonly format: 'rgba16float' | 'rgba32float';
}
const NO_READBACKS: readonly WaterFluidReadback[] = Object.freeze([]);
// Tickets of this sync's own readbacks; far from the small ids callers pick.
const BAKE_TICKET_BASE = 0x7a000000;

// How the kernel bed encodes depth below the water level (see the fluid feature's bed decode).
const BED_DEPTH_RANGE_M = [-4, 60] as const;

// The water system admits only unturned advanced grids (`yawRadians === 0`), so a grid is always
// axis-aligned here.
export const waterAdvancedGridId = (frame: WaterAdvancedFrame): string =>
  `advanced:${frame.body.guid}:${frame.recipe.guid}`;

/** A column with the entity it stands for and how it drives a gravity-wave field. */
export interface WaterShallowColumn extends WaterFluidGridCollider {
  readonly entity: number;
  /** `WaterDispersiveMotion.surfaceTransport`: carries water sideways only, no entry wave. */
  readonly surfaceTransport: boolean;
}

const NO_COLLIDERS: readonly WaterFluidGridCollider[] = Object.freeze([]);

/**
 * The World's opted-in rigid bodies as upright columns: the world bounds of a cuboid, sphere,
 * capsule, cylinder or cone collider. Hull and mesh colliders have no column form.
 */
export function waterShallowColliders(world: World): {
  readonly colliders: readonly WaterShallowColumn[];
  readonly overCapacity: number;
  readonly unsupported: number;
} {
  const query = world.query({ read: [WaterShallowCollider, Collider, GlobalTransform] });
  const colliders: WaterShallowColumn[] = [];
  let overCapacity = 0;
  let unsupported = 0;
  if (query.ok)
    query.value.forEach((row) => {
      const opted = row.get(WaterShallowCollider);
      if (!opted.enabled) return;
      const collider = row.get(Collider);
      const shape = collider.shape;
      let x = collider.radius;
      let y = collider.radius;
      let z = collider.radius;
      if (shape === ColliderShapeValue.cuboid) {
        x = collider.halfExtents[0] ?? 0;
        y = collider.halfExtents[1] ?? 0;
        z = collider.halfExtents[2] ?? 0;
      } else if (shape === ColliderShapeValue.capsule) y = collider.halfHeight + collider.radius;
      else if (shape === ColliderShapeValue.cylinder || shape === ColliderShapeValue.cone)
        y = collider.halfHeight;
      else if (shape !== ColliderShapeValue.sphere) {
        unsupported++;
        return;
      }
      if (colliders.length === MAX_WATER_FLUID_COLLIDERS) {
        overCapacity++;
        return;
      }
      const m = row.get(GlobalTransform).world;
      const extent = (row0: number) =>
        Math.abs(m[row0] ?? 0) * x +
        Math.abs(m[row0 + 4] ?? 0) * y +
        Math.abs(m[row0 + 8] ?? 0) * z;
      const halfY = extent(1);
      const centreY = m[13] ?? 0;
      colliders.push({
        centerXZ: [m[12] ?? 0, m[14] ?? 0],
        halfExtentXZ: [extent(0), extent(2)],
        bottomY: centreY - halfY,
        topY: centreY + halfY,
        round: shape === ColliderShapeValue.sphere,
        entity: Number(row.entity),
        surfaceTransport: opted.dispersiveMotion === WaterDispersiveMotion.surfaceTransport,
      });
    });
  return { colliders, overCapacity, unsupported };
}

/** The grid the fluid feature steps for one advanced simulation frame. */
export function waterAdvancedGrid(
  frame: WaterAdvancedFrame,
  colliders: readonly WaterFluidGridCollider[] = NO_COLLIDERS,
): WaterFluidGrid {
  const config = frame.recipe.asset.shallowStageConfig;
  let steps = 0;
  let dt = 0;
  for (const task of frame.stages)
    if (task.stage === 'Advect Water') {
      steps++;
      dt = task.deltaSeconds;
    }
  const foam = frame.recipe.asset.enabledFeatures.includes('shallowFoam');
  const emission = config.foam.emission;
  const levelY = frame.transform.heightOriginM;
  return {
    id: waterAdvancedGridId(frame),
    bodyGuid: frame.body.guid,
    generation: frame.generation,
    reset: frame.reset,
    resolution: config.gridResolution,
    centerXZ: frame.transform.centerXZ,
    extentXZ: frame.transform.extentM,
    levelY,
    useBed: config.waterInfoRequired,
    restDepthM: config.initialDepthM,
    steps: dt > 0 ? steps : 0,
    dt,
    gravity: config.gravityMPerSec2,
    velocityLossPerSecond: config.frictionPerSecond + config.velocityDissipationPerSecond,
    maximumVelocity: config.maximumVelocityMPerSec,
    dryDepthM: config.dryDepthM,
    maximumDepthM: config.maximumDepthM,
    foamInjectionPerSecond: foam ? emission.multiplier : 0,
    foamSpeed: emission.speed.range[1],
    foamSlopeMinimum: emission.depthDifference.range[0],
    foamSlopeRange: emission.depthDifference.range[1] - emission.depthDifference.range[0],
    foamLossPerSecond: config.foam.dissipationRatePerSecond,
    // A body moving down pushes the surface down by what it travels in the frame, at most half
    // its radius.
    impulses: frame.impacts.map((impact) => {
      const limit = impact.radiusM * 0.5;
      const push = impact.velocityMPerSec[1] * frame.deltaSeconds;
      return [
        impact.positionM[0],
        impact.positionM[2],
        impact.radiusM,
        Math.min(Math.max(push, -limit), limit),
        0,
      ] as const;
    }),
    sources: frame.sourceSinks
      .filter((value) => value.enabled)
      .map(
        (value): WaterFluidGridSource => ({
          kind: value.kind,
          centerXZ: [value.positionM[0], value.positionM[2]],
          halfExtentXZ: [value.extentM[0] * 0.5, value.extentM[2] * 0.5],
          yawRadians: value.yawRadians,
          levelY: value.positionM[1] + value.extentM[1] * 0.5,
          drainPerSecond: value.sinkDissipationPerSecond,
          velocityXZ: [value.velocityMPerSec[0], value.velocityMPerSec[2]],
          additiveVelocity: value.additiveVelocity,
        }),
      ),
    bake: frame.bakeRequest !== null && frame.bakeCapture !== undefined,
    colliders: config.rigidMeshCollisions.kind === 'disabled' ? NO_COLLIDERS : colliders,
  };
}
// A new sync means a new device: plans of an earlier one must not continue on it.
let nextDeviceGeneration = 1;

export class EcsWaterFluidSync {
  private readonly deviceGeneration = nextDeviceGeneration++;
  private handle: WaterFluidKernelFeatureHandle | undefined;
  private enabled = false;
  private issues: readonly WaterFluidSyncIssue[] = NO_ISSUES;
  private pending: readonly WaterFluidFrame[] = NO_FRAMES;
  private advanced: AdvancedPending[] = [];
  private bakeReadbacks: readonly WaterFluidReadback[] = NO_READBACKS;
  private nextTicket = BAKE_TICKET_BASE;
  private host: WaterFluidSyncHostAdapter | undefined;
  private sourceFrame = 0;
  private water: WaterSystem | undefined;
  private clockSeconds = 0;

  private collectAdvancedSimulations(
    world: World,
    host: WaterFluidSyncHostAdapter,
  ): { readonly grids: WaterFluidGrid[]; readonly candidates: AdvancedPending[] } {
    const grids: WaterFluidGrid[] = [];
    const candidates: AdvancedPending[] = [];
    let bodies: ReturnType<typeof waterShallowColliders> | undefined;
    for (const simulation of this.water?.advancedSimulations() ?? []) {
      const config = simulation.recipe.asset.shallowStageConfig;
      if (config.waterInfoRequired) {
        const bed = host.waterFluidBed(simulation.body.guid);
        const bodyGeneration = simulation.body.generation;
        if (bed === undefined) simulation.bindWaterInfo({ status: 'pending', bodyGeneration });
        else {
          const spanX = 1 / bed.invSpanX;
          const spanZ = 1 / bed.invSpanZ;
          simulation.bindWaterInfo({
            status: 'ready',
            bodyGeneration,
            zoneGeneration: bodyGeneration,
            targetName: `${WATER_FLUID_KERNEL_FEATURE}.bed`,
            targetFormat: 'rgba16float',
            slice: 0,
            centerXZ: [bed.minX + spanX * 0.5, bed.minZ + spanZ * 0.5],
            extentM: [spanX, spanZ],
            waterHeightRangeM: [bed.levelY, bed.levelY],
            groundHeightRangeM: [
              bed.levelY - BED_DEPTH_RANGE_M[1],
              bed.levelY - BED_DEPTH_RANGE_M[0],
            ],
            maxVelocityMPerSec: config.maximumVelocityMPerSec,
          });
        }
      }
      const frame = simulation.frame();
      if (frame === undefined) continue;
      const id = waterAdvancedGridId(frame);
      if (
        bodies === undefined &&
        frame.recipe.asset.shallowStageConfig.rigidMeshCollisions.kind !== 'disabled'
      ) {
        bodies = waterShallowColliders(world);
        if (bodies.overCapacity + bodies.unsupported > 0)
          this.issues = [
            ...this.issues,
            { kind: 'colliders-ignored', capacity: bodies.overCapacity, shape: bodies.unsupported },
          ];
      }
      grids.push(waterAdvancedGrid(frame, bodies?.colliders));
      candidates.push({ id, simulation, frame });
    }
    return { grids, candidates };
  }

  /**
   * `elapsedSeconds` is the scene clock when the host has one; otherwise the plans advance by
   * `deltaSeconds`, or by a sixtieth of a second per frame.
   */
  sync(
    world: World,
    host: WaterFluidSyncHostAdapter,
    sourceFrame: number,
    elapsedSeconds: number | undefined,
    deltaSeconds: number | undefined,
  ): void {
    this.issues = NO_ISSUES;
    this.pending = NO_FRAMES;
    this.advanced = [];
    this.bakeReadbacks = NO_READBACKS;
    this.host = host;
    this.sourceFrame = sourceFrame;
    this.clockSeconds = elapsedSeconds ?? this.clockSeconds + (deltaSeconds ?? 1 / 60);
    this.water = world.hasResource(WATER_SYSTEM_RESOURCE)
      ? world.getResource<WaterSystem>(WATER_SYSTEM_RESOURCE)
      : undefined;
    let frames = NO_FRAMES;
    if (this.water !== undefined) {
      const planned = this.water.fluid.prepare(
        this.clockSeconds,
        this.deviceGeneration,
        sourceFrame,
      );
      if (planned.ok) frames = planned.value;
      else this.issues = [{ kind: 'plan-failed', error: planned.error }];
    }
    const { grids, candidates } = this.collectAdvancedSimulations(world, host);
    if (frames.length + grids.length > 0 && this.handle === undefined) {
      const created = host.enableWaterFluid(host.fluidCapabilities);
      if (created.ok) this.handle = created.value;
      else this.issues = [...this.issues, { kind: 'feature-failed', error: created.error }];
    }
    const handle = this.handle;
    if (handle === undefined) return;
    if (handle.mode === 'disabled') {
      if (frames.length + grids.length > 0) {
        this.issues = [...this.issues, { kind: 'capability-unsupported', mode: 'disabled' }];
      }
      if (this.enabled) {
        host.setFeatureEnabled(WATER_FLUID_KERNEL_FEATURE, false);
        this.enabled = false;
      }
      return;
    }
    const admission = handle.setFrames(frames, (bodyGuid) => host.waterFluidBed(bodyGuid), grids);
    this.pending = admission.accepted;
    this.advanced = candidates.filter((entry) => admission.acceptedGrids.includes(entry.id));
    this.scheduleBakes(world, handle);
    if (admission.refused.length > 0)
      this.issues = [
        ...this.issues,
        ...admission.refused.map((refusal) => ({ kind: 'refused' as const, ...refusal })),
      ];
    const active = admission.accepted.length + admission.acceptedGrids.length > 0;
    if (this.enabled !== active) {
      host.setFeatureEnabled(WATER_FLUID_KERNEL_FEATURE, active);
      this.enabled = active;
    }
  }

  private resolveBakeFormat(
    handle: NonNullable<EcsWaterFluidSync['handle']>,
    bake: { readonly format?: 'rgba16float' | 'rgba32float' | undefined },
  ): 'rgba16float' | 'rgba32float' {
    if (bake.format === 'rgba32float' || bake.format === 'rgba16float') return bake.format;
    const caps = this.host?.fluidCapabilities;
    if (
      handle.mode === 'raster' &&
      caps?.rgba16floatRenderable === false &&
      caps?.rgba32floatRenderable === true
    ) {
      return 'rgba32float';
    }
    return 'rgba16float';
  }

  /** Reserves readback tickets for every accepted simulation whose frame requests a bake. */
  private scheduleBakes(world: World, handle: NonNullable<EcsWaterFluidSync['handle']>): void {
    for (const entry of this.advanced) {
      if (entry.frame.bakeRequest === null) continue;
      const bake = handle.bake(entry.id);
      // No pair: the frame is still confirmed, and the simulation is told the copy is unavailable.
      if (bake === undefined) continue;
      const format = this.resolveBakeFormat(
        handle,
        bake as { readonly format?: 'rgba16float' | 'rgba32float' | undefined },
      );
      const tickets = [this.nextTicket++, this.nextTicket++] as const;
      entry.bake = {
        name: waterAdvancedOutputNames(
          entry.frame.recipe.guid,
          entry.frame.body.guid,
          world.identity,
        ).bake,
        tickets,
        format,
      };
      this.bakeReadbacks = [
        ...this.bakeReadbacks,
        { textureId: bake.grid, ticketId: tickets[0], format },
        { textureId: bake.normal, ticketId: tickets[1], format },
      ];
    }
  }

  /** Textures the frame that carries this sync's plans must read back. */
  readbacks(): readonly WaterFluidReadback[] {
    return this.bakeReadbacks;
  }

  /** The frame that carried this sync's plans was submitted to the device. */
  submitted(): void {
    const water = this.water;
    if (water === undefined) return;
    for (const frame of this.pending) {
      const confirmed = water.fluid.submit(frame);
      if (!confirmed.ok)
        this.issues = [...this.issues, { kind: 'submit-failed', error: confirmed.error }];
    }
    this.pending = NO_FRAMES;
    for (const entry of this.advanced) {
      const { simulation, frame } = entry;
      const completion = {
        frameId: this.sourceFrame,
        deviceGeneration: this.deviceGeneration,
        graphGeneration: 0,
      };
      const submitted = simulation.submitted(frame, frame.stages.length);
      const completed = submitted.ok ? simulation.completed(frame, completion) : submitted;
      if (!completed.ok) {
        this.issues = [...this.issues, { kind: 'advanced-submit-failed', error: completed.error }];
        continue;
      }
      if (frame.bakeRequest === null) continue;
      const host = this.host;
      const handle = this.handle;
      const bake = entry.bake;
      if (bake === undefined || host === undefined) {
        simulation.unavailableReadbacks(frame, { reason: 'no-bake-pair' });
        continue;
      }
      // The pixels arrive after the frame; the simulation checks them against this completion.
      void Promise.all([host.readbackTicket(bake.tickets[0]), host.readbackTicket(bake.tickets[1])])
        .then(([grid, normal]) => {
          if (!grid.ok || !normal.ok) {
            simulation.unavailableReadbacks(frame, grid.ok ? normal : grid);
            return;
          }
          const bytesPerPixel = bake.format === 'rgba32float' ? 16 : 8;
          const row = (name: string, read: typeof grid.value) => ({
            name,
            format: bake.format,
            width: read.width,
            height: read.height,
            bytesPerRow: read.width * bytesPerPixel,
            bytes: read.pixels,
            completion,
          });
          simulation.acceptReadbacks(frame, [
            row(bake.name, grid.value),
            row(`${bake.name}-normal`, normal.value),
          ]);
        })
        .finally(() => handle?.releaseBake(entry.id));
    }
    this.advanced = [];
    this.bakeReadbacks = NO_READBACKS;
  }

  field(bodyGuid: string): WaterFluidField | undefined {
    return this.enabled ? this.handle?.field(bodyGuid) : undefined;
  }

  status(): WaterFluidSyncStatus {
    return {
      active: this.enabled,
      mode: this.handle?.mode ?? 'disabled',
      issues: this.issues,
      feature: this.handle?.inspect(),
    };
  }
}
