import {
  deriveVertexLayoutProjection,
  unpackInterleavedVertexAttributes,
} from '@forgeax/engine-geometry';
import { err, ok, type Result } from '@forgeax/engine-types';
import {
  type RustAnalyticOverride,
  type RustBakeAnalyticAttachResult,
  type RustBakeFullParams,
  type RustBakeGroupReportJson,
  type RustBakePreparedSession,
  type RustBakeResolvedSlot,
  type RustBakeSurfaceInput,
  type RustFullOpError,
  registerBakeSessionFinalizer,
  rustBakeAnalyticAttachFull,
  rustBakeAnalyticAttachMesh,
  rustBakeAnalyticSolveSamplesFull,
  rustBakeCagePlanFull,
  rustBakeCagePlanMeshes,
  rustBakeClusterFindingsFull,
  rustBakeDisposeFull,
  rustBakeEncodeMapsFull,
  rustBakeFinishTextureFull,
  rustBakePrepareFull,
  rustBakePrepareMeshes,
  rustBakeRowsFull,
  rustBakeRunFull,
  rustBakeSetBaseTangentFull,
  rustBakeStackSampleFull,
  rustBakeVerticesFull,
  unregisterBakeSessionFinalizer,
} from '@forgeax/modeling-kernel';
import { maxOf, minOf } from '../arrays';
import { fromBase64 } from '../base64';
import { cos, sin } from '../dmath';
import { type ModelingError, type ModelingErrorCode, modelingError } from '../errors';
import { exportMesh, type NormalMode } from '../finish';
import { decodeSnapshot, encodeSnapshot } from '../fxem';
import { length, newell, sub, type Tuple3 } from '../geom';
import { EditMesh, NONE } from '../mesh';
import {
  adoptRustMesh,
  kernelErrorToModelingError,
  type RustEditMeshStore,
} from '../mesh-store-rust';
import { canExportInRust, rustStoreExportMesh } from '../rust-mesh-export';
import { decodeSrgb } from '../texture';
import type { BaseTriangles } from './bake-cage';
import { TS_BACKEND_IDENTITY } from './boolean-ts';
import type {
  BackendOutput,
  BakeAnalyticReport,
  BakeBounds,
  BakeCage,
  BakeDirection,
  BakeGroupReport,
  BakeHandedness,
  BakeJobNormals,
  BakeJobParams,
  BakeMapKind,
  BakeSlot,
  BakeStack,
  BranchCounts,
  ComputeBackend,
  ComputeJobKind,
  ComputeJobRequest,
  WorkMeter,
} from './job';

export const BAKE_MAP_KINDS: readonly BakeMapKind[] = [
  'normal',
  'normalObject',
  'ao',
  'curvature',
  'cavity',
  'edgeWear',
  'height',
  'position',
  'thickness',
  'opacity',
  'ormh',
  'materialId',
  'baseColor',
  'emissive',
  'resample',
];
const CURVATURE_MAPS: readonly BakeMapKind[] = ['curvature', 'cavity', 'edgeWear'];
/** Texels per side of a bake tile. */
export const BAKE_TILE = 32;
export const GROUP_COUNTERS = 11;
export const STACK_HEIGHT = 0.02;
export const STACK_ANGLE = 5;

/** Material-id colors in slot order (linear RGB), cycled past the end. */
export const MATERIAL_ID_PALETTE: readonly (readonly [number, number, number])[] = [
  [0.9, 0.12, 0.1],
  [0.1, 0.65, 0.15],
  [0.12, 0.25, 0.9],
  [0.95, 0.8, 0.1],
  [0.75, 0.15, 0.8],
  [0.1, 0.8, 0.8],
  [0.95, 0.45, 0.1],
  [0.5, 0.5, 0.5],
];

/** An exported triangle surface: the exact vertex data the Renderer receives. */
export interface BakeSurface {
  readonly position: Float32Array;
  readonly normal: Float32Array;
  /** computeTangentVec4 output: xyz and handedness w per vertex. */
  readonly tangent: Float32Array;
  readonly uv: Float32Array;
  readonly indices: Uint32Array;
  /** Render vertex -> FXEM half-edge. */
  readonly vertexCorner: Int32Array;
  /** Render triangle -> material slot index (in `slots`). */
  readonly triangleSlot: Int32Array;
  /** Render triangle -> FXEM face. */
  readonly triangleFace: Int32Array;
  readonly slots: readonly string[];
}

export function bakeSurface(
  mesh: EditMesh,
  normals: NormalMode | BakeJobNormals,
): Result<BakeSurface, ModelingError> {
  let mode: NormalMode;
  if (normals.mode !== 'transfer') {
    mode = normals;
  } else if (typeof normals.from !== 'string') {
    mode = { ...normals, from: normals.from };
  } else {
    const from = fromBase64(normals.from);
    if (from === undefined) {
      return err(
        modelingError(
          'model-invalid-argument',
          'a transfer source in job params is base64 FXEM',
          {},
        ),
      );
    }
    mode = { ...normals, from };
  }
  const exported = exportMesh(mesh, { normals: mode });
  if (!exported.ok) return exported;
  const asset = exported.value.mesh;
  const attributes = unpackInterleavedVertexAttributes(
    asset.vertices,
    deriveVertexLayoutProjection(asset.attributes),
  ) as Record<string, Float32Array> | undefined;
  if (
    attributes?.position === undefined ||
    attributes.normal === undefined ||
    attributes.tangent === undefined ||
    attributes.uv === undefined ||
    asset.indices === undefined
  ) {
    return err(
      modelingError(
        'model-degenerate',
        'the exported mesh carries position, normal, tangent, uv',
        {},
      ),
    );
  }
  const slots = exported.value.report.materialSlots;
  const slotIndex = new Map(slots.map((name, i) => [name, i]));
  const triangleSlot = Int32Array.from(exported.value.sidecar.triangleFace, (f) => {
    const name = mesh.materialNames[mesh.fMaterial[f] as number] as string;
    return slotIndex.get(name) as number;
  });
  return ok({
    position: attributes.position,
    normal: attributes.normal,
    tangent: attributes.tangent,
    uv: attributes.uv,
    indices: Uint32Array.from(asset.indices),
    vertexCorner: exported.value.sidecar.vertexCorner,
    triangleSlot,
    triangleFace: Int32Array.from(exported.value.sidecar.triangleFace),
    slots,
  });
}

function ensureUv(mesh: EditMesh): boolean {
  const complete = mesh
    .faces()
    .every((f) => mesh.faceHalves(f).every((h) => mesh.corner('uv0', h) !== undefined));
  if (complete) return false;
  for (const f of mesh.faces()) {
    const halves = mesh.faceHalves(f);
    const n = newell(halves.map((h) => mesh.position(mesh.hVert[h] as number)));
    const a = n.map(Math.abs) as Tuple3;
    const [i, j] = a[0] >= a[1] && a[0] >= a[2] ? [1, 2] : a[1] >= a[2] ? [2, 0] : [0, 1];
    for (const h of halves) {
      const p = mesh.position(mesh.hVert[h] as number);
      mesh.setCorner('uv0', h, [p[i] as number, p[j] as number]);
    }
  }
  return true;
}

/** A `BakeSlot` with every field filled in: base color linear, emission over the map's scale. */
export interface ResolvedSlot {
  readonly baseColor: readonly number[];
  readonly roughness: number;
  readonly metallic: number;
  readonly emissive: readonly number[];
}

const slotEntry = (slots: Readonly<Record<string, BakeSlot>>, name: string) =>
  Object.hasOwn(slots, name) ? slots[name] : undefined;

/** The ID mask is authored independently of appearance; legacy slots retain their palette. */
export function resolveMaterialId(
  slots: Readonly<Record<string, BakeSlot>>,
  name: string,
  index: number,
): readonly [number, number, number] {
  return (
    slotEntry(slots, name)?.materialId ??
    slotEntry(slots, '*')?.materialId ??
    (MATERIAL_ID_PALETTE[index % MATERIAL_ID_PALETTE.length] as readonly [number, number, number])
  );
}

/** Shared by correspondence bakes and analytic trim fields. */
export function materialIdError(
  slots: Readonly<Record<string, BakeSlot>>,
): ModelingError | undefined {
  for (const [slot, surface] of Object.entries(slots)) {
    const color = surface?.materialId;
    if (
      color !== undefined &&
      !(
        Array.isArray(color) &&
        color.length === 3 &&
        [0, 1, 2].every((channel) => {
          const value = color[channel];
          return typeof value === 'number' && value >= 0 && value <= 1;
        })
      )
    ) {
      return modelingError(
        'model-invalid-argument',
        'materialId is three linear RGB channels in [0, 1]',
        { slot, materialId: color },
      );
    }
  }
  return undefined;
}

export function resolveSlot(
  slots: Readonly<Record<string, BakeSlot>>,
  name: string,
  scale: number,
): ResolvedSlot {
  const a = slotEntry(slots, name);
  const b = slotEntry(slots, '*');
  const color = a?.baseColor ?? b?.baseColor ?? [1, 1, 1, 1];
  const emissive = a?.emissive ?? b?.emissive ?? [0, 0, 0];
  const intensity = a?.emissiveIntensity ?? b?.emissiveIntensity ?? 1;
  return {
    baseColor: [decodeSrgb(color[0]), decodeSrgb(color[1]), decodeSrgb(color[2]), color[3]],
    roughness: a?.roughness ?? b?.roughness ?? 0.5,
    metallic: a?.metallic ?? b?.metallic ?? 0,
    emissive: emissive.map((e) => Math.min(1, (e * intensity) / scale)),
  };
}

export function emissiveScale(slots: Readonly<Record<string, BakeSlot>>): number {
  let peak = 1;
  for (const name of Object.keys(slots)) {
    const a = slotEntry(slots, name);
    const b = slotEntry(slots, '*');
    const emissive = a?.emissive ?? b?.emissive ?? [0, 0, 0];
    const intensity = a?.emissiveIntensity ?? b?.emissiveIntensity ?? 1;
    peak = Math.max(peak, maxOf(emissive.map((e) => e * intensity)));
  }
  return peak;
}

export interface Encoding {
  readonly heightRange: readonly [number, number];
  readonly positionBounds: { readonly min: Tuple3; readonly max: Tuple3 };
  readonly params: BakeJobParams;
}

