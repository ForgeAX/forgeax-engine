import { err, type MaterialAsset, type MeshAsset, ok, type Result } from '@forgeax/engine-types';
import {
  type ModelingKernelPolyWasmExports,
  SOLID_FLAG_CONSUME,
  SOLID_FLAG_TRS_PIVOT,
} from '@forgeax/modeling-kernel/wasm/auto';
import { cos, sin } from '../dmath';
import { type ModelingError, modelingError } from '../errors';
import { bindFinishMaterials } from '../finish-materials';
import type { Axis } from '../geom';
import { resolveTorusSegments } from '../primitives';
import {
  cloneAndValidateHoles2d,
  cloneAndValidateLoop2d,
  cloneAndValidatePath3d,
  isValidVec2,
  isValidVec3,
  MAX_PATH_SAMPLES,
  normalizeWinding2d,
  validateBoxSegments,
  validateCount,
  validateNonNegativeFinite,
  validatePositiveFinite,
  validateScaleFactors,
} from './profile-validation';
import {
  axisId,
  DEFAULT_ALL_BEVEL_DIHEDRAL_DEG,
  DEFAULT_ALMOST_TOUCH_RANGE,
  DEFAULT_DIR_ANGLE_DEG,
  DEFAULT_GROUNDED_TOL,
  DEFAULT_SHARP_ANGLE_DEG,
  DEFAULT_TOLERANCE,
  dirMask,
  encodeUtf8ToScratch,
  eulerDegToQuat,
  exportSolidToMeshAsset,
  isVec3Array,
  mulQuat,
  quatFromZTo,
  readSolidDiagnostics,
  readSolidError,
  regionModeId,
  requireSolidWasm,
  runClearance,
  runInspect,
  sampleCatmullRom,
  scratchAlloc,
  withOwnerScope,
  writeTrsPivot,
} from './runtime';
import {
  callSolidBend,
  callSolidBoxUvs,
  callSolidExtrudeBeveled,
  callSolidLightmapUvs,
  callSolidMarkSeams,
  callSolidPackUvs,
  callSolidPanelLine,
  callSolidPlaneCut,
  callSolidSmooth,
  callSolidSnapToLimit,
  callSolidSpherize,
  callSolidStraightenUvs,
  callSolidSubdivide,
  callSolidSweepExt,
  callSolidTaper,
  callSolidTwist,
  callSolidUnwrapUvsEx,
} from './solid-p1-ops';
import type {
  FaceDir,
  Modeling,
  Path3D,
  Profile2D,
  Solid,
  SolidAabb,
  SolidAlmostTouchCheck,
  SolidArraySpec,
  SolidBendOptions,
  SolidBevelOptions,
  SolidBoxOptions,
  SolidBoxUvOptions,
  SolidClearanceCheck,
  SolidCsgOptions,
  SolidDiagnostic,
  SolidExtrudeFaceOptions,
  SolidExtrudeOptions,
  SolidFinishOptions,
  SolidGroundedCheck,
  SolidInsetOptions,
  SolidInspection,
  SolidLightmapUvOptions,
  SolidLoftOptions,
  SolidMeshExportOptions,
  SolidPackUvOptions,
  SolidPanelLineOptions,
  SolidPanelLineTarget,
  SolidPath3DOptions,
  SolidPlacementOptions,
  SolidPlaneCutOptions,
  SolidPlaneOptions,
  SolidPolyOptions,
  SolidProfile2DOptions,
  SolidRadialOptions,
  SolidRemeshOptions,
  SolidRevolveOptions,
  SolidShellOptions,
  SolidSimplifyOptions,
  SolidSmoothAddOptions,
  SolidSmoothOptions,
  SolidSnapToLimitOptions,
  SolidSpherizeOptions,
  SolidStraightenUvOptions,
  SolidSubdivideOptions,
  SolidSweepOptions,
  SolidTaperOptions,
  SolidTorusOptions,
  SolidTwistOptions,
  SolidUnwrapUvOptions,
  SolidWatertightCheck,
  Vec2,
  Vec3,
} from './types';

const ORIGIN: Vec3 = [0, 0, 0];
const MAX_RADIAL_SEGMENTS = 4096;
const MAX_HEIGHT_SEGMENTS = 4096;
const MAX_ARRAY_COUNT = 65_536;
const MAX_OP_ITERATIONS = 1024;
const MAX_UV_RESOLUTION = 16_384;

interface ScopeState {
  readonly wasm: ModelingKernelPolyWasmExports;
  readonly token: number;
  readonly solids: SolidImpl[];
  opIndex: number;
  disposed: boolean;
}

const SCOPE_ERROR_SENTINEL = 0xffff_ffff;
let cachedUtf8Encoder: TextEncoder | undefined;

function getUtf8Encoder(): TextEncoder {
  cachedUtf8Encoder ??= new TextEncoder();
  return cachedUtf8Encoder;
}

function checkSameInstance(
  expected: ModelingKernelPolyWasmExports,
  actual: ModelingKernelPolyWasmExports,
  op: string,
  opIndex: number,
): ModelingError | undefined {
  if (expected !== actual) {
    return modelingError(
      'model-precondition',
      'all solid operands belong to the same WASM kernel instance',
      { site: { op, opIndex }, field: 'wasm' },
      'recreate all solids within the active modeling kernel instance',
    );
  }
  return undefined;
}

function validateNonEmptySlot(
  slot: string | undefined,
  op: string,
  opIndex: number,
): ModelingError | undefined {
  if (slot !== undefined && slot.trim().length === 0) {
    return modelingError('model-invalid-argument', 'material slot name must be non-empty', {
      site: { op, opIndex },
      field: 'material',
    });
  }
  return undefined;
}

function stageHandlesAndSlot(
  wasm: ModelingKernelPolyWasmExports,
  handles: readonly bigint[],
  slot: string | undefined,
): { readonly toolsPtr: number; readonly slotPtr: number; readonly slotLen: number } {
  const handlesBytes = handles.length * 8;
  const alignedHandles = (handlesBytes + 7) & ~7;
  const encoded = slot === undefined ? undefined : getUtf8Encoder().encode(slot);
  const slotLen = encoded === undefined ? 0 : encoded.byteLength;
  const base = scratchAlloc(wasm, alignedHandles + slotLen);
  const hView = new BigUint64Array(wasm.memory.buffer, base, handles.length);
  for (let i = 0; i < handles.length; i++) hView[i] = handles[i] as bigint;
  const slotPtr = encoded === undefined ? 0 : base + alignedHandles;
  if (encoded !== undefined) {
    new Uint8Array(wasm.memory.buffer, slotPtr, slotLen).set(encoded);
  }
  return { toolsPtr: base, slotPtr, slotLen };
}

function checkPositiveArg(
  value: number,
  op: string,
  field: string,
  opIndex: number,
  label?: string,
): ModelingError | undefined {
  if (!Number.isFinite(value) || value <= 0) {
    return modelingError(
      'model-invalid-argument',
      `${field} is finite and greater than 0`,
      {
        site: label === undefined ? { op, opIndex } : { op, opIndex, label },
        field,
        [field]: value,
      },
      `pass a finite positive ${op} ${field} (${field} > 0)`,
    );
  }
  return undefined;
}

function scopeDisposedError(op: string, opIndex: number): ModelingError {
  return modelingError(
    'model-precondition',
    'modelingScope is still active',
    { site: { op, opIndex }, field: 'scope' },
    'do not invoke factory or handle methods after modelingScope() has exited',
  );
}

function runScopeAlloc<T>(
  scope: ScopeState | undefined,
  wasm: ModelingKernelPolyWasmExports,
  op: string,
  opIndex: number,
  fn: () => T,
): Result<T, ModelingError> {
  if (scope === undefined) return ok(fn());
  if (scope.disposed) return err(scopeDisposedError(op, opIndex));
  return withOwnerScope(wasm, scope.token, op, opIndex, fn);
}

class SolidImpl implements Solid {
  readonly error: ModelingError | undefined;
  readonly diagnostics: readonly SolidDiagnostic[] | undefined;
  private handle: bigint;
  private readonly wasm: ModelingKernelPolyWasmExports | undefined;
  private readonly scope: ScopeState | undefined;
  private isDisposed: boolean;

  constructor(
    handle: bigint,
    wasm: ModelingKernelPolyWasmExports | undefined,
    scope: ScopeState | undefined,
    error: ModelingError | undefined,
    diagnostics?: readonly SolidDiagnostic[],
  ) {
    this.handle = handle;
    this.wasm = wasm;
    this.scope = scope;
    this.error = error;
    this.diagnostics = diagnostics;
    this.isDisposed = false;
    if (handle !== 0n && wasm !== undefined && scope !== undefined) {
      scope.solids.push(this);
    }
  }

  static poisoned(error: ModelingError, scope?: ScopeState): SolidImpl {
    return new SolidImpl(0n, undefined, scope, error);
  }

  get disposed(): boolean {
    return this.isDisposed;
  }

  /** @internal */
  _rawHandle(): Result<
    { readonly wasm: ModelingKernelPolyWasmExports; readonly handle: bigint },
    ModelingError
  > {
    if (this.error !== undefined) return err(this.error);
    if (this.isDisposed || this.handle === 0n || this.wasm === undefined) {
      return err(
        modelingError(
          'model-precondition',
          'solid handle is live and not disposed',
          { field: 'handle' },
          'do not use a Solid after dispose() or outside its modelingScope()',
        ),
      );
    }
    if (this.scope?.disposed) {
      return err(
        modelingError(
          'model-precondition',
          'solid handle belongs to an active modelingScope',
          { field: 'scope' },
          'export to MeshAsset or run checks inside the modelingScope() callback',
        ),
      );
    }
    return ok({ wasm: this.wasm, handle: this.handle });
  }

  /** @internal Called by `ScopeState.dispose()` after `mk_solid_scope_pop` freed Rust memory in bulk. */
  _markScopeDropped(): void {
    if (this.isDisposed) return;
    this.isDisposed = true;
    this.handle = 0n;
  }

  dispose(): void {
    if (this.isDisposed) return;
    this.isDisposed = true;
    const h = this.handle;
    this.handle = 0n;
    if (h !== 0n && this.wasm !== undefined && !this.scope?.disposed) {
      this.wasm.mk_solid_drop(h);
    }
  }

  private nextOp(): number {
    if (this.scope === undefined) return 0;
    return this.scope.opIndex++;
  }

  private wrap(
    handle: bigint,
    wasm: ModelingKernelPolyWasmExports,
    diagnostics?: readonly SolidDiagnostic[],
  ): Solid {
    return new SolidImpl(handle, wasm, this.scope, undefined, diagnostics);
  }

  private runOwned<T>(
    wasm: ModelingKernelPolyWasmExports,
    op: string,
    opIndex: number,
    fn: () => T,
  ): Result<T, ModelingError> {
    // Derived handles explicitly belong to the receiver's owner scope, never an inner LIFO scope.
    return runScopeAlloc(this.scope, wasm, op, opIndex, fn);
  }

  private failFromWasm(
    wasm: ModelingKernelPolyWasmExports,
    op: string,
    opIndex: number,
    label?: string,
    extraDetail?: Readonly<Record<string, unknown>>,
    hint?: string,
  ): Solid {
    return SolidImpl.poisoned(
      readSolidError(wasm, op, opIndex, label, extraDetail, hint),
      this.scope,
    );
  }

  private collectToolSolids(
    wasm: ModelingKernelPolyWasmExports,
    other: Solid | readonly Solid[],
    opName: 'add' | 'cut' | 'intersect',
    opIndex: number,
  ): Result<readonly bigint[], ModelingError> {
    const tools = Array.isArray(other) ? other : [other];
    if (tools.length === 0) {
      return err(
        modelingError('model-invalid-argument', `${opName} requires at least one tool solid`, {
          site: { op: opName, opIndex },
        }),
      );
    }
    const toolHandles: bigint[] = [];
    for (const tool of tools) {
      if (!(tool instanceof SolidImpl)) {
        return err(
          modelingError('model-invalid-argument', `${opName} operand is a Solid handle`, {
            site: { op: opName, opIndex },
          }),
        );
      }
      const tr = tool._rawHandle();
      if (!tr.ok) return err(tr.error);
      const mismatch = checkSameInstance(wasm, tr.value.wasm, opName, opIndex);
      if (mismatch !== undefined) return err(mismatch);
      toolHandles.push(tr.value.handle);
    }
    return ok(toolHandles);
  }

