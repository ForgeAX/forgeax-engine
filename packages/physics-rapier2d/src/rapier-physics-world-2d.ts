import type { Component, EntityHandle, System, World } from '@forgeax/engine-ecs';
import { defineSystem } from '@forgeax/engine-ecs';
import { worldRead } from '@forgeax/engine-ecs/world-read';
import { mat4, quat, type Vec2, type Vec3Like, vec2, vec3 } from '@forgeax/engine-math';
import {
  addCollisionPair,
  CharacterController,
  Collider,
  type ColliderData,
  type ColliderSnapshot,
  CollidingEntities,
  colliderShapeFromF32,
  PhysicsError,
  type PhysicsOptions,
  PhysicsSet,
  PhysicsSimulation,
  PhysicsSync,
  type PhysicsWorld2D,
  PhysicsWorld2DResource,
  PhysicsWritebackPhase,
  physicsSimulationRunning,
  type RaycastHit2D,
  RigidBody,
  readCharacterController,
  registerPhysicsComponents,
  removeCollisionPair,
  rigidBodyTypeFromF32,
  snapshotCollisionPairs,
  validateAdditionalSolverIterations,
  validateSolverIterations,
  writebackCollisionPairs,
} from '@forgeax/engine-physics';
import {
  definePhysicsStepSystem,
  type PhysicsRigidBodyConfig,
  RapierCharacterControllers,
  registerRapierSystems,
  requireCharacterBody,
  STATIC_RIGID_BODY_DEFAULTS,
} from '@forgeax/engine-physics/rapier';
import {
  ChildOf,
  GlobalTransform,
  PropagateTransformsFixed,
  type Transform,
} from '@forgeax/engine-scene';
import type { Rapier2DModule } from './wasm-loader';

interface Rapier2DKinematicControllerState {
  readonly entity: number;
  readonly offset: number;
}

interface PhysicsEntityRecord {
  bodyHandle: number;
  canSleep?: boolean;
  lockRotation: boolean;
}

interface PhysicsTransform2D {
  readonly position: { readonly x: number; readonly y: number };
  readonly rotation: number;
  readonly scale: { readonly x: number; readonly y: number };
}

export interface Rapier2DCollisionEvent {
  readonly type: 'started' | 'stopped';
  readonly entityA: number;
  readonly entityB: number;
}

// biome-ignore lint/suspicious/noExplicitAny: Rapier types from dynamically loaded module
type RapierWorld2D = any;
// biome-ignore lint/suspicious/noExplicitAny: Rapier types from dynamically loaded module
type RapierEventQueue = any;
// biome-ignore lint/suspicious/noExplicitAny: Rapier types from dynamically loaded module
type RapierRigidBody2D = any;

function localPoseForWorld2D(
  world: World,
  entity: EntityHandle,
  transform: Component,
  target: { readonly x: number; readonly y: number },
  rotation?: number,
): { pos: ReturnType<typeof vec3.create>; quat: ReturnType<typeof quat.create> | undefined } {
  const read = world.get(entity, transform);
  const current = read.ok ? (read.value as unknown as { pos: ArrayLike<number> }) : undefined;
  const local = vec3.create(target.x, target.y, current?.pos[2] ?? 0);
  const localRotation =
    rotation === undefined
      ? undefined
      : quat.fromAxisAngle(quat.create(), vec3.create(0, 0, 1), rotation);
  if (!world.hasComponent(entity, ChildOf)) return { pos: local, quat: localRotation };
  const child = world.get(entity, ChildOf).unwrap();
  const parent = world.get(child.parent as EntityHandle, GlobalTransform).unwrap().world;
  const currentWorld = vec3.create();
  mat4.transformPoint(
    currentWorld,
    parent,
    vec3.create(current?.pos[0] ?? 0, current?.pos[1] ?? 0, current?.pos[2] ?? 0),
  );
  local[2] = currentWorld[2] ?? 0;
  const inverse = mat4.create();
  mat4.invert(inverse, parent);
  mat4.transformPoint(local, inverse, local);
  if (localRotation !== undefined) {
    const parentRotation = quat.create();
    mat4.decompose(vec3.create(), parentRotation, vec3.create(), parent);
    quat.invert(parentRotation, parentRotation);
    quat.multiply(localRotation, parentRotation, localRotation);
  }
  return { pos: local, quat: localRotation };
}

function rejectUnsupported2DShape(shape: number): never {
  throw PhysicsError.fromDetail(
    'Rapier2D Collider uses cuboid, sphere or capsule',
    { code: 'invalid-body-config', field: 'shape', value: shape },
    'Use rapier-3d for 3D collision shapes.',
  );
}

