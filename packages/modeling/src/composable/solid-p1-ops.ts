import { err, ok, type Result } from '@forgeax/engine-types';
import type { ModelingKernelPolyWasmExports } from '@forgeax/modeling-kernel/wasm/auto';
import { type ModelingError, modelingError } from '../errors';
import type { Axis } from '../geom';
import { encodeSelectorAst } from '../selectors';
import {
  axisId,
  DEFAULT_DIR_ANGLE_DEG,
  DEFAULT_TOLERANCE,
  encodeUtf8ToScratch,
  scratchAlloc,
} from './runtime';
import { compileEdgeDirToSelector, compileFaceDirToSelector } from './selection';
import type {
  FaceDir,
  Path3D,
  Profile2D,
  SolidBendOptions,
  SolidBoxUvOptions,
  SolidLightmapUvOptions,
  SolidPackUvOptions,
  SolidPanelLineOptions,
  SolidPanelLineTarget,
  SolidPlaneCutOptions,
  SolidSmoothOptions,
  SolidSnapToLimitOptions,
  SolidSpherizeOptions,
  SolidStraightenUvOptions,
  SolidSubdivideOptions,
  SolidSweepOptions,
  SolidTaperOptions,
  SolidTwistOptions,
  SolidUnwrapUvOptions,
  Vec3,
} from './types';

function writeOptVec3(wasm: ModelingKernelPolyWasmExports, vec: Vec3 | undefined): number {
  if (vec === undefined) return 0;
  const ptr = scratchAlloc(wasm, 3 * 8);
  new Float64Array(wasm.memory.buffer, ptr, 3).set(vec);
  return ptr;
}

function writePlane(wasm: ModelingKernelPolyWasmExports, point: Vec3, normal: Vec3): number {
  const ptr = scratchAlloc(wasm, 6 * 8);
  const view = new Float64Array(wasm.memory.buffer, ptr, 6);
  view[0] = point[0];
  view[1] = point[1];
  view[2] = point[2];
  view[3] = normal[0];
  view[4] = normal[1];
  view[5] = normal[2];
  return ptr;
}

function resolveFxslIds(
  wasm: ModelingKernelPolyWasmExports,
  handle: bigint,
  bytes: Uint8Array,
  op: string,
  opIndex: number,
): Result<Int32Array, ModelingError> {
  const fxslPtr = scratchAlloc(wasm, bytes.byteLength);
  new Uint8Array(wasm.memory.buffer, fxslPtr, bytes.byteLength).set(bytes);
  const count = wasm.mk_solid_select_fxsl(handle, fxslPtr, bytes.byteLength, 0, 0);
  if (count < 0) {
    return err(
      modelingError('model-selection-empty', `${op} selector failed`, {
        site: { op, opIndex },
      }),
    );
  }
  if (count === 0) return ok(new Int32Array(0));
  const totalBytes = bytes.byteLength + 8 + count * 4;
  const base = scratchAlloc(wasm, totalBytes);
  new Uint8Array(wasm.memory.buffer, base, bytes.byteLength).set(bytes);
  const outPtr = (base + bytes.byteLength + 7) & ~7;
  const written = wasm.mk_solid_select_fxsl(handle, base, bytes.byteLength, outPtr, count);
  if (written < 0) {
    return err(
      modelingError('model-selection-empty', `${op} selector readback failed`, {
        site: { op, opIndex },
      }),
    );
  }
  return ok(new Int32Array(wasm.memory.buffer, outPtr, written).slice());
}

let cachedEncoder: TextEncoder | undefined;

function getEncoder(): TextEncoder {
  cachedEncoder ??= new TextEncoder();
  return cachedEncoder;
}

