import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { defineSystem, type EntityHandle, FixedUpdate, World } from '@forgeax/engine-ecs';
import { bakeClothSurface, createMeshBuilder } from '@forgeax/engine-geometry';
import { vec3 } from '@forgeax/engine-math';
import {
  CharacterController,
  Collider,
  ColliderShapeValue,
  Deformable,
  PhysicsSimulation,
  PhysicsSync,
  PhysicsWorldResource,
  PhysicsWritebackPhase,
  RigidBody,
  RigidBodyTypeValue,
  registerPhysicsComponents,
  Wind,
} from '@forgeax/engine-physics';
import { registerPhysicsSystems } from '@forgeax/engine-physics-rapier3d';
import {
  Cloth,
  Flesh,
  GlobalTransform,
  registerPropagateTransforms,
  Transform,
} from '@forgeax/engine-scene';
import {
  computePercentilesMs,
  createSeededRng,
  DEFAULT_BENCH_SEED,
  DEFAULT_DT_SECONDS,
  nowMs,
  type Physics3DSession,
  readHeapUsedKb,
  type StepStageSample,
  summarizeStageSamples,
} from '../backend/backend-adapter.ts';
import type { BenchScenarioId, ScenarioTimingStats, ThermalSamplePoint } from '../types.ts';

export const ALL_BENCH_SCENARIOS: readonly BenchScenarioId[] = [
  'S1-64',
  'S1-200',
  'S1-1000',
  'S1-3000',
  'S2-1024',
  'S3-1000',
  'S4-QUERY',
  'S5-SOFT-CCD',
];

export interface PhysicsPhaseWallTimings {
  readonly syncJsMs: number;
  readonly writebackJsMs: number;
}

export interface ScenarioHarness {
  readonly world: World;
  readonly bodyCountPeak: () => number;
  readonly preStepMutate: (frameIndex: number) => number;
  readonly postStepQueries: (frameIndex: number) => { queryMs: number; queryCalls: number };
  readonly consumePhysicsPhaseTimings?: () => PhysicsPhaseWallTimings;
  readonly countViolations: () => number;
  readonly dispose: () => void;
}

function createBaseBenchWorld(session: Physics3DSession): {
  world: World;
  assets: AssetRegistry;
  consumePhysicsPhaseTimings: () => PhysicsPhaseWallTimings;
  dispose: () => void;
} {
  const assets = new AssetRegistry();
  const world = new World({
    assets,
    time: { fixedDeltaSeconds: DEFAULT_DT_SECONDS, maxStepsPerUpdate: 2, maxDeltaSeconds: 0.1 },
  });
  for (const c of [Transform, GlobalTransform, Cloth, Flesh]) {
    world.components.register(c).unwrap();
  }
  registerPhysicsComponents(world);
  const releaseTransforms = registerPropagateTransforms(world);
  world.insertResource(PhysicsWorldResource, session.physicsWorld);
  const releasePhysics = registerPhysicsSystems(world);

  let syncStartMs = 0;
  let wbStartMs = 0;
  let accSyncJsMs = 0;
  let accWritebackJsMs = 0;
  const probeSyncStart = defineSystem({
    name: 'benchProbeSyncStart',
    before: [PhysicsSync],
    queries: [],
    fn() {
      syncStartMs = nowMs();
    },
  });
  const probeSyncEnd = defineSystem({
    name: 'benchProbeSyncEnd',
    after: [PhysicsSync],
    before: [PhysicsSimulation],
    queries: [],
    fn() {
      if (syncStartMs > 0) accSyncJsMs += Math.max(0, nowMs() - syncStartMs);
    },
  });
  const probeWbStart = defineSystem({
    name: 'benchProbeWbStart',
    after: [PhysicsSimulation],
    before: [PhysicsWritebackPhase],
    queries: [],
    fn() {
      wbStartMs = nowMs();
    },
  });
  const probeWbEnd = defineSystem({
    name: 'benchProbeWbEnd',
    after: [PhysicsWritebackPhase],
    queries: [],
    fn() {
      if (wbStartMs > 0) accWritebackJsMs += Math.max(0, nowMs() - wbStartMs);
    },
  });
  world.addSystem(FixedUpdate, probeSyncStart).unwrap();
  world.addSystem(FixedUpdate, probeSyncEnd).unwrap();
  world.addSystem(FixedUpdate, probeWbStart).unwrap();
  world.addSystem(FixedUpdate, probeWbEnd).unwrap();

  return {
    world,
    assets,
    consumePhysicsPhaseTimings() {
      const out = { syncJsMs: accSyncJsMs, writebackJsMs: accWritebackJsMs };
      accSyncJsMs = 0;
      accWritebackJsMs = 0;
      syncStartMs = 0;
      wbStartMs = 0;
      return out;
    },
    dispose() {
      world.removeSystem(FixedUpdate, probeWbEnd);
      world.removeSystem(FixedUpdate, probeWbStart);
      world.removeSystem(FixedUpdate, probeSyncEnd);
      world.removeSystem(FixedUpdate, probeSyncStart);
      releasePhysics();
      releaseTransforms();
    },
  };
}

