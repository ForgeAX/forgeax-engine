import { err, ok, type Result } from '@forgeax/engine-types';

/** Experimental opaque reference profile. Distances are ray parameters, not normalized lengths. */
export interface RayMeshInstance {
  readonly instanceId: number;
  readonly geometryId: number;
  readonly materialId: number;
  readonly mask: number;
  readonly positions: ArrayLike<number>;
  readonly indices: ArrayLike<number>;
  /** Column-major affine object-to-world transform. */
  readonly transform: ArrayLike<number>;
}

/** Geometry/pose identity shared by traversal and capture; representation settings are separate. */
export function rayGeometryKey(
  instance: Pick<RayMeshInstance, 'instanceId' | 'geometryId' | 'mask' | 'transform'>,
  meshDigest: string,
): string {
  return JSON.stringify([
    instance.instanceId,
    instance.geometryId,
    instance.mask,
    Array.from(instance.transform),
    meshDigest,
  ]);
}

export interface ReferenceRay {
  readonly origin: readonly [number, number, number];
  readonly direction: readonly [number, number, number];
  readonly tMin: number;
  readonly tMax: number;
  readonly mask: number;
}

export interface ReferenceHit {
  readonly instanceId: number;
  readonly geometryId: number;
  readonly primitiveId: number;
  readonly materialId: number;
  readonly t: number;
  readonly barycentrics: readonly [number, number];
  readonly frontFace: boolean;
}

export interface RayReferenceError {
  readonly code: 'ray-reference-invalid' | 'ray-reference-limit' | 'ray-reference-stale';
  readonly expected: string;
  readonly hint: string;
  readonly detail: { readonly cause: string };
}

export const RAY_REFERENCE_LIMIT = 65_536;
// Traversal and expanded Surface attributes stay within the portable 128 MiB binding floor.
export const RAY_REFERENCE_TRIANGLE_LIMIT = 327_680;
export const RAY_TRIANGLE_STRIDE = 80;
export const RAY_NODE_STRIDE = 48;
export const RAY_INPUT_STRIDE = 48;
export const RAY_HIT_STRIDE = 32;

/** Owned f32 world-space snapshot; rebuilding replaces all geometry, masks and identities atomically. */
export interface RayRasterTriangles {
  readonly triangles: Uint8Array;
  readonly triangleCount: number;
}

export interface RayReferenceScene extends RayRasterTriangles {
  readonly nodes: Uint8Array;
}

export function rayReferenceFailure(
  cause: string,
  limit = false,
): Result<never, RayReferenceError> {
  return err({
    code: limit ? 'ray-reference-limit' : 'ray-reference-invalid',
    expected:
      'finite opaque indexed triangles and finite nonzero rays within the reference profile',
    hint: 'Inspect the input; rebuild a bounded scene snapshot before submitting queries.',
    detail: { cause },
  });
}

const uint = (value: number, max = 0xffffffff) =>
  Number.isInteger(value) && value >= 0 && value <= max;
export const finite32 = (value: number) =>
  Number.isFinite(value) && Number.isFinite(Math.fround(value));

export function finiteF32Array(values: ArrayLike<number>): boolean {
  for (let i = 0; i < values.length; i++) if (!finite32(values[i] ?? NaN)) return false;
  return true;
}

function finiteAffine(matrix: ArrayLike<number>): boolean {
  return (
    finiteF32Array(matrix) &&
    matrix[3] === 0 &&
    matrix[7] === 0 &&
    matrix[11] === 0 &&
    matrix[15] === 1
  );
}

export interface RayRasterSection {
  readonly indexOffset: number;
  readonly indexCount: number;
}

function triangleRangeValid(first: number, count: number, length: number): boolean {
  return (
    Number.isSafeInteger(first) &&
    first >= 0 &&
    first % 3 === 0 &&
    Number.isSafeInteger(count) &&
    count > 0 &&
    count % 3 === 0 &&
    first + count <= length
  );
}

