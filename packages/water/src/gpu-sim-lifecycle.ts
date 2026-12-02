import { err, ok, type Result } from '@forgeax/engine-types';
import type {
  WaterAdvancedCompletion,
  WaterAdvancedError,
  WaterAdvancedTextureReadback,
} from './advanced-simulation.js';
import type { Vec2, Vec3 } from './contracts.js';
import { safeInt } from './validation-schema.js';

const nonnegInt = safeInt();

export function freezeTree<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freezeTree(child);
    Object.freeze(value);
  }
  return value;
}

export function immutableClone<T>(value: T): T {
  return freezeTree(structuredClone(value));
}

export const copy2 = (value: Vec2): Vec2 => Object.freeze([value[0], value[1]]);
export const copy3 = (value: Vec3): Vec3 => Object.freeze([value[0], value[1], value[2]]);

export function isValidCompletion(completion: WaterAdvancedCompletion): boolean {
  return (
    nonnegInt(completion.frameId) &&
    nonnegInt(completion.deviceGeneration) &&
    nonnegInt(completion.graphGeneration)
  );
}

export function sameCompletion(
  left: WaterAdvancedCompletion,
  right: WaterAdvancedCompletion,
): boolean {
  return (
    left.frameId === right.frameId &&
    left.deviceGeneration === right.deviceGeneration &&
    left.graphGeneration === right.graphGeneration
  );
}

/** Shared generation, submission/completion sequence, and stage-readback bookkeeping. */
export class AdvancedSimLifecycle<TFrame, TReadback = WaterAdvancedTextureReadback> {
  generation = 1;
  sequence = 0;
  submittedSequence = 0;
  completedSequence = 0;
  enabled = true;
  resetFlag = true;
  pending: TFrame | undefined;
  completion: WaterAdvancedCompletion | undefined;
  readbacks: readonly TReadback[] = [];
  readbackError: WaterAdvancedError | undefined;

  constructor(
    readonly recipeGuid: string,
    private readonly errorHint: string,
  ) {}

  failure(code: WaterAdvancedError['code'], expected: string, cause?: unknown): WaterAdvancedError {
    return Object.freeze({
      code,
      expected,
      hint: this.errorHint,
      detail: Object.freeze({
        recipeGuid: this.recipeGuid,
        generation: this.generation,
        ...(cause === undefined ? {} : { cause }),
      }),
    });
  }

  nextSequence(): number {
    return ++this.sequence;
  }

  clearReadbacks(): void {
    this.readbacks = [];
    this.readbackError = undefined;
    this.pending = undefined;
  }

  resetCycle(): void {
    this.pending = undefined;
    this.readbacks = [];
    this.completion = undefined;
    this.readbackError = undefined;
  }

  bumpGeneration(): void {
    this.generation++;
    this.resetCycle();
  }

  recordCompletion(sequence: number, completion: WaterAdvancedCompletion): boolean {
    if (sequence <= this.completedSequence) return false;
    this.completedSequence = sequence;
    this.completion = Object.freeze({ ...completion });
    return true;
  }

  markReadbacksUnavailable(expected: string, cause?: unknown): WaterAdvancedError {
    const error = this.failure('water-advanced-readback-unavailable', expected, cause);
    this.readbackError = error;
    return error;
  }

  acceptStageReadbacks(
    readbacks: readonly WaterAdvancedTextureReadback[],
    expectedCompletion: WaterAdvancedCompletion | undefined,
    mapRow: (row: WaterAdvancedTextureReadback) => TReadback,
    staleExpected: string,
    unavailableExpected: string,
    onValidated?: () => void,
  ): Result<readonly TReadback[], WaterAdvancedError> {
    if (
      !expectedCompletion ||
      readbacks.some((row) => !sameCompletion(row.completion, expectedCompletion))
    )
      return err(this.failure('water-advanced-stale-generation', staleExpected));
    onValidated?.();
    if (readbacks.length === 0)
      return err(
        this.markReadbacksUnavailable(unavailableExpected, {
          reason: 'no-feature-texture-observations',
        }),
      );
    this.readbackError = undefined;
    const captured = structuredClone(readbacks.map(mapRow));
    this.readbacks = captured;
    return ok(captured);
  }

  textureReadbacks(): readonly TReadback[] {
    return structuredClone(this.readbacks);
  }
}
