import {
  finitePhysicsVector,
  ManagedPhysicsError,
  type SoftBodyCellModelName,
  type SoftBodyMaterialDesc,
  type SoftBodyParticleImpulsesDesc,
  type SoftBodyRef,
  type SoftBodySolverName,
  type SoftBodyTopologyResult,
  type SoftBodyVoidResult,
} from '@forgeax/engine-physics';
import { err, ok } from '@forgeax/engine-types';
import type * as Native from '../pkg/rapier.mjs';
import type { RapierRigidBody } from './physics-entity-records.js';
import type { Rapier3DModule } from './wasm-loader.js';

type RapierWorld = Native.World;
export type NativeSoftBody = Native.SoftBody;
type NativeSoftBodyBuilder = Native.SoftBodyDesc;
type NativeSoftBodyMaterial = Native.SoftBodyMaterial;

/** The loaded module with the soft-body API of the pinned Rapier payload. */
function nativeModule(rapierModule: Rapier3DModule): typeof Native {
  return rapierModule as unknown as typeof Native;
}

export function getNativeSoftBody(raw: RapierWorld, handle: number): NativeSoftBody | undefined {
  const soft = raw.getSoftBody(handle);
  if (!soft?.isValid()) return undefined;
  return soft;
}

/**
 * Stamp the ECS owner on every rigid proxy of a soft body. Queries and collision events resolve
 * a collider to its entity through its parent body, exactly as they do for rigid bodies.
 */
export function setSoftBodyOwner(raw: RapierWorld, handle: number, entity: number): boolean {
  const soft = getNativeSoftBody(raw, handle);
  if (!soft) return false;
  soft.rootBody().userData = entity;
  const clusters = soft.numClusters() as number;
  for (let i = 0; i < clusters; i++) {
    const proxy = soft.clusterProxy(i);
    if (proxy) proxy.userData = entity;
  }
  return true;
}

function createSoftBodyMaterialInstance(
  MatCtor: typeof Native.SoftBodyMaterial,
  mat: SoftBodyMaterialDesc,
  baseFreq?: number,
  baseDamp?: number,
): NativeSoftBodyMaterial {
  // When continuum elasticity (`youngModulus`) is configured, start from `new SoftBodyMaterial()`
  // rather than `uniform(freq, damp)` so non-plastic spring/shape-matching constraints don't
  // override continuum cell plasticity & hyperelasticity.
  const useUniformBase =
    mat.youngModulus === undefined && baseFreq !== undefined && baseDamp !== undefined;
  return useUniformBase ? MatCtor.uniform(baseFreq, baseDamp) : new MatCtor();
}

function assignSoftBodyConstraintSoftness(
  out: NativeSoftBodyMaterial,
  mat: SoftBodyMaterialDesc,
): void {
  if (mat.edgeSoftness) out.edgeSoftness = { ...mat.edgeSoftness };
  if (mat.bendSoftness) out.bendSoftness = { ...mat.bendSoftness };
  if (mat.volumeSoftness) out.volumeSoftness = { ...mat.volumeSoftness };
  if (mat.shapeMatchingSoftness) out.shapeMatchingSoftness = { ...mat.shapeMatchingSoftness };
}

function assignSoftBodyContinuum(out: NativeSoftBodyMaterial, mat: SoftBodyMaterialDesc): void {
  if (mat.youngModulus !== undefined && Number.isFinite(mat.youngModulus))
    out.youngModulus = mat.youngModulus;
  if (mat.poissonRatio !== undefined && Number.isFinite(mat.poissonRatio))
    out.poissonRatio = mat.poissonRatio;
  if (mat.elasticDampingRatio !== undefined && Number.isFinite(mat.elasticDampingRatio))
    out.elasticDampingRatio = mat.elasticDampingRatio;
  if (mat.plasticYield !== undefined && Number.isFinite(mat.plasticYield))
    out.plasticYield = mat.plasticYield;
  if (mat.plasticCreep !== undefined && Number.isFinite(mat.plasticCreep))
    out.plasticCreep = mat.plasticCreep;
  if (mat.plasticMax !== undefined && Number.isFinite(mat.plasticMax))
    out.plasticMax = mat.plasticMax;
  if (mat.deformationDamping !== undefined && Number.isFinite(mat.deformationDamping))
    out.deformationDamping = mat.deformationDamping;
}

