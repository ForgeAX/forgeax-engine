import { isValidPackSourceKey } from '@forgeax/engine-pack/guid';
import { err, type MaterialAsset, type MeshAsset, ok, type Result } from '@forgeax/engine-types';
import {
  type ModelingKernelCoreWasmExports,
  SOLID_FLAG_CONSUME,
  SOLID_FLAG_TRS_PIVOT,
} from '@forgeax/modeling-kernel/wasm/solid';
import { cos, sin } from '../dmath';
import { type ModelingError, modelingError } from '../errors';
import type { Axis } from '../geom';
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
  isFiniteVec2,
  isFiniteVec3,
  isVec3Array,
  mergeMaterialSlots,
  mulQuat,
  normalizeScale,
  quatFromZTo,
  readSolidError,
  regionModeId,
  requireSolidWasm,
  runClearance,
  runInspect,
  sampleCatmullRom,
  scratchAlloc,
  writeTrsPivot,
} from './runtime';
import type {
  FaceDir,
  Modeling,
  Path3D,
  Profile2D,
  Solid,
  SolidAabb,
  SolidAlmostTouchCheck,
  SolidArraySpec,
  SolidBevelOptions,
  SolidClearanceCheck,
  SolidCsgOptions,
  SolidExtrudeFaceOptions,
  SolidExtrudeOptions,
  SolidFinishOptions,
  SolidGroundedCheck,
  SolidInsetOptions,
  SolidInspection,
  SolidLoftOptions,
  SolidMeshExportOptions,
  SolidPath3DOptions,
  SolidPlacementOptions,
  SolidProfile2DOptions,
  SolidRadialOptions,
  SolidRemeshOptions,
  SolidRevolveOptions,
  SolidShellOptions,
  SolidSimplifyOptions,
  SolidSmoothAddOptions,
  SolidSweepOptions,
  SolidTorusOptions,
  SolidUnwrapUvOptions,
  SolidWatertightCheck,
  Vec2,
  Vec3,
} from './types';

const ORIGIN: Vec3 = [0, 0, 0];
const DEFAULT_SLOTS: readonly string[] = Object.freeze(['Default']);

interface ScopeState {
  readonly wasm: ModelingKernelCoreWasmExports;
  readonly token: number;
  readonly solids: SolidImpl[];
  opIndex: number;
  disposed: boolean;
}

class SolidImpl implements Solid {
  readonly error: ModelingError | undefined;
  readonly slots: readonly string[];
  readonly boxUvScale: number;
  private handle: bigint;
  private readonly wasm: ModelingKernelCoreWasmExports | undefined;
  private readonly scope: ScopeState | undefined;
  private isDisposed: boolean;

  constructor(
    handle: bigint,
    wasm: ModelingKernelCoreWasmExports | undefined,
    scope: ScopeState | undefined,
    slots: readonly string[],
    error: ModelingError | undefined,
    boxUvScale = 1,
  ) {
    this.handle = handle;
    this.wasm = wasm;
    this.scope = scope;
    this.slots = slots;
    this.error = error;
    this.boxUvScale = boxUvScale;
    this.isDisposed = false;
    if (handle !== 0n && wasm !== undefined && scope !== undefined) {
      scope.solids.push(this);
    }
  }

  static poisoned(error: ModelingError, scope?: ScopeState): SolidImpl {
    return new SolidImpl(0n, undefined, scope, DEFAULT_SLOTS, error, 1);
  }

  get disposed(): boolean {
    return this.isDisposed;
  }

