import { runtimeAssets } from '@forgeax/engine-assets-runtime/internal';
import type { Component, EntityHandle, World } from '@forgeax/engine-ecs';
import { mat4 } from '@forgeax/engine-math';
import {
  Deformable,
  type DeformableData,
  finitePhysicsVector,
  ManagedPhysicsError,
  type ManagedPhysicsFailure,
  type PhysicsVector,
  RigidBody,
  type SoftBodyClearKinematicTargetsInput,
  type SoftBodyImpulseInput,
  type SoftBodyKinematicTargetsInput,
  type SoftBodyMaterialDesc,
  type SoftBodyParticleHit,
  type SoftBodyParticleImpulsesInput,
  type SoftBodyParticlesResult,
  type SoftBodyPickQuery,
  type SoftBodyRef,
  type SoftBodyTetrahedraDesc,
  type SoftBodyTrimeshDesc,
  type SoftBodyVoidResult,
} from '@forgeax/engine-physics';
import { Cloth, Flesh, type GlobalTransform } from '@forgeax/engine-scene';
import {
  type ClothAsset,
  type ClothPhysics,
  err,
  type FleshAsset,
  type FleshPhysics,
  ok,
  type Result,
} from '@forgeax/engine-types';
import type { RapierWorld } from './physics-entity-records.js';
import { getNativeSoftBody } from './soft-body-operations.js';

export interface DeformableBackendHost {
  readonly raw: RapierWorld;
  createTrimeshSoftBody(desc: SoftBodyTrimeshDesc): Result<SoftBodyRef, ManagedPhysicsFailure>;
  createTetrahedraSoftBody(
    desc: SoftBodyTetrahedraDesc,
  ): Result<SoftBodyRef, ManagedPhysicsFailure>;
  removeSoftBody(body: SoftBodyRef): SoftBodyVoidResult;
  setSoftBodyMaterial(body: SoftBodyRef, material: SoftBodyMaterialDesc): SoftBodyVoidResult;
  setSoftBodyVolumeFactor(body: SoftBodyRef, factor: number): SoftBodyVoidResult;
  resetSoftBodyPlasticity(body: SoftBodyRef): SoftBodyVoidResult;
  getSoftBodyParticles(body: SoftBodyRef): SoftBodyParticlesResult;
  setSoftBodyKinematicTargets(
    desc: SoftBodyKinematicTargetsInput & { readonly body: SoftBodyRef },
  ): SoftBodyVoidResult;
  clearSoftBodyKinematicTargets(
    desc: SoftBodyClearKinematicTargetsInput & { readonly body: SoftBodyRef },
  ): SoftBodyVoidResult;
  applySoftBodyImpulse(
    desc: SoftBodyImpulseInput & { readonly body: SoftBodyRef },
  ): SoftBodyVoidResult;
  applySoftBodyParticleImpulses(
    desc: SoftBodyParticleImpulsesInput & { readonly body: SoftBodyRef },
  ): SoftBodyVoidResult;
  attachSoftBodyParticle(
    body: SoftBodyRef,
    particleIndex: number,
    entity: number,
  ): SoftBodyVoidResult;
  detachSoftBodyParticle(body: SoftBodyRef, particleIndex: number): SoftBodyVoidResult;
}

interface ResolvedConfig {
  readonly structuralKey: string;
  readonly materialKey: string;
  readonly volumeFactor: number;
  readonly material: SoftBodyMaterialDesc;
  readonly naturalFrequency: number;
  readonly dampingRatio: number;
  readonly particleMass: number;
  readonly particleRadius: number;
  readonly linearDamping: number;
  readonly friction: number;
  readonly restitution: number;
  readonly selfContacts: boolean;
  readonly gravityScale: number;
  readonly collisionGroups: number;
  readonly solverGroups: number;
  readonly tensionOnly: boolean;
  readonly volumePreservation: boolean;
  readonly cellModel: 'volume' | 'corotational' | 'neohookean';
  readonly solver: 'constraints' | 'fem';
}

interface DeformableRecord {
  readonly entity: EntityHandle;
  readonly kind: 'cloth' | 'flesh';
  readonly body: SoftBodyRef;
  readonly assetHandle: number;
  readonly assetRevision: number;
  readonly rest: Float32Array;
  readonly topology: Uint32Array;
  readonly nodeCount: number;
  readonly pinnedNodes: readonly number[];
  readonly anchors: Readonly<Record<string, readonly number[]>>;
  readonly attachedParticles: Set<number>;
  readonly worldMatrix: Float32Array;
  readonly invWorldMatrix: Float32Array;
  readonly worldScratch: Float32Array;
  readonly localScratch: Float32Array;
  config: ResolvedConfig;
  assetPhysics: ClothPhysics | FleshPhysics | undefined;
  lastDeformable: DeformableData;
  sequence: number;
  wroteInitialPose: boolean;
}