function assignSoftBodyTear(out: NativeSoftBodyMaterial, mat: SoftBodyMaterialDesc): void {
  if (mat.tearStrain !== undefined) out.tearStrain = mat.tearStrain;
  if (mat.tearForce !== undefined) out.tearForce = mat.tearForce;
  if (mat.tearSmoothing !== undefined && Number.isFinite(mat.tearSmoothing))
    out.tearSmoothing = mat.tearSmoothing;
  if (mat.maxTearsPerStep !== undefined && Number.isInteger(mat.maxTearsPerStep))
    out.maxTearsPerStep = mat.maxTearsPerStep;
}

export function buildSoftBodyMaterial(
  rapierModule: Rapier3DModule,
  mat: SoftBodyMaterialDesc,
  baseFreq?: number,
  baseDamp?: number,
  existing?: NativeSoftBodyMaterial,
): NativeSoftBodyMaterial {
  const MatCtor = nativeModule(rapierModule).SoftBodyMaterial;
  const out = existing ?? createSoftBodyMaterialInstance(MatCtor, mat, baseFreq, baseDamp);
  assignSoftBodyConstraintSoftness(out, mat);
  assignSoftBodyContinuum(out, mat);
  assignSoftBodyTear(out, mat);
  return out;
}

type SoftBodyBuilderDesc = {
  naturalFrequency?: number;
  dampingRatio?: number;
  particleMass?: number;
  particleRadius?: number;
  linearDamping?: number;
  gravityScale?: number;
  volumePreservation?: boolean;
  volumeFactor?: number;
  cellModel?: SoftBodyCellModelName;
  solver?: SoftBodySolverName;
  selfContacts?: boolean;
  tensionOnly?: boolean;
  shapeMatching?: boolean;
  material?: SoftBodyMaterialDesc;
  friction?: number;
  restitution?: number;
  collisionGroups?: number;
  solverGroups?: number;
  oriented?: boolean;
  surfaceRadius?: number;
  contactSkin?: number;
  additionalIterations?: number;
};

function applySoftBodyMaterialChoice(
  rapierModule: Rapier3DModule,
  builder: NativeSoftBodyBuilder,
  desc: SoftBodyBuilderDesc,
): void {
  if (desc.material) {
    // Do NOT call `builder.setSoftness(...)` when an explicit `material` is supplied:
    // Rapier's `SoftBodyDesc.intoRaw()` applies `softness` on top of `material`, which
    // would overwrite continuum/plastic material parameters.
    const mat = buildSoftBodyMaterial(
      rapierModule,
      desc.material,
      desc.naturalFrequency,
      desc.dampingRatio,
    );
    builder.setMaterial(mat);
    return;
  }
  if (
    desc.naturalFrequency !== undefined &&
    desc.dampingRatio !== undefined &&
    Number.isFinite(desc.naturalFrequency) &&
    Number.isFinite(desc.dampingRatio)
  ) {
    builder.setSoftness(desc.naturalFrequency, desc.dampingRatio);
  }
}

function applySoftBodyParticleScalars(
  builder: NativeSoftBodyBuilder,
  desc: SoftBodyBuilderDesc,
): void {
  if (
    desc.particleMass !== undefined &&
    Number.isFinite(desc.particleMass) &&
    desc.particleMass > 0
  )
    builder.setParticleMass(desc.particleMass);
  if (
    desc.particleRadius !== undefined &&
    Number.isFinite(desc.particleRadius) &&
    desc.particleRadius > 0
  )
    builder.setParticleRadius(desc.particleRadius);
  if (
    desc.linearDamping !== undefined &&
    Number.isFinite(desc.linearDamping) &&
    desc.linearDamping >= 0
  )
    builder.setLinearDamping(desc.linearDamping);
  if (desc.gravityScale !== undefined && Number.isFinite(desc.gravityScale))
    builder.setGravityScale(desc.gravityScale);
}

function applySoftBodyVolume(builder: NativeSoftBodyBuilder, desc: SoftBodyBuilderDesc): void {
  if (desc.volumePreservation === true) builder.setVolumePreservation(true);
  if (
    desc.volumeFactor !== undefined &&
    Number.isFinite(desc.volumeFactor) &&
    desc.volumeFactor > 0
  )
    builder.setVolumeFactor(desc.volumeFactor);
  if (desc.shapeMatching !== undefined) builder.setShapeMatching(desc.shapeMatching);
  if (desc.selfContacts !== undefined) builder.setSelfContacts(desc.selfContacts);
  if (desc.tensionOnly === true) builder.setTensionOnly();
}

