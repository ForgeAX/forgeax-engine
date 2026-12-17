// ECS joints: one `Joint` component connects two rigid bodies. Author the anchor on the first
// body; by default the engine derives the second body's side from the two bodies' poses when
// the joint is created, so a door, a chain link or a weld needs no manual frame math.

import { defineComponent, type SchemaOf, type ShapeOf } from '@forgeax/engine-ecs';

export const JointKindValue = {
  /** Welds the two bodies at their relative pose. */
  fixed: 0,
  /** Rotation about `axis` through the anchor: doors, wheels, levers. Limits and drive in radians. */
  hinge: 1,
  /** Translation along `axis`: pistons, drawers, lifts. Limits and drive in metres. */
  slider: 2,
  /** Anchors coincide, rotation is free: chains, ragdoll shoulders. */
  ball: 3,
  /** Anchors stay within `length` of each other: ropes, tethers. */
  distance: 4,
  /** Anchors are pulled toward `length` apart with `stiffness` and `damping`. */
  spring: 5,
} as const;
export type JointKind = keyof typeof JointKindValue;

export const JointDriveValue = {
  none: 0,
  /** Spring toward `driveTarget` (radians or metres) with `driveStiffness` and `driveDamping`. */
  position: 1,
  /** Hold `driveTarget` per second with `driveDamping` as the gain. */
  velocity: 2,
} as const;
export type JointDriveMode = keyof typeof JointDriveValue;

/**
 * ECS Component: a constraint between two `RigidBody` entities.
 *
 * | Field | Default | Purpose |
 * |:--|:--|:--|
 * | `kind` | `fixed` | See {@link JointKindValue} |
 * | `body` | this entity | First body; leave unset when the component sits on that body |
 * | `connectedTo` | required | Second body (a static body anchors to the world) |
 * | `anchor` | `[0,0,0]` | Joint position in the first body's local space |
 * | `axis` | `[0,1,0]` | Hinge or slider axis in the first body's local space |
 * | `autoConnect` | `true` | Derive the second body's anchor, axis and frame from current poses |
 * | `connectedAnchor` | `[0,0,0]` | Used when `autoConnect` is false; second body's local space |
 * | `limited`, `limitMin`, `limitMax` | off | Hinge (radians, within ±π) or slider (metres) range |
 * | `drive`, `driveTarget`, `driveStiffness`, `driveDamping`, `driveMaxForce` | none | Motor; `driveMaxForce` 0 means unlimited |
 * | `length` | `0` | Distance maximum or spring rest length; 0 with `autoConnect` uses the current distance |
 * | `stiffness`, `damping` | `50`, `5` | Spring coefficients |
 * | `contactsEnabled` | `false` | Whether the two bodies still collide with each other |
 * | `enabled` | `true` | Removes the constraint while false |
 *
 * Changing only the drive fields retargets the motor in place; any other change rebuilds
 * the joint. Failures are reported by `PhysicsWorld.getJointStatus`.
 */
export const Joint = defineComponent('Joint', {
  kind: { type: 'enum', default: JointKindValue.fixed, labels: JointKindValue },
  body: { type: 'entity', default: null },
  connectedTo: { type: 'entity', default: null },
  anchor: { type: 'array<f32, 3>', default: new Float32Array([0, 0, 0]) },
  axis: { type: 'array<f32, 3>', default: new Float32Array([0, 1, 0]) },
  autoConnect: { type: 'bool', default: true },
  connectedAnchor: { type: 'array<f32, 3>', default: new Float32Array([0, 0, 0]) },
  limited: { type: 'bool', default: false },
  limitMin: { type: 'f32', default: 0 },
  limitMax: { type: 'f32', default: 0 },
  drive: { type: 'enum', default: JointDriveValue.none, labels: JointDriveValue },
  driveTarget: { type: 'f32', default: 0 },
  driveStiffness: { type: 'f32', default: 100 },
  driveDamping: { type: 'f32', default: 10 },
  driveMaxForce: { type: 'f32', default: 0 },
  length: { type: 'f32', default: 0 },
  stiffness: { type: 'f32', default: 50 },
  damping: { type: 'f32', default: 5 },
  contactsEnabled: { type: 'bool', default: false },
  enabled: { type: 'bool', default: true },
});

export type JointData = ShapeOf<SchemaOf<typeof Joint>>;

/** Why an enabled `Joint` is not constraining its bodies. Closed; handle every member. */
export type JointError =
  | {
      readonly code: 'joint-body-missing';
      readonly entity: number;
      /** Which end has no synchronized `RigidBody`. */
      readonly end: 'body' | 'connectedTo';
    }
  | { readonly code: 'joint-same-body'; readonly entity: number }
  | { readonly code: 'joint-invalid'; readonly entity: number; readonly reason: string }
  | { readonly code: 'joint-create-failed'; readonly entity: number; readonly reason: string };

export type JointErrorCode = JointError['code'];

/** Per-entity outcome of the last physics sync. Absent for entities without an enabled `Joint`. */
export type JointStatus =
  | { readonly state: 'active' }
  /** The backend is mid-step; the joint is created on the next sync. */
  | { readonly state: 'pending' }
  | { readonly state: 'failed'; readonly error: JointError };
