import { loadRapier3D } from '../wasm-loader.js';
import { activateTestPhysicsBackend, shouldRunNativePhysicsTests } from './support/dual-backend.js';
// The SIMD payload solves cloth constraints four at a time; the scalar payload one by one. Both
// must leave the same state behind, including what the end-of-step write-back derives from the
// last substep: plastic flow of the edge rest lengths and the tear load.

import { describe, expect, it } from 'vitest';

const NU = 12;
const NV = 8;

// biome-ignore lint/suspicious/noExplicitAny: raw Rapier module namespace
async function hangingCloth(RAPIER: any, material: (m: any) => void) {
  const world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
  const mat = RAPIER.SoftBodyMaterial.uniform(8, 0.2);
  material(mat);
  const desc = RAPIER.SoftBodyDesc.cloth(
    { x: 0, y: 2, z: 0 },
    { x: 0.1, y: 0, z: 0 },
    { x: 0, y: 0, z: 0.1 },
    NU,
    NV,
  )
    .setMaterial(mat)
    .setParticleMass(0.05);
  const soft = world.createSoftBody(desc);
  // Held along one edge, so its own weight stretches it while it swings down.
  for (let i = 0; i <= NU; i++) soft.setParticlePinned(i, true);
  for (let step = 0; step < 90; step++) world.step();
  const rest = Float32Array.from({ length: soft.numEdges() }, (_, i) => soft.edgeRestLength(i));
  const stress = Float32Array.from({ length: soft.numEdges() }, (_, i) => soft.edgeStress(i));
  const positions = Float32Array.from(soft.particlePositions());
  world.free();
  return { rest, stress, positions };
}

async function bothPayloads() {
  const simd = (await import('../../pkg/rapier-simd.mjs')).default;
  const scalar = (await import('../../pkg/rapier.mjs')).default;
  await simd.init();
  await scalar.init();
  return { simd, scalar };
}

/** Largest absolute difference between two arrays of equal length. */
function gap(a: Float32Array, b: Float32Array): number {
  expect(a.length).toBe(b.length);
  let worst = 0;
  for (let i = 0; i < a.length; i++)
    worst = Math.max(worst, Math.abs((a[i] as number) - (b[i] as number)));
  return worst;
}

/**
 * A cloth whose constraints keep changing under the solver: pins released and restored, a new
 * material, a neighbour that comes and goes, then a material weak enough to tear.
 */
// biome-ignore lint/suspicious/noExplicitAny: raw Rapier module namespace
async function changingCloth(RAPIER: any) {
  const world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
  const sheet = (x: number) =>
    RAPIER.SoftBodyDesc.cloth(
      { x, y: 2, z: 0 },
      { x: 0.1, y: 0, z: 0 },
      { x: 0, y: 0, z: 0.1 },
      NU,
      NV,
    )
      .setMaterial(RAPIER.SoftBodyMaterial.uniform(8, 0.2))
      .setParticleMass(0.05);
  const soft = world.createSoftBody(sheet(0));
  const run = (steps: number) => {
    for (let step = 0; step < steps; step++) world.step();
  };
  for (let i = 0; i <= NU; i++) soft.setParticlePinned(i, true);
  run(20);
  for (let i = 0; i < 4; i++) soft.setParticlePinned(i, false);
  run(10);
  soft.setMaterial(RAPIER.SoftBodyMaterial.uniform(14, 0.6));
  run(10);
  const neighbour = world.createSoftBody(sheet(3));
  neighbour.setParticlePinned(0, true);
  run(10);
  world.removeSoftBody(neighbour);
  run(10);
  for (let i = 0; i < 4; i++) soft.setParticlePinned(i, true);
  run(5);
  const edgesBefore = soft.numEdges();
  const weak = RAPIER.SoftBodyMaterial.uniform(14, 0.6);
  weak.tearStrain = 0.01;
  weak.tearSmoothing = 0;
  soft.setMaterial(weak);
  run(40);
  const state = {
    torn: edgesBefore - soft.numEdges(),
    rest: Float32Array.from({ length: soft.numEdges() }, (_, i) => soft.edgeRestLength(i)),
    positions: Float32Array.from(soft.particlePositions()),
  };
  world.free();
  return state;
}

describe('cloth solved four at a time matches cloth solved one by one', () => {
  it('plastic flow reads the edge lengths of the last substep', async () => {
    const { simd, scalar } = await bothPayloads();
    const plastic = (m: {
      edgePlasticYield?: number;
      edgePlasticCreep?: number;
      edgePlasticMax?: number;
    }) => {
      m.edgePlasticYield = 0.002;
      m.edgePlasticCreep = 20;
      m.edgePlasticMax = 0.5;
    };
    const a = await hangingCloth(simd, plastic);
    const b = await hangingCloth(scalar, plastic);
    const initial = 0.1;
    const flowed = Array.from(b.rest).filter((r) => Math.abs(r - initial) > 1e-4).length;
    // The scene must exercise the flow, or the comparison proves nothing.
    expect(flowed).toBeGreaterThan(10);
    expect(gap(a.rest, b.rest)).toBe(0);
    expect(gap(a.positions, b.positions)).toBe(0);
  });

  it('keeps matching while pins, material, neighbours and topology change', async () => {
    const { simd, scalar } = await bothPayloads();
    const a = await changingCloth(simd);
    const b = await changingCloth(scalar);
    // The scene must tear, or the topology change is not exercised.
    expect(b.torn).toBeGreaterThan(0);
    expect(a.torn).toBe(b.torn);
    expect(gap(a.rest, b.rest)).toBe(0);
    expect(gap(a.positions, b.positions)).toBe(0);
  });

  it('the tear load reads the edge lengths of the last substep', async () => {
    const { simd, scalar } = await bothPayloads();
    // biome-ignore lint/suspicious/noExplicitAny: raw Rapier material
    const tearing = (m: any) => {
      // Far above what the cloth's weight reaches: stress accumulates, nothing tears.
      m.tearStrain = 50;
    };
    const a = await hangingCloth(simd, tearing);
    const b = await hangingCloth(scalar, tearing);
    expect(Math.max(...b.stress)).toBeGreaterThan(0);
    expect(gap(a.stress, b.stress)).toBe(0);
    expect(gap(a.positions, b.positions)).toBe(0);
  });
});

describe.runIf(shouldRunNativePhysicsTests())('Native FXP1 cloth solver lane parity', () => {
  it('supports plastic flow, live topology tearing, and tear stress on native FXP1', async () => {
    activateTestPhysicsBackend('native');
    try {
      const nativeMod = await loadRapier3D();
      if ('code' in nativeMod) throw nativeMod;
      const plastic = (m: {
        edgePlasticYield?: number;
        edgePlasticCreep?: number;
        edgePlasticMax?: number;
      }) => {
        m.edgePlasticYield = 0.002;
        m.edgePlasticCreep = 20;
        m.edgePlasticMax = 0.5;
      };
      const pRes = await hangingCloth(nativeMod, plastic);
      const flowed = Array.from(pRes.rest).filter((r) => Math.abs(r - 0.1) > 1e-4).length;
      expect(flowed).toBeGreaterThan(10);

      const cRes = await changingCloth(nativeMod);
      expect(cRes.torn).toBeGreaterThan(0);

      const sRes = await hangingCloth(nativeMod, (m: { tearStrain?: number }) => {
        m.tearStrain = 50;
      });
      expect(Math.max(...sRes.stress)).toBeGreaterThan(0);
    } finally {
      activateTestPhysicsBackend('wasm');
    }
  });
});