function applySoftBodyCellModel(
  rapierModule: Rapier3DModule,
  builder: NativeSoftBodyBuilder,
  desc: SoftBodyBuilderDesc,
): void {
  if (desc.cellModel === undefined) return;
  const CellModel = nativeModule(rapierModule).SoftBodyCellModel;
  const val =
    desc.cellModel === 'neohookean'
      ? CellModel.NeoHookean
      : desc.cellModel === 'corotational'
        ? CellModel.Corotational
        : CellModel.Volume;
  builder.setCellModel(val);
}

function applySoftBodySolver(
  rapierModule: Rapier3DModule,
  builder: NativeSoftBodyBuilder,
  desc: SoftBodyBuilderDesc,
): void {
  if (desc.solver === undefined) return;
  const Solver = nativeModule(rapierModule).SoftBodySolver;
  builder.setSolver(desc.solver === 'fem' ? Solver.Fem : Solver.Constraints);
}

function applySoftBodySurfaceCollider(
  rapierModule: Rapier3DModule,
  builder: NativeSoftBodyBuilder,
  desc: SoftBodyBuilderDesc,
): void {
  if (
    desc.friction === undefined &&
    desc.restitution === undefined &&
    desc.collisionGroups === undefined &&
    desc.solverGroups === undefined &&
    desc.surfaceRadius === undefined &&
    desc.contactSkin === undefined
  )
    return;
  const radius =
    desc.surfaceRadius !== undefined &&
    Number.isFinite(desc.surfaceRadius) &&
    desc.surfaceRadius > 0
      ? desc.surfaceRadius
      : 0.05;
  const template = nativeModule(rapierModule).ColliderDesc.ball(radius);
  if (desc.contactSkin !== undefined && Number.isFinite(desc.contactSkin) && desc.contactSkin >= 0)
    template.setContactSkin(desc.contactSkin);
  if (desc.friction !== undefined && Number.isFinite(desc.friction))
    template.setFriction(desc.friction);
  if (desc.restitution !== undefined && Number.isFinite(desc.restitution))
    template.setRestitution(desc.restitution);
  if (desc.collisionGroups !== undefined) template.setCollisionGroups(desc.collisionGroups >>> 0);
  if (desc.solverGroups !== undefined) template.setSolverGroups(desc.solverGroups >>> 0);
  builder.setSurfaceCollider(template);
}

export function applyCommonSoftBodyBuilderOptions(
  rapierModule: Rapier3DModule,
  builder: NativeSoftBodyBuilder,
  desc: SoftBodyBuilderDesc,
): void {
  applySoftBodyMaterialChoice(rapierModule, builder, desc);
  if (desc.oriented === false) builder.setOriented?.(false);
  if (
    desc.additionalIterations !== undefined &&
    Number.isInteger(desc.additionalIterations) &&
    desc.additionalIterations >= 0
  )
    builder.setAdditionalPgsIterations?.(desc.additionalIterations);
  applySoftBodyParticleScalars(builder, desc);
  applySoftBodyVolume(builder, desc);
  applySoftBodyCellModel(rapierModule, builder, desc);
  applySoftBodySolver(rapierModule, builder, desc);
  applySoftBodySurfaceCollider(rapierModule, builder, desc);
}

function readParticleImpulse(
  impulses: ArrayLike<number>,
  index: number,
): { x: number; y: number; z: number } | undefined {
  const x = impulses[index * 3] ?? 0;
  const y = impulses[index * 3 + 1] ?? 0;
  const z = impulses[index * 3 + 2] ?? 0;
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return undefined;
  if (x === 0 && y === 0 && z === 0) return undefined;
  return { x, y, z };
}

function applyListedParticleImpulses(
  soft: NativeSoftBody,
  indices: readonly number[],
  impulses: ArrayLike<number>,
  count: number,
): void {
  const n = Math.min(indices.length, Math.floor(impulses.length / 3));
  for (let k = 0; k < n; k++) {
    const i = (indices[k] ?? 0) | 0;
    if (i < 0 || i >= count) continue;
    const impulse = readParticleImpulse(impulses, k);
    if (!impulse) continue;
    soft.applyParticleImpulse(i, impulse, true);
  }
}

