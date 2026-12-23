import { RENDER_WGSL_ASSETS } from '@forgeax/engine-shader';

// Automatic synchronization of ECS `Terrain` heightfield entities onto `KernelSceneSource`
// using GPU-baked `rgba16float` `2d-array` layer textures (`KernelTerrainLayerBaker`) aligned
// with `@forgeax/engine-shader` `terrain-surface.wgsl`, `terrain-detail-surface.wgsl`, and
// `terrain-id-surface.wgsl` (>4 layers, detail maps, height blending, and material-ID encoding),
// plus submitted-section extraction for `querySubmittedTerrainHeight`.

import {
  type AssetHandle,
  type MaterialAsset,
  type MaterialValue,
  materialValuesToLinearRuntime,
  type TerrainAsset,
  type TextureAsset,
} from '@forgeax/engine-types';
import type {
  KernelCustomMaterialLayoutEntry,
  KernelResourceKey,
  KernelSceneSource,
  KernelStandardRenderObjectInput,
} from '../../core-index.js';
import {
  buildKernel4BglCustomCardCaptureWgsl,
  buildKernel4BglCustomSurfaceProgram,
} from '../../pipeline/shaders.js';
import {
  type BakedTerrainLayerArrays,
  KernelTerrainLayerBaker,
  type TerrainBakeLayerInput,
  type TerrainBakeSourceImage,
  type TerrainLayerBakeHostAdapter,
} from './layers.js';

export interface SubmittedTerrainSurfaceLike {
  readonly vertices: number;
  readonly width: number;
  readonly lod: number;
  readonly neighbors: readonly number[];
  readonly textureWidth: number;
  readonly textureHeight: number;
  readonly sectionIndex: number;
  readonly heights: Uint8Array;
}

export type SubmittedTerrainSectionLike = Readonly<
  Record<'entity' | 'section' | 'asset' | 'version', number>
> & {
  readonly surface: SubmittedTerrainSurfaceLike;
  readonly translation: readonly [number, number, number];
  readonly sectionOrigin: readonly [number, number];
};

type SubmittedTerrainSection = SubmittedTerrainSectionLike;

export interface KernelTerrainRuntimeHooks {
  readonly Terrain: { readonly name: string };
  readonly Transform: unknown;
  readonly GlobalTransform: unknown;
  readonly ShadowParticipation: unknown;
  readonly runtimeAssetReference: (reg: unknown, guid: string) => number | undefined;
  readonly terrainHeightAtlas: (asset: TerrainAsset) => {
    readonly tileColumns: number;
    readonly tileRows: number;
  };
  readonly terrainHeightMipOffset: (w: number, h: number, mips: number) => number;
  readonly parseKtx2: (
    bytes: Uint8Array,
  ) => { readonly ok: true; readonly value: unknown } | { readonly ok: false };
  readonly transcodeKtx2: (
    parsed: unknown,
    fmt: 'rgba8unorm',
  ) => Promise<
    | {
        readonly ok: true;
        readonly value: {
          readonly mips: readonly {
            readonly width: number;
            readonly height: number;
            readonly data: Uint8Array;
          }[];
        };
      }
    | { readonly ok: false }
  >;
  readonly transcodeBasis: (
    bytes: Uint8Array,
    fmt: 'rgba8unorm',
  ) => Promise<
    | {
        readonly ok: true;
        readonly value: {
          readonly mips: readonly {
            readonly width: number;
            readonly height: number;
            readonly data: Uint8Array;
          }[];
        };
      }
    | { readonly ok: false }
  >;
}

let TERRAIN_HOOKS!: KernelTerrainRuntimeHooks;
export function configureKernelTerrainHooks(hooks: KernelTerrainRuntimeHooks): void {
  TERRAIN_HOOKS = hooks;
}
export function getKernelTerrainHooks(): KernelTerrainRuntimeHooks {
  return TERRAIN_HOOKS;
}

type World = {
  readonly assets?: unknown;
  readonly components: { resolve(name: string): unknown };
  query(spec: unknown): {
    readonly ok: boolean;
    readonly value: {
      forEach(
        fn: (row: { readonly entity: number; get(c: unknown): { readonly asset: number } }) => void,
      ): void;
    };
  };
  get(
    entity: unknown,
    comp: unknown,
  ):
    | {
        readonly ok: true;
        readonly value: {
          readonly world: Float32Array;
          readonly pos: Float32Array;
          readonly cast?: boolean;
          readonly receive?: boolean;
        };
      }
    | { readonly ok: false };
};

const TERRAIN_ENTITY_BASE = 0x3000_0000;
const TERRAIN_WEIGHTS_SHADER_KEY = 'ecs.terrain:baked-weights-4bgl';
const TERRAIN_IDS_SHADER_KEY = 'ecs.terrain:baked-ids-4bgl';
const TERRAIN_WEIGHTS_CARD_SHADER_KEY = 'ecs.terrain:baked-weights-4bgl:card';
const TERRAIN_IDS_CARD_SHADER_KEY = 'ecs.terrain:baked-ids-4bgl:card';
const TERRAIN_DEFAULT_WHITE_KEY = 'ecs.terrain:default-white';
const TERRAIN_DEFAULT_DETAIL_KEY = 'ecs.terrain:default-detail';
const TERRAIN_DEFAULT_WEIGHT_KEY = 'ecs.terrain:default-weight';
const TERRAIN_BAKED_EXTRA_VEC4_COUNT = 4;

const TERRAIN_BAKED_CUSTOM_LAYOUT: readonly KernelCustomMaterialLayoutEntry[] = [
  { binding: 1, visibility: 'fragment', kind: 'texture-2d' },
  { binding: 2, visibility: 'fragment', kind: 'sampler-filtering' },
  { binding: 3, visibility: 'fragment', kind: 'texture-2d' },
  { binding: 4, visibility: 'fragment', kind: 'texture-2d' },
  { binding: 5, visibility: 'fragment', kind: 'texture-2d' },
  { binding: 6, visibility: 'fragment', kind: 'texture-2d' },
  { binding: 7, visibility: 'fragment', kind: 'texture-2d-array' },
  { binding: 8, visibility: 'fragment', kind: 'texture-2d-array' },
  { binding: 9, visibility: 'fragment', kind: 'texture-2d-array' },
  { binding: 10, visibility: 'fragment', kind: 'texture-2d-array' },
  { binding: 11, visibility: 'fragment', kind: 'sampler-filtering' },
];

const DEFAULT_LAYER_PALETTE: readonly (readonly [number, number, number])[] = [
  [0.42, 0.48, 0.32],
  [0.54, 0.46, 0.36],
  [0.46, 0.45, 0.43],
  [0.72, 0.72, 0.74],
];

const TERRAIN_BAKED_BINDINGS_WGSL = RENDER_WGSL_ASSETS['ecs/terrain/baked-bindings'];

const TERRAIN_LAYER_SAMPLING_WGSL = RENDER_WGSL_ASSETS['ecs/terrain/layer-sampling'];

/**
 * Builds the 4-BGL GPU-baked Terrain weights (+ optional detail map) shader aligned with
 * `@forgeax/engine-shader` `terrain-surface.wgsl` and `terrain-detail-surface.wgsl`.
 * Supports arbitrary >4 layer indices into the baked `rgba16float` `2d-array` textures.
 */
const TERRAIN_WEIGHTS_FS_SURFACE_WGSL = /* wgsl */ `
  var _trn_authored = _trn_authored_weights(in.uv);
  let _trn_metres = in.local_pos.xz;
  let _trn_ddx = dpdx(_trn_metres);
  let _trn_ddy = dpdy(_trn_metres);
  let _trn_freqs = u_mat.extra[0];
  let _trn_modes = u_mat.extra[1];
  let _trn_indices = u_mat.extra[2];
  let _trn_detail_p = u_mat.extra[3];

  if (_trn_detail_p.z > 0.5) {
    let _trn_det_uv = _trn_metres * _trn_detail_p.x;
    let _trn_det = textureSampleGrad(t_normal, terrainLayerSampler, _trn_det_uv, _trn_ddx * _trn_detail_p.x, _trn_ddy * _trn_detail_p.x);
    let _trn_bias = exp2((_trn_det * 2.0 - vec4<f32>(1.0)) * _trn_detail_p.y);
    var _trn_mod = _trn_authored;
    for (var _di = 0; _di < 4; _di = _di + 1) {
      let _al = i32(_trn_indices[_di]);
      if (_al >= 0 && _al < 4) {
        _trn_mod[_di] = _trn_mod[_di] * _trn_bias[_al];
      }
    }
    let _trn_tot = dot(_trn_mod, vec4<f32>(1.0));
    if (_trn_tot > 0.0) {
      _trn_authored = _trn_mod * (dot(_trn_authored, vec4<f32>(1.0)) / _trn_tot);
    }
  }

  var _trn_w = _trn_authored;
  var _trn_colors: array<vec4<f32>, 4>;
  var _trn_normals: array<vec4<f32>, 4>;
  var _trn_orms: array<vec3<f32>, 4>;
  var _trn_emissions: array<vec3<f32>, 4>;
  var _trn_hblend = false;

  for (var _i = 0; _i < 4; _i = _i + 1) {
    let _freq = _trn_freqs[_i];
    let _sample = _trn_layer(i32(_trn_indices[_i]), _trn_metres * _freq, _trn_ddx * _freq, _trn_ddy * _freq);
    _trn_colors[_i] = _sample.color;
    _trn_normals[_i] = _sample.normalHeight;
    _trn_orms[_i] = _sample.orm;
    _trn_emissions[_i] = _sample.emission;
    if (_trn_modes[_i] == 1.0) {
      _trn_w[_i] = clamp(_trn_authored[_i] * 2.0 - 1.0 + _sample.normalHeight.w, 0.0001, 1.0);
      _trn_hblend = true;
    }
    if (_trn_modes[_i] >= 2.0) {
      _trn_w[_i] = 0.0;
    }
  }

  let _trn_sum = _trn_w.x + _trn_w.y + _trn_w.z + _trn_w.w;
  if (_trn_hblend && _trn_sum > 0.0) {
    _trn_w = _trn_w / _trn_sum;
  }
  var _trn_def = select(0.0, 1.0, _trn_sum <= 1e-5);
  for (var _i = 0; _i < 4; _i = _i + 1) {
    if (_trn_modes[_i] == 2.0) {
      _trn_w = _trn_w * (1.0 - _trn_authored[_i]);
      _trn_def = _trn_def * (1.0 - _trn_authored[_i]);
      _trn_w[_i] = _trn_authored[_i];
    }
  }

  var _trn_col = vec4<f32>(1.0) * _trn_def;
  var _trn_nt_raw = vec3<f32>(0.0, 0.0, 1.0) * _trn_def;
  var _trn_ao = _trn_def;
  var _trn_rough = 0.5 * _trn_def;
  var _trn_metal = 0.0;
  var _trn_em = vec3<f32>(0.0);
  for (var _i = 0; _i < 4; _i = _i + 1) {
    let _wi = _trn_w[_i];
    _trn_col = _trn_col + _trn_colors[_i] * _wi;
    _trn_nt_raw = _trn_nt_raw + _trn_normals[_i].xyz * _wi;
    _trn_ao = _trn_ao + _trn_orms[_i].x * _wi;
    _trn_rough = _trn_rough + _trn_orms[_i].y * _wi;
    _trn_metal = _trn_metal + _trn_orms[_i].z * _wi;
    _trn_em = _trn_em + _trn_emissions[_i] * _wi;
  }

  let _trn_nt = select(vec3<f32>(0.0, 0.0, 1.0), normalize(_trn_nt_raw), dot(_trn_nt_raw, _trn_nt_raw) > 1e-8);
  let _trn_geom_n = select(-raw_n, raw_n, is_front);
  let _trn_t_raw = vec3<f32>(1.0, 0.0, 0.0) - _trn_geom_n * _trn_geom_n.x;
  let _trn_t = select(vec3<f32>(1.0, 0.0, 0.0), normalize(_trn_t_raw), dot(_trn_t_raw, _trn_t_raw) > 1e-6);
  let _trn_b = cross(_trn_geom_n, _trn_t);
  n = normalize(_trn_t * _trn_nt.x + _trn_b * _trn_nt.y + _trn_geom_n * _trn_nt.z);

  base = _trn_col.rgb;
  alpha = saturate(_trn_col.a);
  ao = saturate(_trn_ao);
  roughness = clamp(_trn_rough, 0.04, 1.0);
  metallic = saturate(_trn_metal);
  emissive = _trn_em;
`;

