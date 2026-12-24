// ECS-to-render shallow-water fluid synchronization and XZ-culled collider extraction.
import type { World } from '@forgeax/engine-ecs';
import { Collider, ColliderShapeValue } from '@forgeax/engine-physics';
import type { KernelError, Result, TextureId } from '@forgeax/engine-render-kernel';
import { GlobalTransform, WaterShallowCollider } from '@forgeax/engine-scene';
import { WATER_SYSTEM_RESOURCE } from '../contracts.js';
import type { WaterFluidError, WaterFluidFrame } from '../fluid-simulation.js';
import type { WaterSystem } from '../system.js';
import {
  MAX_WATER_FLUID_COLLIDERS,
  WATER_FLUID_KERNEL_FEATURE,
  type WaterFluidBed,
  type WaterFluidExecutionMode,
  type WaterFluidField,
  type WaterFluidGridCollider,
  type WaterFluidKernelFeatureHandle,
  type WaterFluidKernelFeatureOptions,
  type WaterFluidKernelInspection,
  type WaterFluidRefusal,
} from './fluid-kernel-feature';

export interface WaterFluidSyncHostAdapter {
  readonly fluidCapabilities?: WaterFluidKernelFeatureOptions | undefined;
  enableWaterFluid(
    options?: WaterFluidKernelFeatureOptions,
  ): Result<WaterFluidKernelFeatureHandle, KernelError>;
  setFeatureEnabled(name: string, enabled: boolean): boolean;
  waterFluidBed(bodyGuid: string): WaterFluidBed | undefined;
}

export type WaterFluidSyncIssue =
  | Readonly<{ kind: 'plan-failed' | 'submit-failed'; error: WaterFluidError }>
  | Readonly<{ kind: 'feature-failed'; error: KernelError }>
  | Readonly<{ kind: 'capability-unsupported'; mode: 'disabled' }>
  | Readonly<{ kind: 'refused'; instanceId: string; reason: WaterFluidRefusal }>
  | Readonly<{ kind: 'colliders-ignored'; capacity: number; shape: number }>;

export interface WaterFluidSyncStatus {
  readonly active: boolean;
  readonly mode: WaterFluidExecutionMode;
  readonly issues: readonly WaterFluidSyncIssue[];
  readonly feature: WaterFluidKernelInspection | undefined;
}

export interface WaterFluidReadback {
  readonly textureId: TextureId;
  readonly ticketId: number;
  readonly format: 'rgba16float' | 'rgba32float';
}

export type WaterShallowColumn = WaterFluidGridCollider & { readonly entity: number };

const EMPTY_ISSUES: readonly WaterFluidSyncIssue[] = Object.freeze([]);
const EMPTY_FRAMES: readonly WaterFluidFrame[] = Object.freeze([]);
const EMPTY_READBACKS: readonly WaterFluidReadback[] = Object.freeze([]);

function colliderLocalHalfExtents(
  shape: number,
  radius: number,
  halfHeight: number,
  halfExtentX: number,
  halfExtentY: number,
  halfExtentZ: number,
): [number, number, number] | undefined {
  if (shape === ColliderShapeValue.cuboid) return [halfExtentX, halfExtentY, halfExtentZ];
  if (shape === ColliderShapeValue.capsule) return [radius, halfHeight + radius, radius];
  if (shape === ColliderShapeValue.cylinder || shape === ColliderShapeValue.cone) {
    return [radius, halfHeight, radius];
  }
  if (shape === ColliderShapeValue.sphere) return [radius, radius, radius];
  return undefined;
}

function projectedMatrixExtent(
  matrices: ArrayLike<number>,
  matrixOffset: number,
  axisRow: number,
  localX: number,
  localY: number,
  localZ: number,
): number {
  return (
    Math.abs(matrices[matrixOffset + axisRow] ?? 0) * localX +
    Math.abs(matrices[matrixOffset + axisRow + 4] ?? 0) * localY +
    Math.abs(matrices[matrixOffset + axisRow + 8] ?? 0) * localZ
  );
}