function applyDenseParticleImpulses(
  soft: NativeSoftBody,
  impulses: ArrayLike<number>,
  count: number,
): void {
  const n = Math.min(count, Math.floor(impulses.length / 3));
  for (let i = 0; i < n; i++) {
    const impulse = readParticleImpulse(impulses, i);
    if (!impulse) continue;
    soft.applyParticleImpulse(i, impulse, true);
  }
}

export function runApplySoftBodyParticleImpulses(
  raw: RapierWorld,
  desc: SoftBodyParticleImpulsesDesc,
): SoftBodyVoidResult {
  if (!desc || typeof desc !== 'object' || typeof desc.body?.handle !== 'number')
    return err(
      new ManagedPhysicsError('managed-joint-invalid', {
        index: -1,
        reason: 'soft-body handle required',
      }),
    );
  const soft = getNativeSoftBody(raw, desc.body.handle);
  if (!soft)
    return err(new ManagedPhysicsError('managed-body-missing', { entity: desc.body.handle }));
  try {
    const count = soft.numParticles() as number;
    if (desc.indices) applyListedParticleImpulses(soft, desc.indices, desc.impulses, count);
    else applyDenseParticleImpulses(soft, desc.impulses, count);
    return ok(undefined);
  } catch (cause) {
    return err(
      new ManagedPhysicsError('managed-physics-failed', {
        reason: cause instanceof Error ? cause.message : 'applySoftBodyParticleImpulses failed',
        recovery: 'old-state-retained',
      }),
    );
  }
}

export function runSetSoftBodyVolumeFactor(
  raw: RapierWorld,
  body: SoftBodyRef,
  factor: number,
): SoftBodyVoidResult {
  if (!Number.isFinite(factor) || factor <= 0)
    return err(
      new ManagedPhysicsError('managed-joint-invalid', {
        index: -1,
        reason: 'positive finite volume factor required',
      }),
    );
  const soft = getNativeSoftBody(raw, body.handle);
  if (!soft) return err(new ManagedPhysicsError('managed-body-missing', { entity: body.handle }));
  try {
    soft.enableVolumePreservation(true);
    soft.setVolumeFactor(factor);
    soft.wakeUp();
    return ok(undefined);
  } catch (cause) {
    return err(
      new ManagedPhysicsError('managed-physics-failed', {
        reason: cause instanceof Error ? cause.message : 'setSoftBodyVolumeFactor failed',
        recovery: 'old-state-retained',
      }),
    );
  }
}

export function runResetSoftBodyPlasticity(
  raw: RapierWorld,
  body: SoftBodyRef,
): SoftBodyVoidResult {
  const soft = getNativeSoftBody(raw, body.handle);
  if (!soft) return err(new ManagedPhysicsError('managed-body-missing', { entity: body.handle }));
  try {
    soft.resetPlasticity();
    soft.wakeUp();
    return ok(undefined);
  } catch (cause) {
    return err(
      new ManagedPhysicsError('managed-physics-failed', {
        reason: cause instanceof Error ? cause.message : 'resetSoftBodyPlasticity failed',
        recovery: 'old-state-retained',
      }),
    );
  }
}

export function runSetSoftBodyMaterial(
  rapierModule: Rapier3DModule,
  raw: RapierWorld,
  body: SoftBodyRef,
  material: SoftBodyMaterialDesc,
): SoftBodyVoidResult {
  const soft = getNativeSoftBody(raw, body.handle);
  if (!soft) return err(new ManagedPhysicsError('managed-body-missing', { entity: body.handle }));
  try {
    const existing = soft.material();
    const updated = buildSoftBodyMaterial(rapierModule, material, undefined, undefined, existing);
    soft.setMaterial(updated);
    soft.wakeUp();
    return ok(undefined);
  } catch (cause) {
    return err(
      new ManagedPhysicsError('managed-physics-failed', {
        reason: cause instanceof Error ? cause.message : 'setSoftBodyMaterial failed',
        recovery: 'old-state-retained',
      }),
    );
  }
}

export function runAttachSoftBodyParticle(
  raw: RapierWorld,
  body: SoftBodyRef,
  particleIndex: number,
  rigidBody: RapierRigidBody | undefined,
  entity: number,
): SoftBodyVoidResult {
  const soft = getNativeSoftBody(raw, body.handle);
  if (!soft) return err(new ManagedPhysicsError('managed-body-missing', { entity: body.handle }));
  if (!rigidBody) return err(new ManagedPhysicsError('managed-body-missing', { entity }));
  try {
    soft.attachParticle(particleIndex | 0, rigidBody);
    soft.wakeUp();
    return ok(undefined);
  } catch (cause) {
    return err(
      new ManagedPhysicsError('managed-physics-failed', {
        reason: cause instanceof Error ? cause.message : 'attachSoftBodyParticle failed',
        recovery: 'old-state-retained',
      }),
    );
  }
}

