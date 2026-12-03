import {
  PhysicsFixedError,
  type PhysicsSolverOutput,
  type PhysicsSolverParticipantInput,
  type PhysicsSolverStepContext,
  type PhysicsSolverTask,
} from '@forgeax/engine-physics';
import { err, ok } from '@forgeax/engine-types';
import { isRigidDynamic } from './body-type.js';
import {
  castNativeRay,
  isolationKey,
  readBodyDynamics,
  toRapierVec3,
} from './physics-entity-records.js';
import { loadRapier3D } from './wasm-loader.js';

export interface RapierSolverWorkerRequest {
  readonly kind: 'step';
  readonly sequence: number;
  readonly snapshot: Uint8Array;
  readonly deltaSeconds: number;
  readonly solveStep: number;
  readonly sourceStep: number;
  readonly timestampSeconds: number;
  readonly bodies: readonly {
    readonly entity: number;
    readonly generation: number;
    readonly handle: number;
  }[];
  readonly tasks: readonly PhysicsSolverTask[];
  readonly isolatedBodyPairs: readonly (readonly [number, number])[];
}

export interface RapierSolverWorkerResponse {
  readonly kind: 'completed';
  readonly sequence: number;
  readonly snapshot: Uint8Array;
  readonly outputs: readonly PhysicsSolverOutput[];
  readonly collisions: readonly (readonly [number, number, boolean])[];
}

const failSolver = (entity: number, reason: string) =>
  err(new PhysicsFixedError('fixed-step-stale', { entity, reason }));