function stageIdsAndSlot(
  wasm: ModelingKernelPolyWasmExports,
  ids: Int32Array,
  slot: string | undefined,
): {
  readonly idsPtr: number;
  readonly idsLen: number;
  readonly slotPtr: number;
  readonly slotLen: number;
  readonly planePtr: number;
} {
  const idBytes = ids.byteLength;
  const idAligned = (idBytes + 7) & ~7;
  const slotEnc = slot === undefined ? undefined : getEncoder().encode(slot);
  const slotLen = slotEnc === undefined ? 0 : slotEnc.byteLength;
  const slotAligned = (slotLen + 7) & ~7;
  const base = scratchAlloc(wasm, idAligned + slotAligned + 6 * 8);
  if (ids.length > 0) new Int32Array(wasm.memory.buffer, base, ids.length).set(ids);
  let slotPtr = 0;
  if (slotEnc !== undefined && slotLen > 0) {
    slotPtr = base + idAligned;
    new Uint8Array(wasm.memory.buffer, slotPtr, slotLen).set(slotEnc);
  }
  return {
    idsPtr: ids.length > 0 ? base : 0,
    idsLen: ids.length,
    slotPtr,
    slotLen,
    planePtr: base + idAligned + slotAligned,
  };
}

export function callSolidPanelLine(
  wasm: ModelingKernelPolyWasmExports,
  handle: bigint,
  target: SolidPanelLineTarget,
  opts: SolidPanelLineOptions,
  opIndex: number,
): Result<bigint, ModelingError> {
  const angle = opts.angleDeg ?? DEFAULT_DIR_ANGLE_DEG;
  const isPlane = typeof target !== 'string';
  const selRes = isPlane
    ? target.where === undefined
      ? ok(new Int32Array(0))
      : resolveDirFaceIds(wasm, handle, target.where, angle, 'panelLine', opIndex)
    : resolveDirEdgeIds(wasm, handle, target, angle, 'panelLine', opIndex);
  if (!selRes.ok) return selRes;
  const ids = selRes.value;
  if (!isPlane && ids.length === 0) {
    return err(
      modelingError('model-selection-empty', `panelLine('${target}') matched 0 edges`, {
        site: { op: 'panelLine', opIndex },
        where: target,
      }),
    );
  }
  const staged = stageIdsAndSlot(wasm, ids, opts.material);
  if (isPlane) {
    const pv = new Float64Array(wasm.memory.buffer, staged.planePtr, 6);
    pv.set([
      target.point[0],
      target.point[1],
      target.point[2],
      target.normal[0],
      target.normal[1],
      target.normal[2],
    ]);
  }
  const profileCode = opts.profile === 'v' ? 1 : opts.profile === 'u' ? 2 : 0;
  return ok(
    wasm.mk_solid_panel_line(
      handle,
      isPlane ? 1 : 0,
      staged.idsPtr,
      staged.idsLen,
      isPlane ? staged.planePtr : 0,
      opts.width,
      opts.depth,
      profileCode,
      opts.strict ? 1 : 0,
      staged.slotPtr,
      staged.slotLen,
      opts.tolerance ?? DEFAULT_TOLERANCE,
      0,
    ),
  );
}

function resolveDirFaceIds(
  wasm: ModelingKernelPolyWasmExports,
  handle: bigint,
  dir: FaceDir,
  angleDeg: number,
  op: string,
  opIndex: number,
): Result<Int32Array, ModelingError> {
  const ast = compileFaceDirToSelector(dir, angleDeg);
  if (!ast.ok) return ast;
  const encoded = encodeSelectorAst(ast.value.ast, { kind: 'atLeast', count: 0 });
  if (!encoded.ok) return encoded;
  return resolveFxslIds(wasm, handle, encoded.value, op, opIndex);
}

function resolveDirEdgeIds(
  wasm: ModelingKernelPolyWasmExports,
  handle: bigint,
  dir: FaceDir,
  angleDeg: number,
  op: string,
  opIndex: number,
): Result<Int32Array, ModelingError> {
  const ast = compileEdgeDirToSelector(dir, angleDeg, { sharpOnly: dir !== 'vertical' });
  if (!ast.ok) return ast;
  const encoded = encodeSelectorAst(ast.value.ast, { kind: 'atLeast', count: 0 });
  if (!encoded.ok) return encoded;
  return resolveFxslIds(wasm, handle, encoded.value, op, opIndex);
}