function colliderDescription2D(
  RAPIER: Rapier2DModule,
  collider: ColliderSnapshot,
  transform: PhysicsTransform2D,
): import('../pkg/rapier.mjs').ColliderDesc {
  const scaleX = Math.abs(transform.scale.x);
  const scaleY = Math.abs(transform.scale.y);
  let colliderDesc: import('../pkg/rapier.mjs').ColliderDesc;
  switch (colliderShapeFromF32(collider.shape)) {
    case 'cuboid':
      colliderDesc = RAPIER.ColliderDesc.cuboid(
        collider.halfExtents[0] * scaleX,
        collider.halfExtents[1] * scaleY,
      );
      break;
    case 'sphere':
      colliderDesc = RAPIER.ColliderDesc.ball(collider.radius * Math.max(scaleX, scaleY));
      break;
    case 'capsule':
      colliderDesc = RAPIER.ColliderDesc.capsule(
        collider.halfHeight * scaleY,
        collider.radius * scaleX,
      );
      break;
    default:
      rejectUnsupported2DShape(collider.shape);
  }
  colliderDesc
    .setFriction(collider.friction)
    .setRestitution(collider.restitution)
    .setDensity(collider.density)
    .setCollisionGroups(collider.collisionGroups)
    .setSolverGroups(collider.solverGroups);
  if (collider.isSensor) colliderDesc.setSensor(true);
  return colliderDesc;
}

/**
 * Rigid dynamics only. SoftFrame proxies report `isDynamic() === true` in Rapier
 * 0.36 islands but are not ECS pose-writeback targets.
 */
function isRigidDynamic(body: { isDynamic(): boolean; isSoftFrame?: () => boolean }): boolean {
  return body.isDynamic() && body.isSoftFrame?.() !== true;
}

export class RapierPhysicsWorld2D implements PhysicsWorld2D {
  raw: RapierWorld2D;

  private readonly rapierModule: Rapier2DModule;

  /** Entity (raw number) -> PhysicsEntityRecord mapping. */
  private readonly entityMap = new Map<number, PhysicsEntityRecord>();

  /**
   * Entities whose dynamic pose is written back at the next writeback even if
   * Rapier no longer reports them active: bodies awake at the previous
   * writeback (their final pose before sleeping), newly registered bodies, and
   * dynamic bodies whose ECS Transform was overwritten (Rapier owns that pose).
   */
  private poseWritebackEntities = new Set<number>();
  private activeWritebackEntities = new Set<number>();
  private poseEdits:
    | { readonly world: World; readonly query: Iterable<{ entity: EntityHandle }> }
    | undefined;

  private eventQueue: RapierEventQueue;

  private readonly collisionPairs = new Map<number, Set<number>>();

  private readonly pendingCollisionEvents: Rapier2DCollisionEvent[] = [];

  private readonly collisionEventHistory: Rapier2DCollisionEvent[] = [];

  private currentGravity: { x: number; y: number };

  readonly kccCache = new RapierCharacterControllers<
    import('../pkg/rapier.mjs').KinematicCharacterController
  >();

  /**
   * ECS World + components wired in by `registerPhysicsSystems2D`, so
   * `moveAndSlide` can read CharacterController tuning and write Transform +
   * grounded back. Undefined until systems are registered — the input-validation
   * error paths fire before these are read, so direct `pw.moveAndSlide()` calls
   * in error tests need no World.
   */
  private moveContext: { world: World; transform: Component } | undefined;

  constructor(rapier: Rapier2DModule, options: PhysicsOptions = {}) {
    const solverIterations = validateSolverIterations(options.solverIterations);
    this.rapierModule = rapier;
    // biome-ignore lint/suspicious/noExplicitAny: Rapier World constructor is a class exported from a namespace module
    this.raw = new (rapier as any).World({ x: 0, y: -9.81 }) as RapierWorld2D;
    this.raw.integrationParameters.numSolverIterations = solverIterations;
    // biome-ignore lint/suspicious/noExplicitAny: Rapier EventQueue constructor comes from a namespace module
    this.eventQueue = new (rapier as any).EventQueue(true) as RapierEventQueue;
    this.currentGravity = { x: 0, y: -9.81 };
  }

  // ─── PhysicsWorld2D interface ──────────────────────────────────────────

  setGravity(gravity: Vec2): void {
    const x = gravity[0] ?? 0;
    const y = gravity[1] ?? 0;
    this.raw.gravity = { x, y };
    this.currentGravity = { x, y };
  }

  getGravity(): Vec2 {
    const { x, y } = this.currentGravity;
    return vec2.create(x, y);
  }

  raycast(
    origin: Vec2,
    direction: Vec2,
    maxDist: number,
    filterMask?: number,
  ): RaycastHit2D | undefined {
    const ray = new this.rapierModule.Ray(
      { x: origin[0] ?? 0, y: origin[1] ?? 0 },
      { x: direction[0] ?? 0, y: direction[1] ?? 0 },
    );
    const hit = this.raw.castRayAndGetNormal(ray, maxDist, true, undefined, filterMask);
    if (hit === null) return undefined;
    const point = ray.pointAt(hit.timeOfImpact);
    // `hit.collider.parent()` already returns the owning RigidBody OBJECT (compat
    // build), whose userData holds the ECS entity — read it directly. The prior
    // code treated the object as a body HANDLE and re-resolved it via
    // `bodies.get(...)`, which returned a DIFFERENT body → the wrong entity
    // (identical bug + fix as the 3D backend, solo round-22).
    return {
      entity: hit.collider.parent()?.userData ?? 0,
      point: vec2.create(point.x, point.y),
      normal: vec2.create(hit.normal.x, hit.normal.y),
      timeOfImpact: hit.timeOfImpact,
    };
  }

