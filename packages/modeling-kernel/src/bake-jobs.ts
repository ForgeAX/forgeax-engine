import type { RustEditMesh } from './edit-mesh';
import { BinWriter, reviveNumber, textDecoder } from './ffi-codec';
import { getNativeModelingExtensionRegistry } from './native-host';
import type { RustNurbsSurface } from './nurbs';
import type { RustAtlasBleedReport } from './ops-ext';
import type { RustFullOpError } from './ops-ext-jobs';
import {
  invokeModelingRpc,
  invokeModelingRpcRaw,
  MODELING_EXTENSION_NAME,
  prependU64,
} from './protocol';
import { err, KernelError, type KernelResult, ok } from './result';
import { getModelingKernelWasm, type ModelingKernelWasmExports } from './wasm-state';

const EMPTY_BYTES = new Uint8Array(0);

function clampBudget(budget: number | undefined): number {
  if (budget === undefined || !Number.isFinite(budget)) return 0xffffffff;
  return Math.max(0, Math.min(0xffffffff, Math.floor(budget)));
}

function parseJson<T>(bytes: Uint8Array): T {
  return JSON.parse(textDecoder.decode(bytes), reviveNumber) as T;
}

function decodeJsonAndPayload<T>(raw: Uint8Array): {
  readonly meta: T;
  readonly payload: Uint8Array;
} {
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const jsonLen = dv.getUint32(0, true);
  const meta = JSON.parse(textDecoder.decode(raw.subarray(4, 4 + jsonLen)), reviveNumber) as T;
  const payload = raw.slice(4 + jsonLen);
  return { meta, payload };
}

function hasActiveRuntime(): boolean {
  if (getNativeModelingExtensionRegistry()?.has(MODELING_EXTENSION_NAME) === true) {
    return true;
  }
  return getModelingKernelWasm() !== undefined;
}

export const FULL_BAKE_MAP_CODES: Readonly<Record<string, number>> = {
  normal: 0,
  normalObject: 1,
  ao: 2,
  curvature: 3,
  cavity: 4,
  edgeWear: 5,
  height: 6,
  position: 7,
  thickness: 8,
  opacity: 9,
  ormh: 10,
  materialId: 11,
  baseColor: 12,
  emissive: 13,
  resample: 14,
};

export interface RustBakeSurfaceInput {
  readonly position: Float32Array;
  readonly normal: Float32Array;
  readonly tangent: Float32Array;
  readonly uv: Float32Array;
  readonly indices: Uint32Array;
  readonly vertexCorner: Int32Array;
  readonly triangleSlot: Int32Array;
  readonly triangleFace: Int32Array;
}

export interface RustBakeResolvedSlot {
  readonly baseColor: readonly [number, number, number, number];
  readonly roughness: number;
  readonly metallic: number;
  readonly emissive: readonly [number, number, number];
  readonly materialId: readonly [number, number, number];
}

export type RustBakeDirectionSpec =
  | 'averaged'
  | 'shading'
  | 'face'
  | { readonly face: string }
  | { readonly blend: number };

export interface RustBakeCageSpec {
  readonly offset: number | 'auto';
  readonly maxRay: number | 'auto';
}

export interface RustBakeFullParams {
  readonly maps: readonly string[];
  readonly targetVertex: boolean;
  readonly width: number;
  readonly height: number;
  readonly wrapU?: true | readonly [number, number, number];
  readonly wrapV?: true | readonly [number, number, number];
  readonly cage: RustBakeCageSpec;
  readonly direction: RustBakeDirectionSpec;
  readonly groupPrefix?: string;
  readonly floaterTag?: string;
  readonly groupOverrides?: ReadonlyArray<{
    readonly id: string;
    readonly cage?: Partial<RustBakeCageSpec>;
    readonly direction?: RustBakeDirectionSpec;
  }>;
  readonly gutter: number | 'fill';
  readonly protectMip: number;
  readonly samples: number;
  readonly filterBspline: boolean;
  readonly rawCage: boolean;
  readonly ao: {
    readonly rays: number;
    readonly bias: number;
    readonly distance: number | 'auto';
    readonly scope: 'group' | 'all';
    readonly exclude: readonly string[];
    readonly attenuation: 'linear' | 'none';
    readonly floor?: number;
    readonly denoise: number;
  };
  readonly heightRange?: readonly [number, number];
  readonly positionBounds: 'box' | 'sphere';
  readonly thickness: {
    readonly rays: number;
    readonly distance: number | 'auto';
  };
  readonly edgeWear: {
    readonly range: readonly [number, number];
    readonly noise: { readonly scale: number; readonly amount: number; readonly seed: number };
  };
  readonly cavity: { readonly range: readonly [number, number] };
  readonly resolvedSlots: readonly RustBakeResolvedSlot[];
  readonly fallbackSlot: RustBakeResolvedSlot;
  readonly resample?: {
    readonly width: number;
    readonly height: number;
    readonly data: Uint8Array;
  };
}

function encodeSurface(surface: RustBakeSurfaceInput | undefined): Uint8Array {
  const w = new BinWriter();
  if (surface === undefined) {
    w.u8(0);
    return w.finish();
  }
  w.u8(1);
  const vCount = surface.position.length / 3;
  const tCount = surface.indices.length / 3;
  w.u32(vCount);
  w.u32(tCount);
  w.f32Array(surface.position);
  w.f32Array(surface.normal);
  w.f32Array(surface.tangent);
  w.f32Array(surface.uv);
  w.u32Array(surface.indices);
  w.i32Array(surface.vertexCorner);
  w.i32Array(surface.triangleSlot);
  w.i32Array(surface.triangleFace);
  return w.finish();
}

function writeWrap(w: BinWriter, axis: true | readonly [number, number, number] | undefined): void {
  if (axis === undefined) {
    w.u8(0);
  } else if (axis === true) {
    w.u8(1);
  } else {
    w.u8(2);
    w.f64(axis[0]);
    w.f64(axis[1]);
    w.f64(axis[2]);
  }
}

function writeCage(w: BinWriter, c: Partial<RustBakeCageSpec>): void {
  if (typeof c.offset === 'number') {
    w.u8(1);
    w.f64(c.offset);
  } else {
    w.u8(0);
    w.f64(0);
  }
  if (typeof c.maxRay === 'number') {
    w.u8(1);
    w.f64(c.maxRay);
  } else {
    w.u8(0);
    w.f64(0);
  }
}

function writeDirection(w: BinWriter, d: RustBakeDirectionSpec): void {
  if (d === 'averaged') w.u8(0);
  else if (d === 'shading') w.u8(1);
  else if (d === 'face') w.u8(2);
  else if ('face' in d) {
    w.u8(3);
    w.str(d.face);
  } else {
    w.u8(4);
    w.f64(d.blend);
  }
}

function writeSlot(w: BinWriter, s: RustBakeResolvedSlot): void {
  w.f64(s.baseColor[0]);
  w.f64(s.baseColor[1]);
  w.f64(s.baseColor[2]);
  w.f64(s.baseColor[3]);
  w.f64(s.roughness);
  w.f64(s.metallic);
  w.f64(s.emissive[0]);
  w.f64(s.emissive[1]);
  w.f64(s.emissive[2]);
  w.f64(s.materialId[0]);
  w.f64(s.materialId[1]);
  w.f64(s.materialId[2]);
}

function writeGroupOverrides(
  w: BinWriter,
  ovs: readonly NonNullable<RustBakeFullParams['groupOverrides']>[number][],
): void {
  w.u32(ovs.length);
  for (const ov of ovs) {
    w.str(ov.id);
    if (ov.cage !== undefined) {
      w.u8(1);
      writeCage(w, ov.cage);
    } else {
      w.u8(0);
    }
    if (ov.direction !== undefined) {
      w.u8(1);
      writeDirection(w, ov.direction);
    } else {
      w.u8(0);
    }
  }
}

function writeAoParams(w: BinWriter, ao: RustBakeFullParams['ao']): void {
  w.u32(ao.rays);
  w.f64(ao.bias);
  if (typeof ao.distance === 'number') {
    w.u8(1);
    w.f64(ao.distance);
  } else {
    w.u8(0);
    w.f64(0);
  }
  w.u8(ao.scope === 'all' ? 1 : 0);
  w.u32(ao.exclude.length);
  for (const ex of ao.exclude) w.str(ex);
  w.u8(ao.attenuation === 'linear' ? 1 : 0);
  if (ao.floor !== undefined) {
    w.u8(1);
    w.f64(ao.floor);
  } else {
    w.u8(0);
    w.f64(0);
  }
  w.i32(ao.denoise);
}

