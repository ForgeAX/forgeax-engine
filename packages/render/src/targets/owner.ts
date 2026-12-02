import type { RenderError } from '../errors/render';
import type { RenderResult } from '../render-contract';
import {
  invalidTargetState,
  type RenderTarget,
  type RenderTargetDescriptor,
  targetOperationFailed,
} from './contracts';

type RenderTargetOwnerState = 'uninitialized' | 'candidate' | 'active' | 'rebuilding' | 'destroyed';

interface RenderTargetPhysicalCandidate {
  readonly generation: number;
  readonly descriptor: RenderTargetDescriptor;
}

export interface RenderTargetOwnerInspection {
  readonly token: RenderTarget;
  readonly state: RenderTargetOwnerState;
  readonly generation: number;
  readonly descriptor: RenderTargetDescriptor;
  readonly candidate?: RenderTargetPhysicalCandidate;
}

interface RenderTargetOwnerOptions {
  readonly rendererId: symbol;
  readonly getGeneration: () => number;
}

export interface RenderTargetOwner {
  create(descriptor: RenderTargetDescriptor): RenderResult<RenderTarget, RenderError>;
  stage(
    target: RenderTarget,
    descriptor?: RenderTargetDescriptor,
  ): RenderResult<RenderTargetPhysicalCandidate, RenderError>;
  promote(target: RenderTarget, generation: number): RenderResult<void, RenderError>;
  rejectCandidate(
    target: RenderTarget,
    generation: number,
    stage: 'allocation' | 'compile' | 'write' | 'submit',
  ): RenderResult<void, RenderError>;
  beginRecovery(target: RenderTarget, generation: number): RenderResult<void, RenderError>;
  finishRecovery(target: RenderTarget): RenderResult<void, RenderError>;
  retire(target: RenderTarget, generation: number): RenderResult<void, RenderError>;
  destroy(target: RenderTarget): RenderResult<void, RenderError>;
  inspect(target: RenderTarget): RenderResult<RenderTargetOwnerInspection, RenderError>;
}

interface TargetState {
  readonly target: RenderTarget;
  readonly rendererId: symbol;
  state: RenderTargetOwnerState;
  generation: number;
  descriptor: RenderTargetDescriptor;
  candidate: RenderTargetPhysicalCandidate | undefined;
  candidateBaseState: 'active' | 'uninitialized';
  retiredGenerations: Set<number>;
}

const frozenDescriptor = (descriptor: RenderTargetDescriptor): RenderTargetDescriptor =>
  Object.freeze({ ...descriptor });

const invalid = (
  operation: 'inspect' | 'resize' | 'source' | 'readback' | 'destroy',
  reason: 'foreign-renderer' | 'destroyed' | 'uninitialized' | 'generation-mismatch',
  state: RenderTargetOwnerState,
  generation: number,
) => invalidTargetState({ operation, reason, state, generation });

export function createRenderTargetOwner(options: RenderTargetOwnerOptions): RenderTargetOwner {
  const targets = new WeakMap<object, TargetState>();
  const OK_VOID: RenderResult<void, RenderError> = { ok: true, value: undefined };
  const mismatch = (state: TargetState) =>
    invalid('resize', 'generation-mismatch', state.state, state.generation);
  const withTarget = <T>(
    target: RenderTarget,
    operation: 'inspect' | 'resize' | 'source' | 'readback' | 'destroy',
    run: (state: TargetState) => RenderResult<T, RenderError>,
    allowDestroyed = false,
  ): RenderResult<T, RenderError> => {
    const state = targets.get(target as object);
    if (state === undefined) return invalid(operation, 'foreign-renderer', 'destroyed', 0);
    if (state.rendererId !== options.rendererId)
      return invalid(operation, 'foreign-renderer', state.state, state.generation);
    if (!allowDestroyed && state.state === 'destroyed')
      return invalid(operation, 'destroyed', state.state, state.generation);
    return run(state);
  };

  return {
    create(descriptor) {
      const target = Object.freeze({}) as RenderTarget;
      targets.set(target as object, {
        target,
        rendererId: options.rendererId,
        state: 'uninitialized',
        generation: options.getGeneration(),
        descriptor: frozenDescriptor(descriptor),
        candidate: undefined,
        candidateBaseState: 'uninitialized',
        retiredGenerations: new Set(),
      });
      return { ok: true, value: target };
    },
    stage: (target, descriptor) =>
      withTarget<RenderTargetPhysicalCandidate>(target, 'resize', (state) => {
        if (state.state === 'rebuilding') return mismatch(state);
        if (state.state !== 'candidate')
          state.candidateBaseState = state.state === 'active' ? 'active' : 'uninitialized';
        const candidate = Object.freeze({
          generation: Math.max(options.getGeneration(), state.generation),
          descriptor: frozenDescriptor(descriptor ?? state.descriptor),
        });
        state.candidate = candidate;
        state.state = 'candidate';
        return { ok: true, value: candidate };
      }),
    promote: (target, generation) =>
      withTarget(target, 'resize', (state) => {
        if (state.candidate?.generation !== generation) return mismatch(state);
        state.descriptor = state.candidate.descriptor;
        state.generation = generation;
        state.candidate = undefined;
        state.state = 'active';
        return OK_VOID;
      }),
    rejectCandidate: (target, generation, stage) =>
      withTarget(target, 'resize', (state) => {
        if (state.candidate?.generation !== generation) return mismatch(state);
        state.candidate = undefined;
        state.state = state.candidateBaseState;
        return targetOperationFailed({
          operation: 'resize',
          stage,
          generation,
          cause: new Error(`candidate ${generation} failed during ${stage}`),
          recovery: state.state === 'uninitialized' ? 'retry' : 'retain-last-known-good',
        });
      }),
    beginRecovery: (target, generation) =>
      withTarget(target, 'resize', (state) => {
        if (
          state.state === 'rebuilding' ||
          generation <= Math.max(state.generation, state.candidate?.generation ?? 0)
        )
          return mismatch(state);
        state.generation = generation;
        state.descriptor = state.candidate?.descriptor ?? state.descriptor;
        state.candidate = undefined;
        state.state = 'rebuilding';
        return OK_VOID;
      }),
    finishRecovery: (target) =>
      withTarget(target, 'resize', (state) => {
        if (state.state !== 'rebuilding') return mismatch(state);
        state.state = 'uninitialized';
        return OK_VOID;
      }),
    retire: (target, generation) =>
      withTarget(target, 'destroy', (state) => {
        state.retiredGenerations.add(generation);
        return OK_VOID;
      }),
    destroy: (target) =>
      withTarget(
        target,
        'destroy',
        (state) => {
          if (state.state !== 'destroyed') {
            state.candidate = undefined;
            state.state = 'destroyed';
          }
          return OK_VOID;
        },
        true,
      ),
    inspect: (target) =>
      withTarget(target, 'inspect', (state) => ({
        ok: true,
        value: Object.freeze({
          token: state.target,
          state: state.state,
          generation: state.generation,
          descriptor: state.descriptor,
          ...(state.candidate === undefined ? {} : { candidate: state.candidate }),
        }),
      })),
  };
}
