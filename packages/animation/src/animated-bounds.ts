/** Import-time enclosure of linear/step TRS animation, including the intervals between keys. */
export interface AnimatedBoundsNode {
  readonly parent: number | null;
  readonly translation: ArrayLike<number>;
  readonly rotation: ArrayLike<number>;
  readonly scale: ArrayLike<number>;
}
export interface AnimatedBoundsChannel {
  readonly node: number;
  readonly property: 'translation' | 'rotation' | 'scale';
  readonly values: ArrayLike<number>;
  readonly interpolation: 'LINEAR' | 'STEP';
}
export interface AnimatedBoundsMesh {
  readonly node: number;
  readonly positions: ArrayLike<number>;
  readonly joints: ArrayLike<number>;
  readonly weights: ArrayLike<number>;
  readonly weightDenominator?: 1 | 255 | 65535;
  /** Absolute position-delta envelope across the imported morph weight closure. */
  readonly morphExtent?: ArrayLike<number> | undefined;
}
/** Absolute displacement per component, rounded once after summing the targets. */
export function morphPositionExtent(
  components: number,
  targets: readonly { readonly position?: ArrayLike<number> }[] | undefined,
  maxWeight: number,
): Float32Array | undefined {
  if (!targets?.length) return undefined;
  const extent = new Float32Array(components);
  for (let i = 0; i < components; i++) {
    let sum = 0;
    for (const target of targets) sum += Math.abs(target.position?.[i] ?? 0) * maxWeight;
    extent[i] = sum;
  }
  return extent;
}
type Box = [number, number, number, number, number, number];
type Range = readonly [number, number];
const empty = (): Box => [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
function union(out: Box, box: Box): void {
  for (let axis = 0; axis < 3; axis++) {
    out[axis] = Math.min(out[axis] ?? NaN, box[axis] ?? NaN);
    out[axis + 3] = Math.max(out[axis + 3] ?? NaN, box[axis + 3] ?? NaN);
  }
}
function multiply(a: Range, b: Range): Range {
  const ll = a[0] * b[0],
    lh = a[0] * b[1],
    hl = a[1] * b[0],
    hh = a[1] * b[1];
  return [Math.min(ll, lh, hl, hh), Math.max(ll, lh, hl, hh)];
}
/** Expand by the transformed box. Bind matrices are packed 4x4; rotations are 3x3. */
function unionLinear(
  out: Box,
  box: Box,
  matrix: ArrayLike<number>,
  offset: number,
  stride: 3 | 4,
): Box {
  for (let axis = 0; axis < 3; axis++) {
    let lo = stride === 4 ? (matrix[offset + 12 + axis] ?? NaN) : 0,
      hi = lo;
    for (let column = 0; column < 3; column++) {
      const coefficient = matrix[offset + column * stride + axis] ?? NaN;
      const lower = (box[column] ?? NaN) * coefficient;
      const upper = (box[column + 3] ?? NaN) * coefficient;
      lo += Math.min(lower, upper);
      hi += Math.max(lower, upper);
    }
    out[axis] = Math.min(out[axis] ?? NaN, lo);
    out[axis + 3] = Math.max(out[axis + 3] ?? NaN, hi);
  }
  return out;
}
function rotationMatrix(q: ArrayLike<number>, inverse: boolean): number[] {
  const length = Math.hypot(q[0] ?? NaN, q[1] ?? NaN, q[2] ?? NaN, q[3] ?? NaN);
  if (!(length > 0)) return Array(9).fill(NaN);
  const sign = inverse ? -1 : 1;
  const x = ((q[0] ?? NaN) / length) * sign,
    y = ((q[1] ?? NaN) / length) * sign,
    z = ((q[2] ?? NaN) / length) * sign,
    w = (q[3] ?? NaN) / length;
  return [
    1 - 2 * (y * y + z * z),
    2 * (x * y + z * w),
    2 * (x * z - y * w),
    2 * (x * y - z * w),
    1 - 2 * (x * x + z * z),
    2 * (y * z + x * w),
    2 * (x * z + y * w),
    2 * (y * z - x * w),
    1 - 2 * (x * x + y * y),
  ];
}
interface NodeEnvelope {
  readonly translation: readonly Range[];
  readonly scale: readonly Range[];
  readonly rotation: ArrayLike<number>;
  readonly animatedRotation: boolean;
}
function boxRadius(box: Box): number {
  return Math.hypot(
    ...[0, 1, 2].map((axis) =>
      Math.max(Math.abs(box[axis] ?? NaN), Math.abs(box[axis + 3] ?? NaN)),
    ),
  );
}
interface BoundedBox {
  readonly box: Box;
  readonly radius: number;
}
function transform(bound: BoundedBox, node: NodeEnvelope, inverse: boolean): BoundedBox {
  let out: Box = [...bound.box];
  let radius = bound.radius;
  const translate = (subtract: boolean): void => {
    radius += Math.hypot(
      ...node.translation.map((range) => Math.max(Math.abs(range[0]), Math.abs(range[1]))),
    );
    for (let axis = 0; axis < 3; axis++) {
      const range = node.translation[axis] ?? [NaN, NaN];
      out[axis] = (out[axis] ?? NaN) + (subtract ? -range[1] : range[0]);
      out[axis + 3] = (out[axis + 3] ?? NaN) + (subtract ? -range[0] : range[1]);
    }
  };
  const scale = (invert: boolean): void => {
    radius *= Math.max(
      ...node.scale.map((range) =>
        invert
          ? 1 / Math.min(Math.abs(range[0]), Math.abs(range[1]))
          : Math.max(Math.abs(range[0]), Math.abs(range[1])),
      ),
    );
    for (let axis = 0; axis < 3; axis++) {
      let range = node.scale[axis] ?? [NaN, NaN];
      if (invert)
        range = range[0] <= 0 && range[1] >= 0 ? [NaN, NaN] : [1 / range[1], 1 / range[0]];
      const result = multiply([out[axis] ?? NaN, out[axis + 3] ?? NaN], range);
      out[axis] = result[0];
      out[axis + 3] = result[1];
    }
  };
  const rotate = (): void => {
    if (node.animatedRotation) {
      // A unit-quaternion interpolation stays on the rotation group. Enclosing
      // the complete orbit avoids the missed extrema of frame/key sampling.
      radius = Math.min(radius, boxRadius(out));
      out = [-radius, -radius, -radius, radius, radius, radius];
    } else out = unionLinear(empty(), out, rotationMatrix(node.rotation, inverse), 0, 3);
  };
  if (inverse) {
    translate(true);
    rotate();
    scale(true);
  } else {
    scale(false);
    rotate();
    translate(false);
  }
  return { box: out, radius: Math.min(radius, boxRadius(out)) };
}

function readInfluenceWeight(raw: number | undefined, denominator: number): number {
  const weight = raw ?? NaN;
  return denominator === 1 ? weight : Math.fround(weight / denominator);
}

function finiteComponents(values: ArrayLike<number>): boolean {
  for (let i = 0; i < values.length; i++) if (!Number.isFinite(values[i])) return false;
  return true;
}

function restRanges(vector: ArrayLike<number>): [number, number][] {
  return [0, 1, 2].map((axis) => {
    const value = vector[axis] ?? NaN;
    return [value, value];
  });
}

/** Each channel expands its source node's interval exactly once. */
function animationEnvelopes(
  nodes: readonly AnimatedBoundsNode[],
  channels: readonly AnimatedBoundsChannel[],
) {
  const envelopes = nodes.map((node) => ({
    translation: restRanges(node.translation),
    scale: restRanges(node.scale),
    rotation: node.rotation,
    animatedRotation: false,
  }));
  for (const node of nodes) {
    if (
      !finiteComponents(node.translation) ||
      !finiteComponents(node.scale) ||
      !finiteComponents(node.rotation) ||
      Math.hypot(...Array.from(node.rotation)) === 0
    )
      return undefined;
  }
  for (const { node, property, values, interpolation } of channels) {
    const target = envelopes[node];
    const rotation = property === 'rotation';
    if (
      !target ||
      (interpolation !== 'LINEAR' && interpolation !== 'STEP') ||
      values.length % (rotation ? 4 : 3) !== 0
    )
      return undefined;
    if (rotation) {
      if (!finiteComponents(values)) return undefined;
      target.animatedRotation = true;
    } else {
      for (let i = 0; i < values.length; i++) {
        const value = values[i] ?? NaN;
        if (!Number.isFinite(value)) return undefined;
        const range = target[property][i % 3];
        if (range) {
          range[0] = Math.min(range[0], value);
          range[1] = Math.max(range[1], value);
        }
      }
    }
  }
  return envelopes;
}

/**
 * Encloses every imported clip and their convex TRS blends in each mesh's local
 * coordinates. Common ancestors cancel before interval propagation. Invalid,
 * singular or incomplete input has no certified bound; the caller retains its
 * explicit author metadata or the renderer's CPU deformation lane.
 */
export function deriveConservativeAnimatedBounds(input: {
  readonly nodes: readonly AnimatedBoundsNode[];
  readonly channels: readonly AnimatedBoundsChannel[];
  readonly jointNodes: readonly number[];
  readonly inverseBindMatrices: ArrayLike<number>;
  readonly meshes: readonly AnimatedBoundsMesh[];
}): Float32Array | undefined {
  const { nodes, channels, jointNodes, inverseBindMatrices, meshes } = input;
  if (
    jointNodes.length === 0 ||
    inverseBindMatrices.length !== jointNodes.length * 16 ||
    meshes.length === 0
  )
    return undefined;
  if (!finiteComponents(inverseBindMatrices)) return undefined;
  const envelopes = animationEnvelopes(nodes, channels);
  if (!envelopes) return undefined;
  const ancestry = (index: number): number[] | undefined => {
    const chain: number[] = [];
    let current: number | null = index;
    while (current !== null) {
      const node: AnimatedBoundsNode | undefined = nodes[current];
      if (node === undefined || chain.includes(current)) return undefined;
      chain.push(current);
      current = node.parent;
    }
    return chain;
  };
  const result = empty();
  for (const mesh of meshes) {
    const count = mesh.positions.length / 3;
    if (
      !Number.isInteger(count) ||
      mesh.joints.length !== count * 4 ||
      mesh.weights.length !== count * 4
    )
      return undefined;
    const meshChain = ancestry(mesh.node);
    if (meshChain === undefined) return undefined;
    const jointBoxes = jointNodes.map(empty);
    const { weightDenominator: denominator = 1 } = mesh;
    let minWeightSum = Infinity,
      maxWeightSum = 0;
    const local = empty();
    for (let vertex = 0; vertex < count; vertex++) {
      for (let axis = 0; axis < 3; axis++) {
        const lane = vertex * 3 + axis;
        const position = mesh.positions[lane] ?? NaN;
        const extent = mesh.morphExtent?.[lane] ?? 0;
        if (!Number.isFinite(position) || !Number.isFinite(extent) || extent < 0) return undefined;
        local[axis] = position - extent;
        local[axis + 3] = position + extent;
      }
      let sum = 0;
      for (let lane = 0; lane < 4; lane++) {
        const weight = readInfluenceWeight(mesh.weights[vertex * 4 + lane], denominator);
        if (!Number.isFinite(weight) || weight < 0) return undefined;
        sum += weight;
        if (weight === 0) continue;
        const joint = mesh.joints[vertex * 4 + lane] ?? NaN;
        const box = jointBoxes[joint];
        if (!Number.isInteger(joint) || box === undefined) return undefined;
        unionLinear(box, local, inverseBindMatrices, joint * 16, 4);
      }
      if (!(sum > 0)) return undefined;
      minWeightSum = Math.min(minWeightSum, sum);
      maxWeightSum = Math.max(maxWeightSum, sum);
    }
    const meshBounds = empty();
    for (let joint = 0; joint < jointNodes.length; joint++) {
      const jointBox = jointBoxes[joint];
      if (jointBox === undefined) return undefined;
      if (jointBox[0] === Infinity) continue;
      let bound: BoundedBox = { box: jointBox, radius: boxRadius(jointBox) };
      const jointChain = ancestry(jointNodes[joint] ?? NaN);
      if (jointChain === undefined) return undefined;
      const common = jointChain.find((index) => meshChain.includes(index));
      for (const index of jointChain) {
        if (index === common) break;
        const envelope = envelopes[index];
        if (envelope === undefined) return undefined;
        bound = transform(bound, envelope, false);
      }
      const inverseChain = meshChain.slice(
        0,
        common === undefined ? meshChain.length : meshChain.indexOf(common),
      );
      for (const index of inverseChain.reverse()) {
        const envelope = envelopes[index];
        if (envelope === undefined) return undefined;
        bound = transform(bound, envelope, true);
      }
      union(meshBounds, bound.box);
    }
    for (let axis = 0; axis < 3; axis++) {
      const range = multiply(
        [meshBounds[axis] ?? NaN, meshBounds[axis + 3] ?? NaN],
        [minWeightSum, maxWeightSum],
      );
      meshBounds[axis] = range[0];
      meshBounds[axis + 3] = range[1];
    }
    union(result, meshBounds);
  }
  if (!result.every(Number.isFinite)) return undefined;
  // Round outward through Float32 publication and accumulated transform error.
  const margin = Math.max(1, ...result.map(Math.abs)) * 1e-5;
  return Float32Array.from(result.map((value, index) => value + (index < 3 ? -margin : margin)));
}

/** Cubic Hermite intervals lie inside the convex hull of their Bezier control points. */
export function cubicValueEnvelope(
  input: ArrayLike<number>,
  output: ArrayLike<number>,
  width: number,
): Float32Array {
  const values = new Float32Array(input.length * width * 3);
  for (let key = 0; key < input.length; key++) {
    const before = key > 0 ? ((input[key] ?? NaN) - (input[key - 1] ?? NaN)) / 3 : 0;
    const after = key + 1 < input.length ? ((input[key + 1] ?? NaN) - (input[key] ?? NaN)) / 3 : 0;
    for (let c = 0; c < width; c++) {
      const base = key * width * 3 + c,
        value = output[base + width] ?? NaN;
      values[base] = value - before * (output[base] ?? NaN);
      values[base + width] = value;
      values[base + width * 2] = value + after * (output[base + width * 2] ?? NaN);
    }
  }
  return values;
}