export function mapBackground(kind: BakeMapKind, params: BakeJobParams): readonly number[] {
  switch (kind) {
    case 'normal':
    case 'normalObject':
      return [0.5, 0.5, 1, 1];
    case 'ao':
    case 'thickness':
      return [1, 1, 1, 1];
    case 'opacity':
      return [0, 0, 0, 0];
    case 'ormh': {
      const fallback = resolveSlot(params.slots, '*', 1);
      return [1, fallback.roughness, fallback.metallic, 0.5];
    }
    case 'baseColor':
      return [...resolveSlot(params.slots, '*', 1).baseColor];
    case 'emissive':
    case 'cavity':
    case 'edgeWear':
    case 'materialId':
    case 'resample':
      return [0, 0, 0, 1];
    case 'height':
    case 'curvature':
    case 'position':
      return [0.5, 0.5, 0.5, 1];
  }
}

type TextureChannels = Float64Array | Float32Array;

function toRustSlot(
  slots: Readonly<Record<string, BakeSlot>>,
  name: string,
  index: number,
  scale: number,
): RustBakeResolvedSlot {
  const s = resolveSlot(slots, name, scale);
  const id = resolveMaterialId(slots, name, index);
  return {
    baseColor: [
      s.baseColor[0] as number,
      s.baseColor[1] as number,
      s.baseColor[2] as number,
      s.baseColor[3] as number,
    ],
    roughness: s.roughness,
    metallic: s.metallic,
    emissive: [s.emissive[0] as number, s.emissive[1] as number, s.emissive[2] as number],
    materialId: [id[0], id[1], id[2]],
  };
}

/** Encode raw channel values into [0, 1] via the Rust kernel (`mk_bake_encode_maps_full`). */
export function encodeMaps(
  maps: readonly BakeMapKind[],
  values: readonly TextureChannels[],
  weight: Float64Array,
  encoding: Encoding,
): number {
  const res = rustBakeEncodeMapsFull({
    maps,
    values,
    weight,
    heightRange: encoding.heightRange,
    positionBounds: encoding.positionBounds,
    edgeWearRange: encoding.params.edgeWear.range,
    edgeWearNoiseAmount: encoding.params.edgeWear.noise.amount,
    cavityRange: encoding.params.cavity.range,
    fallbackSlot: toRustSlot(encoding.params.slots, '*', 0, 1),
  });
  if (!res.ok) throw new Error(res.error.reason);
  return res.value;
}

export interface Grid {
  readonly w: number;
  readonly h: number;
  readonly u: boolean;
  readonly v: boolean;
}

export function gridOf(params: BakeJobParams): Grid {
  const r = params.resolution;
  const [w, h] = typeof r === 'number' ? [r, r] : r;
  return { w, h, u: params.wrap?.u !== undefined, v: params.wrap?.v !== undefined };
}

export function guided(params: BakeJobParams): boolean {
  if (params.filter === 'bspline') return true;
  return params.maps.some(
    (kind) =>
      CURVATURE_MAPS.includes(kind) ||
      (params.ao.denoise > 0 && (kind === 'ao' || kind === 'ormh')),
  );
}

export function diagonalOf(...positions: ArrayLike<number>[]): number {
  const lo = [Infinity, Infinity, Infinity];
  const hi = [-Infinity, -Infinity, -Infinity];
  for (const p of positions) {
    for (let i = 0; i < p.length; i++) {
      const c = i % 3;
      lo[c] = Math.min(lo[c] as number, p[i] as number);
      hi[c] = Math.max(hi[c] as number, p[i] as number);
    }
  }
  let sum = 0;
  for (let c = 0; c < 3; c++) {
    const d = (hi[c] as number) - (lo[c] as number);
    sum += d * d;
  }
  return Math.sqrt(sum);
}

export function positionBounds(
  positions: ArrayLike<number>,
  bounds: 'box' | 'sphere',
): { min: Tuple3; max: Tuple3 } {
  const min: Tuple3 = [Infinity, Infinity, Infinity];
  const max: Tuple3 = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < positions.length; i++) {
    const c = i % 3;
    min[c] = Math.min(min[c] as number, positions[i] as number);
    max[c] = Math.max(max[c] as number, positions[i] as number);
  }
  if (bounds === 'box') return { min, max };
  const center: Tuple3 = [0, 1, 2].map(
    (c) => ((min[c] as number) + (max[c] as number)) / 2,
  ) as Tuple3;
  const radius = length(sub(max, min)) / 2;
  return {
    min: center.map((c) => c - radius) as Tuple3,
    max: center.map((c) => c + radius) as Tuple3,
  };
}

export function rowSpan(ty: number, height: number): [number, number] {
  return [ty * BAKE_TILE, Math.min(height, (ty + 1) * BAKE_TILE)];
}

export function allRows(params: BakeJobParams): number[] {
  return Array.from({ length: Math.ceil(gridOf(params).h / BAKE_TILE) }, (_, ty) => ty);
}