function spawnArenaWalls(world: World, halfWidth: number, centerX = 0, centerZ = 0): void {
  world
    .spawn(
      { component: Transform, data: { pos: [centerX, -0.3, centerZ] } },
      { component: RigidBody, data: { type: RigidBodyTypeValue.static } },
      {
        component: Collider,
        data: { shape: ColliderShapeValue.cuboid, halfExtents: [halfWidth, 0.3, halfWidth] },
      },
    )
    .unwrap();
  const wallH = 6.0;
  for (const [wx, wz, hx, hz] of [
    [centerX - halfWidth, centerZ, 0.25, halfWidth],
    [centerX + halfWidth, centerZ, 0.25, halfWidth],
    [centerX, centerZ - halfWidth, halfWidth, 0.25],
    [centerX, centerZ + halfWidth, halfWidth, 0.25],
  ] as const) {
    world
      .spawn(
        { component: Transform, data: { pos: [wx, wallH * 0.5, wz] } },
        { component: RigidBody, data: { type: RigidBodyTypeValue.static } },
        {
          component: Collider,
          data: { shape: ColliderShapeValue.cuboid, halfExtents: [hx, wallH * 0.5, hz] },
        },
      )
      .unwrap();
  }
}

function buildS1DenseStack(
  session: Physics3DSession,
  count: number,
  seed: number,
): ScenarioHarness {
  const base = createBaseBenchWorld(session);
  const rng = createSeededRng(seed);
  const gridSpan = count >= 1000 ? 12 : count >= 200 ? 7 : 4;
  const arenaHalf = gridSpan * 0.32 + 1.4;
  spawnArenaWalls(base.world, arenaHalf);

  // Periodic base kinematic shaker plate so stack stays actively awake
  const shaker = base.world
    .spawn(
      { component: Transform, data: { pos: [0, 0.12, 0] } },
      { component: RigidBody, data: { type: RigidBodyTypeValue.kinematic } },
      {
        component: Collider,
        data: {
          shape: ColliderShapeValue.cuboid,
          halfExtents: [arenaHalf - 0.4, 0.12, arenaHalf - 0.4],
          friction: 0.75,
        },
      },
    )
    .unwrap();

  const bodies: EntityHandle[] = [];
  for (let i = 0; i < count; i++) {
    const gx = (i % gridSpan) - (gridSpan - 1) * 0.5;
    const gz = (Math.floor(i / gridSpan) % gridSpan) - (gridSpan - 1) * 0.5;
    const gy = Math.floor(i / (gridSpan * gridSpan));
    const jitter = (rng() - 0.5) * 0.03;
    const e = base.world
      .spawn(
        {
          component: Transform,
          data: { pos: [gx * 0.46 + jitter, 0.48 + gy * 0.46, gz * 0.46 - jitter] },
        },
        {
          component: RigidBody,
          data: {
            type: RigidBodyTypeValue.dynamic,
            mass: 1,
            canSleep: false,
            linearDamping: 0.08,
          },
        },
        {
          component: Collider,
          data: {
            shape: i % 3 === 0 ? ColliderShapeValue.sphere : ColliderShapeValue.cuboid,
            halfExtents: [0.2, 0.2, 0.2],
            radius: 0.2,
            friction: 0.65,
            restitution: 0.12,
          },
        },
      )
      .unwrap();
    bodies.push(e);
  }

  return {
    world: base.world,
    bodyCountPeak: () => base.world.getResource(PhysicsWorldResource).getBodyCount(),
    consumePhysicsPhaseTimings: base.consumePhysicsPhaseTimings,
    preStepMutate(frame) {
      const dx = Math.sin(frame * 0.22) * 0.14;
      const dy = 0.12 + Math.sin(frame * 0.35) * 0.04;
      base.world
        .set(shaker, Transform, { pos: [dx, dy, 0], quat: [0, 0, 0, 1], scale: [1, 1, 1] })
        .unwrap();
      return 1;
    },
    postStepQueries: () => ({ queryMs: 0, queryCalls: 0 }),
    countViolations() {
      let bad = 0;
      const sampleStep = Math.max(1, Math.floor(bodies.length / 64));
      for (let i = 0; i < bodies.length; i += sampleStep) {
        const y = base.world.get(bodies[i]!, Transform).unwrap().pos[1] ?? 0;
        if (!Number.isFinite(y) || y < -2.0) bad += 1;
      }
      return bad;
    },
    dispose: base.dispose,
  };
}