function buildTerrainBakedWeights4BglShader(forwardExtras = true) {
  return buildKernel4BglCustomSurfaceProgram({
    skinned: false,
    forwardExtras,
    extraVec4Count: TERRAIN_BAKED_EXTRA_VEC4_COUNT,
    extraGroup1BindingsWgsl: TERRAIN_BAKED_BINDINGS_WGSL,
    helperWgsl: TERRAIN_LAYER_SAMPLING_WGSL,
    fsSurfaceWgsl: TERRAIN_WEIGHTS_FS_SURFACE_WGSL,
  });
}

function buildTerrainBakedWeightsCardCaptureShader() {
  return buildKernel4BglCustomCardCaptureWgsl({
    skinned: false,
    extraVec4Count: TERRAIN_BAKED_EXTRA_VEC4_COUNT,
    extraGroup1BindingsWgsl: TERRAIN_BAKED_BINDINGS_WGSL,
    helperWgsl: TERRAIN_LAYER_SAMPLING_WGSL,
    fsSurfaceWgsl: TERRAIN_WEIGHTS_FS_SURFACE_WGSL,
  });
}

const TERRAIN_IDS_FS_SURFACE_WGSL = /* wgsl */ `
  let _trn_size = textureDimensions(t_albedo, 0);
  let _trn_point = saturate(in.uv) * vec2<f32>(_trn_size - vec2<u32>(1u));
  let _trn_cell = min(vec2<u32>(_trn_point), max(_trn_size, vec2<u32>(2u)) - vec2<u32>(2u));
  let _trn_local = _trn_point - vec2<f32>(_trn_cell);
  var _trn_offsets = array<vec2<u32>, 3>(vec2<u32>(0u), vec2<u32>(1u, 0u), vec2<u32>(0u, 1u));
  var _trn_bary = vec3<f32>(1.0 - _trn_local.x - _trn_local.y, _trn_local.x, _trn_local.y);
  if (_trn_local.x + _trn_local.y > 1.0) {
    _trn_offsets = array<vec2<u32>, 3>(vec2<u32>(1u), vec2<u32>(0u, 1u), vec2<u32>(1u, 0u));
    _trn_bary = vec3<f32>(_trn_local.x + _trn_local.y - 1.0, 1.0 - _trn_local.x, 1.0 - _trn_local.y);
  }
  var _trn_ids = array<u32, 3>(255u, 255u, 255u);
  var _trn_weights = vec3<f32>(0.0);
  for (var _v = 0; _v < 3; _v = _v + 1) {
    let _packed = vec4<u32>(round(textureLoad(t_albedo, vec2<i32>(_trn_cell + _trn_offsets[_v]), 0) * 255.0));
    let _blend = f32(_packed.z * 256u + _packed.w) / 65535.0;
    let _pair = vec2<u32>(_packed.x, _packed.y);
    let _pair_w = vec2<f32>(1.0 - _blend, _blend) * _trn_bary[_v];
    for (var _side = 0; _side < 2; _side = _side + 1) {
      if (_pair_w[_side] <= 0.0) { continue; }
      for (var _slot = 0; _slot < 3; _slot = _slot + 1) {
        if (_trn_ids[_slot] == _pair[_side] || _trn_weights[_slot] == 0.0) {
          _trn_ids[_slot] = _pair[_side];
          _trn_weights[_slot] = _trn_weights[_slot] + _pair_w[_side];
          break;
        }
      }
    }
  }

  let _trn_freq = u_mat.extra[0].x;
  let _trn_uv = in.local_pos.xz * _trn_freq;
  let _trn_ddx = dpdx(_trn_uv);
  let _trn_ddy = dpdy(_trn_uv);
  var _trn_col = vec4<f32>(0.0);
  var _trn_nt_raw = vec3<f32>(0.0);
  var _trn_orm = vec3<f32>(0.0);
  var _trn_em = vec3<f32>(0.0);
  for (var _slot = 0; _slot < 3; _slot = _slot + 1) {
    let _w = _trn_weights[_slot];
    if (_w <= 0.0) { continue; }
    if (_trn_ids[_slot] == 255u) {
      _trn_col = _trn_col + vec4<f32>(1.0) * _w;
      _trn_nt_raw = _trn_nt_raw + vec3<f32>(0.0, 0.0, 1.0) * _w;
      _trn_orm = _trn_orm + vec3<f32>(1.0, 0.5, 0.0) * _w;
    } else {
      let _layer = _trn_layer(i32(_trn_ids[_slot]), _trn_uv, _trn_ddx, _trn_ddy);
      _trn_col = _trn_col + _layer.color * _w;
      _trn_nt_raw = _trn_nt_raw + _layer.normalHeight.xyz * _w;
      _trn_orm = _trn_orm + _layer.orm * _w;
      _trn_em = _trn_em + _layer.emission * _w;
    }
  }

  let _trn_nt = select(vec3<f32>(0.0, 0.0, 1.0), normalize(_trn_nt_raw), dot(_trn_nt_raw, _trn_nt_raw) > 1e-8);
  let _trn_geom_n = select(-raw_n, raw_n, is_front);
  let _trn_t_raw = vec3<f32>(1.0, 0.0, 0.0) - _trn_geom_n * _trn_geom_n.x;
  let _trn_t = select(vec3<f32>(1.0, 0.0, 0.0), normalize(_trn_t_raw), dot(_trn_t_raw, _trn_t_raw) > 1e-6);
  let _trn_b = cross(_trn_geom_n, _trn_t);
  n = normalize(_trn_t * _trn_nt.x + _trn_b * _trn_nt.y + _trn_geom_n * _trn_nt.z);

  base = _trn_col.rgb;
  alpha = saturate(_trn_col.a);
  ao = saturate(_trn_orm.x);
  roughness = clamp(_trn_orm.y, 0.04, 1.0);
  metallic = saturate(_trn_orm.z);
  emissive = _trn_em;
`;

function buildTerrainBakedIds4BglShader(forwardExtras = true) {
  return buildKernel4BglCustomSurfaceProgram({
    skinned: false,
    forwardExtras,
    extraVec4Count: TERRAIN_BAKED_EXTRA_VEC4_COUNT,
    extraGroup1BindingsWgsl: TERRAIN_BAKED_BINDINGS_WGSL,
    helperWgsl: TERRAIN_LAYER_SAMPLING_WGSL,
    fsSurfaceWgsl: TERRAIN_IDS_FS_SURFACE_WGSL,
  });
}

function buildTerrainBakedIdsCardCaptureShader() {
  return buildKernel4BglCustomCardCaptureWgsl({
    skinned: false,
    extraVec4Count: TERRAIN_BAKED_EXTRA_VEC4_COUNT,
    extraGroup1BindingsWgsl: TERRAIN_BAKED_BINDINGS_WGSL,
    helperWgsl: TERRAIN_LAYER_SAMPLING_WGSL,
    fsSurfaceWgsl: TERRAIN_IDS_FS_SURFACE_WGSL,
  });
}

interface AssetSnapshotLike {
  read<T>(handle: number): { readonly ok: true; readonly value: T } | { readonly ok: false };
  dispose(): void;
}

interface AssetRegistryLike {
  findByGuid?(guid: string): AssetHandle | undefined;
  revision(
    handle: AssetHandle,
  ): { readonly ok: true; readonly value: number } | { readonly ok: false };
  snapshot(
    handle: AssetHandle,
  ): { readonly ok: true; readonly value: AssetSnapshotLike } | { readonly ok: false };
}

function getWorldAssetRegistry(world: World): AssetRegistryLike | undefined {
  const reg = (world as unknown as { readonly assets?: Partial<AssetRegistryLike> | null }).assets;
  return reg && typeof reg.snapshot === 'function' ? (reg as AssetRegistryLike) : undefined;
}

function resolveRegistryGuid(registry: AssetRegistryLike, guid: string): AssetHandle | undefined {
  if (!guid) return undefined;
  const viaRuntime = TERRAIN_HOOKS.runtimeAssetReference(registry, guid);
  if (viaRuntime !== undefined) return viaRuntime as AssetHandle;
  return registry.findByGuid?.(guid);
}

function readAssetSnapshot<T>(registry: AssetRegistryLike, handle: AssetHandle): T | undefined {
  const snapRes = registry.snapshot(handle);
  if (!snapRes.ok) return undefined;
  try {
    const readRes = snapRes.value.read<T>(Number(handle));
    return readRes.ok ? readRes.value : undefined;
  } finally {
    snapRes.value.dispose();
  }
}