  private csg(
    csgOp: 0 | 1 | 2,
    opName: 'add' | 'cut' | 'intersect',
    other: Solid | readonly Solid[],
    opts?: SolidCsgOptions,
  ): Solid {
    const opIndex = this.nextOp();
    const selfRes = this._rawHandle();
    if (!selfRes.ok) return SolidImpl.poisoned(selfRes.error, this.scope);
    const { wasm, handle } = selfRes.value;
    const slotErr = validateNonEmptySlot(opts?.material, opName, opIndex);
    if (slotErr !== undefined) return SolidImpl.poisoned(slotErr, this.scope);
    const collected = this.collectToolSolids(wasm, other, opName, opIndex);
    if (!collected.ok) return SolidImpl.poisoned(collected.error, this.scope);
    const toolHandles = collected.value;
    const staged = stageHandlesAndSlot(wasm, toolHandles, opts?.material);
    const outRes = this.runOwned(wasm, opName, opIndex, () =>
      wasm.mk_solid_csg_mat(
        handle,
        csgOp,
        staged.toolsPtr,
        toolHandles.length,
        staged.slotPtr,
        staged.slotLen,
        0,
        opts?.tolerance ?? DEFAULT_TOLERANCE,
      ),
    );
    if (!outRes.ok) return SolidImpl.poisoned(outRes.error, this.scope);
    if (outRes.value === 0n) {
      return this.failFromWasm(wasm, opName, opIndex, opts?.label);
    }
    return this.wrap(outRes.value, wasm, readSolidDiagnostics(wasm));
  }

  add(other: Solid | readonly Solid[], opts?: SolidCsgOptions): Solid {
    return this.csg(0, 'add', other, opts);
  }

  cut(other: Solid | readonly Solid[], opts?: SolidCsgOptions): Solid {
    return this.csg(1, 'cut', other, opts);
  }

  intersect(other: Solid | readonly Solid[], opts?: SolidCsgOptions): Solid {
    return this.csg(2, 'intersect', other, opts);
  }

  smoothAdd(other: Solid | readonly Solid[], opts: SolidSmoothAddOptions): Solid {
    const opIndex = this.nextOp();
    const selfRes = this._rawHandle();
    if (!selfRes.ok) return SolidImpl.poisoned(selfRes.error, this.scope);
    const others = Array.isArray(other) ? other : [other];
    if (others.length === 0) {
      return SolidImpl.poisoned(
        modelingError('model-invalid-argument', 'smoothAdd requires at least one operand solid', {
          site: { op: 'smoothAdd', opIndex },
        }),
        this.scope,
      );
    }
    const { wasm, handle } = selfRes.value;
    const handles: bigint[] = [handle];
    for (const o of others) {
      if (!(o instanceof SolidImpl)) {
        return SolidImpl.poisoned(
          modelingError('model-invalid-argument', 'smoothAdd operand is a Solid handle', {
            site: { op: 'smoothAdd', opIndex },
          }),
          this.scope,
        );
      }
      const or = o._rawHandle();
      if (!or.ok) return SolidImpl.poisoned(or.error, this.scope);
      const mismatch = checkSameInstance(wasm, or.value.wasm, 'smoothAdd', opIndex);
      if (mismatch !== undefined) return SolidImpl.poisoned(mismatch, this.scope);
      handles.push(or.value.handle);
    }
    const ptr = scratchAlloc(wasm, handles.length * 8);
    const view = new BigUint64Array(wasm.memory.buffer, ptr, handles.length);
    for (let i = 0; i < handles.length; i++) view[i] = handles[i] as bigint;
    const site = { op: 'smoothAdd', opIndex };
    const voxelRes = validatePositiveFinite('voxelSize', opts.voxelSize, site);
    if (!voxelRes.ok) return SolidImpl.poisoned(voxelRes.error, this.scope);
    const radiusRes = validateNonNegativeFinite('radius', opts.radius, site);
    if (!radiusRes.ok) return SolidImpl.poisoned(radiusRes.error, this.scope);
    const bandRes = validateCount('band', opts.band ?? 2, 1, 64, site);
    if (!bandRes.ok) return SolidImpl.poisoned(bandRes.error, this.scope);
    const outRes = this.runOwned(wasm, 'smoothAdd', opIndex, () =>
      wasm.mk_solid_smooth_add(
        ptr,
        handles.length,
        voxelRes.value,
        radiusRes.value,
        bandRes.value,
        0,
      ),
    );
    if (!outRes.ok) return SolidImpl.poisoned(outRes.error, this.scope);
    if (outRes.value === 0n) return this.failFromWasm(wasm, 'smoothAdd', opIndex, opts.label);
    // Voxel surface nets resets face materials to ['Default'] in Rust.
    let finalHandle = outRes.value;
    if (opts.material !== undefined) {
      const assigned = applyMaterial(
        wasm,
        this.scope,
        finalHandle,
        'all',
        DEFAULT_DIR_ANGLE_DEG,
        opts.material,
        true,
        opIndex,
      );
      if (!assigned.ok) return SolidImpl.poisoned(assigned.error, this.scope);
      finalHandle = assigned.value;
    }
    return this.wrap(finalHandle, wasm);
  }

  private applyTrs(
    op: string,
    at: Vec3,
    rot: Vec3 | undefined,
    scale: number | Vec3 | undefined,
    pivot: Vec3,
  ): Solid {
    const opIndex = this.nextOp();
    const selfRes = this._rawHandle();
    if (!selfRes.ok) return SolidImpl.poisoned(selfRes.error, this.scope);
    const site = { op, opIndex };
    if (!isValidVec3(at) || !isValidVec3(pivot) || (rot !== undefined && !isValidVec3(rot))) {
      return SolidImpl.poisoned(
        modelingError('model-invalid-argument', `${op} vectors must be finite Vec3 values`, {
          site,
        }),
        this.scope,
      );
    }
    const scaleRes = validateScaleFactors(scale, site);
    if (!scaleRes.ok) return SolidImpl.poisoned(scaleRes.error, this.scope);
    const { wasm, handle } = selfRes.value;
    const ptr = scratchAlloc(wasm, 13 * 8);
    const f64 = new Float64Array(wasm.memory.buffer, ptr, 13);
    writeTrsPivot(f64, 0, at, eulerDegToQuat(rot), scaleRes.value, pivot);
    const outRes = this.runOwned(wasm, op, opIndex, () =>
      wasm.mk_solid_transform(handle, ptr, SOLID_FLAG_TRS_PIVOT),
    );
    if (!outRes.ok) return SolidImpl.poisoned(outRes.error, this.scope);
    if (outRes.value === 0n) return this.failFromWasm(wasm, op, opIndex);
    return this.wrap(outRes.value, wasm);
  }

  translate(offset: Vec3): Solid {
    return this.applyTrs('translate', offset, undefined, undefined, ORIGIN);
  }

  rotate(eulerDeg: Vec3, pivot: Vec3 = ORIGIN): Solid {
    return this.applyTrs('rotate', ORIGIN, eulerDeg, undefined, pivot);
  }

  scale(factor: number | Vec3, pivot: Vec3 = ORIGIN): Solid {
    return this.applyTrs('scale', ORIGIN, undefined, factor, pivot);
  }

  mirror(axis: Axis, opts?: { readonly weldDistance?: number }): Solid {
    const opIndex = this.nextOp();
    const selfRes = this._rawHandle();
    if (!selfRes.ok) return SolidImpl.poisoned(selfRes.error, this.scope);
    const { wasm, handle } = selfRes.value;
    const outRes = this.runOwned(wasm, 'mirror', opIndex, () =>
      wasm.mk_solid_mirror(handle, axisId(axis), opts?.weldDistance ?? DEFAULT_TOLERANCE, 0),
    );
    if (!outRes.ok) return SolidImpl.poisoned(outRes.error, this.scope);
    if (outRes.value === 0n) return this.failFromWasm(wasm, 'mirror', opIndex);
    return this.wrap(outRes.value, wasm);
  }

  private scatterPoints(
    wasm: ModelingKernelPolyWasmExports,
    handle: bigint,
    spec: Extract<SolidArraySpec, { readonly kind: 'points' }>,
    site: { readonly op: string; readonly opIndex: number },
  ): Result<bigint, ModelingError> {
    const positions = spec.at;
    if (positions.length === 0) {
      return err(
        modelingError(
          'model-invalid-argument',
          "array kind 'points' requires a non-empty 'at' array",
          { site },
        ),
      );
    }
    if (positions.some((p) => !isValidVec3(p))) {
      return err(
        modelingError(
          'model-invalid-argument',
          "array kind 'points' requires finite Vec3 entries",
          { site },
        ),
      );
    }
    if (spec.rot !== undefined || spec.scale !== undefined) {
      if (spec.rot !== undefined && !isValidVec3(spec.rot)) {
        return err(
          modelingError('model-invalid-argument', 'array rot must be a finite Vec3', { site }),
        );
      }
      const scaleRes = validateScaleFactors(spec.scale, site);
      if (!scaleRes.ok) return scaleRes;
      const q = eulerDegToQuat(spec.rot);
      const s = scaleRes.value;
      const ptr = scratchAlloc(wasm, positions.length * 13 * 4);
      const f32 = new Float32Array(wasm.memory.buffer, ptr, positions.length * 13);
      for (let i = 0; i < positions.length; i++) {
        const p = positions[i];
        if (!p) continue;
        writeTrsPivot(f32, i * 13, p, q, s, ORIGIN);
      }
      return this.runOwned(wasm, site.op, site.opIndex, () =>
        wasm.mk_solid_scatter(0n, handle, ptr, positions.length, 3, 0, 0, DEFAULT_TOLERANCE),
      );
    }
    const ptr = scratchAlloc(wasm, positions.length * 3 * 4);
    const f32 = new Float32Array(wasm.memory.buffer, ptr, positions.length * 3);
    for (let i = 0; i < positions.length; i++) {
      const p = positions[i];
      if (!p) continue;
      f32[i * 3] = p[0];
      f32[i * 3 + 1] = p[1];
      f32[i * 3 + 2] = p[2];
    }
    return this.runOwned(wasm, site.op, site.opIndex, () =>
      wasm.mk_solid_scatter(0n, handle, ptr, positions.length, 0, 0, 0, DEFAULT_TOLERANCE),
    );
  }

  private scatterPattern(
    wasm: ModelingKernelPolyWasmExports,
    handle: bigint,
    spec: Exclude<SolidArraySpec, { readonly kind: 'points' }>,
    site: { readonly op: string; readonly opIndex: number },
  ): Result<bigint, ModelingError> {
    const countRes = validateCount('count', spec.count, 1, MAX_ARRAY_COUNT, site);
    if (!countRes.ok) return countRes;
    const count = countRes.value;
    if (spec.kind === 'linear') {
      if (!isValidVec3(spec.step)) {
        return err(
          modelingError('model-invalid-argument', 'array step must be a finite Vec3', { site }),
        );
      }
      const ptr = scratchAlloc(wasm, count * 3 * 4);
      const f32 = new Float32Array(wasm.memory.buffer, ptr, count * 3);
      for (let i = 0; i < count; i++) {
        f32[i * 3] = spec.step[0] * i;
        f32[i * 3 + 1] = spec.step[1] * i;
        f32[i * 3 + 2] = spec.step[2] * i;
      }
      return this.runOwned(wasm, site.op, site.opIndex, () =>
        wasm.mk_solid_scatter(0n, handle, ptr, count, 0, 0, 0, DEFAULT_TOLERANCE),
      );
    }
    const center = spec.center ?? ORIGIN;
    const totalDeg = spec.angleDeg ?? 360;
    if (!isValidVec3(center) || !Number.isFinite(totalDeg)) {
      return err(
        modelingError('model-invalid-argument', 'radial array center and angleDeg must be finite', {
          site,
        }),
      );
    }
    const divisor = Math.abs(totalDeg) >= 360 - 1e-6 ? count : Math.max(1, count - 1);
    const ptr = scratchAlloc(wasm, count * 13 * 4);
    const f32 = new Float32Array(wasm.memory.buffer, ptr, count * 13);
    for (let i = 0; i < count; i++) {
      const deg = (totalDeg * i) / divisor;
      const euler: Vec3 =
        spec.axis === 'x' ? [deg, 0, 0] : spec.axis === 'y' ? [0, deg, 0] : [0, 0, deg];
      writeTrsPivot(f32, i * 13, ORIGIN, eulerDegToQuat(euler), [1, 1, 1], center);
    }
    return this.runOwned(wasm, site.op, site.opIndex, () =>
      wasm.mk_solid_scatter(0n, handle, ptr, count, 3, 0, 0, DEFAULT_TOLERANCE),
    );
  }