/** Install backend code inside a module Worker. The processor never receives a native object. */
export async function runRapierSolverWorker(
  preSimulate: NonNullable<PhysicsSolverParticipantInput['preSimulate']>,
): Promise<void> {
  const rapier = await loadRapier3D();
  if ('code' in rapier) throw rapier;
  const port = globalThis as unknown as {
    onmessage: ((event: MessageEvent<RapierSolverWorkerRequest>) => void) | null;
    postMessage(value: unknown, transfer?: Transferable[]): void;
  };
  port.onmessage = ({ data: request }) => {
    if (request.kind !== 'step') return;
    const raw = rapier.World.restoreSnapshot(request.snapshot);
    const queue = new rapier.EventQueue(true);
    const bodies = new Map(request.bodies.map((body) => [body.entity, body]));
    const nativeBody = (entity: number) => {
      const identity = bodies.get(entity);
      return identity === undefined ? undefined : raw.getRigidBody(identity.handle);
    };
    for (const identity of request.bodies) {
      const body = nativeBody(identity.entity);
      if (body) body.userData = identity.entity;
    }
    let reading = true;
    let callbackSequence = 0;
    const dynamics = (entity: number) => {
      if (!reading) return failSolver(entity, 'solver callback read window has ended');
      const identity = bodies.get(entity),
        body = nativeBody(entity);
      return !identity || !body
        ? failSolver(entity, 'solver body is unavailable')
        : ok(
            readBodyDynamics(
              body,
              entity,
              identity.generation,
              request.sourceStep,
              request.solveStep,
            ),
          );
    };
    const admit = (input: { entity: number; generation: number; fixedStep: number }) => {
      if (!reading) return undefined;
      const body = nativeBody(input.entity),
        identity = bodies.get(input.entity);
      return body &&
        isRigidDynamic(body) &&
        identity?.generation === input.generation &&
        input.fixedStep === request.solveStep
        ? body
        : undefined;
    };
    const createContext = (): PhysicsSolverStepContext => {
      const callback = ++callbackSequence;
      const canRead = () => reading && callback === callbackSequence;
      const applyAction = (
        input: { entity: number; generation: number; fixedStep: number },
        values: readonly number[],
        label: string,
        apply: (body: NonNullable<ReturnType<typeof nativeBody>>) => void,
      ) => {
        if (!canRead()) return failSolver(input.entity, 'solver callback read window has ended');
        const body = admit(input);
        if (!body || !values.every(Number.isFinite))
          return failSolver(input.entity, `${label} does not match the current solver step`);
        apply(body);
        return ok(undefined);
      };
      return {
        solveStep: request.solveStep,
        deltaSeconds: request.deltaSeconds,
        timestampSeconds: request.timestampSeconds,
        getBodyDynamics: (entity) =>
          canRead()
            ? dynamics(entity)
            : failSolver(entity, 'solver callback read window has ended'),
        applyForceAtPoint: (input) =>
          applyAction(input, [...input.forceN, ...input.pointM], 'force', (body) =>
            body.addForceAtPoint(toRapierVec3(input.forceN), toRapierVec3(input.pointM), true),
          ),
        applyTorque: (input) =>
          applyAction(input, input.torqueNm, 'torque', (body) =>
            body.addTorque(toRapierVec3(input.torqueNm), true),
          ),
        raycast: (origin, direction, maxDistance, filterMask) =>
          canRead()
            ? castNativeRay(rapier, raw, origin, direction, maxDistance, filterMask)
            : undefined,
        traceTerrainDown: (position, terrainEntities, maxDistance) => {
          if (!canRead() || !(maxDistance > 0) || !position.every(Number.isFinite))
            return undefined;
          const roster = new Set(terrainEntities);
          const hit = castNativeRay(
            rapier,
            raw,
            position as unknown as import('@forgeax/engine-math').Vec3,
            [0, -1, 0] as unknown as import('@forgeax/engine-math').Vec3,
            maxDistance,
            undefined,
            (collider) => {
              const body = collider.parent();
              return (
                !collider.isSensor() &&
                body?.isFixed() === true &&
                roster.has(body.userData as number)
              );
            },
          );
          return hit ? position[1] - hit.timeOfImpact : undefined;
        },
      };
    };
    const outputs: PhysicsSolverOutput[] = [];
    try {
      for (const task of request.tasks) {
        const { payload, ...identity } = task;
        let result: PhysicsSolverOutput['result'];
        const body = dynamics(task.entity);
        if (
          task.solveStep !== request.solveStep ||
          task.sourceStep !== request.sourceStep ||
          !body.ok ||
          body.value.generation !== task.entityGeneration
        )
          result = failSolver(
            task.entity,
            'serialized input body/source/solve generation is stale',
          );
        else {
          const context = createContext();
          try {
            result = preSimulate(task, context);
          } catch (cause) {
            result = failSolver(task.entity, String(cause));
          } finally {
            callbackSequence++;
          }
        }
        payload.fill(0);
        outputs.push({
          ...identity,
          completedStep: request.solveStep,
          outputTimestampSeconds: request.timestampSeconds,
          inputReleased: true,
          result,
        });
      }
      reading = false;
      raw.timestep = request.deltaSeconds;
      const isolated = new Set(request.isolatedBodyPairs.map(([a, b]) => isolationKey(a, b)));
      raw.step(
        queue,
        isolated.size === 0
          ? undefined
          : {
              filterContactPair: (_a: number, _b: number, a: number, b: number) =>
                isolated.has(isolationKey(a, b)) ? null : rapier.SolverFlags.COMPUTE_IMPULSES,
              filterIntersectionPair: (_a: number, _b: number, a: number, b: number) =>
                !isolated.has(isolationKey(a, b)),
            },
      );
      raw.forEachRigidBody(
        (body: { resetForces(wake: boolean): void; resetTorques(wake: boolean): void }) => {
          body.resetForces(false);
          body.resetTorques(false);
        },
      );
      const collisions: (readonly [number, number, boolean])[] = [];
      queue.drainCollisionEvents((a: number, b: number, started: boolean) =>
        collisions.push([a, b, started]),
      );
      const snapshot: Uint8Array = raw.takeSnapshot();
      port.postMessage(
        {
          kind: 'completed',
          sequence: request.sequence,
          snapshot,
          collisions,
          outputs: outputs.map((output) => ({
            ...output,
            result: output.result.ok
              ? output.result
              : {
                  ok: false,
                  error: { code: output.result.error.code, detail: output.result.error.detail },
                },
          })),
        },
        [snapshot.buffer as ArrayBuffer],
      );
    } catch (cause) {
      port.postMessage({ kind: 'failed', sequence: request.sequence, reason: String(cause) });
    } finally {
      reading = false;
      try {
        queue.free();
      } finally {
        raw.free();
      }
    }
  };
  port.postMessage({ kind: 'ready' });
}