function mergeTerrainMaterialParentChainValues(
  chain: readonly MaterialAsset[],
): Record<string, MaterialValue | null | undefined> {
  const mergedValues: Record<string, MaterialValue | null | undefined> = {};
  for (let i = chain.length - 1; i >= 0; i--) {
    const mat = chain[i];
    if (mat === undefined) continue;
    const params = (
      mat as {
        readonly parameters?: readonly { readonly name: string; readonly default?: unknown }[];
      }
    ).parameters;
    if (Array.isArray(params)) {
      for (const p of params) {
        if (p.default !== undefined && mergedValues[p.name] === undefined) {
          mergedValues[p.name] = p.default as MaterialValue;
        }
      }
    }
    if (mat.values !== undefined) {
      for (const [k, v] of Object.entries(mat.values)) {
        if (v !== undefined) mergedValues[k] = v;
      }
    }
  }
  return mergedValues;
}

function resolveMaterialWithParent(
  registry: AssetRegistryLike,
  ref: unknown,
): { readonly asset: MaterialAsset | undefined; readonly rev: string } {
  const leafHandle =
    typeof ref === 'number' && ref > 0
      ? (ref as unknown as AssetHandle)
      : typeof ref === 'string' && ref.length > 0
        ? resolveRegistryGuid(registry, ref)
        : undefined;
  if (leafHandle === undefined) return { asset: undefined, rev: '0' };

  const chain: MaterialAsset[] = [];
  const revs: number[] = [];
  const visited = new Set<number>();
  let cursor: number | undefined = Number(leafHandle);
  while (cursor !== undefined && !visited.has(cursor) && chain.length < 16) {
    visited.add(cursor);
    const revRes = registry.revision(cursor as unknown as AssetHandle);
    revs.push(revRes.ok ? revRes.value : 0);
    const mat = readAssetSnapshot<MaterialAsset>(registry, cursor as unknown as AssetHandle);
    if (mat === undefined || mat.kind !== 'material') break;
    chain.push(mat);
    const parentRef = (mat as { readonly parent?: unknown }).parent;
    if (typeof parentRef === 'string' && parentRef.length > 0) {
      const next = resolveRegistryGuid(registry, parentRef);
      cursor = next === undefined ? undefined : Number(next);
    } else if (typeof parentRef === 'number' && parentRef > 0) {
      cursor = parentRef;
    } else {
      cursor = undefined;
    }
  }
  if (chain.length === 0) return { asset: undefined, rev: '0' };
  if (chain.length === 1) return { asset: chain[0], rev: revs.join('/') };

  const mergedValues = mergeTerrainMaterialParentChainValues(chain);
  const head = chain[0];
  if (head === undefined) return { asset: undefined, rev: '0' };
  return {
    asset: { ...head, values: mergedValues } as MaterialAsset,
    rev: revs.join('/'),
  };
}

function extractTexHandle(registry: AssetRegistryLike, val: unknown): AssetHandle | undefined {
  if (typeof val === 'number' && val > 0) return val as unknown as AssetHandle;
  if (typeof val === 'string' && val.length > 0) return resolveRegistryGuid(registry, val);
  if (val !== null && val !== undefined && typeof val === 'object') {
    const rec = val as { readonly texture?: unknown; readonly guid?: unknown };
    if (typeof rec.texture === 'number' && rec.texture > 0) {
      return rec.texture as unknown as AssetHandle;
    }
    if (typeof rec.texture === 'string') return resolveRegistryGuid(registry, rec.texture);
    if (typeof rec.guid === 'string') return resolveRegistryGuid(registry, rec.guid);
  }
  return undefined;
}

interface DecodedTerrainKtx2 {
  readonly rev: number;
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
}

function resolveSourceImage(
  registry: AssetRegistryLike,
  val: unknown,
  decodedKtx2: Map<number, DecodedTerrainKtx2>,
  pendingKtx2: Set<string>,
  placeholderEncodedTextures: Set<number>,
  forceLinear: boolean,
): { readonly image: TerrainBakeSourceImage | undefined; readonly sig: string } {
  const handle = extractTexHandle(registry, val);
  if (handle === undefined) return { image: undefined, sig: 'none' };
  const num = Number(handle);
  const revRes = registry.revision(handle);
  if (!revRes.ok) return { image: undefined, sig: 'none' };
  const tex = readAssetSnapshot<TextureAsset>(registry, handle);
  if (tex === undefined || tex.kind !== 'texture' || tex.data.byteLength < 4) {
    return { image: undefined, sig: 'none' };
  }
  const srgb = !forceLinear && tex.colorSpace === 'srgb';
  const encoding = (tex as { readonly encoding?: string }).encoding;
  if (encoding === 'ktx2' || encoding === 'basis') {
    const cached = decodedKtx2.get(num);
    if (cached !== undefined && cached.rev === revRes.value) {
      placeholderEncodedTextures.delete(num);
      const key = `ktx2:${num}:${revRes.value}:${cached.width}x${cached.height}:${srgb ? 1 : 0}`;
      return {
        image: {
          key,
          width: cached.width,
          height: cached.height,
          data: cached.data,
          srgb,
        },
        sig: key,
      };
    }
    placeholderEncodedTextures.add(num);
    const jobKey = `${num}:${revRes.value}`;
    if (!pendingKtx2.has(jobKey)) {
      pendingKtx2.add(jobKey);
      const bytes = tex.data.slice();
      const targetRev = revRes.value;
      void (async () => {
        try {
          const parsed = TERRAIN_HOOKS.parseKtx2(bytes);
          const decoded = parsed.ok
            ? await TERRAIN_HOOKS.transcodeKtx2(parsed.value, 'rgba8unorm')
            : await TERRAIN_HOOKS.transcodeBasis(bytes, 'rgba8unorm');
          const mip0 = decoded.ok ? decoded.value.mips[0] : undefined;
          if (mip0 !== undefined) {
            decodedKtx2.set(num, {
              rev: targetRev,
              width: mip0.width,
              height: mip0.height,
              data: new Uint8Array(mip0.data),
            });
          }
        } finally {
          pendingKtx2.delete(jobKey);
        }
      })();
    }
    return { image: undefined, sig: `ktx2-pending:${num}:${revRes.value}` };
  }
  const shape = (
    tex as {
      readonly shape?: { readonly extent?: { readonly width: number; readonly height: number } };
    }
  ).shape;
  const width = shape?.extent?.width ?? (tex as { readonly width?: number }).width ?? 0;
  const height = shape?.extent?.height ?? (tex as { readonly height?: number }).height ?? 0;
  if (width <= 0 || height <= 0) return { image: undefined, sig: 'none' };
  const key = `tex:${num}:${revRes.value}:${width}x${height}:${srgb ? 1 : 0}`;
  return {
    image: {
      key,
      width,
      height,
      data: tex.data,
      srgb,
    },
    sig: key,
  };
}

function writeTopTwoLayerIdTexel(
  data: Uint8Array,
  o: number,
  weights: Float32Array | ArrayLike<number>,
  base: number,
  layerCount: number,
): void {
  let bestId = 255;
  let bestW = -1;
  let secondId = 255;
  let secondW = -1;
  for (let l = 0; l < layerCount; l++) {
    const w = Math.max(0, Number(weights[base + l] ?? 0));
    if (w > bestW) {
      secondId = bestId;
      secondW = bestW;
      bestId = l;
      bestW = w;
    } else if (w > secondW) {
      secondId = l;
      secondW = w;
    }
  }
  if (bestW <= 0) {
    data[o] = 255;
    data[o + 1] = 255;
    data[o + 2] = 0;
    data[o + 3] = 0;
    return;
  }
  const sum = bestW + Math.max(0, secondW);
  const blend = sum > 0 && secondW > 0 ? Math.round((secondW / sum) * 65535) : 0;
  data[o] = bestId;
  data[o + 1] = blend === 0 ? bestId : secondId;
  data[o + 2] = blend >>> 8;
  data[o + 3] = blend & 255;
}

function fillSectionIdWeightBytes(
  data: Uint8Array,
  weights: Float32Array,
  layerCount: number,
  totalCols: number,
  totalRows: number,
  secColStart: number,
  secRowStart: number,
  secCols: number,
  secRows: number,
): void {
  for (let rz = 0; rz < secRows; rz++) {
    const gz = Math.min(totalRows - 1, secRowStart + rz);
    for (let rx = 0; rx < secCols; rx++) {
      const gx = Math.min(totalCols - 1, secColStart + rx);
      const gi = gz * totalCols + gx;
      const o = (rz * secCols + rx) * 4;
      if (layerCount === 0 || weights.length < (gi + 1) * layerCount) {
        data[o] = 255;
        data[o + 1] = 255;
        data[o + 2] = 0;
        data[o + 3] = 0;
      } else {
        writeTopTwoLayerIdTexel(data, o, weights, gi * layerCount, layerCount);
      }
    }
  }
}

function writeFourSlotWeightTexel(
  data: Uint8Array,
  o: number,
  weights: Float32Array,
  base: number,
  layerCount: number,
  activeLayers: readonly number[],
): void {
  let sum = 0;
  let [w0, w1, w2, w3] = [0, 0, 0, 0];
  for (let slot = 0; slot < 4; slot++) {
    const layerIdx = activeLayers[slot] ?? -1;
    const w =
      layerIdx >= 0 && layerIdx < layerCount ? Math.max(0, Number(weights[base + layerIdx])) : 0;
    if (slot === 0) w0 = w;
    else if (slot === 1) w1 = w;
    else if (slot === 2) w2 = w;
    else w3 = w;
    sum += w;
  }
  if (sum <= 1e-5) return;
  const inv = 255 / sum;
  data[o] = Math.round(Math.min(255, w0 * inv));
  data[o + 1] = Math.round(Math.min(255, w1 * inv));
  data[o + 2] = Math.round(Math.min(255, w2 * inv));
  data[o + 3] = Math.round(Math.min(255, w3 * inv));
}