function encodeFloats(values: TextureChannels): Uint8Array {
  const data = values instanceof Float32Array ? values : Float32Array.from(values);
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

function invalidDirection(direction: BakeDirection, target: string): string | undefined {
  if (direction === 'averaged' || direction === 'shading') return undefined;
  if (target === 'vertex') return "vertex bakes cast along 'averaged' or 'shading' normals";
  if (direction === 'face') return undefined;
  if (typeof direction !== 'object' || direction === null) {
    return "direction is 'averaged', 'shading', 'face', { face: tag } or { blend: meters }";
  }
  if ('face' in direction) {
    return typeof direction.face === 'string' && direction.face.length > 0
      ? undefined
      : 'direction.face is a tag name';
  }
  return direction.blend > 0 && Number.isFinite(direction.blend)
    ? undefined
    : 'direction.blend is a positive number of meters';
}

function invalidCage(cage: Partial<BakeCage>): string | undefined {
  const offset = cage.offset;
  if (offset !== undefined && offset !== 'auto' && !(offset >= 0 && Number.isFinite(offset))) {
    return "cage.offset is 'auto' or a non-negative number of meters";
  }
  const maxRay = cage.maxRay;
  if (maxRay !== undefined && maxRay !== 'auto' && !(maxRay > 0 && Number.isFinite(maxRay))) {
    return "cage.maxRay is 'auto' or a positive number of meters";
  }
  return undefined;
}

function invalidParams(params: BakeJobParams, inputs: number): ModelingError | undefined {
  const bad = (expected: string, detail: Record<string, unknown>) =>
    modelingError('model-invalid-argument', expected, detail);
  if (params.maps.length === 0 || params.maps.some((m) => !BAKE_MAP_KINDS.includes(m))) {
    return bad(`maps lists one or more of ${BAKE_MAP_KINDS.join(', ')}`, { maps: params.maps });
  }
  if (new Set(params.maps).size !== params.maps.length) {
    return bad('maps has no duplicates', { maps: params.maps });
  }
  const analytic = params.analytic;
  if (analytic !== undefined) {
    if (params.target !== 'texture') {
      return bad("an analytic bake has the 'texture' target", { target: params.target });
    }
    if (
      !['off', 'sample', 'all'].includes(analytic.verify) ||
      !/^uv[0-7]$/.test(analytic.domain) ||
      !/^uv[0-7]$/.test(analytic.detailDomain) ||
      !Array.isArray(analytic.patches) ||
      analytic.patches.some(
        (p) =>
          p.kind !== 'nurbs' ||
          typeof p.name !== 'string' ||
          !(p.chord >= 0 && Number.isFinite(p.chord)) ||
          !(p.angle >= 0 && Number.isFinite(p.angle)),
      )
    ) {
      return bad(
        "analytic is { verify: 'off' | 'sample' | 'all', domain and detailDomain: uv channels, patches: nurbs patches with name, chord and angle }",
        { verify: analytic.verify, domain: analytic.domain, detailDomain: analytic.detailDomain },
      );
    }
  }
  if (params.target !== 'texture' && params.target !== 'vertex') {
    return bad("target is 'texture' or 'vertex'", { target: params.target });
  }
  const side = (n: unknown) => Number.isInteger(n) && (n as number) >= 1 && (n as number) <= 4096;
  const resolution = params.resolution;
  const square = typeof resolution === 'number';
  if (
    params.target === 'texture' &&
    !(square
      ? side(resolution)
      : Array.isArray(resolution) && resolution.length === 2 && resolution.every(side))
  ) {
    return bad('resolution is an integer in [1, 4096] or [width, height] of such', {
      resolution,
    });
  }
  const cages: [string | undefined, Partial<BakeCage>][] = [[undefined, params.cage]];
  const directions: [string | undefined, BakeDirection][] = [[undefined, params.direction]];
  for (const name of ['groupPrefix', 'floater'] as const) {
    const tag = params.tags?.[name];
    if (tag !== undefined && !(typeof tag === 'string' && tag.length > 0)) {
      return bad(`tags.${name} is a non-empty tag`, { tags: params.tags });
    }
  }
  for (const [id, own] of Object.entries(params.groups ?? {})) {
    if (own.cage !== undefined) cages.push([id, own.cage]);
    if (own.direction !== undefined) directions.push([id, own.direction]);
  }
  for (const [group, cage] of cages) {
    const why = invalidCage(cage);
    if (why !== undefined) return bad(why, { group, cage });
  }
  for (const [group, direction] of directions) {
    const why = invalidDirection(direction, params.target);
    if (why !== undefined) return bad(why, { group, direction });
  }
  if (
    params.gutter !== 'fill' &&
    (!Number.isInteger(params.gutter) || params.gutter < 0 || params.gutter > 64)
  ) {
    return bad("gutter is 'fill' or an integer in [0, 64]", { gutter: params.gutter });
  }
  if (!Number.isInteger(params.protectMip) || params.protectMip < 0 || params.protectMip > 12) {
    return bad('protectMip is an integer in [0, 12]', { protectMip: params.protectMip });
  }
  if (![1, 4, 9, 16].includes(params.samples)) {
    return bad('samples is 1, 4, 9 or 16', { samples: params.samples });
  }
  if (params.filter !== 'bspline' && params.filter !== 'none') {
    return bad("filter is 'bspline' or 'none'", { filter: params.filter });
  }
  const ao = params.ao;
  if (!Number.isInteger(ao.rays) || ao.rays < 1 || ao.rays > 1024) {
    return bad('ao.rays is an integer in [1, 1024]', { rays: ao.rays });
  }
  if (!(ao.bias >= 0 && ao.bias < 90))
    return bad('ao.bias is in [0, 90) degrees', { bias: ao.bias });
  const meters = (v: unknown) => typeof v === 'number' && v > 0 && Number.isFinite(v);
  const unit = (v: unknown) => typeof v === 'number' && v >= 0 && v <= 1;
  if (ao.distance !== 'auto' && !meters(ao.distance)) {
    return bad("ao.distance is 'auto' or a positive number of meters", { distance: ao.distance });
  }
  if (ao.attenuation !== 'linear' && ao.attenuation !== 'none') {
    return bad("ao.attenuation is 'linear' or 'none'", { attenuation: ao.attenuation });
  }
  if (!(Number.isInteger(ao.denoise) && ao.denoise >= 0 && ao.denoise <= 8)) {
    return bad('ao.denoise is an integer texel radius in [0, 8]', { denoise: ao.denoise });
  }
  if (ao.floor !== undefined && !Number.isFinite(ao.floor)) {
    return bad('ao.floor is a finite height in meters', { floor: ao.floor });
  }
  const { height, thickness, slots, edgeWear, cavity, opacity, wrap } = params;
  const invalidId = materialIdError(slots);
  if (invalidId !== undefined) return invalidId;
  if (height.bits !== 8 && height.bits !== 16) {
    return bad('height.bits is 8 or 16', { bits: height.bits });
  }
  if (
    height.range !== undefined &&
    !(
      Array.isArray(height.range) &&
      height.range.length === 2 &&
      height.range.every(Number.isFinite) &&
      (height.range[0] as number) < (height.range[1] as number)
    )
  ) {
    return bad('height.range is [inner, outer] meters with inner < outer', { range: height.range });
  }
  if (params.position.bounds !== 'box' && params.position.bounds !== 'sphere') {
    return bad("position.bounds is 'box' or 'sphere'", { bounds: params.position.bounds });
  }
  if (!Number.isInteger(thickness.rays) || thickness.rays < 1 || thickness.rays > 1024) {
    return bad('thickness.rays is an integer in [1, 1024]', { rays: thickness.rays });
  }
  if (thickness.distance !== 'auto' && !meters(thickness.distance)) {
    return bad("thickness.distance is 'auto' or a positive number of meters", {
      distance: thickness.distance,
    });
  }
  for (const [slot, surface] of Object.entries(slots)) {
    const color = (c: unknown, n: number, check: (x: unknown) => boolean) =>
      c === undefined || (Array.isArray(c) && c.length === n && c.every(check));
    if (
      surface === null ||
      typeof surface !== 'object' ||
      !(surface.roughness === undefined || unit(surface.roughness)) ||
      !(surface.metallic === undefined || unit(surface.metallic)) ||
      !color(surface.baseColor, 4, unit) ||
      !color(surface.emissive, 3, (x) => typeof x === 'number' && x >= 0 && Number.isFinite(x)) ||
      !(
        surface.emissiveIntensity === undefined ||
        (surface.emissiveIntensity >= 0 && Number.isFinite(surface.emissiveIntensity))
      )
    ) {
      return bad(
        'a slot has roughness and metallic in [0, 1], baseColor 4 channels in [0, 1], emissive 3 channels >= 0 and emissiveIntensity >= 0',
        { slot, surface },
      );
    }
  }
  for (const [name, pair] of [
    ['edgeWear.range', edgeWear.range],
    ['cavity.range', cavity.range],
  ] as const) {
    if (
      !(
        Array.isArray(pair) &&
        pair.length === 2 &&
        pair.every(Number.isFinite) &&
        pair[0] < pair[1]
      )
    ) {
      return bad(`${name} is [low, high] with low < high`, { [name]: pair });
    }
  }
  if (
    !meters(edgeWear.noise.scale) ||
    !unit(edgeWear.noise.amount) ||
    !Number.isInteger(edgeWear.noise.seed)
  ) {
    return bad('edgeWear.noise is { scale > 0 meters, amount in [0, 1], integer seed }', {
      noise: edgeWear.noise,
    });
  }
  if (!(opacity.cutoff > 0 && opacity.cutoff < 1)) {
    return bad('opacity.cutoff is in (0, 1)', { cutoff: opacity.cutoff });
  }
  for (const axis of ['u', 'v'] as const) {
    const value = wrap?.[axis];
    if (value === undefined || value === true) continue;
    const vector =
      Array.isArray(value) && value.length === 3 && value.every((c) => Number.isFinite(c));
    if (!vector || !(length(value) > 0)) {
      return bad(`wrap.${axis} is true or a non-zero world period vector`, { wrap });
    }
  }
  if (wrap !== undefined && params.target !== 'texture') {
    return bad('wrap applies to the texture target', { wrap });
  }
  if (ao.scope !== 'group' && ao.scope !== 'all') {
    return bad("ao.scope is 'group' or 'all'", { scope: ao.scope });
  }
  if (!Array.isArray(ao.exclude) || ao.exclude.some((id) => typeof id !== 'string')) {
    return bad('ao.exclude lists group ids', { exclude: ao.exclude });
  }
  const resample = params.maps.includes('resample');
  if (resample !== (inputs === 3)) {
    return bad('a resample bake takes the detail texture as a third input, other bakes two', {
      inputs,
      maps: params.maps,
    });
  }
  return undefined;
}

/** @internal Build the Rust full bake params structure from validated `BakeJobParams`. */
export function buildRustBakeParams(
  params: BakeJobParams,
  detailSlots: readonly string[],
  resample?: { readonly width: number; readonly height: number; readonly data: Uint8Array },
): RustBakeFullParams {
  const { w, h } = gridOf(params);
  const scale = emissiveScale(params.slots);
  const resolvedSlots = detailSlots.map((name, i) => toRustSlot(params.slots, name, i, scale));
  const fallbackSlot = toRustSlot(params.slots, '*', 0, 1);
  const groupOverrides = Object.entries(params.groups ?? {}).map(([id, ov]) => ({
    id,
    ...(ov.cage === undefined ? {} : { cage: ov.cage }),
    ...(ov.direction === undefined ? {} : { direction: ov.direction }),
  }));
  return {
    maps: params.maps,
    targetVertex: params.target === 'vertex',
    width: w,
    height: h,
    ...(params.wrap?.u === undefined ? {} : { wrapU: params.wrap.u }),
    ...(params.wrap?.v === undefined ? {} : { wrapV: params.wrap.v }),
    cage: params.cage,
    direction: params.direction,
    ...(params.tags?.groupPrefix === undefined ? {} : { groupPrefix: params.tags.groupPrefix }),
    ...(params.tags?.floater === undefined ? {} : { floaterTag: params.tags.floater }),
    ...(groupOverrides.length === 0 ? {} : { groupOverrides }),
    gutter: params.gutter,
    protectMip: params.protectMip,
    samples: params.samples,
    filterBspline: params.filter === 'bspline',
    rawCage: params.rawCage === true,
    ao: {
      rays: params.ao.rays,
      bias: params.ao.bias,
      distance: params.ao.distance,
      scope: params.ao.scope,
      exclude: params.ao.exclude,
      attenuation: params.ao.attenuation,
      ...(params.ao.floor === undefined ? {} : { floor: params.ao.floor }),
      denoise: params.ao.denoise,
    },
    ...(params.height.range === undefined ? {} : { heightRange: params.height.range }),
    positionBounds: params.position.bounds,
    thickness: params.thickness,
    edgeWear: params.edgeWear,
    cavity: params.cavity,
    resolvedSlots,
    fallbackSlot,
    ...(resample === undefined ? {} : { resample }),
  };
}

/** @internal Convert a structured Rust full-bake error into a ModelingError (charging WorkMeter on budget overrun). */
export function mapRustBakeError(e: RustFullOpError, work?: WorkMeter): ModelingError {
  if (e.code === 'model-work-budget' && work !== undefined) {
    const over = Math.max(1, work.budget - work.units + 1);
    work.spend(over);
    if (work.failure !== undefined) return work.failure;
  }
  return modelingError(
    e.code as ModelingErrorCode,
    e.message,
    (e.detail ?? {}) as Record<string, unknown>,
    e.hint ?? undefined,
  );
}

/** A hovering detail part's static facts (audit A3). */
export interface StrayPart {
  readonly gap: number;
  readonly bounds: BakeBounds;
  /** Detail faces of the part, ascending. */
  readonly faces: readonly number[];
}

/** One bake group's resolved cage, direction, and metadata (BVHs owned by Rust session). */
export interface GroupBake {
  readonly id: string;
  readonly offset: number;
  readonly maxRay: number;
  readonly direction: BakeDirection;
  readonly map: Int32Array;
  readonly solidMap: Int32Array;
  readonly triangles: number;
  readonly aoDistance: number;
  readonly thicknessDistance: number;
  readonly steep: number;
  readonly stray: Uint8Array;
  readonly strayParts: number;
  readonly strayGap: number;
  readonly strayInfo: readonly StrayPart[];
  readonly extendedReach: number;
  samples: number;
  rayHits: number;
  nearest: number;
  clipped: number;
  strayHits: number;
  analyticSamples: number;
  raySamples: number;
  branches: BranchCounts;
}

/** Thin adapter over a Rust `FullBakeSession` handle (zero JS BVH or raycasting). */
export class Baker {
  private readonly sessionHandle: bigint;
  private disposed = false;
  readonly nodes: number;
  readonly detail: BakeSurface;
  readonly params: BakeJobParams;
  readonly groups: readonly GroupBake[];
  readonly floater: Uint8Array;
  private readonly faceNormal: Float64Array;
  private readonly eps: number;
  private readonly rays: Float64Array;
  private readonly slotSurface: readonly ResolvedSlot[];
  private readonly slotIds: readonly (readonly number[])[];

  constructor(
    handle: bigint,
    bvhNodes: number,
    detail: BakeSurface,
    params: BakeJobParams,
    groups: readonly GroupBake[],
    faceNormal: Float64Array,
    floater: Uint8Array,
    eps: number,
    rays: Float64Array,
    register = true,
  ) {
    this.sessionHandle = handle;
    this.nodes = bvhNodes;
    this.detail = detail;
    this.params = params;
    this.groups = groups;
    this.faceNormal = faceNormal;
    this.floater = floater;
    this.eps = eps;
    this.rays = rays;
    const scale = emissiveScale(params.slots);
    this.slotSurface = detail.slots.map((slot) => resolveSlot(params.slots, slot, scale));
    this.slotIds = detail.slots.map((slot, i) => resolveMaterialId(params.slots, slot, i));
    if (register) registerBakeSessionFinalizer(this, handle);
  }

  get handle(): bigint {
    return this.sessionHandle;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    unregisterBakeSessionFinalizer(this);
    rustBakeDisposeFull(this.sessionHandle);
  }

  /** V5 stack conflict sample via Rust (`mk_bake_stack_sample_full`, used by WebGPU). */
  stackSample(
    p: Tuple3,
    n: Tuple3,
    cage: Tuple3,
    frame: readonly [Tuple3, number],
    g: number,
    averaged: boolean,
  ): { readonly normal: Tuple3; readonly height: number } {
    const res = rustBakeStackSampleFull(
      this.sessionHandle,
      p,
      n,
      cage,
      frame[0],
      frame[1],
      g,
      averaged,
    );
    if (!res.ok) throw new Error(res.error.reason);
    return res.value;
  }

  /** Lightweight view rebinding slot/AO/encoding metadata for WebGPU `evaluateBakeMapsWithGpu`. */
  withEvalParams(params: BakeJobParams): Baker {
    const rays =
      params.ao.rays === this.params.ao.rays && params.ao.bias === this.params.ao.bias
        ? this.rays
        : buildConeRays(params.ao.rays, cos((params.ao.bias / 180) * Math.PI));
    return new Baker(
      this.sessionHandle,
      this.nodes,
      this.detail,
      params,
      this.groups,
      this.faceNormal,
      this.floater,
      this.eps,
      rays,
      false,
    );
  }

  occlusionInputs() {
    return { offset: this.eps, rays: this.rays };
  }

  /** @internal Read-only inputs for WebGPU correspondence + AO raycasting. */
  _gpuInputs() {
    return {
      detail: this.detail,
      faceNormal: this.faceNormal,
      slotSurface: this.slotSurface,
      slotIds: this.slotIds,
      floater: this.floater,
      eps: this.eps,
      rays: this.rays,
    };
  }
}

function buildConeRays(count: number, cone: number): Float64Array {
  const rays = new Float64Array(count * 3);
  for (let k = 0; k < count; k++) {
    let bits = k >>> 0;
    bits = ((bits << 16) | (bits >>> 16)) >>> 0;
    bits = (((bits & 0x55555555) << 1) | ((bits & 0xaaaaaaaa) >>> 1)) >>> 0;
    bits = (((bits & 0x33333333) << 2) | ((bits & 0xcccccccc) >>> 2)) >>> 0;
    bits = (((bits & 0x0f0f0f0f) << 4) | ((bits & 0xf0f0f0f0) >>> 4)) >>> 0;
    bits = (((bits & 0x00ff00ff) << 8) | ((bits & 0xff00ff00) >>> 8)) >>> 0;
    const r = Math.sqrt(((k + 0.5) / count) * cone * cone);
    const phi = (2 * Math.PI * bits) / 4294967296;
    rays.set([r * cos(phi), r * sin(phi), Math.sqrt(1 - r * r)], k * 3);
  }
  return rays;
}

export interface PreparedCagePlan {
  readonly groups: readonly GroupBake[];
  readonly ids: readonly string[];
  readonly directions: readonly BakeDirection[];
  readonly diagonal: number;
  readonly encoding: Encoding;
  readonly detailTriangles: number;
  readonly uvReady: boolean;
}

export type AnalyticRun = RustBakeAnalyticAttachResult;

export interface PreparedBake {
  readonly params: BakeJobParams;
  readonly baker: Baker;
  readonly groups: readonly GroupBake[];
  readonly base: EditMesh;
  readonly detailSlots: readonly string[];
  readonly detailTriangles: number;
  readonly directions: readonly BakeDirection[];
  readonly triangles: BaseTriangles;
  readonly hardEdgesCount: number;
  readonly encoding: Encoding;
  readonly analytic?: AnalyticRun;
  readonly atlas?: {
    readonly surface: BakeSurface;
    readonly islands: Int32Array;
    readonly charts: Int32Array;
    readonly tiles: number;
  };
}

export interface BakeRows {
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
}

export interface TextureBakeFilterInput {
  readonly maps: readonly BakeMapKind[];
  readonly grid: Grid;
  readonly sums: readonly Float64Array[];
  readonly weight: Float64Array;
  readonly island: Int32Array;
  readonly point: Float64Array;
  readonly normal: Float64Array;
  readonly denoise: number;
  readonly bspline: boolean;
}

interface TextureBakeResult {
  readonly values: TextureChannels[];
  readonly covered: number;
  readonly curvatureRange: number;
  readonly bleed: number[];
  readonly stack: BakeStack;
  readonly handedness: BakeHandedness;
}

function prepareSurfaces(
  request: ComputeJobRequest<'bake'>,
  options: { readonly allowMissingUv: boolean; readonly validateTexture: boolean },
): Result<
  {
    readonly baseMesh: EditMesh;
    readonly detailMesh: EditMesh;
    readonly baseFxem: Uint8Array;
    readonly detailFxem: Uint8Array;
    readonly baseSurface: BakeSurface | undefined;
    readonly detailSurface: BakeSurface;
    readonly resample:
      | { readonly width: number; readonly height: number; readonly data: Uint8Array }
      | undefined;
    readonly uvReady: boolean;
  },
  ModelingError
> {
  const params = request.params;
  const invalid = invalidParams(params, request.inputs.length);
  if (invalid !== undefined) return err(invalid);
  const baseFxem = request.inputs[0] as Uint8Array;
  const rawDetailFxem = request.inputs[1] as Uint8Array;
  const base = decodeSnapshot(baseFxem);
  if (!base.ok) return base;
  const detail = decodeSnapshot(rawDetailFxem);
  if (!detail.ok) return detail;
  const resample =
    params.resample === undefined || request.inputs[2] === undefined
      ? undefined
      : { ...params.resample, data: request.inputs[2] };
  if (
    options.validateTexture &&
    resample !== undefined &&
    (!(resample.width >= 1 && resample.height >= 1) ||
      resample.data.length !== resample.width * resample.height * 4)
  ) {
    return err(
      modelingError('model-invalid-argument', 'the resample texels are width x height x 4 bytes', {
        width: resample.width,
        height: resample.height,
        bytes: resample.data.length,
      }),
    );
  }
  if (options.validateTexture && params.maps.includes('resample')) {
    const complete = detail.value
      .faces()
      .every((f) =>
        detail.value.faceHalves(f).every((h) => detail.value.corner('uv0', h) !== undefined),
      );
    if (!complete) {
      return err(
        modelingError(
          'model-precondition',
          'a resample bake reads the detail uv0 on every face',
          {},
          'unwrap or project the detail before baking its texture',
        ),
      );
    }
  }
  const patchedUv = ensureUv(detail.value);
  const detailFxem = patchedUv ? encodeSnapshot(detail.value) : rawDetailFxem;
  const detailSurface = bakeSurface(detail.value, params.detailNormals);
  if (!detailSurface.ok) return detailSurface;
  let baseSurface: BakeSurface | undefined;
  let uvReady = false;
  if (params.target === 'texture') {
    const surface = bakeSurface(base.value, params.baseNormals);
    if (!surface.ok) {
      if (!options.allowMissingUv) {
        const cause = surface.error;
        return err(
          modelingError(
            cause.code,
            cause.expected,
            { ...cause.detail, input: 'base' },
            'give the base complete uv0 (m.uv.auto or m.uv.unwrap + m.uv.pack) before baking',
          ),
        );
      }
    } else {
      baseSurface = surface.value;
      uvReady = true;
    }
  } else {
    uvReady = true;
  }
  return ok({
    baseMesh: base.value,
    detailMesh: detail.value,
    baseFxem,
    detailFxem,
    baseSurface,
    detailSurface: detailSurface.value,
    resample,
    uvReady,
  });
}

function toRustSurface(s: BakeSurface | undefined): RustBakeSurfaceInput | undefined {
  if (s === undefined) return undefined;
  return {
    position: s.position,
    normal: s.normal,
    tangent: s.tangent,
    uv: s.uv,
    indices: s.indices,
    vertexCorner: s.vertexCorner,
    triangleSlot: s.triangleSlot,
    triangleFace: s.triangleFace,
  };
}

/** Preflight cage plan via Rust (`mk_bake_cage_plan_full`). */
export function resolveBakeCagePlan(
  request: ComputeJobRequest<'bake'>,
  options?: { readonly allowMissingUv?: boolean },
): Result<PreparedCagePlan, ModelingError> {
  const prep = prepareSurfaces(request, {
    allowMissingUv: options?.allowMissingUv === true,
    validateTexture: false,
  });
  if (!prep.ok) return prep;
  const { baseFxem, detailFxem, baseSurface, detailSurface, resample } = prep.value;
  const rustParams = buildRustBakeParams(request.params, detailSurface.slots, resample);
  const res = rustBakeCagePlanFull(
    baseFxem,
    detailFxem,
    toRustSurface(baseSurface),
    toRustSurface(detailSurface) as RustBakeSurfaceInput,
    rustParams,
  );
  if (!res.ok) return err(modelingError('model-internal', res.error.reason));
  if (!res.value.ok) return err(mapRustBakeError(res.value.error));
  const plan = res.value.value;
  const groups: GroupBake[] = plan.groups.map((g) => ({
    id: g.id,
    offset: g.offset,
    maxRay: g.maxRay,
    direction: g.direction as BakeDirection,
    map: new Int32Array(0),
    solidMap: new Int32Array(0),
    triangles: g.triangles,
    aoDistance: g.aoDistance,
    thicknessDistance: g.thicknessDistance,
    steep: g.steep,
    stray: new Uint8Array(0),
    strayParts: g.strayParts,
    strayGap: g.strayGap,
    strayInfo: g.strayInfo.map((s) => ({
      gap: s.gap,
      faces: [...s.faces],
      bounds: { min: [...s.bounds.min] as Tuple3, max: [...s.bounds.max] as Tuple3 },
    })),
    extendedReach: g.extendedReach,
    samples: 0,
    rayHits: 0,
    nearest: 0,
    clipped: 0,
    strayHits: 0,
    analyticSamples: 0,
    raySamples: 0,
    branches: { cage: 0, base: 0, extended: 0, flat: 0 },
  }));
  return ok({
    groups,
    ids: groups.map((g) => g.id),
    directions: groups.map((g) => g.direction),
    diagonal: plan.diagonal,
    encoding: {
      heightRange: plan.heightRange,
      positionBounds: {
        min: [...plan.positionBounds.min] as Tuple3,
        max: [...plan.positionBounds.max] as Tuple3,
      },
      params: request.params,
    },
    detailTriangles: plan.detailTriangles,
    uvReady: plan.uvReady,
  });
}

function attachAnalyticToSession(
  handle: bigint,
  detailFxem: Uint8Array,
  params: BakeJobParams,
  work: WorkMeter,
): Result<AnalyticRun, ModelingError> {
  const req = params.analytic as NonNullable<BakeJobParams['analytic']>;
  const remaining = Math.max(0, work.budget - work.units);
  const res = rustBakeAnalyticAttachFull(handle, {
    detailFxem,
    domain: req.domain,
    detailDomain: req.detailDomain,
    patches: req.patches.map((p) => ({
      name: p.name,
      surface: p.surface,
      chord: p.chord,
      angle: p.angle,
    })),
    heightBits: params.height.bits,
    verify: req.verify,
    budgetLimit: remaining,
  });
  if (!res.ok) return err(modelingError('model-internal', res.error.reason));
  if (!res.value.ok) return err(mapRustBakeError(res.value.error, work));
  const attached = res.value.value;
  if (!work.spend(attached.workUnits)) return err(work.failure as ModelingError);
  return ok(attached);
}

/** Prepare a Rust-backed bake session (`mk_bake_prepare_full`) for serial, parallel, or WebGPU baking. */
export function prepareBake(
  request: ComputeJobRequest<'bake'>,
  work: WorkMeter,
): Result<PreparedBake, ModelingError> {
  if (!work.spend(0)) return err(work.failure as ModelingError);
  const prep = prepareSurfaces(request, { allowMissingUv: false, validateTexture: true });
  if (!prep.ok) return prep;
  const { baseMesh, baseFxem, detailFxem, baseSurface, detailSurface, resample } = prep.value;
  const params = request.params;
  const rustParams = buildRustBakeParams(params, detailSurface.slots, resample);
  const remaining = Math.max(0, work.budget - work.units);
  const res = rustBakePrepareFull(
    baseFxem,
    detailFxem,
    toRustSurface(baseSurface),
    toRustSurface(detailSurface) as RustBakeSurfaceInput,
    rustParams,
    remaining,
  );
  if (!res.ok) return err(modelingError('model-internal', res.error.reason));
  if (!res.value.ok) return err(mapRustBakeError(res.value.error, work));
  const session = res.value.value;
  if (!work.spend(session.workUnits)) {
    rustBakeDisposeFull(session.handle);
    return err(work.failure as ModelingError);
  }
  const groups: GroupBake[] = session.groups.map((g) => {
    let stray = new Uint8Array(0);
    if (g.strayParts > 0) {
      const strayFaces = new Set<number>();
      for (const s of g.strayInfo) for (const f of s.faces) strayFaces.add(f);
      stray = new Uint8Array(session.detailTriangles);
      for (let i = 0; i < g.solidMap.length; i++) {
        const dt = g.solidMap[i] as number;
        const face = detailSurface.triangleFace[dt % detailSurface.triangleFace.length] as number;
        if (strayFaces.has(face)) stray[dt] = 1;
      }
    }
    const map = g.map;
    const solidMap = g.solidMap.length === map.length ? map : g.solidMap;
    return {
      id: g.id,
      offset: g.offset,
      maxRay: g.maxRay,
      direction: g.direction as BakeDirection,
      map,
      solidMap,
      triangles: g.triangles,
      aoDistance: g.aoDistance,
      thicknessDistance: g.thicknessDistance,
      steep: g.steep,
      stray,
      strayParts: g.strayParts,
      strayGap: g.strayGap,
      strayInfo: g.strayInfo.map((s) => ({
        gap: s.gap,
        faces: [...s.faces],
        bounds: { min: [...s.bounds.min] as Tuple3, max: [...s.bounds.max] as Tuple3 },
      })),
      extendedReach: g.extendedReach,
      samples: 0,
      rayHits: 0,
      nearest: 0,
      clipped: 0,
      strayHits: 0,
      analyticSamples: 0,
      raySamples: 0,
      branches: { cage: 0, base: 0, extended: 0, flat: 0 },
    };
  });
  const directions = groups.map((g) => g.direction);
  const triangles: BaseTriangles = {
    position: baseSurface === undefined ? baseMesh.pos : baseSurface.position,
    indices: baseSurface === undefined ? new Uint32Array(0) : baseSurface.indices,
    group: session.baseTriGroup,
    averaged: session.baseAveraged,
    shading: session.baseShading,
    face: session.baseFace,
    tagged: session.baseTagged,
  };
  const encoding: Encoding = {
    heightRange: session.heightRange,
    positionBounds: {
      min: [...session.positionBounds.min] as Tuple3,
      max: [...session.positionBounds.max] as Tuple3,
    },
    params,
  };
  const baker = new Baker(
    session.handle,
    session.bvhNodes,
    detailSurface,
    params,
    groups,
    session.detailFaceNormals,
    session.detailFloater,
    session.eps,
    session.rays,
  );
  const atlas: PreparedBake['atlas'] =
    baseSurface === undefined
      ? undefined
      : {
          surface: baseSurface,
          islands: session.islands,
          charts: session.charts,
          tiles: session.tiles,
        };
  let analytic: AnalyticRun | undefined;
  if (atlas !== undefined && params.analytic !== undefined) {
    const attached = attachAnalyticToSession(session.handle, detailFxem, params, work);
    if (!attached.ok) {
      baker.dispose();
      return attached;
    }
    analytic = attached.value;
  }
  return ok({
    params,
    baker,
    groups,
    base: baseMesh,
    detailSlots: detailSurface.slots,
    detailTriangles: session.detailTriangles,
    directions,
    triangles,
    hardEdgesCount: session.hardEdgesCount,
    encoding,
    ...(analytic === undefined ? {} : { analytic }),
    ...(atlas === undefined ? {} : { atlas }),
  });
}

/** @internal Compute exact NURBS analytic overrides for active groups on `rows` in Rust. */
export function computeAnalyticOverrides(
  prepared: PreparedBake,
  rows: readonly number[],
): Result<readonly RustAnalyticOverride[], ModelingError> {
  const analytic = prepared.analytic;
  if (analytic === undefined || !analytic.active.some((a) => a === 1)) return ok([]);
  const solved = rustBakeAnalyticSolveSamplesFull(prepared.baker.handle, { kind: 'rows', rows });
  if (!solved.ok) return err(modelingError('model-internal', solved.error.reason));
  if (!solved.value.ok) return err(mapRustBakeError(solved.value.error));
  return ok(solved.value.value);
}

/** Sample tile rows of a prepared texture bake in Rust (`mk_bake_rows_full`). */
export function bakeRows(
  prepared: PreparedBake,
  rows: readonly number[],
  work: WorkMeter,
  occlusionGroups?: Int32Array,
): Result<BakeRows, ModelingError> {
  if (!work.spend(0)) return err(work.failure as ModelingError);
  if (prepared.atlas !== undefined) {
    rustBakeSetBaseTangentFull(prepared.baker.handle, prepared.atlas.surface.tangent);
  }
  const remaining = Math.max(0, work.budget - work.units);
  const res = rustBakeRowsFull(prepared.baker.handle, rows, {
    budgetLimit: remaining,
    analyticEnabled: prepared.analytic !== undefined,
    analyticNeedRay: prepared.analytic?.needRay === true,
    wantOcclusionGroups: occlusionGroups !== undefined,
  });
  if (!res.ok) return err(modelingError('model-internal', res.error.reason));
  if (!res.value.ok) return err(mapRustBakeError(res.value.error, work));
  const out = res.value.value;
  if (!work.spend(out.workUnits)) return err(work.failure as ModelingError);
  if (occlusionGroups !== undefined && out.occlusionGroups.length > 0) {
    occlusionGroups.set(out.occlusionGroups);
  }
  return ok({
    rows: out.rows,
    sums: out.sums,
    weight: out.weight,
    island: out.island,
    point: out.point,
    normal: out.normal,
    hits: out.hits,
    counts: out.counts,
    findings: out.findings,
    stack: out.stack,
  });
}

/** Rebind an existing `PreparedBake` with updated map/slot/AO/encoding settings (WebGPU eval). */
export function prepareEvalBake(prepared: PreparedBake, evalParams: BakeJobParams): PreparedBake {
  const evalBaker = prepared.baker.withEvalParams(evalParams);
  return {
    ...prepared,
    params: evalParams,
    baker: evalBaker,
    encoding: {
      heightRange: evalParams.height.range ?? prepared.encoding.heightRange,
      positionBounds:
        evalParams.position.bounds === prepared.params.position.bounds
          ? prepared.encoding.positionBounds
          : positionBounds(evalBaker.detail.position, evalParams.position.bounds),
      params: evalParams,
    },
  };
}

function assembleTexture(prepared: PreparedBake, parts: readonly BakeRows[]) {
  const { params } = prepared;
  const maps = params.maps;
  const grid = gridOf(params);
  const texels = grid.w * grid.h;
  const whole =
    parts.length === 1 &&
    parts[0]?.weight.length === texels &&
    parts[0].rows.every((row, i) => row === i)
      ? parts[0]
      : undefined;
  const sums = whole?.sums ?? maps.map(() => new Float64Array(texels * 4));
  const curving = guided(params);
  const pointSum = whole?.point ?? new Float64Array(curving ? texels * 3 : 0);
  const normalSum = whole?.normal ?? new Float64Array(curving ? texels * 3 : 0);
  const weight = whole?.weight ?? new Float64Array(texels);
  const island = whole?.island ?? new Int32Array(texels).fill(NONE);
  const opacity = maps.indexOf('opacity');
  const hits = whole?.hits ?? new Float64Array(opacity >= 0 ? texels : 0);
  const stack = { samples: 0, conflicts: 0, maxAngle: 0, maxHeight: 0, face: -1 };
  const handedness = { samples: 0, face: -1 };
  let firstTexel = -1;
  for (const part of parts) {
    const [samples, conflicts, maxAngle, texel, face, maxHeight, mixedSamples, mixedFace] =
      part.stack;
    stack.samples += samples as number;
    stack.conflicts += conflicts as number;
    stack.maxAngle = Math.max(stack.maxAngle, maxAngle as number);
    stack.maxHeight = Math.max(stack.maxHeight, maxHeight as number);
    handedness.samples += mixedSamples as number;
    if (
      (mixedFace as number) >= 0 &&
      (handedness.face === -1 || (mixedFace as number) < handedness.face)
    )
      handedness.face = mixedFace as number;
    if ((texel as number) >= 0 && (firstTexel < 0 || (texel as number) < firstTexel)) {
      firstTexel = texel as number;
      stack.face = face as number;
    }
    if (part === whole) continue;
    let offset = 0;
    for (const ty of part.rows) {
      const [y0, y1] = rowSpan(ty, grid.h);
      const n = (y1 - y0) * grid.w;
      const at = y0 * grid.w;
      for (const [k] of maps.entries()) {
        (sums[k] as Float64Array).set(
          (part.sums[k] as Float64Array).subarray(offset * 4, (offset + n) * 4),
          at * 4,
        );
      }
      weight.set(part.weight.subarray(offset, offset + n), at);
      island.set(part.island.subarray(offset, offset + n), at);
      if (opacity >= 0) hits.set(part.hits.subarray(offset, offset + n), at);
      if (curving) {
        pointSum.set(part.point.subarray(offset * 3, (offset + n) * 3), at * 3);
        normalSum.set(part.normal.subarray(offset * 3, (offset + n) * 3), at * 3);
      }
      offset += n;
    }
  }
  let covered = 0;
  for (let i = 0; i < texels; i++) if ((weight[i] as number) > 0) covered++;
  if (covered === 0) {
    return err(
      modelingError(
        'model-precondition',
        'the base uv0 covers at least one texel of the [0, 1] atlas',
        { resolution: params.resolution },
        'pack the base UVs into [0, 1] (m.uv.pack or m.uv.auto) before baking',
      ),
    );
  }
  return ok({ sums, pointSum, normalSum, weight, island, hits, stack, handedness, covered });
}

export function finishTexture(
  prepared: PreparedBake,
  data: Extract<ReturnType<typeof assembleTexture>, { ok: true }>['value'],
  filtered?: readonly Float32Array[],
): TextureBakeResult {
  const res = rustBakeFinishTextureFull(prepared.baker.handle, {
    heightRange: prepared.encoding.heightRange,
    positionBounds: prepared.encoding.positionBounds,
    sums: data.sums,
    weight: data.weight,
    island: data.island,
    point: data.pointSum,
    normal: data.normalSum,
    hits: data.hits,
    ...(filtered === undefined ? {} : { filtered }),
  });
  if (!res.ok) throw new Error(res.error.reason);
  if (!res.value.ok) throw new Error(res.value.error.message);
  return {
    values: [...res.value.value.values],
    covered: res.value.value.covered,
    curvatureRange: res.value.value.curvatureRange,
    bleed: [...res.value.value.bleed],
    stack: data.stack,
    handedness: data.handedness,
  };
}

function analyticReport(
  prepared: PreparedBake,
  counts: Float64Array,
): BakeAnalyticReport | undefined {
  const run = prepared.analytic;
  if (run === undefined) return undefined;
  const groups = run.groups.map((g, k) => ({
    id: g.id,
    patches: [...g.patches],
    analytic: g.analytic,
    ...(g.reason === undefined ? {} : { reason: g.reason }),
    verified: g.verified,
    guarded: g.guarded,
    analyticSamples: counts[k * GROUP_COUNTERS + 5] as number,
    raySamples: counts[k * GROUP_COUNTERS + 6] as number,
  })) as BakeAnalyticReport['groups'][number][];
  return {
    verify: run.verify,
    analyticSamples: groups.reduce((n, g) => n + g.analyticSamples, 0),
    raySamples: groups.reduce((n, g) => n + g.raySamples, 0),
    maps: run.maps.map((m) => ({
      map: m.map,
      verified: m.verified,
      max: m.max,
      p99: m.p99,
      tolerance: m.tolerance,
    })),
    groups,
    mismatches: run.mismatches.map((m) => ({ ...m })),
  };
}

function concatFindings(parts: readonly BakeRows[]): Float64Array {
  let total = 0;
  for (const p of parts) total += p.findings.length;
  const out = new Float64Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p.findings, off);
    off += p.findings.length;
  }
  return out;
}

