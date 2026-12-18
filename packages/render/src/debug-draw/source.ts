import * as pkg0 from '@forgeax/engine-math';
export const INITIAL_VERTEX_CAPACITY = 1024;
export const MAX_VERTEX_CAPACITY = 1_000_000;
export const VERTEX_STRIDE_BYTES = 16;
const VERTEX_WGSL = /* wgsl */ `
struct VertexInput { @location(0) position: vec3<f32>, @location(1) color: vec4<f32>, }
struct VertexOutput { @builtin(position) position: vec4<f32>, @location(0) color: vec4<f32>, }
struct Uniforms { viewProj: mat4x4<f32>, }
@group(0) @binding(0) var<uniform> uniforms: Uniforms;
@vertex fn vs_main(in: VertexInput) -> VertexOutput {
  var out: VertexOutput;
  out.position = uniforms.viewProj * vec4<f32>(in.position, 1.0);
  out.color = in.color;
  return out;
}
`;
const FRAGMENT_WGSL = /* wgsl */ `
struct FragmentInput { @location(0) color: vec4<f32>, }
@fragment fn fs_main(in: FragmentInput) -> @location(0) vec4<f32> { return in.color; }
`;
export const DEBUG_OVERLAY_SHADER = Object.freeze({
  vertexWgsl: VERTEX_WGSL,
  fragmentWgsl: FRAGMENT_WGSL,
  vertexEntry: 'vs_main',
  fragmentEntry: 'fs_main',
  vertexStrideBytes: VERTEX_STRIDE_BYTES,
  attributes: Object.freeze([
    Object.freeze({ format: 'float32x3', offset: 0, shaderLocation: 0 }),
    Object.freeze({ format: 'unorm8x4', offset: 12, shaderLocation: 1 }),
  ] as const),
});
export interface DebugDrawShapes {
  line(a: pkg0.Vec3, b: pkg0.Vec3, color: pkg0.ColorLike): void;
  aabb(min: pkg0.Vec3, max: pkg0.Vec3, color: pkg0.ColorLike): void;
  sphere(center: pkg0.Vec3, radius: number, color: pkg0.ColorLike, segments?: number): void;
  frustum(viewProj: pkg0.Mat4, color: pkg0.ColorLike): void;
  arrow(start: pkg0.Vec3, end: pkg0.Vec3, color: pkg0.ColorLike, tipLength?: number): void;
  axes(worldMat: pkg0.Mat4, length: number): void;
}
type Point3 = [number, number, number];
type Rgba = readonly [number, number, number, number];
const BOX_EDGES: readonly (readonly [number, number])[] = [
  [0, 1],
  [0, 2],
  [1, 3],
  [2, 3],
  [4, 5],
  [4, 6],
  [5, 7],
  [6, 7],
  [0, 4],
  [1, 5],
  [2, 6],
  [3, 7],
];
const TIP_DIRS: readonly (readonly [number, number, number])[] = [
  [-1, 1, 0],
  [-1, 0, 1],
  [-1, -1, 0],
  [-1, 0, -1],
];
const UNIT_X: pkg0.Vec3Like = [1, 0, 0];
const AXES_COLORS: readonly [Rgba, Rgba, Rgba] = [
  [1, 0, 0, 1],
  [0, 1, 0, 1],
  [0, 0, 1, 1],
];
const _invMat = pkg0.mat4.create(),
  _ptScratch = pkg0.vec3.create();
const _dirScratch = pkg0.vec3.create(),
  _tipLocal = pkg0.vec3.create();
const _tipWorld = pkg0.vec3.create(),
  _rotScratch = pkg0.quat.create();