function buildTriangleBuffer(
  instances: readonly RayMeshInstance[],
): Result<RayRasterTriangles, RayReferenceError> {
  if (instances.length > 1024) return rayReferenceFailure('instance limit exceeded', true);
  const parts: Uint8Array[] = [];
  const ids = new Set<number>();
  let triangleCount = 0;
  for (const instance of instances) {
    if (ids.has(instance.instanceId)) return invalidInstanceIdentity();
    ids.add(instance.instanceId);
    const part = checkedTriangleBuffer(
      instance,
      undefined,
      RAY_REFERENCE_TRIANGLE_LIMIT - triangleCount,
    );
    if (!part.ok) return part;
    parts.push(part.value);
    triangleCount += part.value.byteLength / RAY_TRIANGLE_STRIDE;
  }
  if (parts.length === 1) return ok({ triangles: item(parts, 0), triangleCount });
  // One unreachable dummy row keeps an empty snapshot bindable by WebGPU.
  const triangles = new Uint8Array(Math.max(1, triangleCount) * RAY_TRIANGLE_STRIDE);
  let offset = 0;
  for (const part of parts) {
    triangles.set(part, offset);
    offset += part.byteLength;
  }
  return ok({ triangles, triangleCount });
}

function checkedTriangleBuffer(
  instance: RayMeshInstance,
  section: RayRasterSection | undefined,
  remainingTriangles: number,
) {
  const {
    instanceId,
    geometryId,
    materialId,
    mask,
    positions: p,
    indices,
    transform: m,
  } = instance;
  if (!uint(instanceId, 0xfffffffe) || !uint(geometryId) || !uint(materialId) || !uint(mask, 255))
    return invalidInstanceIdentity();
  const first = section?.indexOffset ?? 0,
    count = section?.indexCount ?? indices.length;
  if (
    p.length === 0 ||
    p.length % 3 !== 0 ||
    !triangleRangeValid(first, count, indices.length) ||
    m.length !== 16
  )
    return rayReferenceFailure('expected nonempty xyz positions, triangle indices, and a mat4');
  if (count / 3 > remainingTriangles) return rayReferenceFailure('triangle limit exceeded', true);
  if (!finiteF32Array(p) || !finiteAffine(m))
    return rayReferenceFailure('positions and affine transforms must be finite f32');
  const det =
    item(m, 0) * (item(m, 5) * item(m, 10) - item(m, 9) * item(m, 6)) -
    item(m, 4) * (item(m, 1) * item(m, 10) - item(m, 9) * item(m, 2)) +
    item(m, 8) * (item(m, 1) * item(m, 6) - item(m, 5) * item(m, 2));
  if (!Number.isFinite(det) || det === 0) return rayReferenceFailure('singular transform');
  return writeTriangleBuffer(instance, first, count);
}

function invalidInstanceIdentity() {
  return rayReferenceFailure('instance identities must be unique; IDs are u32 and masks are u8');
}