/** @internal Assemble canonical `BackendOutput<'bake'>` from Rust group reports and map buffers. */
export function assembleBakeOutput(options: {
  readonly params: BakeJobParams;
  readonly detailSlots: readonly string[];
  readonly detailTriangles: number;
  readonly baseTriangles: number;
  readonly bvhNodes: number;
  readonly hardEdges: number;
  readonly heightRange: readonly [number, number];
  readonly positionBounds: { readonly min: Tuple3; readonly max: Tuple3 };
  readonly values: readonly TextureChannels[];
  readonly covered: number;
  readonly curvatureRange: number;
  readonly bleed: readonly number[];
  readonly stack: BakeStack;
  readonly handedness: BakeHandedness;
  readonly groupReports: readonly RustBakeGroupReportJson[];
  readonly analytic?: BakeAnalyticReport;
}): BackendOutput<'bake'> {
  const { params, groupReports, heightRange, bleed, stack, handedness, covered, curvatureRange } =
    options;
  const groups = groupReports as unknown as BakeGroupReport[];
  const rayHits = groups.reduce((n, g) => n + g.rayHits, 0);
  const nearest = groups.reduce((n, g) => n + g.nearest, 0);
  const samples = rayHits + nearest;
  const sampled = groups.filter((g) => g.samples > 0);
  const protectedBleed = bleed.slice(0, params.protectMip).reduce((n, b) => n + b, 0);
  return {
    status: 'ok',
    outputs: options.values.map(encodeFloats),
    provenance: {
      covered,
      rayHits,
      nearest,
      groups,
      materials: options.detailSlots.map((slot, i) => ({
        slot,
        color: [...resolveMaterialId(params.slots, slot, i)],
      })),
      curvatureRange,
      heightRange,
      positionBounds: options.positionBounds,
      emissiveScale: emissiveScale(params.slots),
      ...(options.analytic === undefined ? {} : { analytic: options.analytic }),
      bleed: [...bleed],
      stack,
      handedness,
    },
    metrics: {
      covered,
      coverage: params.target === 'texture' ? covered / (gridOf(params).w * gridOf(params).h) : 1,
      samples,
      rayHits,
      nearest,
      rayHitRatio: samples > 0 ? rayHits / samples : 0,
      ...(options.analytic === undefined
        ? {}
        : { analyticSamples: options.analytic.analyticSamples }),
      groups: sampled.length,
      minGroupRayHitRatio:
        sampled.length > 0 ? minOf(sampled.map((g) => g.rayHits / g.samples)) : 0,
      heightInner: heightRange[0],
      heightOuter: heightRange[1],
      hardEdges: options.hardEdges,
      protectMip: params.protectMip,
      protectedBleed,
      aoRays: params.maps.includes('ao') ? params.ao.rays : 0,
      bvhNodes: options.bvhNodes,
      detailTriangles: options.detailTriangles,
      baseTriangles: options.baseTriangles,
      curvatureRange,
    },
    locations: [],
  };
}

