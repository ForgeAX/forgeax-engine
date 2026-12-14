import type { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { type EntityHandle, World } from '@forgeax/engine-ecs';
import {
  Collider,
  ColliderShapeValue,
  PhysicsWorldResource,
  RigidBody,
  RigidBodyTypeValue,
  registerPhysicsComponents,
} from '@forgeax/engine-physics';
import { registerPhysicsSystems } from '@forgeax/engine-physics-rapier3d';
import { GlobalTransform, registerPropagateTransforms, Transform } from '@forgeax/engine-scene';
import {
  type BackendModuleLoaders,
  createDefaultVerification3DSession,
  createPhysics3DSession,
  nowMs,
  type Physics3DSession,
} from '../backend/backend-adapter.ts';
import type {
  BackendProfileKind,
  CaseResult,
  ParityComparisonResult,
  VerificationCaseId,
  VerificationReport,
} from '../types.ts';
import type { VerificationCaseDefinition } from './case-contract.ts';
import { caseV1Definition } from './v1-rigid-tower-voxel.ts';
import { caseV2Definition } from './v2-kcc-platform-push.ts';
import { caseV3Definition } from './v3-joints-drives.ts';
import { caseV4Definition } from './v4-queries-sensors-ccd.ts';
import { caseV5Definition } from './v5-cloth-deformable.ts';
import { caseV6Definition } from './v6-debug-hotspawn-rollback-2d.ts';

export const VERIFICATION_CASES: readonly VerificationCaseDefinition[] = [
  caseV1Definition,
  caseV2Definition,
  caseV3Definition,
  caseV4Definition,
  caseV5Definition,
  caseV6Definition,
];

export function getVerificationCase(id: VerificationCaseId): VerificationCaseDefinition {
  const hit = VERIFICATION_CASES.find((c) => c.id === id);
  if (!hit) throw new Error(`Unknown verification case: ${id}`);
  return hit;
}

export interface KeyframeCaptureOutput {
  readonly screenshotRelPath?: string;
  readonly screenshotBase64Png?: string;
}

export interface PerCaseRenderScope {
  readonly assets: AssetRegistry;
  readonly captureKeyframe: (
    caseId: VerificationCaseId,
    world: World,
  ) => Promise<KeyframeCaptureOutput | undefined>;
  readonly dispose: () => void;
}

export interface RunVerificationSuiteOptions {
  readonly platformTag: string;
  readonly loaders?: BackendModuleLoaders;
  readonly createCaseScope?: () => Promise<PerCaseRenderScope>;
  readonly onKeyframe?: (
    caseId: VerificationCaseId,
    world: World,
  ) => Promise<KeyframeCaptureOutput | undefined>;
}

function runDeterministicTrajectoryOnSession(
  session: Physics3DSession,
  steps: number,
): { readonly finalPositions: Float32Array; readonly bodyCount: number; readonly rollbackErrorM: number } {
  const world = new World();
  world.components.register(Transform).unwrap();
  world.components.register(GlobalTransform).unwrap();
  registerPhysicsComponents(world);
  const releaseTransforms = registerPropagateTransforms(world);
  world.insertResource(PhysicsWorldResource, session.physicsWorld);
  const releasePhysics = registerPhysicsSystems(world);

  const bodies: EntityHandle[] = [];
  try {
    world
      .spawn(
        { component: Transform, data: { pos: [0, -0.2, 0] } },
        { component: RigidBody, data: { type: RigidBodyTypeValue.static } },
        { component: Collider, data: { shape: ColliderShapeValue.cuboid, halfExtents: [6, 0.2, 6] } },
      )
      .unwrap();

    for (let i = 0; i < 36; i++) {
      const col = i % 3;
      const row = Math.floor(i / 9);
      const dep = Math.floor(i / 3) % 3;
      const e = world
        .spawn(
          {
            component: Transform,
            data: { pos: [(col - 1) * 0.26, 0.35 + row * 0.28, (dep - 1) * 0.26] },
          },
          {
            component: RigidBody,
            data: {
              type: RigidBodyTypeValue.dynamic,
              mass: 1,
              ccdEnabled: true,
              linearDamping: 0.12,
              angularDamping: 0.2,
            },
          },
          {
            component: Collider,
            data: {
              shape: i % 2 === 0 ? ColliderShapeValue.cuboid : ColliderShapeValue.sphere,
              halfExtents: [0.11, 0.11, 0.11],
              radius: 0.11,
              friction: 0.75,
              restitution: 0.08,
            },
          },
        )
        .unwrap();
      bodies.push(e);
    }

    for (let s = 0; s < steps; s++) {
      world.update(1 / 60).unwrap();
    }

    const out = new Float32Array(bodies.length * 3);
    for (let i = 0; i < bodies.length; i++) {
      const p = world.get(bodies[i]!, Transform).unwrap().pos;
      out[i * 3] = p[0] ?? 0;
      out[i * 3 + 1] = p[1] ?? 0;
      out[i * 3 + 2] = p[2] ?? 0;
    }

    // Measure snapshot rollback precision directly on underlying raw world if present
    let rollbackErrorM = 0;
    const mod = session.rapierModule;
    if (mod) {
      const raw = new mod.World({ x: 0, y: -9.81, z: 0 });
      const fl = raw.createRigidBody(mod.RigidBodyDesc.fixed());
      raw.createCollider(mod.ColliderDesc.cuboid(4, 0.2, 4).setTranslation(0, -0.2, 0), fl);
      for (let k = 0; k < 12; k++) {
        const rb = raw.createRigidBody(
          mod.RigidBodyDesc.dynamic().setTranslation((k % 3) * 0.22, 0.5 + k * 0.2, 0),
        );
        raw.createCollider(mod.ColliderDesc.ball(0.1), rb);
      }
      for (let k = 0; k < 25; k++) raw.step();
      const snap = raw.takeSnapshot();
      for (let k = 0; k < 30; k++) raw.step();
      const ref: number[] = [];
      raw.forEachRigidBody((b: { translation(): { x: number; y: number; z: number } }) => {
        const t = b.translation();
        ref.push(t.x, t.y, t.z);
      });
      const copy = mod.World.restoreSnapshot(snap);
      for (let k = 0; k < 30; k++) copy.step();
      let idx = 0;
      copy.forEachRigidBody((b: { translation(): { x: number; y: number; z: number } }) => {
        const t = b.translation();
        const err = Math.hypot(
          t.x - (ref[idx] ?? 0),
          t.y - (ref[idx + 1] ?? 0),
          t.z - (ref[idx + 2] ?? 0),
        );
        if (err > rollbackErrorM) rollbackErrorM = err;
        idx += 3;
      });
      copy.free();
      raw.free();
    }

    return { finalPositions: out, bodyCount: bodies.length, rollbackErrorM };
  } finally {
    releasePhysics();
    releaseTransforms();
  }
}

async function compareBackendPair(
  label: string,
  baselineProfile: BackendProfileKind,
  candidateProfile: BackendProfileKind,
  loaders?: BackendModuleLoaders,
): Promise<ParityComparisonResult> {
  const steps = 180;
  const trajectoryThresholdM = 1e-3;
  const rollbackThresholdM = 1e-6;

  const baseSess = await createPhysics3DSession(
    baselineProfile,
    { deterministic: true, parallelThreads: 1 },
    loaders,
  );
  if (!baseSess.available) {
    return {
      label,
      baselineProfile,
      candidateProfile,
      executed: false,
      skipReason: `${baselineProfile} unavailable: ${baseSess.reason}`,
      deterministic: true,
      steps,
      bodyCount: 0,
      maxPositionDeviationM: 0,
      rmsPositionDeviationM: 0,
      snapshotRollbackMaxErrorM: 0,
      trajectoryThresholdM,
      rollbackThresholdM,
      passed: true,
    };
  }

  const candSess = await createPhysics3DSession(
    candidateProfile,
    { deterministic: true, parallelThreads: 1 },
    loaders,
  );
  if (!candSess.available) {
    baseSess.dispose();
    return {
      label,
      baselineProfile,
      candidateProfile,
      executed: false,
      skipReason: `${candidateProfile} unavailable: ${candSess.reason}`,
      deterministic: true,
      steps,
      bodyCount: 0,
      maxPositionDeviationM: 0,
      rmsPositionDeviationM: 0,
      snapshotRollbackMaxErrorM: 0,
      trajectoryThresholdM,
      rollbackThresholdM,
      passed: true,
    };
  }

  try {
    const baseRun = runDeterministicTrajectoryOnSession(baseSess, steps);
    const candRun = runDeterministicTrajectoryOnSession(candSess, steps);

    let maxDev = 0;
    let sqSum = 0;
    for (let i = 0; i < baseRun.bodyCount; i++) {
      const dx = (baseRun.finalPositions[i * 3] ?? 0) - (candRun.finalPositions[i * 3] ?? 0);
      const dy =
        (baseRun.finalPositions[i * 3 + 1] ?? 0) - (candRun.finalPositions[i * 3 + 1] ?? 0);
      const dz =
        (baseRun.finalPositions[i * 3 + 2] ?? 0) - (candRun.finalPositions[i * 3 + 2] ?? 0);
      const dist = Math.hypot(dx, dy, dz);
      if (dist > maxDev) maxDev = dist;
      sqSum += dist * dist;
    }
    const rmsDev = baseRun.bodyCount > 0 ? Math.sqrt(sqSum / baseRun.bodyCount) : 0;
    const rollbackMax = Math.max(baseRun.rollbackErrorM, candRun.rollbackErrorM);

    return {
      label,
      baselineProfile,
      candidateProfile,
      executed: true,
      deterministic: true,
      steps,
      bodyCount: baseRun.bodyCount,
      maxPositionDeviationM: maxDev,
      rmsPositionDeviationM: rmsDev,
      snapshotRollbackMaxErrorM: rollbackMax,
      trajectoryThresholdM,
      rollbackThresholdM,
      passed: maxDev < trajectoryThresholdM && rollbackMax < rollbackThresholdM,
    };
  } finally {
    baseSess.dispose();
    candSess.dispose();
  }
}

export async function runVerificationSuite(
  opts: RunVerificationSuiteOptions,
): Promise<VerificationReport> {
  const results: CaseResult[] = [];
  let summaryProbe = (await createDefaultVerification3DSession(opts.loaders)).capabilities();
  {
    const probeSession = await createDefaultVerification3DSession(opts.loaders);
    summaryProbe = probeSession.capabilities();
    probeSession.dispose();
  }

  for (const def of VERIFICATION_CASES) {
    const session = await createDefaultVerification3DSession(opts.loaders);
    const caseScope = opts.createCaseScope ? await opts.createCaseScope() : undefined;
    const t0 = nowMs();
    let captureOut: KeyframeCaptureOutput | undefined;
    try {
      const active = await def.create(session, caseScope?.assets, opts.loaders);
      try {
        for (let tick = 0; tick < active.totalFrames; tick++) {
          active.stepFrame(tick);
          if (tick === active.keyframeTick) {
            if (caseScope) {
              captureOut = await caseScope.captureKeyframe(def.id, active.world);
            } else if (opts.onKeyframe) {
              captureOut = await opts.onKeyframe(def.id, active.world);
            }
          }
        }
        const elapsed = Math.round((nowMs() - t0) * 100) / 100;
        const baseResult = await active.finish(elapsed);
        results.push({
          ...baseResult,
          ...(captureOut?.screenshotRelPath
            ? { screenshotRelPath: captureOut.screenshotRelPath }
            : {}),
          ...(captureOut?.screenshotBase64Png
            ? { screenshotBase64Png: captureOut.screenshotBase64Png }
            : {}),
        });
      } finally {
        active.dispose();
      }
    } finally {
      caseScope?.dispose();
      session.dispose();
    }
  }

  const parity: ParityComparisonResult[] = [
    await compareBackendPair(
      'Native-scalar (1T) vs WASM-scalar (1T) Deterministic Parity',
      'wasm-scalar',
      'native-scalar-1t',
      opts.loaders,
    ),
    await compareBackendPair(
      'WASM-scalar (1T) vs WASM-simd128 (1T) Deterministic Parity',
      'wasm-scalar',
      'wasm-simd128',
      opts.loaders,
    ),
  ];

  const allCasesPassed =
    results.every((r) => r.passed) && parity.every((p) => !p.executed || p.passed);

  return {
    schemaVersion: 'forgeax-native-physics-verify/1',
    generatedAtIso: new Date().toISOString(),
    platformTag: opts.platformTag,
    backendSummary: summaryProbe,
    allCasesPassed,
    cases: results,
    parity,
  };
}