  private bodyForEntity(entity: number): RapierRigidBody2D | undefined {
    const record = this.entityMap.get(entity);
    return record === undefined
      ? undefined
      : ((this.raw.bodies.get(record.bodyHandle) as RapierRigidBody2D | null) ?? undefined);
  }

  teleport(entity: number, position: Vec2, rotation: number): void {
    const body = this.bodyForEntity(entity);
    if (!body) {
      throw PhysicsError.fromDetail('a registered Rapier body for this entity', {
        code: 'body-not-found',
        entity,
      });
    }
    if (
      position.length !== 2 ||
      !Array.from(position).every(Number.isFinite) ||
      !Number.isFinite(rotation)
    ) {
      throw PhysicsError.fromDetail('a finite 2D teleport position and rotation', {
        code: 'invalid-body-config',
        field: 'teleport',
        value: { position: Array.from(position), rotation },
      });
    }
    const target = { x: position[0] ?? 0, y: position[1] ?? 0 };
    // Compute the ECS local pose before mutating native state.
    const ctx = this.moveContext;
    const localPose = ctx
      ? localPoseForWorld2D(ctx.world, entity as EntityHandle, ctx.transform, target, rotation)
      : undefined;

    if (body.bodyType() === this.rapierModule.RigidBodyType.KinematicPositionBased) {
      body.setNextKinematicTranslation(target);
      body.setNextKinematicRotation(rotation);
    }
    body.setTranslation(target, true);
    body.setRotation(rotation, true);
    if (body.bodyType() !== this.rapierModule.RigidBodyType.Fixed) {
      body.setLinvel({ x: 0, y: 0 }, false);
      body.setAngvel(0, false);
    }
    // Project only this body's attached colliders; a teleport can run every
    // fixed tick, so a world-wide modified-body propagation is too broad.
    const c = Math.cos(rotation);
    const s = Math.sin(rotation);
    for (let index = 0; index < body.numColliders(); index++) {
      const attached = body.collider(index);
      const offset = attached.translationWrtParent();
      const relativeRotation = attached.rotationWrtParent();
      if (offset === null || relativeRotation === null) continue;
      attached.setTranslation({
        x: target.x + c * offset.x - s * offset.y,
        y: target.y + s * offset.x + c * offset.y,
      });
      attached.setRotation(rotation + relativeRotation);
    }
    if (ctx && localPose)
      ctx.world
        .set(entity as EntityHandle, ctx.transform, { pos: localPose.pos, quat: localPose.quat })
        .unwrap();
    if (isRigidDynamic(body)) this.poseWritebackEntities.add(entity);
  }

  step(deltaTime: number): void {
    void deltaTime;
    // biome-ignore lint/suspicious/noExplicitAny: Rapier World.step
    (this.raw as any).step(this.eventQueue);
    this.drainRapierCollisionEvents();
  }

  private drainRapierCollisionEvents(): void {
    this.eventQueue.drainCollisionEvents((handle1: number, handle2: number, started: boolean) => {
      const entityA = this.colliderHandleToEntity(handle1);
      const entityB = this.colliderHandleToEntity(handle2);
      if (entityA === undefined || entityB === undefined) return;
      const changed = started
        ? addCollisionPair(this.collisionPairs, entityA, entityB)
        : removeCollisionPair(this.collisionPairs, entityA, entityB, true);
      if (!changed) return;
      this.pushCollisionEvent({
        type: started ? 'started' : 'stopped',
        entityA,
        entityB,
      });
    });
  }

  private colliderHandleToEntity(colliderHandle: number): number | undefined {
    // biome-ignore lint/suspicious/noExplicitAny: Rapier World.getCollider from dynamically loaded module
    const collider = (this.raw as any).getCollider(colliderHandle) as {
      parent(): { userData: number } | null;
    } | null;
    return collider?.parent()?.userData;
  }

  private pushCollisionEvent(event: Rapier2DCollisionEvent): void {
    this.pendingCollisionEvents.push(event);
    this.collisionEventHistory.push(event);
  }

  drainCollisionEvents(): Rapier2DCollisionEvent[] {
    return this.pendingCollisionEvents.splice(0);
  }

  getCollisionPairs(): Map<number, Set<number>> {
    return snapshotCollisionPairs(this.collisionPairs);
  }

  getCollisionEventHistory(): readonly Rapier2DCollisionEvent[] {
    return [...this.collisionEventHistory];
  }

