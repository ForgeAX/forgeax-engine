// ECS `Joint` -> native constraint reconciliation. Each enabled Joint owns one managed joint.
// A change to its drive retargets the motor in place; any other change, or a rebuilt body,
// rebuilds the constraint. Reads are allocation-free while nothing changes.
// Backends own one manager each and pass 3D poses directly.

import {
  type Component,
  ENTITY_NULL_RAW,
  type EntityHandle,
  type World,
} from '@forgeax/engine-ecs';
import { worldRead } from '@forgeax/engine-ecs/world-read';
import type { Result } from '@forgeax/engine-types';
import type { PhysicsQuaternion, PhysicsVector } from './derived-physics.js';
import {
  Joint,
  JointDriveValue,
  type JointError,
  JointKindValue,
  type JointStatus,
} from './joint.js';
import type {
  JointDrive,
  ManagedJointBinding,
  ManagedJointInput,
  ManagedPhysicsFailure,
} from './managed-joints.js';

export interface JointBodyPose {
  /** Changes whenever the native body is rebuilt. */
  readonly handle: number;
  readonly position: { readonly x: number; readonly y: number; readonly z: number };
  readonly rotation: {
    readonly x: number;
    readonly y: number;
    readonly z: number;
    readonly w: number;
  };
}

export interface JointBackendHost {
  createManagedJoints(
    inputs: readonly ManagedJointInput[],
  ): Result<ManagedJointBinding, ManagedPhysicsFailure>;
  jointBodyPose(entity: number): JointBodyPose | undefined;
}

type JointQuery = Extract<ReturnType<World['query']>, { ok: true }>['value'];

const STRUCT = 21;
const DRIVE = 5;

/** Fields that default to zero, in signature order: slots 15 to 20, then the five drive slots. */
const ZERO_DEFAULT_FIELDS = [
  'limited',
  'limitMin',
  'limitMax',
  'length',
  'stiffness',
  'damping',
  'drive',
  'driveTarget',
  'driveStiffness',
  'driveDamping',
  'driveMaxForce',
] as const;

function sameRange(a: Float64Array, b: Float64Array, from: number, to: number): boolean {
  for (let i = from; i < to; i++) if (!Object.is(a[i], b[i])) return false;
  return true;
}

interface JointRecord {
  readonly binding: ManagedJointBinding;
  readonly signature: Float64Array;
}

type V3 = [number, number, number];

function rotate(q: JointBodyPose['rotation'], v: V3, out: V3): V3 {
  const { x, y, z, w } = q;
  const tx = 2 * (y * v[2] - z * v[1]);
  const ty = 2 * (z * v[0] - x * v[2]);
  const tz = 2 * (x * v[1] - y * v[0]);
  out[0] = v[0] + w * tx + (y * tz - z * ty);
  out[1] = v[1] + w * ty + (z * tx - x * tz);
  out[2] = v[2] + w * tz + (x * ty - y * tx);
  return out;
}

const conjugate = (q: JointBodyPose['rotation']) => ({ x: -q.x, y: -q.y, z: -q.z, w: q.w });

export class JointManager {
  private readonly records = new Map<number, JointRecord>();
  private readonly failures = new Map<number, JointError>();
  private readonly pending = new Set<number>();
  private readonly seen = new Set<number>();
  private readonly scratch = new Float64Array(STRUCT + DRIVE);
  private readonly vector = new Float32Array(3);

  private queryWorld: World | undefined;
  private query: JointQuery | undefined;

  constructor(private readonly host: JointBackendHost) {}

  status(entity: number): JointStatus | undefined {
    const error = this.failures.get(entity);
    if (error !== undefined) return { state: 'failed', error };
    if (this.pending.has(entity)) return { state: 'pending' };
    return this.records.has(entity) ? { state: 'active' } : undefined;
  }

  errors(): readonly JointError[] {
    return Array.from(this.failures.values());
  }

  get count(): number {
    return this.records.size;
  }