export function callSolidPlaneCut(
  wasm: ModelingKernelPolyWasmExports,
  handle: bigint,
  point: Vec3,
  normal: Vec3,
  opts: SolidPlaneCutOptions | undefined,
): bigint {
  const keepMode = opts?.keep === 'positive' ? 1 : opts?.keep === 'negative' ? 2 : 0;
  const staged = stageIdsAndSlot(wasm, new Int32Array(0), opts?.material);
  const pv = new Float64Array(wasm.memory.buffer, staged.planePtr, 6);
  pv.set([point[0], point[1], point[2], normal[0], normal[1], normal[2]]);
  return wasm.mk_solid_plane_cut(
    handle,
    staged.planePtr,
    keepMode,
    opts?.cap === false ? 0 : 1,
    opts?.tolerance ?? DEFAULT_TOLERANCE,
    staged.slotPtr,
    staged.slotLen,
    0,
  );
}

function writeVec3Buffer(
  wasm: ModelingKernelPolyWasmExports,
  ptr: number,
  points: readonly Vec3[],
): void {
  const out = new Float64Array(wasm.memory.buffer, ptr, points.length * 3);
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    if (!p) continue;
    out[i * 3] = p[0];
    out[i * 3 + 1] = p[1];
    out[i * 3 + 2] = p[2];
  }
}

export function callSolidSweepExt(
  wasm: ModelingKernelPolyWasmExports,
  profiles: readonly Profile2D[],
  along: Path3D,
  opts: SolidSweepOptions | undefined,
  scaleStart: number,
  scaleEnd: number,
  twistDeg: number,
  sharpAngleDeg: number,
): bigint {
  let ptCount = 0;
  for (const p of profiles) ptCount += p.points.length;
  const ptsBytes = ptCount * 2 * 8;
  const lensBytes = (profiles.length * 4 + 7) & ~7;
  const pathBytes = along.points.length * 3 * 8;
  const railPts = opts?.rail?.points ?? [];
  const railBytes = railPts.length * 3 * 8;
  const scalarsBytes = 10 * 8;
  const slotEnc = opts?.material === undefined ? undefined : getEncoder().encode(opts.material);
  const slotLen = slotEnc === undefined ? 0 : slotEnc.byteLength;
  const base = scratchAlloc(
    wasm,
    ptsBytes + lensBytes + pathBytes + railBytes + scalarsBytes + slotLen,
  );
  const ptsF64 = new Float64Array(wasm.memory.buffer, base, ptCount * 2);
  let cur = 0;
  const lensPtr = base + ptsBytes;
  const lensU32 = new Uint32Array(wasm.memory.buffer, lensPtr, profiles.length);
  for (let i = 0; i < profiles.length; i++) {
    const prof = profiles[i] as Profile2D;
    lensU32[i] = prof.points.length;
    for (const p of prof.points) {
      ptsF64[cur++] = p[0];
      ptsF64[cur++] = p[1];
    }
  }
  const pathPtr = lensPtr + lensBytes;
  writeVec3Buffer(wasm, pathPtr, along.points);
  const railPtr = railPts.length > 0 ? pathPtr + pathBytes : 0;
  if (railPts.length > 0) writeVec3Buffer(wasm, railPtr, railPts);
  const scalarsPtr = pathPtr + pathBytes + railBytes;
  const up = opts?.up ?? [0, 1, 0];
  new Float64Array(wasm.memory.buffer, scalarsPtr, 10).set([
    up[0],
    up[1],
    up[2],
    scaleStart,
    scaleEnd,
    0,
    twistDeg,
    sharpAngleDeg,
    1,
    1,
  ]);
  const slotPtr = slotEnc === undefined ? 0 : scalarsPtr + scalarsBytes;
  if (slotEnc !== undefined) new Uint8Array(wasm.memory.buffer, slotPtr, slotLen).set(slotEnc);
  const flags =
    (along.closed ? 1 : 0) |
    (opts?.capped === false ? 0 : 2) |
    (opts?.normalizedUv ? 4 : 0) |
    (opts?.checkOverlap ? 8 : 0);
  return wasm.mk_solid_sweep_ext(
    base,
    lensPtr,
    profiles.length,
    pathPtr,
    along.points.length,
    railPtr,
    railPts.length,
    opts?.frameMode === 'up' ? 1 : 0,
    scalarsPtr,
    flags,
    DEFAULT_TOLERANCE,
    slotPtr,
    slotLen,
  );
}