  getKinematicControllerStates(): readonly Rapier2DKinematicControllerState[] {
    return this.kccCache.states();
  }

  dispose(): void {
    if (typeof this.raw.free === 'function') this.raw.free();
    if (typeof this.eventQueue.free === 'function') this.eventQueue.free();
    this.kccCache.clear();
  }

  writebackCollidingEntities(world: World, component: Component = CollidingEntities): void {
    writebackCollisionPairs(this.collisionPairs, world, component);
  }

  getBodyCount(): number {
    return this.entityMap.size;
  }

  hasBody(entity: number): boolean {
    return this.entityMap.has(entity);
  }

  /**
   * Wire the ECS World + Transform / CharacterController components needed by
   * `moveAndSlide` to read tuning and write back pose + grounded. Called once by
   * `registerPhysicsSystems2D` (plan-strategy D-1/D-7).
   */
  setMoveContext(world: World, transform: Component): void {
    this.moveContext = { world, transform };
  }

  moveAndSlide(entity: number, desiredDelta: Vec2): Vec2 {
    return this.computeMove(entity, desiredDelta);
  }

  /**
   * Shared moveAndSlide core (plan-strategy D-1/D-2/D-4/D-6/D-7), 2D variant.
   * Mirrors the 3D computeMove with Vec2 movement (x, y only — no z).
   *
   * The three Fail-Fast entry checks (body / collider / kinematic) throw
   * structured PhysicsError before the World is read, so error-path tests can
   * call this without registered systems.
   */
  private computeMove(entity: number, desiredDelta: Vec3Like): Vec2 {
    const RAPIER = this.rapierModule;
    const body = requireCharacterBody<import('../pkg/rapier.mjs').RigidBody>(
      entity,
      this.bodyForEntity(entity),
      RAPIER,
    );
    const collider = body.collider(0); // D-4: zero-schema reverse lookup

    // ── Read CharacterController tuning + lazily build/configure the KCC ──
    const cc = readCharacterController(this.moveContext?.world, entity);
    const ctrl = this.kccCache.configure(this.raw, entity, cc);

    // ── Step 1: solve collisions (D-1 self-exclude predicate) ──
    // Rapier's filter predicate returns true to INCLUDE a collider as a
    // potential obstacle, false to skip it; this excludes the character's own
    // collider so it never collides with itself.
    const delta = { x: desiredDelta[0] ?? 0, y: desiredDelta[1] ?? 0 };
    ctrl.computeColliderMovement(
      collider,
      delta,
      RAPIER.QueryFilterFlags.EXCLUDE_SENSORS,
      undefined,
      (other) => other.handle !== collider.handle,
    );

    // ── Step 2/3: read corrected movement + grounded ──
    const movement = ctrl.computedMovement();
    const grounded = ctrl.computedGrounded();

    // ── Write back: push the kinematic body + ECS Transform + grounded ──
    const t = body.translation();
    const next = { x: t.x + movement.x, y: t.y + movement.y };
    // setNextKinematicTranslation feeds the physics step pipeline; setTranslation
    // advances the body + its collider immediately so consecutive moveAndSlide
    // calls (without an intervening world.step) see the updated pose for the next
    // collision solve + grounded check.
    body.setNextKinematicTranslation(next);
    body.setTranslation(next, true);
    // setTranslation marks the body modified but does not re-place its collider
    // in the collider set; propagate so the next computeColliderMovement
    // shape-casts the character from its updated pose.
    // biome-ignore lint/suspicious/noExplicitAny: Rapier World.propagateModifiedBodyPositionsToColliders
    (this.raw as any).propagateModifiedBodyPositionsToColliders();

    const ctx = this.moveContext;
    if (ctx) {
      // D-6: writeback Result ignored — entry checks already guard liveness.
      ctx.world.set(entity as EntityHandle, ctx.transform, {
        pos: localPoseForWorld2D(ctx.world, entity as EntityHandle, ctx.transform, next).pos,
      });
      if (cc.grounded !== grounded)
        ctx.world.set(entity as EntityHandle, CharacterController, { grounded });
    }

    return vec2.create(movement.x, movement.y);
  }

  /**
   * Remove an entity's cached KCC and unregister it from the Rapier world
   * (plan-strategy D-3). Idempotent — safe for entities that never moved.
   */
  removeKccController(entity: number): void {
    this.kccCache.removeFrom(this.raw, entity);
  }

  // ─── ECS->Rapier bridge (D-2, 2D variant) ────────────────────────────