  sync(world: World): void {
    if (this.failures.size > 0) this.failures.clear();
    if (this.pending.size > 0) this.pending.clear();
    if (this.seen.size > 0) this.seen.clear();
    if (world.components.resolve(Joint.name) !== undefined) {
      const reader = world[worldRead];
      if (this.records.size > 0 || reader === undefined || reader.getComponentEpoch(Joint) > 0) {
        // The query is a live view: build it once per World instead of once per step.
        if (this.queryWorld !== world) {
          const built = world.query({ with: [Joint] });
          this.query = built.ok ? built.value : undefined;
          this.queryWorld = built.ok ? world : undefined;
        }
        const query = this.query;
        if (query !== undefined) {
          const spans = query.spans();
          if (spans.ok)
            for (const span of spans.value)
              for (let row = 0; row < span.length; row++)
                this.reconcile(world, span.entities[row] as EntityHandle);
        }
      }
    }
    if (this.records.size === 0) return;
    for (const [entity, record] of this.records) {
      if (this.seen.has(entity)) continue;
      record.binding.dispose();
      this.records.delete(entity);
    }
  }

  private read3(world: World, entity: EntityHandle, field: string, at: number): void {
    const s = this.scratch;
    if (world[worldRead].copyArray(entity, Joint as Component, field, this.vector) === 3) {
      s[at] = this.vector[0] as number;
      s[at + 1] = this.vector[1] as number;
      s[at + 2] = this.vector[2] as number;
    } else {
      s[at] = Number.NaN;
      s[at + 1] = Number.NaN;
      s[at + 2] = Number.NaN;
    }
  }

  private reconcile(world: World, entity: EntityHandle): void {
    const id = entity as number;
    if (world[worldRead].getFieldValue(entity, Joint as Component, 'enabled') !== 1) return;
    this.seen.add(id);
    this.readSignature(world, entity);
    const existing = this.records.get(id);
    if (existing !== undefined) {
      if (this.keep(existing, id)) return;
      existing.binding.dispose();
      this.records.delete(id);
    }
    this.create(id);
  }

  // The two ends of the joint being reconciled, read by `readSignature`.
  private bodyA = 0;
  private bodyB = 0;
  private poseA: JointBodyPose | undefined;
  private poseB: JointBodyPose | undefined;

  /** Reads the authored row and both bodies into the scratch signature and the end fields. */
  private readSignature(world: World, entity: EntityHandle): void {
    const read = world[worldRead];
    const get = (field: string) => read.getFieldValue(entity, Joint as Component, field);
    const s = this.scratch;
    const ownBody = get('body');
    const bodyA =
      ownBody === undefined || ownBody === ENTITY_NULL_RAW ? (entity as number) : ownBody;
    const bodyB = get('connectedTo') ?? ENTITY_NULL_RAW;
    const poseA = this.host.jointBodyPose(bodyA);
    const poseB = bodyB === ENTITY_NULL_RAW ? undefined : this.host.jointBodyPose(bodyB);
    this.bodyA = bodyA;
    this.bodyB = bodyB;
    this.poseA = poseA;
    this.poseB = poseB;
    // contactsEnabled shares the kind slot's integer space: it is folded into slot 0.
    s[0] = (get('kind') ?? -1) + 16 * (get('contactsEnabled') ?? 0);
    s[1] = bodyA;
    s[2] = bodyB;
    s[3] = poseA?.handle ?? -1;
    s[4] = poseB?.handle ?? -1;
    this.read3(world, entity, 'anchor', 5);
    this.read3(world, entity, 'axis', 8);
    s[11] = get('autoConnect') ?? 1;
    this.read3(world, entity, 'connectedAnchor', 12);
    for (let i = 0; i < ZERO_DEFAULT_FIELDS.length; i++)
      s[15 + i] = get(ZERO_DEFAULT_FIELDS[i] as string) ?? 0;
  }