function writeTriangleBuffer(instance: RayMeshInstance, first: number, count: number) {
  const { positions, indices, transform } = instance;
  const bytes = new Uint8Array((count / 3) * RAY_TRIANGLE_STRIDE);
  const out = new DataView(bytes.buffer);
  for (
    let index = first, base = 0;
    index < first + count;
    index += 3, base += RAY_TRIANGLE_STRIDE
  ) {
    let valid = true;
    for (let vertex = 0; vertex < 3; vertex++) {
      const id = item(indices, index + vertex);
      if (!uint(id) || id * 3 + 2 >= positions.length)
        return rayReferenceFailure('index outside positions');
      const x = item(positions, id * 3),
        y = item(positions, id * 3 + 1),
        z = item(positions, id * 3 + 2);
      for (let axis = 0; axis < 3; axis++) {
        const world = Math.fround(
          item(transform, axis) * x +
            item(transform, 4 + axis) * y +
            item(transform, 8 + axis) * z +
            item(transform, 12 + axis),
        );
        if (!Number.isFinite(world)) valid = false;
        out.setFloat32(base + vertex * 16 + axis * 4, world, true);
      }
    }
    if (!valid) return rayReferenceFailure('world position overflow');
    const x = out.getFloat32(base, true),
      y = out.getFloat32(base + 4, true),
      z = out.getFloat32(base + 8, true);
    const abx = out.getFloat32(base + 16, true) - x,
      aby = out.getFloat32(base + 20, true) - y,
      abz = out.getFloat32(base + 24, true) - z;
    const acx = out.getFloat32(base + 32, true) - x,
      acy = out.getFloat32(base + 36, true) - y,
      acz = out.getFloat32(base + 40, true) - z;
    // Degenerate primitives keep their source identities with zero traversal coverage.
    const degenerate =
      aby * acz === abz * acy && abz * acx === abx * acz && abx * acy === aby * acx;
    out.setUint32(base + 48, instance.instanceId, true);
    out.setUint32(base + 52, instance.geometryId, true);
    out.setUint32(base + 56, index / 3, true);
    out.setUint32(base + 60, instance.materialId, true);
    out.setUint32(base + 64, degenerate ? 0 : instance.mask, true);
  }
  return ok(bytes);
}

/** Reorder complete GPU rows in place; the BVH no longer needs its permutation. */
function orderTriangleBuffer(triangles: Uint8Array, order: Uint32Array) {
  const words = new Uint32Array(triangles.buffer, triangles.byteOffset, triangles.byteLength / 4);
  const stride = RAY_TRIANGLE_STRIDE / 4;
  const saved = new Uint32Array(stride);
  for (let first = 0; first < order.length; first++) {
    let source = item(order, first);
    if (source === first) continue;
    for (let word = 0; word < stride; word++) saved[word] = item(words, first * stride + word);
    let target = first;
    while (source !== first) {
      words.copyWithin(target * stride, source * stride, (source + 1) * stride);
      order[target] = target;
      target = source;
      source = item(order, target);
    }
    words.set(saved, target * stride);
    order[target] = target;
  }
}

/** Raster submissions keep author primitive order, including the first winner at equal depth. */
export function buildRayRasterTriangles(
  instance: RayMeshInstance,
  section?: RayRasterSection,
): Result<RayRasterTriangles, RayReferenceError> {
  const part = checkedTriangleBuffer(instance, section, RAY_REFERENCE_TRIANGLE_LIMIT);
  return part.ok
    ? ok({ triangles: part.value, triangleCount: part.value.byteLength / RAY_TRIANGLE_STRIDE })
    : part;
}

/** Builds a deterministic binned-SAH BVH in depth-first order. Never borrows caller arrays. */
export function buildRayReferenceScene(
  instances: readonly RayMeshInstance[],
): Result<RayReferenceScene, RayReferenceError> {
  const result = buildTriangleBuffer(instances);
  if (!result.ok) return result;
  const { nodes, order } = buildBinnedBvh(result.value);
  const nodeBytes = new Uint8Array(Math.max(1, nodes.length) * RAY_NODE_STRIDE);
  const nv = new DataView(nodeBytes.buffer);
  nodes.forEach((n, i) => {
    for (let axis = 0; axis < 3; axis++) {
      nv.setFloat32(i * 48 + axis * 4, item(n.min, axis), true);
      nv.setFloat32(i * 48 + 16 + axis * 4, item(n.max, axis), true);
    }
    nv.setUint32(i * 48 + 12, n.escape, true);
    nv.setUint32(i * 48 + 28, n.first, true);
    nv.setUint32(i * 48 + 32, n.count, true);
    nv.setUint32(i * 48 + 36, n.right, true);
    nv.setUint32(i * 48 + 40, n.axis, true);
  });
  orderTriangleBuffer(result.value.triangles, order);
  return ok({ ...result.value, nodes: nodeBytes });
}

