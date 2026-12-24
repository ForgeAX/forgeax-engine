import type { Mat4 } from '@forgeax/engine-math';
import { type AssetError, err, ok, type Result } from '@forgeax/engine-types';
import { geometryError } from './contour';
import {
  composeBetweenMatrix,
  composeTrsMatrix,
  type GeometryTransformTRS,
  type OrientGeometryBetweenOptions,
} from './mesh-ops';

type Triple = readonly [number, number, number];
interface Tint {
  /** Linear RGB multiplier. Untinted instances use white in a mixed batch. */
  readonly color?: Triple;
}

/** Compact, independently owned local matrices and optional tints for one Instances component. */
interface InstanceBatchData {
  readonly transforms: Float32Array;
  readonly colors?: Float32Array;
}

/** Accumulate placements of one shared mesh without baking or duplicating its vertices. */
export class InstanceBatcher {
  private matrices = new Float32Array(0);
  private tints: Float32Array | undefined;
  private size = 0;

  /** Append a local TRS. Rotation accepts a quaternion or intrinsic Euler angles in radians. */
  add(placement: GeometryTransformTRS & Tint): Result<this, AssetError> {
    const matrix = composeTrsMatrix(placement);
    if (!matrix.ok) return matrix;
    return this.append(matrix.value, placement.color);
  }

  /** Stretch a centered unit mesh between two points in the entity's local space. */
  addBetween(
    from: Triple,
    to: Triple,
    options: OrientGeometryBetweenOptions & Tint = {},
  ): Result<this, AssetError> {
    const matrix = composeBetweenMatrix(from, to, options);
    if (!matrix.ok) return matrix;
    return this.append(matrix.value, options.color);
  }

  count(): number {
    return this.size;
  }

  /** Return a snapshot. The caller may edit the arrays or transfer their buffers. */
  build(): InstanceBatchData {
    const transforms = this.matrices.slice(0, this.size * 16);
    return this.tints ? { transforms, colors: this.tints.slice(0, this.size * 3) } : { transforms };
  }

  /** Reuse matrix capacity and reset the optional color channel. */
  clear(): void {
    this.size = 0;
    this.tints = undefined;
  }

  private append(matrix: Mat4, color: Triple | undefined): Result<this, AssetError> {
    if (!matrix.every(Number.isFinite)) {
      return err(geometryError('transform', 'matrix must fit in finite f32 values'));
    }
    if (
      color !== undefined &&
      (color.length !== 3 ||
        !finiteFloat(color[0]) ||
        !finiteFloat(color[1]) ||
        !finiteFloat(color[2]))
    ) {
      return err(geometryError('color', 'expected three finite f32 multipliers'));
    }

    if (this.size * 16 === this.matrices.length) {
      const capacity = Math.max(8, this.size * 2);
      const matrices = new Float32Array(capacity * 16);
      matrices.set(this.matrices);
      this.matrices = matrices;
      if (this.tints) {
        const tints = new Float32Array(capacity * 3);
        tints.set(this.tints);
        this.tints = tints;
      }
    }
    const offset = this.size * 3;
    if (color !== undefined) {
      if (!this.tints) {
        this.tints = new Float32Array((this.matrices.length / 16) * 3);
        this.tints.fill(1, 0, offset);
      }
      this.tints.set(color, offset);
    } else {
      this.tints?.fill(1, offset, offset + 3);
    }
    this.matrices.set(matrix, this.size * 16);
    this.size++;
    return ok(this);
  }
}

function finiteFloat(value: number): boolean {
  return Number.isFinite(value) && Number.isFinite(Math.fround(value));
}
