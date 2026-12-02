import { err, ok, type Result } from '@forgeax/engine-types';
import { PacketWriter, RUST_MESH_OP_IDS } from '@forgeax/modeling-kernel';
import type { PathInput } from './curve';
import type { SupportLoopOptions } from './cut';
import type { CageOptions } from './deform';
import { type ModelingError, modelingError } from './errors';
import type { Axis, Tuple3 } from './geom';
import type { HoleCutOptions } from './hole';
import type { KnifeOptions } from './knife';
import type { LayerOptions } from './layer';
import type { RustEditMeshStore } from './mesh-store-rust';
import { applyRustOpPacket, execRustOpPacketWithExtra } from './model-rust';
import type { Attribution, OpDiagnostic, RepairSink, RoleCounts } from './ops';
import type { PathExtrudeOptions } from './path-extrude';
import type { PipeNetworkOptions } from './pipe-network';
import type { Point2 } from './primitives';
import { toRegion } from './region2d';
import type { SheetMetalSpec } from './sheet';
import type { StrandsOptions } from './strands';
import type { LimitKind, LimitOptions, LimitSurface } from './subd-limit';
import { STRIP_TUNING } from './weld-strip';

function axisCode(axis: Axis | undefined): number {
  if (axis === 'x') return 0;
  if (axis === 'z') return 2;
  return 1;
}

function writeRampSpec(w: PacketWriter, ramp: number | readonly number[] | undefined): void {
  if (ramp === undefined) {
    w.u8(0);
  } else if (typeof ramp === 'number') {
    w.u8(1).f64(ramp);
  } else if (Array.isArray(ramp)) {
    w.u8(2).vecF64(ramp);
  } else {
    w.u8(1).f64(Number.NaN);
  }
}

function writeTuple3Array(w: PacketWriter, points: readonly Tuple3[]): void {
  w.u32(points.length);
  for (const p of points) {
    w.vec3(p);
  }
}

function writePathSpec(w: PacketWriter, path: PathInput): Result<void, ModelingError> {
  if (Array.isArray(path)) {
    w.u8(0);
    writeTuple3Array(w, path as readonly Tuple3[]);
    w.bool(false);
    return ok(undefined);
  }
  const spec = path as Exclude<PathInput, readonly Tuple3[]>;
  if (spec.kind === 'polyline') {
    w.u8(0);
    writeTuple3Array(w, spec.points);
    if (spec.bend !== undefined) {
      w.bool(true).f64(spec.bend.radius).f64(spec.bend.segments);
    } else {
      w.bool(false);
    }
    return ok(undefined);
  }
  if (spec.kind === 'catmullRom') {
    w.u8(1);
    writeTuple3Array(w, spec.points);
    w.f64(spec.segments);
    return ok(undefined);
  }
  if (spec.kind === 'arc') {
    w.u8(2)
      .f64(spec.radius)
      .f64(spec.angle)
      .f64(spec.segments)
      .u8(axisCode(spec.axis))
      .vec3(spec.center ?? [0, 0, 0])
      .f64(spec.startAngle ?? 0);
    return ok(undefined);
  }
  if (spec.kind === 'helix') {
    w.u8(3)
      .f64(spec.radius)
      .f64(spec.pitch)
      .f64(spec.turns)
      .u8(axisCode(spec.axis))
      .vec3(spec.center ?? [0, 0, 0])
      .f64(spec.startAngle ?? 0)
      .u8(spec.handedness === 'left' ? 1 : 0)
      .optF64('segments' in spec ? spec.segments : undefined)
      .optF64('tolerance' in spec ? spec.tolerance : undefined);
    return ok(undefined);
  }
  return err(
    modelingError('model-invalid-argument', 'path is a polyline, catmullRom, arc or helix', {
      path,
    }),
  );
}

/** Rust-backed `weldEdgeSequence` over `RustEditMeshStore`. */
export function rustWeldEdgeSequence(
  store: RustEditMeshStore,
  edges: readonly number[],
  maxDistance: number,
  repair: RepairSink,
): Result<RoleCounts, ModelingError> {
  const w = new PacketWriter(edges.length * 4 + 16);
  w.vecI32(edges).f64(maxDistance);
  return applyRustOpPacket(store, RUST_MESH_OP_IDS.WELD_EDGES, w.finish(), undefined, repair);
}