export function callSolidExtrudeBeveled(
  wasm: ModelingKernelPolyWasmExports,
  ptsPtr: number,
  loopLensPtr: number,
  loopCount: number,
  depth: number,
  steps: number,
  bevel: number,
  bevelSegs: number,
): bigint {
  return wasm.mk_solid_extrude2d_beveled(
    ptsPtr,
    loopLensPtr,
    loopCount,
    depth,
    steps,
    bevel,
    bevel,
    0,
    bevelSegs,
    Number.NaN,
    1,
    1,
    0,
    0,
  );
}

function signedAxisId(axis: 'x' | 'y' | 'z' | '+x' | '-x' | '+y' | '-y' | '+z' | '-z'): number {
  switch (axis) {
    case 'x':
    case '+x':
      return 0;
    case '-x':
      return 1;
    case 'y':
    case '+y':
      return 2;
    case '-y':
      return 3;
    case 'z':
    case '+z':
      return 4;
    case '-z':
      return 5;
  }
}

export function callSolidBend(
  wasm: ModelingKernelPolyWasmExports,
  handle: bigint,
  opts: SolidBendOptions,
): bigint {
  const originPtr = writeOptVec3(wasm, opts.origin);
  return wasm.mk_solid_bend(
    handle,
    axisId(opts.axis),
    signedAxisId(opts.toward),
    opts.angleDeg,
    opts.range?.[0] ?? Number.NaN,
    opts.range?.[1] ?? Number.NaN,
    originPtr,
    opts.tolerance ?? DEFAULT_TOLERANCE,
    0,
  );
}

export function callSolidTwist(
  wasm: ModelingKernelPolyWasmExports,
  handle: bigint,
  opts: SolidTwistOptions,
): bigint {
  const originPtr = writeOptVec3(wasm, opts.origin);
  return wasm.mk_solid_twist(
    handle,
    axisId(opts.axis),
    opts.angleDeg,
    opts.range?.[0] ?? Number.NaN,
    opts.range?.[1] ?? Number.NaN,
    originPtr,
    opts.tolerance ?? DEFAULT_TOLERANCE,
    0,
  );
}

function axesMask(axis: Axis, axes: readonly Axis[] | undefined): number {
  if (axes === undefined || axes.length === 0) return 7 & ~(1 << axisId(axis));
  let mask = 0;
  for (const a of axes) mask |= 1 << axisId(a);
  return mask;
}

export function callSolidTaper(
  wasm: ModelingKernelPolyWasmExports,
  handle: bigint,
  opts: SolidTaperOptions,
): bigint {
  const originPtr = writeOptVec3(wasm, opts.origin);
  return wasm.mk_solid_taper(
    handle,
    axisId(opts.axis),
    opts.factor,
    axesMask(opts.axis, opts.axes),
    opts.range?.[0] ?? Number.NaN,
    opts.range?.[1] ?? Number.NaN,
    originPtr,
    opts.tolerance ?? DEFAULT_TOLERANCE,
    0,
  );
}