function fillSectionFourSlotWeightBytes(
  data: Uint8Array,
  weights: Float32Array,
  layerCount: number,
  totalCols: number,
  totalRows: number,
  secColStart: number,
  secRowStart: number,
  secCols: number,
  secRows: number,
  activeLayers: readonly number[],
): void {
  for (let rz = 0; rz < secRows; rz++) {
    const gz = Math.min(totalRows - 1, secRowStart + rz);
    for (let rx = 0; rx < secCols; rx++) {
      const gx = Math.min(totalCols - 1, secColStart + rx);
      const gi = gz * totalCols + gx;
      const o = (rz * secCols + rx) * 4;
      if (layerCount === 0 || weights.length < (gi + 1) * layerCount) {
        data[o] = 255;
      } else {
        writeFourSlotWeightTexel(data, o, weights, gi * layerCount, layerCount, activeLayers);
      }
    }
  }
}

function buildSectionWeightBytes(
  registry: AssetRegistryLike,
  asset: TerrainAsset,
  sectionIndex: number,
  secColStart: number,
  secRowStart: number,
  secCols: number,
  secRows: number,
  activeLayers: readonly number[],
  isIds: boolean,
): Uint8Array {
  const section = asset.sections?.[sectionIndex];
  const cookedHandle =
    section !== undefined && section.weightTexture !== undefined
      ? extractTexHandle(registry, section.weightTexture)
      : undefined;
  if (cookedHandle !== undefined) {
    const cookedTex = readAssetSnapshot<TextureAsset>(registry, cookedHandle);
    if (
      cookedTex !== undefined &&
      cookedTex.kind === 'texture' &&
      cookedTex.data.byteLength >= secCols * secRows * 4
    ) {
      return cookedTex.data.subarray(0, secCols * secRows * 4);
    }
  }

  const totalCols = Math.max(2, asset.columns | 0);
  const totalRows = Math.max(2, asset.rows | 0);
  const layerCount = Math.max(0, asset.layers.length);
  const weights = asset.weights;
  const data = new Uint8Array(secCols * secRows * 4);

  if (isIds) {
    fillSectionIdWeightBytes(
      data,
      weights,
      layerCount,
      totalCols,
      totalRows,
      secColStart,
      secRowStart,
      secCols,
      secRows,
    );
    return data;
  }

  fillSectionFourSlotWeightBytes(
    data,
    weights,
    layerCount,
    totalCols,
    totalRows,
    secColStart,
    secRowStart,
    secCols,
    secRows,
    activeLayers,
  );
  return data;
}

function buildTerrainWeightRgba(asset: TerrainAsset): Uint8Array {
  const cols = Math.max(2, asset.columns | 0);
  const rows = Math.max(2, asset.rows | 0);
  const layerCount = Math.max(0, asset.layers.length);
  const data = new Uint8Array(cols * rows * 4);
  const weights = asset.weights;
  for (let i = 0; i < cols * rows; i++) {
    const o = i * 4;
    if (layerCount <= 1 || weights.length < (i + 1) * layerCount) {
      data[o] = 255;
      data[o + 1] = 0;
      data[o + 2] = 0;
      data[o + 3] = 0;
      continue;
    }
    const base = i * layerCount;
    const w0 = Math.max(0, weights[base] ?? 0);
    const w1 = layerCount > 1 ? Math.max(0, weights[base + 1] ?? 0) : 0;
    const w2 = layerCount > 2 ? Math.max(0, weights[base + 2] ?? 0) : 0;
    const w3 = layerCount > 3 ? Math.max(0, weights[base + 3] ?? 0) : 0;
    const sum = w0 + w1 + w2 + w3;
    const inv = sum > 1e-5 ? 1 / sum : 0;
    if (inv === 0) {
      data[o] = 255;
    } else {
      data[o] = Math.round(Math.min(1, w0 * inv) * 255);
      data[o + 1] = Math.round(Math.min(1, w1 * inv) * 255);
      data[o + 2] = Math.round(Math.min(1, w2 * inv) * 255);
      data[o + 3] = Math.round(Math.min(1, w3 * inv) * 255);
    }
  }
  return data;
}

function buildTerrainSectionMeshData(
  asset: TerrainAsset,
  secColStart: number,
  secRowStart: number,
  secCols: number,
  secRows: number,
): {
  readonly vertices: Float32Array;
  readonly indices: Uint32Array;
  readonly boundsMin: readonly [number, number, number];
  readonly boundsMax: readonly [number, number, number];
} {
  const totalCols = Math.max(2, asset.columns | 0);
  const totalRows = Math.max(2, asset.rows | 0);
  const spacing = asset.spacing;
  const heights = asset.heights;
  const vertCount = secCols * secRows;
  const vertices = new Float32Array(vertCount * 12);
  let minY = Infinity;
  let maxY = -Infinity;

  const hAt = (x: number, z: number): number => {
    const cx = Math.max(0, Math.min(totalCols - 1, x));
    const cz = Math.max(0, Math.min(totalRows - 1, z));
    return heights[cz * totalCols + cx] ?? 0;
  };

  for (let rz = 0; rz < secRows; rz++) {
    const gz = Math.min(totalRows - 1, secRowStart + rz);
    for (let rx = 0; rx < secCols; rx++) {
      const gx = Math.min(totalCols - 1, secColStart + rx);
      const y = heights[gz * totalCols + gx] ?? 0;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;

      const hL = hAt(gx - 1, gz);
      const hR = hAt(gx + 1, gz);
      const hD = hAt(gx, gz - 1);
      const hU = hAt(gx, gz + 1);
      const spanX = (gx === 0 || gx === totalCols - 1 ? 1 : 2) * spacing;
      const spanZ = (gz === 0 || gz === totalRows - 1 ? 1 : 2) * spacing;
      const nx = (hL - hR) / spanX;
      const nz = (hD - hU) / spanZ;
      const nLen = Math.hypot(nx, 1, nz) || 1;

      const o = (rz * secCols + rx) * 12;
      // Local positions stay in Terrain-local metres continuous across sections.
      vertices[o] = gx * spacing;
      vertices[o + 1] = y;
      vertices[o + 2] = gz * spacing;
      vertices[o + 3] = nx / nLen;
      vertices[o + 4] = 1 / nLen;
      vertices[o + 5] = nz / nLen;
      vertices[o + 6] = rx / Math.max(1, secCols - 1);
      vertices[o + 7] = rz / Math.max(1, secRows - 1);
      vertices[o + 8] = 1;
      vertices[o + 9] = 0;
      vertices[o + 10] = 0;
      vertices[o + 11] = 1;
    }
  }

  const quadCount = (secCols - 1) * (secRows - 1);
  const indices = new Uint32Array(quadCount * 6);
  let w = 0;
  for (let z = 0; z < secRows - 1; z++) {
    for (let x = 0; x < secCols - 1; x++) {
      const a = z * secCols + x;
      const b = a + 1;
      const c = a + secCols;
      const d = c + 1;
      indices[w++] = a;
      indices[w++] = c;
      indices[w++] = b;
      indices[w++] = b;
      indices[w++] = c;
      indices[w++] = d;
    }
  }

  return {
    vertices,
    indices,
    boundsMin: [secColStart * spacing, Number.isFinite(minY) ? minY : 0, secRowStart * spacing],
    boundsMax: [
      (secColStart + secCols - 1) * spacing,
      Number.isFinite(maxY) ? maxY : 1,
      (secRowStart + secRows - 1) * spacing,
    ],
  };
}

function isIdentityWorldMat4(m: ArrayLike<number>): boolean {
  return (
    m[0] === 1 &&
    m[5] === 1 &&
    m[10] === 1 &&
    m[15] === 1 &&
    m[12] === 0 &&
    m[13] === 0 &&
    m[14] === 0 &&
    m[1] === 0 &&
    m[2] === 0 &&
    m[4] === 0 &&
    m[6] === 0 &&
    m[8] === 0 &&
    m[9] === 0
  );
}

function readEntityTranslation(world: World, entity: number): readonly [number, number, number] {
  const gt = world.get(entity, TERRAIN_HOOKS.GlobalTransform);
  if (gt.ok && gt.value.world.length >= 16 && !isIdentityWorldMat4(gt.value.world)) {
    return [gt.value.world[12] ?? 0, gt.value.world[13] ?? 0, gt.value.world[14] ?? 0];
  }
  const tr = world.get(entity, TERRAIN_HOOKS.Transform);
  if (tr.ok) {
    return [tr.value.pos[0] ?? 0, tr.value.pos[1] ?? 0, tr.value.pos[2] ?? 0];
  }
  if (gt.ok && gt.value.world.length >= 16) {
    return [gt.value.world[12] ?? 0, gt.value.world[13] ?? 0, gt.value.world[14] ?? 0];
  }
  return [0, 0, 0];
}

function extractSectionHeightBytes(
  registry: AssetRegistryLike,
  asset: TerrainAsset,
  sectionIndex: number,
  atlas: { readonly tileColumns: number; readonly tileRows: number },
): Uint8Array {
  const n = asset.subsectionVertices;
  const totalBytes = TERRAIN_HOOKS.terrainHeightMipOffset(n, n, Math.log2(n) + 1);
  const heights = new Uint8Array(totalBytes);
  const section = asset.sections?.[sectionIndex];
  const texHandle =
    section !== undefined && typeof section.heightTexture === 'number'
      ? (section.heightTexture as unknown as AssetHandle)
      : undefined;
  const tex =
    texHandle !== undefined ? readAssetSnapshot<TextureAsset>(registry, texHandle) : undefined;
  if (tex !== undefined && tex.kind === 'texture' && tex.data.byteLength > 0) {
    let sourceOffset = 0;
    let targetOffset = 0;
    for (let size = n; size >= 1; size /= 2) {
      const width = atlas.tileColumns * size;
      const x = (sectionIndex % atlas.tileColumns) * size;
      const z = Math.floor(sectionIndex / atlas.tileColumns) * size;
      for (let row = 0; row < size; row++) {
        const offset = sourceOffset + ((z + row) * width + x) * 4;
        if (offset + size * 4 <= tex.data.byteLength) {
          heights.set(tex.data.subarray(offset, offset + size * 4), targetOffset + row * size * 4);
        }
      }
      sourceOffset += width * atlas.tileRows * size * 4;
      targetOffset += size * size * 4;
    }
    return heights;
  }
  const view = new DataView(heights.buffer, heights.byteOffset, n * n * 4);
  const secX = Math.round((section?.x ?? 0) / asset.spacing);
  const secZ = Math.round((section?.z ?? 0) / asset.spacing);
  for (let iz = 0; iz < n; iz++) {
    for (let ix = 0; ix < n; ix++) {
      const gx = Math.max(0, Math.min(asset.columns - 1, secX + ix));
      const gz = Math.max(0, Math.min(asset.rows - 1, secZ + iz));
      view.setFloat32((iz * n + ix) * 4, asset.heights[gz * asset.columns + gx] ?? 0, true);
    }
  }
  return heights;
}