  /**
   * Ensure a Rapier 2D body and collider exist for an ECS entity (idempotent).
   *
   * 2D variant of the M1 3D ensureBody: Vec2 {x,y} instead of Vec3 {x,y,z},
   * Rapier2D ColliderDesc.{cuboid(hx,hy), ball(radius), capsule(halfHeight,radius)},
   * scalar rotation from transform quat (extracted via atan2 for z-axis angle).
   *
   * Plan-strategy C-3 symmetry with M1, D-2 + D-5 2D adaptations.
   */
  ensureBody(
    entity: number,
    transform: PhysicsTransform2D,
    rigidBody: PhysicsRigidBodyConfig,
    collider: ColliderSnapshot,
  ): void {
    const solverIterations = validateAdditionalSolverIterations(
      rigidBody.additionalSolverIterations ?? 0,
    );
    const existing = this.entityMap.get(entity);
    if (existing) {
      if (existing.canSleep !== undefined && existing.canSleep !== (rigidBody.canSleep ?? true))
        throw new TypeError(
          'RigidBody.canSleep is a creation policy; retire and respawn the body to change it.',
        );
      const body = this.raw.getRigidBody(existing.bodyHandle);
      if (body.additionalSolverIterations() !== solverIterations)
        body.setAdditionalSolverIterations(solverIterations);
      this.syncRotationLock(existing, body, Boolean(rigidBody.lockRotation));
      return;
    }
    if (collider.shape > 2) rejectUnsupported2DShape(collider.shape);
    const RAPIER = this.rapierModule;
    const rbType = rigidBodyTypeFromF32(rigidBody.type);
    const bodyDesc = (
      rbType === 'static'
        ? RAPIER.RigidBodyDesc.fixed()
        : rbType === 'dynamic'
          ? RAPIER.RigidBodyDesc.dynamic()
          : RAPIER.RigidBodyDesc.kinematicPositionBased()
    )
      .setTranslation(transform.position.x, transform.position.y)
      .setRotation(transform.rotation)
      .setCanSleep(rigidBody.canSleep ?? true);
    if (rbType === 'dynamic') {
      bodyDesc
        .setLinearDamping(rigidBody.linearDamping)
        .setAngularDamping(rigidBody.angularDamping)
        .setGravityScale(rigidBody.gravityScale);
      if (rigidBody.mass > 0) bodyDesc.setAdditionalMass(rigidBody.mass);
    }
    if (rbType !== 'static' && rigidBody.ccdEnabled) bodyDesc.setCcdEnabled(true);
    const body = this.raw.createRigidBody(bodyDesc);
    body.setAdditionalSolverIterations(solverIterations);
    body.userData = entity;
    this.registerBody(entity, body.handle);
    const record = this.entityMap.get(entity);
    if (record !== undefined) {
      record.canSleep = rigidBody.canSleep ?? true;
      this.syncRotationLock(record, body, Boolean(rigidBody.lockRotation));
    }
    this.raw.createCollider(colliderDescription2D(RAPIER, collider, transform), body);
  }

  /** Synchronize a static or kinematic Rapier body from its resolved 2D Transform pose. */
  syncAuthoredPose(
    entity: number,
    transform: PhysicsTransform2D,
    collider: ColliderSnapshot,
    bodyType: 'static' | 'kinematic',
  ): void {
    const body = this.bodyForEntity(entity);
    if (!body) return;
    if (bodyType === 'static') {
      body.setTranslation(transform.position, true);
      body.setRotation(transform.rotation, true);
    } else {
      body.setNextKinematicTranslation(transform.position);
      body.setNextKinematicRotation(transform.rotation);
    }
    const rapierCollider = body.collider(0);
    if (!rapierCollider) return;
    const scaleX = Math.abs(transform.scale.x);
    const scaleY = Math.abs(transform.scale.y);
    switch (colliderShapeFromF32(collider.shape)) {
      case 'cuboid':
        rapierCollider.setHalfExtents({
          x: collider.halfExtents[0] * scaleX,
          y: collider.halfExtents[1] * scaleY,
        });
        break;
      case 'sphere':
        rapierCollider.setRadius(collider.radius * Math.max(scaleX, scaleY));
        break;
      case 'capsule':
        rapierCollider.setHalfHeight(collider.halfHeight * scaleY);
        rapierCollider.setRadius(collider.radius * scaleX);
        break;
      default:
        rejectUnsupported2DShape(collider.shape);
    }
  }

  // ─── ECS integration helpers ───────────────────────────────────────────

  private syncRotationLock(
    record: PhysicsEntityRecord,
    body: RapierRigidBody2D,
    locked: boolean,
  ): void {
    if (record.lockRotation === locked) return;
    body.lockRotations(locked, true);
    if (locked) body.setAngvel(0, true);
    record.lockRotation = locked;
  }

  registerBody(entity: number, bodyHandle: number): void {
    this.entityMap.set(entity, { bodyHandle, lockRotation: false });
    this.poseWritebackEntities.add(entity);
  }

  /**
   * Queue writeback for bodies whose ECS Transform changed since the previous
   * sync, so an ECS write to a sleeping dynamic body is still replaced by the
   * Rapier-owned pose. Cost follows the changed Transform blocks, not the body
   * count.
   */
  collectTransformEdits(world: World, transform: Component): void {
    if (this.poseEdits?.world !== world) {
      this.poseEdits = {
        world,
        query: world.query({ read: [transform], with: [RigidBody], changed: [transform] }).unwrap(),
      };
    }
    for (const row of this.poseEdits.query) {
      if (this.entityMap.has(row.entity)) this.poseWritebackEntities.add(row.entity);
    }
  }