/** @internal Decode Rust 8-element stack array into `{ stack, handedness }`. */
export function unpackStackTuple(raw: ArrayLike<number>): {
  readonly stack: BakeStack;
  readonly handedness: BakeHandedness;
} {
  return {
    stack: {
      samples: (raw[0] as number) ?? 0,
      conflicts: (raw[1] as number) ?? 0,
      maxAngle: (raw[2] as number) ?? 0,
      maxHeight: (raw[5] as number) ?? 0,
      face: (raw[4] as number) ?? -1,
    },
    handedness: {
      samples: (raw[6] as number) ?? 0,
      face: (raw[7] as number) ?? -1,
    },
  };
}

export async function finishBakeWithFilter(
  prepared: PreparedBake,
  parts: readonly BakeRows[],
  work: WorkMeter,
  filter: (input: TextureBakeFilterInput) => Promise<readonly Float32Array[] | undefined>,
): Promise<Result<BackendOutput<'bake'>, ModelingError>> {
  const { params } = prepared;
  const grid = gridOf(params);
  if (
    params.target !== 'texture' ||
    params.maps.includes('opacity') ||
    grid.u ||
    grid.v ||
    !guided(params)
  )
    return finishBake(prepared, parts, work);
  const data = assembleTexture(prepared, parts);
  if (!data.ok) return data;
  const { sums, weight, island, pointSum: point, normalSum: normal } = data.value;
  const filtered = await filter({
    maps: params.maps,
    grid,
    sums,
    weight,
    island,
    point,
    normal,
    denoise: params.ao.denoise,
    bspline: params.filter === 'bspline',
  });
  return finishBake(prepared, parts, work, finishTexture(prepared, data.value, filtered));
}