/**
 * Extracts submitted terrain section geometry facts from an ECS `World` for
 * `createTerrainReceiptOwner` so `querySubmittedTerrainHeight(receipt, request)` works on
 * `KernelRenderHost`.
 */
export function collectSubmittedTerrainSections(world: World): readonly SubmittedTerrainSection[] {
  const registry = getWorldAssetRegistry(world);
  if (registry === undefined) return [];
  const terrainComp = world.components.resolve(TERRAIN_HOOKS.Terrain.name) ?? TERRAIN_HOOKS.Terrain;
  const q = world.query({ read: [terrainComp] });
  if (!q.ok) return [];
  const out: SubmittedTerrainSection[] = [];
  q.value.forEach((row) => {
    const comp = row.get(terrainComp);
    const handle = comp.asset as unknown as AssetHandle;
    const revRes = registry.revision(handle);
    if (!revRes.ok) return;
    const asset = readAssetSnapshot<TerrainAsset>(registry, handle);
    if (asset === undefined || asset.kind !== 'terrain') return;
    const translation = readEntityTranslation(world, row.entity);
    const atlas = TERRAIN_HOOKS.terrainHeightAtlas(asset);
    const width = (asset.subsectionVertices - 1) * asset.spacing;
    const assetSections = asset.sections ?? [];
    for (let i = 0; i < assetSections.length; i++) {
      const section = assetSections[i];
      if (section === undefined) continue;
      out.push({
        entity: row.entity,
        section: i,
        asset: Number(handle),
        version: revRes.value,
        sectionOrigin: [section.x, section.z],
        translation,
        surface: {
          vertices: asset.subsectionVertices,
          width,
          lod: 0,
          neighbors: [0, 0, 0, 0],
          textureWidth: asset.subsectionVertices,
          textureHeight: asset.subsectionVertices,
          sectionIndex: 0,
          heights: extractSectionHeightBytes(registry, asset, i, atlas),
        },
      });
    }
  });
  return out;
}

interface TrackedTerrainSection {
  readonly sectionIndex: number;
  readonly meshKey: KernelResourceKey;
  readonly materialKey: KernelResourceKey;
  readonly weightTexKey: KernelResourceKey;
}

interface TrackedTerrainAsset {
  readonly meshRev: number;
  readonly stateKey: string;
  readonly detailTexKey: KernelResourceKey;
  readonly sections: readonly TrackedTerrainSection[];
}

interface PortableLayerTexSample {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
  readonly srgb: boolean;
}

function readPortableLayerTex(
  registry: AssetRegistryLike,
  val: unknown,
): PortableLayerTexSample | undefined {
  const handle = extractTexHandle(registry, val);
  if (handle === undefined) return undefined;
  const tex = readAssetSnapshot<TextureAsset>(registry, handle);
  if (tex === undefined || tex.kind !== 'texture' || tex.data.byteLength < 4) return undefined;
  const shape = (
    tex as {
      readonly shape?: { readonly extent?: { readonly width: number; readonly height: number } };
    }
  ).shape;
  const width = shape?.extent?.width ?? (tex as { readonly width?: number }).width ?? 0;
  const height = shape?.extent?.height ?? (tex as { readonly height?: number }).height ?? 0;
  if (width <= 0 || height <= 0 || tex.data.byteLength < width * height * 4) return undefined;
  return { width, height, data: tex.data, srgb: tex.colorSpace === 'srgb' };
}

function samplePortableTexRgb(
  tex: PortableLayerTexSample | undefined,
  u: number,
  v: number,
): readonly [number, number, number] {
  if (tex === undefined) return [1, 1, 1];
  const fu = ((u % 1) + 1) % 1;
  const fv = ((v % 1) + 1) % 1;
  const ix = Math.min(tex.width - 1, Math.floor(fu * tex.width));
  const iy = Math.min(tex.height - 1, Math.floor(fv * tex.height));
  const off = (iy * tex.width + ix) * 4;
  let r = (tex.data[off] ?? 255) / 255;
  let g = (tex.data[off + 1] ?? 255) / 255;
  let b = (tex.data[off + 2] ?? 255) / 255;
  if (tex.srgb) {
    r = r <= 0.04045 ? r / 12.92 : ((r + 0.055) / 1.055) ** 2.4;
    g = g <= 0.04045 ? g / 12.92 : ((g + 0.055) / 1.055) ** 2.4;
    b = b <= 0.04045 ? b / 12.92 : ((b + 0.055) / 1.055) ** 2.4;
  }
  return [r, g, b];
}

function accumulatePortableTerrainTexel(
  ws: readonly [number, number, number, number],
  mx: number,
  mz: number,
  extra: Float32Array,
  layerColorTex: readonly (PortableLayerTexSample | undefined)[],
  layerEmissiveTex: readonly (PortableLayerTexSample | undefined)[],
): readonly [number, number, number, number, number, number] {
  let [ar, ag, ab, er, eg, eb] = [0, 0, 0, 0, 0, 0];
  for (let l = 0; l < 4; l++) {
    const w = Number(ws[l]);
    if (w <= 0) continue;
    const freq = Number(extra[l]);
    const [tr, tg, tb] = samplePortableTexRgb(layerColorTex[l], mx * freq, mz * freq);
    const cOff = (2 + l) * 4;
    ar += tr * Number(extra[cOff]) * w;
    ag += tg * Number(extra[cOff + 1]) * w;
    ab += tb * Number(extra[cOff + 2]) * w;
    const eOff = (10 + l) * 4;
    const emTex = layerEmissiveTex[l];
    const [etr, etg, etb] =
      emTex !== undefined ? samplePortableTexRgb(emTex, mx * freq, mz * freq) : [1, 1, 1];
    er += etr * Number(extra[eOff]) * w;
    eg += etg * Number(extra[eOff + 1]) * w;
    eb += etb * Number(extra[eOff + 2]) * w;
  }
  return [ar, ag, ab, er, eg, eb];
}

function buildPortableTerrainTextures(
  asset: TerrainAsset,
  extra: Float32Array,
  layerColorTex: readonly (PortableLayerTexSample | undefined)[],
  layerEmissiveTex: readonly (PortableLayerTexSample | undefined)[],
): {
  readonly width: number;
  readonly height: number;
  readonly albedoData: Uint8Array;
  readonly emissiveData: Uint8Array;
  readonly emissiveScale: number;
} {
  const cols = Math.max(2, asset.columns | 0);
  const rows = Math.max(2, asset.rows | 0);
  const weightsRgba = buildTerrainWeightRgba(asset);
  const width = cols;
  const height = rows;
  const albedoFloat = new Float32Array(width * height * 3);
  const emissiveFloat = new Float32Array(width * height * 3);
  let maxEmissive = 0;
  for (let z = 0; z < height; z++) {
    for (let x = 0; x < width; x++) {
      const idx = z * width + x;
      const wOff = idx * 4;
      const w0 = (weightsRgba[wOff] ?? 0) / 255;
      const w1 = (weightsRgba[wOff + 1] ?? 0) / 255;
      const w2 = (weightsRgba[wOff + 2] ?? 0) / 255;
      const w3 = (weightsRgba[wOff + 3] ?? 0) / 255;
      const ws = [w0, w1, w2, w3] as const;
      const mx = x * asset.spacing;
      const mz = z * asset.spacing;
      let ar = 0;
      let ag = 0;
      let ab = 0;
      let er = 0;
      let eg = 0;
      let eb = 0;
      const [sar, sag, sab, ser, seg, seb] = accumulatePortableTerrainTexel(
        ws,
        mx,
        mz,
        extra,
        layerColorTex,
        layerEmissiveTex,
      );
      ar = sar;
      ag = sag;
      ab = sab;
      er = ser;
      eg = seg;
      eb = seb;
      const pOff = idx * 3;
      albedoFloat[pOff] = ar;
      albedoFloat[pOff + 1] = ag;
      albedoFloat[pOff + 2] = ab;
      emissiveFloat[pOff] = er;
      emissiveFloat[pOff + 1] = eg;
      emissiveFloat[pOff + 2] = eb;
      if (er > maxEmissive) maxEmissive = er;
      if (eg > maxEmissive) maxEmissive = eg;
      if (eb > maxEmissive) maxEmissive = eb;
    }
  }
  const emissiveScale = maxEmissive > 1e-6 ? maxEmissive : 0;
  const invEm = emissiveScale > 0 ? 1 / emissiveScale : 0;
  const albedoData = new Uint8Array(width * height * 4);
  const emissiveData = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const pOff = i * 3;
    const o = i * 4;
    albedoData[o] = Math.round(Math.max(0, Math.min(1, albedoFloat[pOff] ?? 0)) * 255);
    albedoData[o + 1] = Math.round(Math.max(0, Math.min(1, albedoFloat[pOff + 1] ?? 0)) * 255);
    albedoData[o + 2] = Math.round(Math.max(0, Math.min(1, albedoFloat[pOff + 2] ?? 0)) * 255);
    albedoData[o + 3] = 255;
    emissiveData[o] = Math.round(
      Math.max(0, Math.min(1, (emissiveFloat[pOff] ?? 0) * invEm)) * 255,
    );
    emissiveData[o + 1] = Math.round(
      Math.max(0, Math.min(1, (emissiveFloat[pOff + 1] ?? 0) * invEm)) * 255,
    );
    emissiveData[o + 2] = Math.round(
      Math.max(0, Math.min(1, (emissiveFloat[pOff + 2] ?? 0) * invEm)) * 255,
    );
    emissiveData[o + 3] = 255;
  }
  return { width, height, albedoData, emissiveData, emissiveScale };
}

/**
 * Synchronizes ECS `Terrain` entities onto `KernelSceneSource` using GPU-baked `rgba16float`
 * `2d-array` layer textures (`KernelTerrainLayerBaker`) supporting >4 layers, weight-detail maps,
 * height-blended layers, and material-ID surfaces with dirty-only plane rebaking.
 */
function resolveTerrainLayerNormalScale(
  rawNs: unknown,
  hasNormalMap: boolean,
): readonly [number, number] {
  if (!hasNormalMap) return [0, 0];
  if (typeof rawNs === 'number') return [rawNs, rawNs];
  if (Array.isArray(rawNs)) {
    const nx = typeof rawNs[0] === 'number' ? Number(rawNs[0]) : 1;
    const ny = typeof rawNs[1] === 'number' ? Number(rawNs[1]) : nx;
    return [nx, ny];
  }
  return [1, 1];
}