  array(spec: SolidArraySpec): Solid {
    const opIndex = this.nextOp();
    const selfRes = this._rawHandle();
    if (!selfRes.ok) return SolidImpl.poisoned(selfRes.error, this.scope);
    const { wasm, handle } = selfRes.value;
    const site = { op: 'array', opIndex };
    const scatterRes =
      spec.kind === 'points'
        ? this.scatterPoints(wasm, handle, spec, site)
        : this.scatterPattern(wasm, handle, spec, site);
    if (!scatterRes.ok) return SolidImpl.poisoned(scatterRes.error, this.scope);
    if (scatterRes.value === 0n) return this.failFromWasm(wasm, 'array', opIndex);
    return this.wrap(scatterRes.value, wasm);
  }

  material(slot: string, where: FaceDir = 'all', angleDeg = DEFAULT_DIR_ANGLE_DEG): Solid {
    const opIndex = this.nextOp();
    const selfRes = this._rawHandle();
    if (!selfRes.ok) return SolidImpl.poisoned(selfRes.error, this.scope);
    const { wasm, handle } = selfRes.value;
    const assigned = applyMaterial(wasm, this.scope, handle, where, angleDeg, slot, false, opIndex);
    if (!assigned.ok) return SolidImpl.poisoned(assigned.error, this.scope);
    return this.wrap(assigned.value, wasm);
  }

  bevel(where: FaceDir, opts: SolidBevelOptions): Solid {
    const opIndex = this.nextOp();
    const selfRes = this._rawHandle();
    if (!selfRes.ok) return SolidImpl.poisoned(selfRes.error, this.scope);
    const widthErr = checkPositiveArg(opts.width, 'bevel', 'width', opIndex, opts.label);
    if (widthErr !== undefined) return SolidImpl.poisoned(widthErr, this.scope);
    const slotErr = validateNonEmptySlot(opts.material, 'bevel', opIndex);
    if (slotErr !== undefined) return SolidImpl.poisoned(slotErr, this.scope);
    const { wasm, handle } = selfRes.value;
    const site = {
      op: 'bevel',
      opIndex,
      ...(opts.label === undefined ? {} : { label: opts.label }),
    };
    const widthRes = validatePositiveFinite('width', opts.width, site);
    if (!widthRes.ok) return SolidImpl.poisoned(widthRes.error, this.scope);
    const segRes = validateCount('segments', opts.segments ?? 1, 1, MAX_OP_ITERATIONS, site);
    if (!segRes.ok) return SolidImpl.poisoned(segRes.error, this.scope);
    const angleDeg = opts.angleDeg ?? DEFAULT_DIR_ANGLE_DEG;
    const dihedralDeg = opts.dihedralDeg ?? DEFAULT_ALL_BEVEL_DIHEDRAL_DEG;
    const sharpOnly = where !== 'vertical';
    const slot =
      opts.material === undefined ? { ptr: 0, len: 0 } : encodeUtf8ToScratch(wasm, opts.material);
    const outRes = this.runOwned(wasm, 'bevel', opIndex, () =>
      wasm.mk_solid_bevel_mat(
        handle,
        dirMask(where, sharpOnly),
        angleDeg,
        dihedralDeg,
        widthRes.value,
        segRes.value,
        slot.ptr,
        slot.len,
        0,
        opts.tolerance ?? DEFAULT_TOLERANCE,
      ),
    );
    if (!outRes.ok) return SolidImpl.poisoned(outRes.error, this.scope);
    if (outRes.value === 0n) {
      const kerr = readSolidError(wasm, 'bevel', opIndex, opts.label);
      if (kerr.code === 'model-selection-empty') {
        return SolidImpl.poisoned(
          modelingError(
            kerr.code,
            kerr.expected,
            { ...(kerr.detail ?? {}), where, angleDeg, dihedralDeg },
            `no edges matched bevel('${where}') in the solid's current orientation (angleDeg=${angleDeg}°, dihedralDeg=${dihedralDeg}°); apply rotate() after semantic bevel(), or widen angleDeg / check FaceDir`,
          ),
          this.scope,
        );
      }
      return SolidImpl.poisoned(kerr, this.scope);
    }
    return this.wrap(outRes.value, wasm, readSolidDiagnostics(wasm));
  }

  inset(where: FaceDir, opts: SolidInsetOptions): Solid {
    const opIndex = this.nextOp();
    const selfRes = this._rawHandle();
    if (!selfRes.ok) return SolidImpl.poisoned(selfRes.error, this.scope);
    const thickErr = checkPositiveArg(opts.thickness, 'inset', 'thickness', opIndex, opts.label);
    if (thickErr !== undefined) return SolidImpl.poisoned(thickErr, this.scope);
    const slotErr = validateNonEmptySlot(opts.material, 'inset', opIndex);
    if (slotErr !== undefined) return SolidImpl.poisoned(slotErr, this.scope);
    const { wasm, handle } = selfRes.value;
    const angleDeg = opts.angleDeg ?? DEFAULT_DIR_ANGLE_DEG;
    const defaultRegion =
      where === 'sides' || where === 'vertical' || where === 'all' ? 'perFace' : 'merged';
    const slot =
      opts.material === undefined ? { ptr: 0, len: 0 } : encodeUtf8ToScratch(wasm, opts.material);
    const outRes = this.runOwned(wasm, 'inset', opIndex, () =>
      wasm.mk_solid_inset(
        handle,
        dirMask(where),
        angleDeg,
        opts.thickness,
        opts.depth ?? 0,
        regionModeId(opts.region ?? defaultRegion),
        slot.ptr,
        slot.len,
        0,
      ),
    );
    if (!outRes.ok) return SolidImpl.poisoned(outRes.error, this.scope);
    if (outRes.value === 0n) return this.failFromWasm(wasm, 'inset', opIndex, opts.label);
    return this.wrap(outRes.value, wasm);
  }

  extrude(where: FaceDir, distance: number, opts?: SolidExtrudeFaceOptions): Solid {
    const opIndex = this.nextOp();
    const selfRes = this._rawHandle();
    if (!selfRes.ok) return SolidImpl.poisoned(selfRes.error, this.scope);
    const slotErr = validateNonEmptySlot(opts?.material, 'extrude', opIndex);
    if (slotErr !== undefined) return SolidImpl.poisoned(slotErr, this.scope);
    const { wasm, handle } = selfRes.value;
    const angleDeg = opts?.angleDeg ?? DEFAULT_DIR_ANGLE_DEG;
    const defaultRegion =
      where === 'sides' || where === 'vertical' || where === 'all' ? 'perFace' : 'merged';
    const slot =
      opts?.material === undefined ? { ptr: 0, len: 0 } : encodeUtf8ToScratch(wasm, opts.material);
    const outRes = this.runOwned(wasm, 'extrude', opIndex, () =>
      wasm.mk_solid_extrude(
        handle,
        dirMask(where),
        angleDeg,
        distance,
        regionModeId(opts?.region ?? defaultRegion),
        slot.ptr,
        slot.len,
        0,
      ),
    );
    if (!outRes.ok) return SolidImpl.poisoned(outRes.error, this.scope);
    if (outRes.value === 0n) return this.failFromWasm(wasm, 'extrude', opIndex, opts?.label);
    return this.wrap(outRes.value, wasm);
  }

  shell(opts: SolidShellOptions): Solid {
    const opIndex = this.nextOp();
    const selfRes = this._rawHandle();
    if (!selfRes.ok) return SolidImpl.poisoned(selfRes.error, this.scope);
    const thickErr = checkPositiveArg(opts.thickness, 'shell', 'thickness', opIndex, opts.label);
    if (thickErr !== undefined) return SolidImpl.poisoned(thickErr, this.scope);
    const { wasm, handle } = selfRes.value;
    const openMask = opts.open === undefined ? 0 : dirMask(opts.open);
    const shellDir = opts.direction === 'out' ? 1 : opts.direction === 'both' ? 2 : 0;
    const outRes = this.runOwned(wasm, 'shell', opIndex, () =>
      wasm.mk_solid_shell(
        handle,
        openMask,
        opts.angleDeg ?? DEFAULT_DIR_ANGLE_DEG,
        opts.thickness,
        shellDir,
        opts.clamp === false ? 0 : 1,
        0,
        opts.tolerance ?? DEFAULT_TOLERANCE,
      ),
    );
    if (!outRes.ok) return SolidImpl.poisoned(outRes.error, this.scope);
    if (outRes.value === 0n) {
      const kerr = readSolidError(wasm, 'shell', opIndex, opts.label);
      if (kerr.code === 'model-selection-empty') {
        return SolidImpl.poisoned(
          modelingError(
            kerr.code,
            kerr.expected,
            {
              ...(kerr.detail ?? {}),
              open: opts.open,
              angleDeg: opts.angleDeg ?? DEFAULT_DIR_ANGLE_DEG,
            },
            "no faces matched shell({ open }) in the solid's current orientation; apply rotate() after semantic shell(), or widen angleDeg / check FaceDir",
          ),
          this.scope,
        );
      }
      return SolidImpl.poisoned(kerr, this.scope);
    }
    return this.wrap(outRes.value, wasm, readSolidDiagnostics(wasm));
  }

  panelLine(target: SolidPanelLineTarget, opts: SolidPanelLineOptions): Solid {
    const opIndex = this.nextOp();
    const selfRes = this._rawHandle();
    if (!selfRes.ok) return SolidImpl.poisoned(selfRes.error, this.scope);
    const wErr = checkPositiveArg(opts.width, 'panelLine', 'width', opIndex, opts.label);
    if (wErr !== undefined) return SolidImpl.poisoned(wErr, this.scope);
    const dErr = checkPositiveArg(opts.depth, 'panelLine', 'depth', opIndex, opts.label);
    if (dErr !== undefined) return SolidImpl.poisoned(dErr, this.scope);
    const { wasm, handle } = selfRes.value;
    let callErr: ModelingError | undefined;
    const outRes = this.runOwned(wasm, 'panelLine', opIndex, () => {
      const r = callSolidPanelLine(wasm, handle, target, opts, opIndex);
      if (!r.ok) {
        callErr = r.error;
        return 0n;
      }
      return r.value;
    });
    if (!outRes.ok) return SolidImpl.poisoned(outRes.error, this.scope);
    if (callErr !== undefined) return SolidImpl.poisoned(callErr, this.scope);
    if (outRes.value === 0n) return this.failFromWasm(wasm, 'panelLine', opIndex, opts.label);
    return this.wrap(outRes.value, wasm, readSolidDiagnostics(wasm));
  }

  planeCut(point: Vec3, normal: Vec3, opts?: SolidPlaneCutOptions): Solid {
    const opIndex = this.nextOp();
    const selfRes = this._rawHandle();
    if (!selfRes.ok) return SolidImpl.poisoned(selfRes.error, this.scope);
    const { wasm, handle } = selfRes.value;
    const outRes = this.runOwned(wasm, 'planeCut', opIndex, () =>
      callSolidPlaneCut(wasm, handle, point, normal, opts),
    );
    if (!outRes.ok) return SolidImpl.poisoned(outRes.error, this.scope);
    if (outRes.value === 0n) return this.failFromWasm(wasm, 'planeCut', opIndex, opts?.label);
    return this.wrap(outRes.value, wasm, readSolidDiagnostics(wasm));
  }

  bend(opts: SolidBendOptions): Solid {
    return this.runP1Op('bend', (wasm, handle) => callSolidBend(wasm, handle, opts));
  }

  twist(opts: SolidTwistOptions): Solid {
    return this.runP1Op('twist', (wasm, handle) => callSolidTwist(wasm, handle, opts));
  }