export function callSolidSpherize(
  wasm: ModelingKernelPolyWasmExports,
  handle: bigint,
  opts: SolidSpherizeOptions,
): bigint {
  const bytes = (opts.center ? 3 * 8 : 0) + (opts.radii ? 3 * 8 : 0);
  const base = bytes > 0 ? scratchAlloc(wasm, bytes) : 0;
  let offset = base;
  const centerPtr = opts.center ? offset : 0;
  if (opts.center) {
    new Float64Array(wasm.memory.buffer, centerPtr, 3).set(opts.center);
    offset += 3 * 8;
  }
  const radiiPtr = opts.radii ? offset : 0;
  if (opts.radii) new Float64Array(wasm.memory.buffer, radiiPtr, 3).set(opts.radii);
  return wasm.mk_solid_spherize(
    handle,
    opts.factor,
    centerPtr,
    radiiPtr,
    opts.tolerance ?? DEFAULT_TOLERANCE,
    0,
  );
}

export function callSolidSmooth(
  wasm: ModelingKernelPolyWasmExports,
  handle: bigint,
  opts: SolidSmoothOptions | undefined,
): bigint {
  const pinFlags =
    (opts?.pinBoundary === false ? 0 : 1) |
    (opts?.pinSharp === false ? 0 : 2) |
    (opts?.preserveVolume === false ? 0 : 4);
  if (opts?.mode === 'implicit') {
    return wasm.mk_solid_smooth_implicit(
      handle,
      opts.iterations ?? 3,
      opts.lambda ?? 0.5,
      pinFlags,
      opts.solverTol ?? 1e-6,
      opts.solverMaxIter ?? 0,
      opts.tolerance ?? DEFAULT_TOLERANCE,
      0,
    );
  }
  return wasm.mk_solid_smooth(
    handle,
    opts?.iterations ?? 5,
    opts?.lambda ?? 0.5,
    opts?.mu ?? -0.53,
    pinFlags,
    opts?.tolerance ?? DEFAULT_TOLERANCE,
    0,
  );
}

export function callSolidSubdivide(
  wasm: ModelingKernelPolyWasmExports,
  handle: bigint,
  opts: SolidSubdivideOptions | undefined,
): bigint {
  return wasm.mk_solid_subdivide(
    handle,
    opts?.levels ?? 1,
    opts?.scheme === 'simple' ? 1 : 0,
    opts?.boundary === 'edgeAndCorner' ? 1 : 0,
    opts?.creaseSharpness ?? Number.POSITIVE_INFINITY,
    opts?.tolerance ?? DEFAULT_TOLERANCE,
    0,
  );
}

export function callSolidSnapToLimit(
  wasm: ModelingKernelPolyWasmExports,
  handle: bigint,
  opts: SolidSnapToLimitOptions | undefined,
): bigint {
  return wasm.mk_solid_snap_to_limit(
    handle,
    opts?.boundary === 'edgeAndCorner' ? 1 : 0,
    opts?.creaseSharpness ?? Number.POSITIVE_INFINITY,
    0,
  );
}

export function callSolidMarkSeams(
  wasm: ModelingKernelPolyWasmExports,
  handle: bigint,
  edges: readonly number[],
  marked: boolean,
): bigint {
  const ptr = edges.length > 0 ? scratchAlloc(wasm, edges.length * 4) : 0;
  if (edges.length > 0) {
    new Int32Array(wasm.memory.buffer, ptr, edges.length).set(edges);
  }
  return wasm.mk_solid_mark_seams(handle, ptr, edges.length, marked ? 1 : 0, 0);
}

export function callSolidBoxUvs(
  wasm: ModelingKernelPolyWasmExports,
  handle: bigint,
  opts: SolidBoxUvOptions | undefined,
): bigint {
  const sc = opts?.scale ?? 1;
  const [su, sv] = typeof sc === 'number' ? [sc, sc] : sc;
  const unitCode = opts?.unit === 'uvPerMeter' ? 1 : 0;
  const [ou, ov] = opts?.offset ?? [0, 0];
  const alignMap = { none: 0, longest: 1, x: 2, y: 3, z: 4 } as const;
  const alignCode = alignMap[opts?.alignAxis ?? 'none'];
  const origin = opts?.origin ?? 'origin';
  const originCode = origin === 'origin' ? 0 : origin === 'aabbMin' ? 1 : 2;
  const originPtr = typeof origin === 'string' ? 0 : writeOptVec3(wasm, origin);
  return wasm.mk_solid_project_box_uv_ex(
    handle,
    0,
    0,
    su,
    sv,
    unitCode,
    ou,
    ov,
    alignCode,
    originCode,
    originPtr,
    opts?.channel ?? 0,
    0,
  );
}