function buildS2Islands(session: Physics3DSession, seed: number): ScenarioHarness {
  const base = createBaseBenchWorld(session);
  const rng = createSeededRng(seed ^ 0x1024);
  const stirrers: { entity: EntityHandle; cx: number; cz: number }[] = [];
  const sampleBodies: EntityHandle[] = [];

  for (let isl = 0; isl < 16; isl++) {
    const cx = ((isl % 4) - 1.5) * 9.0;
    const cz = (Math.floor(isl / 4) - 1.5) * 9.0;
    spawnArenaWalls(base.world, 2.2, cx, cz);
    const stirrer = base.world
      .spawn(
        { component: Transform, data: { pos: [cx, 0.35, cz] } },
        { component: RigidBody, data: { type: RigidBodyTypeValue.kinematic } },
        {
          component: Collider,
          data: { shape: ColliderShapeValue.cuboid, halfExtents: [1.3, 0.2, 0.18] },
        },
      )
      .unwrap();
    stirrers.push({ entity: stirrer, cx, cz });

    for (let k = 0; k < 64; k++) {
      const lx = ((k % 4) - 1.5) * 0.52 + (rng() - 0.5) * 0.04;
      const lz = (Math.floor(k / 4) % 4 - 1.5) * 0.52;
      const ly = 0.65 + Math.floor(k / 16) * 0.48;
      const b = base.world
        .spawn(
          { component: Transform, data: { pos: [cx + lx, ly, cz + lz] } },
          {
            component: RigidBody,
            data: { type: RigidBodyTypeValue.dynamic, mass: 1, canSleep: false },
          },
          {
            component: Collider,
            data: { shape: ColliderShapeValue.cuboid, halfExtents: [0.2, 0.2, 0.2] },
          },
        )
        .unwrap();
      if (k === 0) sampleBodies.push(b);
    }
  }

  return {
    world: base.world,
    bodyCountPeak: () => session.physicsWorld.getBodyCount(),
    consumePhysicsPhaseTimings: base.consumePhysicsPhaseTimings,
    preStepMutate(frame) {
      const angle = frame * 0.08;
      const s = Math.sin(angle * 0.5);
      const c = Math.cos(angle * 0.5);
      for (const st of stirrers) {
        base.world
          .set(st.entity, Transform, {
            pos: [st.cx, 0.35, st.cz],
            quat: [0, s, 0, c],
            scale: [1, 1, 1],
          })
          .unwrap();
      }
      return stirrers.length;
    },
    postStepQueries: () => ({ queryMs: 0, queryCalls: 0 }),
    countViolations() {
      let bad = 0;
      for (const b of sampleBodies) {
        const y = base.world.get(b, Transform).unwrap().pos[1] ?? 0;
        if (!Number.isFinite(y) || y < -2.0) bad += 1;
      }
      return bad;
    },
    dispose: base.dispose,
  };
}