  taper(opts: SolidTaperOptions): Solid {
    return this.runP1Op('taper', (wasm, handle) => callSolidTaper(wasm, handle, opts));
  }

  spherize(opts: SolidSpherizeOptions): Solid {
    return this.runP1Op('spherize', (wasm, handle) => callSolidSpherize(wasm, handle, opts));
  }

  smooth(opts?: SolidSmoothOptions): Solid {
    return this.runP1Op('smooth', (wasm, handle) => callSolidSmooth(wasm, handle, opts));
  }

  subdivide(opts?: SolidSubdivideOptions): Solid {
    return this.runP1Op('subdivide', (wasm, handle) => callSolidSubdivide(wasm, handle, opts));
  }

  snapToLimit(opts?: SolidSnapToLimitOptions): Solid {
    return this.runP1Op('snapToLimit', (wasm, handle) => callSolidSnapToLimit(wasm, handle, opts));
  }

  markSeams(edges: readonly number[], marked = true): Solid {
    return this.runP1Op('markSeams', (wasm, handle) =>
      callSolidMarkSeams(wasm, handle, edges, marked),
    );
  }

  boxUvs(opts?: SolidBoxUvOptions): Solid {
    return this.runP1Op('boxUvs', (wasm, handle) => callSolidBoxUvs(wasm, handle, opts));
  }

  packUvs(opts?: SolidPackUvOptions): Solid {
    return this.runP1Op('packUvs', (wasm, handle) => callSolidPackUvs(wasm, handle, opts));
  }

  lightmapUvs(opts?: SolidLightmapUvOptions): Solid {
    return this.runP1Op('lightmapUvs', (wasm, handle) => callSolidLightmapUvs(wasm, handle, opts));
  }

  straightenUvs(opts?: SolidStraightenUvOptions): Solid {
    return this.runP1Op('straightenUvs', (wasm, handle) =>
      callSolidStraightenUvs(wasm, handle, opts),
    );
  }

  private runP1Op(
    op: string,
    fn: (wasm: ModelingKernelPolyWasmExports, handle: bigint) => bigint,
  ): Solid {
    const opIndex = this.nextOp();
    const selfRes = this._rawHandle();
    if (!selfRes.ok) return SolidImpl.poisoned(selfRes.error, this.scope);
    const { wasm, handle } = selfRes.value;
    const outRes = this.runOwned(wasm, op, opIndex, () => fn(wasm, handle));
    if (!outRes.ok) return SolidImpl.poisoned(outRes.error, this.scope);
    if (outRes.value === 0n) return this.failFromWasm(wasm, op, opIndex);
    return this.wrap(outRes.value, wasm, readSolidDiagnostics(wasm));
  }

  remesh(opts: SolidRemeshOptions): Solid {
    const opIndex = this.nextOp();
    const selfRes = this._rawHandle();
    if (!selfRes.ok) return SolidImpl.poisoned(selfRes.error, this.scope);
    const { wasm, handle } = selfRes.value;
    const site = { op: 'remesh', opIndex };
    const edgeRes = validatePositiveFinite('targetEdgeLength', opts.targetEdgeLength, site);
    if (!edgeRes.ok) return SolidImpl.poisoned(edgeRes.error, this.scope);
    const iterRes = validateCount('iterations', opts.iterations ?? 3, 1, MAX_OP_ITERATIONS, site);
    if (!iterRes.ok) return SolidImpl.poisoned(iterRes.error, this.scope);
    // Default constraints: preserve boundary (1) | sharp (4) | seam (16) | material (64) | label (256)
    const defaultConstraints = 1 | (1 << 2) | (1 << 4) | (1 << 6) | (1 << 8);
    const outRes = this.runOwned(wasm, 'remesh', opIndex, () =>
      wasm.mk_solid_remesh(handle, edgeRes.value, iterRes.value, defaultConstraints, 0),
    );
    if (!outRes.ok) return SolidImpl.poisoned(outRes.error, this.scope);
    if (outRes.value === 0n) return this.failFromWasm(wasm, 'remesh', opIndex);
    return this.wrap(outRes.value, wasm, readSolidDiagnostics(wasm));
  }

  simplify(opts: SolidSimplifyOptions): Solid {
    const opIndex = this.nextOp();
    const selfRes = this._rawHandle();
    if (!selfRes.ok) return SolidImpl.poisoned(selfRes.error, this.scope);
    const { wasm, handle } = selfRes.value;
    const site = { op: 'simplify', opIndex };
    if (opts.targetTriangles !== undefined) {
      const targetRes = validateCount('targetTriangles', opts.targetTriangles, 1, 10_000_000, site);
      if (!targetRes.ok) return SolidImpl.poisoned(targetRes.error, this.scope);
    }
    if (opts.maxError !== undefined) {
      const errRes = validateNonNegativeFinite('maxError', opts.maxError, site);
      if (!errRes.ok) return SolidImpl.poisoned(errRes.error, this.scope);
    }
    const defaultConstraints = 1 | (1 << 2) | (1 << 4) | (1 << 6) | (1 << 8);
    const outRes = this.runOwned(wasm, 'simplify', opIndex, () =>
      wasm.mk_solid_simplify(
        handle,
        opts.targetTriangles ?? 0,
        opts.maxError ?? 0,
        defaultConstraints,
        0,
      ),
    );
    if (!outRes.ok) return SolidImpl.poisoned(outRes.error, this.scope);
    if (outRes.value === 0n) return this.failFromWasm(wasm, 'simplify', opIndex);
    return this.wrap(outRes.value, wasm, readSolidDiagnostics(wasm));
  }

  unwrapUvs(opts: SolidUnwrapUvOptions = {}): Solid {
    const opIndex = this.nextOp();
    const selfRes = this._rawHandle();
    if (!selfRes.ok) return SolidImpl.poisoned(selfRes.error, this.scope);
    if (opts.strategy !== undefined) {
      return this.runP1Op('unwrapUvs', (wasm, handle) => callSolidUnwrapUvsEx(wasm, handle, opts));
    }
    if (opts.seams === 'marked') {
      return SolidImpl.poisoned(
        modelingError(
          'model-invalid-argument',
          "marked seams require an explicit unwrap strategy ('conformal' or 'autoChart')",
          { site: { op: 'unwrapUvs', opIndex }, field: 'seams' },
          "pass strategy: 'conformal' after markSeams(), or omit seams for automatic 'sharp' seams",
        ),
        this.scope,
      );
    }
    const mode = opts.mode ?? 'auto';
    const scale = opts.scale ?? 1;
    if (!Number.isFinite(scale) || scale <= 0) {
      return SolidImpl.poisoned(
        modelingError('model-invalid-argument', 'unwrapUvs scale must be finite and > 0', {
          site: { op: 'unwrapUvs', opIndex },
          scale,
        }),
        this.scope,
      );
    }
    const site = { op: 'unwrapUvs', opIndex };
    const resolutionRes = validateCount(
      'resolution',
      opts.resolution ?? 1024,
      16,
      MAX_UV_RESOLUTION,
      site,
    );
    if (!resolutionRes.ok) return SolidImpl.poisoned(resolutionRes.error, this.scope);
    const paddingRes = validateNonNegativeFinite('paddingPx', opts.paddingPx ?? 4, site);
    if (!paddingRes.ok) return SolidImpl.poisoned(paddingRes.error, this.scope);
    const { wasm, handle } = selfRes.value;
    const outRes = this.runOwned(wasm, 'unwrapUvs', opIndex, () =>
      mode === 'box'
        ? wasm.mk_solid_project_box_uv(handle, scale, 0)
        : wasm.mk_solid_unwrap_uvs(
            handle,
            mode === 'auto' ? 0 : 1,
            opts.angleDeg ?? 45,
            resolutionRes.value,
            paddingRes.value,
            0,
          ),
    );
    if (!outRes.ok) return SolidImpl.poisoned(outRes.error, this.scope);
    if (outRes.value === 0n) return this.failFromWasm(wasm, 'unwrapUvs', opIndex);
    return this.wrap(outRes.value, wasm);
  }

  toMeshAsset(opts: SolidMeshExportOptions): Result<MeshAsset, ModelingError> {
    const opIndex = this.nextOp();
    const selfRes = this._rawHandle();
    if (!selfRes.ok) return selfRes;
    return exportSolidToMeshAsset(selfRes.value.wasm, selfRes.value.handle, opts, opIndex);
  }

  finish(
    opts: SolidFinishOptions,
  ): Result<Readonly<Record<string, MeshAsset | MaterialAsset>>, ModelingError> {
    if (!/^[a-z0-9][a-z0-9_.-]*$/.test(opts.key)) {
      return err(
        modelingError('model-invalid-argument', 'key is a lowercase Pack source key segment', {
          key: opts.key,
        }),
      );
    }
    const exported = this.toMeshAsset(opts);
    if (!exported.ok) return exported;
    const meshKey = `mesh/${opts.key}`;
    if (opts.materials === undefined) return ok({ [meshKey]: exported.value });
    return bindFinishMaterials(meshKey, exported.value, opts.packageId, opts.materials);
  }
}

function applyMaterial(
  wasm: ModelingKernelPolyWasmExports,
  scope: ScopeState | undefined,
  handle: bigint,
  where: FaceDir,
  angleDeg: number,
  slot: string,
  consume: boolean,
  opIndex: number,
): Result<bigint, ModelingError> {
  const slotErr = validateNonEmptySlot(slot, 'material', opIndex);
  if (slotErr !== undefined) return err(slotErr);
  const { ptr, len } = encodeUtf8ToScratch(wasm, slot);
  const outRes = runScopeAlloc(scope, wasm, 'material', opIndex, () =>
    wasm.mk_solid_assign_material(
      handle,
      dirMask(where),
      angleDeg,
      ptr,
      len,
      consume ? SOLID_FLAG_CONSUME : 0,
    ),
  );
  if (!outRes.ok) return outRes;
  if (outRes.value === 0n) return err(readSolidError(wasm, 'material', opIndex));
  return ok(outRes.value);
}

function scatterCreatedHandle(
  wasm: ModelingKernelPolyWasmExports,
  scope: ScopeState | undefined,
  handle: bigint,
  positions: readonly Vec3[],
  needsTransform: boolean,
  combinedRot: readonly [number, number, number, number],
  scale: Vec3,
  pivot: Vec3,
  opName: string,
  opIndex: number,
  label: string | undefined,
): Result<bigint, ModelingError> {
  if (positions.length === 0) {
    wasm.mk_solid_drop(handle);
    return err(
      modelingError('model-invalid-argument', `${opName} batch 'at' array must be non-empty`, {
        site: { op: opName, opIndex },
      }),
    );
  }
  const mode = needsTransform ? 3 : 0;
  const floatsPer = needsTransform ? 13 : 3;
  const ptr = scratchAlloc(wasm, positions.length * floatsPer * 4);
  const f32 = new Float32Array(wasm.memory.buffer, ptr, positions.length * floatsPer);
  for (let i = 0; i < positions.length; i++) {
    const pos = positions[i];
    if (pos === undefined) continue;
    if (needsTransform) {
      writeTrsPivot(f32, i * 13, pos, combinedRot, scale, pivot);
    } else {
      f32[i * 3] = pos[0];
      f32[i * 3 + 1] = pos[1];
      f32[i * 3 + 2] = pos[2];
    }
  }
  const scatteredRes = runScopeAlloc(scope, wasm, opName, opIndex, () =>
    wasm.mk_solid_scatter(0n, handle, ptr, positions.length, mode, 0, 0, DEFAULT_TOLERANCE),
  );
  wasm.mk_solid_drop(handle);
  if (!scatteredRes.ok) return scatteredRes;
  if (scatteredRes.value === 0n) return err(readSolidError(wasm, opName, opIndex, label));
  return ok(scatteredRes.value);
}

function validatePlacementOpts(
  opts: SolidPlacementOptions | undefined,
  opName: string,
  opIndex: number,
): Result<
  {
    readonly scale: Vec3;
    readonly pivot: Vec3;
    readonly singleAt: Vec3 | undefined;
  },
  ModelingError