export function callSolidUnwrapUvsEx(
  wasm: ModelingKernelPolyWasmExports,
  handle: bigint,
  opts: SolidUnwrapUvOptions,
): bigint {
  const paramsPtr = scratchAlloc(wasm, 5 * 8);
  new Float64Array(wasm.memory.buffer, paramsPtr, 5).set([
    opts.angleDeg ?? 45,
    opts.maxDistortion ?? 2,
    opts.tolerance ?? 1e-6,
    opts.maxCharts ?? 16,
    opts.maxIterations ?? Number.NaN,
  ]);
  const strategyCode = opts.strategy === 'planarFast' ? 0 : opts.strategy === 'autoChart' ? 2 : 1;
  const methodCode = opts.method === 'expmap' ? 1 : opts.method === 'rectify' ? 2 : 0;
  const pinsCode = opts.pins === 'extent' ? 1 : 0;
  const seamsCode = opts.seams === 'marked' ? 0 : 1;
  const unwrapFlags =
    (opts.respectSharp === false ? 0 : 1) |
    (opts.allowRotate === false ? 0 : 2) |
    (opts.refineSlim ? 4 : 0) |
    (opts.requireSlimAccept ? 8 : 0);
  return wasm.mk_solid_unwrap_uvs_ex(
    handle,
    0,
    0,
    opts.channel ?? 0,
    strategyCode,
    methodCode,
    pinsCode,
    seamsCode,
    paramsPtr,
    unwrapFlags,
    0,
  );
}

export function callSolidPackUvs(
  wasm: ModelingKernelPolyWasmExports,
  handle: bigint,
  opts: SolidPackUvOptions | undefined,
): bigint {
  const methodCode = opts?.method === 'raster' ? 1 : 0;
  const stackCode = opts?.stack === 'congruent' ? 1 : opts?.stack === 'mirrored' ? 2 : 0;
  const orientCode = opts?.orient === 'straight' ? 1 : opts?.orient === 'worldUp' ? 2 : 0;
  const packFlags =
    (opts?.rotate === false ? 0 : 1) | (opts?.normalize === false ? 0 : 2) | (opts?.snap ? 4 : 0);
  return wasm.mk_solid_pack_uvs(
    handle,
    0,
    0,
    opts?.channel ?? 0,
    opts?.resolution ?? 1024,
    opts?.padding ?? 4,
    methodCode,
    stackCode,
    orientCode,
    packFlags,
    0,
  );
}

export function callSolidLightmapUvs(
  wasm: ModelingKernelPolyWasmExports,
  handle: bigint,
  opts: SolidLightmapUvOptions | undefined,
): bigint {
  const padding = opts?.padding;
  const paddingKind = padding === undefined ? 0 : typeof padding === 'number' ? 1 : 2;
  const paddingVal =
    padding === undefined ? 0 : typeof padding === 'number' ? padding : padding.mips;
  const lmFlags = (opts?.allowRotate === false ? 0 : 1) | (opts?.snap ? 2 : 0);
  return wasm.mk_solid_lightmap_uvs(
    handle,
    opts?.resolution ?? 1024,
    paddingKind,
    paddingVal,
    opts?.method === 'raster' ? 1 : 0,
    lmFlags,
    0,
  );
}

export function callSolidStraightenUvs(
  wasm: ModelingKernelPolyWasmExports,
  handle: bigint,
  opts: SolidStraightenUvOptions | undefined,
): bigint {
  return wasm.mk_solid_straighten_uvs(
    handle,
    0,
    0,
    opts?.channel ?? 0,
    opts?.maxAngleDeg ?? 30,
    opts?.maxStretch ?? 1.5,
    0,
    0,
  );
}

export { encodeUtf8ToScratch, writePlane };