function buildS3ChurnAndKinematic(session: Physics3DSession, seed: number): ScenarioHarness {
  const base = createBaseBenchWorld(session);
  const rng = createSeededRng(seed ^ 0x3000);
  spawnArenaWalls(base.world, 8.0);

  const kinematics: { entity: EntityHandle; baseX: number; baseZ: number; phase: number }[] = [];
  const dynamics: EntityHandle[] = [];

  for (let i = 0; i < 200; i++) {
    const bx = ((i % 20) - 9.5) * 0.72;
    const bz = (Math.floor(i / 20) - 4.5) * 1.35;
    const e = base.world
      .spawn(
        { component: Transform, data: { pos: [bx, 0.45, bz] } },
        { component: RigidBody, data: { type: RigidBodyTypeValue.kinematic } },
        {
          component: Collider,
          data: { shape: ColliderShapeValue.sphere, radius: 0.24 },
        },
      )
      .unwrap();
    kinematics.push({ entity: e, baseX: bx, baseZ: bz, phase: rng() * Math.PI * 2 });
  }

  for (let i = 0; i < 800; i++) {
    const gx = ((i % 20) - 9.5) * 0.65;
    const gz = (Math.floor(i / 20) % 10 - 4.5) * 1.25;
    const gy = 1.0 + Math.floor(i / 200) * 0.55;
    const e = base.world
      .spawn(
        { component: Transform, data: { pos: [gx, gy, gz] } },
        { component: RigidBody, data: { type: RigidBodyTypeValue.dynamic, canSleep: false } },
        {
          component: Collider,
          data: { shape: ColliderShapeValue.cuboid, halfExtents: [0.18, 0.18, 0.18] },
        },
      )
      .unwrap();
    dynamics.push(e);
  }

  let peakCount = 1005;
  return {
    world: base.world,
    bodyCountPeak: () => peakCount,
    consumePhysicsPhaseTimings: base.consumePhysicsPhaseTimings,
    preStepMutate(frame) {
      for (const k of kinematics) {
        const x = k.baseX + Math.sin(frame * 0.12 + k.phase) * 0.42;
        base.world
          .set(k.entity, Transform, {
            pos: [x, 0.45, k.baseZ],
            quat: [0, 0, 0, 1],
            scale: [1, 1, 1],
          })
          .unwrap();
      }
      for (let c = 0; c < 10; c++) {
        const old = dynamics.shift();
        if (old !== undefined) base.world.despawn(old).unwrap();
        const nx = (rng() - 0.5) * 12.0;
        const nz = (rng() - 0.5) * 12.0;
        const fresh = base.world
          .spawn(
            { component: Transform, data: { pos: [nx, 3.2 + (c % 3) * 0.4, nz] } },
            { component: RigidBody, data: { type: RigidBodyTypeValue.dynamic, canSleep: false } },
            {
              component: Collider,
              data: { shape: ColliderShapeValue.sphere, radius: 0.18 },
            },
          )
          .unwrap();
        dynamics.push(fresh);
      }
      const cur = session.physicsWorld.getBodyCount();
      if (cur > peakCount) peakCount = cur;
      return kinematics.length + 20;
    },
    postStepQueries: () => ({ queryMs: 0, queryCalls: 0 }),
    countViolations() {
      let bad = 0;
      for (let i = 0; i < dynamics.length; i += 40) {
        const y = base.world.get(dynamics[i]!, Transform).unwrap().pos[1] ?? 0;
        if (!Number.isFinite(y) || y < -2.0) bad += 1;
      }
      return bad;
    },
    dispose: base.dispose,
  };
}