export function finishBake(
  prepared: PreparedBake,
  parts: readonly BakeRows[],
  work: WorkMeter,
  filtered?: TextureBakeResult,
): Result<BackendOutput<'bake'>, ModelingError> {
  const { params, groups, baker, encoding } = prepared;
  if (params.target === 'vertex') {
    const remaining = Math.max(0, work.budget - work.units);
    const vRes = rustBakeVerticesFull(baker.handle, remaining);
    if (!vRes.ok) return err(modelingError('model-internal', vRes.error.reason));
    if (!vRes.value.ok) return err(mapRustBakeError(vRes.value.error, work));
    const vout = vRes.value.value;
    if (!work.spend(vout.workUnits)) return err(work.failure as ModelingError);
    return ok(
      assembleBakeOutput({
        params,
        detailSlots: prepared.detailSlots,
        detailTriangles: prepared.detailTriangles,
        baseTriangles: 0,
        bvhNodes: baker.nodes,
        hardEdges: prepared.hardEdgesCount,
        heightRange: encoding.heightRange,
        positionBounds: encoding.positionBounds,
        values: vout.values,
        covered: vout.covered,
        curvatureRange: vout.curvatureRange,
        bleed: [],
        stack: { samples: 0, conflicts: 0, maxAngle: 0, maxHeight: 0, face: -1 },
        handedness: { samples: 0, face: -1 },
        groupReports: vout.groups,
      }),
    );
  }

  let texResult = filtered;
  if (texResult === undefined) {
    const assembled = assembleTexture(prepared, parts);
    if (!assembled.ok) return assembled;
    texResult = finishTexture(prepared, assembled.value);
  }
  const counts = new Float64Array(groups.length * GROUP_COUNTERS);
  for (const part of parts) {
    for (let i = 0; i < counts.length; i++)
      counts[i] = (counts[i] as number) + (part.counts[i] as number);
  }
  const clustered = rustBakeClusterFindingsFull(baker.handle, counts, concatFindings(parts));
  if (!clustered.ok) return err(modelingError('model-internal', clustered.error.reason));
  const analytic = analyticReport(prepared, counts);
  return ok(
    assembleBakeOutput({
      params,
      detailSlots: prepared.detailSlots,
      detailTriangles: prepared.detailTriangles,
      baseTriangles: prepared.atlas === undefined ? 0 : prepared.atlas.surface.indices.length / 3,
      bvhNodes: baker.nodes,
      hardEdges: prepared.hardEdgesCount,
      heightRange: encoding.heightRange,
      positionBounds: encoding.positionBounds,
      values: texResult.values,
      covered: texResult.covered,
      curvatureRange: texResult.curvatureRange,
      bleed: texResult.bleed,
      stack: texResult.stack,
      handedness: texResult.handedness,
      groupReports: clustered.value,
      ...(analytic === undefined ? {} : { analytic }),
    }),
  );
}