function encodeParams(p: RustBakeFullParams): Uint8Array {
  const w = new BinWriter();
  w.u32(p.maps.length);
  for (const m of p.maps) {
    w.u8(FULL_BAKE_MAP_CODES[m] ?? 255);
  }
  w.u8(p.targetVertex ? 1 : 0);
  w.u32(p.width);
  w.u32(p.height);
  writeWrap(w, p.wrapU);
  writeWrap(w, p.wrapV);
  writeCage(w, p.cage);
  writeDirection(w, p.direction);
  w.optStr(p.groupPrefix);
  w.optStr(p.floaterTag);
  writeGroupOverrides(w, p.groupOverrides ?? []);
  if (p.gutter === 'fill') {
    w.u8(0);
    w.u32(0);
  } else {
    w.u8(1);
    w.u32(p.gutter);
  }
  w.u32(p.protectMip);
  w.u32(p.samples);
  w.u8(p.filterBspline ? 1 : 0);
  w.u8(p.rawCage ? 1 : 0);

  writeAoParams(w, p.ao);

  if (p.heightRange !== undefined) {
    w.u8(1);
    w.f64(p.heightRange[0]);
    w.f64(p.heightRange[1]);
  } else {
    w.u8(0);
    w.f64(0);
    w.f64(0);
  }
  w.u8(p.positionBounds === 'sphere' ? 1 : 0);
  w.u32(p.thickness.rays);
  if (typeof p.thickness.distance === 'number') {
    w.u8(1);
    w.f64(p.thickness.distance);
  } else {
    w.u8(0);
    w.f64(0);
  }
  w.f64(p.edgeWear.range[0]);
  w.f64(p.edgeWear.range[1]);
  w.f64(p.edgeWear.noise.scale);
  w.f64(p.edgeWear.noise.amount);
  w.i32(p.edgeWear.noise.seed);
  w.f64(p.cavity.range[0]);
  w.f64(p.cavity.range[1]);

  w.u32(p.resolvedSlots.length);
  for (const s of p.resolvedSlots) writeSlot(w, s);
  writeSlot(w, p.fallbackSlot);
  if (p.resample !== undefined) {
    w.u8(1);
    w.u32(p.resample.width);
    w.u32(p.resample.height);
    w.bytes(p.resample.data);
  } else {
    w.u8(0);
  }
  return w.finish();
}

export interface RustAnalyticOverride {
  readonly texel: number;
  readonly subS: number;
  readonly point: readonly [number, number, number];
  readonly normal: readonly [number, number, number];
  readonly height: number;
}

function encodeOverrides(overrides: readonly RustAnalyticOverride[] | undefined): Uint8Array {
  if (overrides === undefined || overrides.length === 0) return new Uint8Array(0);
  const w = new BinWriter();
  w.u32(overrides.length);
  for (const ov of overrides) {
    w.u32(ov.texel);
    w.u8(ov.subS);
    w.f64(ov.point[0]);
    w.f64(ov.point[1]);
    w.f64(ov.point[2]);
    w.f64(ov.normal[0]);
    w.f64(ov.normal[1]);
    w.f64(ov.normal[2]);
    w.f64(ov.height);
  }
  return w.finish();
}

// ---- Atlas Bleed & Float64 Dilation ----

export function rustAtlasBleedReport(
  owner: Int32Array,
  chart: Uint8Array,
  width: number,
  height: number,
  wrapU: boolean,
  wrapV: boolean,
  protectMip?: number,
): KernelResult<RustAtlasBleedReport> {
  const texels = width * height;
  const w = new BinWriter(24 + texels * 5);
  w.u32(width);
  w.u32(height);
  w.u8(wrapU ? 1 : 0);
  w.u8(wrapV ? 1 : 0);
  w.u8(protectMip !== undefined ? 1 : 0);
  w.u32(protectMip ?? 0);
  if (texels > 0) {
    w.i32Array(owner.subarray(0, texels));
    w.bytes(chart.subarray(0, texels));
  }
  const res = invokeModelingRpcRaw('rpc.bake.atlas_bleed_report', w.finish());
  if (!res.ok) return res;
  return ok(parseJson<RustAtlasBleedReport>(res.value));
}

export function rustAtlasDilateF64(options: {
  readonly width: number;
  readonly height: number;
  readonly wrapU: boolean;
  readonly wrapV: boolean;
  readonly gutter: number;
  readonly categorical: readonly boolean[];
  readonly buffers: readonly Float64Array[];
  readonly covered: Uint8Array;
  readonly owner: Int32Array;
  readonly frame: Int32Array;
}): KernelResult<void> {
  const texels = options.width * options.height;
  const mapCount = options.buffers.length;
  if (texels === 0 || mapCount === 0 || options.gutter <= 0) return ok(undefined);

  const totalF64 = mapCount * texels * 4;
  const w = new BinWriter(32 + mapCount + totalF64 * 8 + texels * 9);
  w.u32(options.width);
  w.u32(options.height);
  w.u8(options.wrapU ? 1 : 0);
  w.u8(options.wrapV ? 1 : 0);
  w.u32(options.gutter);
  w.u32(mapCount);
  for (let m = 0; m < mapCount; m++) {
    w.u8(options.categorical[m] ? 1 : 0);
  }
  for (let m = 0; m < mapCount; m++) {
    w.f64Array((options.buffers[m] as Float64Array).subarray(0, texels * 4));
  }
  w.bytes(options.covered.subarray(0, texels));
  w.i32Array(options.owner.subarray(0, texels));
  w.i32Array(options.frame.subarray(0, texels));

  const res = invokeModelingRpcRaw('rpc.bake.atlas_dilate_f64', w.finish());
  if (!res.ok) return res;
  const out = res.value;
  if (out.byteLength === 0) return ok(undefined);

  const bufsBytes = totalF64 * 8;
  const outBufsSlice = out.slice(0, bufsBytes);
  const outBufs = new Float64Array(outBufsSlice.buffer, 0, totalF64);
  for (let m = 0; m < mapCount; m++) {
    const start = m * texels * 4;
    (options.buffers[m] as Float64Array).set(outBufs.subarray(start, start + texels * 4));
  }
  options.covered.set(out.subarray(bufsBytes, bufsBytes + texels));
  const ownerSlice = out.slice(bufsBytes + texels, bufsBytes + texels + texels * 4);
  options.owner.set(new Int32Array(ownerSlice.buffer, 0, texels));
  return ok(undefined);
}

// ---- Full Bake Jobs ----

export interface RustBakeStrayPart {
  readonly gap: number;
  readonly faces: readonly number[];
  readonly bounds: {
    readonly min: readonly [number, number, number];
    readonly max: readonly [number, number, number];
  };
}

export interface RustBakeCageGroupPlan {
  readonly id: string;
  readonly offset: number;
  readonly maxRay: number;
  readonly aoDistance: number;
  readonly thicknessDistance: number;
  readonly direction: RustBakeDirectionSpec;
  readonly triangles: number;
  readonly steep: number;
  readonly strayParts: number;
  readonly strayGap: number;
  readonly strayInfo: readonly RustBakeStrayPart[];
  readonly extendedReach: number;
}

export interface RustBakeCagePlanFull {
  readonly diagonal: number;
  readonly heightRange: readonly [number, number];
  readonly positionBounds: {
    readonly min: readonly [number, number, number];
    readonly max: readonly [number, number, number];
  };
  readonly detailTriangles: number;
  readonly hardEdgesCount: number;
  readonly uvReady: boolean;
  readonly groups: readonly RustBakeCageGroupPlan[];
}

export interface RustBakeCagePlanMeshesConfig {
  readonly baseSurface: RustBakeSurfaceInput | undefined;
  readonly detailSurface: RustBakeSurfaceInput;
  readonly params: RustBakeFullParams;
}

export interface RustBakePrepareMeshesConfig extends RustBakeCagePlanMeshesConfig {
  readonly budgetLimit?: number;
}

function validateMeshPair(
  base: RustEditMesh,
  detail: RustEditMesh,
): KernelResult<ModelingKernelWasmExports> {
  if (base.isDisposed || detail.isDisposed) {
    return err(new KernelError('kernel-invalid-handle', 'handle', 'EditMesh has been disposed'));
  }
  if (base.wasm !== detail.wasm) {
    return err(
      new KernelError(
        'kernel-invalid-value',
        'detail',
        'base and detail meshes must share the same WASM instance',
      ),
    );
  }
  return ok(base.wasm);
}

function encodeBakeSurfacesAndParamsConfig(
  baseSurface: RustBakeSurfaceInput | undefined,
  detailSurface: RustBakeSurfaceInput,
  params: RustBakeFullParams,
  budgetLimit?: number,
): Uint8Array {
  const bSurf = encodeSurface(baseSurface);
  const dSurf = encodeSurface(detailSurface);
  const pBytes = encodeParams(params);
  const w = new BinWriter();
  if (budgetLimit !== undefined) {
    w.u32(budgetLimit);
  }
  w.u32(bSurf.byteLength);
  w.bytes(bSurf);
  w.u32(dSurf.byteLength);
  w.bytes(dSurf);
  w.u32(pBytes.byteLength);
  w.bytes(pBytes);
  return w.finish();
}

