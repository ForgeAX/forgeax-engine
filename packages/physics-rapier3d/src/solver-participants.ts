import {
  PHYSICS_SOLVER_MAX_PAYLOAD_BYTES,
  PhysicsFixedError,
  type PhysicsSolverOutput,
  type PhysicsSolverParticipant,
  type PhysicsSolverParticipantInput,
  type PhysicsSolverStepContext,
  type PhysicsSolverTask,
} from '@forgeax/engine-physics';
import { err, ok, type Result } from '@forgeax/engine-types';
import type { RapierSolverWorkerRequest, RapierSolverWorkerResponse } from './solver-worker.js';

const fail = (code: PhysicsFixedError['code'], entity: number, reason: string) =>
  err(new PhysicsFixedError(code, { entity, reason }));

interface ParticipantRecord {
  input: PhysicsSolverParticipantInput;
  queued: PhysicsSolverTask[];
  completing: PhysicsSolverOutput[];
  outputs: PhysicsSolverOutput[];
  reading: PhysicsSolverTask[];
  cancelled: Set<number>;
  disposed: boolean;
  counters: {
    accepted: number;
    backpressure: number;
    cancelled: number;
    stale: number;
    consumed: number;
    released: number;
  };
}

const dropTask = <T extends { readonly taskId: number }>(list: readonly T[], id: number): T[] =>
  list.filter((item) => item.taskId !== id);

const recordCount = (r: ParticipantRecord, includeReading = true): number =>
  r.queued.length +
  r.completing.length +
  r.outputs.length +
  (includeReading ? r.reading.length : 0);

/** The native World owns input admission, solver reads and completed output lifetime. */
export class SolverParticipants {
  private readonly participants = new Map<string, ParticipantRecord>();

  constructor(private readonly canSubmit: () => boolean = () => true) {}

  get hasWorker(): boolean {
    for (const record of this.participants.values()) {
      if (!record.disposed && record.input.workerUrl !== undefined) return true;
    }
    return false;
  }

  get hasInline(): boolean {
    if (this.participants.size === 0) return false;
    for (const record of this.participants.values()) {
      if (!record.disposed && record.input.workerUrl === undefined) return true;
    }
    return false;
  }

  private releaseTask(record: ParticipantRecord, task: PhysicsSolverTask): void {
    task.payload.fill(0);
    record.counters.released++;
  }