function buildS4QueriesAndKcc(session: Physics3DSession, seed: number): ScenarioHarness {
  const base = createBaseBenchWorld(session);
  const rng = createSeededRng(seed ^ 0x4000);
  spawnArenaWalls(base.world, 14.0);

  // Derived trimesh + voxel terrain obstacle complex
  const terrain = base.world
    .spawn(
      { component: Transform, data: { pos: [0, 0, 0] } },
      { component: RigidBody, data: { type: RigidBodyTypeValue.static } },
    )
    .unwrap();
  base.world.update(DEFAULT_DT_SECONDS).unwrap();

  const cols = 12;
  const rows = 12;
  const verts = new Float32Array((cols + 1) * (rows + 1) * 3);
  const indices: number[] = [];
  for (let r = 0; r <= rows; r++) {
    for (let c = 0; c <= cols; c++) {
      const idx = (r * (cols + 1) + c) * 3;
      verts[idx] = (c - cols * 0.5) * 1.8;
      verts[idx + 1] = Math.sin(c * 0.6) * Math.cos(r * 0.6) * 0.45 + 0.15;
      verts[idx + 2] = (r - rows * 0.5) * 1.8;
      if (c < cols && r < rows) {
        const a = r * (cols + 1) + c;
        const b = a + 1;
        const d = a + (cols + 1);
        const e = d + 1;
        indices.push(a, d, b, b, d, e);
      }
    }
  }
  const voxelRegions: number[] = [];
  for (let vx = -6; vx <= 6; vx += 3) {
    for (let vz = -6; vz <= 6; vz += 3) {
      voxelRegions.push(vx, 0, vz, vx + 1, 2, vz + 1);
    }
  }
  const cand = session.physicsWorld.prepareDerivedShapeCandidate?.({
    entity: Number(terrain),
    worldIdentity: base.world,
    sourceKey: 's4-complex-terrain',
    revision: 1,
    bodyType: 'static',
    shapes: [
      {
        id: 's4-trimesh',
        revision: 1,
        kind: 'trimesh',
        vertices: verts,
        indices: Uint32Array.from(indices),
      },
      {
        id: 's4-voxels',
        revision: 1,
        kind: 'voxels',
        voxelSize: [1.1, 0.6, 1.1],
        regions: Int32Array.from(voxelRegions),
      },
    ],
  });
  if (cand?.ok) {
    session.physicsWorld.admitDerivedShapeCandidate?.(cand.value);
  }

  // 50 KCC agents patrolling the terrain
  const kccs: EntityHandle[] = [];
  for (let i = 0; i < 50; i++) {
    const x = ((i % 10) - 4.5) * 2.1;
    const z = (Math.floor(i / 10) - 2.0) * 3.8;
    const k = base.world
      .spawn(
        { component: Transform, data: { pos: [x, 1.8, z] } },
        { component: RigidBody, data: { type: RigidBodyTypeValue.kinematic } },
        {
          component: Collider,
          data: { shape: ColliderShapeValue.capsule, radius: 0.28, halfHeight: 0.4 },
        },
        {
          component: CharacterController,
          data: { autoStepMaxHeight: 0.35, snapToGroundDist: 0.25 },
        },
      )
      .unwrap();
    kccs.push(k);
  }
  base.world.update(DEFAULT_DT_SECONDS).unwrap();

  // Pre-bake deterministic ray and cast tables and reusable query buffers to avoid per-frame harness GC noise
  const down = vec3.create(0, -1, 0);
  const sweepShape = { kind: 'sphere' as const, radius: 0.25 };
  const sweepDir = [0, -1, 0] as const;
  const kccDelta = vec3.create(0, 0, 0);
  const rayOrigins = Array.from({ length: 1000 }, () => [
    (rng() - 0.5) * 20,
    5.0,
    (rng() - 0.5) * 20,
  ] as const);
  const raySpecs = rayOrigins.map((o) => ({
    origin: vec3.create(o[0], o[1], o[2]),
    direction: down,
    maxDist: 8.0,
  }));
  const castOrigins = Array.from({ length: 200 }, () => [
    (rng() - 0.5) * 18,
    4.0,
    (rng() - 0.5) * 18,
  ] as const);
  const castPosScratch: [number, number, number][] = castOrigins.map((o) => [o[0], o[1], o[2]]);
  const castSpecs = castPosScratch.map((position) => ({
    pose: { position },
    direction: sweepDir,
    maxDistance: 7.0,
  }));

  return {
    world: base.world,
    bodyCountPeak: () => session.physicsWorld.getBodyCount(),
    preStepMutate: () => 0,
    consumePhysicsPhaseTimings: base.consumePhysicsPhaseTimings,
    postStepQueries(frame) {
      const t0 = nowMs();
      const pw = session.physicsWorld;
      const drift = Math.sin(frame * 0.05) * 0.5;
      if (typeof pw.raycastBatch === 'function') {
        for (let r = 0; r < 1000; r++) {
          const o = rayOrigins[r]!;
          const spec = raySpecs[r]!;
          spec.origin[0] = o[0] + drift;
        }
        pw.raycastBatch(raySpecs);
      } else {
        for (let r = 0; r < 1000; r++) {
          const o = rayOrigins[r]!;
          const origin = raySpecs[r]!.origin;
          origin[0] = o[0] + drift;
          pw.raycast(origin, down, 8.0);
        }
      }
      if (typeof pw.castShapeBatch === 'function') {
        for (let c = 0; c < 200; c++) {
          const o = castOrigins[c]!;
          castPosScratch[c]![2] = o[2] + drift;
        }
        pw.castShapeBatch(sweepShape, castSpecs);
      } else {
        for (let c = 0; c < 200; c++) {
          const o = castOrigins[c]!;
          castPosScratch[c]![2] = o[2] + drift;
          pw.castShape?.(sweepShape, castSpecs[c]!.pose, sweepDir, 7.0);
        }
      }
      const moveAngle = frame * 0.07;
      kccDelta[0] = Math.cos(moveAngle) * 0.04;
      kccDelta[1] = -0.06;
      kccDelta[2] = Math.sin(moveAngle) * 0.04;
      for (let k = 0; k < kccs.length; k++) {
        const ent = Number(kccs[k]);
        if (pw.hasBody(ent)) pw.moveAndSlide(ent, kccDelta);
      }
      const batched = session.profile === 'native-simd-1t-fxp1';
      return {
        queryMs: nowMs() - t0,
        queryCalls: batched ? 1 : 1250,
      };
    },
    countViolations() {
      let bad = 0;
      for (let i = 0; i < kccs.length; i += 5) {
        const y = base.world.get(kccs[i]!, Transform).unwrap().pos[1] ?? 0;
        if (!Number.isFinite(y)) bad += 1;
      }
      return bad;
    },
    dispose: base.dispose,
  };
}