/** Rust-backed `supportLoops` over `RustEditMeshStore`. */
export function rustSupportLoops(
  store: RustEditMeshStore,
  edges: readonly number[],
  options: SupportLoopOptions,
): Result<RoleCounts, ModelingError> {
  const raw = options.offset;
  const offsets: readonly number[] = Array.isArray(raw)
    ? raw
    : typeof raw === 'number'
      ? [raw]
      : [Number.NaN];
  const w = new PacketWriter(edges.length * 4 + offsets.length * 8 + 16);
  w.vecI32(edges).vecF64(offsets);
  return applyRustOpPacket(store, RUST_MESH_OP_IDS.SUPPORT_LOOPS, w.finish());
}

/** Rust-backed `cage` MVC deformation over `RustEditMeshStore`. */
export function rustCage(
  store: RustEditMeshStore,
  vertices: readonly number[],
  options: CageOptions,
  tolerance: number,
  diagnostics: OpDiagnostic[],
): Result<RoleCounts, ModelingError> {
  const points = options?.cage?.points;
  const faces = options?.cage?.faces;
  const deformed = options?.deformed;
  if (!Array.isArray(points) || !Array.isArray(deformed) || !Array.isArray(faces)) {
    return err(
      modelingError(
        'model-invalid-argument',
        'cage requires points, deformed and faces arrays',
        {},
      ),
    );
  }
  const w = new PacketWriter(vertices.length * 4 + points.length * 48 + faces.length * 24 + 32);
  w.vecI32(vertices).f64(tolerance);
  writeTuple3Array(w, points);
  writeTuple3Array(w, deformed);
  w.u32(faces.length);
  for (const face of faces) {
    if (!Array.isArray(face)) {
      w.vecI32([-1]);
    } else {
      const encoded = face.map((idx) => (Number.isInteger(idx) ? idx : -1));
      w.vecI32(encoded);
    }
  }
  return applyRustOpPacket(store, RUST_MESH_OP_IDS.CAGE, w.finish(), diagnostics);
}

/** Rust-backed `layer` over `RustEditMeshStore`. */
export function rustLayer(
  store: RustEditMeshStore,
  faces: readonly number[],
  options: LayerOptions & { readonly material?: string },
  attribution: Attribution,
  tolerance: number,
  diagnostics: OpDiagnostic[],
): Result<RoleCounts, ModelingError> {
  const w = new PacketWriter(faces.length * 4 + 64);
  w.vecI32(faces)
    .f64(options.offset)
    .f64(options.thickness ?? 0)
    .optString(options.rim)
    .bool(options.conform === true)
    .bool(options.clamp === true)
    .optF64(options.taper)
    .i32(attribution.label)
    .i32(attribution.tag)
    .optI32(options.material === undefined ? undefined : attribution.material)
    .f64(tolerance);
  return applyRustOpPacket(store, RUST_MESH_OP_IDS.LAYER, w.finish(), diagnostics);
}

/** Rust-backed `extrude` with `path` over `RustEditMeshStore`. */
export function rustPathExtrude(
  store: RustEditMeshStore,
  faces: readonly number[],
  options: PathExtrudeOptions,
  attribution: Attribution,
  tolerance: number,
  diagnostics: OpDiagnostic[],
): Result<RoleCounts, ModelingError> {
  if (options.frame !== undefined && options.frame !== 'rmf' && options.frame !== 'up') {
    return err(
      modelingError('model-invalid-argument', "frame is 'rmf' or 'up'", {
        frame: options.frame,
      }),
    );
  }
  const w = new PacketWriter(faces.length * 4 + 128);
  w.vecI32(faces);
  const pathOk = writePathSpec(w, options.path);
  if (!pathOk.ok) return pathOk;
  w.u8(options.frame === 'up' ? 1 : 0).vec3(options.up ?? [0, 1, 0]);
  writeRampSpec(w, options.scale);
  writeRampSpec(w, options.twist);
  w.i32(attribution.label).f64(tolerance);
  return applyRustOpPacket(store, RUST_MESH_OP_IDS.PATH_EXTRUDE, w.finish(), diagnostics);
}