const finiteVector = (v: ReferenceRay['origin']) =>
  v.length === 3 && finite32(v[0]) && finite32(v[1]) && finite32(v[2]);

export function packReferenceRays(
  rays: readonly ReferenceRay[],
): Result<Uint8Array, RayReferenceError> {
  if (!rays.length || rays.length > RAY_REFERENCE_LIMIT)
    return rayReferenceFailure('ray count must be 1..65536', true);
  const bytes = new Uint8Array(rays.length * RAY_INPUT_STRIDE),
    view = new DataView(bytes.buffer);
  for (let i = 0; i < rays.length; i++) {
    const { origin, direction, tMin, tMax, mask } = item(rays, i);
    if (
      !finiteVector(origin) ||
      !finiteVector(direction) ||
      direction.every((v) => Math.fround(v) === 0) ||
      !finite32(tMin) ||
      !finite32(tMax) ||
      tMin < 0 ||
      Math.fround(tMax) <= Math.fround(tMin) ||
      !uint(mask, 255)
    )
      return rayReferenceFailure(`invalid ray ${i}`);
    const offset = i * RAY_INPUT_STRIDE;
    for (let axis = 0; axis < 3; axis++) {
      view.setFloat32(offset + axis * 4, item(origin, axis), true);
      view.setFloat32(offset + 16 + axis * 4, item(direction, axis), true);
    }
    view.setFloat32(offset + 12, tMin, true);
    view.setFloat32(offset + 28, tMax, true);
    view.setUint32(offset + 32, mask, true);
  }
  return ok(bytes);
}

/** Independent f64 plane/Gram-matrix oracle: deliberately does not traverse the GPU BVH. */
export function traceReferenceRay(
  scene: RayReferenceScene,
  ray: ReferenceRay,
): ReferenceHit | null {
  const view = new DataView(
    scene.triangles.buffer,
    scene.triangles.byteOffset,
    scene.triangles.byteLength,
  );
  let best: ReferenceHit | null = null;
  for (let i = 0; i < scene.triangleCount; i++) {
    const base = i * 80;
    if (!(view.getUint32(base + 64, true) & ray.mask)) continue;
    const point = (offset: number) =>
      [0, 4, 8].map((a) => view.getFloat32(base + offset + a, true));
    const a = point(0),
      b = point(16),
      c = point(32);
    const ab = sub(b, a),
      ac = sub(c, a),
      normal = cross(ab, ac);
    const denom = dot(normal, ray.direction);
    if (denom === 0) continue;
    const t = dot(normal, sub(a, ray.origin)) / denom;
    if (t < ray.tMin || t > ray.tMax || (best !== null && t >= best.t)) continue;
    const q = ray.origin.map((o, axis) => o + item(ray.direction, axis) * t - item(a, axis));
    const bb = dot(ab, ab),
      cc = dot(ac, ac),
      bc = dot(ab, ac),
      qb = dot(q, ab),
      qc = dot(q, ac);
    const d = bb * cc - bc * bc;
    const u = (qb * cc - qc * bc) / d,
      v = (qc * bb - qb * bc) / d;
    if (u < 0 || v < 0 || u + v > 1) continue;
    best = {
      instanceId: view.getUint32(base + 48, true),
      geometryId: view.getUint32(base + 52, true),
      primitiveId: view.getUint32(base + 56, true),
      materialId: view.getUint32(base + 60, true),
      t,
      barycentrics: [u, v],
      frontFace: denom < 0,
    };
  }
  return best;
}