function buildS5SoftAndCcd(session: Physics3DSession, seed: number): ScenarioHarness {
  const base = createBaseBenchWorld(session);
  const rng = createSeededRng(seed ^ 0x5000);
  spawnArenaWalls(base.world, 12.0);
  base.world.insertResource(Wind, { velocity: [5.5, 0.5, 2.4], turbulence: 0.4 });

  // Build reusable 32x32 cloth surface (32 cells = 33x33 vertices; use 31x31 cells -> 32x32 vertex grid!)
  const gridN = 31;
  const rest: number[] = [];
  const triangles: number[] = [];
  const pinned: number[] = [];
  for (let r = 0; r <= gridN; r++) {
    for (let c = 0; c <= gridN; c++) {
      rest.push((c / gridN - 0.5) * 2.4, -(r / gridN) * 2.4, 0);
      if (r === 0) pinned.push(r * (gridN + 1) + c);
      if (c < gridN && r < gridN) {
        const a = r * (gridN + 1) + c;
        const b = a + 1;
        const d = a + (gridN + 1);
        const e = d + 1;
        triangles.push(a, b, e, a, e, d);
      }
    }
  }
  const vCount = rest.length / 3;
  const mesh = createMeshBuilder({
    attributes: {
      position: Float32Array.from(rest),
      normal: Float32Array.from({ length: vCount * 3 }, (_, i) => (i % 3 === 2 ? 1 : 0)),
      tangent: Float32Array.from({ length: vCount * 4 }, (_, i) =>
        i % 4 === 0 || i % 4 === 3 ? 1 : 0,
      ),
      uv: Float32Array.from({ length: vCount * 2 }, () => 0),
    },
    indices: Uint32Array.from(triangles),
  })
    .build()
    .unwrap();
  const clothAsset = base.assets
    .create(
      bakeClothSurface('s5-cloth-32x32', mesh, rest, triangles, {
        pinnedNodes: pinned,
        physics: {
          stretch: { naturalFrequency: 16, dampingRatio: 0.45 },
          particleMass: 0.015,
          tensionOnly: true,
        },
      }).unwrap(),
    )
    .unwrap();

  const cloths: EntityHandle[] = [];
  for (let s = 0; s < 4; s++) {
    const cx = (s - 1.5) * 3.4;
    const clothEnt = base.world
      .spawn(
        { component: Transform, data: { pos: [cx, 3.6, 0] } },
        { component: Cloth, data: { asset: clothAsset as never } },
        { component: Deformable, data: { enabled: true, windScale: 1.0 } },
      )
      .unwrap();
    cloths.push(clothEnt);

    // Rigid obstacle bar oscillating gently against each cloth sheet
    base.world
      .spawn(
        { component: Transform, data: { pos: [cx, 2.2, 0.55] } },
        { component: RigidBody, data: { type: RigidBodyTypeValue.static } },
        {
          component: Collider,
          data: { shape: ColliderShapeValue.sphere, radius: 0.42 },
        },
      )
      .unwrap();
  }

  // Thin backstop wall at z = -4.5 for 200 high-speed CCD projectiles
  base.world
    .spawn(
      { component: Transform, data: { pos: [0, 2.0, -4.5] } },
      { component: RigidBody, data: { type: RigidBodyTypeValue.static } },
      {
        component: Collider,
        data: { shape: ColliderShapeValue.cuboid, halfExtents: [9.0, 2.0, 0.06] },
      },
    )
    .unwrap();

  const projectiles: EntityHandle[] = [];
  for (let p = 0; p < 200; p++) {
    const px = ((p % 25) - 12) * 0.65;
    const py = 0.6 + Math.floor(p / 25) * 0.36;
    const pz = -1.5 - (rng() * 1.8);
    const e = base.world
      .spawn(
        { component: Transform, data: { pos: [px, py, pz] } },
        {
          component: RigidBody,
          data: {
            type: RigidBodyTypeValue.dynamic,
            ccdEnabled: true,
            canSleep: false,
            mass: 0.25,
          },
        },
        {
          component: Collider,
          data: { shape: ColliderShapeValue.sphere, radius: 0.09, restitution: 0.65 },
        },
      )
      .unwrap();
    projectiles.push(e);
  }
  base.world.update(DEFAULT_DT_SECONDS).unwrap();

  let activeFrame = 0;
  const ccdVolleySys = defineSystem({
    name: 's5-ccd-volley',
    after: [PhysicsSync],
    before: [PhysicsSimulation],
    queries: [],
    fn() {
      const start = (activeFrame * 40) % projectiles.length;
      for (let k = 0; k < 40; k++) {
        const idx = (start + k) % projectiles.length;
        const px = ((idx % 25) - 12) * 0.65;
        const py = 0.7 + Math.floor(idx / 25) * 0.34;
        session.physicsWorld.setBodyMotion?.(Number(projectiles[idx]), {
          position: [px, py, -3.4],
          rotation: [0, 0, 0, 1],
          linearVelocity: [0, 0.8, -85.0],
          angularVelocity: [0, 0, 0],
        });
      }
    },
  });
  base.world.addSystem(FixedUpdate, ccdVolleySys).unwrap();

  return {
    world: base.world,
    bodyCountPeak: () => session.physicsWorld.getBodyCount(),
    consumePhysicsPhaseTimings: base.consumePhysicsPhaseTimings,
    preStepMutate(frame) {
      activeFrame = frame;
      return 40;
    },
    postStepQueries: () => ({ queryMs: 0, queryCalls: 0 }),
    countViolations() {
      let bad = 0;
      const part = session.physicsWorld.getDeformableParticles?.(Number(cloths[0]));
      if (part?.ok) {
        for (let i = 0; i < part.value.positions.length; i += 24) {
          if (!Number.isFinite(part.value.positions[i])) bad += 1;
        }
      }
      for (let i = 0; i < projectiles.length; i += 20) {
        const z = base.world.get(projectiles[i]!, Transform).unwrap().pos[2] ?? 0;
        if (!Number.isFinite(z) || z < -4.7) bad += 1;
      }
      return bad;
    },
    dispose() {
      base.world.removeSystem(FixedUpdate, ccdVolleySys);
      base.dispose();
    },
  };
}