function cloneDeformableData(d: DeformableData): DeformableData {
  return {
    enabled: d.enabled,
    useAssetPins: d.useAssetPins,
    gravityScale: d.gravityScale,
    volumeFactor: d.volumeFactor,
    stiffnessScale: d.stiffnessScale,
    dampingScale: d.dampingScale,
    collisionGroups: d.collisionGroups,
    solverGroups: d.solverGroups,
  };
}

function sameDeformableData(a: DeformableData, b: DeformableData): boolean {
  return (
    a.enabled === b.enabled &&
    a.useAssetPins === b.useAssetPins &&
    a.gravityScale === b.gravityScale &&
    a.volumeFactor === b.volumeFactor &&
    a.stiffnessScale === b.stiffnessScale &&
    a.dampingScale === b.dampingScale &&
    a.collisionGroups === b.collisionGroups &&
    a.solverGroups === b.solverGroups
  );
}

function sameMatrix16(a: ArrayLike<number>, b: ArrayLike<number>): boolean {
  for (let i = 0; i < 16; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function sameFloatArray(a: ArrayLike<number>, b: ArrayLike<number>): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function transformPoints(
  matrix: ArrayLike<number>,
  src: ArrayLike<number>,
  out: Float32Array,
): void {
  const m0 = matrix[0] ?? 1;
  const m1 = matrix[1] ?? 0;
  const m2 = matrix[2] ?? 0;
  const m4 = matrix[4] ?? 0;
  const m5 = matrix[5] ?? 1;
  const m6 = matrix[6] ?? 0;
  const m8 = matrix[8] ?? 0;
  const m9 = matrix[9] ?? 0;
  const m10 = matrix[10] ?? 1;
  const m12 = matrix[12] ?? 0;
  const m13 = matrix[13] ?? 0;
  const m14 = matrix[14] ?? 0;
  for (let i = 0; i < src.length; i += 3) {
    const x = src[i] ?? 0;
    const y = src[i + 1] ?? 0;
    const z = src[i + 2] ?? 0;
    out[i] = m0 * x + m4 * y + m8 * z + m12;
    out[i + 1] = m1 * x + m5 * y + m9 * z + m13;
    out[i + 2] = m2 * x + m6 * y + m10 * z + m14;
  }
}

function deriveTrimeshBendEdges(indices: Uint32Array): Uint32Array | undefined {
  const edgeOpposite = new Map<string, number>();
  const bend: number[] = [];
  const visitEdge = (u: number, v: number, opp: number) => {
    const key = u < v ? `${u},${v}` : `${v},${u}`;
    const prev = edgeOpposite.get(key);
    if (prev === undefined) {
      edgeOpposite.set(key, opp);
    } else if (prev >= 0 && prev !== opp) {
      bend.push(prev, opp);
      edgeOpposite.set(key, -1);
    }
  };
  for (let t = 0; t + 2 < indices.length; t += 3) {
    const a = indices[t] ?? 0;
    const b = indices[t + 1] ?? 0;
    const c = indices[t + 2] ?? 0;
    visitEdge(a, b, c);
    visitEdge(b, c, a);
    visitEdge(c, a, b);
  }
  return bend.length >= 2 ? Uint32Array.from(bend) : undefined;
}

function validPositiveScale(value: number, fallback: number): number {
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function validNonNegativeScale(value: number, fallback: number): number {
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

function scaleSpring(
  base: { readonly naturalFrequency: number; readonly dampingRatio: number },
  stiffnessScale: number,
  dampingScale: number,
) {
  return {
    naturalFrequency: base.naturalFrequency * Math.sqrt(stiffnessScale),
    dampingRatio: base.dampingRatio * dampingScale,
  };
}

function resolveClothConfig(
  physics: ClothPhysics | undefined,
  inst: DeformableData,
): ResolvedConfig {
  const stiffness = validPositiveScale(inst.stiffnessScale, 1);
  const damping = validNonNegativeScale(inst.dampingScale, 1);
  const gravity = Number.isFinite(inst.gravityScale) ? inst.gravityScale : 1;
  const baseStretch = physics?.stretch ?? { naturalFrequency: 8, dampingRatio: 0.4 };
  const stretch = scaleSpring(baseStretch, stiffness, damping);
  const bend = physics?.bend ? scaleSpring(physics.bend, stiffness, damping) : undefined;
  const particleMass = physics?.particleMass ?? 0.02;
  const particleRadius = physics?.particleRadius ?? 0.015;
  const linearDamping = (physics?.linearDamping ?? 0.25) * damping;
  const friction = physics?.friction ?? 0.4;
  const restitution = physics?.restitution ?? 0.02;
  const selfContacts = physics?.selfContacts ?? false;
  const tensionOnly = physics?.tensionOnly ?? true;
  const material: SoftBodyMaterialDesc = {
    edgeSoftness: stretch,
    ...(bend ? { bendSoftness: bend } : {}),
  };
  const structuralKey = JSON.stringify([
    'cloth',
    inst.useAssetPins,
    particleMass,
    particleRadius,
    linearDamping,
    friction,
    restitution,
    selfContacts,
    gravity,
    inst.collisionGroups >>> 0,
    inst.solverGroups >>> 0,
    tensionOnly,
  ]);
  const materialKey = JSON.stringify(material);
  return {
    structuralKey,
    materialKey,
    volumeFactor: 1,
    material,
    naturalFrequency: stretch.naturalFrequency,
    dampingRatio: stretch.dampingRatio,
    particleMass,
    particleRadius,
    linearDamping,
    friction,
    restitution,
    selfContacts,
    gravityScale: gravity,
    collisionGroups: inst.collisionGroups >>> 0,
    solverGroups: inst.solverGroups >>> 0,
    tensionOnly,
    volumePreservation: false,
    cellModel: 'volume',
    solver: 'constraints',
  };
}

function transformPoint(
  m: Float32Array,
  src: Float32Array,
  offset: number,
): { x: number; y: number; z: number } {
  const x = Number(src[offset]);
  const y = Number(src[offset + 1]);
  const z = Number(src[offset + 2]);
  return {
    x: Number(m[0]) * x + Number(m[4]) * y + Number(m[8]) * z + Number(m[12]),
    y: Number(m[1]) * x + Number(m[5]) * y + Number(m[9]) * z + Number(m[13]),
    z: Number(m[2]) * x + Number(m[6]) * y + Number(m[10]) * z + Number(m[14]),
  };
}

function buildFleshMaterial(
  physics: FleshPhysics | undefined,
  stretch: { readonly naturalFrequency: number; readonly dampingRatio: number },
  stiffness: number,
  damping: number,
): SoftBodyMaterialDesc {
  const mat: Record<string, unknown> =
    physics?.youngModulus !== undefined
      ? { youngModulus: physics.youngModulus * stiffness }
      : { edgeSoftness: stretch };
  if (!physics) return mat as SoftBodyMaterialDesc;
  if (physics.poissonRatio !== undefined) mat.poissonRatio = physics.poissonRatio;
  if (physics.elasticDampingRatio !== undefined)
    mat.elasticDampingRatio = physics.elasticDampingRatio * damping;
  if (physics.deformationDamping !== undefined)
    mat.deformationDamping = physics.deformationDamping * damping;
  if (physics.volumeSoftness)
    mat.volumeSoftness = scaleSpring(physics.volumeSoftness, stiffness, damping);
  if (physics.shapeMatchingSoftness)
    mat.shapeMatchingSoftness = scaleSpring(physics.shapeMatchingSoftness, stiffness, damping);
  if (physics.plasticYield !== undefined) mat.plasticYield = physics.plasticYield;
  if (physics.plasticCreep !== undefined) mat.plasticCreep = physics.plasticCreep;
  if (physics.plasticMax !== undefined) mat.plasticMax = physics.plasticMax;
  return mat as SoftBodyMaterialDesc;
}

function resolveFleshConfig(
  physics: FleshPhysics | undefined,
  inst: DeformableData,
): ResolvedConfig {
  const stiffness = validPositiveScale(inst.stiffnessScale, 1);
  const damping = validNonNegativeScale(inst.dampingScale, 1);
  const gravity = Number.isFinite(inst.gravityScale) ? inst.gravityScale : 1;
  const instVol = validPositiveScale(inst.volumeFactor, 1);
  const baseStretch = physics?.stretch ?? { naturalFrequency: 6, dampingRatio: 0.45 };
  const stretch = scaleSpring(baseStretch, stiffness, damping);
  const particleMass = physics?.particleMass ?? 0.12;
  const particleRadius = physics?.particleRadius ?? 0.04;
  const linearDamping = (physics?.linearDamping ?? 0.45) * damping;
  const friction = physics?.friction ?? 0.85;
  const restitution = physics?.restitution ?? 0.15;
  const selfContacts = physics?.selfContacts ?? false;
  const volumePreservation = physics?.volumePreservation ?? true;
  const volumeFactor = (physics?.volumeFactor ?? 1) * instVol;
  const cellModel = physics?.cellModel ?? 'neohookean';
  const solver = physics?.solver ?? 'constraints';
  const material = buildFleshMaterial(physics, stretch, stiffness, damping);
  const structuralKey = JSON.stringify([
    'flesh',
    inst.useAssetPins,
    particleMass,
    particleRadius,
    linearDamping,
    friction,
    restitution,
    selfContacts,
    gravity,
    inst.collisionGroups >>> 0,
    inst.solverGroups >>> 0,
    volumePreservation,
    cellModel,
    solver,
  ]);
  const materialKey = JSON.stringify(material);
  return {
    structuralKey,
    materialKey,
    volumeFactor,
    material,
    naturalFrequency: stretch.naturalFrequency,
    dampingRatio: stretch.dampingRatio,
    particleMass,
    particleRadius,
    linearDamping,
    friction,
    restitution,
    selfContacts,
    gravityScale: gravity,
    collisionGroups: inst.collisionGroups >>> 0,
    solverGroups: inst.solverGroups >>> 0,
    tensionOnly: false,
    volumePreservation,
    cellModel,
    solver,
  };
}

function readWorldMatrix(
  world: World,
  entity: EntityHandle,
  globalTransform: Component,
  out: Float32Array,
  invOut: Float32Array,
): boolean {
  const gt = world.get(entity, globalTransform as typeof GlobalTransform);
  if (!gt.ok) return false;
  const mat = gt.value.world;
  if (!mat || mat.length < 16) return false;
  for (let i = 0; i < 16; i += 1) {
    const v = mat[i] ?? 0;
    if (!Number.isFinite(v)) return false;
    out[i] = v;
  }
  const inverted = mat4.invert(
    invOut as unknown as Parameters<typeof mat4.invert>[0],
    out as never,
  );
  return inverted !== null;
}

function pickBySphere(
  positions: Float32Array,
  count: number,
  soft: { isParticlePinned?: (i: number) => boolean },
  origin: PhysicsVector,
  radius: number,
  excludePinned: boolean,
): SoftBodyParticleHit[] {
  const ox = origin[0] ?? 0;
  const oy = origin[1] ?? 0;
  const oz = origin[2] ?? 0;
  const r2 = radius * radius;
  const hits: SoftBodyParticleHit[] = [];
  for (let i = 0; i < count; i += 1) {
    if (excludePinned && soft.isParticlePinned?.(i)) continue;
    const x = positions[i * 3] ?? 0;
    const y = positions[i * 3 + 1] ?? 0;
    const z = positions[i * 3 + 2] ?? 0;
    const d2 = (x - ox) ** 2 + (y - oy) ** 2 + (z - oz) ** 2;
    if (d2 <= r2) {
      hits.push({ index: i, position: [x, y, z], distance: Math.sqrt(d2) });
    }
  }
  hits.sort((a, b) => a.distance - b.distance);
  return hits;
}

function pickByRay(
  positions: Float32Array,
  count: number,
  soft: { isParticlePinned?: (i: number) => boolean },
  origin: PhysicsVector,
  dir: PhysicsVector,
  radius: number,
  depthWindow: number,
  excludePinned: boolean,
): SoftBodyParticleHit[] {
  const dxRaw = Number(dir[0]);
  const dyRaw = Number(dir[1]);
  const dzRaw = Number(dir[2]);
  const dLen = Math.hypot(dxRaw, dyRaw, dzRaw);
  if (!(dLen > 1e-8)) return [];
  const dx = dxRaw / dLen;
  const dy = dyRaw / dLen;
  const dz = dzRaw / dLen;
  const ox = Number(origin[0]);
  const oy = Number(origin[1]);
  const oz = Number(origin[2]);
  let front = Infinity;
  const candidates: { index: number; t: number; perp: number; pos: [number, number, number] }[] =
    [];
  for (let i = 0; i < count; i += 1) {
    if (excludePinned && soft.isParticlePinned?.(i)) continue;
    const x = Number(positions[i * 3]);
    const y = Number(positions[i * 3 + 1]);
    const z = Number(positions[i * 3 + 2]);
    const rx = x - ox;
    const ry = y - oy;
    const rz = z - oz;
    const t = rx * dx + ry * dy + rz * dz;
    if (t <= 0) continue;
    const perp = Math.hypot(rx - dx * t, ry - dy * t, rz - dz * t);
    if (perp > radius) continue;
    if (t < front) front = t;
    candidates.push({ index: i, t, perp, pos: [x, y, z] });
  }
  if (!Number.isFinite(front)) return [];
  const maxT = front + depthWindow;
  const filtered = candidates.filter((c) => c.t <= maxT);
  filtered.sort((a, b) => a.perp - b.perp || a.t - b.t);
  return filtered.map((c) => ({ index: c.index, position: c.pos, distance: c.perp }));
}

function readPoseRow(world: World, entity: EntityHandle, kind: 'cloth' | 'flesh') {
  return kind === 'cloth' ? world.get(entity, Cloth) : world.get(entity, Flesh);
}

function writePoseRow(
  world: World,
  entity: EntityHandle,
  kind: 'cloth' | 'flesh',
  positions: Float32Array,
  poseRevision: number,
  sequence: number,
): void {
  if (kind === 'cloth') {
    world.set(entity, Cloth, { positions, poseRevision, sequence });
  } else {
    world.set(entity, Flesh, { positions, poseRevision, sequence });
  }
}

export class DeformableManager {
  private readonly host: DeformableBackendHost;
  private readonly records = new Map<number, DeformableRecord>();
  private readonly tempMatrix = new Float32Array(16);
  private readonly tempInvMatrix = new Float32Array(16);

  constructor(host: DeformableBackendHost) {
    this.host = host;
  }

  has(entity: number): boolean {
    return this.records.has(entity);
  }

  sync(world: World, globalTransform: Component): void {
    const activeEntities = new Set<number>();
    const hasDeformable = world.components.resolve(Deformable.name) !== undefined;
    if (hasDeformable) {
      const hasCloth = world.components.resolve(Cloth.name) !== undefined;
      const hasFlesh = world.components.resolve(Flesh.name) !== undefined;
      if (hasCloth) this.syncKind(world, globalTransform, 'cloth', activeEntities);
      if (hasFlesh) this.syncKind(world, globalTransform, 'flesh', activeEntities);
    }
    for (const [entityId, record] of this.records) {
      if (!activeEntities.has(entityId)) this.retire(record);
    }
  }

  private syncKind(
    world: World,
    globalTransform: Component,
    kind: 'cloth' | 'flesh',
    activeEntities: Set<number>,
  ): void {
    const poseComp = kind === 'cloth' ? Cloth : Flesh;
    const otherComp = kind === 'cloth' ? Flesh : Cloth;
    const hasOther = world.components.resolve(otherComp.name) !== undefined;
    const hasRigid = world.components.resolve(RigidBody.name) !== undefined;
    const query = world.query({ with: [Deformable, poseComp, globalTransform] });
    if (!query.ok) return;
    for (const span of query.value.spans().unwrap()) {
      for (let row = 0; row < span.length; row += 1) {
        const entity = span.entities[row] as EntityHandle;
        // Reject mutually exclusive combinations: Cloth+Flesh or RigidBody+Deformable.
        if (hasOther && world.hasComponent(entity, otherComp)) continue;
        if (hasRigid && world.hasComponent(entity, RigidBody)) continue;
        const def = world.get(entity, Deformable);
        if (!def.ok || !def.value.enabled) continue;
        if (this.reconcileEntity(world, entity, globalTransform, kind, def.value)) {
          activeEntities.add(entity as number);
        }
      }
    }
  }

  private reconcileEntity(
    world: World,
    entity: EntityHandle,
    globalTransform: Component,
    kind: 'cloth' | 'flesh',
    def: DeformableData,
  ): boolean {
    const poseRow = readPoseRow(world, entity, kind);
    if (!poseRow.ok) return false;
    const assetHandle = poseRow.value.asset;
    const assets = world.assets;
    if (!assets) return false;
    const owner = runtimeAssets(assets);
    const revResult = owner.version(assetHandle);
    if (!revResult.ok) return false;
    const assetRevision = revResult.value;
    if (!readWorldMatrix(world, entity, globalTransform, this.tempMatrix, this.tempInvMatrix))
      return false;

    const existing = this.records.get(entity as number);
    const assetRead =
      existing &&
      existing.kind === kind &&
      existing.assetHandle === assetHandle &&
      existing.assetRevision === assetRevision
        ? undefined
        : assets.read<'cloth' | 'flesh', ClothAsset | FleshAsset>(assetHandle);

    if (
      existing &&
      existing.kind === kind &&
      existing.assetHandle === assetHandle &&
      existing.assetRevision === assetRevision
    ) {
      return this.updateExisting(world, entity, existing, def);
    }

    if (!assetRead?.ok || assetRead.value.kind !== kind) return false;
    const asset = assetRead.value;
    const config =
      kind === 'cloth'
        ? resolveClothConfig((asset as ClothAsset).physics, def)
        : resolveFleshConfig((asset as FleshAsset).physics, def);

    if (existing && this.canHotUpdateAsset(existing, asset, config)) {
      return this.applyHotUpdate(existing, assetRevision, asset.physics, def, config);
    }
    if (existing) this.retire(existing);
    return this.createRecord(
      entity,
      kind,
      assetHandle,
      assetRevision,
      poseRow.value.sequence,
      asset,
      config,
      def,
    );
  }

  private canHotUpdateAsset(
    existing: DeformableRecord,
    asset: ClothAsset | FleshAsset,
    nextConfig: ResolvedConfig,
  ): boolean {
    if (existing.kind !== asset.kind) return false;
    if (existing.config.structuralKey !== nextConfig.structuralKey) return false;
    if (!sameFloatArray(existing.rest, asset.rest)) return false;
    const nextTopo = asset.kind === 'cloth' ? asset.triangles : asset.tetrahedra;
    if (!sameFloatArray(existing.topology, nextTopo)) return false;
    const nextPins = asset.pinnedNodes ?? [];
    if (!sameFloatArray(existing.pinnedNodes, nextPins)) return false;
    return true;
  }

  private updateExisting(
    world: World,
    entity: EntityHandle,
    record: DeformableRecord,
    def: DeformableData,
  ): boolean {
    if (sameDeformableData(record.lastDeformable, def)) {
      this.syncPinnedAnchors(record);
      return true;
    }
    const nextConfig =
      record.kind === 'cloth'
        ? resolveClothConfig(record.assetPhysics as ClothPhysics | undefined, def)
        : resolveFleshConfig(record.assetPhysics as FleshPhysics | undefined, def);
    if (record.config.structuralKey !== nextConfig.structuralKey) {
      const assetRead = world.assets?.read<'cloth' | 'flesh', ClothAsset | FleshAsset>(
        record.assetHandle as never,
      );
      if (!assetRead?.ok || assetRead.value.kind !== record.kind) return false;
      const currentPose = readPoseRow(world, entity, record.kind);
      const poseSeq = currentPose.ok ? currentPose.value.sequence : record.sequence;
      this.retire(record);
      return this.createRecord(
        entity,
        record.kind,
        record.assetHandle,
        record.assetRevision,
        poseSeq,
        assetRead.value,
        nextConfig,
        def,
      );
    }
    record.lastDeformable = cloneDeformableData(def);
    this.applyMaterialDiff(record, nextConfig);
    this.syncPinnedAnchors(record);
    return true;
  }

  private applyHotUpdate(
    record: DeformableRecord,
    assetRevision: number,
    assetPhysics: ClothPhysics | FleshPhysics | undefined,
    def: DeformableData,
    nextConfig: ResolvedConfig,
  ): boolean {
    // Preserve native body (velocity & deformation) when only material parameters changed.
    const mutable = record as { assetRevision: number };
    mutable.assetRevision = assetRevision;
    record.assetPhysics = assetPhysics;
    record.lastDeformable = cloneDeformableData(def);
    this.applyMaterialDiff(record, nextConfig);
    this.syncPinnedAnchors(record);
    return true;
  }

  private applyMaterialDiff(record: DeformableRecord, nextConfig: ResolvedConfig): void {
    if (record.config.materialKey !== nextConfig.materialKey) {
      this.host.setSoftBodyMaterial(record.body, nextConfig.material);
    }
    if (record.kind === 'flesh' && record.config.volumeFactor !== nextConfig.volumeFactor) {
      this.host.setSoftBodyVolumeFactor(record.body, nextConfig.volumeFactor);
    }
    record.config = nextConfig;
  }

  private syncPinnedAnchors(record: DeformableRecord): void {
    if (sameMatrix16(record.worldMatrix, this.tempMatrix)) return;
    record.worldMatrix.set(this.tempMatrix);
    record.invWorldMatrix.set(this.tempInvMatrix);
    if (record.pinnedNodes.length === 0) return;
    const soft = getNativeSoftBody(this.host.raw, record.body.handle);
    if (!soft) return;
    const m = record.worldMatrix;
    for (const idx of record.pinnedNodes) {
      if (record.attachedParticles.has(idx)) continue;
      soft.setParticleKinematicTarget?.(idx, transformPoint(m, record.rest, idx * 3));
    }
  }

  private createRecord(
    entity: EntityHandle,
    kind: 'cloth' | 'flesh',
    assetHandle: number,
    assetRevision: number,
    currentSequence: number,
    asset: ClothAsset | FleshAsset,
    config: ResolvedConfig,
    def: DeformableData,
  ): boolean {
    const rest = Float32Array.from(asset.rest);
    const nodeCount = rest.length / 3;
    const topology = Uint32Array.from(asset.kind === 'cloth' ? asset.triangles : asset.tetrahedra);
    const worldScratch = new Float32Array(rest.length);
    transformPoints(this.tempMatrix, rest, worldScratch);
    const pinnedNodes = def.useAssetPins ? [...(asset.pinnedNodes ?? [])] : [];

    const bendEdges = kind === 'cloth' ? deriveTrimeshBendEdges(topology) : undefined;

    const created =
      kind === 'cloth'
        ? this.host.createTrimeshSoftBody({
            vertices: worldScratch,
            indices: topology,
            ...(bendEdges ? { bendEdges } : {}),
            naturalFrequency: config.naturalFrequency,
            dampingRatio: config.dampingRatio,
            particleMass: config.particleMass,
            particleRadius: config.particleRadius,
            linearDamping: config.linearDamping,
            gravityScale: config.gravityScale,
            selfContacts: config.selfContacts,
            tensionOnly: config.tensionOnly,
            shapeMatching: false,
            material: config.material,
            friction: config.friction,
            restitution: config.restitution,
            collisionGroups: config.collisionGroups,
            solverGroups: config.solverGroups,
            pinnedParticles: pinnedNodes,
          })
        : this.host.createTetrahedraSoftBody({
            vertices: worldScratch,
            tetrahedra: topology,
            naturalFrequency: config.naturalFrequency,
            dampingRatio: config.dampingRatio,
            particleMass: config.particleMass,
            particleRadius: config.particleRadius,
            linearDamping: config.linearDamping,
            gravityScale: config.gravityScale,
            volumePreservation: config.volumePreservation,
            volumeFactor: config.volumeFactor,
            cellModel: config.cellModel,
            solver: config.solver,
            selfContacts: config.selfContacts,
            material: config.material,
            friction: config.friction,
            restitution: config.restitution,
            collisionGroups: config.collisionGroups,
            solverGroups: config.solverGroups,
            pinnedParticles: pinnedNodes,
          });
    if (!created.ok) return false;

    const record: DeformableRecord = {
      entity,
      kind,
      body: created.value,
      assetHandle,
      assetRevision,
      rest,
      topology,
      nodeCount,
      pinnedNodes,
      anchors: asset.anchors ?? {},
      attachedParticles: new Set(),
      worldMatrix: Float32Array.from(this.tempMatrix),
      invWorldMatrix: Float32Array.from(this.tempInvMatrix),
      worldScratch,
      localScratch: new Float32Array(rest.length),
      config,
      assetPhysics: asset.physics,
      lastDeformable: cloneDeformableData(def),
      sequence: currentSequence,
      wroteInitialPose: false,
    };
    this.records.set(entity as number, record);
    return true;
  }

  writeback(world: World, paused: boolean): void {
    if (paused || this.records.size === 0) return;
    for (const record of this.records.values()) {
      const soft = getNativeSoftBody(this.host.raw, record.body.handle);
      if (!soft) continue;
      if (record.wroteInitialPose && soft.isSleeping?.() === true) continue;
      const worldPositions = soft.particlePositions?.() as Float32Array | undefined;
      if (!worldPositions || worldPositions.length !== record.rest.length) continue;
      transformPoints(record.invWorldMatrix, worldPositions, record.localScratch);
      const current = readPoseRow(world, record.entity, record.kind);
      if (!current.ok) continue;
      const baseSeq =
        current.value.poseRevision === record.assetRevision
          ? Math.max(record.sequence, current.value.sequence)
          : record.sequence;
      const nextSeq = baseSeq + 1;
      record.sequence = nextSeq;
      record.wroteInitialPose = true;
      writePoseRow(
        world,
        record.entity,
        record.kind,
        record.localScratch,
        record.assetRevision,
        nextSeq,
      );
    }
  }

  private retire(record: DeformableRecord): void {
    this.records.delete(record.entity as number);
    this.host.removeSoftBody(record.body);
  }

  dispose(): void {
    for (const record of Array.from(this.records.values())) this.retire(record);
    this.records.clear();
  }

  // ── Entity-keyed interaction operations ──

  private requireRecord(entity: number): Result<DeformableRecord, ManagedPhysicsFailure> {
    const record = this.records.get(entity);
    if (!record) return err(new ManagedPhysicsError('managed-body-missing', { entity }));
    return ok(record);
  }

  getParticles(entity: number): SoftBodyParticlesResult {
    const rec = this.requireRecord(entity);
    if (!rec.ok) return rec;
    return this.host.getSoftBodyParticles(rec.value.body);
  }

  pickParticles(
    entity: number,
    query: SoftBodyPickQuery,
  ): Result<readonly SoftBodyParticleHit[], ManagedPhysicsFailure> {
    const rec = this.requireRecord(entity);
    if (!rec.ok) return rec;
    if (!query || !finitePhysicsVector(query.origin, 3) || !(query.radius > 0)) {
      return err(
        new ManagedPhysicsError('managed-joint-invalid', {
          index: -1,
          reason: 'valid pick origin and positive radius required',
        }),
      );
    }
    const soft = getNativeSoftBody(this.host.raw, rec.value.body.handle);
    if (!soft) return err(new ManagedPhysicsError('managed-body-missing', { entity }));
    const positions = soft.particlePositions?.() as Float32Array | undefined;
    if (!positions) return ok([]);
    const count = Math.floor(positions.length / 3);
    const excludePinned = query.excludePinned === true;
    if (query.direction !== undefined) {
      if (!finitePhysicsVector(query.direction, 3)) {
        return err(
          new ManagedPhysicsError('managed-joint-invalid', {
            index: -1,
            reason: 'finite pick ray direction required',
          }),
        );
      }
      const depthWindow =
        query.depthWindow !== undefined &&
        Number.isFinite(query.depthWindow) &&
        query.depthWindow >= 0
          ? query.depthWindow
          : query.radius;
      return ok(
        pickByRay(
          positions,
          count,
          soft,
          query.origin,
          query.direction,
          query.radius,
          depthWindow,
          excludePinned,
        ),
      );
    }
    return ok(pickBySphere(positions, count, soft, query.origin, query.radius, excludePinned));
  }

  setKinematicTargets(entity: number, desc: SoftBodyKinematicTargetsInput): SoftBodyVoidResult {
    const rec = this.requireRecord(entity);
    if (!rec.ok) return rec;
    return this.host.setSoftBodyKinematicTargets({ ...desc, body: rec.value.body });
  }

  clearKinematicTargets(
    entity: number,
    desc?: SoftBodyClearKinematicTargetsInput,
  ): SoftBodyVoidResult {
    const rec = this.requireRecord(entity);
    if (!rec.ok) return rec;
    return this.host.clearSoftBodyKinematicTargets({ ...(desc ?? {}), body: rec.value.body });
  }

  applyImpulse(entity: number, desc: SoftBodyImpulseInput): SoftBodyVoidResult {
    const rec = this.requireRecord(entity);
    if (!rec.ok) return rec;
    return this.host.applySoftBodyImpulse({ ...desc, body: rec.value.body });
  }

  applyParticleImpulses(entity: number, desc: SoftBodyParticleImpulsesInput): SoftBodyVoidResult {
    const rec = this.requireRecord(entity);
    if (!rec.ok) return rec;
    return this.host.applySoftBodyParticleImpulses({ ...desc, body: rec.value.body });
  }

  attachAnchor(
    entity: number,
    anchor: string | readonly number[],
    rigidBodyEntity: number,
  ): SoftBodyVoidResult {
    const rec = this.requireRecord(entity);
    if (!rec.ok) return rec;
    const indices = typeof anchor === 'string' ? rec.value.anchors[anchor] : anchor;
    if (!indices || indices.length === 0) {
      return err(
        new ManagedPhysicsError('managed-joint-invalid', {
          index: -1,
          reason:
            typeof anchor === 'string'
              ? `unknown deformable anchor group "${anchor}"`
              : 'non-empty anchor particle indices required',
        }),
      );
    }
    for (const idx of indices) {
      const res = this.host.attachSoftBodyParticle(rec.value.body, idx, rigidBodyEntity);
      if (!res.ok) return res;
      rec.value.attachedParticles.add(idx);
    }
    return ok(undefined);
  }

  detachAnchor(entity: number, anchor?: string | readonly number[]): SoftBodyVoidResult {
    const rec = this.requireRecord(entity);
    if (!rec.ok) return rec;
    const indices =
      anchor === undefined
        ? Array.from(rec.value.attachedParticles)
        : typeof anchor === 'string'
          ? rec.value.anchors[anchor]
          : anchor;
    if (!indices) {
      return err(
        new ManagedPhysicsError('managed-joint-invalid', {
          index: -1,
          reason: `unknown deformable anchor group "${String(anchor)}"`,
        }),
      );
    }
    for (const idx of indices) {
      const res = this.host.detachSoftBodyParticle(rec.value.body, idx);
      if (!res.ok) return res;
      rec.value.attachedParticles.delete(idx);
    }
    return ok(undefined);
  }

  resetToRest(entity: number): SoftBodyVoidResult {
    const rec = this.requireRecord(entity);
    if (!rec.ok) return rec;
    const soft = getNativeSoftBody(this.host.raw, rec.value.body.handle);
    if (!soft) return err(new ManagedPhysicsError('managed-body-missing', { entity }));
    transformPoints(rec.value.worldMatrix, rec.value.rest, rec.value.worldScratch);
    const p = rec.value.worldScratch;
    for (let i = 0; i < rec.value.nodeCount; i += 1) {
      soft.setParticlePosition?.(i, {
        x: p[i * 3] ?? 0,
        y: p[i * 3 + 1] ?? 0,
        z: p[i * 3 + 2] ?? 0,
      });
      soft.setParticleVelocity?.(i, { x: 0, y: 0, z: 0 });
    }
    soft.resetPlasticity?.();
    soft.wakeUp?.();
    rec.value.wroteInitialPose = false;
    return ok(undefined);
  }

  resetPlasticity(entity: number): SoftBodyVoidResult {
    const rec = this.requireRecord(entity);
    if (!rec.ok) return rec;
    return this.host.resetSoftBodyPlasticity(rec.value.body);
  }
}