function boxEdgeVertices(corners: readonly Point3[]): Point3[] {
  const result: Point3[] = [];
  for (const [ai, bi] of BOX_EDGES) {
    const a = corners[ai] as Point3,
      b = corners[bi] as Point3;
    result.push([a[0], a[1], a[2]], [b[0], b[1], b[2]]);
  }
  return result;
}
function aabbVertices(min: pkg0.Vec3, max: pkg0.Vec3): Point3[] {
  const corners: Point3[] = [];
  for (let i = 0; i < 8; i++)
    corners.push([
      (i & 1 ? max[0] : min[0]) as number,
      (i & 2 ? max[1] : min[1]) as number,
      (i & 4 ? max[2] : min[2]) as number,
    ]);
  return boxEdgeVertices(corners);
}
function sphereVertices(center: pkg0.Vec3, radius: number, segments: number): Point3[] {
  if (!Number.isFinite(segments) || segments <= 0) return [];
  const cx = center[0] as number,
    cy = center[1] as number,
    cz = center[2] as number;
  const step = (2 * Math.PI) / segments,
    vertices: Point3[] = [];
  for (let plane = 0; plane < 3; plane++) {
    const first: Point3 = plane === 2 ? [cx, cy + radius, cz] : [cx + radius, cy, cz];
    let previous = first;
    for (let i = 1; i < segments; i++) {
      const a = radius * Math.cos(i * step),
        b = radius * Math.sin(i * step);
      const next: Point3 =
        plane === 0
          ? [cx + a, cy + b, cz]
          : plane === 1
            ? [cx + a, cy, cz + b]
            : [cx, cy + a, cz + b];
      vertices.push(previous, next);
      previous = next;
    }
    vertices.push(previous, first);
  }
  return vertices;
}
function det4(m: ArrayLike<number>): number {
  const s = (i: number, j: number) =>
    (m[i] as number) * (m[j + 4] as number) - (m[j] as number) * (m[i + 4] as number);
  const c = (i: number, j: number) =>
    (m[i + 8] as number) * (m[j + 12] as number) - (m[j + 8] as number) * (m[i + 12] as number);
  return (
    s(0, 1) * c(2, 3) -
    s(0, 2) * c(1, 3) +
    s(0, 3) * c(1, 2) +
    s(1, 2) * c(0, 3) -
    s(1, 3) * c(0, 2) +
    s(2, 3) * c(0, 1)
  );
}
function frustumVertices(viewProj: pkg0.Mat4): Point3[] | null {
  if (Math.abs(det4(viewProj)) < 1e-10) return null;
  pkg0.mat4.invert(_invMat, viewProj);
  const corners: Point3[] = [];
  for (let i = 0; i < 8; i++) {
    pkg0.vec3.set(_ptScratch, i & 1 ? 1 : -1, i & 2 ? 1 : -1, i & 4 ? 1 : 0);
    pkg0.mat4.transformPoint(_ptScratch, _invMat, _ptScratch);
    corners.push([_ptScratch[0] as number, _ptScratch[1] as number, _ptScratch[2] as number]);
  }
  return boxEdgeVertices(corners);
}
function arrowVertices(start: pkg0.Vec3Like, end: pkg0.Vec3Like, tipLength?: number): Point3[] {
  const sx = start[0] as number,
    sy = start[1] as number,
    sz = start[2] as number;
  const ex = end[0] as number,
    ey = end[1] as number,
    ez = end[2] as number;
  const verts: Point3[] = [
    [sx, sy, sz],
    [ex, ey, ez],
  ];
  pkg0.vec3.set(_dirScratch, ex - sx, ey - sy, ez - sz);
  const len = pkg0.vec3.length(_dirScratch);
  if (len < 1e-6) return verts;
  const headLen = tipLength ?? len / 10;
  pkg0.vec3.normalize(_dirScratch, _dirScratch);
  pkg0.quat.fromUnitVectors(_rotScratch, UNIT_X, _dirScratch);
  for (const [tx, ty, tz] of TIP_DIRS) {
    pkg0.vec3.set(_tipLocal, tx, ty, tz);
    pkg0.vec3.normalize(_tipLocal, _tipLocal);
    pkg0.vec3.scale(_tipLocal, _tipLocal, headLen);
    pkg0.quat.transformVec3(_tipWorld, _rotScratch, _tipLocal);
    verts.push(
      [ex, ey, ez],
      [ex + (_tipWorld[0] as number), ey + (_tipWorld[1] as number), ez + (_tipWorld[2] as number)],
    );
  }
  return verts;
}
const unorm8 = (value: number) => Math.round(Math.max(0, Math.min(1, value)) * 255);
const packedRgba = (c: pkg0.ColorLike) =>
  unorm8(c[0] as number) |
  (unorm8(c[1] as number) << 8) |
  (unorm8(c[2] as number) << 16) |
  (unorm8(c[3] ?? 1) << 24);