export function rustBakeCagePlanFull(
  baseFxem: Uint8Array,
  detailFxem: Uint8Array,
  baseSurface: RustBakeSurfaceInput | undefined,
  detailSurface: RustBakeSurfaceInput,
  params: RustBakeFullParams,
): KernelResult<
  | { readonly ok: true; readonly value: RustBakeCagePlanFull }
  | { readonly ok: false; readonly error: RustFullOpError }
> {
  const bSurf = encodeSurface(baseSurface);
  const dSurf = encodeSurface(detailSurface);
  const pBytes = encodeParams(params);
  const w = new BinWriter(
    24 +
      baseFxem.byteLength +
      detailFxem.byteLength +
      bSurf.byteLength +
      dSurf.byteLength +
      pBytes.byteLength,
  );
  w.bytesWithU32Len(baseFxem);
  w.bytesWithU32Len(detailFxem);
  w.bytesWithU32Len(bSurf);
  w.bytesWithU32Len(dSurf);
  w.bytesWithU32Len(pBytes);

  const res = invokeModelingRpc('rpc.bake.cage_plan_full', w.finish());
  if (!res.ok) return res;
  if (res.value.status === 1) {
    return ok({ ok: false, error: parseJson<RustFullOpError>(res.value.bytes) });
  }
  return ok({ ok: true, value: parseJson<RustBakeCagePlanFull>(res.value.bytes) });
}

/** Build a full-contract bake cage plan directly from retained `RustEditMesh` handles (zero FXEM roundtrip). */
export function rustBakeCagePlanMeshes(
  base: RustEditMesh,
  detail: RustEditMesh,
  config: RustBakeCagePlanMeshesConfig,
): KernelResult<
  | { readonly ok: true; readonly value: RustBakeCagePlanFull }
  | { readonly ok: false; readonly error: RustFullOpError }
> {
  const wRes = validateMeshPair(base, detail);
  if (!wRes.ok) return wRes;
  const cfgBytes = encodeBakeSurfacesAndParamsConfig(
    config.baseSurface,
    config.detailSurface,
    config.params,
  );
  const w = new BinWriter(16 + cfgBytes.byteLength);
  w.u64(base.rawHandle);
  w.u64(detail.rawHandle);
  w.bytes(cfgBytes);

  const res = invokeModelingRpc('rpc.bake.cage_plan_meshes', w.finish(), wRes.value);
  if (!res.ok) return res;
  if (res.value.status === 1) {
    return ok({ ok: false, error: parseJson<RustFullOpError>(res.value.bytes) });
  }
  return ok({ ok: true, value: parseJson<RustBakeCagePlanFull>(res.value.bytes) });
}

export interface RustBakePreparedGroup extends RustBakeCageGroupPlan {
  readonly map: Int32Array;
  readonly solidMap: Int32Array;
}

export interface RustBakePreparedSession {
  readonly handle: bigint;
  readonly workUnits: number;
  readonly bvhNodes: number;
  readonly diagonal: number;
  readonly eps: number;
  readonly heightRange: readonly [number, number];
  readonly positionBounds: {
    readonly min: readonly [number, number, number];
    readonly max: readonly [number, number, number];
  };
  readonly detailTriangles: number;
  readonly hardEdgesCount: number;
  readonly hardRadius: number;
  readonly hardSegments: Float64Array;
  readonly baseTriGroup: Int32Array;
  readonly baseAveraged: Float64Array;
  readonly baseShading: Float64Array;
  readonly baseFace: Float64Array;
  readonly baseTagged: Uint8Array;
  readonly detailFaceNormals: Float64Array;
  readonly detailFloater: Uint8Array;
  readonly rays: Float64Array;
  readonly islands: Int32Array;
  readonly charts: Int32Array;
  readonly tiles: number;
  readonly ids: readonly string[];
  readonly groups: readonly RustBakePreparedGroup[];
}

type PrepMeta = {
  handle: number;
  workUnits: number;
  bvhNodes: number;
  diagonal: number;
  eps: number;
  heightRange: [number, number];
  positionBounds: { min: [number, number, number]; max: [number, number, number] };
  detailTriangles: number;
  baseTriCount: number;
  hardEdgesCount: number;
  hardRadius: number;
  hardSegLen: number;
  raysLen: number;
  islandsLen: number;
  chartsLen: number;
  tiles: number;
  ids: string[];
  groups: (RustBakeCageGroupPlan & { mapLen: number; solidMapLen: number })[];
};

function decodePreparedSession(raw: Uint8Array): RustBakePreparedSession {
  const { meta, payload } = decodeJsonAndPayload<PrepMeta>(raw);
  let off = 0;
  const takeI32 = (n: number): Int32Array => {
    const out = new Int32Array(n);
    if (n > 0) {
      const slice = payload.slice(off, off + n * 4);
      out.set(new Int32Array(slice.buffer));
      off += n * 4;
    }
    return out;
  };
  const takeF64 = (n: number): Float64Array => {
    const out = new Float64Array(n);
    if (n > 0) {
      const slice = payload.slice(off, off + n * 8);
      out.set(new Float64Array(slice.buffer));
      off += n * 8;
    }
    return out;
  };
  const takeU8 = (n: number): Uint8Array => {
    const out = payload.slice(off, off + n);
    off += n;
    return out;
  };
  const bt = meta.baseTriCount;
  const baseTriGroup = takeI32(bt);
  const baseAveraged = takeF64(bt * 9);
  const baseShading = takeF64(bt * 9);
  const baseFace = takeF64(bt * 3);
  const baseTagged = takeU8(bt);
  const hardSegments = takeF64(meta.hardSegLen);
  const detailFaceNormals = takeF64(meta.detailTriangles * 3);
  const detailFloater = takeU8(meta.detailTriangles);
  const rays = takeF64(meta.raysLen);
  const islands = takeI32(meta.islandsLen);
  const charts = takeI32(meta.chartsLen);
  const groups: RustBakePreparedGroup[] = meta.groups.map((g) => {
    const map = takeI32(g.mapLen);
    const solidMap = takeI32(g.solidMapLen);
    return { ...g, map, solidMap };
  });
  return {
    handle: BigInt(meta.handle),
    workUnits: meta.workUnits,
    bvhNodes: meta.bvhNodes,
    diagonal: meta.diagonal,
    eps: meta.eps,
    heightRange: meta.heightRange,
    positionBounds: meta.positionBounds,
    detailTriangles: meta.detailTriangles,
    hardEdgesCount: meta.hardEdgesCount,
    hardRadius: meta.hardRadius,
    hardSegments,
    baseTriGroup,
    baseAveraged,
    baseShading,
    baseFace,
    baseTagged,
    detailFaceNormals,
    detailFloater,
    rays,
    islands,
    charts,
    tiles: meta.tiles,
    ids: meta.ids,
    groups,
  };
}

export function rustBakePrepareFull(
  baseFxem: Uint8Array,
  detailFxem: Uint8Array,
  baseSurface: RustBakeSurfaceInput | undefined,
  detailSurface: RustBakeSurfaceInput,
  params: RustBakeFullParams,
  budgetLimit?: number,
): KernelResult<
  | { readonly ok: true; readonly value: RustBakePreparedSession }
  | { readonly ok: false; readonly error: RustFullOpError }
> {
  const bSurf = encodeSurface(baseSurface);
  const dSurf = encodeSurface(detailSurface);
  const pBytes = encodeParams(params);
  const w = new BinWriter(
    28 +
      baseFxem.byteLength +
      detailFxem.byteLength +
      bSurf.byteLength +
      dSurf.byteLength +
      pBytes.byteLength,
  );
  w.u32(clampBudget(budgetLimit));
  w.bytesWithU32Len(baseFxem);
  w.bytesWithU32Len(detailFxem);
  w.bytesWithU32Len(bSurf);
  w.bytesWithU32Len(dSurf);
  w.bytesWithU32Len(pBytes);

  const res = invokeModelingRpc('rpc.bake.prepare_full', w.finish());
  if (!res.ok) return res;
  if (res.value.status === 1) {
    return ok({ ok: false, error: parseJson<RustFullOpError>(res.value.bytes) });
  }
  return ok({ ok: true, value: decodePreparedSession(res.value.bytes) });
}

/** Prepare a full-contract bake session directly from retained `RustEditMesh` handles (zero FXEM roundtrip). */
export function rustBakePrepareMeshes(
  base: RustEditMesh,
  detail: RustEditMesh,
  config: RustBakePrepareMeshesConfig,
): KernelResult<
  | { readonly ok: true; readonly value: RustBakePreparedSession }
  | { readonly ok: false; readonly error: RustFullOpError }
