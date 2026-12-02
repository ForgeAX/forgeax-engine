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
import type { CharacterControllerData } from './components.js';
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

interface NativeController {
  setOffset(offset: number): void;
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
  ): C {
    let controller = this.get(entity);
    if (!controller) controller = this.create(world, entity, data.offset);
    else if (!Object.is(this.offsets.get(entity), data.offset)) {
      controller.setOffset(data.offset);
      this.offsets.set(entity, data.offset);
    }
    controller.setMaxSlopeClimbAngle(data.maxSlopeClimbDeg * DEG_TO_RAD);
    controller.setMinSlopeSlideAngle(data.minSlopeSlideDeg * DEG_TO_RAD);
    controller.setSlideEnabled(true);
    controller.setApplyImpulsesToDynamicBodies(impulses);
    if (data.autoStepMaxHeight === 0) controller.disableAutostep();
    else controller.enableAutostep(data.autoStepMaxHeight, data.autoStepMinWidth, false);
    if (data.snapToGroundDist === 0) controller.disableSnapToGround();
    else controller.enableSnapToGround(data.snapToGroundDist);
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