function packTerrainLayerBakeScalars(
  layerIndex: number,
  linVals: Readonly<Record<string, unknown>>,
  hasBaseImg: boolean,
  hasNormImg: boolean,
): Float32Array {
  const bc = linVals.baseColor;
  const fallbackRgb = DEFAULT_LAYER_PALETTE[layerIndex % DEFAULT_LAYER_PALETTE.length] ?? [
    0.45, 0.5, 0.35,
  ];
  const baseRgba: readonly [number, number, number, number] =
    Array.isArray(bc) && bc.length >= 3
      ? [Number(bc[0] ?? 1), Number(bc[1] ?? 1), Number(bc[2] ?? 1), Number(bc[3] ?? 1)]
      : hasBaseImg
        ? [1, 1, 1, 1]
        : [fallbackRgb[0], fallbackRgb[1], fallbackRgb[2], 1];
  const em = linVals.emissive;
  const emInt = typeof linVals.emissiveIntensity === 'number' ? linVals.emissiveIntensity : 0;
  const emRgb: readonly [number, number, number] =
    Array.isArray(em) && em.length >= 3
      ? [Number(em[0]) * emInt, Number(em[1]) * emInt, Number(em[2]) * emInt]
      : [0, 0, 0];
  const [nsX, nsY] = resolveTerrainLayerNormalScale(linVals.normalScale, hasNormImg);
  const values = new Float32Array(20);
  values.set(baseRgba, 0);
  values.set(emRgb, 4);
  values[8] = nsX;
  values[9] = nsY;
  values[10] = typeof linVals.roughness === 'number' ? linVals.roughness : 0.85;
  values[11] = typeof linVals.metallic === 'number' ? linVals.metallic : 0;
  values[12] = typeof linVals.occlusionStrength === 'number' ? linVals.occlusionStrength : 1;
  return values;
}

function resolvePortableLayerLinearValues(
  registry: AssetRegistryLike,
  layer: TerrainAsset['layers'][number] | undefined,
) {
  if (layer === undefined) return { rev: '0', vals: undefined };
  const resolved = resolveMaterialWithParent(registry, layer.material);
  const mat = resolved.asset;
  const vals =
    mat !== undefined && mat.values !== undefined
      ? (materialValuesToLinearRuntime(
          mat.values as Readonly<Record<string, MaterialValue>>,
          mat.parameters ?? [],
          mat.colorSpace,
        ) as Record<string, unknown>)
      : undefined;
  return { rev: resolved.rev, vals };
}

function writePortableLayerColorAndEmissive(
  extra: Float32Array,
  i: number,
  vals: Record<string, unknown> | undefined,
  hasColorTex: boolean,
  hasEmTex: boolean,
  hasLayer: boolean,
): void {
  const bc = vals?.baseColor;
  const fallbackRgb = DEFAULT_LAYER_PALETTE[i % DEFAULT_LAYER_PALETTE.length] ?? [0.45, 0.5, 0.35];
  const baseRgb =
    Array.isArray(bc) && bc.length >= 3
      ? [Number(bc[0]), Number(bc[1]), Number(bc[2])]
      : hasColorTex
        ? [1, 1, 1]
        : fallbackRgb;
  extra.set([Number(baseRgb[0]), Number(baseRgb[1]), Number(baseRgb[2]), 1], (2 + i) * 4);
  const em = vals?.emissive;
  const emInt = typeof vals?.emissiveIntensity === 'number' ? vals.emissiveIntensity : 1;
  const eOff = (10 + i) * 4;
  if (Array.isArray(em) && em.length >= 3) {
    extra.set([Number(em[0]) * emInt, Number(em[1]) * emInt, Number(em[2]) * emInt], eOff);
  }
  extra[eOff + 3] = hasEmTex ? 2 : hasLayer ? 1 : 0;
}

function populatePortableTerrainLayerSlot(
  registry: AssetRegistryLike,
  layer: TerrainAsset['layers'][number] | undefined,
  i: number,
  defaultPeriod: number,
  extra: Float32Array,
  portableColorTex: (PortableLayerTexSample | undefined)[],
  portableEmissiveTex: (PortableLayerTexSample | undefined)[],
  revParts: string[],
): void {
  const period =
    layer !== undefined && typeof layer.period === 'number' && layer.period > 0
      ? layer.period
      : defaultPeriod;
  extra[i] = 1 / period;
  extra[4 + i] = layer?.blend === 'height' ? 1 : layer?.blend === 'alpha' ? 2 : 0;
  const { rev, vals } = resolvePortableLayerLinearValues(registry, layer);
  const baseHandle = extractTexHandle(registry, vals?.baseColorTexture);
  const baseRev = baseHandle !== undefined ? registry.revision(baseHandle) : undefined;
  const emTexHandle = extractTexHandle(registry, vals?.emissiveTexture);
  const emTexRev = emTexHandle !== undefined ? registry.revision(emTexHandle) : undefined;
  portableColorTex[i] = readPortableLayerTex(registry, vals?.baseColorTexture);
  portableEmissiveTex[i] = readPortableLayerTex(registry, vals?.emissiveTexture);
  revParts.push(
    `${rev}:${baseRev?.ok ? baseRev.value : 0}:${emTexRev?.ok ? emTexRev.value : 0}:${period}`,
  );
  writePortableLayerColorAndEmissive(
    extra,
    i,
    vals,
    baseHandle !== undefined,
    emTexHandle !== undefined,
    layer !== undefined,
  );
}

function buildTerrainAssetSectionSpecs(asset: TerrainAsset) {
  const totalCols = Math.max(2, asset.columns | 0);
  const totalRows = Math.max(2, asset.rows | 0);
  const subVerts = Math.max(2, asset.subsectionVertices | 0);
  const fallbackActive = asset.layers.map((_, idx) => idx).slice(0, 4);
  const assetSections = asset.sections ?? [];
  if (assetSections.length <= 1) {
    const sec0 = assetSections[0];
    return [
      {
        sectionIndex: 0,
        colStart: 0,
        rowStart: 0,
        cols: totalCols,
        rows: totalRows,
        activeLayers:
          sec0 !== undefined && sec0.activeLayers.length > 0 ? sec0.activeLayers : fallbackActive,
      },
    ];
  }
  const specs: {
    readonly sectionIndex: number;
    readonly colStart: number;
    readonly rowStart: number;
    readonly cols: number;
    readonly rows: number;
    readonly activeLayers: readonly number[];
  }[] = [];
  for (let i = 0; i < assetSections.length; i++) {
    const sec = assetSections[i];
    if (sec === undefined) continue;
    const colStart = Math.max(0, Math.round(sec.x / Math.max(1e-6, asset.spacing)));
    const rowStart = Math.max(0, Math.round(sec.z / Math.max(1e-6, asset.spacing)));
    specs.push({
      sectionIndex: i,
      colStart,
      rowStart,
      cols: Math.min(subVerts, totalCols - colStart),
      rows: Math.min(subVerts, totalRows - rowStart),
      activeLayers: sec.activeLayers.length > 0 ? sec.activeLayers : fallbackActive,
    });
  }
  return specs;
}

function packTerrainSectionExtraParams(
  asset: TerrainAsset,
  activeLayers: readonly number[],
  isIds: boolean,
  defaultPeriod: number,
  detail: { readonly period: number; readonly strength: number; readonly enabled: boolean },
): Float32Array {
  const extra = new Float32Array(TERRAIN_BAKED_EXTRA_VEC4_COUNT * 4);
  if (isIds) {
    const l0 = asset.layers[0];
    const firstPeriod =
      l0 !== undefined && typeof l0.period === 'number' && l0.period > 0
        ? l0.period
        : defaultPeriod;
    extra.fill(1 / firstPeriod, 0, 4);
    return extra;
  }
  for (let slot = 0; slot < 4; slot++) {
    const authorIdx = activeLayers[slot] ?? -1;
    const layer = authorIdx >= 0 ? asset.layers[authorIdx] : undefined;
    const period =
      layer !== undefined && typeof layer.period === 'number' && layer.period > 0
        ? layer.period
        : defaultPeriod;
    extra[slot] = 1 / period;
    extra[4 + slot] = layer?.blend === 'height' ? 1 : layer?.blend === 'alpha' ? 2 : 0;
    extra[8 + slot] = authorIdx;
  }
  extra[12] = 1 / detail.period;
  extra[13] = detail.strength;
  extra[14] = detail.enabled ? 1 : 0;
  return extra;
}

function resolveTerrainSectionResourceKeys(
  keyNum: number,
  secIdx: number,
  rev: number,
  meshChanged: boolean,
  prevSec: TrackedTerrainSection | undefined,
): { readonly meshKey: KernelResourceKey; readonly weightTexKey: KernelResourceKey } {
  const defMesh = `ecs:terrain:${keyNum}:s${secIdx}:${rev}`;
  const defWeight = `ecs.terrain:weights:${keyNum}:s${secIdx}:${rev}`;
  return {
    meshKey: meshChanged ? defMesh : (prevSec?.meshKey ?? defMesh),
    weightTexKey: meshChanged ? defWeight : (prevSec?.weightTexKey ?? defWeight),
  };
}

export class EcsTerrainSync {
  private readonly source: KernelSceneSource;
  private readonly supportsScene4Bgl: boolean;
  private readonly baker: KernelTerrainLayerBaker | undefined;
  private readonly assetsByHandle = new Map<number, TrackedTerrainAsset>();
  private readonly decodedKtx2 = new Map<number, DecodedTerrainKtx2>();
  private readonly pendingKtx2 = new Set<string>();
  private readonly placeholderEncodedTextures = new Set<number>();
  private readonly uploadedDetailRevs = new Map<number, string>();
  private readonly activeSyntheticIds = new Set<number>();
  private readonly entitySigs = new Map<number, string>();
  private shadersRegistered = false;

  constructor(
    source: KernelSceneSource,
    bakeHost?: TerrainLayerBakeHostAdapter,
    supportsScene4Bgl = true,
  ) {
    this.source = source;
    this.supportsScene4Bgl = supportsScene4Bgl;
    this.baker =
      supportsScene4Bgl && bakeHost !== undefined
        ? new KernelTerrainLayerBaker(bakeHost)
        : undefined;
  }