> {
  const wRes = validateMeshPair(base, detail);
  if (!wRes.ok) return wRes;
  const cfgBytes = encodeBakeSurfacesAndParamsConfig(
    config.baseSurface,
    config.detailSurface,
    config.params,
    clampBudget(config.budgetLimit),
  );
  const w = new BinWriter(16 + cfgBytes.byteLength);
  w.u64(base.rawHandle);
  w.u64(detail.rawHandle);
  w.bytes(cfgBytes);

  const res = invokeModelingRpc('rpc.bake.prepare_meshes', w.finish(), wRes.value);
  if (!res.ok) return res;
  if (res.value.status === 1) {
    return ok({ ok: false, error: parseJson<RustFullOpError>(res.value.bytes) });
  }
  return ok({ ok: true, value: decodePreparedSession(res.value.bytes) });
}

export function rustBakeDisposeFull(handle: bigint): void {
  if (!hasActiveRuntime()) return;
  invokeModelingRpcRaw('rpc.bake.dispose_full', prependU64(handle));
}

export function rustBakeSetBaseTangentFull(handle: bigint, tangent: Float32Array): void {
  if (tangent.length === 0 || !hasActiveRuntime()) return;
  const w = new BinWriter(12 + tangent.byteLength);
  w.u64(handle);
  w.u32(tangent.length);
  w.f32Array(tangent);
  invokeModelingRpcRaw('rpc.bake.set_base_tangent_full', w.finish());
}

export interface RustBakeRowsResult {
  readonly rows: readonly number[];
  readonly sums: readonly Float64Array[];
  readonly weight: Float64Array;
  readonly island: Int32Array;
  readonly point: Float64Array;
  readonly normal: Float64Array;
  readonly hits: Float64Array;
  readonly counts: Float64Array;
  readonly findings: Float64Array;
  readonly stack: Float64Array;
  readonly occlusionGroups: Int32Array;
  readonly workUnits: number;
}

export function rustBakeRowsFull(
  handle: bigint,
  rows: readonly number[],
  options?: {
    readonly budgetLimit?: number;
    readonly analyticEnabled?: boolean;
    readonly analyticNeedRay?: boolean;
    readonly overrides?: readonly RustAnalyticOverride[];
    readonly wantOcclusionGroups?: boolean;
  },
): KernelResult<
  | { readonly ok: true; readonly value: RustBakeRowsResult }
  | { readonly ok: false; readonly error: RustFullOpError }
> {
  const rowsU32 = Uint32Array.from(rows);
  const ovBytes = encodeOverrides(options?.overrides);
  const w = new BinWriter(24 + rowsU32.byteLength + ovBytes.byteLength);
  w.u64(handle);
  w.u32(clampBudget(options?.budgetLimit));
  w.u8(options?.analyticEnabled ? 1 : 0);
  w.u8(options?.analyticNeedRay ? 1 : 0);
  w.u8(options?.wantOcclusionGroups ? 1 : 0);
  w.u32(rowsU32.length);
  w.u32Array(rowsU32);
  w.bytesWithU32Len(ovBytes);

  const res = invokeModelingRpc('rpc.bake.rows_full', w.finish());
  if (!res.ok) return res;
  if (res.value.status === 1) {
    return ok({ ok: false, error: parseJson<RustFullOpError>(res.value.bytes) });
  }

  type RowsMeta = {
    texels: number;
    mapCount: number;
    pointLen: number;
    normalLen: number;
    hitsLen: number;
    countsLen: number;
    findingsLen: number;
    occLen: number;
    stack: number[];
    workUnits: number;
  };
  const { meta, payload } = decodeJsonAndPayload<RowsMeta>(res.value.bytes);
  let off = 0;
  const takeF64 = (n: number): Float64Array => {
    const out = new Float64Array(n);
    if (n > 0) {
      const slice = payload.slice(off, off + n * 8);
      out.set(new Float64Array(slice.buffer));
      off += n * 8;
    }
    return out;
  };
  const takeI32 = (n: number): Int32Array => {
    const out = new Int32Array(n);
    if (n > 0) {
      const slice = payload.slice(off, off + n * 4);
      out.set(new Int32Array(slice.buffer));
      off += n * 4;
    }
    return out;
  };
  const sums: Float64Array[] = [];
  for (let m = 0; m < meta.mapCount; m++) sums.push(takeF64(meta.texels * 4));
  const weight = takeF64(meta.texels);
  const island = takeI32(meta.texels);
  const point = takeF64(meta.pointLen);
  const normal = takeF64(meta.normalLen);
  const hits = takeF64(meta.hitsLen);
  const counts = takeF64(meta.countsLen);
  const findings = takeF64(meta.findingsLen);
  const occlusionGroups = takeI32(meta.occLen);
  return ok({
    ok: true,
    value: {
      rows: [...rows],
      sums,
      weight,
      island,
      point,
      normal,
      hits,
      counts,
      findings,
      stack: Float64Array.from(meta.stack),
      occlusionGroups,
      workUnits: meta.workUnits,
    },
  });
}

export interface RustBakeGroupReportJson {
  readonly id: string;
  readonly offset: number;
  readonly maxRay: number;
  readonly branches: {
    readonly cage: number;
    readonly base: number;
    readonly extended: number;
    readonly flat: number;
  };
  readonly samples: number;
  readonly rayHits: number;
  readonly nearest: number;
  readonly clipped: number;
  readonly clipClusters: readonly unknown[];
  readonly missClusters: readonly unknown[];
  readonly stray: {
    readonly parts: number;
    readonly gap: number;
    readonly samples: number;
    readonly clusters: readonly unknown[];
  };
  readonly detailTriangles: number;
  readonly aoDistance: number;
  readonly thicknessDistance: number;
  readonly steepArea: number;
}

export interface RustBakeVerticesResult {
  readonly values: readonly Float32Array[];
  readonly covered: number;
  readonly curvatureRange: number;
  readonly workUnits: number;
  readonly groups: readonly RustBakeGroupReportJson[];
}

export function rustBakeVerticesFull(
  handle: bigint,
  budgetLimit?: number,
): KernelResult<
  | { readonly ok: true; readonly value: RustBakeVerticesResult }
  | { readonly ok: false; readonly error: RustFullOpError }
> {
  const w = new BinWriter(16);
  w.u64(handle);
  w.u32(clampBudget(budgetLimit));
  const res = invokeModelingRpc('rpc.bake.vertices_full', w.finish());
  if (!res.ok) return res;
  if (res.value.status === 1) {
    return ok({ ok: false, error: parseJson<RustFullOpError>(res.value.bytes) });
  }
  type Meta = {
    covered: number;
    curvatureRange: number;
    mapCount: number;
    floatsPerMap: number;
    workUnits: number;
    groups: RustBakeGroupReportJson[];
  };
  const { meta, payload } = decodeJsonAndPayload<Meta>(res.value.bytes);
  const values: Float32Array[] = [];
  const stride = meta.floatsPerMap * 4;
  for (let m = 0; m < meta.mapCount; m++) {
    const slice = payload.slice(m * stride, (m + 1) * stride);
    values.push(new Float32Array(slice.buffer));
  }
  return ok({
    ok: true,
    value: {
      values,
      covered: meta.covered,
      curvatureRange: meta.curvatureRange,
      workUnits: meta.workUnits,
      groups: meta.groups,
    },
  });
}

export interface RustBakeFinishTextureResult {
  readonly values: readonly Float32Array[];
  readonly covered: number;
  readonly curvatureRange: number;
  readonly bleed: readonly number[];
}

export function rustBakeFinishTextureFull(
  handle: bigint,
  input: {
    readonly heightRange: readonly [number, number];
    readonly positionBounds: {
      readonly min: readonly [number, number, number];
      readonly max: readonly [number, number, number];
    };
    readonly sums: readonly Float64Array[];
    readonly weight: Float64Array;
    readonly island: Int32Array;
    readonly point: Float64Array;
    readonly normal: Float64Array;
    readonly hits: Float64Array;
    readonly filtered?: readonly Float32Array[];
    readonly evalParams?: RustBakeFullParams;
  },
): KernelResult<
  | { readonly ok: true; readonly value: RustBakeFinishTextureResult }
  | { readonly ok: false; readonly error: RustFullOpError }