  /**
   * Whether an existing joint still matches the scratch signature, retargeting its motor in
   * place when only the drive changed. False means it must be rebuilt.
   */
  private keep(existing: JointRecord, id: number): boolean {
    const s = this.scratch;
    if (!sameRange(existing.signature, s, 0, STRUCT)) return false;
    if (sameRange(existing.signature, s, STRUCT, STRUCT + DRIVE)) return true;
    const applied = existing.binding.setDrive?.(0, this.drive());
    if (applied?.ok === true) {
      existing.signature.set(s);
      return true;
    }
    if (applied !== undefined && applied.error.code === 'managed-physics-unavailable') {
      this.pending.add(id);
      return true;
    }
    // Not retargetable (kind without a motor, or invalid values): rebuild to report it.
    return false;
  }

  private create(id: number): void {
    const bodyA = this.bodyA;
    const bodyB = this.bodyB;
    const poseA = this.poseA;
    const poseB = this.poseB;
    if (poseA === undefined) {
      this.failures.set(id, { code: 'joint-body-missing', entity: id, end: 'body' });
      return;
    }
    if (poseB === undefined) {
      this.failures.set(id, { code: 'joint-body-missing', entity: id, end: 'connectedTo' });
      return;
    }
    if (bodyA === bodyB) {
      this.failures.set(id, { code: 'joint-same-body', entity: id });
      return;
    }
    const input = this.input(bodyA, bodyB, poseA, poseB);
    if (typeof input === 'string') {
      this.failures.set(id, { code: 'joint-invalid', entity: id, reason: input });
      return;
    }
    const created = this.host.createManagedJoints([input]);
    if (!created.ok) {
      if (created.error.code === 'managed-physics-unavailable') this.pending.add(id);
      else if (created.error.code === 'managed-joint-invalid')
        this.failures.set(id, {
          code: 'joint-invalid',
          entity: id,
          reason: created.error.detail.reason,
        });
      else
        this.failures.set(id, {
          code: 'joint-create-failed',
          entity: id,
          reason: created.error.message,
        });
      return;
    }
    this.records.set(id, { binding: created.value, signature: Float64Array.from(this.scratch) });
  }

  private drive(): JointDrive | undefined {
    const s = this.scratch;
    const mode = s[STRUCT];
    if (mode !== JointDriveValue.position && mode !== JointDriveValue.velocity) return undefined;
    const maxForce = s[STRUCT + 4] as number;
    return {
      mode: mode === JointDriveValue.position ? 'position' : 'velocity',
      target: s[STRUCT + 1] as number,
      stiffness: s[STRUCT + 2] as number,
      damping: s[STRUCT + 3] as number,
      ...(maxForce > 0 ? { maxForce } : {}),
    };
  }

  /** The anchor on the connected body, in its frame: derived from the first anchor or authored. */
  private connectedAnchor(
    kind: number,
    auto: boolean,
    worldAnchor: V3,
    poseB: JointBodyPose,
  ): V3 | string {
    const s = this.scratch;
    // A rope or spring spans two separate points; the other kinds meet at one.
    const meets = kind !== JointKindValue.distance && kind !== JointKindValue.spring;
    if (auto && meets)
      return rotate(
        conjugate(poseB.rotation),
        [
          worldAnchor[0] - poseB.position.x,
          worldAnchor[1] - poseB.position.y,
          worldAnchor[2] - poseB.position.z,
        ],
        [0, 0, 0],
      );
    const anchorB: V3 = [s[12] as number, s[13] as number, s[14] as number];
    return anchorB.every(Number.isFinite) ? anchorB : 'connectedAnchor must be finite';
  }