  private ensureShadersAndDefaults(): boolean {
    if (this.shadersRegistered) return true;
    const whiteOk = this.source.ensureTexture({
      key: TERRAIN_DEFAULT_WHITE_KEY,
      width: 1,
      height: 1,
      data: new Uint8Array([255, 255, 255, 255]),
      srgb: false,
    }).ok;
    const detailOk = this.source.ensureTexture({
      key: TERRAIN_DEFAULT_DETAIL_KEY,
      width: 1,
      height: 1,
      data: new Uint8Array([128, 128, 128, 128]),
      srgb: false,
    }).ok;
    const weightOk = this.source.ensureTexture({
      key: TERRAIN_DEFAULT_WEIGHT_KEY,
      width: 1,
      height: 1,
      data: new Uint8Array([255, 0, 0, 0]),
      srgb: false,
    }).ok;
    if (!whiteOk || !detailOk || !weightOk) return false;

    if (this.supportsScene4Bgl) {
      const forwardExtras =
        (this.source as { readonly supportsForwardExtras?: boolean }).supportsForwardExtras !==
        false;
      const regW = this.source.registerCustomShader(
        TERRAIN_WEIGHTS_SHADER_KEY,
        buildTerrainBakedWeights4BglShader(forwardExtras),
        {
          vertexEntryPoint: 'vs_main',
          fragmentEntryPoint: 'fs_main',
          customMaterialLayout: TERRAIN_BAKED_CUSTOM_LAYOUT,
        },
      );
      const regIds = this.source.registerCustomShader(
        TERRAIN_IDS_SHADER_KEY,
        buildTerrainBakedIds4BglShader(forwardExtras),
        {
          vertexEntryPoint: 'vs_main',
          fragmentEntryPoint: 'fs_main',
          customMaterialLayout: TERRAIN_BAKED_CUSTOM_LAYOUT,
        },
      );
      const cardOpts = {
        colorFormats: ['rgba8unorm', 'rgba8unorm', 'rgba16float'] as const,
        colorTargets: [
          { format: 'rgba8unorm' as const, blendMode: 'none' as const },
          { format: 'rgba8unorm' as const, blendMode: 'none' as const },
          { format: 'rgba16float' as const, blendMode: 'none' as const },
        ],
        depthStencil: {
          format: 'depth32float' as const,
          depthWriteEnabled: true,
          depthCompare: 'greater' as const,
        },
        sampleCount: 1 as const,
        customMaterialLayout: TERRAIN_BAKED_CUSTOM_LAYOUT,
      };
      const regWCard = this.source.registerCustomShader(
        TERRAIN_WEIGHTS_CARD_SHADER_KEY,
        buildTerrainBakedWeightsCardCaptureShader(),
        cardOpts,
      );
      const regIdsCard = this.source.registerCustomShader(
        TERRAIN_IDS_CARD_SHADER_KEY,
        buildTerrainBakedIdsCardCaptureShader(),
        cardOpts,
      );
      if (!regW.ok || !regIds.ok || !regWCard.ok || !regIdsCard.ok) return false;
    }
    this.shadersRegistered = true;
    return true;
  }

  private buildLayerBakeInputs(
    registry: AssetRegistryLike,
    asset: TerrainAsset,
  ): readonly TerrainBakeLayerInput[] {
    const inputs: TerrainBakeLayerInput[] = [];
    for (let i = 0; i < asset.layers.length; i++) {
      const layer = asset.layers[i];
      if (layer === undefined) continue;
      const resolved = resolveMaterialWithParent(registry, layer.material);
      const mat = resolved.asset;
      const rawVals = mat?.values ?? {};
      const linVals =
        mat !== undefined
          ? materialValuesToLinearRuntime(rawVals, mat.parameters ?? [], mat.colorSpace)
          : rawVals;

      const baseImg = resolveSourceImage(
        registry,
        linVals.baseColorTexture,
        this.decodedKtx2,
        this.pendingKtx2,
        this.placeholderEncodedTextures,
        false,
      );
      const normImg = resolveSourceImage(
        registry,
        linVals.normalTexture,
        this.decodedKtx2,
        this.pendingKtx2,
        this.placeholderEncodedTextures,
        true,
      );
      const mrImg = resolveSourceImage(
        registry,
        linVals.metallicRoughnessTexture,
        this.decodedKtx2,
        this.pendingKtx2,
        this.placeholderEncodedTextures,
        true,
      );
      const aoImg = resolveSourceImage(
        registry,
        linVals.occlusionTexture,
        this.decodedKtx2,
        this.pendingKtx2,
        this.placeholderEncodedTextures,
        true,
      );
      const emImg = resolveSourceImage(
        registry,
        linVals.emissiveTexture,
        this.decodedKtx2,
        this.pendingKtx2,
        this.placeholderEncodedTextures,
        false,
      );
      const heightImg =
        layer.blend === 'height'
          ? resolveSourceImage(
              registry,
              layer.height,
              this.decodedKtx2,
              this.pendingKtx2,
              this.placeholderEncodedTextures,
              true,
            )
          : { image: undefined, sig: 'none' };

      const values = packTerrainLayerBakeScalars(
        i,
        linVals,
        baseImg.image !== undefined,
        normImg.image !== undefined,
      );

      const heightRange = layer.blend === 'height' ? layer.heightRange : undefined;
      const sig = [
        resolved.rev,
        baseImg.sig,
        normImg.sig,
        mrImg.sig,
        aoImg.sig,
        emImg.sig,
        heightImg.sig,
        heightRange ? `${heightRange[0]},${heightRange[1]}` : '',
      ].join('|');

      inputs.push({
        index: i,
        values,
        channels: [baseImg.image, normImg.image, mrImg.image, aoImg.image, emImg.image],
        ...(heightImg.image === undefined ? {} : { height: heightImg.image }),
        ...(heightRange === undefined ? {} : { heightRange }),
        sig,
      });
    }
    return inputs;
  }

  private ensureDetailTexture(
    registry: AssetRegistryLike,
    asset: TerrainAsset,
  ): {
    readonly key: KernelResourceKey;
    readonly sig: string;
    readonly period: number;
    readonly strength: number;
    readonly enabled: boolean;
  } {
    const detail = asset.weightDetail;
    if (detail === undefined) {
      return {
        key: TERRAIN_DEFAULT_DETAIL_KEY,
        sig: 'none',
        period: 1,
        strength: 0,
        enabled: false,
      };
    }
    const resolved = resolveSourceImage(
      registry,
      detail.texture,
      this.decodedKtx2,
      this.pendingKtx2,
      this.placeholderEncodedTextures,
      true,
    );
    if (resolved.image === undefined) {
      return {
        key: TERRAIN_DEFAULT_DETAIL_KEY,
        sig: resolved.sig,
        period: detail.period,
        strength: detail.strength,
        enabled: false,
      };
    }
    const handle = extractTexHandle(registry, detail.texture);
    const num = handle === undefined ? 0 : Number(handle);
    const texKey = `ecs.terrain:detail:${resolved.sig}`;
    const prevKey = this.uploadedDetailRevs.get(num);
    if (prevKey !== texKey) {
      if (prevKey !== undefined) this.source.removeTexture(prevKey);
      const uploaded = this.source.ensureTexture({
        key: texKey,
        width: resolved.image.width,
        height: resolved.image.height,
        data: resolved.image.data,
        srgb: false,
      });
      if (!uploaded.ok) {
        return {
          key: TERRAIN_DEFAULT_DETAIL_KEY,
          sig: 'err',
          period: detail.period,
          strength: detail.strength,
          enabled: false,
        };
      }
      this.uploadedDetailRevs.set(num, texKey);
    }
    return {
      key: texKey,
      sig: `${resolved.sig}:${detail.period}:${detail.strength}`,
      period: Math.max(1e-4, detail.period),
      strength: detail.strength,
      enabled: true,
    };
  }

  private ensurePortableTerrainAsset(
    registry: AssetRegistryLike,
    keyNum: number,
    meshRev: number,
    asset: TerrainAsset,
  ): TrackedTerrainAsset | undefined {
    const defaultPeriod = Math.max(
      1,
      (Math.max(2, asset.subsectionVertices) - 1) * Math.max(0.01, asset.spacing),
    );
    const extra = new Float32Array(14 * 4);
    const revParts: string[] = [String(meshRev)];
    const portableColorTex: (PortableLayerTexSample | undefined)[] = [
      undefined,
      undefined,
      undefined,
      undefined,
    ];
    const portableEmissiveTex: (PortableLayerTexSample | undefined)[] = [
      undefined,
      undefined,
      undefined,
      undefined,
    ];

    for (let i = 0; i < 4; i++) {
      populatePortableTerrainLayerSlot(
        registry,
        asset.layers[i],
        i,
        defaultPeriod,
        extra,
        portableColorTex,
        portableEmissiveTex,
        revParts,
      );
    }

    const stateKey = `portable|${revParts.join('|')}`;
    const cached = this.assetsByHandle.get(keyNum);
    if (cached !== undefined && cached.stateKey === stateKey) return cached;

    const meshChanged = cached === undefined || cached.meshRev !== meshRev;
    if (cached !== undefined) {
      for (const sec of cached.sections) {
        this.source.removeMaterial(sec.materialKey);
        if (meshChanged) this.source.removeMesh(sec.meshKey);
      }
    }

    const totalCols = Math.max(2, asset.columns | 0);
    const totalRows = Math.max(2, asset.rows | 0);
    const meshKey = meshChanged
      ? `ecs:terrain:${keyNum}:${meshRev}`
      : (cached?.sections[0]?.meshKey ?? `ecs:terrain:${keyNum}:${meshRev}`);
    if (meshChanged) {
      const built = buildTerrainSectionMeshData(asset, 0, 0, totalCols, totalRows);
      const mOk = this.source.ensureMesh({
        key: meshKey,
        vertices: built.vertices,
        indices: built.indices,
        boundsMin: built.boundsMin,
        boundsMax: built.boundsMax,
      });
      if (!mOk.ok) return undefined;
    }

    const portable = buildPortableTerrainTextures(
      asset,
      extra,
      portableColorTex,
      portableEmissiveTex,
    );
    const portableAlbedoKey = `ecs.terrain:portable-albedo:${keyNum}`;
    const portableEmissiveKey = `ecs.terrain:portable-emissive:${keyNum}`;
    this.source.removeTexture(portableAlbedoKey);
    this.source.removeTexture(portableEmissiveKey);
    const albUp = this.source.ensureTexture({
      key: portableAlbedoKey,
      width: portable.width,
      height: portable.height,
      data: portable.albedoData,
      srgb: false,
    });
    if (!albUp.ok) return undefined;
    const emUp = this.source.ensureTexture({
      key: portableEmissiveKey,
      width: portable.width,
      height: portable.height,
      data: portable.emissiveData,
      srgb: false,
    });
    if (!emUp.ok) return undefined;

    const es = portable.emissiveScale;
    const materialKey = `ecs:terrain-mat:${keyNum}:${stateKey}`;
    const matRes = this.source.ensureMaterial({
      key: materialKey,
      baseColor: [1, 1, 1, 1],
      emissive: [es, es, es],
      metallic: 0,
      roughness: 0.85,
      baseColorTextureKey: portableAlbedoKey,
      emissiveTextureKey: portableEmissiveKey,
    });
    if (!matRes.ok) return undefined;

    const tracked: TrackedTerrainAsset = {
      meshRev,
      stateKey,
      detailTexKey: TERRAIN_DEFAULT_DETAIL_KEY,
      sections: [
        {
          sectionIndex: 0,
          meshKey,
          materialKey,
          weightTexKey: TERRAIN_DEFAULT_WEIGHT_KEY,
        },
      ],
    };
    this.assetsByHandle.set(keyNum, tracked);
    return tracked;
  }