  setKinematicPosition(entity: number, pos: { x: number; y: number }, rotation?: number): void {
    const body = this.bodyForEntity(entity);
    if (!body) return;
    body.setNextKinematicTranslation({ x: pos.x, y: pos.y });
    if (rotation !== undefined) body.setNextKinematicRotation(rotation);
  }

  writebackDynamicBodies(): Array<{
    entity: number;
    pos: { x: number; y: number };
    rotation: number;
  }> {
    const results: ReturnType<RapierPhysicsWorld2D['writebackDynamicBodies']> = [];
    const pending = this.poseWritebackEntities;
    const active = this.activeWritebackEntities;
    this.raw.forEachActiveRigidBody((body: { userData: unknown; handle: number }) => {
      const entity = body.userData as number;
      if (this.entityMap.get(entity)?.bodyHandle !== body.handle) return;
      active.add(entity);
      pending.add(entity);
    });
    for (const entity of pending) {
      const body = this.bodyForEntity(entity);
      if (!body || body.bodyType() !== this.rapierModule.RigidBodyType.Dynamic) continue;
      const translation = body.translation();
      results.push({
        entity,
        pos: { x: translation.x, y: translation.y },
        rotation: body.rotation(),
      });
    }
    pending.clear();
    this.poseWritebackEntities = active;
    this.activeWritebackEntities = pending;
    return results;
  }

  /** Remove backend rows whose Collider disappeared from the World query. */
  pruneMissingEntities(active: ReadonlySet<number>): void {
    for (const entity of this.entityMap.keys()) {
      if (!active.has(entity)) this.removeEntity(entity);
    }
  }

  removeEntity(entity: number): void {
    const record = this.entityMap.get(entity);
    if (!record) return;
    for (const other of [...(this.collisionPairs.get(entity) ?? [])]) {
      if (removeCollisionPair(this.collisionPairs, entity, other, true))
        this.pushCollisionEvent({ type: 'stopped', entityA: entity, entityB: other });
    }
    this.removeKccController(entity); // D-3: clear cached KCC before body removal
    this.raw.removeRigidBody({ handle: record.bodyHandle } as RapierRigidBody2D);
    this.entityMap.delete(entity);
    this.collisionPairs.delete(entity);
  }
}

export function createRapier2DPhysicsWorld(
  rapier: Rapier2DModule,
  options: PhysicsOptions = {},
): RapierPhysicsWorld2D {
  return new RapierPhysicsWorld2D(rapier, options);
}

function hasResolvedWorldPose(world: ArrayLike<number> | undefined, base: number): boolean {
  if (!world) return false;
  for (let i = 0; i < 16; i++) {
    if (i === 3 || i === 7 || i === 11) continue;
    if (world[base + i] !== (i % 5 === 0 ? 1 : 0)) return true;
  }
  return false;
}

const poseScratchPosition2D = vec3.create();
const poseScratchRotation2D = quat.create();
const poseScratchScale2D = vec3.create();
const poseScratchWorld2D = new Float32Array(16);

const PHYSICS_SYNC_BACKEND_2D = 'physicsSyncBackend2D' as const;
const PHYSICS_STEP_SIMULATION_2D = 'physicsStepSimulation2D' as const;
const PHYSICS_WRITEBACK_2D = 'physicsWriteback2D' as const;
const PHYSICS_COLLISION_SYNC_2D = 'physicsCollisionSync2D' as const;

function resolveTransform(world: World): typeof Transform | undefined {
  return world.components.resolve('Transform') as typeof Transform | undefined;
}

function getRapierPhysicsWorld2D(world: World): RapierPhysicsWorld2D | undefined {
  if (!world.hasResource(PhysicsWorld2DResource)) return undefined;
  const physics = world.getResource(PhysicsWorld2DResource);
  return physics instanceof RapierPhysicsWorld2D ? physics : undefined;
}

/**
 * `physicsSyncBackend2D` system token (M2 — full resource-ification, D-4).
 *
 * After propagateTransforms — query entities with (Transform, Collider) and
 * call ensureBody for each. `RigidBody` is OPTIONAL: an entity with a Collider
 * but no RigidBody is treated as a STATIC collider (Rapier-native — a collider
 * without a parent body is fixed), matching the Collider docstring and how
 * static level geometry is authored. The 2D suffix keeps the name distinct from
 * the 3D system in the shared schedule (D-5).
 */
