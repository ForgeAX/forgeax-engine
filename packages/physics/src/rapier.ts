import {
  type Component,
  defineSystem,
  FixedTime,
  FixedUpdate,
  type System,
  type SystemSet,
  type World,
} from '@forgeax/engine-ecs';
import { PhysicsError, type RigidBodyType } from '@forgeax/engine-types';
import { CollisionEventLog, type CollisionEventRecord } from './collision-event.js';
import {
  addCollisionPair,
  removeCollisionPair,
  snapshotCollisionPairs,
  writebackCollisionPairs,
} from './collision-pairs.js';
import type { CharacterControllerData } from './components.js';
import type { QueryFilter } from './scene-query.js';
import type { PhysicsWasmHost } from './wasm-host.js';

/** dt upper bound (plan-strategy D-4): skip step if dt exceeds this. */
export const PHYSICS_DT_MAX = 0.1;

export interface PhysicsRigidBodyConfig {
  readonly type: number;
  readonly mass: number;
  readonly linearDamping: number;
  readonly angularDamping: number;
  readonly gravityScale: number;
  readonly ccdEnabled: number;
  readonly canSleep?: boolean;
  readonly lockRotation?: boolean;
  readonly translationAxes?: number;
  readonly rotationAxes?: number;
  readonly additionalSolverIterations?: number;
}

export const STATIC_RIGID_BODY_DEFAULTS: PhysicsRigidBodyConfig = Object.freeze({
  type: 0,
  mass: 0,
  linearDamping: 0,
  angularDamping: 0,
  gravityScale: 1,
  ccdEnabled: 0,
  lockRotation: false,
});

export function definePhysicsStepSystem(
  name: string,
  after: System<readonly []>,
  simulationSet: SystemSet,
  runIf: (world: World) => boolean,
  getWorld: (world: World) => { step(dt: number): void } | undefined,
): System<readonly []> {
  return defineSystem({
    sets: [simulationSet],
    name,
    queries: [],
    after: [after],
    runIf,
    fn: (world) => {
      const pw = getWorld(world);
      if (pw === undefined) return;
      const dt = world.getResource(FixedTime).delta;
      if (dt <= 0 || dt > PHYSICS_DT_MAX) return;
      pw.step(dt);
    },
  });
}

export function registerRapierSystems(
  world: World,
  physicsSet: SystemSet,
  registerComponents: (world: World) => () => void,
  systems: readonly System<readonly []>[],
  getWorld: (world: World) =>
    | {
        setMoveContext(world: World, transform: Component): void;
        clearEcsContext?: (world: World) => void;
      }
    | undefined,
  onCleanup?: (world: World) => void,
): () => void {
  const releaseComponents = registerComponents(world);
  const transformComponent = world.components.resolve('Transform');
  const pw = getWorld(world);
  if (pw !== undefined && transformComponent !== undefined)
    pw.setMoveContext(world, transformComponent);
  world.addSystems(FixedUpdate, physicsSet, [...systems]).unwrap();
  return () => {
    for (let i = systems.length - 1; i >= 0; i--) {
      const sys = systems[i];
      if (sys !== undefined) world.removeSystem(FixedUpdate, sys);
    }
    getWorld(world)?.clearEcsContext?.(world);
    onCleanup?.(world);
    releaseComponents();
  };
}

export function createNativeRapierLoader<M>(
  label: string,
  loadBinding: () => Promise<{ initialize(host: PhysicsWasmHost): Promise<M> }>,
) {
  let ready: Promise<M | PhysicsError> | undefined;
  const failure = (cause: unknown) =>
    PhysicsError.fromDetail(
      `the exact native ${label} module initialized by the Host`,
      { code: 'wasm-load-failed', reason: cause instanceof Error ? cause.message : String(cause) },
      'Initialize the published native physics WASM before activating the physics plugin.',
    );
  return {
    initialize(host: PhysicsWasmHost): Promise<M | PhysicsError> {
      ready ??= loadBinding()
        .then((binding) => binding.initialize(host))
        .catch((cause) => {
          ready = undefined;
          return failure(cause);
        });
      return ready;
    },
    async load(): Promise<M | PhysicsError> {
      return ready ?? failure('Native physics Host has not initialized its WASM');
    },
  };
}