  private uploadTerrainSectionMeshAndWeights(
    registry: AssetRegistryLike,
    asset: TerrainAsset,
    spec: ReturnType<typeof buildTerrainAssetSectionSpecs>[number],
    isIds: boolean,
    meshKey: KernelResourceKey,
    weightTexKey: KernelResourceKey,
  ): boolean {
    const weightBytes = buildSectionWeightBytes(
      registry,
      asset,
      spec.sectionIndex,
      spec.colStart,
      spec.rowStart,
      spec.cols,
      spec.rows,
      spec.activeLayers,
      isIds,
    );
    if (
      !this.source.ensureTexture({
        key: weightTexKey,
        width: spec.cols,
        height: spec.rows,
        data: weightBytes,
        srgb: false,
      }).ok
    ) {
      return false;
    }
    const built = buildTerrainSectionMeshData(
      asset,
      spec.colStart,
      spec.rowStart,
      spec.cols,
      spec.rows,
    );
    return this.source.ensureMesh({
      key: meshKey,
      vertices: built.vertices,
      indices: built.indices,
      boundsMin: built.boundsMin,
      boundsMax: built.boundsMax,
    }).ok;
  }

  private retireStaleTerrainSections(
    cached: TrackedTerrainAsset | undefined,
    meshChanged: boolean,
  ): void {
    if (cached === undefined) return;
    for (const sec of cached.sections) {
      this.source.removeMaterial(sec.materialKey);
      if (meshChanged) {
        this.source.removeMesh(sec.meshKey);
        this.source.removeTexture(sec.weightTexKey);
      }
    }
  }

  private ensureTerrainAsset(
    registry: AssetRegistryLike,
    handle: AssetHandle,
  ): TrackedTerrainAsset | undefined {
    if (!this.ensureShadersAndDefaults()) return undefined;
    const keyNum = Number(handle);
    const revRes = registry.revision(handle);
    if (!revRes.ok) return undefined;
    const asset = readAssetSnapshot<TerrainAsset>(registry, handle);
    if (asset === undefined || asset.kind !== 'terrain') return undefined;

    if (!this.supportsScene4Bgl) {
      return this.ensurePortableTerrainAsset(registry, keyNum, revRes.value, asset);
    }
    if (this.baker === undefined) return undefined;

    const layerInputs = this.buildLayerBakeInputs(registry, asset);
    const baked: BakedTerrainLayerArrays | undefined = this.baker.ensureBaked(keyNum, layerInputs);
    if (baked === undefined) return undefined;

    const detail = this.ensureDetailTexture(registry, asset);
    const isIds = asset.materialEncoding?.kind === 'ids';
    const defaultPeriod = Math.max(
      1,
      (Math.max(2, asset.subsectionVertices) - 1) * Math.max(0.01, asset.spacing),
    );
    const periodSig = asset.layers.map((l) => `${l.blend}:${l.period ?? defaultPeriod}`).join(',');
    const stateKey = `${revRes.value}|${baked.version}|${isIds ? 'ids' : 'w'}|${detail.sig}|${periodSig}`;

    const cached = this.assetsByHandle.get(keyNum);
    if (cached !== undefined && cached.stateKey === stateKey) return cached;

    const meshChanged = cached === undefined || cached.meshRev !== revRes.value;
    this.retireStaleTerrainSections(cached, meshChanged);

    const sectionSpecs = buildTerrainAssetSectionSpecs(asset);

    const trackedSections: TrackedTerrainSection[] = [];
    for (const spec of sectionSpecs) {
      const { meshKey, weightTexKey } = resolveTerrainSectionResourceKeys(
        keyNum,
        spec.sectionIndex,
        revRes.value,
        meshChanged,
        cached?.sections[spec.sectionIndex],
      );

      if (
        meshChanged &&
        !this.uploadTerrainSectionMeshAndWeights(
          registry,
          asset,
          spec,
          isIds,
          meshKey,
          weightTexKey,
        )
      ) {
        return undefined;
      }

      const extra = packTerrainSectionExtraParams(
        asset,
        spec.activeLayers,
        isIds,
        defaultPeriod,
        detail,
      );

      const materialKey = `ecs:terrain-mat:${keyNum}:s${spec.sectionIndex}:${stateKey}`;
      const matRes = this.source.ensureMaterial({
        key: materialKey,
        baseColor: [1, 1, 1, 1],
        metallic: 0,
        roughness: 0.85,
        baseColorTextureKey: weightTexKey,
        normalTextureKey: detail.key,
        metallicRoughnessTextureKey: TERRAIN_DEFAULT_WHITE_KEY,
        emissiveTextureKey: TERRAIN_DEFAULT_WHITE_KEY,
        occlusionTextureKey: TERRAIN_DEFAULT_WHITE_KEY,
        customShaderKey: isIds ? TERRAIN_IDS_SHADER_KEY : TERRAIN_WEIGHTS_SHADER_KEY,
        customCardCaptureShaderKey: isIds
          ? TERRAIN_IDS_CARD_SHADER_KEY
          : TERRAIN_WEIGHTS_CARD_SHADER_KEY,
        extraParams: extra,
        customBindings: [
          { binding: 7, kind: 'texture', textureKey: baked.colorTexKey },
          { binding: 8, kind: 'texture', textureKey: baked.normalHeightTexKey },
          { binding: 9, kind: 'texture', textureKey: baked.ormTexKey },
          { binding: 10, kind: 'texture', textureKey: baked.emissionTexKey },
          { binding: 11, kind: 'sampler', samplerId: baked.samplerId },
        ],
      });
      if (!matRes.ok) return undefined;

      trackedSections.push({
        sectionIndex: spec.sectionIndex,
        meshKey,
        materialKey,
        weightTexKey,
      });
    }

    const tracked: TrackedTerrainAsset = {
      meshRev: revRes.value,
      stateKey,
      detailTexKey: detail.key,
      sections: trackedSections,
    };
    this.assetsByHandle.set(keyNum, tracked);
    return tracked;
  }

  sync(world: World, upsertOut: KernelStandardRenderObjectInput[], removedOut: number[]): void {
    const registry = getWorldAssetRegistry(world);
    const seen = new Set<number>();
    if (registry !== undefined) {
      const terrainComp =
        world.components.resolve(TERRAIN_HOOKS.Terrain.name) ?? TERRAIN_HOOKS.Terrain;
      const q = world.query({ read: [terrainComp] });
      if (q.ok) {
        q.value.forEach((row) => {
          const comp = row.get(terrainComp);
          const handle = comp.asset as unknown as AssetHandle;
          const tracked = this.ensureTerrainAsset(registry, handle);
          if (tracked === undefined) return;
          const [tx, ty, tz] = readEntityTranslation(world, row.entity);
          const shadowRes = world.get(row.entity, TERRAIN_HOOKS.ShadowParticipation);
          const castShadow = shadowRes.ok ? shadowRes.value.cast !== false : true;
          const receiveShadow = shadowRes.ok ? shadowRes.value.receive !== false : true;
          const multiSection = tracked.sections.length > 1;
          for (const sec of tracked.sections) {
            const synthId = multiSection
              ? TERRAIN_ENTITY_BASE + ((row.entity & 0x000f_ffff) << 8) + (sec.sectionIndex & 0xff)
              : TERRAIN_ENTITY_BASE + row.entity;
            seen.add(synthId);
            const sig = `${sec.meshKey}|${sec.materialKey}|${tracked.stateKey}|${tx},${ty},${tz}|${castShadow}|${receiveShadow}`;
            if (this.entitySigs.get(synthId) === sig) continue;
            this.entitySigs.set(synthId, sig);
            this.activeSyntheticIds.add(synthId);
            upsertOut.push({
              entityId: synthId,
              meshKey: sec.meshKey,
              materialKey: sec.materialKey,
              worldMatrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, tx, ty, tz, 1]),
              layerMask: 1,
              castShadow,
              receiveShadow,
            });
          }
        });
      }
    }
    for (const prevId of this.activeSyntheticIds) {
      if (!seen.has(prevId)) {
        removedOut.push(prevId);
        this.activeSyntheticIds.delete(prevId);
        this.entitySigs.delete(prevId);
      }
    }
  }

  prepareFrame(): void {
    this.baker?.prepareFrame();
  }

  notifyFrameSubmitted(): void {
    this.baker?.notifyFrameSubmitted();
  }

  hasComponents(world: World): boolean {
    if (this.activeSyntheticIds.size > 0) return true;
    const tc = world.components.resolve(TERRAIN_HOOKS.Terrain.name) ?? TERRAIN_HOOKS.Terrain;
    const q = world.query({ with: [tc] });
    if (!q.ok) return false;
    let any = false;
    q.value.forEach(() => {
      any = true;
    });
    return any;
  }

  hasPendingEncodedTextures(): boolean {
    return this.pendingKtx2.size > 0 || this.placeholderEncodedTextures.size > 0;
  }

  clear(): void {
    this.baker?.dispose();
    this.assetsByHandle.clear();
    this.uploadedDetailRevs.clear();
    this.placeholderEncodedTextures.clear();
    this.activeSyntheticIds.clear();
    this.entitySigs.clear();
    this.shadersRegistered = false;
  }
}

export { EcsTerrainSync as KernelTerrainSync };