export const PhysicsSyncBackend2D: System<readonly []> = defineSystem({
  sets: [PhysicsSync],
  name: PHYSICS_SYNC_BACKEND_2D,
  queries: [],
  after: [PropagateTransformsFixed],
  fn: (world) => {
    const transformComponent = resolveTransform(world);
    const globalTransformComponent = world.components.resolve('GlobalTransform') as
      | typeof GlobalTransform
      | undefined;
    const pw = getRapierPhysicsWorld2D(world);
    if (transformComponent === undefined || globalTransformComponent === undefined || !pw) return;

    const queryResult = world.query({
      read: [Collider, transformComponent, globalTransformComponent],
      optional: [RigidBody, CharacterController],
    });
    if (!queryResult.ok) return;

    const activeEntities = new Set<number>();
    const read = world[worldRead];
    for (const batch of queryResult.value.batches().unwrap()) {
      const entities = batch.entities;
      const selected = batch.kind === 'indexed' ? batch.rows : undefined;
      const first = batch.kind === 'range' ? batch.start : 0;
      const tfPos = batch.read(transformComponent, 'pos');
      const tfQuat = batch.read(transformComponent, 'quat');
      const tfScale = batch.read(transformComponent, 'scale');
      const tfWorld = batch.read(globalTransformComponent, 'world');
      const halfExtents = batch.read(Collider, 'halfExtents');
      const colliderShape = batch.read(Collider, 'shape');
      const colliderRadius = batch.read(Collider, 'radius');
      const colliderHalfHeight = batch.read(Collider, 'halfHeight');
      const colliderFriction = batch.read(Collider, 'friction');
      const colliderRestitution = batch.read(Collider, 'restitution');
      const colliderDensity = batch.read(Collider, 'density');
      const colliderIsSensor = batch.read(Collider, 'isSensor');
      const colliderCollisionGroups = batch.read(Collider, 'collisionGroups');
      const colliderSolverGroups = batch.read(Collider, 'solverGroups');
      const rbType = batch.read(RigidBody, 'type');
      const rbMass = batch.read(RigidBody, 'mass');
      const rbLinearDamping = batch.read(RigidBody, 'linearDamping');
      const rbAngularDamping = batch.read(RigidBody, 'angularDamping');
      const rbGravityScale = batch.read(RigidBody, 'gravityScale');
      const rbCcdEnabled = batch.read(RigidBody, 'ccdEnabled');
      const rbCanSleep = batch.read(RigidBody, 'canSleep');
      const rbLockRotation = batch.read(RigidBody, 'lockRotation');
      const rbAdditionalSolverIterations = batch.read(RigidBody, 'additionalSolverIterations');
      for (let ordinal = 0; ordinal < batch.count; ordinal++) {
        const row = selected === undefined ? first + ordinal : (selected[ordinal] as number);
        const entity = entities[row] as EntityHandle;
        activeEntities.add(entity);
        const hasCharacterController = world.hasComponent(entity, CharacterController);
        const localBase = row * 3;
        const quatBase = row * 4;
        const worldBase = row * 16;
        let transform: PhysicsTransform2D;
        if (hasResolvedWorldPose(tfWorld, worldBase) && tfWorld) {
          for (let lane = 0; lane < 16; lane++)
            poseScratchWorld2D[lane] = tfWorld[worldBase + lane] as number;
          mat4.decompose(
            poseScratchPosition2D,
            poseScratchRotation2D,
            poseScratchScale2D,
            poseScratchWorld2D,
          );
          transform = {
            position: {
              x: poseScratchPosition2D[0] as number,
              y: poseScratchPosition2D[1] as number,
            },
            rotation:
              2 *
              Math.atan2(poseScratchRotation2D[2] as number, poseScratchRotation2D[3] as number),
            scale: { x: poseScratchScale2D[0] as number, y: poseScratchScale2D[1] as number },
          };
        } else {
          transform = {
            position: { x: tfPos[localBase] as number, y: tfPos[localBase + 1] as number },
            rotation:
              2 * Math.atan2(tfQuat[quatBase + 2] as number, tfQuat[quatBase + 3] as number),
            scale: { x: tfScale[localBase] as number, y: tfScale[localBase + 1] as number },
          };
        }
        const rigidBody: PhysicsRigidBodyConfig =
          rbType !== undefined
            ? {
                type: rbType[row] as number,
                mass: rbMass?.[row] as number,
                linearDamping: rbLinearDamping?.[row] as number,
                angularDamping: rbAngularDamping?.[row] as number,
                gravityScale: rbGravityScale?.[row] as number,
                ccdEnabled: rbCcdEnabled?.[row] as number,
                canSleep: rbCanSleep?.[row] !== 0,
                lockRotation: rbLockRotation?.[row] === 1,
                additionalSolverIterations: rbAdditionalSolverIterations?.[row] as number,
              }
            : STATIC_RIGID_BODY_DEFAULTS;
        const collider: ColliderSnapshot = {
          mesh: read.getFieldValue(entity, Collider, 'mesh') as ColliderData['mesh'],
          halfExtents: [
            halfExtents[localBase] as number,
            halfExtents[localBase + 1] as number,
            halfExtents[localBase + 2] as number,
          ],
          shape: colliderShape[row] as number,
          radius: colliderRadius[row] as number,
          halfHeight: colliderHalfHeight[row] as number,
          friction: colliderFriction[row] as number,
          restitution: colliderRestitution[row] as number,
          density: colliderDensity[row] as number,
          isSensor: colliderIsSensor[row] === 1,
          collisionGroups: colliderCollisionGroups[row] as number,
          solverGroups: colliderSolverGroups[row] as number,
        };
        pw.ensureBody(entity, transform, rigidBody, collider);
        const rbTypeVal = rigidBodyTypeFromF32(rigidBody.type);
        if (rbTypeVal === 'static') pw.syncAuthoredPose(entity, transform, collider, 'static');
        else if (rbTypeVal === 'kinematic' && !hasCharacterController)
          pw.syncAuthoredPose(entity, transform, collider, 'kinematic');
      }
    }
    pw.pruneMissingEntities(activeEntities);
    pw.collectTransformEdits(world, transformComponent);
  },
});