> {
  const site = { op: opName, opIndex, ...(opts?.label === undefined ? {} : { label: opts.label }) };
  const scaleRes = validateScaleFactors(opts?.scale, site);
  if (!scaleRes.ok) return scaleRes;
  const pivot = opts?.pivot ?? ORIGIN;
  if (!isValidVec3(pivot)) {
    return err(
      modelingError('model-invalid-argument', `${opName} pivot must be a finite Vec3`, { site }),
    );
  }
  if (opts?.rot !== undefined && !isValidVec3(opts.rot)) {
    return err(
      modelingError('model-invalid-argument', `${opName} rot must be a finite Vec3`, { site }),
    );
  }
  if (opts?.at === undefined) {
    return ok({ scale: scaleRes.value, pivot, singleAt: undefined });
  }
  if (isVec3Array(opts.at)) {
    if (opts.at.length === 0 || opts.at.some((p) => !isValidVec3(p))) {
      return err(
        modelingError(
          'model-invalid-argument',
          `${opName} batch 'at' must be a non-empty array of finite Vec3 positions`,
          { site },
        ),
      );
    }
    return ok({ scale: scaleRes.value, pivot, singleAt: undefined });
  }
  if (!isValidVec3(opts.at)) {
    return err(
      modelingError('model-invalid-argument', `${opName} 'at' must be a finite Vec3`, { site }),
    );
  }
  return ok({
    scale: scaleRes.value,
    pivot,
    singleAt: [opts.at[0], opts.at[1], opts.at[2]] as const,
  });
}

function applyCreatedPlacement(
  wasm: ModelingKernelPolyWasmExports,
  scope: ScopeState | undefined,
  handle: bigint,
  opts: SolidPlacementOptions | undefined,
  singleAt: Vec3 | undefined,
  needsTrs: boolean,
  combinedRot: readonly [number, number, number, number],
  scale: Vec3,
  pivot: Vec3,
  alreadyTranslated: boolean,
  opName: string,
  opIndex: number,
): Result<bigint, ModelingError> {
  if (opts?.at !== undefined && isVec3Array(opts.at)) {
    return scatterCreatedHandle(
      wasm,
      scope,
      handle,
      opts.at,
      needsTrs,
      combinedRot,
      scale,
      pivot,
      opName,
      opIndex,
      opts.label,
    );
  }
  const at: Vec3 = singleAt ?? ORIGIN;
  const hasOffset = !alreadyTranslated && (at[0] !== 0 || at[1] !== 0 || at[2] !== 0);
  if (!needsTrs && !hasOffset) return ok(handle);
  const ptr = scratchAlloc(wasm, 13 * 8);
  const f64 = new Float64Array(wasm.memory.buffer, ptr, 13);
  writeTrsPivot(f64, 0, at, combinedRot, scale, pivot);
  const transformedRes = runScopeAlloc(scope, wasm, opName, opIndex, () =>
    wasm.mk_solid_transform(handle, ptr, SOLID_FLAG_CONSUME | SOLID_FLAG_TRS_PIVOT),
  );
  if (!transformedRes.ok) {
    wasm.mk_solid_drop(handle);
    return transformedRes;
  }
  if (transformedRes.value === 0n) {
    wasm.mk_solid_drop(handle);
    return err(readSolidError(wasm, opName, opIndex, opts?.label));
  }
  return ok(transformedRes.value);
}

function finalizeCreated(
  wasm: ModelingKernelPolyWasmExports,
  scope: ScopeState | undefined,
  baseHandle: bigint,
  opts: SolidPlacementOptions | undefined,
  initialRot: readonly [number, number, number, number] | undefined,
  alreadyTranslated: boolean,
  opIndex: number,
  opName: string,
): Solid {
  const placed = validatePlacementOpts(opts, opName, opIndex);
  if (!placed.ok) {
    wasm.mk_solid_drop(baseHandle);
    return SolidImpl.poisoned(placed.error, scope);
  }
  const { scale, pivot, singleAt } = placed.value;
  const needsTrs = opts?.rot !== undefined || opts?.scale !== undefined || initialRot !== undefined;
  const userRot = opts?.rot !== undefined ? eulerDegToQuat(opts.rot) : undefined;
  const combinedRot: readonly [number, number, number, number] =
    userRot !== undefined && initialRot !== undefined
      ? mulQuat(userRot, initialRot)
      : (userRot ?? initialRot ?? [0, 0, 0, 1]);

  const placedHandle = applyCreatedPlacement(
    wasm,
    scope,
    baseHandle,
    opts,
    singleAt,
    needsTrs,
    combinedRot,
    scale,
    pivot,
    alreadyTranslated,
    opName,
    opIndex,
  );
  if (!placedHandle.ok) return SolidImpl.poisoned(placedHandle.error, scope);
  let handle = placedHandle.value;
  if (opts?.material !== undefined) {
    const assigned = applyMaterial(
      wasm,
      scope,
      handle,
      'all',
      DEFAULT_DIR_ANGLE_DEG,
      opts.material,
      true,
      opIndex,
    );
    if (!assigned.ok) {
      wasm.mk_solid_drop(handle);
      return SolidImpl.poisoned(assigned.error, scope);
    }
    handle = assigned.value;
  }
  return new SolidImpl(handle, wasm, scope, undefined);
}

function validateExtrudeInputs(
  profile: Profile2D,
  depth: number,
  opts: SolidExtrudeOptions | undefined,
  site: { readonly op: string; readonly opIndex: number; readonly label?: string },
): Result<
  {
    readonly steps: number;
    readonly bevelSegs: number;
    readonly axisRot: readonly [number, number, number, number] | undefined;
  },
  ModelingError
> {
  if (profile.error !== undefined) return err(profile.error);
  if (profile.closed === false) {
    return err(
      modelingError('model-invalid-argument', 'extrude requires a closed Profile2D cross-section', {
        site,
        field: 'closed',
      }),
    );
  }
  if (!Number.isFinite(depth) || depth === 0) {
    return err(
      modelingError('model-invalid-argument', 'extrude depth must be finite and non-zero', {
        site,
        depth,
      }),
    );
  }
  const stepsRes = validateCount('steps', opts?.steps ?? 1, 1, MAX_HEIGHT_SEGMENTS, site);
  if (!stepsRes.ok) return stepsRes;
  let bevelSegs = 1;
  if (opts?.bevel !== undefined) {
    const bvRes = validateNonNegativeFinite('bevel', opts.bevel, site);
    if (!bvRes.ok) return bvRes;
    if (opts.bevel > 0) {
      if (opts.bevel * 2 >= Math.abs(depth)) {
        return err(
          modelingError(
            'model-invalid-argument',
            'extrude bevel must be strictly less than half |depth| so caps fit within [0, depth]',
            { site, field: 'bevel', bevel: opts.bevel, depth },
            'reduce bevel below |depth| / 2',
          ),
        );
      }
      const bsRes = validateCount(
        'bevelSegments',
        opts.bevelSegments ?? 1,
        1,
        MAX_OP_ITERATIONS,
        site,
      );
      if (!bsRes.ok) return bsRes;
      bevelSegs = bsRes.value;
    }
  }
  let axisRot: readonly [number, number, number, number] | undefined;
  if (opts?.axis !== undefined && opts.axis !== 'z') {
    const qRes = quatFromZTo(opts.axis);
    if (!qRes.ok) return qRes;
    axisRot = qRes.value;
  }
  return ok({ steps: stepsRes.value, bevelSegs, axisRot });
}

function validateRevolveInputs(
  profile: Profile2D,
  opts: SolidRevolveOptions | undefined,
  site: { readonly op: string; readonly opIndex: number; readonly label?: string },
): Result<
  { readonly angleDeg: number; readonly segs: number; readonly pts: Vec2[] },
  ModelingError
> {
  if (profile.error !== undefined) return err(profile.error);
  if (profile.holes !== undefined && profile.holes.length > 0) {
    return err(
      modelingError(
        'model-invalid-argument',
        'revolve does not support Profile2D with holes; revolve the outer loop and subtract cavities with cut()',
        { site, field: 'holes', holeCount: profile.holes.length },
      ),
    );
  }
  const closed = opts?.closed === true;
  if (closed && profile.closed === false) {
    return err(
      modelingError(
        'model-invalid-argument',
        'closed: true requires a closed cross-section profile, not an open generator (closed: false)',
        { site, field: 'closed' },
      ),
    );
  }
  const angleDeg = opts?.angleDeg ?? 360;
  if (!Number.isFinite(angleDeg) || angleDeg <= 0 || angleDeg > 360) {
    return err(
      modelingError('model-invalid-argument', 'revolve angleDeg must be finite within (0, 360]', {
        site,
        angleDeg,
      }),
    );
  }
  const minSegs = Math.abs(angleDeg - 360) < 1e-12 ? 3 : 1;
  const segRes = validateCount(
    'segments',
    opts?.segments ?? 24,
    minSegs,
    MAX_RADIAL_SEGMENTS,
    site,
  );
  if (!segRes.ok) return segRes;
  const pts: Vec2[] = [...profile.points];
  if (closed) {
    if (pts.some((p) => Math.abs(p[0]) <= 1e-9)) {
      return err(
        modelingError(
          'model-invalid-argument',
          'closed revolve profile cannot touch the revolve axis (r == 0)',
          { site, field: 'closed' },
          'axis-touching solid profiles must omit closed or pass closed: false; use closed: true only for r > 0 rings',
        ),
      );
    }
    const first = pts[0];
    const last = pts[pts.length - 1];
    if (
      first !== undefined &&
      last !== undefined &&
      (first[0] !== last[0] || first[1] !== last[1])
    ) {
      pts.push(first);
    }
  }
  return ok({ angleDeg, segs: segRes.value, pts });
}

function validateSweepInputs(
  profile: Profile2D,
  along: Path3D,
  opts: SolidSweepOptions | undefined,
  site: { readonly op: string; readonly opIndex: number; readonly label?: string },
): Result<
  {
    readonly scaleStart: number;
    readonly scaleEnd: number;
    readonly twistDeg: number;
    readonly sharpAngleDeg: number;
  },
  ModelingError
> {
  if (profile.error !== undefined) return err(profile.error);
  if (along.error !== undefined) return err(along.error);
  if (profile.closed === false) {
    return err(
      modelingError('model-invalid-argument', 'sweep requires a closed Profile2D cross-section', {
        site,
        field: 'closed',
      }),
    );
  }
  if (profile.holes !== undefined && profile.holes.length > 0) {
    return err(
      modelingError(
        'model-invalid-argument',
        'sweep does not support Profile2D with holes; sweep the outer profile and subtract cavities with cut(), or use extrude() for straight profiles with holes',
        { site, field: 'holes', holeCount: profile.holes.length },
      ),
    );
  }
  const [scaleStart, scaleEnd] = opts?.profileScale ?? [1, 1];
  const twistDeg = opts?.twistDeg ?? 0;
  const sharpAngleDeg = opts?.sharpAngleDeg ?? DEFAULT_SHARP_ANGLE_DEG;
  if (
    !Number.isFinite(scaleStart) ||
    !Number.isFinite(scaleEnd) ||
    scaleStart <= 0 ||
    scaleEnd <= 0 ||
    !Number.isFinite(twistDeg) ||
    !Number.isFinite(sharpAngleDeg)
  ) {
    return err(
      modelingError(
        'model-invalid-argument',
        'sweep profileScale entries must be finite > 0, and twistDeg/sharpAngleDeg must be finite',
        { site, profileScale: [scaleStart, scaleEnd], twistDeg, sharpAngleDeg },
      ),
    );
  }
  return ok({ scaleStart, scaleEnd, twistDeg, sharpAngleDeg });
}

function isProfile2d(item: Profile2D | readonly Vec3[]): item is Profile2D {
  return !Array.isArray(item) && (item as Profile2D).kind === 'profile2d';
}