/** Rust-backed `strands` over `RustEditMeshStore`. */
export function rustStrands(
  store: RustEditMeshStore,
  faces: readonly number[],
  options: StrandsOptions,
  attribution: Attribution,
  tolerance: number,
  diagnostics: OpDiagnostic[],
): Result<RoleCounts, ModelingError> {
  const w = new PacketWriter(faces.length * 4 + options.path.length * 24 + 128);
  w.vecI32(faces)
    .f64(options.count)
    .f64(options.rootFaces ?? 1);
  writeTuple3Array(w, options.path);
  w.vec3(options.comb).string(options.combFrame ?? 'surface');
  writeRampSpec(w, options.scale);
  w.vec2(options.vary?.length ?? [1, 1])
    .f64(options.vary?.turn ?? 0)
    .f64(options.seed ?? 1)
    .i32(attribution.label)
    .f64(tolerance);
  return applyRustOpPacket(store, RUST_MESH_OP_IDS.STRANDS, w.finish(), diagnostics);
}

interface RawLimitSurface {
  readonly vertices: readonly number[];
  readonly position: readonly number[];
  readonly normal: readonly number[];
  readonly kind: readonly LimitKind[];
  readonly valence: readonly number[];
}

function encodeLimitPacket(
  applyToMesh: boolean,
  options: LimitOptions,
  vertices: readonly number[] | undefined,
): Uint8Array {
  const w = new PacketWriter((vertices?.length ?? 0) * 4 + 48);
  w.bool(applyToMesh);
  if (vertices !== undefined) {
    w.bool(true).vecI32(vertices);
  } else {
    w.bool(false);
  }
  w.optString(options.boundary).optF64(options.budget).optF64(options.creaseSharpness);
  return w.finish();
}

/** Rust-backed `snapToLimit` over `RustEditMeshStore`. */
export function rustSnapToLimit(
  store: RustEditMeshStore,
  vertices: readonly number[],
  options: Omit<LimitOptions, 'vertices'>,
): Result<RoleCounts, ModelingError> {
  const payload = encodeLimitPacket(true, options, vertices);
  return applyRustOpPacket(store, RUST_MESH_OP_IDS.SNAP_TO_LIMIT, payload);
}

/** Rust-backed read-only `subdivisionLimit` query over `RustEditMeshStore`. */
export function rustSubdivisionLimit(
  store: RustEditMeshStore,
  options: LimitOptions,
): Result<LimitSurface, ModelingError> {
  const payload = encodeLimitPacket(false, options, options.vertices);
  const res = execRustOpPacketWithExtra(store, RUST_MESH_OP_IDS.SNAP_TO_LIMIT, payload);
  if (!res.ok) return res;
  const raw = res.value.extra as RawLimitSurface | undefined;
  if (raw === undefined) {
    return err(modelingError('model-internal', 'subdivisionLimit returned no payload', {}));
  }
  return ok({
    vertices: Int32Array.from(raw.vertices),
    position: Float64Array.from(raw.position),
    normal: Float64Array.from(raw.normal),
    kind: [...raw.kind],
    valence: Int32Array.from(raw.valence),
  });
}

function encodeHoleCenters(
  centers: readonly Point2[] | undefined,
): Result<number[], ModelingError> {
  if (!Array.isArray(centers) || centers.length === 0) {
    return err(
      modelingError(
        'model-invalid-argument',
        'centers is a non-empty list of finite [u, v] pairs',
        { option: 'centers', value: centers, expected: 'a non-empty list of finite [u, v] pairs' },
        'pass centers as a non-empty list of finite [u, v] pairs',
      ),
    );
  }
  const flat: number[] = [];
  for (const c of centers) {
    if (!Array.isArray(c) || c.length !== 2) {
      return err(
        modelingError(
          'model-invalid-argument',
          'centers is a non-empty list of finite [u, v] pairs',
          { option: 'centers', value: c, expected: 'a non-empty list of finite [u, v] pairs' },
          'pass centers as a non-empty list of finite [u, v] pairs',
        ),
      );
    }
    flat.push(c[0], c[1]);
  }
  return ok(flat);
}

function holeThreadGeometryCode(value: unknown): number {
  if (value === undefined || value === 'cosmetic') return 0;
  if (value === 'modeled') return 1;
  return 2;
}