export function normalizeCapacity(value: number, fallback: number): number {
  return Math.max(1, Number.isFinite(value) ? Math.floor(value) : fallback);
}
export interface DebugOverlayBatch {
  readonly bytes: Uint8Array;
  readonly vertexCount: number;
  readonly truncated: boolean;
}
export type DebugDrawSourceOptions = {
  readonly [K in 'initialVertexCapacity' | 'maxVertexCapacity']?: number | undefined;
};
export class DebugDrawSource implements DebugDrawShapes {
  readonly shader = DEBUG_OVERLAY_SHADER;
  private stagingArr: Float32Array;
  private stagingLen = 0;
  private capVal: number;
  private maxCapVal: number;
  private live = true;
  private truncationWarned = false;
  private destroyedWarnedOnce = false;
  constructor(
    initialCapacity: number = INITIAL_VERTEX_CAPACITY,
    maxCapacity: number = MAX_VERTEX_CAPACITY,
  ) {
    this.maxCapVal = normalizeCapacity(maxCapacity, MAX_VERTEX_CAPACITY);
    this.capVal = Math.min(
      normalizeCapacity(initialCapacity, INITIAL_VERTEX_CAPACITY),
      this.maxCapVal,
    );
    this.stagingArr = new Float32Array(this.capVal * (VERTEX_STRIDE_BYTES / 4));
  }
  get _stagingVertexCount(): number {
    return this.stagingLen;
  }
  get _capacity(): number {
    return this.capVal;
  }
  get _destroyed(): boolean {
    return !this.live;
  }
  _getVertexPosition(index: number): [number, number, number] {
    const idx = index * 4;
    return [
      this.stagingArr[idx] as number,
      this.stagingArr[idx + 1] as number,
      this.stagingArr[idx + 2] as number,
    ];
  }
  _getVertexPackedColor(index: number): number {
    return (
      new DataView(this.stagingArr.buffer).getUint32(index * VERTEX_STRIDE_BYTES + 12, true) | 0
    );
  }
  hasPending(): boolean {
    return this.live && this.stagingLen > 0;
  }
  take(): DebugOverlayBatch | null {
    if (!this.live || this.stagingLen === 0) return null;
    const vertexCount = Math.min(this.stagingLen, this.maxCapVal);
    const batch: DebugOverlayBatch = {
      bytes: new Uint8Array(this.stagingArr.buffer, 0, vertexCount * VERTEX_STRIDE_BYTES),
      vertexCount,
      truncated: this.truncationWarned,
    };
    this.stagingLen = 0;
    this.truncationWarned = false;
    return batch;
  }
  discard(): void {
    this.stagingLen = 0;
    this.truncationWarned = false;
  }
  destroy(): void {
    this.live = false;
    this.stagingArr = new Float32Array(0);
    this.stagingLen = 0;
  }
  private canDraw(): boolean {
    if (this.live) return true;
    if (!this.destroyedWarnedOnce) {
      this.destroyedWarnedOnce = true;
      console.warn(
        '[DebugDraw] Shape call after destroy() is a no-op. Create a new source via createDebugDrawSource().',
      );
    }
    return false;
  }
  private pushVertex(px: number, py: number, pz: number, rgba: number, bytes: DataView): void {
    if (this.stagingLen >= this.maxCapVal) return;
    const idx = this.stagingLen * 4;
    this.stagingArr[idx] = px;
    this.stagingArr[idx + 1] = py;
    this.stagingArr[idx + 2] = pz;
    bytes.setUint32(this.stagingLen * VERTEX_STRIDE_BYTES + 12, rgba, true);
    this.stagingLen++;
  }
  private ensureCapacity(needed: number): void {
    if (needed <= this.capVal) return;
    if (needed > this.maxCapVal && !this.truncationWarned) {
      this.truncationWarned = true;
      console.warn(
        `[DebugDraw] Vertex count would exceed MAX_VERTEX_CAPACITY=${this.maxCapVal}; vertices beyond the limit are discarded.`,
      );
    }
    let newCap = this.capVal;
    while (newCap < needed && newCap < this.maxCapVal)
      newCap = Math.min(newCap * 2, this.maxCapVal);
    if (newCap <= this.capVal) return;
    this.capVal = newCap;
    const next = new Float32Array(newCap * (VERTEX_STRIDE_BYTES / 4));
    next.set(this.stagingArr.subarray(0, this.stagingLen * 4));
    this.stagingArr = next;
  }
  private stage(vertices: readonly Point3[], color: pkg0.ColorLike): void {
    const rgba = packedRgba(color);
    this.ensureCapacity(this.stagingLen + vertices.length);
    const bytes = new DataView(this.stagingArr.buffer);
    for (const [x, y, z] of vertices) this.pushVertex(x, y, z, rgba, bytes);
  }
  line(a: pkg0.Vec3, b: pkg0.Vec3, color: pkg0.ColorLike): void {
    if (!this.canDraw()) return;
    const rgba = packedRgba(color);
    this.ensureCapacity(this.stagingLen + 2);
    const bytes = new DataView(this.stagingArr.buffer);
    this.pushVertex(a[0] as number, a[1] as number, a[2] as number, rgba, bytes);
    this.pushVertex(b[0] as number, b[1] as number, b[2] as number, rgba, bytes);
  }
  aabb(min: pkg0.Vec3, max: pkg0.Vec3, color: pkg0.ColorLike): void {
    if (this.canDraw()) this.stage(aabbVertices(min, max), color);
  }
  sphere(center: pkg0.Vec3, radius: number, color: pkg0.ColorLike, segments = 16): void {
    if (this.canDraw()) this.stage(sphereVertices(center, radius, segments), color);
  }
  frustum(viewProj: pkg0.Mat4, color: pkg0.ColorLike): void {
    if (!this.canDraw()) return;
    const verts = frustumVertices(viewProj);
    if (verts === null) {
      console.warn(
        '[DebugDraw] frustum() received a near-singular viewProj matrix; skipping this frame.',
      );
      return;
    }
    this.stage(verts, color);
  }
  arrow(start: pkg0.Vec3, end: pkg0.Vec3, color: pkg0.ColorLike, tipLength?: number): void {
    if (this.canDraw()) this.stage(arrowVertices(start, end, tipLength), color);
  }
  axes(worldMat: pkg0.Mat4, length: number): void {
    if (!this.canDraw()) return;
    const ox = worldMat[12] as number,
      oy = worldMat[13] as number,
      oz = worldMat[14] as number;
    const origin: pkg0.Vec3Like = [ox, oy, oz];
    for (let i = 0; i < 3; i++) {
      const base = i * 4;
      this.stage(
        arrowVertices(origin, [
          ox + (worldMat[base] as number) * length,
          oy + (worldMat[base + 1] as number) * length,
          oz + (worldMat[base + 2] as number) * length,
        ]),
        AXES_COLORS[i] as unknown as pkg0.ColorLike,
      );
    }
  }
}
export function createDebugDrawSource(options: DebugDrawSourceOptions = {}): DebugDrawSource {
  return new DebugDrawSource(options.initialVertexCapacity, options.maxVertexCapacity);
}