function validateLoftRings(
  profiles: readonly (Profile2D | readonly Vec3[])[],
  closed: boolean,
  totalHeight: number,
  site: { readonly op: string; readonly opIndex: number; readonly label?: string },
): Result<number, ModelingError> {
  const minRings = closed ? 3 : 2;
  if (profiles.length < minRings) {
    return err(
      modelingError(
        'model-invalid-argument',
        closed ? 'closed loft requires at least 3 rings' : 'loft requires at least 2 rings',
        { site, count: profiles.length },
      ),
    );
  }
  if (profiles.some(isProfile2d) && (!Number.isFinite(totalHeight) || totalHeight === 0)) {
    return err(
      modelingError(
        'model-invalid-argument',
        'loft height for 2D profiles must be finite and non-zero',
        { site, height: totalHeight },
      ),
    );
  }
  let ptCount = 0;
  for (const item of profiles) {
    if (isProfile2d(item)) {
      if (item.error !== undefined) return err(item.error);
      if (item.closed === false) {
        return err(
          modelingError('model-invalid-argument', 'loft requires closed Profile2D rings', {
            site,
            field: 'closed',
          }),
        );
      }
      if (item.holes !== undefined && item.holes.length > 0) {
        return err(
          modelingError(
            'model-invalid-argument',
            'loft does not support Profile2D with holes; loft outer rings and subtract cavities with cut(), or use extrude() for straight profiles with holes',
            { site, field: 'holes', holeCount: item.holes.length },
          ),
        );
      }
      ptCount += item.points.length;
    } else {
      if (item.length < 3 || item.some((p) => !isValidVec3(p))) {
        return err(
          modelingError('model-invalid-argument', 'each 3D loft ring requires >= 3 finite points', {
            site,
          }),
        );
      }
      ptCount += item.length;
    }
  }
  return ok(ptCount);
}

class ModelingImpl implements Modeling {
  private readonly scope: ScopeState;

  constructor(scope: ScopeState) {
    this.scope = scope;
  }

  private nextOp(): number {
    return this.scope.opIndex++;
  }

  private createPrimitive(
    opName: string,
    opts: SolidPlacementOptions | undefined,
    build: (wasm: ModelingKernelPolyWasmExports, c: Vec3) => bigint,
  ): Solid {
    const opIndex = this.nextOp();
    if (this.scope.disposed) {
      return SolidImpl.poisoned(scopeDisposedError(opName, opIndex), this.scope);
    }
    const placed = validatePlacementOpts(opts, opName, opIndex);
    if (!placed.ok) return SolidImpl.poisoned(placed.error, this.scope);
    const singleAt = placed.value.singleAt;
    const alreadyTranslated =
      singleAt !== undefined && opts?.rot === undefined && opts?.scale === undefined;
    const c = alreadyTranslated ? singleAt : ORIGIN;
    const wasm = this.scope.wasm;
    const hRes = runScopeAlloc(this.scope, wasm, opName, opIndex, () => build(wasm, c));
    if (!hRes.ok) return SolidImpl.poisoned(hRes.error, this.scope);
    if (hRes.value === 0n)
      return SolidImpl.poisoned(readSolidError(wasm, opName, opIndex, opts?.label), this.scope);
    return finalizeCreated(
      wasm,
      this.scope,
      hRes.value,
      opts,
      undefined,
      alreadyTranslated,
      opIndex,
      opName,
    );
  }