interface RapierBodyTypes {
  readonly RigidBodyType: {
    readonly Dynamic: number;
    readonly Fixed: number;
    readonly KinematicPositionBased: number;
  };
}

export function rapierBodyTypeToString(rapier: RapierBodyTypes, type: number): RigidBodyType {
  if (type === rapier.RigidBodyType.Dynamic) return 'dynamic';
  if (type === rapier.RigidBodyType.Fixed) return 'static';
  return 'kinematic';
}

export function rapierBodyTypeFromString(rapier: RapierBodyTypes, type: RigidBodyType): number {
  if (type === 'static') return rapier.RigidBodyType.Fixed;
  if (type === 'kinematic') return rapier.RigidBodyType.KinematicPositionBased;
  return rapier.RigidBodyType.Dynamic;
}

export function requireCharacterBody<B extends { numColliders(): number; bodyType(): number }>(
  entity: number,
  body: B | null | undefined,
  rapier: RapierBodyTypes,
): B {
  if (!body)
    throw PhysicsError.fromDetail('a registered Rapier body for this entity', {
      code: 'body-not-found',
      entity,
    });
  if (body.numColliders() === 0)
    throw PhysicsError.fromDetail('a Collider attached to this entity body', {
      code: 'collider-not-found',
      entity,
    });
  const type = body.bodyType();
  if (type !== rapier.RigidBodyType.KinematicPositionBased)
    throw PhysicsError.fromDetail("RigidBody.type === 'kinematic'", {
      code: 'controller-requires-kinematic',
      entity,
      bodyType: rapierBodyTypeToString(rapier, type),
    });
  return body;
}

export interface CharacterUpVector {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export const DEFAULT_CHARACTER_UP: CharacterUpVector = Object.freeze({ x: 0, y: 1, z: 0 });

interface NativeController {
  setOffset(offset: number): void;
  setUp?(up: CharacterUpVector): void;
  setMaxSlopeClimbAngle(angle: number): void;
  setMinSlopeSlideAngle(angle: number): void;
  setSlideEnabled(value: boolean): void;
  setApplyImpulsesToDynamicBodies(value: boolean): void;
  disableAutostep(): void;
  enableAutostep(height: number, width: number, dynamic: boolean): void;
  disableSnapToGround(): void;
  enableSnapToGround(distance: number): void;
}

interface ControllerWorld<C> {
  createCharacterController(offset: number): C;
  removeCharacterController(controller: C): void;
}

const DEG_TO_RAD = Math.PI / 180;

/** The world is supplied at use time because worker snapshot acceptance replaces the native world. */
export class RapierCharacterControllers<C extends NativeController> extends Map<number, C> {
  private readonly offsets = new Map<number, number>();

  private create(world: ControllerWorld<C>, entity: number, offset: number): C {
    const controller = world.createCharacterController(offset);
    this.set(entity, controller);
    this.offsets.set(entity, offset);
    return controller;
  }

  configure(
    world: ControllerWorld<C>,
    entity: number,
    data: CharacterControllerData,
    impulses = true,
    up: CharacterUpVector = DEFAULT_CHARACTER_UP,
  ): C {
    return this.configureScalars(
      world,
      entity,
      data.offset,
      data.maxSlopeClimbDeg,
      data.minSlopeSlideDeg,
      data.autoStepMaxHeight,
      data.autoStepMinWidth,
      data.snapToGroundDist,
      impulses,
      up,
    );
  }