> {
  const evalBytes = input.evalParams === undefined ? EMPTY_BYTES : encodeParams(input.evalParams);
  const pw = new BinWriter();
  pw.f64(input.heightRange[0]);
  pw.f64(input.heightRange[1]);
  pw.f64(input.positionBounds.min[0]);
  pw.f64(input.positionBounds.min[1]);
  pw.f64(input.positionBounds.min[2]);
  pw.f64(input.positionBounds.max[0]);
  pw.f64(input.positionBounds.max[1]);
  pw.f64(input.positionBounds.max[2]);
  const texels = input.weight.length;
  const mapCount = input.filtered !== undefined ? input.filtered.length : input.sums.length;
  pw.u32(texels);
  pw.u32(mapCount);
  if (input.filtered !== undefined) {
    pw.u8(1);
    for (const f of input.filtered) pw.f32Array(f);
  } else {
    pw.u8(0);
    for (const s of input.sums) pw.f64Array(s);
  }
  pw.f64Array(input.weight);
  pw.i32Array(input.island);
  pw.u32(input.point.length);
  pw.f64Array(input.point);
  pw.u32(input.normal.length);
  pw.f64Array(input.normal);
  pw.u32(input.hits.length);
  pw.f64Array(input.hits);
  const payloadBytes = pw.finish();

  const w = new BinWriter(16 + evalBytes.byteLength + payloadBytes.byteLength);
  w.u64(handle);
  w.bytesWithU32Len(evalBytes);
  w.bytes(payloadBytes);

  const res = invokeModelingRpc('rpc.bake.finish_texture_full', w.finish());
  if (!res.ok) return res;
  if (res.value.status === 1) {
    return ok({ ok: false, error: parseJson<RustFullOpError>(res.value.bytes) });
  }
  type Meta = {
    covered: number;
    curvatureRange: number;
    bleed: number[];
    mapCount: number;
    floatsPerMap: number;
  };
  const { meta, payload } = decodeJsonAndPayload<Meta>(res.value.bytes);
  const values: Float32Array[] = [];
  const stride = meta.floatsPerMap * 4;
  for (let m = 0; m < meta.mapCount; m++) {
    const slice = payload.slice(m * stride, (m + 1) * stride);
    values.push(new Float32Array(slice.buffer));
  }
  return ok({
    ok: true,
    value: {
      values,
      covered: meta.covered,
      curvatureRange: meta.curvatureRange,
      bleed: meta.bleed,
    },
  });
}

export function rustBakeClusterFindingsFull(
  handle: bigint,
  counts: Float64Array,
  findings: Float64Array,
): KernelResult<readonly RustBakeGroupReportJson[]> {
  const w = new BinWriter(16 + counts.byteLength + findings.byteLength);
  w.u64(handle);
  w.u32(counts.length);
  w.f64Array(counts);
  w.u32(findings.length);
  w.f64Array(findings);

  const res = invokeModelingRpcRaw('rpc.bake.cluster_findings_full', w.finish());
  if (!res.ok) return res;
  return ok(parseJson<RustBakeGroupReportJson[]>(res.value));
}

export function rustBakeEncodeMapsFull(options: {
  readonly maps: readonly string[];
  readonly values: readonly (Float32Array | Float64Array)[];
  readonly weight: Float64Array;
  readonly heightRange: readonly [number, number];
  readonly positionBounds: {
    readonly min: readonly [number, number, number];
    readonly max: readonly [number, number, number];
  };
  readonly edgeWearRange: readonly [number, number];
  readonly edgeWearNoiseAmount: number;
  readonly cavityRange: readonly [number, number];
  readonly fallbackSlot: RustBakeResolvedSlot;
}): KernelResult<number> {
  const w = new BinWriter();
  w.u32(options.maps.length);
  for (const m of options.maps) w.u8(FULL_BAKE_MAP_CODES[m] ?? 255);
  w.u32(options.weight.length);
  w.f64(options.heightRange[0]);
  w.f64(options.heightRange[1]);
  w.f64(options.positionBounds.min[0]);
  w.f64(options.positionBounds.min[1]);
  w.f64(options.positionBounds.min[2]);
  w.f64(options.positionBounds.max[0]);
  w.f64(options.positionBounds.max[1]);
  w.f64(options.positionBounds.max[2]);
  w.f64(options.edgeWearRange[0]);
  w.f64(options.edgeWearRange[1]);
  w.f64(options.edgeWearNoiseAmount);
  w.f64(options.cavityRange[0]);
  w.f64(options.cavityRange[1]);
  writeSlot(w, options.fallbackSlot);
  w.f64Array(options.weight);
  for (const v of options.values) {
    const f32 = v instanceof Float32Array ? v : Float32Array.from(v);
    w.f32Array(f32);
  }
  const res = invokeModelingRpcRaw('rpc.bake.encode_maps_full', w.finish());
  if (!res.ok) return res;
  const { meta, payload } = decodeJsonAndPayload<{ curvatureRange: number }>(res.value);
  const stride = options.weight.length * 4 * 4;
  for (let m = 0; m < options.values.length; m++) {
    const slice = payload.slice(m * stride, (m + 1) * stride);
    const f32 = new Float32Array(slice.buffer);
    (options.values[m] as Float32Array | Float64Array).set(f32);
  }
  return ok(meta.curvatureRange);
}

export interface RustBakeProbeQuery {
  readonly p: readonly [number, number, number];
  readonly n: readonly [number, number, number];
  readonly cage: readonly [number, number, number];
  readonly group: number;
  readonly averaged: boolean;
}

export interface RustBakeProbeResult {
  readonly point: [number, number, number];
  readonly normal: [number, number, number];
  readonly height: number;
  readonly hit: boolean;
  readonly facet: [number, number, number] | undefined;
}

export function rustBakeProbeBatchFull(
  handle: bigint,
  queries: readonly RustBakeProbeQuery[],
  budgetLimit?: number,
): KernelResult<
  | {
      readonly ok: true;
      readonly value: {
        readonly results: readonly RustBakeProbeResult[];
        readonly workUnits: number;
      };
    }
  | { readonly ok: false; readonly error: RustFullOpError }
> {
  const w = new BinWriter(16 + queries.length * 80);
  w.u64(handle);
  w.u32(clampBudget(budgetLimit));
  w.u32(queries.length);
  for (const q of queries) {
    w.f64(q.p[0]);
    w.f64(q.p[1]);
    w.f64(q.p[2]);
    w.f64(q.n[0]);
    w.f64(q.n[1]);
    w.f64(q.n[2]);
    w.f64(q.cage[0]);
    w.f64(q.cage[1]);
    w.f64(q.cage[2]);
    w.u32(q.group);
    w.u8(q.averaged ? 1 : 0);
  }
  const res = invokeModelingRpc('rpc.bake.probe_batch_full', w.finish());
  if (!res.ok) return res;
  if (res.value.status === 1) {
    return ok({ ok: false, error: parseJson<RustFullOpError>(res.value.bytes) });
  }
  const { meta, payload } = decodeJsonAndPayload<{ count: number; workUnits: number }>(
    res.value.bytes,
  );
  const f64 = new Float64Array(payload.buffer, payload.byteOffset, meta.count * 12);
  const results: RustBakeProbeResult[] = [];
  for (let i = 0; i < meta.count; i++) {
    const o = i * 12;
    const hasFacet = f64[o + 8] !== 0;
    results.push({
      point: [f64[o] as number, f64[o + 1] as number, f64[o + 2] as number],
      normal: [f64[o + 3] as number, f64[o + 4] as number, f64[o + 5] as number],
      height: f64[o + 6] as number,
      hit: f64[o + 7] !== 0,
      facet: hasFacet
        ? [f64[o + 9] as number, f64[o + 10] as number, f64[o + 11] as number]
        : undefined,
    });
  }
  return ok({ ok: true, value: { results, workUnits: meta.workUnits } });
}

export function rustBakeStackSampleFull(
  handle: bigint,
  p: readonly [number, number, number],
  n: readonly [number, number, number],
  cage: readonly [number, number, number],
  frameTan: readonly [number, number, number],
  frameW: number,
  group: number,
  averaged: boolean,
): KernelResult<{ readonly normal: [number, number, number]; readonly height: number }> {
  const w = new BinWriter(128);
  w.u64(handle);
  w.f64(p[0]);
  w.f64(p[1]);
  w.f64(p[2]);
  w.f64(n[0]);
  w.f64(n[1]);
  w.f64(n[2]);
  w.f64(cage[0]);
  w.f64(cage[1]);
  w.f64(cage[2]);
  w.f64(frameTan[0]);
  w.f64(frameTan[1]);
  w.f64(frameTan[2]);
  w.f64(frameW);
  w.f64(group);
  w.f64(averaged ? 1 : 0);

  const res = invokeModelingRpcRaw('rpc.bake.stack_sample_full', w.finish());
  if (!res.ok) return res;
  const dv = new DataView(res.value.buffer, res.value.byteOffset, res.value.byteLength);
  return ok({
    normal: [dv.getFloat64(0, true), dv.getFloat64(8, true), dv.getFloat64(16, true)],
    height: dv.getFloat64(24, true),
  });
}