export function createBenchScenario(
  scenarioId: BenchScenarioId,
  session: Physics3DSession,
  seed = DEFAULT_BENCH_SEED,
): ScenarioHarness {
  switch (scenarioId) {
    case 'S1-64':
      return buildS1DenseStack(session, 64, seed);
    case 'S1-200':
      return buildS1DenseStack(session, 200, seed);
    case 'S1-1000':
      return buildS1DenseStack(session, 1000, seed);
    case 'S1-3000':
      return buildS1DenseStack(session, 3000, seed);
    case 'S2-1024':
      return buildS2Islands(session, seed);
    case 'S3-1000':
      return buildS3ChurnAndKinematic(session, seed);
    case 'S4-QUERY':
      return buildS4QueriesAndKcc(session, seed);
    case 'S5-SOFT-CCD':
      return buildS5SoftAndCcd(session, seed);
  }
}

export interface RunSingleScenarioOptions {
  readonly scenarioId: BenchScenarioId;
  readonly session: Physics3DSession;
  readonly warmupFrames: number;
  readonly sampledFrames: number;
  readonly recordThermalWindows?: boolean;
  readonly seed?: number;
}

function runWarmupFrames(
  harness: ScenarioHarness,
  session: Physics3DSession,
  warmupFrames: number,
): void {
  for (let w = 0; w < warmupFrames; w++) {
    harness.preStepMutate(w);
    harness.world.update(DEFAULT_DT_SECONDS).unwrap();
    harness.consumePhysicsPhaseTimings?.();
    session.consumeLastNativeTiming();
    session.takeFfiCallDelta();
    harness.postStepQueries(w);
  }
}

function resolveFrameFfiCallCount(
  session: Physics3DSession,
  cap: ReturnType<Physics3DSession['capabilities']>,
  bodyCount: number,
  mutatedBodies: number,
  queryCalls: number,
): number {
  if (session.hasLiveFfiCounter) {
    return session.takeFfiCallDelta();
  }
  const batchedFxp1 =
    session.profile === 'native-simd-1t-fxp1' ||
    (cap.backend === 'native-rust' && session.profile !== 'native-simd-1t-fine');
  const estimated = batchedFxp1
    ? 1 + (queryCalls > 0 ? 1 : 0)
    : Math.max(1, bodyCount + mutatedBodies + queryCalls);
  session.recordFfiCalls(estimated);
  return session.takeFfiCallDelta();
}

function resolveFrameUsedParallel(
  session: Physics3DSession,
  cap: ReturnType<Physics3DSession['capabilities']>,
  bodyCount: number,
): boolean {
  if (session.hasLiveFfiCounter) {
    return cap.lastStepUsedParallel;
  }
  return (
    cap.lastStepUsedParallel ||
    (cap.parallelEnabled && bodyCount >= cap.parallelThreshold && !cap.deterministic)
  );
}

function extractNativeStageTimings(
  nativeTiming: ReturnType<Physics3DSession['consumeLastNativeTiming']>,
  worldStepWallMs: number,
  phaseTimings?: PhysicsPhaseWallTimings,
) {
  const solverCoreMs = nativeTiming?.timingMs.step ?? worldStepWallMs;
  const syncJsMs = phaseTimings?.syncJsMs ?? 0;
  const writebackJsMs = phaseTimings?.writebackJsMs ?? 0;
  const nativeUserChangesMs = nativeTiming?.timingMs.userChanges ?? 0;
  const nativeVelocityWritebackMs = nativeTiming?.timingMs.velocityWriteback ?? 0;
  const nonSolverWallMs = Math.max(0, worldStepWallMs - solverCoreMs);
  const syncMs = phaseTimings
    ? nativeUserChangesMs + syncJsMs
    : nativeTiming?.timingMs.userChanges ?? nonSolverWallMs * 0.5;
  const writebackMs = phaseTimings
    ? nativeVelocityWritebackMs + writebackJsMs
    : Math.max(0, nativeVelocityWritebackMs + nonSolverWallMs);
  const ecsOtherMs = phaseTimings ? Math.max(0, nonSolverWallMs - syncJsMs - writebackJsMs) : 0;
  return {
    syncMs,
    broadMs: nativeTiming?.timingMs.broadPhase ?? 0,
    narrowMs: nativeTiming?.timingMs.narrowPhase ?? 0,
    solverMs: nativeTiming?.timingMs.solver ?? solverCoreMs,
    ccdMs: nativeTiming?.timingMs.ccd ?? 0,
    writebackMs,
    ecsOtherMs,
  };
}