function runSingleShotRustBake(
  baseFxem: Uint8Array,
  detailFxem: Uint8Array,
  baseSurface: BakeSurface | undefined,
  detailSurface: BakeSurface,
  params: BakeJobParams,
  rustParams: RustBakeFullParams,
  work: WorkMeter,
): Result<BackendOutput<'bake'>, ModelingError> {
  const remaining = Math.max(0, work.budget - work.units);
  const res = rustBakeRunFull(
    baseFxem,
    detailFxem,
    toRustSurface(baseSurface),
    toRustSurface(detailSurface) as RustBakeSurfaceInput,
    rustParams,
    remaining,
  );
  if (!res.ok) return err(modelingError('model-internal', res.error.reason));
  if (!res.value.ok) return err(mapRustBakeError(res.value.error, work));
  const out = res.value.value;
  if (!work.spend(out.workUnits)) return err(work.failure as ModelingError);
  const { stack, handedness } = unpackStackTuple(out.stack);
  return ok(
    assembleBakeOutput({
      params,
      detailSlots: detailSurface.slots,
      detailTriangles: out.detailTriangles,
      baseTriangles: out.baseTriangles,
      bvhNodes: out.bvhNodes,
      hardEdges: out.hardEdges,
      heightRange: out.heightRange,
      positionBounds: {
        min: [...out.positionBounds.min] as Tuple3,
        max: [...out.positionBounds.max] as Tuple3,
      },
      values: out.values,
      covered: out.covered,
      curvatureRange: out.curvatureRange,
      bleed: out.bleed,
      stack,
      handedness,
      groupReports: out.groups,
    }),
  );
}

/** Run the complete CPU bake job in Rust (`mk_bake_run_full`, or phased when analytic NURBS is enabled). */
export function runBakeJob(
  request: ComputeJobRequest<'bake'>,
  work: WorkMeter,
): Result<BackendOutput<'bake'>, ModelingError> {
  if (!work.spend(0)) return err(work.failure as ModelingError);
  if (request.params.analytic !== undefined) {
    const prepared = prepareBake(request, work);
    if (!prepared.ok) return prepared;
    try {
      if (request.params.target === 'vertex') return finishBake(prepared.value, [], work);
      const rows = bakeRows(prepared.value, allRows(request.params), work);
      if (!rows.ok) return rows;
      return finishBake(prepared.value, [rows.value], work);
    } finally {
      prepared.value.baker.dispose();
    }
  }

  const prep = prepareSurfaces(request, { allowMissingUv: false, validateTexture: true });
  if (!prep.ok) return prep;
  const { baseFxem, detailFxem, baseSurface, detailSurface, resample } = prep.value;
  const rustParams = buildRustBakeParams(request.params, detailSurface.slots, resample);
  return runSingleShotRustBake(
    baseFxem,
    detailFxem,
    baseSurface,
    detailSurface,
    request.params,
    rustParams,
    work,
  );
}

const ALIVE = 0x80000000;

function resolveNormalMode(
  normals: NormalMode | BakeJobNormals,
): Result<NormalMode, ModelingError> {
  if (normals.mode !== 'transfer') return ok(normals);
  if (typeof normals.from !== 'string') return ok({ ...normals, from: normals.from });
  const from = fromBase64(normals.from);
  if (from === undefined) {
    return err(
      modelingError('model-invalid-argument', 'a transfer source in job params is base64 FXEM', {}),
    );
  }
  return ok({ ...normals, from });
}

/** Export a bake surface directly from a live `RustEditMeshStore` (zero JS `EditMesh` sync). */
export function bakeSurfaceFromRustStore(
  store: RustEditMeshStore,
  normals: NormalMode | BakeJobNormals,
): Result<BakeSurface, ModelingError> {
  const mode = resolveNormalMode(normals);
  if (!mode.ok) return mode;
  if (!canExportInRust({ normals: mode.value })) {
    return err(
      modelingError('model-precondition', 'rust bake surface export supports this normal mode', {
        mode: mode.value.mode,
      }),
    );
  }
  const exported = rustStoreExportMesh(store, { normals: mode.value }, false);
  if (!exported.ok) return exported;
  const asset = exported.value.mesh;
  const attributes = unpackInterleavedVertexAttributes(
    asset.vertices,
    deriveVertexLayoutProjection(asset.attributes),
  ) as Record<string, Float32Array> | undefined;
  if (
    attributes?.position === undefined ||
    attributes.normal === undefined ||
    attributes.tangent === undefined ||
    attributes.uv === undefined ||
    asset.indices === undefined
  ) {
    return err(
      modelingError(
        'model-degenerate',
        'the exported mesh carries position, normal, tangent, uv',
        {},
      ),
    );
  }
  const slots = exported.value.report.materialSlots;
  const slotIndex = new Map(slots.map((name, i) => [name, i]));
  const v = store.views();
  const triangleSlot = Int32Array.from(exported.value.sidecar.triangleFace, (f) => {
    const name = store.materialNames[v.fMaterial[f] ?? 0] ?? 'Default';
    return slotIndex.get(name) as number;
  });
  return ok({
    position: attributes.position,
    normal: attributes.normal,
    tangent: attributes.tangent,
    uv: attributes.uv,
    indices: Uint32Array.from(asset.indices),
    vertexCorner: exported.value.sidecar.vertexCorner,
    triangleSlot,
    triangleFace: Int32Array.from(exported.value.sidecar.triangleFace),
    slots,
  });
}

function storeHasCompleteUv0(store: RustEditMeshStore): boolean {
  const uv0 = store.channelViews('uv0');
  if (uv0 === undefined) return false;
  const v = store.views();
  for (let f = 0; f < v.faceHighWater; f++) {
    if (((v.fGen[f] ?? 0) & ALIVE) === 0) continue;
    const start = v.fHalf[f] ?? NONE;
    if (start === NONE) continue;
    let h = start;
    do {
      if ((uv0.set[h] ?? 0) === 0) return false;
      h = v.hNext[h] ?? NONE;
    } while (h !== start && h !== NONE);
  }
  return true;
}

function projectFaceBoxUvOnStore(
  v: ReturnType<RustEditMeshStore['views']>,
  start: number,
  writes: [number, number, number][],
): void {
  const halves: number[] = [];
  const pts: Tuple3[] = [];
  let h = start;
  do {
    halves.push(h);
    const vid = v.hVert[h] ?? 0;
    pts.push([v.pos[vid * 3] ?? 0, v.pos[vid * 3 + 1] ?? 0, v.pos[vid * 3 + 2] ?? 0]);
    h = v.hNext[h] ?? NONE;
  } while (h !== start && h !== NONE);
  const n = newell(pts);
  const ax = Math.abs(n[0]);
  const ay = Math.abs(n[1]);
  const az = Math.abs(n[2]);
  const [i, j] = ax >= ay && ax >= az ? [1, 2] : ay >= az ? [2, 0] : [0, 1];
  for (let k = 0; k < halves.length; k++) {
    const p = pts[k] as Tuple3;
    writes.push([halves[k] as number, p[i] as number, p[j] as number]);
  }
}

function ensureDetailUvOnRustStore(
  detailStore: RustEditMeshStore,
): Result<{ readonly store: RustEditMeshStore; readonly owned: boolean }, ModelingError> {
  if (storeHasCompleteUv0(detailStore)) return ok({ store: detailStore, owned: false });
  const cloned = detailStore.rustMesh.clone();
  if (!cloned.ok) return err(kernelErrorToModelingError(cloned.error));
  const copy = adoptRustMesh(cloned.value, {
    tags: detailStore.tagNames,
    labels: detailStore.labelNames,
    roles: detailStore.roleNames,
    materials: detailStore.materialNames,
  });
  const v = copy.views();
  const writes: [number, number, number][] = [];
  for (let f = 0; f < v.faceHighWater; f++) {
    if (((v.fGen[f] ?? 0) & ALIVE) === 0) continue;
    const start = v.fHalf[f] ?? NONE;
    if (start !== NONE) projectFaceBoxUvOnStore(v, start, writes);
  }
  for (const [h, u, w] of writes) copy.setCorner('uv0', h, [u, w]);
  return ok({ store: copy, owned: true });
}

/** Preflight cage plan directly from live `RustEditMeshStore`s (`mk_bake_cage_plan_meshes`). */
export function resolveBakeCagePlanMeshes(
  baseStore: RustEditMeshStore,
  detailStore: RustEditMeshStore,
  params: BakeJobParams,
  options?: { readonly allowMissingUv?: boolean },
): Result<PreparedCagePlan, ModelingError> {
  const invalid = invalidParams(params, 2);
  if (invalid !== undefined) return err(invalid);
  const ensured = ensureDetailUvOnRustStore(detailStore);
  if (!ensured.ok) return ensured;
  const effDetail = ensured.value.store;
  try {
    const detailSurface = bakeSurfaceFromRustStore(effDetail, params.detailNormals);
    if (!detailSurface.ok) return detailSurface;
    let baseSurface: BakeSurface | undefined;
    if (params.target === 'texture') {
      const surface = bakeSurfaceFromRustStore(baseStore, params.baseNormals);
      if (!surface.ok) {
        if (options?.allowMissingUv !== true) {
          const cause = surface.error;
          return err(
            modelingError(
              cause.code,
              cause.expected,
              { ...cause.detail, input: 'base' },
              'give the base complete uv0 (m.uv.auto or m.uv.unwrap + m.uv.pack) before baking',
            ),
          );
        }
      } else {
        baseSurface = surface.value;
      }
    }
    const rustParams = buildRustBakeParams(params, detailSurface.value.slots, undefined);
    const res = rustBakeCagePlanMeshes(baseStore.rustMesh, effDetail.rustMesh, {
      baseSurface: toRustSurface(baseSurface),
      detailSurface: toRustSurface(detailSurface.value) as RustBakeSurfaceInput,
      params: rustParams,
    });
    if (!res.ok) return err(modelingError('model-internal', res.error.reason));
    if (!res.value.ok) return err(mapRustBakeError(res.value.error));
    const plan = res.value.value;
    const groups: GroupBake[] = plan.groups.map((g) => ({
      id: g.id,
      offset: g.offset,
      maxRay: g.maxRay,
      direction: g.direction as BakeDirection,
      map: new Int32Array(0),
      solidMap: new Int32Array(0),
      triangles: g.triangles,
      aoDistance: g.aoDistance,
      thicknessDistance: g.thicknessDistance,
      steep: g.steep,
      stray: new Uint8Array(0),
      strayParts: g.strayParts,
      strayGap: g.strayGap,
      strayInfo: g.strayInfo.map((s) => ({
        gap: s.gap,
        faces: [...s.faces],
        bounds: { min: [...s.bounds.min] as Tuple3, max: [...s.bounds.max] as Tuple3 },
      })),
      extendedReach: g.extendedReach,
      samples: 0,
      rayHits: 0,
      nearest: 0,
      clipped: 0,
      strayHits: 0,
      analyticSamples: 0,
      raySamples: 0,
      branches: { cage: 0, base: 0, extended: 0, flat: 0 },
    }));
    return ok({
      groups,
      ids: groups.map((g) => g.id),
      directions: groups.map((g) => g.direction),
      diagonal: plan.diagonal,
      encoding: {
        heightRange: plan.heightRange,
        positionBounds: {
          min: [...plan.positionBounds.min] as Tuple3,
          max: [...plan.positionBounds.max] as Tuple3,
        },
        params,
      },
      detailTriangles: plan.detailTriangles,
      uvReady: plan.uvReady,
    });
  } finally {
    if (ensured.value.owned) effDetail.dispose();
  }
}