  rect(width: number, height: number, opts?: Omit<SolidProfile2DOptions, 'holes'>): Profile2D {
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      return {
        kind: 'profile2d',
        points: [],
        error: modelingError(
          'model-invalid-argument',
          'rect width and height must be finite and > 0',
          { width, height },
        ),
      };
    }
    const center = opts?.center ?? [0, 0];
    if (!isValidVec2(center)) {
      return {
        kind: 'profile2d',
        points: [],
        error: modelingError('model-invalid-argument', 'rect center must be a finite Vec2', {
          center,
        }),
      };
    }
    const radiusRes = validateNonNegativeFinite('radius', opts?.radius ?? 0);
    if (!radiusRes.ok) return { kind: 'profile2d', points: [], error: radiusRes.error };
    const cx = center[0];
    const cy = center[1];
    const hw = width * 0.5;
    const hh = height * 0.5;
    const r = Math.min(radiusRes.value, hw - 1e-6, hh - 1e-6);
    if (r <= 0) {
      return {
        kind: 'profile2d',
        points: Object.freeze([
          Object.freeze([cx - hw, cy - hh] as const),
          Object.freeze([cx + hw, cy - hh] as const),
          Object.freeze([cx + hw, cy + hh] as const),
          Object.freeze([cx - hw, cy + hh] as const),
        ]),
        closed: true,
        error: undefined,
      };
    }
    const segRes = validateCount('segments', opts?.segments ?? 4, 1, MAX_RADIAL_SEGMENTS);
    if (!segRes.ok) return { kind: 'profile2d', points: [], error: segRes.error };
    const segs = segRes.value;
    const corners: readonly [number, number, number][] = [
      [cx + hw - r, cy - hh + r, -Math.PI * 0.5],
      [cx + hw - r, cy + hh - r, 0],
      [cx - hw + r, cy + hh - r, Math.PI * 0.5],
      [cx - hw + r, cy - hh + r, Math.PI],
    ];
    const pts: Vec2[] = [];
    for (const [qx, qy, a0] of corners) {
      for (let i = 0; i <= segs; i++) {
        const a = a0 + (Math.PI * 0.5 * i) / segs;
        pts.push(Object.freeze([qx + r * cos(a), qy + r * sin(a)] as const));
      }
    }
    return { kind: 'profile2d', points: Object.freeze(pts), closed: true, error: undefined };
  }

  circle(radius: number, opts?: Pick<SolidProfile2DOptions, 'center' | 'segments'>): Profile2D {
    if (!Number.isFinite(radius) || radius <= 0) {
      return {
        kind: 'profile2d',
        points: [],
        error: modelingError('model-invalid-argument', 'circle radius must be finite and > 0', {
          radius,
        }),
      };
    }
    const center = opts?.center ?? [0, 0];
    if (!isValidVec2(center)) {
      return {
        kind: 'profile2d',
        points: [],
        error: modelingError('model-invalid-argument', 'circle center must be a finite Vec2', {
          center,
        }),
      };
    }
    const segRes = validateCount('segments', opts?.segments ?? 24, 3, MAX_RADIAL_SEGMENTS);
    if (!segRes.ok) return { kind: 'profile2d', points: [], error: segRes.error };
    const segs = segRes.value;
    const cx = center[0];
    const cy = center[1];
    const pts: Vec2[] = [];
    for (let i = 0; i < segs; i++) {
      const a = (2 * Math.PI * i) / segs;
      pts.push(Object.freeze([cx + radius * cos(a), cy + radius * sin(a)] as const));
    }
    return { kind: 'profile2d', points: Object.freeze(pts), closed: true, error: undefined };
  }

  poly(points: readonly Vec2[], opts?: SolidPolyOptions): Profile2D {
    const closed = opts?.closed !== false;
    if (!closed && opts?.holes !== undefined && opts.holes.length > 0) {
      return {
        kind: 'profile2d',
        points: [],
        closed: false,
        error: modelingError(
          'model-invalid-argument',
          'open 2D generator profiles (closed: false) cannot contain holes',
          { field: 'holes', holeCount: opts.holes.length },
        ),
      };
    }
    const loopRes = cloneAndValidateLoop2d(points, closed, 'points');
    if (!loopRes.ok) {
      return { kind: 'profile2d', points: [], closed, error: loopRes.error };
    }
    const outer = closed ? normalizeWinding2d(loopRes.value, true) : loopRes.value;
    if (opts?.holes === undefined || opts.holes.length === 0) {
      return { kind: 'profile2d', points: outer, closed, error: undefined };
    }
    const holesRes = cloneAndValidateHoles2d(outer, opts.holes);
    if (!holesRes.ok) {
      return { kind: 'profile2d', points: [], closed, error: holesRes.error };
    }
    return {
      kind: 'profile2d',
      points: outer,
      holes: holesRes.value,
      closed: true,
      error: undefined,
    };
  }

  path(points: readonly Vec3[], opts?: SolidPath3DOptions): Path3D {
    const closed = opts?.closed === true;
    const ptsRes = cloneAndValidatePath3d(points, closed);
    if (!ptsRes.ok) {
      return { kind: 'path3d', points: [], closed, error: ptsRes.error };
    }
    const clean = ptsRes.value;
    if (!opts?.smooth) {
      return { kind: 'path3d', points: clean, closed, error: undefined };
    }
    const segRes = validateCount('segments', opts.segments ?? 8, 1, MAX_RADIAL_SEGMENTS);
    if (!segRes.ok) {
      return { kind: 'path3d', points: [], closed, error: segRes.error };
    }
    const spans = closed ? clean.length : clean.length - 1;
    if (spans * segRes.value > MAX_PATH_SAMPLES) {
      return {
        kind: 'path3d',
        points: [],
        closed,
        error: modelingError(
          'model-work-budget',
          `smooth path sample count (${spans * segRes.value}) exceeds ${MAX_PATH_SAMPLES}`,
          { field: 'segments', spans, segments: segRes.value },
        ),
      };
    }
    const sampled = sampleCatmullRom(clean, closed, segRes.value, opts.parametrization);
    if (!sampled.ok) {
      return { kind: 'path3d', points: [], closed, error: sampled.error };
    }
    return {
      kind: 'path3d',
      points: sampled.value,
      closed,
      error: undefined,
    };
  }

  extrude(profile: Profile2D, depth: number, opts?: SolidExtrudeOptions): Solid {
    const opIndex = this.nextOp();
    if (this.scope.disposed) {
      return SolidImpl.poisoned(scopeDisposedError('extrude', opIndex), this.scope);
    }
    const site = {
      op: 'extrude',
      opIndex,
      ...(opts?.label === undefined ? {} : { label: opts.label }),
    };
    const valid = validateExtrudeInputs(profile, depth, opts, site);
    if (!valid.ok) return SolidImpl.poisoned(valid.error, this.scope);
    const { steps, bevelSegs, axisRot } = valid.value;
    const loops: readonly (readonly Vec2[])[] = [profile.points, ...(profile.holes ?? [])];
    let ptCount = 0;
    for (const loop of loops) ptCount += loop.length;
    const wasm = this.scope.wasm;
    const base = scratchAlloc(wasm, ptCount * 2 * 8 + loops.length * 4);
    const ptsF64 = new Float64Array(wasm.memory.buffer, base, ptCount * 2);
    const loopsU32 = new Uint32Array(wasm.memory.buffer, base + ptCount * 2 * 8, loops.length);
    let cursor = 0;
    for (let li = 0; li < loops.length; li++) {
      const loop = loops[li] as readonly Vec2[];
      loopsU32[li] = loop.length;
      for (const p of loop) {
        ptsF64[cursor++] = p[0];
        ptsF64[cursor++] = p[1];
      }
    }
    const hRes = runScopeAlloc(this.scope, wasm, 'extrude', opIndex, () => {
      if (opts?.bevel !== undefined && opts.bevel > 0) {
        const sign = depth >= 0 ? 1 : -1;
        const innerDepth = depth - sign * opts.bevel * 2;
        const h0 = callSolidExtrudeBeveled(
          wasm,
          base,
          base + ptCount * 2 * 8,
          loops.length,
          innerDepth,
          steps,
          opts.bevel,
          bevelSegs,
        );
        if (h0 === 0n) return 0n;
        // Shift beveled cap extent back so the solid strictly spans [0, depth] along local Z.
        const trsPtr = scratchAlloc(wasm, 13 * 8);
        writeTrsPivot(
          new Float64Array(wasm.memory.buffer, trsPtr, 13),
          0,
          [0, 0, sign * opts.bevel],
          [0, 0, 0, 1],
          [1, 1, 1],
          ORIGIN,
        );
        return wasm.mk_solid_transform(h0, trsPtr, SOLID_FLAG_CONSUME | SOLID_FLAG_TRS_PIVOT);
      }
      return wasm.mk_solid_extrude2d(
        base,
        ptCount,
        base + ptCount * 2 * 8,
        loops.length,
        depth,
        steps,
      );
    });
    if (!hRes.ok) return SolidImpl.poisoned(hRes.error, this.scope);
    if (hRes.value === 0n)
      return SolidImpl.poisoned(readSolidError(wasm, 'extrude', opIndex, opts?.label), this.scope);
    return finalizeCreated(wasm, this.scope, hRes.value, opts, axisRot, false, opIndex, 'extrude');
  }

  revolve(profile: Profile2D, opts?: SolidRevolveOptions): Solid {
    const opIndex = this.nextOp();
    if (this.scope.disposed) {
      return SolidImpl.poisoned(scopeDisposedError('revolve', opIndex), this.scope);
    }
    const site = {
      op: 'revolve',
      opIndex,
      ...(opts?.label === undefined ? {} : { label: opts.label }),
    };
    const valid = validateRevolveInputs(profile, opts, site);
    if (!valid.ok) return SolidImpl.poisoned(valid.error, this.scope);
    const { angleDeg, segs, pts } = valid.value;
    const wasm = this.scope.wasm;
    const ptr = scratchAlloc(wasm, pts.length * 2 * 8);
    const f64 = new Float64Array(wasm.memory.buffer, ptr, pts.length * 2);
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      if (p === undefined) continue;
      f64[i * 2] = p[0];
      f64[i * 2 + 1] = p[1];
    }
    const hRes = runScopeAlloc(this.scope, wasm, 'revolve', opIndex, () =>
      wasm.mk_solid_revolve2d(ptr, pts.length, angleDeg, segs, axisId(opts?.axis ?? 'y')),
    );
    if (!hRes.ok) return SolidImpl.poisoned(hRes.error, this.scope);
    if (hRes.value === 0n)
      return SolidImpl.poisoned(readSolidError(wasm, 'revolve', opIndex, opts?.label), this.scope);
    return finalizeCreated(
      wasm,
      this.scope,
      hRes.value,
      opts,
      undefined,
      false,
      opIndex,
      'revolve',
    );
  }

  sweep(profile: Profile2D, along: Path3D, opts?: SolidSweepOptions): Solid {
    const opIndex = this.nextOp();
    if (this.scope.disposed) {
      return SolidImpl.poisoned(scopeDisposedError('sweep', opIndex), this.scope);
    }
    const site = {
      op: 'sweep',
      opIndex,
      ...(opts?.label === undefined ? {} : { label: opts.label }),
    };
    const valid = validateSweepInputs(profile, along, opts, site);
    if (!valid.ok) return SolidImpl.poisoned(valid.error, this.scope);
    const { scaleStart, scaleEnd, twistDeg, sharpAngleDeg } = valid.value;
    const wasm = this.scope.wasm;
    const useExt =
      opts?.endProfile !== undefined ||
      opts?.profiles !== undefined ||
      opts?.rail !== undefined ||
      opts?.frameMode !== undefined ||
      opts?.normalizedUv === true ||
      opts?.checkOverlap === true;
    if (useExt) {
      return this.runSweepExt(
        profile,
        along,
        opts,
        scaleStart,
        scaleEnd,
        twistDeg,
        sharpAngleDeg,
        opIndex,
      );
    }
    const pathBytes = along.points.length * 3 * 8;
    const profBytes = profile.points.length * 2 * 8;
    const base = scratchAlloc(wasm, pathBytes + profBytes);
    const pathF64 = new Float64Array(wasm.memory.buffer, base, along.points.length * 3);
    const profF64 = new Float64Array(
      wasm.memory.buffer,
      base + pathBytes,
      profile.points.length * 2,
    );
    for (let i = 0; i < along.points.length; i++) {
      const p = along.points[i];
      if (p === undefined) continue;
      pathF64[i * 3] = p[0];
      pathF64[i * 3 + 1] = p[1];
      pathF64[i * 3 + 2] = p[2];
    }
    for (let i = 0; i < profile.points.length; i++) {
      const p = profile.points[i];
      if (p === undefined) continue;
      profF64[i * 2] = p[0];
      profF64[i * 2 + 1] = p[1];
    }
    const flags = (along.closed ? 1 : 0) | (opts?.capped === false ? 0 : 2);
    const hRes = runScopeAlloc(this.scope, wasm, 'sweep', opIndex, () =>
      wasm.mk_solid_sweep(
        base,
        along.points.length,
        base + pathBytes,
        profile.points.length,
        flags,
        sharpAngleDeg,
        scaleStart,
        scaleEnd,
        twistDeg,
      ),
    );
    if (!hRes.ok) return SolidImpl.poisoned(hRes.error, this.scope);
    if (hRes.value === 0n)
      return SolidImpl.poisoned(readSolidError(wasm, 'sweep', opIndex, opts?.label), this.scope);
    return finalizeCreated(wasm, this.scope, hRes.value, opts, undefined, false, opIndex, 'sweep');
  }

  private runSweepExt(
    profile: Profile2D,
    along: Path3D,
    opts: SolidSweepOptions | undefined,
    scaleStart: number,
    scaleEnd: number,
    twistDeg: number,
    sharpAngleDeg: number,
    opIndex: number,
  ): Solid {
    const wasm = this.scope.wasm;
    const profiles =
      opts?.profiles ?? (opts?.endProfile === undefined ? [profile] : [profile, opts.endProfile]);
    const badProf = profiles.find((p) => p.error !== undefined || p.closed === false);
    if (badProf !== undefined) {
      return SolidImpl.poisoned(
        badProf.error ??
          modelingError('model-invalid-argument', 'sweep requires closed Profile2D sections', {
            site: { op: 'sweep', opIndex },
          }),
        this.scope,
      );
    }
    const hRes = runScopeAlloc(this.scope, wasm, 'sweep', opIndex, () =>
      callSolidSweepExt(wasm, profiles, along, opts, scaleStart, scaleEnd, twistDeg, sharpAngleDeg),
    );
    if (!hRes.ok) return SolidImpl.poisoned(hRes.error, this.scope);
    if (hRes.value === 0n) {
      return SolidImpl.poisoned(readSolidError(wasm, 'sweep', opIndex, opts?.label), this.scope);
    }
    return finalizeCreated(wasm, this.scope, hRes.value, opts, undefined, false, opIndex, 'sweep');
  }

  loft(profiles: readonly (Profile2D | readonly Vec3[])[], opts?: SolidLoftOptions): Solid {
    const opIndex = this.nextOp();
    if (this.scope.disposed) {
      return SolidImpl.poisoned(scopeDisposedError('loft', opIndex), this.scope);
    }
    const site = {
      op: 'loft',
      opIndex,
      ...(opts?.label === undefined ? {} : { label: opts.label }),
    };
    const closed = opts?.closed === true;
    const totalHeight = opts?.height ?? 1;
    const ptCountRes = validateLoftRings(profiles, closed, totalHeight, site);
    if (!ptCountRes.ok) return SolidImpl.poisoned(ptCountRes.error, this.scope);
    const ptCount = ptCountRes.value;
    const wasm = this.scope.wasm;
    const ptsBytes = ptCount * 3 * 8;
    const base = scratchAlloc(wasm, ptsBytes + profiles.length * 4);
    const ptsF64 = new Float64Array(wasm.memory.buffer, base, ptCount * 3);
    const ringLens = new Uint32Array(wasm.memory.buffer, base + ptsBytes, profiles.length);
    let cursor = 0;
    for (let r = 0; r < profiles.length; r++) {
      const item = profiles[r] as Profile2D | readonly Vec3[];
      if (isProfile2d(item)) {
        const z = (totalHeight * r) / (profiles.length - 1);
        ringLens[r] = item.points.length;
        for (const p of item.points) {
          ptsF64[cursor++] = p[0];
          ptsF64[cursor++] = p[1];
          ptsF64[cursor++] = z;
        }
      } else {
        ringLens[r] = item.length;
        for (const p of item) {
          ptsF64[cursor++] = p[0];
          ptsF64[cursor++] = p[1];
          ptsF64[cursor++] = p[2];
        }
      }
    }
    const flags = (opts?.capped === false ? 0 : 1) | (closed ? 2 : 0);
    const hRes = runScopeAlloc(this.scope, wasm, 'loft', opIndex, () =>
      wasm.mk_solid_loft(base, ptCount, base + ptsBytes, profiles.length, flags),
    );
    if (!hRes.ok) return SolidImpl.poisoned(hRes.error, this.scope);
    if (hRes.value === 0n)
      return SolidImpl.poisoned(readSolidError(wasm, 'loft', opIndex, opts?.label), this.scope);
    return finalizeCreated(wasm, this.scope, hRes.value, opts, undefined, false, opIndex, 'loft');
  }

  box(size: number | Vec3, opts?: SolidBoxOptions): Solid {
    const [sx, sy, sz] = typeof size === 'number' ? [size, size, size] : size;
    const site = { op: 'box', opIndex: this.scope.opIndex };
    const segRes = validateBoxSegments(opts?.segments, site);
    if (!segRes.ok) {
      this.nextOp();
      return SolidImpl.poisoned(segRes.error, this.scope);
    }
    const [segX, segY, segZ] = segRes.value;
    return this.createPrimitive('box', opts, (wasm, c) =>
      wasm.mk_solid_box(sx, sy, sz, segX, segY, segZ, c[0], c[1], c[2]),
    );
  }

  plane(width: number, height: number, opts?: SolidPlaneOptions): Solid {
    const site = { op: 'plane', opIndex: this.scope.opIndex };
    const nxRes = validateCount(
      'widthSegments',
      opts?.widthSegments ?? 1,
      1,
      MAX_HEIGHT_SEGMENTS,
      site,
    );
    if (!nxRes.ok) {
      this.nextOp();
      return SolidImpl.poisoned(nxRes.error, this.scope);
    }
    const nyRes = validateCount(
      'heightSegments',
      opts?.heightSegments ?? 1,
      1,
      MAX_HEIGHT_SEGMENTS,
      site,
    );
    if (!nyRes.ok) {
      this.nextOp();
      return SolidImpl.poisoned(nyRes.error, this.scope);
    }
    return this.createPrimitive('plane', opts, (wasm) =>
      wasm.mk_solid_plane(width, height, nxRes.value, nyRes.value, 0, 0),
    );
  }

  cylinder(
    radius: number | readonly [number, number],
    height: number,
    opts?: SolidRadialOptions,
  ): Solid {
    const site = { op: 'cylinder', opIndex: this.scope.opIndex };
    const segRes = validateCount('segments', opts?.segments ?? 24, 3, MAX_RADIAL_SEGMENTS, site);
    if (!segRes.ok) {
      this.nextOp();
      return SolidImpl.poisoned(segRes.error, this.scope);
    }
    const hSegRes = validateCount(
      'heightSegments',
      opts?.heightSegments ?? 1,
      1,
      MAX_HEIGHT_SEGMENTS,
      site,
    );
    if (!hSegRes.ok) {
      this.nextOp();
      return SolidImpl.poisoned(hSegRes.error, this.scope);
    }
    const [rTop, rBot] = typeof radius === 'number' ? [radius, radius] : radius;
    return this.createPrimitive('cylinder', opts, (wasm, c) =>
      wasm.mk_solid_cylinder(
        rTop,
        rBot,
        height,
        segRes.value,
        hSegRes.value,
        opts?.openEnded ? 1 : 0,
        c[0],
        c[1],
        c[2],
      ),
    );
  }

  sphere(radius: number, opts?: Omit<SolidRadialOptions, 'openEnded'>): Solid {
    const site = { op: 'sphere', opIndex: this.scope.opIndex };
    const segRes = validateCount('segments', opts?.segments ?? 24, 3, MAX_RADIAL_SEGMENTS, site);
    if (!segRes.ok) {
      this.nextOp();
      return SolidImpl.poisoned(segRes.error, this.scope);
    }
    const defaultH = Math.max(8, Math.round(segRes.value * 0.65));
    const hSegRes = validateCount(
      'heightSegments',
      opts?.heightSegments ?? defaultH,
      2,
      MAX_HEIGHT_SEGMENTS,
      site,
    );
    if (!hSegRes.ok) {
      this.nextOp();
      return SolidImpl.poisoned(hSegRes.error, this.scope);
    }
    return this.createPrimitive('sphere', opts, (wasm, c) =>
      wasm.mk_solid_sphere(radius, segRes.value, hSegRes.value, c[0], c[1], c[2]),
    );
  }

  cone(radius: number, height: number, opts?: SolidRadialOptions): Solid {
    const site = { op: 'cone', opIndex: this.scope.opIndex };
    const rRes = validatePositiveFinite('radius', radius, site);
    if (!rRes.ok) {
      this.nextOp();
      return SolidImpl.poisoned(rRes.error, this.scope);
    }
    const hRes = validatePositiveFinite('height', height, site);
    if (!hRes.ok) {
      this.nextOp();
      return SolidImpl.poisoned(hRes.error, this.scope);
    }
    const segRes = validateCount('segments', opts?.segments ?? 24, 3, MAX_RADIAL_SEGMENTS, site);
    if (!segRes.ok) {
      this.nextOp();
      return SolidImpl.poisoned(segRes.error, this.scope);
    }
    const hSegRes = validateCount(
      'heightSegments',
      opts?.heightSegments ?? 1,
      1,
      MAX_HEIGHT_SEGMENTS,
      site,
    );
    if (!hSegRes.ok) {
      this.nextOp();
      return SolidImpl.poisoned(hSegRes.error, this.scope);
    }
    // Delegate to mk_solid_cylinder(0, radius, ...) so heightSegments matches legacy cones with zero ABI break.
    return this.createPrimitive('cone', opts, (wasm, c) =>
      wasm.mk_solid_cylinder(
        0,
        rRes.value,
        hRes.value,
        segRes.value,
        hSegRes.value,
        opts?.openEnded ? 1 : 0,
        c[0],
        c[1],
        c[2],
      ),
    );
  }

  torus(majorRadius: number, minorRadius: number, opts?: SolidTorusOptions): Solid {
    if (opts?.ringSegments !== undefined && opts?.tubeSegments !== undefined) {
      this.nextOp();
      return SolidImpl.poisoned(
        modelingError(
          'model-invalid-argument',
          'specify ringSegments or legacy tubeSegments, not both',
          { ringSegments: opts.ringSegments, tubeSegments: opts.tubeSegments },
        ),
        this.scope,
      );
    }
    if (opts?.sectionSegments !== undefined && opts?.segments !== undefined) {
      this.nextOp();
      return SolidImpl.poisoned(
        modelingError(
          'model-invalid-argument',
          'specify sectionSegments or legacy segments, not both',
          { sectionSegments: opts.sectionSegments, segments: opts.segments },
        ),
        this.scope,
      );
    }
    const segsRes = resolveTorusSegments({
      ...(opts?.ringSegments === undefined ? {} : { ringSegments: opts.ringSegments }),
      ...(opts?.sectionSegments === undefined ? {} : { sectionSegments: opts.sectionSegments }),
      ...(opts?.tubeSegments === undefined ? {} : { tubularSegments: opts.tubeSegments }),
      ...(opts?.segments === undefined ? {} : { radialSegments: opts.segments }),
    });
    if (!segsRes.ok) {
      this.nextOp();
      return SolidImpl.poisoned(segsRes.error, this.scope);
    }
    const { ringSegments, sectionSegments } = segsRes.value;
    const angleDeg = opts?.angleDeg ?? 360;
    return this.createPrimitive('torus', opts, (wasm) =>
      wasm.mk_solid_torus_named(
        majorRadius,
        minorRadius,
        ringSegments,
        sectionSegments,
        angleDeg,
        0,
        0,
      ),
    );
  }

  capsule(radius: number, height: number, opts?: Omit<SolidRadialOptions, 'openEnded'>): Solid {
    const site = { op: 'capsule', opIndex: this.scope.opIndex };
    const rRes = validatePositiveFinite('radius', radius, site);
    if (!rRes.ok) {
      this.nextOp();
      return SolidImpl.poisoned(rRes.error, this.scope);
    }
    const minHeight = 2 * rRes.value;
    if (!Number.isFinite(height) || height < minHeight) {
      this.nextOp();
      return SolidImpl.poisoned(
        modelingError(
          'model-invalid-argument',
          'capsule total height must be finite and >= 2 * radius (height == 2 * radius yields a sphere)',
          { site, radius: rRes.value, height, minHeight },
        ),
        this.scope,
      );
    }
    const segRes = validateCount('segments', opts?.segments ?? 16, 3, MAX_RADIAL_SEGMENTS, site);
    if (!segRes.ok) {
      this.nextOp();
      return SolidImpl.poisoned(segRes.error, this.scope);
    }
    const capRes = validateCount(
      'heightSegments',
      opts?.heightSegments ?? 6,
      2,
      MAX_HEIGHT_SEGMENTS,
      site,
    );
    if (!capRes.ok) {
      this.nextOp();
      return SolidImpl.poisoned(capRes.error, this.scope);
    }
    const cylLen = height - minHeight;
    return this.createPrimitive('capsule', opts, (wasm, c) =>
      wasm.mk_solid_capsule(rRes.value, cylLen, capRes.value, segRes.value, c[0], c[1], c[2]),
    );
  }

  join(parts: readonly Solid[]): Solid {
    const opIndex = this.nextOp();
    if (this.scope.disposed) {
      return SolidImpl.poisoned(scopeDisposedError('join', opIndex), this.scope);
    }
    if (parts.length === 0) {
      return SolidImpl.poisoned(
        modelingError('model-invalid-argument', 'join requires at least one solid part', {
          site: { op: 'join', opIndex },
        }),
        this.scope,
      );
    }
    const wasm = this.scope.wasm;
    const handles: bigint[] = [];
    for (const part of parts) {
      if (!(part instanceof SolidImpl)) {
        return SolidImpl.poisoned(
          modelingError('model-invalid-argument', 'join part must be a Solid handle', {
            site: { op: 'join', opIndex },
          }),
          this.scope,
        );
      }
      const r = part._rawHandle();
      if (!r.ok) return SolidImpl.poisoned(r.error, this.scope);
      const mismatch = checkSameInstance(wasm, r.value.wasm, 'join', opIndex);
      if (mismatch !== undefined) return SolidImpl.poisoned(mismatch, this.scope);
      handles.push(r.value.handle);
    }
    const ptr = scratchAlloc(wasm, handles.length * 8);
    const view = new BigUint64Array(wasm.memory.buffer, ptr, handles.length);
    for (let i = 0; i < handles.length; i++) view[i] = handles[i] as bigint;
    const outRes = runScopeAlloc(this.scope, wasm, 'join', opIndex, () =>
      wasm.mk_solid_merge(ptr, handles.length, 0),
    );
    if (!outRes.ok) return SolidImpl.poisoned(outRes.error, this.scope);
    if (outRes.value === 0n)
      return SolidImpl.poisoned(readSolidError(wasm, 'join', opIndex), this.scope);
    return new SolidImpl(outRes.value, wasm, this.scope, undefined);
  }

  inspect(solid: Solid): Result<SolidInspection, ModelingError> {
    const opIndex = this.nextOp();
    if (!(solid instanceof SolidImpl)) {
      return err(
        modelingError('model-invalid-argument', 'expected a Solid handle', {
          site: { op: 'inspect', opIndex },
        }),
      );
    }
    const r = solid._rawHandle();
    if (!r.ok) return r;
    return runInspect(r.value.wasm, r.value.handle, opIndex);
  }

  bounds(solid: Solid): Result<SolidAabb, ModelingError> {
    const rep = this.inspect(solid);
    return rep.ok ? ok(rep.value.bounds) : rep;
  }

  watertight(solid: Solid): Result<SolidWatertightCheck, ModelingError> {
    const rep = this.inspect(solid);
    if (!rep.ok) return rep;
    return ok(
      Object.freeze({
        watertight: rep.value.watertight,
        manifold: rep.value.manifold,
        validSolid: rep.value.validSolid,
        degenerateCount: rep.value.degenerateCount,
        volume: rep.value.volume,
        ...(rep.value.volumeUnavailableReason === undefined
          ? {}
          : { volumeUnavailableReason: rep.value.volumeUnavailableReason }),
      }),
    );
  }

  grounded(
    solid: Solid,
    targetY = 0,
    tol = DEFAULT_GROUNDED_TOL,
  ): Result<SolidGroundedCheck, ModelingError> {
    const opIndex = this.nextOp();
    if (!(solid instanceof SolidImpl)) {
      return err(
        modelingError('model-invalid-argument', 'expected a Solid handle', {
          site: { op: 'grounded', opIndex },
        }),
      );
    }
    const r = solid._rawHandle();
    if (!r.ok) return r;
    const base = scratchAlloc(r.value.wasm, 2 * 8);
    const rc = r.value.wasm.mk_solid_grounded(r.value.handle, targetY, tol, base);
    if (rc < 0) return err(readSolidError(r.value.wasm, 'grounded', opIndex));
    const f64 = new Float64Array(r.value.wasm.memory.buffer, base, 2);
    return ok(
      Object.freeze({
        grounded: rc === 1,
        targetY,
        minY: f64[0] as number,
        gap: f64[1] as number,
      }),
    );
  }

  clearance(a: Solid, b: Solid): Result<SolidClearanceCheck, ModelingError> {
    const opIndex = this.nextOp();
    if (!(a instanceof SolidImpl) || !(b instanceof SolidImpl)) {
      return err(
        modelingError('model-invalid-argument', 'expected Solid handles', {
          site: { op: 'clearance', opIndex },
        }),
      );
    }
    const ra = a._rawHandle();
    if (!ra.ok) return ra;
    const rb = b._rawHandle();
    if (!rb.ok) return rb;
    const mismatch = checkSameInstance(ra.value.wasm, rb.value.wasm, 'clearance', opIndex);
    if (mismatch !== undefined) return err(mismatch);
    return runClearance(ra.value.wasm, ra.value.handle, rb.value.handle, opIndex);
  }

  almostTouch(
    a: Solid,
    b: Solid,
    gapRange: readonly [number, number] = DEFAULT_ALMOST_TOUCH_RANGE,
  ): Result<SolidAlmostTouchCheck, ModelingError> {
    const opIndex = this.nextOp();
    if (!(a instanceof SolidImpl) || !(b instanceof SolidImpl)) {
      return err(
        modelingError('model-invalid-argument', 'expected Solid handles', {
          site: { op: 'almostTouch', opIndex },
        }),
      );
    }
    const ra = a._rawHandle();
    if (!ra.ok) return ra;
    const rb = b._rawHandle();
    if (!rb.ok) return rb;
    const mismatch = checkSameInstance(ra.value.wasm, rb.value.wasm, 'almostTouch', opIndex);
    if (mismatch !== undefined) return err(mismatch);
    const base = scratchAlloc(ra.value.wasm, 8);
    const rc = ra.value.wasm.mk_solid_almost_touch(
      ra.value.handle,
      rb.value.handle,
      gapRange[0],
      gapRange[1],
      base,
    );
    if (rc < 0) return err(readSolidError(ra.value.wasm, 'almostTouch', opIndex));
    const dist = new Float64Array(ra.value.wasm.memory.buffer, base, 1)[0] as number;
    return ok(
      Object.freeze({
        almostTouching: rc === 1,
        distance: dist,
        range: [gapRange[0], gapRange[1]] as const,
      }),
    );
  }

  dispose(): void {
    if (this.scope.disposed) return;
    this.scope.disposed = true;
    for (const solid of this.scope.solids) solid._markScopeDropped();
    this.scope.solids.length = 0;
    const dropped = this.scope.wasm.mk_solid_scope_pop(this.scope.token, 0, 0) >>> 0;
    if (dropped === SCOPE_ERROR_SENTINEL) {
      throw readSolidError(this.scope.wasm, 'scope.dispose', this.scope.opIndex);
    }
  }
}

/**
 * Deterministic ES2022-safe Rust handle scope.
 * Pops `mk_solid_scope_pop` in `finally` (works for both sync and async callbacks).
 */
export function modelingScope<T>(fn: (m: Modeling) => Promise<T>): Promise<T>;
export function modelingScope<T>(fn: (m: Modeling) => T): T;
export function modelingScope<T>(fn: (m: Modeling) => T | Promise<T>): T | Promise<T> {
  const ready = requireSolidWasm();
  if (!ready.ok) throw ready.error;
  const wasm = ready.value;
  const scope: ScopeState = {
    wasm,
    token: wasm.mk_solid_scope_push(),
    solids: [],
    opIndex: 0,
    disposed: false,
  };
  const modeling = new ModelingImpl(scope);
  let settledAsync = false;
  try {
    const out = fn(modeling);
    if (
      typeof out === 'object' &&
      out !== null &&
      typeof (out as PromiseLike<unknown>).then === 'function'
    ) {
      settledAsync = true;
      return Promise.resolve(out).finally(() => modeling.dispose());
    }
    return out;
  } finally {
    if (!settledAsync) modeling.dispose();
  }
}