export function runDetachSoftBodyParticle(
  raw: RapierWorld,
  body: SoftBodyRef,
  particleIndex: number,
): SoftBodyVoidResult {
  const soft = getNativeSoftBody(raw, body.handle);
  if (!soft) return err(new ManagedPhysicsError('managed-body-missing', { entity: body.handle }));
  try {
    soft.detachParticle(particleIndex | 0);
    soft.wakeUp();
    return ok(undefined);
  } catch (cause) {
    return err(
      new ManagedPhysicsError('managed-physics-failed', {
        reason: cause instanceof Error ? cause.message : 'detachSoftBodyParticle failed',
        recovery: 'old-state-retained',
      }),
    );
  }
}

export function runTearSoftBodyEdge(
  raw: RapierWorld,
  body: SoftBodyRef,
  edgeIndex: number,
): SoftBodyVoidResult {
  const soft = getNativeSoftBody(raw, body.handle);
  if (!soft) return err(new ManagedPhysicsError('managed-body-missing', { entity: body.handle }));
  try {
    soft.tearEdge(edgeIndex | 0);
    soft.wakeUp();
    return ok(undefined);
  } catch (cause) {
    return err(
      new ManagedPhysicsError('managed-physics-failed', {
        reason: cause instanceof Error ? cause.message : 'tearSoftBodyEdge failed',
        recovery: 'old-state-retained',
      }),
    );
  }
}

export function runGetSoftBodyTopology(
  raw: RapierWorld,
  body: SoftBodyRef,
): SoftBodyTopologyResult {
  const soft = getNativeSoftBody(raw, body.handle);
  if (!soft) return err(new ManagedPhysicsError('managed-body-missing', { entity: body.handle }));
  try {
    const topologyVersion = Number(soft.topologyVersion() ?? 0);
    const boundary = Uint32Array.from(soft.boundary() ?? []);
    const edges = Uint32Array.from(soft.edges() ?? []);
    const numEdges = Number(soft.numEdges() ?? Math.floor(edges.length / 2));
    const edgeStress = new Float32Array(numEdges);
    if (typeof soft.edgeStress === 'function') {
      for (let i = 0; i < numEdges; i++) {
        const s = Number(soft.edgeStress(i));
        edgeStress[i] = Number.isFinite(s) ? s : 0;
      }
    }
    const cells = Uint32Array.from(soft.cells() ?? []);
    const numCells = Number(soft.numCells() ?? Math.floor(cells.length / 4));
    const cellStress = new Float32Array(numCells);
    if (typeof soft.cellStress === 'function') {
      for (let i = 0; i < numCells; i++) {
        const s = Number(soft.cellStress(i));
        cellStress[i] = Number.isFinite(s) ? s : 0;
      }
    }
    const pieces = Array.isArray(soft.pieces())
      ? (soft.pieces() as number[]).filter((h) => typeof h === 'number' && Number.isFinite(h))
      : [];
    return ok({
      topologyVersion,
      boundary,
      edges,
      edgeStress,
      cells,
      cellStress,
      pieces,
    });
  } catch (cause) {
    return err(
      new ManagedPhysicsError('managed-physics-failed', {
        reason: cause instanceof Error ? cause.message : 'getSoftBodyTopology failed',
        recovery: 'old-state-retained',
      }),
    );
  }
}

export function validateAnisotropicWeave(
  aniso:
    | {
        readonly warp: { readonly naturalFrequency: number; readonly dampingRatio: number };
        readonly weft: { readonly naturalFrequency: number; readonly dampingRatio: number };
        readonly shear: { readonly naturalFrequency: number; readonly dampingRatio: number };
      }
    | undefined,
): boolean {
  if (!aniso) return true;
  return [aniso.warp, aniso.weft, aniso.shear].every(
    (c) =>
      finitePhysicsVector([c.naturalFrequency, c.dampingRatio], 2) &&
      c.naturalFrequency > 0 &&
      c.dampingRatio >= 0,
  );
}
