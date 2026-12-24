import { World } from '@forgeax/engine-ecs';
import { vec3 } from '@forgeax/engine-math';
import { ok, PhysicsError } from '@forgeax/engine-types';
import { describe, expect, it, vi } from 'vitest';
import { inspectPhysicsCapabilities } from '../capabilities.js';
import { createFxp1RapierModule, Fxp1World } from '../fxp1/index.js';
import { align4, encodeUtf8, FXTS_MAGIC } from '../fxp1-binary.js';
import type { PhysicsWorld } from '../physics-world.js';
import { assertNoLegacy2DPhysicsConfig } from '../solver-options.js';
import {
  beginStaticPhysicsGroup,
  StaticResidencyError,
  supportsStaticPhysicsGroups,
} from '../static-residency.js';

function makeFakeSnapshotBytes(meta: Record<string, unknown>): Uint8Array {
  const rustBytes = new Uint8Array(8);
  const metaBytes = encodeUtf8(JSON.stringify(meta));
  const paddedRust = align4(rustBytes.byteLength);
  const out = new Uint8Array(12 + paddedRust + metaBytes.byteLength);
  const view = new DataView(out.buffer);
  view.setUint32(0, FXTS_MAGIC, true);
  view.setUint32(4, rustBytes.byteLength, true);
  view.setUint32(8, metaBytes.byteLength, true);
  out.set(rustBytes, 12);
  out.set(metaBytes, 12 + paddedRust);
  return out;
}

describe('D45: explicit rejection of legacy 2D physics config and snapshots', () => {
  it.each([
    '2d',
    'rapier2d',
    { dim: 2 },
    { dimension: '2d' },
    { dimension: 2 },
    { mode: '2d' },
    { backend: 'rapier2d' },
    { physics: '2d' },
    { gravity: [0, -9.81] },
    { gravity: { x: 0, y: -9.81 } },
  ])('rejects legacy 2D physics config %j with PhysicsError', (input) => {
    expect(() => assertNoLegacy2DPhysicsConfig(input)).toThrow(PhysicsError);
  });

  it('accepts valid 3D physics options', () => {
    expect(() => assertNoLegacy2DPhysicsConfig(undefined)).not.toThrow();
    expect(() => assertNoLegacy2DPhysicsConfig({ solverIterations: 6 })).not.toThrow();
    expect(() => assertNoLegacy2DPhysicsConfig({ gravity: [0, -9.81, 0] })).not.toThrow();
    expect(() =>
      assertNoLegacy2DPhysicsConfig({ gravity: { x: 0, y: -9.81, z: 0 } }),
    ).not.toThrow();
  });

  it('rejects dim=2 in createFxp1RapierModule and Fxp1World.restoreSnapshot', () => {
    expect(() => createFxp1RapierModule(2 as never)).toThrow(PhysicsError);
    const legacy2DSnapshot = makeFakeSnapshotBytes({ dim: 2, nextHandleId: 1 });
    expect(() => Fxp1World.restoreSnapshot(legacy2DSnapshot)).toThrow(PhysicsError);
    expect(() => Fxp1World.restoreSnapshot(new Uint8Array(0), 2 as never)).toThrow(PhysicsError);
  });
});

describe('03 + 10: optional static-group residency capability on PhysicsWorld', () => {
  it('detects absence on custom 3D solvers and fails transactionally without mutating or disposing', () => {
    const dispose = vi.fn();
    const customSolver: PhysicsWorld = {
      dispose,
      setGravity: vi.fn(),
      getGravity: () => vec3.create(0, -9.81, 0),
      raycast: () => undefined,
      teleport: vi.fn(),
      moveAndSlide: () => vec3.create(0, 0, 0),
      step: vi.fn(),
      getBodyCount: () => 0,
      hasBody: () => false,
    };

    expect(supportsStaticPhysicsGroups(undefined)).toBe(false);
    expect(supportsStaticPhysicsGroups(customSolver)).toBe(false);
    expect(inspectPhysicsCapabilities(customSolver).staticResidency).toBe(false);

    const world = new World();
    const result = beginStaticPhysicsGroup(customSolver, world, [], () => ok(undefined));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBeInstanceOf(StaticResidencyError);
      expect(result.error.code).toBe('static-residency-invalid');
    }
    // Borrowed solver is never disposed on static-group rejection.
    expect(dispose).not.toHaveBeenCalled();
  });

  it('reports capability and delegates when beginStaticResidency is implemented', () => {
    const fakeGroup = {
      isCurrent: () => true,
      prepareStep: vi.fn(),
      accept: vi.fn(),
      retireStep: vi.fn(),
      inspect: vi.fn(),
    };
    const beginStaticResidency = vi.fn(() => ok(fakeGroup));
    const solverWithResidency = {
      beginStaticResidency,
      dispose: vi.fn(),
    } as unknown as PhysicsWorld;

    expect(supportsStaticPhysicsGroups(solverWithResidency)).toBe(true);
    expect(inspectPhysicsCapabilities(solverWithResidency).staticResidency).toBe(true);

    const world = new World();
    const guard = () => ok(undefined);
    const result = beginStaticPhysicsGroup(solverWithResidency, world, [], guard, 0);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value).toBe(fakeGroup);
    expect(beginStaticResidency).toHaveBeenCalledWith(world, [], guard, 0);
  });
});