  /** @internal */
  _rawHandle(): Result<
    { readonly wasm: ModelingKernelCoreWasmExports; readonly handle: bigint },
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
    wasm: ModelingKernelCoreWasmExports,
    slots: readonly string[],
    boxUvScale = 1,
  ): Solid {
    return new SolidImpl(handle, wasm, this.scope, slots, undefined, boxUvScale);
  }

  private failFromWasm(
    wasm: ModelingKernelCoreWasmExports,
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
    other: Solid | readonly Solid[],
    opName: 'add' | 'cut' | 'intersect',
    opIndex: number,
  ): Result<
    { readonly toolHandles: bigint[]; readonly slotLists: (readonly string[])[] },
    ModelingError
  > {
    const tools = Array.isArray(other) ? other : [other];
    if (tools.length === 0) {
      return err(
        modelingError('model-invalid-argument', `${opName} requires at least one tool solid`, {
          site: { op: opName, opIndex },
        }),
      );
    }
    const toolHandles: bigint[] = [];
    const slotLists: (readonly string[])[] = [this.slots];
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
      toolHandles.push(tr.value.handle);
      slotLists.push(tool.slots);
    }
    return ok({ toolHandles, slotLists });
  }

  private enrichCsgError(
    wasm: ModelingKernelCoreWasmExports,
    handle: bigint,
    opName: 'add' | 'cut' | 'intersect',
    opIndex: number,
    label: string | undefined,
    toolHandles: readonly bigint[],
    slotLists: readonly (readonly string[])[],
  ): ModelingError {
    const kerr = readSolidError(wasm, opName, opIndex, label);
    const batchIdx =
      typeof kerr.detail?.batchIndex === 'number' && kerr.detail.batchIndex >= 0
        ? kerr.detail.batchIndex
        : 0;
    const failingTool = toolHandles[batchIdx] ?? toolHandles[0];
    if (failingTool === undefined) return kerr;
    const clr = runClearance(wasm, handle, failingTool, opIndex);
    const ta = runInspect(wasm, handle, this.slots, opIndex);
    const tb = runInspect(wasm, failingTool, slotLists[batchIdx + 1] ?? DEFAULT_SLOTS, opIndex);
    const extra: Record<string, unknown> = {
      ...(clr.ok ? { gap: clr.value.distance, penetrating: clr.value.penetrating } : {}),
      ...(ta.ok ? { targetBounds: ta.value.bounds } : {}),
      ...(tb.ok ? { toolBounds: tb.value.bounds } : {}),
    };
    const hint =
      clr.ok && !clr.value.penetrating && clr.value.distance > 0
        ? `tool[${batchIdx}] does not overlap target (gap ${clr.value.distance.toFixed(4)} m); move tool toward targetBounds.center`
        : kerr.hint;
    return modelingError(kerr.code, kerr.expected, { ...(kerr.detail ?? {}), ...extra }, hint);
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
    const collected = this.collectToolSolids(other, opName, opIndex);
    if (!collected.ok) return SolidImpl.poisoned(collected.error, this.scope);
    const { wasm, handle } = selfRes.value;
    const { toolHandles, slotLists } = collected.value;
    const ptr = scratchAlloc(wasm, toolHandles.length * 8);
    const view = new BigUint64Array(wasm.memory.buffer, ptr, toolHandles.length);
    for (let i = 0; i < toolHandles.length; i++) view[i] = toolHandles[i] as bigint;
    const out = wasm.mk_solid_csg(
      handle,
      csgOp,
      ptr,
      toolHandles.length,
      0,
      opts?.tolerance ?? DEFAULT_TOLERANCE,
    );
    if (out === 0n) {
      return SolidImpl.poisoned(
        this.enrichCsgError(wasm, handle, opName, opIndex, opts?.label, toolHandles, slotLists),
        this.scope,
      );
    }
    let nextSlots = mergeMaterialSlots(slotLists);
    let finalHandle = out;
    if (opts?.material !== undefined) {
      const assigned = applyMaterial(
        wasm,
        finalHandle,
        'all',
        DEFAULT_DIR_ANGLE_DEG,
        opts.material,
        true,
        opIndex,
      );
      if (!assigned.ok) return SolidImpl.poisoned(assigned.error, this.scope);
      finalHandle = assigned.value;
      nextSlots = Object.freeze([opts.material]);
    }
    return this.wrap(finalHandle, wasm, nextSlots);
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
      handles.push(or.value.handle);
    }
    const ptr = scratchAlloc(wasm, handles.length * 8);
    const view = new BigUint64Array(wasm.memory.buffer, ptr, handles.length);
    for (let i = 0; i < handles.length; i++) view[i] = handles[i] as bigint;
    const out = wasm.mk_solid_smooth_add(
      ptr,
      handles.length,
      opts.voxelSize,
      opts.radius,
      opts.band ?? 2,
      0,
    );
    if (out === 0n) return this.failFromWasm(wasm, 'smoothAdd', opIndex, opts.label);
    // Voxel surface nets resets face materials to ['Default'] in Rust.
    let finalHandle = out;
    let slots: readonly string[] = DEFAULT_SLOTS;
    if (opts.material !== undefined) {
      const assigned = applyMaterial(
        wasm,
        finalHandle,
        'all',
        DEFAULT_DIR_ANGLE_DEG,
        opts.material,
        true,
        opIndex,
      );
      if (!assigned.ok) return SolidImpl.poisoned(assigned.error, this.scope);
      finalHandle = assigned.value;
      slots = Object.freeze([opts.material]);
    }
    return this.wrap(finalHandle, wasm, slots);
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
    const { wasm, handle } = selfRes.value;
    const ptr = scratchAlloc(wasm, 13 * 8);
    const f64 = new Float64Array(wasm.memory.buffer, ptr, 13);
    writeTrsPivot(f64, 0, at, eulerDegToQuat(rot), normalizeScale(scale), pivot);
    const out = wasm.mk_solid_transform(handle, ptr, SOLID_FLAG_TRS_PIVOT);
    if (out === 0n) return this.failFromWasm(wasm, op, opIndex);
    return this.wrap(out, wasm, this.slots, this.boxUvScale);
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
    const out = wasm.mk_solid_mirror(
      handle,
      axisId(axis),
      opts?.weldDistance ?? DEFAULT_TOLERANCE,
      0,
    );
    if (out === 0n) return this.failFromWasm(wasm, 'mirror', opIndex);
    return this.wrap(out, wasm, this.slots, this.boxUvScale);
  }

  array(spec: SolidArraySpec): Solid {
    const opIndex = this.nextOp();
    const selfRes = this._rawHandle();
    if (!selfRes.ok) return SolidImpl.poisoned(selfRes.error, this.scope);
    const { wasm, handle } = selfRes.value;
    let out: bigint;
    if (spec.kind === 'points') {
      const positions = spec.at;
      if (positions.length === 0) {
        return SolidImpl.poisoned(
          modelingError(
            'model-invalid-argument',
            "array kind 'points' requires a non-empty 'at' array",
            {
              site: { op: 'array', opIndex },
            },
          ),
          this.scope,
        );
      }
      if (spec.rot !== undefined || spec.scale !== undefined) {
        const q = eulerDegToQuat(spec.rot);
        const s = normalizeScale(spec.scale);
        const ptr = scratchAlloc(wasm, positions.length * 13 * 4);
        const f32 = new Float32Array(wasm.memory.buffer, ptr, positions.length * 13);
        let idx = 0;
        for (const pos of positions) {
          writeTrsPivot(f32, idx * 13, pos, q, s, ORIGIN);
          idx++;
        }
        out = wasm.mk_solid_scatter(0n, handle, ptr, positions.length, 3, 0, 0, DEFAULT_TOLERANCE);
      } else {
        const ptr = scratchAlloc(wasm, positions.length * 3 * 4);
        const f32 = new Float32Array(wasm.memory.buffer, ptr, positions.length * 3);
        let idx = 0;
        for (const p of positions) {
          f32[idx * 3] = p[0];
          f32[idx * 3 + 1] = p[1];
          f32[idx * 3 + 2] = p[2];
          idx++;
        }
        out = wasm.mk_solid_scatter(0n, handle, ptr, positions.length, 0, 0, 0, DEFAULT_TOLERANCE);
      }
    } else {
      if (!Number.isInteger(spec.count) || spec.count < 1) {
        return SolidImpl.poisoned(
          modelingError('model-invalid-argument', 'array count must be an integer >= 1', {
            site: { op: 'array', opIndex },
            count: spec.count,
          }),
          this.scope,
        );
      }
      if (spec.kind === 'linear') {
        const ptr = scratchAlloc(wasm, spec.count * 3 * 4);
        const f32 = new Float32Array(wasm.memory.buffer, ptr, spec.count * 3);
        for (let i = 0; i < spec.count; i++) {
          f32[i * 3] = spec.step[0] * i;
          f32[i * 3 + 1] = spec.step[1] * i;
          f32[i * 3 + 2] = spec.step[2] * i;
        }
        out = wasm.mk_solid_scatter(0n, handle, ptr, spec.count, 0, 0, 0, DEFAULT_TOLERANCE);
      } else {
        const center = spec.center ?? ORIGIN;
        const totalDeg = spec.angleDeg ?? 360;
        const divisor = Math.abs(totalDeg) >= 360 - 1e-6 ? spec.count : Math.max(1, spec.count - 1);
        const ptr = scratchAlloc(wasm, spec.count * 13 * 4);
        const f32 = new Float32Array(wasm.memory.buffer, ptr, spec.count * 13);
        for (let i = 0; i < spec.count; i++) {
          const deg = (totalDeg * i) / divisor;
          const euler: Vec3 =
            spec.axis === 'x' ? [deg, 0, 0] : spec.axis === 'y' ? [0, deg, 0] : [0, 0, deg];
          writeTrsPivot(f32, i * 13, ORIGIN, eulerDegToQuat(euler), [1, 1, 1], center);
        }
        out = wasm.mk_solid_scatter(0n, handle, ptr, spec.count, 3, 0, 0, DEFAULT_TOLERANCE);
      }
    }
    if (out === 0n) return this.failFromWasm(wasm, 'array', opIndex);
    return this.wrap(out, wasm, this.slots, this.boxUvScale);
  }

  material(slot: string, where: FaceDir = 'all', angleDeg = DEFAULT_DIR_ANGLE_DEG): Solid {
    const opIndex = this.nextOp();
    const selfRes = this._rawHandle();
    if (!selfRes.ok) return SolidImpl.poisoned(selfRes.error, this.scope);
    const { wasm, handle } = selfRes.value;
    const assigned = applyMaterial(wasm, handle, where, angleDeg, slot, false, opIndex);
    if (!assigned.ok) return SolidImpl.poisoned(assigned.error, this.scope);
    return this.wrap(
      assigned.value,
      wasm,
      where === 'all' ? Object.freeze([slot]) : mergeMaterialSlots([this.slots, [slot]]),
      this.boxUvScale,
    );
  }

  bevel(where: FaceDir, opts: SolidBevelOptions): Solid {
    const opIndex = this.nextOp();
    const selfRes = this._rawHandle();
    if (!selfRes.ok) return SolidImpl.poisoned(selfRes.error, this.scope);
    const { wasm, handle } = selfRes.value;
    const angleDeg = opts.angleDeg ?? DEFAULT_DIR_ANGLE_DEG;
    const dihedralDeg = opts.dihedralDeg ?? DEFAULT_ALL_BEVEL_DIHEDRAL_DEG;
    const sharpOnly = where !== 'vertical';
    const out = wasm.mk_solid_bevel(
      handle,
      dirMask(where, sharpOnly),
      angleDeg,
      dihedralDeg,
      opts.width,
      opts.segments ?? 1,
      0,
      opts.tolerance ?? DEFAULT_TOLERANCE,
    );
    if (out === 0n) {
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
      const info = runInspect(wasm, handle, this.slots, opIndex);
      if (info.ok) {
        const [dx, dy, dz] = info.value.bounds.size;
        const maxSafe = Math.min(dx, dy, dz) * 0.25;
        return SolidImpl.poisoned(
          modelingError(
            kerr.code,
            kerr.expected,
            {
              ...(kerr.detail ?? {}),
              requestedWidth: opts.width,
              maxSafeEstimate: maxSafe,
              bounds: info.value.bounds,
            },
            `reduce bevel width (requested ${opts.width} m; try <= ${maxSafe.toFixed(4)} m for bounds [${dx.toFixed(3)}, ${dy.toFixed(3)}, ${dz.toFixed(3)}])`,
          ),
          this.scope,
        );
      }
      return SolidImpl.poisoned(kerr, this.scope);
    }
    return this.wrap(out, wasm, this.slots);
  }

  inset(where: FaceDir, opts: SolidInsetOptions): Solid {
    const opIndex = this.nextOp();
    const selfRes = this._rawHandle();
    if (!selfRes.ok) return SolidImpl.poisoned(selfRes.error, this.scope);
    const { wasm, handle } = selfRes.value;
    const angleDeg = opts.angleDeg ?? DEFAULT_DIR_ANGLE_DEG;
    const defaultRegion =
      where === 'sides' || where === 'vertical' || where === 'all' ? 'perFace' : 'merged';
    const out = wasm.mk_solid_inset(
      handle,
      dirMask(where),
      angleDeg,
      opts.thickness,
      opts.depth ?? 0,
      regionModeId(opts.region ?? defaultRegion),
      0,
    );
    if (out === 0n) return this.failFromWasm(wasm, 'inset', opIndex, opts.label);
    let finalHandle = out;
    let slots = this.slots;
    if (opts.material !== undefined) {
      const assigned = applyMaterial(
        wasm,
        finalHandle,
        where,
        angleDeg,
        opts.material,
        true,
        opIndex,
      );
      if (!assigned.ok) return SolidImpl.poisoned(assigned.error, this.scope);
      finalHandle = assigned.value;
      slots =
        where === 'all'
          ? Object.freeze([opts.material])
          : mergeMaterialSlots([this.slots, [opts.material]]);
    }
    return this.wrap(finalHandle, wasm, slots);
  }

  extrude(where: FaceDir, distance: number, opts?: SolidExtrudeFaceOptions): Solid {
    const opIndex = this.nextOp();
    const selfRes = this._rawHandle();
    if (!selfRes.ok) return SolidImpl.poisoned(selfRes.error, this.scope);
    const { wasm, handle } = selfRes.value;
    const angleDeg = opts?.angleDeg ?? DEFAULT_DIR_ANGLE_DEG;
    const defaultRegion =
      where === 'sides' || where === 'vertical' || where === 'all' ? 'perFace' : 'merged';
    const out = wasm.mk_solid_extrude(
      handle,
      dirMask(where),
      angleDeg,
      distance,
      regionModeId(opts?.region ?? defaultRegion),
      0,
    );
    if (out === 0n) return this.failFromWasm(wasm, 'extrude', opIndex, opts?.label);
    let finalHandle = out;
    let slots = this.slots;
    if (opts?.material !== undefined) {
      const assigned = applyMaterial(
        wasm,
        finalHandle,
        where,
        angleDeg,
        opts.material,
        true,
        opIndex,
      );
      if (!assigned.ok) return SolidImpl.poisoned(assigned.error, this.scope);
      finalHandle = assigned.value;
      slots =
        where === 'all'
          ? Object.freeze([opts.material])
          : mergeMaterialSlots([this.slots, [opts.material]]);
    }
    return this.wrap(finalHandle, wasm, slots);
  }

  shell(opts: SolidShellOptions): Solid {
    const opIndex = this.nextOp();
    const selfRes = this._rawHandle();
    if (!selfRes.ok) return SolidImpl.poisoned(selfRes.error, this.scope);
    const { wasm, handle } = selfRes.value;
    const openMask = opts.open === undefined ? 0 : dirMask(opts.open);
    const shellDir = opts.direction === 'out' ? 1 : opts.direction === 'both' ? 2 : 0;
    const out = wasm.mk_solid_shell(
      handle,
      openMask,
      opts.angleDeg ?? DEFAULT_DIR_ANGLE_DEG,
      opts.thickness,
      shellDir,
      opts.clamp === false ? 0 : 1,
      0,
      opts.tolerance ?? DEFAULT_TOLERANCE,
    );
    if (out === 0n) {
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
      const info = runInspect(wasm, handle, this.slots, opIndex);
      if (info.ok) {
        const [dx, dy, dz] = info.value.bounds.size;
        const maxSafe = Math.min(dx, dy, dz) * 0.4;
        return SolidImpl.poisoned(
          modelingError(
            kerr.code,
            kerr.expected,
            {
              ...(kerr.detail ?? {}),
              requestedThickness: opts.thickness,
              maxSafeEstimate: maxSafe,
              bounds: info.value.bounds,
            },
            `reduce shell thickness (requested ${opts.thickness} m; try <= ${maxSafe.toFixed(4)} m for bounds [${dx.toFixed(3)}, ${dy.toFixed(3)}, ${dz.toFixed(3)}])`,
          ),
          this.scope,
        );
      }
      return SolidImpl.poisoned(kerr, this.scope);
    }
    return this.wrap(out, wasm, this.slots);
  }

  remesh(opts: SolidRemeshOptions): Solid {
    const opIndex = this.nextOp();
    const selfRes = this._rawHandle();
    if (!selfRes.ok) return SolidImpl.poisoned(selfRes.error, this.scope);
    const { wasm, handle } = selfRes.value;
    // Default constraints: preserve boundary (1) | sharp (4) | seam (16) | material (64) | label (256)
    const defaultConstraints = 1 | (1 << 2) | (1 << 4) | (1 << 6) | (1 << 8);
    const out = wasm.mk_solid_remesh(
      handle,
      opts.targetEdgeLength,
      opts.iterations ?? 3,
      defaultConstraints,
      0,
    );
    if (out === 0n) return this.failFromWasm(wasm, 'remesh', opIndex);
    return this.wrap(out, wasm, this.slots);
  }

  simplify(opts: SolidSimplifyOptions): Solid {
    const opIndex = this.nextOp();
    const selfRes = this._rawHandle();
    if (!selfRes.ok) return SolidImpl.poisoned(selfRes.error, this.scope);
    const { wasm, handle } = selfRes.value;
    const defaultConstraints = 1 | (1 << 2) | (1 << 4) | (1 << 6) | (1 << 8);
    const out = wasm.mk_solid_simplify(
      handle,
      opts.targetTriangles ?? 0,
      opts.maxError ?? 0,
      defaultConstraints,
      0,
    );
    if (out === 0n) return this.failFromWasm(wasm, 'simplify', opIndex);
    return this.wrap(out, wasm, this.slots);
  }

  unwrapUvs(opts: SolidUnwrapUvOptions = {}): Solid {
    const opIndex = this.nextOp();
    const selfRes = this._rawHandle();
    if (!selfRes.ok) return SolidImpl.poisoned(selfRes.error, this.scope);
    if (opts.seams === 'marked') {
      return SolidImpl.poisoned(
        modelingError(
          'model-invalid-argument',
          "composable Solid unwrapUvs uses automatic 'sharp' seams (no manual markSeam)",
          { site: { op: 'unwrapUvs', opIndex }, field: 'seams' },
          "omit seams or pass seams: 'sharp'; use legacy model() for manual markSeam()",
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
    const uvMode = mode === 'auto' ? 0 : mode === 'lscm' ? 1 : 2;
    const { wasm, handle } = selfRes.value;
    const out = wasm.mk_solid_unwrap_uvs(
      handle,
      uvMode,
      opts.angleDeg ?? 45,
      opts.resolution ?? 1024,
      opts.paddingPx ?? 4,
      0,
    );
    if (out === 0n) return this.failFromWasm(wasm, 'unwrapUvs', opIndex);
    return this.wrap(out, wasm, this.slots, mode === 'box' ? scale : 1);
  }

  toMeshAsset(opts: SolidMeshExportOptions): Result<MeshAsset, ModelingError> {
    const opIndex = this.nextOp();
    const selfRes = this._rawHandle();
    if (!selfRes.ok) return selfRes;
    return exportSolidToMeshAsset(
      selfRes.value.wasm,
      selfRes.value.handle,
      this.boxUvScale,
      opts,
      opIndex,
    );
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
    const outputs: Record<string, MeshAsset | MaterialAsset> = { [meshKey]: exported.value };
    if (opts.materials !== undefined) {
      for (const slot of exported.value.materialSlots) {
        const mat: MaterialAsset | string | undefined = opts.materials[slot.slotName];
        const sourceKey = typeof mat === 'string' ? mat : `material/${slot.slotName}`;
        if (
          !isValidPackSourceKey(sourceKey) ||
          !Object.hasOwn(opts.materials, slot.slotName) ||
          (typeof mat !== 'string' && mat?.kind !== 'material')
        ) {
          return err(
            modelingError(
              'model-invalid-argument',
              'each used slot maps to a MaterialAsset or valid Pack source key',
              { output: meshKey, slot: slot.slotName },
            ),
          );
        }
        if (typeof mat !== 'string') outputs[sourceKey] = mat;
      }
    }
    return ok(outputs);
  }
}

function applyMaterial(
  wasm: ModelingKernelCoreWasmExports,
  handle: bigint,
  where: FaceDir,
  angleDeg: number,
  slot: string,
  consume: boolean,
  opIndex: number,
): Result<bigint, ModelingError> {
  if (slot.trim().length === 0) {
    return err(
      modelingError('model-invalid-argument', 'material slot name must be non-empty', {
        site: { op: 'material', opIndex },
      }),
    );
  }
  const { ptr, len } = encodeUtf8ToScratch(wasm, slot);
  const out = wasm.mk_solid_assign_material(
    handle,
    dirMask(where),
    angleDeg,
    ptr,
    len,
    consume ? SOLID_FLAG_CONSUME : 0,
  );
  if (out === 0n) return err(readSolidError(wasm, 'material', opIndex));
  return ok(out);
}

function scatterCreatedHandle(
  wasm: ModelingKernelCoreWasmExports,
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
  const scattered = wasm.mk_solid_scatter(
    0n,
    handle,
    ptr,
    positions.length,
    mode,
    0,
    0,
    DEFAULT_TOLERANCE,
  );
  wasm.mk_solid_drop(handle);
  if (scattered === 0n) return err(readSolidError(wasm, opName, opIndex, label));
  return ok(scattered);
}

function finalizeCreated(
  wasm: ModelingKernelCoreWasmExports,
  scope: ScopeState | undefined,
  baseHandle: bigint,
  opts: SolidPlacementOptions | undefined,
  initialRot: readonly [number, number, number, number] | undefined,
  opIndex: number,
  opName: string,
): Solid {
  const needsTransform =
    opts?.rot !== undefined || opts?.scale !== undefined || initialRot !== undefined;
  let handle = baseHandle;
  const userRot = opts?.rot !== undefined ? eulerDegToQuat(opts.rot) : undefined;
  const combinedRot: readonly [number, number, number, number] =
    userRot !== undefined && initialRot !== undefined
      ? mulQuat(userRot, initialRot)
      : (userRot ?? initialRot ?? [0, 0, 0, 1]);
  const scale = normalizeScale(opts?.scale);
  const pivot = opts?.pivot ?? ORIGIN;

  if (opts?.at !== undefined && isVec3Array(opts.at)) {
    const scattered = scatterCreatedHandle(
      wasm,
      handle,
      opts.at,
      needsTransform,
      combinedRot,
      scale,
      pivot,
      opName,
      opIndex,
      opts?.label,
    );
    if (!scattered.ok) return SolidImpl.poisoned(scattered.error, scope);
    handle = scattered.value;
  } else if (needsTransform) {
    const at: Vec3 =
      opts?.at !== undefined && !Array.isArray(opts.at[0])
        ? [opts.at[0] as number, opts.at[1] as number, opts.at[2] as number]
        : ORIGIN;
    const ptr = scratchAlloc(wasm, 13 * 8);
    const f64 = new Float64Array(wasm.memory.buffer, ptr, 13);
    writeTrsPivot(f64, 0, at, combinedRot, scale, pivot);
    const transformed = wasm.mk_solid_transform(
      handle,
      ptr,
      SOLID_FLAG_CONSUME | SOLID_FLAG_TRS_PIVOT,
    );
    if (transformed === 0n) {
      return SolidImpl.poisoned(readSolidError(wasm, opName, opIndex, opts?.label), scope);
    }
    handle = transformed;
  }

  let slots: readonly string[] = DEFAULT_SLOTS;
  if (opts?.material !== undefined) {
    const assigned = applyMaterial(
      wasm,
      handle,
      'all',
      DEFAULT_DIR_ANGLE_DEG,
      opts.material,
      true,
      opIndex,
    );
    if (!assigned.ok) return SolidImpl.poisoned(assigned.error, scope);
    handle = assigned.value;
    slots = mergeMaterialSlots([DEFAULT_SLOTS, [opts.material]]);
  }
  return new SolidImpl(handle, wasm, scope, slots, undefined, 1);
}

class ModelingImpl implements Modeling {
  private readonly scope: ScopeState;

  constructor(scope: ScopeState) {
    this.scope = scope;
  }

  private nextOp(): number {
    return this.scope.opIndex++;
  }

  private centerFor(opts?: SolidPlacementOptions): Vec3 {
    if (opts?.at === undefined || isVec3Array(opts.at)) return ORIGIN;
    if (opts.rot !== undefined || opts.scale !== undefined) return ORIGIN;
    return opts.at;
  }

  private createPrimitive(
    opName: string,
    opts: SolidPlacementOptions | undefined,
    build: (wasm: ModelingKernelCoreWasmExports, c: Vec3) => bigint,
  ): Solid {
    const opIndex = this.nextOp();
    if (this.scope.disposed) {
      return SolidImpl.poisoned(
        modelingError('model-precondition', 'modelingScope is still active', {
          site: { op: opName, opIndex },
        }),
        this.scope,
      );
    }
    const wasm = this.scope.wasm;
    const c = this.centerFor(opts);
    const h = build(wasm, c);
    if (h === 0n)
      return SolidImpl.poisoned(readSolidError(wasm, opName, opIndex, opts?.label), this.scope);
    return finalizeCreated(wasm, this.scope, h, opts, undefined, opIndex, opName);
  }

  rect(width: number, height: number, opts?: Omit<SolidProfile2DOptions, 'holes'>): Profile2D {
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      return {
        kind: 'profile2d',
        points: [],
        error: modelingError(
          'model-invalid-argument',
          'rect width and height must be finite and > 0',
          {
            width,
            height,
          },
        ),
      };
    }
    const cx = opts?.center?.[0] ?? 0;
    const cy = opts?.center?.[1] ?? 0;
    const hw = width * 0.5;
    const hh = height * 0.5;
    const r = Math.max(0, Math.min(opts?.radius ?? 0, hw - 1e-6, hh - 1e-6));
    if (r <= 0) {
      return {
        kind: 'profile2d',
        points: [
          [cx - hw, cy - hh],
          [cx + hw, cy - hh],
          [cx + hw, cy + hh],
          [cx - hw, cy + hh],
        ],
        error: undefined,
      };
    }
    const segs = Math.max(1, opts?.segments ?? 4);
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
        pts.push([qx + r * cos(a), qy + r * sin(a)]);
      }
    }
    return { kind: 'profile2d', points: pts, error: undefined };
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
    const segs = Math.max(3, Math.round(opts?.segments ?? 24));
    const cx = opts?.center?.[0] ?? 0;
    const cy = opts?.center?.[1] ?? 0;
    const pts: Vec2[] = [];
    for (let i = 0; i < segs; i++) {
      const a = (2 * Math.PI * i) / segs;
      pts.push([cx + radius * cos(a), cy + radius * sin(a)]);
    }
    return { kind: 'profile2d', points: pts, error: undefined };
  }

  poly(points: readonly Vec2[], opts?: Pick<SolidProfile2DOptions, 'holes'>): Profile2D {
    if (points.length < 3 || points.some((p) => !isFiniteVec2(p))) {
      return {
        kind: 'profile2d',
        points: [],
        error: modelingError('model-invalid-argument', 'poly requires >= 3 finite 2D points', {
          count: points.length,
        }),
      };
    }
    return {
      kind: 'profile2d',
      points: points.map(([x, y]) => [x, y] as const),
      ...(opts?.holes === undefined ? {} : { holes: opts.holes }),
      error: undefined,
    };
  }

  path(points: readonly Vec3[], opts?: SolidPath3DOptions): Path3D {
    const closed = opts?.closed === true;
    if (points.length < 2 || points.some((p) => !isFiniteVec3(p))) {
      return {
        kind: 'path3d',
        points: [],
        closed,
        error: modelingError('model-invalid-argument', 'path requires >= 2 finite 3D points', {
          count: points.length,
        }),
      };
    }
    const sampled = opts?.smooth
      ? sampleCatmullRom(points, closed, opts.segments ?? 8)
      : [...points];
    return { kind: 'path3d', points: sampled, closed, error: undefined };
  }

  extrude(profile: Profile2D, depth: number, opts?: SolidExtrudeOptions): Solid {
    const opIndex = this.nextOp();
    if (profile.error !== undefined) return SolidImpl.poisoned(profile.error, this.scope);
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
    let h = wasm.mk_solid_extrude2d(
      base,
      ptCount,
      base + ptCount * 2 * 8,
      loops.length,
      depth,
      opts?.steps ?? 1,
    );
    if (h === 0n)
      return SolidImpl.poisoned(readSolidError(wasm, 'extrude', opIndex, opts?.label), this.scope);
    if (opts?.bevel !== undefined && opts.bevel > 0) {
      h = wasm.mk_solid_bevel(
        h,
        dirMask('all', true),
        DEFAULT_DIR_ANGLE_DEG,
        DEFAULT_ALL_BEVEL_DIHEDRAL_DEG,
        opts.bevel,
        opts.bevelSegments ?? 1,
        SOLID_FLAG_CONSUME,
        DEFAULT_TOLERANCE,
      );
      if (h === 0n)
        return SolidImpl.poisoned(
          readSolidError(wasm, 'extrude', opIndex, opts?.label),
          this.scope,
        );
    }
    const axisRot =
      opts?.axis !== undefined && opts.axis !== 'z' ? quatFromZTo(opts.axis) : undefined;
    return finalizeCreated(wasm, this.scope, h, opts, axisRot, opIndex, 'extrude');
  }

  revolve(profile: Profile2D, opts?: SolidRevolveOptions): Solid {
    const opIndex = this.nextOp();
    if (profile.error !== undefined) return SolidImpl.poisoned(profile.error, this.scope);
    const closed = opts?.closed === true;
    const pts: Vec2[] = [...profile.points];
    if (closed) {
      const touchesAxis = pts.some((p) => Math.abs(p[0]) <= 1e-9);
      if (touchesAxis) {
        return SolidImpl.poisoned(
          modelingError(
            'model-invalid-argument',
            'closed revolve profile cannot touch the revolve axis (r == 0)',
            { site: { op: 'revolve', opIndex }, field: 'closed' },
            'axis-touching solid profiles must omit closed or pass closed: false; use closed: true only for r > 0 rings',
          ),
          this.scope,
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
    const wasm = this.scope.wasm;
    const ptr = scratchAlloc(wasm, pts.length * 2 * 8);
    const f64 = new Float64Array(wasm.memory.buffer, ptr, pts.length * 2);
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      if (p === undefined) continue;
      f64[i * 2] = p[0];
      f64[i * 2 + 1] = p[1];
    }
    const h = wasm.mk_solid_revolve2d(
      ptr,
      pts.length,
      opts?.angleDeg ?? 360,
      opts?.segments ?? 24,
      axisId(opts?.axis ?? 'y'),
    );
    if (h === 0n)
      return SolidImpl.poisoned(readSolidError(wasm, 'revolve', opIndex, opts?.label), this.scope);
    return finalizeCreated(wasm, this.scope, h, opts, undefined, opIndex, 'revolve');
  }

  sweep(profile: Profile2D, along: Path3D, opts?: SolidSweepOptions): Solid {
    const opIndex = this.nextOp();
    if (profile.error !== undefined) return SolidImpl.poisoned(profile.error, this.scope);
    if (along.error !== undefined) return SolidImpl.poisoned(along.error, this.scope);
    const wasm = this.scope.wasm;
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
    const [scaleStart, scaleEnd] = opts?.profileScale ?? [1, 1];
    const twistDeg = opts?.twistDeg ?? 0;
    const flags = (along.closed ? 1 : 0) | (opts?.capped === false ? 0 : 2);
    const h = wasm.mk_solid_sweep(
      base,
      along.points.length,
      base + pathBytes,
      profile.points.length,
      flags,
      opts?.sharpAngleDeg ?? DEFAULT_SHARP_ANGLE_DEG,
      scaleStart,
      scaleEnd,
      twistDeg,
    );
    if (h === 0n)
      return SolidImpl.poisoned(readSolidError(wasm, 'sweep', opIndex, opts?.label), this.scope);
    return finalizeCreated(wasm, this.scope, h, opts, undefined, opIndex, 'sweep');
  }

  loft(profiles: readonly (Profile2D | readonly Vec3[])[], opts?: SolidLoftOptions): Solid {
    const opIndex = this.nextOp();
    if (profiles.length < 2) {
      return SolidImpl.poisoned(
        modelingError('model-invalid-argument', 'loft requires at least 2 rings', {
          site: { op: 'loft', opIndex },
          count: profiles.length,
        }),
        this.scope,
      );
    }
    const isProfile = (item: Profile2D | readonly Vec3[]): item is Profile2D =>
      !Array.isArray(item) && (item as Profile2D).kind === 'profile2d';
    const has2d = profiles.some(isProfile);
    const totalHeight = opts?.height ?? 1;
    if (has2d && (!Number.isFinite(totalHeight) || totalHeight === 0)) {
      return SolidImpl.poisoned(
        modelingError(
          'model-invalid-argument',
          'loft height for 2D profiles must be finite and non-zero',
          {
            site: { op: 'loft', opIndex },
            height: totalHeight,
          },
        ),
        this.scope,
      );
    }
    let ptCount = 0;
    for (const item of profiles) {
      if (isProfile(item)) {
        if (item.error !== undefined) return SolidImpl.poisoned(item.error, this.scope);
        ptCount += item.points.length;
      } else {
        if (item.length < 3 || item.some((p) => !isFiniteVec3(p))) {
          return SolidImpl.poisoned(
            modelingError(
              'model-invalid-argument',
              'each 3D loft ring requires >= 3 finite points',
              {
                site: { op: 'loft', opIndex },
              },
            ),
            this.scope,
          );
        }
        ptCount += item.length;
      }
    }
    const wasm = this.scope.wasm;
    const ptsBytes = ptCount * 3 * 8;
    const base = scratchAlloc(wasm, ptsBytes + profiles.length * 4);
    const ptsF64 = new Float64Array(wasm.memory.buffer, base, ptCount * 3);
    const ringLens = new Uint32Array(wasm.memory.buffer, base + ptsBytes, profiles.length);
    let cursor = 0;
    for (let r = 0; r < profiles.length; r++) {
      const item = profiles[r] as Profile2D | readonly Vec3[];
      if (isProfile(item)) {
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
    const flags = (opts?.capped === false ? 0 : 1) | (opts?.closed ? 2 : 0);
    const h = wasm.mk_solid_loft(base, ptCount, base + ptsBytes, profiles.length, flags);
    if (h === 0n)
      return SolidImpl.poisoned(readSolidError(wasm, 'loft', opIndex, opts?.label), this.scope);
    return finalizeCreated(wasm, this.scope, h, opts, undefined, opIndex, 'loft');
  }

  box(size: number | Vec3, opts?: SolidPlacementOptions): Solid {
    const [sx, sy, sz] = typeof size === 'number' ? [size, size, size] : size;
    return this.createPrimitive('box', opts, (wasm, c) =>
      wasm.mk_solid_box(sx, sy, sz, 1, 1, 1, c[0], c[1], c[2]),
    );
  }

  cylinder(
    radius: number | readonly [number, number],
    height: number,
    opts?: SolidRadialOptions,
  ): Solid {
    const [rTop, rBot] = typeof radius === 'number' ? [radius, radius] : radius;
    return this.createPrimitive('cylinder', opts, (wasm, c) =>
      wasm.mk_solid_cylinder(
        rTop,
        rBot,
        height,
        opts?.segments ?? 24,
        opts?.heightSegments ?? 1,
        opts?.openEnded ? 1 : 0,
        c[0],
        c[1],
        c[2],
      ),
    );
  }

  sphere(radius: number, opts?: SolidRadialOptions): Solid {
    const segW = opts?.segments ?? 24;
    const segH = opts?.heightSegments ?? Math.max(8, Math.round(segW * 0.65));
    return this.createPrimitive('sphere', opts, (wasm, c) =>
      wasm.mk_solid_sphere(radius, segW, segH, c[0], c[1], c[2]),
    );
  }

  cone(radius: number, height: number, opts?: SolidRadialOptions): Solid {
    return this.createPrimitive('cone', opts, (wasm, c) =>
      wasm.mk_solid_cone(
        radius,
        height,
        opts?.segments ?? 24,
        opts?.openEnded ? 1 : 0,
        c[0],
        c[1],
        c[2],
      ),
    );
  }

  torus(majorRadius: number, minorRadius: number, opts?: SolidTorusOptions): Solid {
    return this.createPrimitive('torus', opts, (wasm, c) =>
      wasm.mk_solid_torus(
        majorRadius,
        minorRadius,
        opts?.segments ?? 24,
        opts?.tubeSegments ?? 16,
        c[0],
        c[1],
        c[2],
      ),
    );
  }

  capsule(radius: number, height: number, opts?: SolidRadialOptions): Solid {
    const cylLen = Math.max(0, height - 2 * radius);
    const capSegs = opts?.heightSegments ?? 6;
    return this.createPrimitive('capsule', opts, (wasm, c) =>
      wasm.mk_solid_capsule(radius, cylLen, capSegs, opts?.segments ?? 16, c[0], c[1], c[2]),
    );
  }

  join(parts: readonly Solid[]): Solid {
    const opIndex = this.nextOp();
    if (parts.length === 0) {
      return SolidImpl.poisoned(
        modelingError('model-invalid-argument', 'join requires at least one solid part', {
          site: { op: 'join', opIndex },
        }),
        this.scope,
      );
    }
    const handles: bigint[] = [];
    const slotLists: (readonly string[])[] = [];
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
      handles.push(r.value.handle);
      slotLists.push(part.slots);
    }
    const wasm = this.scope.wasm;
    const ptr = scratchAlloc(wasm, handles.length * 8);
    const view = new BigUint64Array(wasm.memory.buffer, ptr, handles.length);
    for (let i = 0; i < handles.length; i++) view[i] = handles[i] as bigint;
    const out = wasm.mk_solid_merge(ptr, handles.length, 0);
    if (out === 0n) return SolidImpl.poisoned(readSolidError(wasm, 'join', opIndex), this.scope);
    return new SolidImpl(out, wasm, this.scope, mergeMaterialSlots(slotLists), undefined, 1);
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
    return runInspect(r.value.wasm, r.value.handle, solid.slots, opIndex);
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
        degenerateCount: rep.value.degenerateCount,
        volume: rep.value.volume,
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
    this.scope.wasm.mk_solid_scope_pop(this.scope.token, 0, 0);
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