function intersectsActiveFluidGrid(
  centerX: number,
  centerZ: number,
  halfExtentX: number,
  halfExtentZ: number,
  frames?: readonly WaterFluidFrame[],
): boolean {
  if (!frames || frames.length === 0) return true;
  for (const frame of frames) {
    const gridCenter = frame.instance.centerM;
    const gridExtent = frame.instance.recipe.gridExtentM;
    if (
      Math.abs(centerX - gridCenter[0]) <= halfExtentX + gridExtent[0] * 0.5 &&
      Math.abs(centerZ - gridCenter[2]) <= halfExtentZ + gridExtent[1] * 0.5
    ) {
      return true;
    }
  }
  return false;
}

export function waterShallowColliders(
  world: World,
  frames?: readonly WaterFluidFrame[],
): { colliders: WaterShallowColumn[]; overCapacity: number; unsupported: number } {
  const query = world.query({ read: [WaterShallowCollider, Collider, GlobalTransform] });
  const colliders: WaterShallowColumn[] = [];
  let overCapacity = 0;
  let unsupported = 0;
  const spans = query.ok ? query.value.spans() : undefined;
  if (!spans?.ok) return { colliders, overCapacity, unsupported };

  for (const span of spans.value) {
    const enabledColumn = span.get(WaterShallowCollider).enabled;
    const {
      shape: shapes,
      radius: radii,
      halfHeight: halfHeights,
      halfExtents,
    } = span.get(Collider);
    const matrices = span.get(GlobalTransform).world;
    for (let index = 0; index < span.length; index++) {
      if (enabledColumn[index] === 0) continue;
      const shape = shapes[index] ?? 0;
      const extentOffset = index * 3;
      const localHalf = colliderLocalHalfExtents(
        shape,
        radii[index] ?? 0,
        halfHeights[index] ?? 0,
        halfExtents[extentOffset] ?? 0,
        halfExtents[extentOffset + 1] ?? 0,
        halfExtents[extentOffset + 2] ?? 0,
      );
      if (!localHalf) {
        unsupported++;
        continue;
      }
      const [localX, localY, localZ] = localHalf;
      const matrixOffset = index * 16;
      const centerX = matrices[matrixOffset + 12] ?? 0;
      const centerY = matrices[matrixOffset + 13] ?? 0;
      const centerZ = matrices[matrixOffset + 14] ?? 0;
      const halfExtentX = projectedMatrixExtent(matrices, matrixOffset, 0, localX, localY, localZ);
      const halfExtentZ = projectedMatrixExtent(matrices, matrixOffset, 2, localX, localY, localZ);
      if (!intersectsActiveFluidGrid(centerX, centerZ, halfExtentX, halfExtentZ, frames)) continue;
      if (colliders.length === MAX_WATER_FLUID_COLLIDERS) {
        overCapacity++;
        continue;
      }
      const halfExtentY = projectedMatrixExtent(matrices, matrixOffset, 1, localX, localY, localZ);
      colliders.push({
        centerXZ: [centerX, centerZ],
        halfExtentXZ: [halfExtentX, halfExtentZ],
        bottomY: centerY - halfExtentY,
        topY: centerY + halfExtentY,
        round: shape === ColliderShapeValue.sphere,
        entity: Number(span.entities[index]),
      });
    }
  }
  return { colliders, overCapacity, unsupported };
}

let nextDeviceGeneration = 1;

export class EcsWaterFluidSync {
  private readonly deviceGeneration = nextDeviceGeneration++;
  private handle: WaterFluidKernelFeatureHandle | undefined;
  private enabled = false;
  private issues: readonly WaterFluidSyncIssue[] = EMPTY_ISSUES;
  private pendingFrames: readonly WaterFluidFrame[] = EMPTY_FRAMES;
  private water: WaterSystem | undefined;
  private clockSeconds = 0;