  /** Build the native description from the scratch signature, or name what is wrong. */
  private input(
    bodyA: number,
    bodyB: number,
    poseA: JointBodyPose,
    poseB: JointBodyPose,
  ): ManagedJointInput | string {
    const s = this.scratch;
    const kind = (s[0] as number) % 16;
    const contactsEnabled = (s[0] as number) >= 16;
    const anchorA: V3 = [s[5] as number, s[6] as number, s[7] as number];
    if (!anchorA.every(Number.isFinite)) return 'anchor must be finite';
    const auto = s[11] === 1;
    const toB = conjugate(poseB.rotation);
    const worldAnchor = rotate(poseA.rotation, anchorA, [0, 0, 0]);
    worldAnchor[0] += poseA.position.x;
    worldAnchor[1] += poseA.position.y;
    worldAnchor[2] += poseA.position.z;
    const anchorB = this.connectedAnchor(kind, auto, worldAnchor, poseB);
    if (typeof anchorB === 'string') return anchorB;
    // The connected body is the native reference, so angles and travel describe this body
    // relative to it: a lift limited to [-1, 0.5] moves 1 m down and 0.5 m up from its partner.
    const common = {
      bodyA: bodyB,
      bodyB: bodyA,
      anchorA: anchorB as PhysicsVector,
      anchorB: anchorA as PhysicsVector,
      contactsEnabled,
    };
    const limited = s[15] === 1;
    const min = s[16] as number;
    const max = s[17] as number;
    const drive = this.drive();
    const axisOf = (): V3 | string => {
      const axis: V3 = [s[8] as number, s[9] as number, s[10] as number];
      const length = Math.hypot(axis[0], axis[1], axis[2]);
      if (!(length > 1e-6)) return 'axis must be a nonzero finite vector';
      return [axis[0] / length, axis[1] / length, axis[2] / length];
    };
    /** An axis of this body expressed in the connected body's frame. */
    const inConnected = (axis: V3): V3 =>
      auto ? rotate(toB, rotate(poseA.rotation, axis, [0, 0, 0]), [0, 0, 0]) : axis;
    /** Current distance between the two anchors, for kinds that default their length to it. */
    const span = (): number => {
      const b = rotate(poseB.rotation, anchorB, [0, 0, 0]);
      return Math.hypot(
        worldAnchor[0] - b[0] - poseB.position.x,
        worldAnchor[1] - b[1] - poseB.position.y,
        worldAnchor[2] - b[2] - poseB.position.z,
      );
    };
    switch (kind) {
      case JointKindValue.fixed: {
        // Weld at the current relative orientation: frameB maps A's frame into B's.
        const a = poseA.rotation;
        const frameB: PhysicsQuaternion = auto
          ? [
              toB.w * a.x + toB.x * a.w + toB.y * a.z - toB.z * a.y,
              toB.w * a.y - toB.x * a.z + toB.y * a.w + toB.z * a.x,
              toB.w * a.z + toB.x * a.y - toB.y * a.x + toB.z * a.w,
              toB.w * a.w - toB.x * a.x - toB.y * a.y - toB.z * a.z,
            ]
          : [0, 0, 0, 1];
        return { ...common, kind: 'fixed', frameA: frameB, frameB: [0, 0, 0, 1] };
      }
      case JointKindValue.hinge: {
        const axis = axisOf();
        if (typeof axis === 'string') return axis;
        const axisB = inConnected(axis);
        return {
          ...common,
          kind: 'hinge',
          axisA: [...axisB] as PhysicsVector,
          axisB: axis as PhysicsVector,
          limits: limited ? [min, max] : [-Math.PI, Math.PI],
          ...(drive ? { drive } : {}),
        };
      }
      case JointKindValue.slider: {
        const axis = axisOf();
        if (typeof axis === 'string') return axis;
        // The native slider has one axis for both local frames; it is given in the connected
        // body's frame, which is exact while the two bodies start with the same orientation.
        const shared = inConnected(axis);
        return {
          ...common,
          kind: 'slider',
          axis: [...shared] as PhysicsVector,
          ...(limited ? { limits: [min, max] as const } : {}),
          ...(drive ? { drive } : {}),
        };
      }
      case JointKindValue.ball:
        return { ...common, kind: 'ball' };
      case JointKindValue.distance: {
        const length = s[18] as number;
        return { ...common, kind: 'distance', maxLength: length > 0 ? length : span() };
      }
      case JointKindValue.spring: {
        const length = s[18] as number;
        return {
          ...common,
          kind: 'spring',
          restLength: length > 0 ? length : span(),
          stiffness: s[19] as number,
          damping: s[20] as number,
        };
      }
      default:
        return 'kind is not a JointKindValue';
    }
  }

  dispose(): void {
    for (const record of this.records.values()) record.binding.dispose();
    this.records.clear();
    this.failures.clear();
    this.pending.clear();
    this.query = undefined;
    this.queryWorld = undefined;
  }
}
