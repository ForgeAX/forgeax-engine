import { runtimeAssets } from '@forgeax/engine-assets-runtime/internal';
import type { Component, EntityHandle, World } from '@forgeax/engine-ecs';
import { worldRead } from '@forgeax/engine-ecs/world-read';
import { mat4 } from '@forgeax/engine-math';
import {
  Deformable,
  type DeformableData,
  type DeformableError,
  type DeformableStatus,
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
  Wind,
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
import {
  getNativeSoftBody,
  type NativeSoftBody,
  setSoftBodyOwner,
} from './soft-body-operations.js';

type NativeRigidBody = ReturnType<NativeSoftBody['rootBody']>;
type NativeCollider = NonNullable<ReturnType<NativeSoftBody['meshCollider']>>;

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
  readonly oriented: boolean;
  readonly surfaceRadius: number | undefined;
  readonly contactSkin: number | undefined;
  readonly additionalIterations: number | undefined;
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
  /** World-space particle positions and velocities as last read from the solver. */
  readonly worldPositions: Float32Array;
  readonly worldVelocities: Float32Array;
  config: ResolvedConfig;
  assetPhysics: ClothPhysics | FleshPhysics | undefined;
  lastDeformable: DeformableData;
  sequence: number;
  wroteInitialPose: boolean;
  /** Requested by `teleportDeformable`; consumed by the next sync. */
  pendingTeleport: 'keep' | 'reset' | undefined;
  /** Running count of calm steps toward the settle rule. */
  calmSteps: number;
}

function cloneDeformableData(d: DeformableData): DeformableData {
  return {
    enabled: d.enabled,
    useAssetPins: d.useAssetPins,
    gravityScale: d.gravityScale,
    volumeFactor: d.volumeFactor,
    stiffnessScale: d.stiffnessScale,
    dampingScale: d.dampingScale,
    windScale: d.windScale,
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
    a.windScale === b.windScale &&
    a.collisionGroups === b.collisionGroups &&
    a.solverGroups === b.solverGroups
  );
}

const ZERO_VECTOR = { x: 0, y: 0, z: 0 };
/** kg/m^3 at sea level. */
const AIR_DENSITY = 1.225;
// Flat-plate values: normal-flow drag near 1.2, and lift that keeps a sheet at a small angle
// to the flow loaded, which is what lets a flag stream instead of hanging.
const WIND_DRAG = 1.2;
const WIND_LIFT = 0.6;
/** Side gust amplitude as a fraction of wind speed in steady wind. */
const WIND_FLUTTER = 0.12;
/** Below this air speed a sleeping cloth is left asleep. */
const WIND_WAKE_SPEED = 0.05;
/** Below this node speed (m/s) still-air drag is skipped. */
const STILL_AIR_MIN_SPEED = 0.2;
/**
 * A cloth is put to sleep when its root-mean-square node speed stays below this (m/s). The
 * solver's own rule reads the single fastest node, and a crumpled sheet keeps twitching a few
 * nodes for good; the mean is what the eye reads as at rest.
 */
const SETTLE_SPEED = 0.15;
/** Calm steps (net of three lost per busy step) before a cloth is put to sleep. */
const SETTLE_STEPS = 45;
/** The nominal fixed step: gust phase advance and impulse duration per physics sync. */
const WIND_STEP_SECONDS = 1 / 60;
/** A jump this far in one step is a teleport, not motion (180 m/s at 60 Hz). */
const TELEPORT_DISTANCE = 3;
/** cos 60 degrees: a larger turn in one step is a teleport. */
const TELEPORT_COS = 0.5;