  create(
    input: PhysicsSolverParticipantInput,
  ): Result<PhysicsSolverParticipant, PhysicsFixedError> {
    if (
      [...this.participants.values()].some(
        (record) => !record.disposed && record.input.workerUrl !== input.workerUrl,
      )
    )
      return fail(
        'fixed-input-invalid',
        0,
        'one native World admits one solver execution mode and worker module',
      );
    if (
      !input.id ||
      this.participants.has(input.id) ||
      !Number.isInteger(input.capacity) ||
      input.capacity < 1 ||
      input.capacity > 256
    )
      return fail(
        'fixed-input-invalid',
        0,
        'solver participant requires a unique id and capacity in [1, 256]',
      );
    const record: ParticipantRecord = {
      input,
      queued: [],
      completing: [],
      outputs: [],
      reading: [],
      cancelled: new Set(),
      disposed: false,
      counters: { accepted: 0, backpressure: 0, cancelled: 0, stale: 0, consumed: 0, released: 0 },
    };
    this.participants.set(input.id, record);
    return ok({
      execution: input.workerUrl === undefined ? 'inline-solver' : 'worker-solver',
      asyncResults: input.workerUrl !== undefined,
      capacity: input.capacity,
      submit: (task) => {
        if (record.disposed)
          return fail('fixed-input-invalid', task.entity, 'solver participant was disposed');
        if (!this.canSubmit())
          return fail(
            'fixed-operation-unavailable',
            task.entity,
            'submit only before integration at an admitted fixed-step source fence',
          );
        if (
          ![task.taskId, task.entity, task.entityGeneration, task.sourceStep, task.solveStep].every(
            (v) => Number.isSafeInteger(v) && v >= 0,
          ) ||
          task.solveStep <= task.sourceStep ||
          !Number.isFinite(task.referenceTimeSeconds) ||
          !task.snapshotHash ||
          !(task.payload instanceof Uint8Array) ||
          task.payload.byteLength === 0 ||
          task.payload.byteLength > PHYSICS_SOLVER_MAX_PAYLOAD_BYTES ||
          [...this.participants.values()].some((owner) =>
            [...owner.queued, ...owner.reading, ...owner.completing, ...owner.outputs].some(
              (v) => v.taskId === task.taskId,
            ),
          )
        )
          return fail(
            'fixed-input-invalid',
            task.entity,
            'invalid, duplicate or oversized solver task',
          );
        if (recordCount(record) >= input.capacity) {
          record.counters.backpressure++;
          return fail(
            'fixed-operation-unavailable',
            task.entity,
            'solver input/output queue is full; drain or cancel before resubmitting',
          );
        }
        record.queued.push(Object.freeze({ ...task, payload: task.payload.slice() }));
        record.counters.accepted++;
        return ok(undefined);
      },
      cancel: (taskId) => {
        if (record.reading.some((task) => task.taskId === taskId)) {
          if (!record.cancelled.has(taskId)) record.counters.cancelled++;
          record.cancelled.add(taskId);
          return true;
        }
        const pending = record.queued.find((task) => task.taskId === taskId);
        if (pending) this.releaseTask(record, pending);
        const size = recordCount(record, false);
        record.queued = dropTask(record.queued, taskId);
        record.completing = dropTask(record.completing, taskId);
        record.outputs = dropTask(record.outputs, taskId);
        const removed = size !== recordCount(record, false);
        if (removed) record.counters.cancelled++;
        return removed;
      },
      drain: () => record.outputs.splice(0),
      inspect: () =>
        Object.freeze({
          queued: record.queued.length,
          awaitingCompletion: record.completing.length + record.reading.length,
          outputs: record.outputs.length,
          ...record.counters,
        }),
      dispose: () => {
        if (record.disposed) return;
        record.disposed = true;
        for (const task of record.reading) record.cancelled.add(task.taskId);
        for (const task of record.queued) this.releaseTask(record, task);
        // In-flight payloads stay retained until the worker acknowledges its read.
        record.queued = [];
        record.completing = [];
        record.outputs = [];
        if (record.reading.length === 0) this.participants.delete(input.id);
      },
    });
  }

  preSimulate(context: PhysicsSolverStepContext): void {
    for (const record of this.participants.values()) {
      if (record.disposed || record.input.workerUrl !== undefined) continue;
      const queued = record.queued;
      record.queued = [];
      for (const task of queued) {
        if (task.solveStep > context.solveStep) {
          record.queued.push(task);
          continue;
        }
        const { payload: _payload, ...identity } = task;
        let result: PhysicsSolverOutput['result'];
        const dynamics = context.getBodyDynamics(task.entity);
        if (
          task.solveStep !== context.solveStep ||
          !dynamics.ok ||
          dynamics.value.generation !== task.entityGeneration ||
          dynamics.value.completedStep !== task.sourceStep
        ) {
          record.counters.stale++;
          result = err(
            new PhysicsFixedError('fixed-step-stale', {
              entity: task.entity,
              reason: 'solver task no longer matches its exact source/body/solve fence',
              expected: context.solveStep,
              actual: task.solveStep,
            }),
          );
        } else {
          record.counters.consumed++;
          try {
            const computed =
              record.input.preSimulate?.(task, context) ??
              fail(
                'fixed-input-invalid',
                task.entity,
                'worker-only participant cannot execute inline',
              );
            result = computed.ok ? ok(computed.value.slice()) : computed;
          } catch (cause) {
            result = fail(
              'fixed-input-invalid',
              task.entity,
              `solver participant failed: ${String(cause)}`,
            );
          }
        }
        this.releaseTask(record, task);
        record.completing.push(
          Object.freeze({
            ...identity,
            outputTimestampSeconds: context.timestampSeconds,
            completedStep: context.solveStep,
            inputReleased: true,
            result,
          }),
        );
      }
    }
  }

  complete(step: number): void {
    if (this.participants.size === 0) return;
    for (const record of this.participants.values()) {
      const completing = record.completing;
      if (completing.length === 0) continue;
      let writeIdx = 0;
      for (let i = 0; i < completing.length; i++) {
        const output = completing[i] as PhysicsSolverOutput;
        if (output.completedStep === step) record.outputs.push(output);
        else if (output.completedStep > step) completing[writeIdx++] = output;
      }
      completing.length = writeIdx;
    }
  }