function sub(a: ArrayLike<number>, b: ArrayLike<number>) {
  return [0, 1, 2].map((i) => item(a, i) - item(b, i));
}
function dot(a: ArrayLike<number>, b: ArrayLike<number>) {
  return item(a, 0) * item(b, 0) + item(a, 1) * item(b, 1) + item(a, 2) * item(b, 2);
}
function cross(a: ArrayLike<number>, b: ArrayLike<number>) {
  return [
    item(a, 1) * item(b, 2) - item(a, 2) * item(b, 1),
    item(a, 2) * item(b, 0) - item(a, 0) * item(b, 2),
    item(a, 0) * item(b, 1) - item(a, 1) * item(b, 0),
  ];
}

// Inputs are validated once; this assertion also protects internal BVH indexing invariants.
function item<T>(values: ArrayLike<T>, index: number): T {
  const value = values[index];
  if (value === undefined)
    throw new RangeError(`reference kernel index ${index} is outside its validated span`);
  return value;
}

interface BvhNode {
  readonly min: number[];
  readonly max: number[];
  /** Index after this subtree; for an inner node's left child it is the right child. */
  escape: number;
  readonly first: number;
  count: number;
  right: number;
  axis: number;
}

const BVH_LEAF_SIZE = 4;
const BVH_BINS = 16;
// Ordered traversal keeps a fixed private stack; the median fallback bounds depth
// to SAH_DEPTH + log2(RAY_REFERENCE_TRIANGLE_LIMIT / BVH_LEAF_SIZE) < 64.
const BVH_SAH_DEPTH = 40;