/** Rust-backed `hole` over `RustEditMeshStore`. */
export function rustHole(
  store: RustEditMeshStore,
  faces: readonly number[],
  options: HoleCutOptions,
  tolerance: number,
  workBudget: number | undefined,
  diagnostics: OpDiagnostic[],
): Result<RoleCounts, ModelingError> {
  const centersFlat = encodeHoleCenters(options.centers);
  if (!centersFlat.ok) return centersFlat;
  const diameter = 'diameter' in options ? options.diameter : Number.NaN;
  const cbDiameter =
    options.kind === 'counterbore' ? (options.counterbore?.diameter ?? Number.NaN) : 0;
  const cbDepth = options.kind === 'counterbore' ? (options.counterbore?.depth ?? Number.NaN) : 0;
  const csDiameter =
    options.kind === 'countersink' ? (options.countersink?.diameter ?? Number.NaN) : 0;
  const csAngle = options.kind === 'countersink' ? options.countersink?.angle : undefined;
  const thread = options.kind === 'tapped' ? (options.thread ?? '') : '';
  const threadGeometry =
    options.kind === 'tapped' ? holeThreadGeometryCode(options.threadGeometry) : 0;
  const depthThrough = options.depth === 'through';
  const depthValue = depthThrough ? 0 : (options.depth as number);
  const segments = 'segments' in options ? options.segments : undefined;
  const chordTol = 'tolerance' in options ? options.tolerance : undefined;

  const w = new PacketWriter(faces.length * 4 + centersFlat.value.length * 8 + 128);
  w.vecI32(faces)
    .string(String(options.kind))
    .f64(diameter)
    .f64(cbDiameter)
    .f64(cbDepth)
    .f64(csDiameter)
    .optF64(csAngle)
    .string(thread)
    .u8(threadGeometry)
    .bool(depthThrough)
    .f64(depthValue)
    .vecF64(centersFlat.value)
    .optF64(segments)
    .optF64(chordTol)
    .optString(options.label)
    .optString(options.tag)
    .optString(options.material)
    .f64(tolerance)
    .optF64(workBudget);
  return applyRustOpPacket(store, RUST_MESH_OP_IDS.HOLE, w.finish(), diagnostics);
}

/** Rust-backed `knife` over `RustEditMeshStore`. */
export function rustKnife(
  store: RustEditMeshStore,
  scope: readonly number[],
  options: KnifeOptions,
  attribution: Attribution,
  tolerance: number,
  diagnostics: OpDiagnostic[],
): Result<RoleCounts, ModelingError> {
  if (!Array.isArray(options.points)) {
    return err(
      modelingError('model-invalid-argument', 'points is a list of [x, y, z] coordinates', {}),
    );
  }
  const w = new PacketWriter(scope.length * 4 + options.points.length * 24 + 96);
  w.vecI32(scope);
  writeTuple3Array(w, options.points);
  w.optVec3(options.direction)
    .bool(options.closed === true)
    .bool(options.through === true)
    .optF64(options.snap)
    .bool(options.sharp === true)
    .bool(options.seam === true)
    .i32(attribution.label)
    .i32(attribution.tag)
    .f64(tolerance);
  return applyRustOpPacket(store, RUST_MESH_OP_IDS.KNIFE, w.finish(), diagnostics);
}

/** Rust-backed `sheet` metal folding over `RustEditMeshStore`. */
export function rustSheet(
  store: RustEditMeshStore,
  spec: SheetMetalSpec,
  attribution: Attribution,
  tolerance: number,
): Result<RoleCounts, ModelingError> {
  const region = toRegion(spec.outline);
  if (region.length !== 1) {
    return err(
      modelingError(
        'model-invalid-argument',
        'outline is one shape (an outline with optional holes)',
        { shapes: region.length },
      ),
    );
  }
  const shape = region[0];
  if (shape === undefined || !Array.isArray(shape.outer)) {
    return err(
      modelingError(
        'model-invalid-argument',
        'outline loops have at least 3 finite [x, y] points',
        { points: 0 },
      ),
    );
  }
  const w = new PacketWriter(256);
  w.f64(spec.thickness)
    .optF64(spec.kFactor)
    .f64(tolerance)
    .i32(attribution.label)
    .i32(attribution.material)
    .i32(attribution.tag)
    .u32(1)
    .u32(shape.outer.length);
  for (const p of shape.outer) {
    w.vec2(
      Array.isArray(p) && p.length === 2
        ? [p[0] as number, p[1] as number]
        : [Number.NaN, Number.NaN],
    );
  }
  const holes = shape.holes ?? [];
  w.u32(holes.length);
  for (const hole of holes) {
    const pts = Array.isArray(hole) ? hole : [];
    w.u32(pts.length);
    for (const p of pts) {
      w.vec2(
        Array.isArray(p) && p.length === 2
          ? [p[0] as number, p[1] as number]
          : [Number.NaN, Number.NaN],
      );
    }
  }
  w.u32(spec.bends.length);
  for (const bend of spec.bends) {
    const a =
      Array.isArray(bend.line?.[0]) && bend.line[0].length === 2
        ? bend.line[0]
        : ([Number.NaN, Number.NaN] as Point2);
    const b =
      Array.isArray(bend.line?.[1]) && bend.line[1].length === 2
        ? bend.line[1]
        : ([Number.NaN, Number.NaN] as Point2);
    w.vec2(a).vec2(b).f64(bend.angle).f64(bend.radius);
  }
  return applyRustOpPacket(store, RUST_MESH_OP_IDS.SHEET, w.finish());
}