  configureScalars(
    world: ControllerWorld<C>,
    entity: number,
    offset: number,
    maxSlopeClimbDeg: number,
    minSlopeSlideDeg: number,
    autoStepMaxHeight: number,
    autoStepMinWidth: number,
    snapToGroundDist: number,
    impulses = true,
    up: CharacterUpVector = DEFAULT_CHARACTER_UP,
  ): C {
    let controller = this.get(entity);
    if (!controller) controller = this.create(world, entity, offset);
    else if (!Object.is(this.offsets.get(entity), offset)) {
      controller.setOffset(offset);
      this.offsets.set(entity, offset);
    }
    controller.setUp?.(up);
    controller.setMaxSlopeClimbAngle(maxSlopeClimbDeg * DEG_TO_RAD);
    controller.setMinSlopeSlideAngle(minSlopeSlideDeg * DEG_TO_RAD);
    controller.setSlideEnabled(true);
    controller.setApplyImpulsesToDynamicBodies(impulses);
    if (autoStepMaxHeight === 0) controller.disableAutostep();
    else controller.enableAutostep(autoStepMaxHeight, autoStepMinWidth, false);
    if (snapToGroundDist === 0) controller.disableSnapToGround();
    else controller.enableSnapToGround(snapToGroundDist);
    return controller;
  }

  reconcile(world: ControllerWorld<C>, entity: number, offset: number | undefined): void {
    if (!this.has(entity)) return;
    if (offset !== undefined && Object.is(this.offsets.get(entity), offset)) return;
    this.removeFrom(world, entity);
    if (offset !== undefined) this.create(world, entity, offset);
  }

  removeFrom(world: ControllerWorld<C>, entity: number): void {
    const controller = this.get(entity);
    if (controller) world.removeCharacterController(controller);
    this.offsets.delete(entity);
    this.delete(entity);
  }

  override clear(): void {
    super.clear();
    this.offsets.clear();
  }

  states(): readonly { readonly entity: number; readonly offset: number }[] {
    return Array.from(this.offsets, ([entity, offset]) => ({ entity, offset })).sort(
      (a, b) => a.entity - b.entity,
    );
  }
}

/** Collision-pair and event ledger used by the Rapier 3D world. */
export class RapierCollisionLedger<E extends Omit<CollisionEventRecord, 'sequence'>> {
  readonly pairs = new Map<number, Set<number>>();
  private readonly events = new CollisionEventLog<E>();
  /**
   * Fixed steps whose records stay readable. A world driven by an ECS World keeps one
   * update's worth; a world stepped directly keeps everything for its owner to drain.
   */
  retainSteps = Number.POSITIVE_INFINITY;

  addPair(a: number, b: number): boolean {
    return addCollisionPair(this.pairs, a, b);
  }

  removePair(a: number, b: number, pruneEmpty = false): boolean {
    return removeCollisionPair(this.pairs, a, b, pruneEmpty);
  }

  hasPair(a: number, b: number): boolean {
    return this.pairs.get(a)?.has(b) === true;
  }

  push(event: E): void {
    this.events.push(event);
  }

  beginStep(): void {
    this.events.beginStep(this.retainSteps);
  }

  eventsAfter(sequence: number): readonly (E & CollisionEventRecord)[] {
    return this.events.after(sequence);
  }

  drain(): (E & CollisionEventRecord)[] {
    return this.events.drain();
  }

  removeEvents(withdrawn: (event: E) => boolean): void {
    this.events.remove(withdrawn);
  }

  getPairs(): Map<number, Set<number>> {
    return snapshotCollisionPairs(this.pairs);
  }

  writeback(world: World, component: Component): void {
    writebackCollisionPairs(this.pairs, world, component);
  }

  removeEntity(entity: number): void {
    const own = this.pairs.get(entity);
    if (own) {
      for (const other of own) this.pairs.get(other)?.delete(entity);
      this.pairs.delete(entity);
    }
  }