export interface RustAnalyticSubsample {
  readonly tri: number;
  readonly group: number;
  readonly texel: number;
  readonly subS: number;
  readonly averaged: boolean;
  readonly w: [number, number, number];
  readonly pos: [number, number, number];
  readonly nrm: [number, number, number];
  readonly ray: [number, number, number];
}

export function rustBakeRasterAnalyticFull(
  handle: bigint,
  rows: readonly number[],
  activeGroups: Uint8Array,
): KernelResult<readonly RustAnalyticSubsample[]> {
  const rowsU32 = Uint32Array.from(rows);
  const w = new BinWriter(16 + rowsU32.byteLength + activeGroups.byteLength);
  w.u64(handle);
  w.u32(rowsU32.length);
  w.u32Array(rowsU32);
  w.u32(activeGroups.byteLength);
  w.bytes(activeGroups);

  const res = invokeModelingRpcRaw('rpc.bake.raster_analytic_full', w.finish());
  if (!res.ok) return res;
  const { meta, payload } = decodeJsonAndPayload<{ count: number }>(res.value);
  const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const stride = 16 + 12 * 8;
  const list: RustAnalyticSubsample[] = [];
  for (let i = 0; i < meta.count; i++) {
    const o = i * stride;
    list.push({
      tri: dv.getUint32(o, true),
      group: dv.getInt32(o + 4, true),
      texel: dv.getUint32(o + 8, true),
      subS: dv.getUint8(o + 12),
      averaged: dv.getUint8(o + 13) !== 0,
      w: [dv.getFloat64(o + 16, true), dv.getFloat64(o + 24, true), dv.getFloat64(o + 32, true)],
      pos: [dv.getFloat64(o + 40, true), dv.getFloat64(o + 48, true), dv.getFloat64(o + 56, true)],
      nrm: [dv.getFloat64(o + 64, true), dv.getFloat64(o + 72, true), dv.getFloat64(o + 80, true)],
      ray: [dv.getFloat64(o + 88, true), dv.getFloat64(o + 96, true), dv.getFloat64(o + 104, true)],
    });
  }
  return ok(list);
}

export interface RustBakeCorrespondFullResult {
  readonly covered: number;
  readonly count: number;
  readonly workUnits: number;
  readonly stack: readonly number[];
  readonly counts: readonly number[];
  readonly groups: readonly RustBakeGroupReportJson[];
}

export function rustBakeCorrespondFull(
  handle: bigint,
  options?: {
    readonly budgetLimit?: number;
    readonly analyticEnabled?: boolean;
    readonly analyticNeedRay?: boolean;
    readonly overrides?: readonly RustAnalyticOverride[];
  },
): KernelResult<
  | { readonly ok: true; readonly value: RustBakeCorrespondFullResult }
  | { readonly ok: false; readonly error: RustFullOpError }
> {
  const ovBytes = encodeOverrides(options?.overrides);
  const w = new BinWriter(16 + ovBytes.byteLength);
  w.u64(handle);
  w.u32(clampBudget(options?.budgetLimit));
  w.u8(options?.analyticEnabled ? 1 : 0);
  w.u8(options?.analyticNeedRay ? 1 : 0);
  w.bytes(ovBytes);

  const res = invokeModelingRpc('rpc.bake.correspond_full', w.finish());
  if (!res.ok) return res;
  if (res.value.status === 1) {
    return ok({ ok: false, error: parseJson<RustFullOpError>(res.value.bytes) });
  }
  return ok({ ok: true, value: parseJson<RustBakeCorrespondFullResult>(res.value.bytes) });
}

export interface RustBakeEvalFullResult {
  readonly values: readonly Float32Array[];
  readonly covered: number;
  readonly curvatureRange: number;
  readonly bleed: readonly number[];
  readonly workUnits: number;
  readonly heightRange: readonly [number, number];
  readonly positionBounds: {
    readonly min: readonly [number, number, number];
    readonly max: readonly [number, number, number];
  };
  readonly stack: readonly number[];
  readonly counts: readonly number[];
  readonly groups: readonly RustBakeGroupReportJson[];
}

export function rustBakeEvalFull(
  handle: bigint,
  evalParams: RustBakeFullParams,
  budgetLimit?: number,
): KernelResult<
  | { readonly ok: true; readonly value: RustBakeEvalFullResult }
  | { readonly ok: false; readonly error: RustFullOpError }
> {
  const pBytes = encodeParams(evalParams);
  const w = new BinWriter(16 + pBytes.byteLength);
  w.u64(handle);
  w.u32(clampBudget(budgetLimit));
  w.bytes(pBytes);

  const res = invokeModelingRpc('rpc.bake.eval_full', w.finish());
  if (!res.ok) return res;
  if (res.value.status === 1) {
    return ok({ ok: false, error: parseJson<RustFullOpError>(res.value.bytes) });
  }
  type Meta = Omit<RustBakeEvalFullResult, 'values'> & { mapCount: number; floatsPerMap: number };
  const { meta, payload } = decodeJsonAndPayload<Meta>(res.value.bytes);
  const values: Float32Array[] = [];
  const stride = meta.floatsPerMap * 4;
  for (let m = 0; m < meta.mapCount; m++) {
    const slice = payload.slice(m * stride, (m + 1) * stride);
    values.push(new Float32Array(slice.buffer));
  }
  return ok({ ok: true, value: { ...meta, values } });
}

export interface RustBakeRunFullResult {
  readonly values: readonly Float32Array[];
  readonly covered: number;
  readonly curvatureRange: number;
  readonly bleed: readonly number[];
  readonly workUnits: number;
  readonly bvhNodes: number;
  readonly detailTriangles: number;
  readonly baseTriangles: number;
  readonly hardEdges: number;
  readonly heightRange: readonly [number, number];
  readonly positionBounds: {
    readonly min: readonly [number, number, number];
    readonly max: readonly [number, number, number];
  };
  readonly stack: readonly number[];
  readonly groups: readonly RustBakeGroupReportJson[];
}

export function rustBakeRunFull(
  baseFxem: Uint8Array,
  detailFxem: Uint8Array,
  baseSurface: RustBakeSurfaceInput | undefined,
  detailSurface: RustBakeSurfaceInput,
  params: RustBakeFullParams,
  budgetLimit?: number,
): KernelResult<
  | { readonly ok: true; readonly value: RustBakeRunFullResult }
  | { readonly ok: false; readonly error: RustFullOpError }
> {
  const bSurf = encodeSurface(baseSurface);
  const dSurf = encodeSurface(detailSurface);
  const pBytes = encodeParams(params);
  const w = new BinWriter(
    28 +
      baseFxem.byteLength +
      detailFxem.byteLength +
      bSurf.byteLength +
      dSurf.byteLength +
      pBytes.byteLength,
  );
  w.u32(clampBudget(budgetLimit));
  w.bytesWithU32Len(baseFxem);
  w.bytesWithU32Len(detailFxem);
  w.bytesWithU32Len(bSurf);
  w.bytesWithU32Len(dSurf);
  w.bytesWithU32Len(pBytes);

  const res = invokeModelingRpc('rpc.bake.run_full', w.finish());
  if (!res.ok) return res;
  if (res.value.status === 1) {
    return ok({ ok: false, error: parseJson<RustFullOpError>(res.value.bytes) });
  }
  type Meta = Omit<RustBakeRunFullResult, 'values'> & { mapCount: number; floatsPerMap: number };
  const { meta, payload } = decodeJsonAndPayload<Meta>(res.value.bytes);
  const values: Float32Array[] = [];
  const stride = meta.floatsPerMap * 4;
  for (let m = 0; m < meta.mapCount; m++) {
    const slice = payload.slice(m * stride, (m + 1) * stride);
    values.push(new Float32Array(slice.buffer));
  }
  return ok({ ok: true, value: { ...meta, values } });
}

// A session handle is only meaningful in the runtime that issued it: handles are counted per
// WASM instance, so after re-initialization the same number names a different session.
const bakeSessionRegistry =
  typeof FinalizationRegistry !== 'undefined'
    ? new FinalizationRegistry<{ wasm: ModelingKernelWasmExports | undefined; handle: bigint }>(
        (entry) => {
          if (entry.wasm === undefined) rustBakeDisposeFull(entry.handle);
          else invokeModelingRpcRaw('rpc.bake.dispose_full', prependU64(entry.handle), entry.wasm);
        },
      )
    : undefined;

/** Register a bake session handle for GC cleanup if callers forget to call dispose(). */
export function registerBakeSessionFinalizer(token: object, handle: bigint): void {
  const native = getNativeModelingExtensionRegistry()?.has(MODELING_EXTENSION_NAME) === true;
  const wasm = native ? undefined : getModelingKernelWasm();
  bakeSessionRegistry?.register(token, { wasm, handle }, token);
}