function isDiscontinuity(from: ArrayLike<number>, to: ArrayLike<number>): boolean {
  const dx = (to[12] as number) - (from[12] as number);
  const dy = (to[13] as number) - (from[13] as number);
  const dz = (to[14] as number) - (from[14] as number);
  if (dx * dx + dy * dy + dz * dz > TELEPORT_DISTANCE * TELEPORT_DISTANCE) return true;
  // Rotation angle from the trace of R_from^T R_to, with scale divided out per axis.
  let trace = 0;
  for (let c = 0; c < 3; c += 1) {
    const o = c * 4;
    const ax = from[o] as number;
    const ay = from[o + 1] as number;
    const az = from[o + 2] as number;
    const bx = to[o] as number;
    const by = to[o + 1] as number;
    const bz = to[o + 2] as number;
    const scale = Math.hypot(ax, ay, az) * Math.hypot(bx, by, bz);
    trace += scale > 0 ? (ax * bx + ay * by + az * bz) / scale : 1;
  }
  return (trace - 1) / 2 < TELEPORT_COS;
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

/**
 * The diagonals of a quad-built triangle mesh: an edge that is clearly the longest side of every
 * triangle it belongs to. Woven fabric resists stretch along its threads and shears easily, so
 * these edges get a softer spring; a mesh of near-equilateral triangles has none.
 */
function deriveWeaveEdges(
  indices: Uint32Array,
  rest: Float32Array,
): { edges: Uint32Array; shearCount: number } | undefined {
  const n = rest.length / 3;
  const verdict = new Map<number, boolean>();
  const length = (a: number, b: number) =>
    Math.hypot(
      (rest[a * 3] as number) - (rest[b * 3] as number),
      (rest[a * 3 + 1] as number) - (rest[b * 3 + 1] as number),
      (rest[a * 3 + 2] as number) - (rest[b * 3 + 2] as number),
    );
  for (let k = 0; k + 2 < indices.length; k += 3) {
    const tri = [indices[k] as number, indices[k + 1] as number, indices[k + 2] as number];
    const lengths = [0, 1, 2].map((e) => length(tri[e] as number, tri[(e + 1) % 3] as number));
    const longest = lengths.indexOf(Math.max(...lengths));
    for (let e = 0; e < 3; e += 1) {
      const a = tri[e] as number;
      const b = tri[(e + 1) % 3] as number;
      const key = a < b ? a * n + b : b * n + a;
      const others = Math.max(lengths[(e + 1) % 3] as number, lengths[(e + 2) % 3] as number);
      const diagonal = e === longest && (lengths[e] as number) > others * SHEAR_EDGE_RATIO;
      verdict.set(key, (verdict.get(key) ?? true) && diagonal);
    }
  }
  const threads: number[] = [];
  const shear: number[] = [];
  for (const [key, diagonal] of verdict)
    (diagonal ? shear : threads).push(Math.floor(key / n), key % n);
  if (shear.length === 0) return undefined;
  return { edges: Uint32Array.from([...threads, ...shear]), shearCount: shear.length / 2 };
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

/** The first per-instance field the solver cannot use, if any. */
function invalidInstanceField(
  def: DeformableData,
): Extract<DeformableError, { code: 'deformable-instance-invalid' }>['field'] | undefined {
  if (!Number.isFinite(def.gravityScale)) return 'gravityScale';
  if (!(Number.isFinite(def.volumeFactor) && def.volumeFactor > 0)) return 'volumeFactor';
  if (!(Number.isFinite(def.stiffnessScale) && def.stiffnessScale > 0)) return 'stiffnessScale';
  if (!(Number.isFinite(def.dampingScale) && def.dampingScale >= 0)) return 'dampingScale';
  if (!(Number.isFinite(def.windScale) && def.windScale >= 0)) return 'windScale';
  return undefined;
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

/** World-space size of a cloth control mesh; the inputs that make its defaults resolution-independent. */
interface ClothMetrics {
  /** Total triangle area in m². */
  readonly area: number;
  /** Mean triangle edge length in m. */
  readonly edge: number;
  readonly nodeCount: number;
}

function measureCloth(
  rest: ArrayLike<number>,
  triangles: ArrayLike<number>,
  m: Float32Array,
): ClothMetrics {
  let area = 0;
  let edges = 0;
  const p = [0, 0, 0, 0, 0, 0, 0, 0, 0];
  for (let t = 0; t + 2 < triangles.length; t += 3) {
    for (let c = 0; c < 3; c++) {
      const o = Number(triangles[t + c]) * 3;
      const x = Number(rest[o]);
      const y = Number(rest[o + 1]);
      const z = Number(rest[o + 2]);
      p[c * 3] = Number(m[0]) * x + Number(m[4]) * y + Number(m[8]) * z;
      p[c * 3 + 1] = Number(m[1]) * x + Number(m[5]) * y + Number(m[9]) * z;
      p[c * 3 + 2] = Number(m[2]) * x + Number(m[6]) * y + Number(m[10]) * z;
    }
    const ax = (p[3] as number) - (p[0] as number);
    const ay = (p[4] as number) - (p[1] as number);
    const az = (p[5] as number) - (p[2] as number);
    const bx = (p[6] as number) - (p[0] as number);
    const by = (p[7] as number) - (p[1] as number);
    const bz = (p[8] as number) - (p[2] as number);
    area += 0.5 * Math.hypot(ay * bz - az * by, az * bx - ax * bz, ax * by - ay * bx);
    edges +=
      Math.hypot(ax, ay, az) + Math.hypot(bx, by, bz) + Math.hypot(bx - ax, by - ay, bz - az);
  }
  const triangleCount = Math.floor(triangles.length / 3);
  return {
    area,
    edge: triangleCount > 0 ? edges / (triangleCount * 3) : 0,
    nodeCount: rest.length / 3,
  };
}

/**
 * Fabric presets. `stretchSpeed` and `bendSpeed` are in m·Hz: the per-node spring frequency is
 * the speed divided by the mean edge length, which keeps hang length, settling time and load
 * bearing the same when the control mesh is refined (calibrated at 17x9, 33x17 and 65x33 nodes).
 */
const CLOTH_PRESETS: Readonly<
  Record<
    NonNullable<ClothPhysics['preset']>,
    {
      readonly arealDensity: number;
      readonly stretchSpeed: number;
      readonly dampingRatio: number;
      readonly bendSpeed: number;
      readonly linearDamping: number;
      readonly friction: number;
      readonly tensionOnly: boolean;
    }
  >
> = {
  silk: {
    arealDensity: 0.08,
    stretchSpeed: 9,
    dampingRatio: 0.3,
    bendSpeed: 0,
    linearDamping: 0.45,
    friction: 0.25,
    tensionOnly: false,
  },
  cotton: {
    arealDensity: 0.3,
    stretchSpeed: 9,
    dampingRatio: 0.4,
    bendSpeed: 0,
    linearDamping: 0.25,
    friction: 0.4,
    tensionOnly: false,
  },
  denim: {
    arealDensity: 0.45,
    stretchSpeed: 14,
    dampingRatio: 0.5,
    bendSpeed: 1,
    linearDamping: 0.25,
    friction: 0.5,
    tensionOnly: false,
  },
  leather: {
    arealDensity: 0.9,
    stretchSpeed: 18,
    dampingRatio: 0.6,
    bendSpeed: 2.5,
    linearDamping: 0.2,
    friction: 0.6,
    tensionOnly: false,
  },
  rubber: {
    arealDensity: 1.2,
    stretchSpeed: 5,
    dampingRatio: 0.25,
    bendSpeed: 1,
    linearDamping: 0.1,
    friction: 0.9,
    tensionOnly: false,
  },
};

const MIN_CLOTH_EDGE = 1e-4;
/** An edge this much longer than its triangle's other sides is a quad diagonal. */
const SHEAR_EDGE_RATIO = 1.2;
/** Shear spring frequency as a fraction of the thread (stretch) spring's. */
const SHEAR_SOFTNESS = 0.3;

function clothSpringSets(
  asset: ClothAsset | undefined,
  topology: Uint32Array,
  rest: Float32Array,
  config: ResolvedConfig,
): {
  edges?: Uint32Array;
  bendEdges?: Uint32Array;
  softEdgeCount?: number;
  softEdgeSoftness?: { naturalFrequency: number; dampingRatio: number };
} {
  if (!asset) return {};
  const edges = asset.edges && asset.edges.length >= 2 ? Uint32Array.from(asset.edges) : undefined;
  // Bend springs join the far corners of neighbouring triangles; without a bend material they
  // would only act as stiff in-plane struts. A tension-only cloth keeps them.
  const bendEdges =
    asset.bendEdges && asset.bendEdges.length >= 2
      ? Uint32Array.from(asset.bendEdges)
      : config.material.bendSoftness !== undefined || config.tensionOnly
        ? deriveTrimeshBendEdges(topology)
        : undefined;
  const weave = !edges && !config.tensionOnly ? deriveWeaveEdges(topology, rest) : undefined;
  if (weave)
    return {
      edges: weave.edges,
      ...(bendEdges ? { bendEdges } : {}),
      softEdgeCount: weave.shearCount,
      softEdgeSoftness: {
        naturalFrequency: config.naturalFrequency * SHEAR_SOFTNESS,
        dampingRatio: config.dampingRatio,
      },
    };
  return {
    ...(edges ? { edges } : {}),
    ...(bendEdges ? { bendEdges } : {}),
  };
}

function clothSurfaceOverrides(config: ResolvedConfig): {
  oriented?: false;
  surfaceRadius?: number;
  contactSkin?: number;
  additionalIterations?: number;
} {
  return {
    ...(config.oriented === false ? { oriented: false } : {}),
    ...(config.surfaceRadius !== undefined ? { surfaceRadius: config.surfaceRadius } : {}),
    ...(config.contactSkin !== undefined ? { contactSkin: config.contactSkin } : {}),
    ...(config.additionalIterations !== undefined
      ? { additionalIterations: config.additionalIterations }
      : {}),
  };
}

function resolveClothConfig(
  physics: ClothPhysics | undefined,
  inst: DeformableData,
  metrics: ClothMetrics,
): ResolvedConfig {
  const stiffness = validPositiveScale(inst.stiffnessScale, 1);
  const damping = validNonNegativeScale(inst.dampingScale, 1);
  const gravity = Number.isFinite(inst.gravityScale) ? inst.gravityScale : 1;
  const preset = CLOTH_PRESETS[physics?.preset ?? 'cotton'];
  const edge = Math.max(metrics.edge, MIN_CLOTH_EDGE);
  const baseStretch = physics?.stretch ?? {
    naturalFrequency: preset.stretchSpeed / edge,
    dampingRatio: preset.dampingRatio,
  };
  const stretch = scaleSpring(baseStretch, stiffness, damping);
  const baseBend =
    physics?.bend ??
    (preset.bendSpeed > 0
      ? { naturalFrequency: preset.bendSpeed / edge, dampingRatio: preset.dampingRatio }
      : undefined);
  const bend = baseBend ? scaleSpring(baseBend, stiffness, damping) : undefined;
  const particleMass =
    physics?.particleMass ??
    Math.max(
      ((physics?.arealDensity ?? preset.arealDensity) * metrics.area) /
        Math.max(metrics.nodeCount, 1),
      1e-6,
    );
  const particleRadius = physics?.particleRadius ?? 0.015;
  const linearDamping = (physics?.linearDamping ?? preset.linearDamping) * damping;
  const friction = physics?.friction ?? preset.friction;
  const restitution = physics?.restitution ?? 0.02;
  const selfContacts = physics?.selfContacts ?? false;
  const tensionOnly = physics?.tensionOnly ?? preset.tensionOnly;
  const oriented = physics?.oriented !== false;
  const surfaceRadius = physics?.surfaceRadius;
  const contactSkin = physics?.contactSkin;
  const additionalIterations = physics?.additionalIterations;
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
    oriented,
    surfaceRadius,
    contactSkin,
    additionalIterations,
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
    oriented,
    surfaceRadius,
    contactSkin,
    additionalIterations,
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
    oriented: true,
    surfaceRadius: undefined,
    contactSkin: undefined,
    additionalIterations: undefined,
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
  return invertWorldMatrix(out, invOut);
}

/** Inverse of a finite, non-collapsed world matrix; false when it has none. */
function invertWorldMatrix(out: Float32Array, invOut: Float32Array): boolean {
  for (let i = 0; i < 16; i += 1) if (!Number.isFinite(out[i])) return false;
  // A collapsed axis (zero scale) has no inverse to bring simulated particles back to local space.
  const det =
    (out[0] as number) *
      ((out[5] as number) * (out[10] as number) - (out[6] as number) * (out[9] as number)) -
    (out[4] as number) *
      ((out[1] as number) * (out[10] as number) - (out[2] as number) * (out[9] as number)) +
    (out[8] as number) *
      ((out[1] as number) * (out[6] as number) - (out[2] as number) * (out[5] as number));
  if (!(Math.abs(det) > 1e-12)) return false;
  const inverted = mat4.invert(
    invOut as unknown as Parameters<typeof mat4.invert>[0],
    out as never,
  );
  return inverted !== null;
}

function pickBySphere(
  positions: Float32Array,
  count: number,
  soft: { isParticlePinned(i: number): boolean },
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
    if (excludePinned && soft.isParticlePinned(i)) continue;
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
  soft: { isParticlePinned(i: number): boolean },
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
    if (excludePinned && soft.isParticlePinned(i)) continue;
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

/** Angular rates (rad/s) of the four waves of the gust field, in the solver's order. */
const GUST_RATES = [2.1, 5.3, 7.9, 13.1];

export class DeformableManager {
  private readonly host: DeformableBackendHost;
  private readonly records = new Map<number, DeformableRecord>();
  private readonly failures = new Map<number, DeformableError>();
  private readonly tempMatrix = new Float32Array(16);
  private readonly tempInvMatrix = new Float32Array(16);
  /** Bodies found resting on a cloth while it is put to sleep; empty between uses. */
  private readonly loadScratch: NativeRigidBody[] = [];

  constructor(host: DeformableBackendHost) {
    this.host = host;
  }

  has(entity: number): boolean {
    return this.records.has(entity);
  }

  status(entity: number): DeformableStatus | undefined {
    const error = this.failures.get(entity);
    if (error !== undefined) return { state: 'failed', error };
    return this.records.has(entity) ? { state: 'simulating' } : undefined;
  }

  errors(): readonly DeformableError[] {
    return Array.from(this.failures.values());
  }

  private fail(error: DeformableError): false {
    this.failures.set(error.entity, error);
    return false;
  }

  private shouldScanKind(world: World, poseComp: Component): boolean {
    if (world.components.resolve(poseComp.name) === undefined) return false;
    if (this.records.size > 0) return true;
    const read = world[worldRead];
    return read === undefined || read.getComponentEpoch(poseComp) > 0;
  }

  sync(world: World, globalTransform: Component): void {
    const activeEntities = this.activeScratch;
    if (activeEntities.size > 0) activeEntities.clear();
    if (this.failures.size > 0) this.failures.clear();
    if (this.shouldScanKind(world, Deformable)) {
      if (this.shouldScanKind(world, Cloth)) {
        this.syncKind(world, globalTransform, 'cloth', activeEntities);
      }
      if (this.shouldScanKind(world, Flesh)) {
        this.syncKind(world, globalTransform, 'flesh', activeEntities);
      }
    }
    if (this.records.size === 0) return;
    for (const [entityId, record] of this.records) {
      if (!activeEntities.has(entityId)) this.retire(record);
    }
    if (this.records.size > 0) this.applyWind(world);
  }

  private readonly activeScratch = new Set<number>();
  private windTime = 0;
  private carryScratch = new Float32Array(0);
  private readonly vector = { x: 0, y: 0, z: 0 };

  private syncKind(
    world: World,
    globalTransform: Component,
    kind: 'cloth' | 'flesh',
    activeEntities: Set<number>,
  ): void {
    const poseComp = kind === 'cloth' ? Cloth : Flesh;
    const otherComp = kind === 'cloth' ? Flesh : Cloth;
    const other = world.components.resolve(otherComp.name) !== undefined ? otherComp : undefined;
    const rigid = world.components.resolve(RigidBody.name) !== undefined ? RigidBody : undefined;
    const query = world.query({ with: [Deformable, poseComp, globalTransform] });
    if (!query.ok) return;
    for (const span of query.value.spans().unwrap()) {
      for (let row = 0; row < span.length; row += 1) {
        const entity = span.entities[row] as EntityHandle;
        const conflict = this.conflictOf(world, entity, other, rigid);
        // Steady state: nothing authored changed, so only the transform needs a look.
        const known = this.records.get(entity as number);
        const steady =
          known !== undefined &&
          known.kind === kind &&
          conflict === undefined &&
          this.unchanged(world, entity, known, poseComp) &&
          this.followTransform(world, entity, globalTransform, known);
        if (steady || this.syncChanged(world, entity, globalTransform, kind, conflict))
          activeEntities.add(entity as number);
      }
    }
  }

  /** The exclusive combination an entity is in: Cloth with Flesh, or a RigidBody with either. */
  private conflictOf(
    world: World,
    entity: EntityHandle,
    other: Component | undefined,
    rigid: Component | undefined,
  ): 'Cloth+Flesh' | 'RigidBody' | undefined {
    if (other && world.hasComponent(entity, other)) return 'Cloth+Flesh';
    if (rigid && world.hasComponent(entity, rigid)) return 'RigidBody';
    return undefined;
  }

  /** Full path for a new or edited row. Returns whether the entity has a live body afterwards. */
  private syncChanged(
    world: World,
    entity: EntityHandle,
    globalTransform: Component,
    kind: 'cloth' | 'flesh',
    conflict: 'Cloth+Flesh' | 'RigidBody' | undefined,
  ): boolean {
    const def = world.get(entity, Deformable);
    if (!def.ok || !def.value.enabled) return false;
    if (conflict !== undefined)
      return this.fail({ code: 'deformable-conflict', entity: entity as number, with: conflict });
    const field = invalidInstanceField(def.value);
    if (field !== undefined)
      return this.fail({ code: 'deformable-instance-invalid', entity: entity as number, field });
    return this.reconcileEntity(world, entity, globalTransform, kind, def.value);
  }

  /** Whether the authored Deformable row, asset and asset revision are those of the record. */
  private unchanged(
    world: World,
    entity: EntityHandle,
    record: DeformableRecord,
    poseComp: Component,
  ): boolean {
    const read = world[worldRead];
    const last = record.lastDeformable;
    const component = Deformable as Component;
    if (
      read.getFieldValue(entity, component, 'enabled') !== 1 ||
      (read.getFieldValue(entity, component, 'useAssetPins') === 1) !== last.useAssetPins ||
      read.getFieldValue(entity, component, 'gravityScale') !== last.gravityScale ||
      read.getFieldValue(entity, component, 'volumeFactor') !== last.volumeFactor ||
      read.getFieldValue(entity, component, 'stiffnessScale') !== last.stiffnessScale ||
      read.getFieldValue(entity, component, 'dampingScale') !== last.dampingScale ||
      read.getFieldValue(entity, component, 'windScale') !== last.windScale ||
      read.getFieldValue(entity, component, 'collisionGroups') !== last.collisionGroups ||
      read.getFieldValue(entity, component, 'solverGroups') !== last.solverGroups ||
      read.getFieldValue(entity, poseComp, 'asset') !== record.assetHandle
    )
      return false;
    const assets = world.assets;
    if (!assets) return false;
    const revision = runtimeAssets(assets).version(record.assetHandle as never);
    return revision.ok && revision.value === record.assetRevision;
  }

  /**
   * Read the entity's world matrix and bring the body to it. Returns false, changing nothing,
   * when the matrix cannot be used, so the full path reports why.
   */
  private followTransform(
    world: World,
    entity: EntityHandle,
    globalTransform: Component,
    record: DeformableRecord,
  ): boolean {
    const m = this.tempMatrix;
    if (world[worldRead].copyArray(entity, globalTransform, 'world', m) !== 16) return false;
    if (record.pendingTeleport === undefined && sameMatrix16(record.worldMatrix, m)) return true;
    if (!invertWorldMatrix(m, this.tempInvMatrix)) return false;
    this.syncPinnedAnchors(record);
    return true;
  }

  private reconcileEntity(
    world: World,
    entity: EntityHandle,
    globalTransform: Component,
    kind: 'cloth' | 'flesh',
    def: DeformableData,
  ): boolean {
    const unavailable = () =>
      this.fail({ code: 'deformable-asset-unavailable', entity: entity as number, kind });
    const poseRow = readPoseRow(world, entity, kind);
    if (!poseRow.ok) return unavailable();
    const assetHandle = poseRow.value.asset;
    const assets = world.assets;
    if (!assets) return unavailable();
    const owner = runtimeAssets(assets);
    const revResult = owner.version(assetHandle);
    if (!revResult.ok) return unavailable();
    const assetRevision = revResult.value;
    if (!readWorldMatrix(world, entity, globalTransform, this.tempMatrix, this.tempInvMatrix))
      return this.fail({ code: 'deformable-transform-invalid', entity: entity as number });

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

    if (!assetRead?.ok || assetRead.value.kind !== kind) return unavailable();
    const asset = assetRead.value;
    const config =
      kind === 'cloth'
        ? resolveClothConfig(
            (asset as ClothAsset).physics,
            def,
            measureCloth(asset.rest, (asset as ClothAsset).triangles, this.tempMatrix),
          )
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
        ? resolveClothConfig(
            record.assetPhysics as ClothPhysics | undefined,
            def,
            measureCloth(record.rest, record.topology, this.tempMatrix),
          )
        : resolveFleshConfig(record.assetPhysics as FleshPhysics | undefined, def);
    if (record.config.structuralKey !== nextConfig.structuralKey) {
      const assetRead = world.assets?.read<'cloth' | 'flesh', ClothAsset | FleshAsset>(
        record.assetHandle as never,
      );
      if (!assetRead?.ok || assetRead.value.kind !== record.kind)
        return this.fail({
          code: 'deformable-asset-unavailable',
          entity: entity as number,
          kind: record.kind,
        });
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

  /**
   * Bring the body to the entity's current world matrix (in `tempMatrix`). Continuous motion
   * drags it by its pins so it keeps inertia. A requested teleport, a jump too large to be
   * motion, or a body with nothing pinned moves every particle rigidly instead.
   */
  private syncPinnedAnchors(record: DeformableRecord): void {
    const requested = record.pendingTeleport;
    record.pendingTeleport = undefined;
    const moved = !sameMatrix16(record.worldMatrix, this.tempMatrix);
    if (!moved && requested !== 'reset') return;
    const soft = getNativeSoftBody(this.host.raw, record.body.handle);
    const mode =
      requested ??
      (record.pinnedNodes.length === 0 || isDiscontinuity(record.worldMatrix, this.tempMatrix)
        ? 'keep'
        : undefined);
    // A cloth at rest that is carried rigidly is still at rest: leave it asleep.
    const asleep = soft?.isSleeping() === true;
    if (soft && mode === 'keep') this.carryParticles(record, soft);
    record.worldMatrix.set(this.tempMatrix);
    record.invWorldMatrix.set(this.tempInvMatrix);
    if (!soft) return;
    const m = record.worldMatrix;
    if (mode === 'reset') {
      for (let i = 0; i < record.nodeCount; i += 1) {
        soft.setParticlePosition(i, transformPoint(m, record.rest, i * 3));
        soft.setParticleVelocity(i, ZERO_VECTOR);
      }
      soft.resetPlasticity();
      record.wroteInitialPose = false;
    }
    for (const idx of record.pinnedNodes) {
      if (record.attachedParticles.has(idx)) continue;
      const target = transformPoint(m, record.rest, idx * 3);
      if (mode !== undefined) soft.setParticlePosition(idx, target);
      soft.setParticleKinematicTarget(idx, target);
    }
    // An ordinary move drags the pinned nodes, so the cloth must be awake to follow.
    if (mode !== 'keep' || !asleep) soft.wakeUp();
  }

  /** Move every particle and its velocity by the rigid change from the old matrix to `tempMatrix`. */
  private carryParticles(record: DeformableRecord, soft: NativeSoftBody): void {
    const positions = soft.particlePositions();
    const velocities = soft.particleVelocities();
    const n = record.nodeCount;
    if (positions.length !== n * 3 || velocities.length !== n * 3) return;
    if (this.carryScratch.length < n * 6) this.carryScratch = new Float32Array(n * 6);
    const tips = this.carryScratch.subarray(0, n * 3);
    const local = this.carryScratch.subarray(n * 3, n * 6);
    // Velocity is carried as the displacement of the point one second ahead.
    for (let i = 0; i < n * 3; i += 1)
      tips[i] = (positions[i] as number) + (velocities[i] as number);
    transformPoints(record.invWorldMatrix, tips, local);
    transformPoints(this.tempMatrix, local, tips);
    transformPoints(record.invWorldMatrix, positions, local);
    transformPoints(this.tempMatrix, local, record.worldScratch);
    const p = record.worldScratch;
    const v = this.vector;
    for (let i = 0; i < n; i += 1) {
      const o = i * 3;
      v.x = p[o] as number;
      v.y = p[o + 1] as number;
      v.z = p[o + 2] as number;
      soft.setParticlePosition(i, v);
      v.x = (tips[o] as number) - (p[o] as number);
      v.y = (tips[o + 1] as number) - (p[o + 1] as number);
      v.z = (tips[o + 2] as number) - (p[o + 2] as number);
      soft.setParticleVelocity(i, v);
    }
    record.wroteInitialPose = false;
  }

  teleport(entity: number, mode: 'keep' | 'reset'): SoftBodyVoidResult {
    const rec = this.requireRecord(entity);
    if (!rec.ok) return rec;
    rec.value.pendingTeleport = mode;
    return ok(undefined);
  }

  /** The air of the current step: wind, its speed, a side direction for gusts, and flutter. */
  private readonly air = { wx: 0, wy: 0, wz: 0, speed: 0, turbulence: 0, sx: 0, sz: 0, flutter: 0 };
  /** The solver's `SoftAirFlow` for the cloth being blown; rewritten per cloth. */
  private readonly airFlow = new Float32Array(20);

  /** Reads the World's `Wind` into `this.air` and advances the gust clock. */
  private readAir(world: World): void {
    const wind = world.hasResource(Wind) ? world.getResource<Wind>(Wind) : undefined;
    const wv = wind?.velocity;
    const valid = wv !== undefined && finitePhysicsVector(wv, 3);
    const air = this.air;
    air.wx = valid ? wv[0] : 0;
    air.wy = valid ? wv[1] : 0;
    air.wz = valid ? wv[2] : 0;
    air.speed = Math.hypot(air.wx, air.wy, air.wz);
    air.turbulence = Math.min(Math.max(wind?.turbulence ?? 0, 0), 1);
    this.windTime += WIND_STEP_SECONDS;
    // A horizontal direction across the wind, for side gusts (any direction if wind is vertical).
    air.sx = -air.wz;
    air.sz = air.wx;
    if (Math.hypot(air.sx, air.sz) < 1e-6 * Math.max(air.speed, 1)) {
      air.sx = air.wy;
      air.sz = 0;
    }
    air.flutter = WIND_FLUTTER + 0.5 * air.turbulence;
  }

  /**
   * Aerodynamic drag and lift on every cloth triangle from the World's `Wind`, applied as one
   * impulse per node for the coming step.
   */
  private applyWind(world: World): void {
    this.readAir(world);
    const speed = this.air.speed;
    for (const record of this.records.values()) {
      if (record.kind !== 'cloth') continue;
      // Without a Wind resource the air is still: the same model then acts as drag alone.
      const scale = record.lastDeformable.windScale;
      const soft = getNativeSoftBody(this.host.raw, record.body.handle);
      if (!soft) continue;
      const moving = scale > 0 && speed * scale > WIND_WAKE_SPEED;
      // Still air cannot move a cloth that is already at rest.
      if (!moving && soft.isSleeping()) continue;
      if (moving) record.calmSteps = 0;
      else {
        // Only the rest rule reads velocities here; the air forces are computed in the solver.
        const velocities = record.worldVelocities;
        if (!soft.copyParticleVelocities(velocities)) continue;
        if (!this.driftsInStillAir(record, soft, velocities)) continue;
      }
      if (!(scale > 0)) continue;
      this.writeAirFlow(record, scale);
      soft.applyAirImpulses(record.topology, this.airFlow);
      if (moving) soft.wakeUp();
    }
  }

  /**
   * Counts a cloth in still air towards rest and puts it to sleep once it has been calm long
   * enough. Returns whether it still moves fast enough for drag to matter this step.
   */
  private driftsInStillAir(
    record: DeformableRecord,
    soft: NativeSoftBody,
    velocities: ArrayLike<number>,
  ): boolean {
    const n = record.nodeCount;
    let fastest = 0;
    let total = 0;
    for (let i = 0; i < n * 3; i += 3) {
      const vx = velocities[i] as number;
      const vy = velocities[i + 1] as number;
      const vz = velocities[i + 2] as number;
      const square = vx * vx + vy * vy + vz * vz;
      total += square;
      fastest = Math.max(fastest, square);
    }
    record.calmSteps =
      total < SETTLE_SPEED * SETTLE_SPEED * n
        ? record.calmSteps + 1
        : Math.max(record.calmSteps - 3, 0);
    if (record.calmSteps >= SETTLE_STEPS) {
      if (this.sleepWithItsLoad(soft)) {
        record.calmSteps = 0;
        return false;
      }
      // Something on it still moves: stay awake and look again at the next step.
      record.calmSteps = SETTLE_STEPS - 1;
    }
    // Drag grows with the square of speed: below a slow drift it is nothing.
    return fastest >= STILL_AIR_MIN_SPEED * STILL_AIR_MIN_SPEED;
  }

  /**
   * Puts a calm cloth to sleep together with the bodies resting on it, or does nothing and
   * returns false while one of them still moves. A cloth asleep under an awake body no longer
   * holds it: the two must go to rest as one.
   */
  private sleepWithItsLoad(soft: NativeSoftBody): boolean {
    const root = soft.rootBody();
    const load = this.loadScratch;
    load.length = 0;
    let calm = true;
    for (let i = 0; i < soft.numMeshes(); i += 1) {
      const surface = soft.meshCollider(i);
      if (!surface) continue;
      this.host.raw.contactPairsWith(surface, (other: NativeCollider) => {
        const body = other.parent();
        if (!body || body.handle === root.handle || !body.isDynamic() || body.isSleeping()) return;
        const v = body.linvel();
        const w = body.angvel();
        if (
          v.x * v.x + v.y * v.y + v.z * v.z >= SETTLE_SPEED * SETTLE_SPEED ||
          w.x * w.x + w.y * w.y + w.z * w.z >= SETTLE_SPEED * SETTLE_SPEED
        )
          calm = false;
        else load.push(body);
      });
    }
    if (calm) {
      for (const body of load) body.sleep();
      root.sleep();
    }
    load.length = 0;
    return calm;
  }

  /**
   * Fills `this.airFlow` (the solver's `SoftAirFlow`, in its field order) for one cloth. The
   * solver sums drag and lift over the triangles and applies one impulse per free node; nothing
   * persists there, so nothing is retired.
   */
  private writeAirFlow(record: DeformableRecord, scale: number): void {
    const { wx, wy, wz, speed, turbulence, sx, sz, flutter } = this.air;
    const flow = this.airFlow;
    const t = this.windTime;
    const inverse = speed > 0 ? 1 / speed : 0;
    flow[0] = wx * scale;
    flow[1] = wy * scale;
    flow[2] = wz * scale;
    flow[3] = wx * inverse;
    flow[4] = wy * inverse;
    flow[5] = wz * inverse;
    flow[6] = sx * scale;
    flow[7] = 0;
    flow[8] = sz * scale;
    flow[9] = turbulence;
    flow[10] = flutter;
    // Wrapped here in double precision: a long-running clock would lose phase in single.
    for (let k = 0; k < 4; k += 1) flow[11 + k] = ((GUST_RATES[k] as number) * t) % (2 * Math.PI);
    flow[15] = (0.5 * AIR_DENSITY) / 3;
    flow[16] = WIND_DRAG - WIND_LIFT;
    flow[17] = WIND_LIFT;
    // Explicit drag must not reverse the motion it opposes: a node is shared by about six
    // triangles, so each may remove at most a twelfth of the relative speed per step.
    flow[18] = record.config.particleMass / (WIND_STEP_SECONDS * 12);
    flow[19] = WIND_STEP_SECONDS;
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

    const clothAsset = kind === 'cloth' ? (asset as ClothAsset) : undefined;
    const created =
      kind === 'cloth'
        ? this.host.createTrimeshSoftBody({
            vertices: worldScratch,
            indices: topology,
            ...clothSurfaceOverrides(config),
            ...clothSpringSets(clothAsset, topology, rest, config),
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
    if (!created.ok)
      return this.fail({
        code: 'deformable-create-failed',
        entity: entity as number,
        reason: created.error.message,
      });
    setSoftBodyOwner(this.host.raw, created.value.handle, entity as number);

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
      worldPositions: new Float32Array(rest.length),
      worldVelocities: new Float32Array(rest.length),
      config,
      assetPhysics: asset.physics,
      lastDeformable: cloneDeformableData(def),
      sequence: currentSequence,
      wroteInitialPose: false,
      pendingTeleport: undefined,
      calmSteps: 0,
    };
    this.records.set(entity as number, record);
    return true;
  }

  writeback(world: World, paused: boolean): void {
    if (paused || this.records.size === 0) return;
    for (const record of this.records.values()) {
      const soft = getNativeSoftBody(this.host.raw, record.body.handle);
      if (!soft) continue;
      if (record.wroteInitialPose && soft.isSleeping() === true) continue;
      const worldPositions = record.worldPositions;
      if (!soft.copyParticlePositions(worldPositions)) continue;
      transformPoints(record.invWorldMatrix, worldPositions, record.localScratch);
      // Only two scalars are needed; reading the whole row would copy its positions.
      const poseComp = (record.kind === 'cloth' ? Cloth : Flesh) as Component;
      const read = world[worldRead];
      const currentSequence = read.getFieldValue(record.entity, poseComp, 'sequence');
      if (currentSequence === undefined) continue;
      const baseSeq =
        read.getFieldValue(record.entity, poseComp, 'poseRevision') === record.assetRevision
          ? Math.max(record.sequence, currentSequence)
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
    const positions = soft.particlePositions() as Float32Array | undefined;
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

  setMaterial(entity: number, material: SoftBodyMaterialDesc): SoftBodyVoidResult {
    const rec = this.requireRecord(entity);
    if (!rec.ok) return rec;
    const res = this.host.setSoftBodyMaterial(rec.value.body, material);
    if (!res.ok) return res;
    const merged: SoftBodyMaterialDesc = {
      ...rec.value.config.material,
      ...material,
    };
    rec.value.config = {
      ...rec.value.config,
      material: merged,
      materialKey: JSON.stringify(merged),
      naturalFrequency: merged.edgeSoftness?.naturalFrequency ?? rec.value.config.naturalFrequency,
      dampingRatio: merged.edgeSoftness?.dampingRatio ?? rec.value.config.dampingRatio,
    };
    return res;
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
      soft.setParticlePosition(i, {
        x: p[i * 3] ?? 0,
        y: p[i * 3 + 1] ?? 0,
        z: p[i * 3 + 2] ?? 0,
      });
      soft.setParticleVelocity(i, { x: 0, y: 0, z: 0 });
    }
    soft.resetPlasticity();
    soft.wakeUp();
    rec.value.wroteInitialPose = false;
    return ok(undefined);
  }

  resetPlasticity(entity: number): SoftBodyVoidResult {
    const rec = this.requireRecord(entity);
    if (!rec.ok) return rec;
    return this.host.resetSoftBodyPlasticity(rec.value.body);
  }
}