  private setActive(host: WaterFluidSyncHostAdapter, active: boolean): void {
    if (this.enabled !== active) {
      host.setFeatureEnabled(WATER_FLUID_KERNEL_FEATURE, active);
      this.enabled = active;
    }
  }

  private prepareFrames(
    world: World,
    sourceFrame: number,
    issues: WaterFluidSyncIssue[],
  ): readonly WaterFluidFrame[] {
    this.water = world.hasResource(WATER_SYSTEM_RESOURCE)
      ? world.getResource<WaterSystem>(WATER_SYSTEM_RESOURCE)
      : undefined;
    if (!this.water) return EMPTY_FRAMES;
    const prepared = this.water.fluid.prepare(
      this.clockSeconds,
      this.deviceGeneration,
      sourceFrame,
    );
    if (prepared.ok) return prepared.value;
    issues.push({ kind: 'plan-failed', error: prepared.error });
    return EMPTY_FRAMES;
  }

  sync(
    world: World,
    host: WaterFluidSyncHostAdapter,
    sourceFrame: number,
    elapsedSeconds?: number,
    deltaSeconds?: number,
  ): void {
    this.pendingFrames = EMPTY_FRAMES;
    this.clockSeconds = elapsedSeconds ?? this.clockSeconds + (deltaSeconds ?? 1 / 60);
    const collectedIssues: WaterFluidSyncIssue[] = [];

    const frames = this.prepareFrames(world, sourceFrame, collectedIssues);
    if (frames.length > 0 && !this.handle) {
      const enabled = host.enableWaterFluid(host.fluidCapabilities);
      if (enabled.ok) {
        this.handle = enabled.value;
      } else {
        collectedIssues.push({ kind: 'feature-failed', error: enabled.error });
      }
    }
    if (!this.handle) {
      this.issues = collectedIssues.length > 0 ? collectedIssues : EMPTY_ISSUES;
      return;
    }
    if (this.handle.mode === 'disabled') {
      if (frames.length > 0) {
        collectedIssues.push({ kind: 'capability-unsupported', mode: 'disabled' });
      }
      this.issues = collectedIssues.length > 0 ? collectedIssues : EMPTY_ISSUES;
      this.setActive(host, false);
      return;
    }

    const colliderScan = frames.length > 0 ? waterShallowColliders(world, frames) : undefined;
    if (colliderScan && colliderScan.overCapacity + colliderScan.unsupported > 0) {
      collectedIssues.push({
        kind: 'colliders-ignored',
        capacity: colliderScan.overCapacity,
        shape: colliderScan.unsupported,
      });
    }

    const admission = this.handle.setFrames(
      frames,
      (bodyGuid) => host.waterFluidBed(bodyGuid),
      undefined,
      colliderScan?.colliders,
    );
    this.pendingFrames = admission.accepted;
    for (const refusal of admission.refused) {
      collectedIssues.push({ kind: 'refused', ...refusal });
    }
    this.issues = collectedIssues.length > 0 ? collectedIssues : EMPTY_ISSUES;
    this.setActive(host, admission.accepted.length > 0);
  }

  readbacks(): readonly WaterFluidReadback[] {
    return EMPTY_READBACKS;
  }

  submitted(): void {
    if (!this.water) return;
    let submitIssues: WaterFluidSyncIssue[] | undefined;
    for (const frame of this.pendingFrames) {
      const submitted = this.water.fluid.submit(frame);
      if (!submitted.ok) {
        submitIssues ??= [...this.issues];
        submitIssues.push({ kind: 'submit-failed', error: submitted.error });
      }
    }
    if (submitIssues) this.issues = submitIssues;
    this.pendingFrames = EMPTY_FRAMES;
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

  /** Drains pending frame state and releases GPU fluid resources on unload or replacement. */
  dispose(): void {
    this.pendingFrames = EMPTY_FRAMES;
    this.issues = EMPTY_ISSUES;
    this.enabled = false;
    this.water = undefined;
    this.handle?.dispose();
    this.handle = undefined;
  }
}