/** Unregister a bake session handle once explicitly disposed. */
export function unregisterBakeSessionFinalizer(token: object): void {
  bakeSessionRegistry?.unregister(token);
}

export interface RustBakeGpuRasterStack {
  readonly samples: number;
  readonly conflicts: number;
  readonly maxAngle: number;
  readonly maxHeight: number;
  readonly face: number;
}

export interface RustBakeGpuRasterHandedness {
  readonly samples: number;
  readonly face: number;
}

export interface RustBakeRasterActiveResult {
  readonly activeCount: number;
  readonly activeWords: Uint32Array;
  readonly weight: Float32Array;
  readonly island: Int32Array;
  readonly stack: RustBakeGpuRasterStack;
  readonly handedness: RustBakeGpuRasterHandedness;
}

export function rustBakeRasterActiveFull(
  handle: bigint,
): KernelResult<
  | { readonly ok: true; readonly value: RustBakeRasterActiveResult }
  | { readonly ok: false; readonly error: RustFullOpError }
> {
  const res = invokeModelingRpc('rpc.bake.raster_active_full', prependU64(handle));
  if (!res.ok) return res;
  if (res.value.status === 1) {
    return ok({ ok: false, error: parseJson<RustFullOpError>(res.value.bytes) });
  }
  const raw = res.value.bytes;
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const jsonLen = dv.getUint32(0, true);
  type Meta = {
    activeCount: number;
    texels: number;
    stack: RustBakeGpuRasterStack;
    handedness: RustBakeGpuRasterHandedness;
  };
  const meta = JSON.parse(textDecoder.decode(raw.subarray(4, 4 + jsonLen)), reviveNumber) as Meta;
  let off = (4 + jsonLen + 3) & ~3;
  const activeWordCount = meta.activeCount * 20;
  const activeSlice = raw.slice(off, off + activeWordCount * 4);
  const activeWords = new Uint32Array(activeSlice.buffer, 0, activeWordCount);
  off += activeWordCount * 4;
  const weightSlice = raw.slice(off, off + meta.texels * 4);
  const weight = new Float32Array(weightSlice.buffer, 0, meta.texels);
  off += meta.texels * 4;
  const islandSlice = raw.slice(off, off + meta.texels * 4);
  const island = new Int32Array(islandSlice.buffer, 0, meta.texels);
  return ok({
    ok: true,
    value: {
      activeCount: meta.activeCount,
      activeWords,
      weight,
      island,
      stack: meta.stack,
      handedness: meta.handedness,
    },
  });
}

export interface RustBakeBaseRaySampleInput {
  readonly tri: number;
  readonly u: number;
  readonly v: number;
}

export interface RustBakeBaseSurfaceSample {
  readonly group: number;
  readonly averaged: boolean;
  readonly pos: [number, number, number];
  readonly nrm: [number, number, number];
  readonly tan: [number, number, number];
  readonly hand: number;
  readonly ray: [number, number, number];
  readonly faceNormal: [number, number, number];
}

export function rustBakeBaseRaysFull(
  handle: bigint,
  samples: readonly RustBakeBaseRaySampleInput[],
): KernelResult<
  | { readonly ok: true; readonly value: readonly RustBakeBaseSurfaceSample[] }
  | { readonly ok: false; readonly error: RustFullOpError }
> {
  const byteLen = samples.length * 24;
  const payload = new Uint8Array(12 + byteLen);
  const inDv = new DataView(payload.buffer);
  inDv.setBigUint64(0, handle, true);
  inDv.setUint32(8, samples.length >>> 0, true);
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i] as RustBakeBaseRaySampleInput;
    const o = 12 + i * 24;
    inDv.setUint32(o, s.tri >>> 0, true);
    inDv.setUint32(o + 4, 0, true);
    inDv.setFloat64(o + 8, s.u, true);
    inDv.setFloat64(o + 16, s.v, true);
  }
  const res = invokeModelingRpc('rpc.bake.base_rays_full', payload);
  if (!res.ok) return res;
  if (res.value.status === 1) {
    return ok({ ok: false, error: parseJson<RustFullOpError>(res.value.bytes) });
  }
  const raw = res.value.bytes;
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const stride = 136;
  const count = Math.floor(raw.byteLength / stride);
  const out: RustBakeBaseSurfaceSample[] = [];
  for (let i = 0; i < count; i++) {
    const o = i * stride;
    out.push({
      group: dv.getInt32(o, true),
      averaged: dv.getUint32(o + 4, true) !== 0,
      pos: [dv.getFloat64(o + 8, true), dv.getFloat64(o + 16, true), dv.getFloat64(o + 24, true)],
      nrm: [dv.getFloat64(o + 32, true), dv.getFloat64(o + 40, true), dv.getFloat64(o + 48, true)],
      tan: [dv.getFloat64(o + 56, true), dv.getFloat64(o + 64, true), dv.getFloat64(o + 72, true)],
      hand: dv.getFloat64(o + 80, true),
      ray: [dv.getFloat64(o + 88, true), dv.getFloat64(o + 96, true), dv.getFloat64(o + 104, true)],
      faceNormal: [
        dv.getFloat64(o + 112, true),
        dv.getFloat64(o + 120, true),
        dv.getFloat64(o + 128, true),
      ],
    });
  }
  return ok({ ok: true, value: out });
}

export interface RustBakeSolidOcclusionBvh {
  readonly nodes: Uint32Array;
  readonly triangles: Float32Array;
  readonly roots: Int32Array;
}

export function rustBakeSolidOcclusionBvhFull(
  handle: bigint,
): KernelResult<
  | { readonly ok: true; readonly value: RustBakeSolidOcclusionBvh }
  | { readonly ok: false; readonly error: RustFullOpError }
> {
  const res = invokeModelingRpc('rpc.bake.solid_occlusion_bvh_full', prependU64(handle));
  if (!res.ok) return res;
  if (res.value.status === 1) {
    return ok({ ok: false, error: parseJson<RustFullOpError>(res.value.bytes) });
  }
  const raw = res.value.bytes;
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const nodeWords = dv.getUint32(0, true);
  const triFloats = dv.getUint32(4, true);
  const rootCount = dv.getUint32(8, true);
  let off = 12;
  const nodeSlice = raw.slice(off, off + nodeWords * 4);
  const nodes = new Uint32Array(nodeSlice.buffer, 0, nodeWords);
  off += nodeWords * 4;
  const triSlice = raw.slice(off, off + triFloats * 4);
  const triangles = new Float32Array(triSlice.buffer, 0, triFloats);
  off += triFloats * 4;
  const rootSlice = raw.slice(off, off + rootCount * 4);
  const roots = new Int32Array(rootSlice.buffer, 0, rootCount);
  return ok({ ok: true, value: { nodes, triangles, roots } });
}

// ---- Analytic NURBS Baking (Phase 4) ----

export type RustAnalyticMap = 'height' | 'normal' | 'position';

export type RustAnalyticFallback =
  | 'no-patches'
  | 'detail-not-patches'
  | 'tiled-detail'
  | 'detail-moved'
  | 'mismatch';

export type RustAnalyticVerifyMode = 'off' | 'sample' | 'all';

export type RustAnalyticChannelName =
  | 'uv0'
  | 'uv1'
  | 'uv2'
  | 'uv3'
  | 'uv4'
  | 'uv5'
  | 'uv6'
  | 'uv7'
  | 'color'
  | 'domain';

export interface RustAnalyticPatchInput {
  readonly name: string;
  readonly surface: RustNurbsSurface;
  readonly chord: number;
  readonly angle: number;
}

export interface RustBakeAnalyticAttachInput {
  readonly detailFxem: Uint8Array;
  readonly domain: RustAnalyticChannelName;
  readonly detailDomain: RustAnalyticChannelName;
  readonly patches: readonly RustAnalyticPatchInput[];
  readonly heightBits: number;
  readonly verify: RustAnalyticVerifyMode;
  readonly budgetLimit?: number;
}

export interface RustBakeAnalyticAttachMeshConfig {
  readonly domain: RustAnalyticChannelName;
  readonly detailDomain: RustAnalyticChannelName;
  readonly patches: readonly RustAnalyticPatchInput[];
  readonly heightBits: number;
  readonly verify: RustAnalyticVerifyMode;
  readonly budgetLimit?: number;
}

export interface RustAnalyticSteps {
  readonly height: number;
  readonly position: number;
  readonly normal: number;
}

export interface RustAnalyticLimits {
  readonly position: number;
  readonly normal: number;
  readonly height: number;
}

export interface RustAnalyticMapReport {
  readonly map: RustAnalyticMap;
  readonly verified: number;
  readonly max: number;
  readonly p99: number;
  readonly tolerance: number;
}