function validateMeshBakeResample(
  detailStore: RustEditMeshStore,
  params: BakeJobParams,
  resampleData: Uint8Array | undefined,
): Result<
  (NonNullable<BakeJobParams['resample']> & { readonly data: Uint8Array }) | undefined,
  ModelingError
> {
  const resample =
    params.resample === undefined || resampleData === undefined
      ? undefined
      : { ...params.resample, data: resampleData };
  if (
    resample !== undefined &&
    (!(resample.width >= 1 && resample.height >= 1) ||
      resample.data.length !== resample.width * resample.height * 4)
  ) {
    return err(
      modelingError('model-invalid-argument', 'the resample texels are width x height x 4 bytes', {
        width: resample.width,
        height: resample.height,
        bytes: resample.data.length,
      }),
    );
  }
  if (params.maps.includes('resample') && !storeHasCompleteUv0(detailStore)) {
    return err(
      modelingError(
        'model-precondition',
        'a resample bake reads the detail uv0 on every face',
        {},
        'unwrap or project the detail before baking its texture',
      ),
    );
  }
  return ok(resample);
}

function attachAnalyticMeshAndFinish(
  prepared: PreparedBake,
  session: RustBakePreparedSession,
  effDetail: RustEditMeshStore,
  params: BakeJobParams,
  work: WorkMeter,
): Result<BackendOutput<'bake'>, ModelingError> {
  if (prepared.atlas !== undefined && params.analytic !== undefined) {
    const req = params.analytic;
    const aRes = rustBakeAnalyticAttachMesh(session.handle, effDetail.rustMesh, {
      domain: req.domain,
      detailDomain: req.detailDomain,
      patches: req.patches.map((p) => ({
        name: p.name,
        surface: p.surface,
        chord: p.chord,
        angle: p.angle,
      })),
      heightBits: params.height.bits,
      verify: req.verify,
      budgetLimit: Math.max(0, work.budget - work.units),
    });
    if (!aRes.ok) return err(modelingError('model-internal', aRes.error.reason));
    if (!aRes.value.ok) return err(mapRustBakeError(aRes.value.error, work));
    if (!work.spend(aRes.value.value.workUnits)) return err(work.failure as ModelingError);
    const withAnalytic: PreparedBake = { ...prepared, analytic: aRes.value.value };
    const rows = bakeRows(withAnalytic, allRows(params), work);
    if (!rows.ok) return rows;
    return finishBake(withAnalytic, [rows.value], work);
  }
  if (params.target === 'vertex') return finishBake(prepared, [], work);
  const rows = bakeRows(prepared, allRows(params), work);
  if (!rows.ok) return rows;
  return finishBake(prepared, [rows.value], work);
}

function resolveMeshBakeBaseSurface(
  baseStore: RustEditMeshStore,
  params: BakeJobParams,
): Result<BakeSurface | undefined, ModelingError> {
  if (params.target !== 'texture') return ok(undefined);
  const surface = bakeSurfaceFromRustStore(baseStore, params.baseNormals);
  if (surface.ok) return ok(surface.value);
  const cause = surface.error;
  return err(
    modelingError(
      cause.code,
      cause.expected,
      { ...cause.detail, input: 'base' },
      'give the base complete uv0 (m.uv.auto or m.uv.unwrap + m.uv.pack) before baking',
    ),
  );
}

/**
 * Run a complete CPU texture bake directly on live `RustEditMeshStore` handles,
 * eliminating JS `decodeSnapshot` and JS `exportMesh`. Non-analytic texture bakes run in
 * a single `mk_bake_run_full` call so high-resolution (e.g. 2048x2048) intermediate
 * Float64 texel accumulators never round-trip across the WASM boundary.
 */
export function runBakeJobMeshes(
  baseStore: RustEditMeshStore,
  detailStore: RustEditMeshStore,
  params: BakeJobParams,
  resampleData: Uint8Array | undefined,
  work: WorkMeter,
  preEncodedFxem?: { readonly baseFxem: Uint8Array; readonly detailFxem: Uint8Array },
): Result<BackendOutput<'bake'>, ModelingError> {
  if (!work.spend(0)) return err(work.failure as ModelingError);
  const invalid = invalidParams(params, resampleData === undefined ? 2 : 3);
  if (invalid !== undefined) return err(invalid);
  const resampleRes = validateMeshBakeResample(detailStore, params, resampleData);
  if (!resampleRes.ok) return resampleRes;
  const ensured = ensureDetailUvOnRustStore(detailStore);
  if (!ensured.ok) return ensured;
  const effDetail = ensured.value.store;
  try {
    const detailSurface = bakeSurfaceFromRustStore(effDetail, params.detailNormals);
    if (!detailSurface.ok) return detailSurface;
    const baseSurface = resolveMeshBakeBaseSurface(baseStore, params);
    if (!baseSurface.ok) return baseSurface;
    const rustParams = buildRustBakeParams(params, detailSurface.value.slots, resampleRes.value);
    if (
      params.target === 'texture' &&
      params.analytic === undefined &&
      preEncodedFxem !== undefined
    ) {
      return runSingleShotRustBake(
        preEncodedFxem.baseFxem,
        preEncodedFxem.detailFxem,
        baseSurface.value,
        detailSurface.value,
        params,
        rustParams,
        work,
      );
    }
    const res = rustBakePrepareMeshes(baseStore.rustMesh, effDetail.rustMesh, {
      baseSurface: toRustSurface(baseSurface.value),
      detailSurface: toRustSurface(detailSurface.value) as RustBakeSurfaceInput,
      params: rustParams,
      budgetLimit: Math.max(0, work.budget - work.units),
    });
    if (!res.ok) return err(modelingError('model-internal', res.error.reason));
    if (!res.value.ok) return err(mapRustBakeError(res.value.error, work));
    const session = res.value.value;
    if (!work.spend(session.workUnits)) {
      rustBakeDisposeFull(session.handle);
      return err(work.failure as ModelingError);
    }
    const prepared = buildPreparedFromSession(
      params,
      session,
      baseSurface.value,
      detailSurface.value,
      new EditMesh(),
    );
    try {
      return attachAnalyticMeshAndFinish(prepared, session, effDetail, params, work);
    } finally {
      prepared.baker.dispose();
    }
  } finally {
    if (ensured.value.owned) effDetail.dispose();
  }
}

function buildPreparedFromSession(
  params: BakeJobParams,
  session: RustBakePreparedSession,
  baseSurface: BakeSurface | undefined,
  detailSurface: BakeSurface,
  baseMesh: EditMesh,
): PreparedBake {
  const groups: GroupBake[] = session.groups.map((g) => {
    let stray = new Uint8Array(0);
    if (g.strayParts > 0) {
      const strayFaces = new Set<number>();
      for (const s of g.strayInfo) for (const f of s.faces) strayFaces.add(f);
      stray = new Uint8Array(session.detailTriangles);
      for (let i = 0; i < g.solidMap.length; i++) {
        const dt = g.solidMap[i] as number;
        const face = detailSurface.triangleFace[dt % detailSurface.triangleFace.length] as number;
        if (strayFaces.has(face)) stray[dt] = 1;
      }
    }
    const map = g.map;
    const solidMap = g.solidMap.length === map.length ? map : g.solidMap;
    return {
      id: g.id,
      offset: g.offset,
      maxRay: g.maxRay,
      direction: g.direction as BakeDirection,
      map,
      solidMap,
      triangles: g.triangles,
      aoDistance: g.aoDistance,
      thicknessDistance: g.thicknessDistance,
      steep: g.steep,
      stray,
      strayParts: g.strayParts,
      strayGap: g.strayGap,
      strayInfo: g.strayInfo.map((s) => ({
        gap: s.gap,
        faces: [...s.faces],
        bounds: { min: [...s.bounds.min] as Tuple3, max: [...s.bounds.max] as Tuple3 },
      })),
      extendedReach: g.extendedReach,
      samples: 0,
      rayHits: 0,
      nearest: 0,
      clipped: 0,
      strayHits: 0,
      analyticSamples: 0,
      raySamples: 0,
      branches: { cage: 0, base: 0, extended: 0, flat: 0 },
    };
  });
  const directions = groups.map((g) => g.direction);
  const triangles: BaseTriangles = {
    position: baseSurface === undefined ? baseMesh.pos : baseSurface.position,
    indices: baseSurface === undefined ? new Uint32Array(0) : baseSurface.indices,
    group: session.baseTriGroup,
    averaged: session.baseAveraged,
    shading: session.baseShading,
    face: session.baseFace,
    tagged: session.baseTagged,
  };
  const encoding: Encoding = {
    heightRange: session.heightRange,
    positionBounds: {
      min: [...session.positionBounds.min] as Tuple3,
      max: [...session.positionBounds.max] as Tuple3,
    },
    params,
  };
  const baker = new Baker(
    session.handle,
    session.bvhNodes,
    detailSurface,
    params,
    groups,
    session.detailFaceNormals,
    session.detailFloater,
    session.eps,
    session.rays,
  );
  const atlas: PreparedBake['atlas'] =
    baseSurface === undefined
      ? undefined
      : {
          surface: baseSurface,
          islands: session.islands,
          charts: session.charts,
          tiles: session.tiles,
        };
  return {
    params,
    baker,
    groups,
    base: baseMesh,
    detailSlots: detailSurface.slots,
    detailTriangles: session.detailTriangles,
    directions,
    triangles,
    hardEdgesCount: session.hardEdgesCount,
    encoding,
    ...(atlas === undefined ? {} : { atlas }),
  };
}

/** @internal Bake phases for parallel Workers (`bakeMapsParallel`). */
export const bakePhases = { prepare: prepareBake, rows: bakeRows, all: allRows } as const;

/** CPU bake compute backend (single-authority Rust WASM execution). */
export const tsBakeBackend: ComputeBackend = {
  name: 'ts',
  identity: `${TS_BACKEND_IDENTITY}/rust-wasm/1`,
  supports: (kind: ComputeJobKind) => kind === 'bake',
  quality: () => 'baseline',
  run(request, work) {
    return runBakeJob(request as ComputeJobRequest<'bake'>, work) as never;
  },
};