function writePipeEdgeRadii(w: PacketWriter, edgeRadius: PipeNetworkOptions['edgeRadius']): void {
  if (edgeRadius === undefined) {
    w.bool(false);
    return;
  }
  w.bool(true).u32(edgeRadius.length);
  for (const entry of edgeRadius) {
    if (typeof entry === 'number') {
      w.u8(0).f64(entry);
    } else if (Array.isArray(entry) && entry.length === 2) {
      w.u8(1).f64(entry[0]).f64(entry[1]);
    } else {
      w.u8(2);
    }
  }
}

function writePipeWeldAndBend(
  w: PacketWriter,
  options: PipeNetworkOptions,
): Result<void, ModelingError> {
  if (options.weld !== undefined) {
    if (typeof options.weld !== 'object' || options.weld === null || Array.isArray(options.weld)) {
      return err(
        modelingError('model-invalid-argument', 'weld is a { radius, segments?, end? } object', {
          weld: options.weld,
        }),
      );
    }
    w.bool(true)
      .f64(options.weld.radius)
      .optF64(options.weld.segments)
      .optString(options.weld.end)
      .bool(STRIP_TUNING.snap);
  } else {
    w.bool(false);
  }
  if (options.bend !== undefined) {
    if (typeof options.bend !== 'object' || options.bend === null || Array.isArray(options.bend)) {
      return err(
        modelingError('model-invalid-argument', 'bend is a { radius, segments?, nodes? } object', {
          bend: options.bend,
        }),
      );
    }
    w.bool(true).f64(options.bend.radius).optF64(options.bend.segments);
    if (options.bend.nodes !== undefined) {
      if (!Array.isArray(options.bend.nodes)) {
        return err(
          modelingError('model-invalid-argument', 'bend.nodes is a list of node indices', {
            nodes: options.bend.nodes,
          }),
        );
      }
      w.bool(true).vecF64(options.bend.nodes);
    } else {
      w.bool(false);
    }
  } else {
    w.bool(false);
  }
  return ok(undefined);
}

/** Rust-backed `pipeNetwork` over `RustEditMeshStore`. */
export function rustPipeNetwork(
  store: RustEditMeshStore,
  options: PipeNetworkOptions,
  tolerance: number,
  faceBudget: number,
  workBudget: number | undefined,
  diagnostics: OpDiagnostic[],
): Result<RoleCounts, ModelingError> {
  const w = new PacketWriter(options.nodes.length * 24 + options.edges.length * 16 + 128);
  w.f64(tolerance)
    .u32(Math.min(faceBudget, 0xffff_ffff))
    .f64(workBudget ?? 200_000_000)
    .f64(options.radius);
  writeTuple3Array(w, options.nodes);
  w.u32(options.edges.length);
  for (const edge of options.edges) {
    w.f64(edge[0]).f64(edge[1]);
  }
  if (options.nodeRadius !== undefined) {
    w.bool(true).vecF64(options.nodeRadius);
  } else {
    w.bool(false);
  }
  writePipeEdgeRadii(w, options.edgeRadius);
  w.optF64(options.ringSegments).optF64(options.strutSegments).optF64(options.levels);
  const tailOk = writePipeWeldAndBend(w, options);
  if (!tailOk.ok) return tailOk;
  return applyRustOpPacket(store, RUST_MESH_OP_IDS.PIPE_NETWORK, w.finish(), diagnostics);
}