export interface RustAnalyticGroupInfo {
  readonly id: string;
  readonly patches: readonly string[];
  readonly analytic: boolean;
  readonly reason?: RustAnalyticFallback;
  readonly verified: number;
  readonly guarded: number;
}

export interface RustAnalyticMismatch {
  readonly group: string;
  readonly patch: string;
  readonly map: RustAnalyticMap;
  readonly worst: number;
  readonly tolerance: number;
  readonly count: number;
}

export interface RustBakeAnalyticAttachResult {
  readonly verify: RustAnalyticVerifyMode;
  readonly kinds: readonly RustAnalyticMap[];
  readonly needRay: boolean;
  readonly workUnits: number;
  readonly active: readonly number[];
  readonly turn: readonly number[];
  readonly steps: RustAnalyticSteps;
  readonly tolerance: RustAnalyticLimits;
  readonly maps: readonly RustAnalyticMapReport[];
  readonly groups: readonly RustAnalyticGroupInfo[];
  readonly mismatches: readonly RustAnalyticMismatch[];
}

export type RustBakeAnalyticSolveInput =
  | { readonly kind: 'rows'; readonly rows: readonly number[] }
  | { readonly kind: 'samples'; readonly samples: readonly RustAnalyticSubsample[] };

const ANALYTIC_VERIFY_CODES: Readonly<Record<RustAnalyticVerifyMode, number>> = {
  off: 0,
  sample: 1,
  all: 2,
};

const ANALYTIC_CHANNEL_CODES: Readonly<Record<RustAnalyticChannelName, number>> = {
  uv0: 0,
  uv1: 1,
  uv2: 2,
  uv3: 3,
  uv4: 4,
  uv5: 5,
  uv6: 6,
  uv7: 7,
  color: 8,
  domain: 9,
};

function writeAnalyticNurbsSurface(w: BinWriter, surface: RustNurbsSurface): void {
  const nu = surface.points.length;
  const nv = nu > 0 ? (surface.points[0]?.length ?? 0) : 0;
  w.u32(surface.degreeU);
  w.u32(surface.degreeV);
  w.u32(nu);
  w.u32(nv);
  w.u32(surface.knotsU.length);
  w.u32(surface.knotsV.length);
  w.u8(surface.weights !== undefined ? 1 : 0);
  for (const row of surface.points) {
    for (const pt of row) {
      w.f64(pt[0]);
      w.f64(pt[1]);
      w.f64(pt[2]);
    }
  }
  if (surface.weights !== undefined) {
    for (const row of surface.weights) {
      for (const wt of row) w.f64(wt);
    }
  }
  for (const k of surface.knotsU) w.f64(k);
  for (const k of surface.knotsV) w.f64(k);
}

function writeAnalyticAttachHeader(w: BinWriter, config: RustBakeAnalyticAttachMeshConfig): void {
  w.u8(ANALYTIC_VERIFY_CODES[config.verify] ?? 255);
  w.u8(ANALYTIC_CHANNEL_CODES[config.domain] ?? 255);
  w.u8(ANALYTIC_CHANNEL_CODES[config.detailDomain] ?? 255);
  w.u8(0);
  w.u32(config.heightBits);
  w.u32(clampBudget(config.budgetLimit));
}

function writeAnalyticPatches(w: BinWriter, patches: readonly RustAnalyticPatchInput[]): void {
  w.u32(patches.length);
  for (const patch of patches) {
    w.str(patch.name);
    w.f64(patch.chord);
    w.f64(patch.angle);
    writeAnalyticNurbsSurface(w, patch.surface);
  }
}

function encodeAnalyticAttachPayload(input: RustBakeAnalyticAttachInput): Uint8Array {
  const w = new BinWriter();
  writeAnalyticAttachHeader(w, input);
  w.u32(input.detailFxem.byteLength);
  w.bytes(input.detailFxem);
  writeAnalyticPatches(w, input.patches);
  return w.finish();
}

function encodeAnalyticAttachMeshConfig(config: RustBakeAnalyticAttachMeshConfig): Uint8Array {
  const w = new BinWriter();
  writeAnalyticAttachHeader(w, config);
  writeAnalyticPatches(w, config.patches);
  return w.finish();
}

function encodeAnalyticSolvePayload(input: RustBakeAnalyticSolveInput): Uint8Array {
  const w = new BinWriter();
  if (input.kind === 'rows') {
    w.u8(0);
    w.u32(input.rows.length);
    for (const row of input.rows) w.u32(row);
    return w.finish();
  }
  w.u8(1);
  w.u32(input.samples.length);
  for (const s of input.samples) {
    w.u32(s.tri);
    w.i32(s.group);
    w.u32(s.texel);
    w.u8(s.subS);
    w.u8(s.averaged ? 1 : 0);
    w.u8(0);
    w.u8(0);
    w.f64(s.w[0]);
    w.f64(s.w[1]);
    w.f64(s.w[2]);
    w.f64(s.pos[0]);
    w.f64(s.pos[1]);
    w.f64(s.pos[2]);
    w.f64(s.nrm[0]);
    w.f64(s.nrm[1]);
    w.f64(s.nrm[2]);
    w.f64(s.ray[0]);
    w.f64(s.ray[1]);
    w.f64(s.ray[2]);
  }
  return w.finish();
}

function decodeAnalyticOverridesPayload(
  count: number,
  payload: Uint8Array,
): readonly RustAnalyticOverride[] {
  const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const out: RustAnalyticOverride[] = [];
  for (let i = 0; i < count; i++) {
    const o = i * 64;
    out.push({
      texel: dv.getUint32(o, true),
      subS: dv.getUint8(o + 4),
      point: [dv.getFloat64(o + 8, true), dv.getFloat64(o + 16, true), dv.getFloat64(o + 24, true)],
      normal: [
        dv.getFloat64(o + 32, true),
        dv.getFloat64(o + 40, true),
        dv.getFloat64(o + 48, true),
      ],
      height: dv.getFloat64(o + 56, true),
    });
  }
  return out;
}

export function rustBakeAnalyticAttachFull(
  handle: bigint,
  input: RustBakeAnalyticAttachInput,
): KernelResult<
  | { readonly ok: true; readonly value: RustBakeAnalyticAttachResult }
  | { readonly ok: false; readonly error: RustFullOpError }
> {
  const bytes = encodeAnalyticAttachPayload(input);
  const res = invokeModelingRpc('rpc.bake.analytic_attach', prependU64(handle, bytes));
  if (!res.ok) return res;
  if (res.value.status === 1) {
    return ok({ ok: false, error: parseJson<RustFullOpError>(res.value.bytes) });
  }
  return ok({ ok: true, value: parseJson<RustBakeAnalyticAttachResult>(res.value.bytes) });
}

/** Attach analytic NURBS patches directly using a retained detail `RustEditMesh` handle (zero FXEM roundtrip). */
export function rustBakeAnalyticAttachMesh(
  session: bigint,
  detail: RustEditMesh,
  config: RustBakeAnalyticAttachMeshConfig,
): KernelResult<
  | { readonly ok: true; readonly value: RustBakeAnalyticAttachResult }
  | { readonly ok: false; readonly error: RustFullOpError }
> {
  if (detail.isDisposed) {
    return err(new KernelError('kernel-invalid-handle', 'handle', 'EditMesh has been disposed'));
  }
  const bytes = encodeAnalyticAttachMeshConfig(config);
  const w = new BinWriter(16 + bytes.byteLength);
  w.u64(session);
  w.u64(detail.rawHandle);
  w.bytes(bytes);

  const res = invokeModelingRpc('rpc.bake.analytic_attach_mesh', w.finish(), detail.wasm);
  if (!res.ok) return res;
  if (res.value.status === 1) {
    return ok({ ok: false, error: parseJson<RustFullOpError>(res.value.bytes) });
  }
  return ok({ ok: true, value: parseJson<RustBakeAnalyticAttachResult>(res.value.bytes) });
}

export function rustBakeAnalyticSolveSamplesFull(
  handle: bigint,
  input: RustBakeAnalyticSolveInput,
): KernelResult<
  | { readonly ok: true; readonly value: readonly RustAnalyticOverride[] }
  | { readonly ok: false; readonly error: RustFullOpError }
> {
  const bytes = encodeAnalyticSolvePayload(input);
  const res = invokeModelingRpc('rpc.bake.analytic_solve_samples', prependU64(handle, bytes));
  if (!res.ok) return res;
  if (res.value.status === 1) {
    return ok({ ok: false, error: parseJson<RustFullOpError>(res.value.bytes) });
  }
  const { meta, payload } = decodeJsonAndPayload<{ count: number }>(res.value.bytes);
  return ok({ ok: true, value: decodeAnalyticOverridesPayload(meta.count, payload) });
}