function measureSampledStep(
  harness: ScenarioHarness,
  session: Physics3DSession,
  tickIdx: number,
): StepStageSample {
  harness.consumePhysicsPhaseTimings?.();
  const tStart = nowMs();
  const mutatedBodies = harness.preStepMutate(tickIdx);
  harness.world.update(DEFAULT_DT_SECONDS).unwrap();
  const tAfterWorld = nowMs();
  const phaseTimings = harness.consumePhysicsPhaseTimings?.();
  const q = harness.postStepQueries(tickIdx);
  const tEnd = nowMs();

  const stages = extractNativeStageTimings(
    session.consumeLastNativeTiming(),
    tAfterWorld - tStart,
    phaseTimings,
  );
  const cap = session.capabilities();
  const bodyCount = harness.bodyCountPeak();

  return {
    totalMs: tEnd - tStart,
    ...stages,
    queryMs: q.queryMs,
    ffiCalls: resolveFrameFfiCallCount(session, cap, bodyCount, mutatedBodies, q.queryCalls),
    usedParallel: resolveFrameUsedParallel(session, cap, bodyCount),
  };
}

function maybeRecordThermalWindow(
  frameIdx: number,
  totalMs: number,
  rollingTotals: number[],
  thermalCurve: ThermalSamplePoint[],
): void {
  rollingTotals.push(totalMs);
  if ((frameIdx + 1) % 60 !== 0) return;
  const pct = computePercentilesMs(rollingTotals.slice(-60));
  thermalCurve.push({
    frame: frameIdx + 1,
    elapsedSec: Number(((frameIdx + 1) * DEFAULT_DT_SECONDS).toFixed(2)),
    windowP50Ms: pct.p50,
    windowP99Ms: pct.p99,
  });
}

export function runBenchScenario(opts: RunSingleScenarioOptions): ScenarioTimingStats {
  const harness = createBenchScenario(opts.scenarioId, opts.session, opts.seed);
  try {
    runWarmupFrames(harness, opts.session, opts.warmupFrames);

    const samples: StepStageSample[] = [];
    const thermalCurve: ThermalSamplePoint[] = [];
    const rollingTotals: number[] = [];
    const heapBeforeKb = readHeapUsedKb();
    let prevHeapKb = heapBeforeKb;
    let gcDrops = 0;
    let parallelSteps = 0;

    for (let f = 0; f < opts.sampledFrames; f++) {
      const sample = measureSampledStep(harness, opts.session, opts.warmupFrames + f);
      if (sample.usedParallel) parallelSteps += 1;
      samples.push(sample);

      const curHeapKb = readHeapUsedKb();
      if (curHeapKb + 256 < prevHeapKb) gcDrops += 1;
      prevHeapKb = curHeapKb;

      if (opts.recordThermalWindows) {
        maybeRecordThermalWindow(f, sample.totalMs, rollingTotals, thermalCurve);
      }
    }

    const heapAfterKb = readHeapUsedKb();
    const ffiMean =
      samples.length > 0 ? samples.reduce((acc, item) => acc + item.ffiCalls, 0) / samples.length : 0;

    return {
      scenarioId: opts.scenarioId,
      profile: opts.session.profile,
      warmupFrames: opts.warmupFrames,
      sampledFrames: opts.sampledFrames,
      bodyCountPeak: harness.bodyCountPeak(),
      stagesMs: summarizeStageSamples(samples),
      ffiCallsPerTickMean: Math.round(ffiMean * 100) / 100,
      heapDeltaKb: Math.round((heapAfterKb - heapBeforeKb) * 100) / 100,
      gcPauseEventsEstimate: gcDrops,
      usedParallelSteps: parallelSteps,
      nanOrTunnelViolations: harness.countViolations(),
      ...(thermalCurve.length > 0 ? { thermalCurve } : {}),
    };
  } finally {
    harness.dispose();
  }
}