  takeWorkerTasks(solveStep: number): readonly PhysicsSolverTask[] {
    const tasks: PhysicsSolverTask[] = [];
    for (const record of this.participants.values()) {
      if (!record.input.workerUrl || record.disposed) continue;
      const ready = record.queued.filter((task) => task.solveStep <= solveStep);
      record.reading.push(...ready);
      tasks.push(...ready.map((task) => ({ ...task, payload: task.payload.slice() })));
      record.counters.consumed += ready.length;
      record.queued = record.queued.filter((task) => task.solveStep > solveStep);
    }
    return tasks;
  }

  acknowledgeWorker(outputs: readonly PhysicsSolverOutput[]): void {
    for (const record of this.participants.values()) {
      for (const task of record.reading) {
        this.releaseTask(record, task);
        const output = outputs.find(
          (value) =>
            value.taskId === task.taskId &&
            value.entity === task.entity &&
            value.snapshotHash === task.snapshotHash,
        );
        if (output && !record.cancelled.has(task.taskId) && !record.disposed)
          record.completing.push(output);
        else record.counters.stale++;
      }
      record.reading = [];
      record.cancelled.clear();
      if (record.disposed) this.participants.delete(record.input.id);
    }
  }

  dispose(): void {
    for (const record of this.participants.values())
      for (const task of [...record.queued, ...record.reading]) task.payload.fill(0);
    this.participants.clear();
  }
}

export class SolverWorkerDriver {
  private readonly worker: Worker;
  private readonly ready: Promise<void>;
  private resolveReady!: () => void;
  private rejectReady!: (cause: unknown) => void;
  private pending:
    | {
        sequence: number;
        resolve(value: RapierSolverWorkerResponse): void;
        reject(cause: unknown): void;
      }
    | undefined;
  private disposed = false;
  private readonly readyTimeout: ReturnType<typeof setTimeout>;

  constructor(url: string) {
    this.ready = new Promise((resolve, reject) => {
      this.resolveReady = resolve;
      this.rejectReady = reject;
    });
    this.worker = new Worker(new URL('./solver-worker-entry.mjs', import.meta.url), {
      type: 'module',
      name: 'forgeax-physics-solver',
    });
    this.readyTimeout = setTimeout(
      () => this.fail(new Error('Physics solver worker initialization timed out')),
      30_000,
    );
    this.worker.postMessage({ kind: 'initialize', processorModuleUrl: url });
    void this.ready.catch(() => undefined);
    this.worker.onmessage = ({ data }) => {
      if (data.kind === 'ready') {
        clearTimeout(this.readyTimeout);
        this.resolveReady();
        return;
      }
      if (data.kind === 'initialize-failed') {
        this.fail(new Error(data.reason));
        return;
      }
      const pending = this.pending;
      if (!pending || pending.sequence !== data.sequence) return;
      this.pending = undefined;
      if (data.kind === 'failed') pending.reject(new Error(data.reason));
      else pending.resolve(data as RapierSolverWorkerResponse);
    };
    this.worker.onerror = (event) => this.fail(new Error(event.message));
  }

  private fail(error: Error): void {
    if (this.disposed) return;
    this.disposed = true;
    clearTimeout(this.readyTimeout);
    this.rejectReady(error);
    this.pending?.reject(error);
    this.pending = undefined;
    this.worker.terminate();
  }

  async step(request: RapierSolverWorkerRequest): Promise<RapierSolverWorkerResponse> {
    await this.ready;
    if (this.disposed || this.pending) throw new Error('Physics solver worker is unavailable');
    const completed = new Promise<RapierSolverWorkerResponse>((resolve, reject) => {
      this.pending = { sequence: request.sequence, resolve, reject };
    });
    this.worker.postMessage(request, [request.snapshot.buffer as ArrayBuffer]);
    const response = await completed;
    return {
      ...response,
      outputs: response.outputs.map((output) => ({
        ...output,
        result: output.result.ok
          ? ok(output.result.value)
          : err(new PhysicsFixedError(output.result.error.code, output.result.error.detail)),
      })),
    };
  }

  dispose(): void {
    this.fail(new Error('Physics solver worker was disposed'));
  }
}