  clear(): void {
    this.pairs.clear();
    this.events.clear();
  }
}

interface RapierBodyDescLike {
  setCanSleep(value: boolean): unknown;
  setLinearDamping(value: number): unknown;
  setAngularDamping(value: number): unknown;
  setGravityScale(value: number): unknown;
  setAdditionalMass(value: number): unknown;
  setCcdEnabled(value: boolean): unknown;
}

interface RapierBodyDescFactory<D extends RapierBodyDescLike> {
  fixed(): D;
  dynamic(): D;
  kinematicPositionBased(): D;
}

/** Configure RigidBodyDesc policy for Rapier 3D. */
export function configureRapierRigidBodyDesc<F extends RapierBodyDescFactory<RapierBodyDescLike>>(
  factory: F,
  rigidBody: PhysicsRigidBodyConfig,
): { readonly desc: ReturnType<F['fixed']>; readonly bodyType: RigidBodyType } {
  const bodyType: RigidBodyType =
    rigidBody.type === 1 ? 'dynamic' : rigidBody.type === 2 ? 'kinematic' : 'static';
  const desc = (
    bodyType === 'static'
      ? factory.fixed()
      : bodyType === 'dynamic'
        ? factory.dynamic()
        : factory.kinematicPositionBased()
  ) as ReturnType<F['fixed']>;
  desc.setCanSleep(rigidBody.canSleep ?? true);
  desc.setLinearDamping(rigidBody.linearDamping);
  desc.setAngularDamping(rigidBody.angularDamping);
  desc.setGravityScale(rigidBody.gravityScale);
  if (bodyType === 'dynamic' && rigidBody.mass > 0) desc.setAdditionalMass(rigidBody.mass);
  if (rigidBody.ccdEnabled) desc.setCcdEnabled(true);
  return { desc, bodyType };
}

export function definePhysicsCollisionSyncSystem<
  W extends {
    writebackCollidingEntities(world: World, component: Component): void;
    finalizeDerivedFixedStep?: () => void;
  },
>(
  name: string,
  after: System<readonly []>,
  writebackSet: SystemSet | undefined,
  collidingComponent: Component,
  getWorld: (world: World) => W | undefined,
): System<readonly []> {
  return defineSystem({
    ...(writebackSet === undefined ? {} : { sets: [writebackSet] }),
    name,
    queries: [],
    after: [after],
    fn: (world) => {
      const pw = getWorld(world);
      if (!pw) return;
      pw.writebackCollidingEntities(world, collidingComponent);
      pw.finalizeDerivedFixedStep?.();
    },
  });
}

export function pruneMissingEntityRecords(
  entities: ReadonlyMap<number, unknown>,
  active: ReadonlySet<number>,
  removeEntity: (entity: number) => void,
): void {
  for (const entity of entities.keys()) {
    if (!active.has(entity)) removeEntity(entity);
  }
}

/**
 * Native form of a scene-query filter, or the name of its invalid field. Colliders without an
 * owning entity (internal or retired) are never reported.
 */
export function rapierQueryFilter<C extends { parent(): { userData?: unknown } | null }>(
  filter: QueryFilter | undefined,
):
  | {
      readonly flags: number;
      readonly groups: number | undefined;
      readonly predicate: (collider: C) => boolean;
    }
  | string {
  const groups = filter?.groups;
  if (groups !== undefined && !(Number.isInteger(groups) && groups >= 0 && groups <= 0xffffffff))
    return 'filter.groups';
  const excluded = filter?.excludeEntities;
  if (excluded !== undefined && !Array.isArray(excluded)) return 'filter.excludeEntities';
  const set = excluded !== undefined && excluded.length > 0 ? new Set(excluded) : undefined;
  return {
    // QueryFilterFlags.EXCLUDE_SENSORS
    flags: filter?.includeSensors === true ? 0 : 8,
    groups,
    predicate: (collider) => {
      const owner = collider.parent()?.userData;
      return typeof owner === 'number' && set?.has(owner) !== true;
    },
  };
}

export * from './fxp1/index.js';
export * from './fxp1-binary.js';
export * from './fxp1-host.js';