/** Binned surface-area-heuristic split by centroid; median split when SAH has no choice. */
function buildBinnedBvh(packed: RayRasterTriangles): { nodes: BvhNode[]; order: Uint32Array } {
  const count = packed.triangleCount;
  const data = new DataView(
    packed.triangles.buffer,
    packed.triangles.byteOffset,
    packed.triangles.byteLength,
  );
  const lo = new Float64Array(count * 3);
  const hi = new Float64Array(count * 3);
  const center = new Float64Array(count * 3);
  for (let t = 0; t < count; t++) {
    for (let axis = 0; axis < 3; axis++) {
      const offset = t * RAY_TRIANGLE_STRIDE + axis * 4;
      const a = data.getFloat32(offset, true),
        b = data.getFloat32(offset + 16, true),
        c = data.getFloat32(offset + 32, true);
      lo[t * 3 + axis] = Math.min(a, b, c);
      hi[t * 3 + axis] = Math.max(a, b, c);
      center[t * 3 + axis] = (a + b + c) / 3;
    }
  }
  const order = Uint32Array.from({ length: count }, (_, t) => t);
  const nodes: BvhNode[] = [];
  const area = (min: ArrayLike<number>, max: ArrayLike<number>) => {
    const x = Math.max(0, item(max, 0) - item(min, 0)),
      y = Math.max(0, item(max, 1) - item(min, 1)),
      z = Math.max(0, item(max, 2) - item(min, 2));
    return x * y + y * z + z * x;
  };
  const binLo = new Float64Array(BVH_BINS * 3);
  const binHi = new Float64Array(BVH_BINS * 3);
  const binCount = new Uint32Array(BVH_BINS);
  const rightArea = new Float64Array(BVH_BINS);
  const visit = (start: number, end: number, depth: number): void => {
    const min = [Infinity, Infinity, Infinity],
      max = [-Infinity, -Infinity, -Infinity];
    const cmin = [Infinity, Infinity, Infinity],
      cmax = [-Infinity, -Infinity, -Infinity];
    for (let k = start; k < end; k++) {
      const t = item(order, k);
      for (let axis = 0; axis < 3; axis++) {
        min[axis] = Math.min(item(min, axis), item(lo, t * 3 + axis));
        max[axis] = Math.max(item(max, axis), item(hi, t * 3 + axis));
        cmin[axis] = Math.min(item(cmin, axis), item(center, t * 3 + axis));
        cmax[axis] = Math.max(item(cmax, axis), item(center, t * 3 + axis));
      }
    }
    const node: BvhNode = { min, max, escape: 0, first: start, count: 0, right: 0, axis: 0 };
    nodes.push(node);
    const n = end - start;
    if (n <= BVH_LEAF_SIZE) {
      node.count = n;
      node.escape = nodes.length;
      return;
    }
    let bestAxis = -1,
      bestBin = 0,
      bestCost = Infinity;
    for (let axis = 0; depth < BVH_SAH_DEPTH && axis < 3; axis++) {
      const extent = item(cmax, axis) - item(cmin, axis);
      if (!(extent > 0)) continue;
      binLo.fill(Infinity);
      binHi.fill(-Infinity);
      binCount.fill(0);
      const scale = BVH_BINS / extent;
      for (let k = start; k < end; k++) {
        const t = item(order, k);
        const bin = Math.min(
          BVH_BINS - 1,
          Math.floor((item(center, t * 3 + axis) - item(cmin, axis)) * scale),
        );
        binCount[bin] = item(binCount, bin) + 1;
        for (let c = 0; c < 3; c++) {
          binLo[bin * 3 + c] = Math.min(item(binLo, bin * 3 + c), item(lo, t * 3 + c));
          binHi[bin * 3 + c] = Math.max(item(binHi, bin * 3 + c), item(hi, t * 3 + c));
        }
      }
      const accLo = [Infinity, Infinity, Infinity],
        accHi = [-Infinity, -Infinity, -Infinity];
      for (let bin = BVH_BINS - 1; bin > 0; bin--) {
        for (let c = 0; c < 3; c++) {
          accLo[c] = Math.min(item(accLo, c), item(binLo, bin * 3 + c));
          accHi[c] = Math.max(item(accHi, c), item(binHi, bin * 3 + c));
        }
        rightArea[bin] = area(accLo, accHi);
      }
      accLo.fill(Infinity);
      accHi.fill(-Infinity);
      let left = 0;
      for (let bin = 0; bin < BVH_BINS - 1; bin++) {
        left += item(binCount, bin);
        for (let c = 0; c < 3; c++) {
          accLo[c] = Math.min(item(accLo, c), item(binLo, bin * 3 + c));
          accHi[c] = Math.max(item(accHi, c), item(binHi, bin * 3 + c));
        }
        if (left === 0 || left === n) continue;
        const cost = area(accLo, accHi) * left + item(rightArea, bin + 1) * (n - left);
        if (cost < bestCost) {
          bestCost = cost;
          bestAxis = axis;
          bestBin = bin;
        }
      }
    }
    let middle: number;
    if (bestAxis >= 0) {
      const axis = bestAxis;
      const scale = BVH_BINS / (item(cmax, axis) - item(cmin, axis));
      const isLeft = (t: number) =>
        Math.min(
          BVH_BINS - 1,
          Math.floor((item(center, t * 3 + axis) - item(cmin, axis)) * scale),
        ) <= bestBin;
      let i = start,
        j = end - 1;
      while (i <= j) {
        if (isLeft(item(order, i))) i++;
        else {
          const swap = item(order, i);
          order[i] = item(order, j);
          order[j] = swap;
          j--;
        }
      }
      middle = i;
      node.axis = axis;
    } else {
      const axis = [0, 1, 2].sort(
        (a, b) => item(max, b) - item(min, b) - (item(max, a) - item(min, a)) || a - b,
      )[0] as number;
      const span = Array.from(order.subarray(start, end)).sort(
        (a, b) => item(center, a * 3 + axis) - item(center, b * 3 + axis) || a - b,
      );
      order.set(span, start);
      middle = start + Math.floor(n / 2);
      node.axis = axis;
    }
    visit(start, middle, depth + 1);
    node.right = nodes.length;
    visit(middle, end, depth + 1);
    node.escape = nodes.length;
  };
  if (count) visit(0, count, 0);
  return { nodes, order };
}