/**
 * `physicsStepSimulation2D` system token (M2 — full resource-ification, D-4).
 *
 * After physicsSyncBackend2D — read FixedTime.delta and call pw.step() with dt-gating.
 */
export const PhysicsStepSimulation2D: System<readonly []> = definePhysicsStepSystem(
  PHYSICS_STEP_SIMULATION_2D,
  PhysicsSyncBackend2D,
  PhysicsSimulation,
  physicsSimulationRunning,
  getRapierPhysicsWorld2D,
);

/**
 * `physicsWriteback2D` system token (M2 — full resource-ification, D-4).
 *
 * After physicsStepSimulation2D — call pw.writebackDynamicBodies() and write
 * positions + rotation back to ECS Transform (resolved from the ECS
 * component vocabulary, D-3; 2D scalar angle -> quat via quat.fromAxisAngle z-axis).
 */
export const PhysicsWriteback2D: System<readonly []> = defineSystem({
  sets: [PhysicsWritebackPhase],
  name: PHYSICS_WRITEBACK_2D,
  queries: [],
  after: [PhysicsStepSimulation2D],
  fn: (world) => {
    const transformComponent = resolveTransform(world);
    const pw = getRapierPhysicsWorld2D(world);
    if (transformComponent === undefined || !pw) return;
    for (const r of pw.writebackDynamicBodies()) {
      const entity = r.entity as EntityHandle;
      const half = r.rotation * 0.5;
      const qz = Math.fround(Math.sin(half));
      const qw = Math.fround(Math.cos(half));
      const current = world.get(entity, transformComponent);
      const stored = current.ok
        ? (current.value as unknown as { pos?: ArrayLike<number>; quat?: ArrayLike<number> })
        : undefined;
      if (
        stored?.pos?.[0] === Math.fround(r.pos.x) &&
        stored.pos[1] === Math.fround(r.pos.y) &&
        stored.quat !== undefined &&
        stored.quat[0] === 0 &&
        stored.quat[1] === 0 &&
        stored.quat[2] === qz &&
        stored.quat[3] === qw
      )
        continue;
      world.set(entity, transformComponent, {
        pos: [r.pos.x, r.pos.y, stored?.pos?.[2] ?? 0],
        quat: [0, 0, qz, qw],
      });
    }
  },
});

export const PhysicsCollisionSync2D: System<readonly []> = defineSystem({
  name: PHYSICS_COLLISION_SYNC_2D,
  queries: [],
  after: [PhysicsWriteback2D],
  fn: (world) => {
    getRapierPhysicsWorld2D(world)?.writebackCollidingEntities(world);
  },
});

/**
 * Register three-phase physics tick systems into an ECS World (2D variant).
 *
 * Mirrors registerPhysicsSystems from physics-rapier3d with 2D adaptations
 * (plan-strategy C-3 symmetry). The three systems
 * ({@link PhysicsSyncBackend2D} / {@link PhysicsStepSimulation2D} /
 * {@link PhysicsWriteback2D}) are module-level `defineSystem` tokens; this
 * helper wires the moveAndSlide context + despawn cleanup hook, then adds the
 * three tokens to the schedule.
 *
 * Transform is resolved from the World-local ECS component catalog,
 * D-3) — the previous `transformComponent` second parameter is gone.
 *
 * @param world ECS World instance.
 */
export function registerPhysicsSystems2D(world: World): () => void {
  return registerRapierSystems(
    world,
    PhysicsSet,
    registerPhysicsComponents,
    [PhysicsSyncBackend2D, PhysicsStepSimulation2D, PhysicsWriteback2D, PhysicsCollisionSync2D],
    getRapierPhysicsWorld2D,
  );
}

export function requireRapierPhysicsWorld2D(world: World): RapierPhysicsWorld2D {
  const physics = getRapierPhysicsWorld2D(world);
  if (physics === undefined) throw new TypeError('The World uses a different physics backend');
  return physics;
}
