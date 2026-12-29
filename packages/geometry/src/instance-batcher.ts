import type { Mat4 } from '@forgeax/engine-math';
import { type AssetError, err, ok, type Result } from '@forgeax/engine-types';
import {
  composeBetweenMatrix,
  composeTrsMatrix,
  type GeometryTransformTRS,
  type OrientGeometryBetweenOptions,
} from './batch-transform';
import { geometryError } from './geometry-error';

type Triple = readonly [number, number, number];

/** Optional per-instance color tint and custom float payload. */
export interface InstanceAttributes {
  /** Linear RGB multiplier. Untinted instances use white in a mixed batch. */
  readonly color?: Triple;
  /** Per-instance custom f32 payload; length must match `numCustomDataFloats`. */
  readonly customData?: readonly number[];
}

/** Optional configuration matching `@forgeax/engine/render`'s `Instances` component fields. */
export interface InstanceBatcherOptions {
  /** Number of per-instance custom f32 floats (`>= 0`, integer; default `0`). */
  readonly numCustomDataFloats?: number;
  /** Deterministic u32 seed for `Instances.randomSeed` (`0` derives from entity handle). */
  readonly randomSeed?: number;
}

/** Compact, independently owned local matrices and optional attributes for one Instances component. */
export interface InstanceBatchData {
  readonly transforms: Float32Array;
  readonly colors?: Float32Array;
  readonly numCustomDataFloats?: number;
  readonly customData?: Float32Array;
  readonly randomSeed?: number;
}

/** Accumulate placements of one shared mesh without baking or duplicating its vertices. */
export class InstanceBatcher {
  private matrices = new Float32Array(0);
  private tints: Float32Array | undefined;
  private custom: Float32Array | undefined;
  private readonly numCustomDataFloats: number;
  private readonly randomSeed: number | undefined;
  private size = 0;

  constructor(options: InstanceBatcherOptions = {}) {
    const numCustom = options.numCustomDataFloats ?? 0;
    if (!Number.isSafeInteger(numCustom) || numCustom < 0) {
      throw new RangeError('numCustomDataFloats must be a non-negative integer');
    }
    if (
      options.randomSeed !== undefined &&
      (!Number.isSafeInteger(options.randomSeed) ||
        options.randomSeed < 0 ||
        options.randomSeed > 0xffffffff)
    ) {
      throw new RangeError('randomSeed must be a uint32 integer in [0, 0xffffffff]');
    }
    this.numCustomDataFloats = numCustom;
    this.randomSeed = options.randomSeed;
  }

  /** Append a local TRS. Rotation accepts a quaternion or intrinsic Euler angles in radians. */
  add(placement: GeometryTransformTRS & InstanceAttributes): Result<this, AssetError> {
    const matrix = composeTrsMatrix(placement);
    if (!matrix.ok) return matrix;
    return this.append(matrix.value, placement.color, placement.customData);
  }

  /** Stretch a centered unit mesh between two points in the entity's local space. */
  addBetween(
    from: Triple,
    to: Triple,
    options: OrientGeometryBetweenOptions & InstanceAttributes = {},
  ): Result<this, AssetError> {
    const matrix = composeBetweenMatrix(from, to, options);
    if (!matrix.ok) return matrix;
    return this.append(matrix.value, options.color, options.customData);
  }

  count(): number {
    return this.size;
  }

  /** Return a snapshot. The caller may edit the arrays or transfer their buffers. */
  build(): InstanceBatchData {
    const transforms = this.matrices.slice(0, this.size * 16);
    const stride = this.numCustomDataFloats;
    return {
      transforms,
      ...(this.tints !== undefined ? { colors: this.tints.slice(0, this.size * 3) } : {}),
      ...(stride > 0
        ? {
            numCustomDataFloats: stride,
            customData:
              this.custom !== undefined
                ? this.custom.slice(0, this.size * stride)
                : new Float32Array(this.size * stride),
          }
        : {}),
      ...(this.randomSeed !== undefined ? { randomSeed: this.randomSeed } : {}),
    };
  }

  /** Reuse matrix/custom capacity and reset the optional color channel. */
  clear(): void {
    this.size = 0;
    this.tints = undefined;
  }

  private validatePayload(
    matrix: Mat4,
    color: Triple | undefined,
    customData: readonly number[] | undefined,
  ): AssetError | undefined {
    if (!matrix.every(Number.isFinite)) {
      return geometryError('transform', 'matrix must fit in finite f32 values');
    }
    if (
      color !== undefined &&
      (color.length !== 3 ||
        !finiteFloat(color[0]) ||
        !finiteFloat(color[1]) ||
        !finiteFloat(color[2]))
    ) {
      return geometryError('color', 'expected three finite f32 multipliers');
    }
    if (customData !== undefined) {
      if (this.numCustomDataFloats === 0) {
        return geometryError(
          'customData',
          'configure numCustomDataFloats > 0 on InstanceBatcher to attach customData',
        );
      }
      if (customData.length !== this.numCustomDataFloats) {
        return geometryError(
          'customData',
          `expected ${this.numCustomDataFloats} finite f32 values, got ${customData.length}`,
        );
      }
      for (let i = 0; i < customData.length; i++) {
        if (!finiteFloat(customData[i] as number)) {
          return geometryError('customData', 'all customData values must fit in finite f32');
        }
      }
    }
    return undefined;
  }

  private ensureCapacity(): void {
    if (this.size * 16 < this.matrices.length) return;
    const capacity = Math.max(8, this.size * 2);
    const matrices = new Float32Array(capacity * 16);
    matrices.set(this.matrices);
    this.matrices = matrices;
    if (this.tints !== undefined) {
      const tints = new Float32Array(capacity * 3);
      tints.set(this.tints);
      this.tints = tints;
    }
    if (this.numCustomDataFloats > 0) {
      const nextCustom = new Float32Array(capacity * this.numCustomDataFloats);
      if (this.custom !== undefined) nextCustom.set(this.custom);
      this.custom = nextCustom;
    }
  }

  private append(
    matrix: Mat4,
    color: Triple | undefined,
    customData: readonly number[] | undefined,
  ): Result<this, AssetError> {
    const failure = this.validatePayload(matrix, color, customData);
    if (failure !== undefined) return err(failure);

    this.ensureCapacity();

    const colorOffset = this.size * 3;
    if (color !== undefined) {
      if (!this.tints) {
        this.tints = new Float32Array((this.matrices.length / 16) * 3);
        this.tints.fill(1, 0, colorOffset);
      }
      this.tints.set(color, colorOffset);
    } else {
      this.tints?.fill(1, colorOffset, colorOffset + 3);
    }

    if (this.numCustomDataFloats > 0 && this.custom !== undefined) {
      const customOffset = this.size * this.numCustomDataFloats;
      if (customData !== undefined) {
        this.custom.set(customData, customOffset);
      } else {
        this.custom.fill(0, customOffset, customOffset + this.numCustomDataFloats);
      }
    }

    this.matrices.set(matrix, this.size * 16);
    this.size++;
    return ok(this);
  }
}

function finiteFloat(value: number): boolean {
  return Number.isFinite(value) && Number.isFinite(Math.fround(value));
}
