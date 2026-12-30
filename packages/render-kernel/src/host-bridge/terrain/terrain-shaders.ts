import { RENDER_TERRAIN_WGSL_ASSETS as RENDER_WGSL_ASSETS } from '@forgeax/engine-shader/internal/render-assets-terrain';
import type { DynamicGiCustomHitExtraBinding } from '@forgeax/engine-shader/kernel-frame';
import type {
  KernelCustomMaterialLayoutEntry,
  KernelUniformFallbackSurfaceSpec,
} from '../../core-index.js';
import {
  buildKernel4BglCustomCardCaptureWgsl,
  buildKernel4BglCustomDeferredGbufferWgsl,
  buildKernel4BglCustomSurfaceProgram,
} from '../../pipeline/shaders.js';

export const TERRAIN_WEIGHTS_SHADER_KEY = 'ecs.terrain:baked-weights-4bgl';
export const TERRAIN_IDS_SHADER_KEY = 'ecs.terrain:baked-ids-4bgl';
export const TERRAIN_WEIGHTS_CARD_SHADER_KEY = 'ecs.terrain:baked-weights-4bgl:card';
export const TERRAIN_IDS_CARD_SHADER_KEY = 'ecs.terrain:baked-ids-4bgl:card';
export const TERRAIN_WEIGHTS_RT_HIT_EVAL_SHADER_KEY = 'ecs.terrain:baked-weights-4bgl:rt-hit-eval';
export const TERRAIN_IDS_RT_HIT_EVAL_SHADER_KEY = 'ecs.terrain:baked-ids-4bgl:rt-hit-eval';
export const TERRAIN_RT_HIT_EVAL_EXTRA_BINDINGS: readonly DynamicGiCustomHitExtraBinding[] = [
  { binding: 14, sourceGroup1Binding: 7 },
  { binding: 15, sourceGroup1Binding: 8 },
  { binding: 16, sourceGroup1Binding: 9 },
  { binding: 17, sourceGroup1Binding: 10 },
  { binding: 18, sourceGroup1Binding: 11 },
];

/**
 * Extra vec4 count shared by 4-BGL (`u_mat.extra`) and WebGL2 uniform fallback (`u_custom_params.extra`):
 * - `[0..6]`: layer frequencies, blend modes, indices / ID bitmasks, detail params, triplanar, macro
 * - `[7]`: `(lastMip, elapsedSeconds, 0, 0)`
 * - `[8]`: `surfaceParams` (`vec4<f32>`, default `0`)
 */
export const TERRAIN_BAKED_EXTRA_VEC4_COUNT = 9;

// Declare only the textures Terrain actually samples (6 fragment textures total: control
// weight/ID map @1, detail map @3, and 4 baked layer arrays @7..@10) so Group 1 + Group 2
// (up to 8 on 16-texture WebGPU devices) fits within the 16-texture spec baseline.
export const TERRAIN_BAKED_CUSTOM_LAYOUT: readonly KernelCustomMaterialLayoutEntry[] = [
  { binding: 1, visibility: 'fragment', kind: 'texture-2d' },
  { binding: 2, visibility: 'fragment', kind: 'sampler-filtering' },
  { binding: 3, visibility: 'fragment', kind: 'texture-2d' },
  { binding: 7, visibility: 'fragment', kind: 'texture-2d-array' },
  { binding: 8, visibility: 'fragment', kind: 'texture-2d-array' },
  { binding: 9, visibility: 'fragment', kind: 'texture-2d-array' },
  { binding: 10, visibility: 'fragment', kind: 'texture-2d-array' },
  { binding: 11, visibility: 'fragment', kind: 'sampler-filtering' },
];

const TERRAIN_UNIFORM_CUSTOM_TEXTURES = [
  { name: 'terrainColorLayers', wgslType: 'texture_2d_array<f32>' as const },
  { name: 'terrainNormalHeightLayers', wgslType: 'texture_2d_array<f32>' as const },
  { name: 'terrainOrmLayers', wgslType: 'texture_2d_array<f32>' as const },
  { name: 'terrainEmissionLayers', wgslType: 'texture_2d_array<f32>' as const },
] as const;

const TERRAIN_BAKED_BINDINGS_WGSL = RENDER_WGSL_ASSETS['ecs/terrain/baked-bindings'];
const TERRAIN_LAYER_SAMPLING_WGSL = RENDER_WGSL_ASSETS['ecs/terrain/layer-sampling'];

let cachedTerrainLayerSamplingUniformWgsl: string | undefined;
function terrainLayerSamplingUniformWgsl(): string {
  cachedTerrainLayerSamplingUniformWgsl ??= TERRAIN_LAYER_SAMPLING_WGSL.replace(
    /\(\s*(terrain(?:Color|NormalHeight|Orm|Emission)Layers)\s*,\s*terrainLayerSampler\b/g,
    '($1, $1_sampler',
  );
  return cachedTerrainLayerSamplingUniformWgsl;
}

let cachedTerrainCustomSurfaceContractWgsl: string | undefined;
function terrainCustomSurfaceContractWgsl(): string {
  cachedTerrainCustomSurfaceContractWgsl ??= RENDER_WGSL_ASSETS[
    'ecs/terrain/surface-contract'
  ].replace(/^[ \t]*#define_import_path[^\n]*\n/m, '');
  return cachedTerrainCustomSurfaceContractWgsl;
}

export function hashTerrainSurfaceWgsl(wgsl: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < wgsl.length; i++) {
    const c = wgsl.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

export function terrainCustomSurfaceUsesTime(wgsl: string | undefined): boolean {
  return wgsl !== undefined && /\.\s*time\b/.test(wgsl);
}

interface TerrainFsHookBackend {
  readonly extraExpr: string;
  readonly detailSamplerExpr: string;
  readonly cameraPosExpr: string;
  readonly absoluteWorldPosExpr: string;
  readonly timeExpr: string;
  readonly isCardCapture: boolean;
}

const BACKEND_4BGL: TerrainFsHookBackend = {
  extraExpr: 'u_mat.extra',
  detailSamplerExpr: 'terrainLayerSampler',
  cameraPosExpr: 'u_view.camera_pos_exposure.xyz',
  absoluteWorldPosExpr:
    'in.world_pos - select(vec3<f32>(0.0), u_view.translated_world_origin.xyz, u_view.subsurface_profile_meta.z != 0u)',
  timeExpr: 'u_view.frame_time_viewport.x',
  isCardCapture: false,
};

const BACKEND_4BGL_CARD: TerrainFsHookBackend = {
  ...BACKEND_4BGL,
  isCardCapture: true,
};

const BACKEND_UNIFORM_FALLBACK: TerrainFsHookBackend = {
  extraExpr: 'u_custom_params.extra',
  detailSamplerExpr: 's_albedo',
  cameraPosExpr: 'u_scene.camera_pos_exposure.xyz',
  absoluteWorldPosExpr: 'in.world_pos - u_scene.translated_world_origin.xyz',
  timeExpr: 'u_custom_params.extra[7].y',
  isCardCapture: false,
};

function buildCustomSurfaceTailWgsl(
  backend: TerrainFsHookBackend,
  mode: 'weights' | 'ids',
): string {
  const layerSetup =
    mode === 'weights'
      ? `  let _trn_cs_idx = vec4<i32>(
    i32(_trn_indices.x),
    i32(_trn_indices.y),
    i32(_trn_indices.z),
    i32(_trn_indices.w),
  );
  let _trn_cs_w = _trn_w;`
      : `  let _trn_cs_idx = vec4<i32>(
    select(i32(_trn_ids[0]), -1, _trn_ids[0] == 255u),
    select(i32(_trn_ids[1]), -1, _trn_ids[1] == 255u),
    select(i32(_trn_ids[2]), -1, _trn_ids[2] == 255u),
    -1,
  );
  let _trn_cs_w = vec4<f32>(_trn_weights.x, _trn_weights.y, _trn_weights.z, 0.0);`;
  const viewSetup = backend.isCardCapture
    ? '  let _trn_v_dir = _trn_geom_n;'
    : `  let _trn_v_raw = ${backend.cameraPosExpr} - in.world_pos;
  let _trn_v_len = length(_trn_v_raw);
  let _trn_v_dir = select(_trn_geom_n, _trn_v_raw / _trn_v_len, _trn_v_len > 1e-5);`;
  return `
${layerSetup}
${viewSetup}
  var _trn_dom: i32 = -1;
  var _trn_dom_w: f32 = -1.0;
  for (var _dom_i = 0; _dom_i < 4; _dom_i = _dom_i + 1) {
    if (_trn_cs_idx[_dom_i] >= 0 && _trn_cs_w[_dom_i] > _trn_dom_w) {
      _trn_dom_w = _trn_cs_w[_dom_i];
      _trn_dom = _trn_cs_idx[_dom_i];
    }
  }
  let _trn_cs_in = TerrainSurfaceInput(
    ${backend.absoluteWorldPosExpr},
    _trn_pos,
    _trn_geom_n,
    1.0 - clamp(_trn_geom_n.y, 0.0, 1.0),
    _trn_v_dir,
    ${backend.timeExpr},
    _trn_cs_idx,
    _trn_cs_w,
    _trn_dom,
    ${backend.extraExpr}[8],
  );
  let _trn_cs_out = evaluate_terrain_surface(
    _trn_cs_in,
    TerrainSurface(base, n, roughness, metallic, ao, emissive, alpha),
  );
  base = max(_trn_cs_out.baseColor, vec3<f32>(0.0));
  let _trn_cs_n_len2 = dot(_trn_cs_out.normal, _trn_cs_out.normal);
  n = select(_trn_geom_n, _trn_cs_out.normal * inverseSqrt(_trn_cs_n_len2), _trn_cs_n_len2 > 1e-8);
  roughness = clamp(_trn_cs_out.roughness, 0.04, 1.0);
  metallic = saturate(_trn_cs_out.metallic);
  ao = saturate(_trn_cs_out.ao);
  emissive = max(_trn_cs_out.emissive, vec3<f32>(0.0));
  alpha = saturate(_trn_cs_out.alpha);
`;
}

function buildWeightsFsSurfaceWgsl(
  backend: TerrainFsHookBackend,
  hasCustomSurface: boolean,
): string {
  const extra = backend.extraExpr;
  const tail = hasCustomSurface ? buildCustomSurfaceTailWgsl(backend, 'weights') : '';
  return /* wgsl */ `
  var _trn_authored = _trn_authored_weights(in.uv);
  let _trn_pos = in.local_pos;
  let _trn_metres = _trn_pos.xz;
  let _trn_dpx = dpdx(_trn_pos);
  let _trn_dpy = dpdy(_trn_pos);
  let _trn_ddx = _trn_dpx.xz;
  let _trn_ddy = _trn_dpy.xz;
  let _trn_freqs = ${extra}[0];
  let _trn_modes = ${extra}[1];
  let _trn_indices = ${extra}[2];
  let _trn_detail_p = ${extra}[3];
  let _trn_tri = ${extra}[4];
  let _trn_mfreqs = ${extra}[5];
  let _trn_mstr = ${extra}[6];
  let _trn_last_mip = ${extra}[7].x;

  let _trn_geom_n = select(-raw_n, raw_n, is_front);
  let _trn_t_raw = vec3<f32>(1.0, 0.0, 0.0) - _trn_geom_n * _trn_geom_n.x;
  let _trn_t = select(vec3<f32>(0.0, 0.0, 1.0), normalize(_trn_t_raw), dot(_trn_t_raw, _trn_t_raw) > 1e-6);
  let _trn_b = cross(_trn_t, _trn_geom_n);

  if (_trn_detail_p.z > 0.5) {
    let _trn_det_uv = _trn_metres * _trn_detail_p.x;
    let _trn_det = textureSampleGrad(t_normal, ${backend.detailSamplerExpr}, _trn_det_uv, _trn_ddx * _trn_detail_p.x, _trn_ddy * _trn_detail_p.x);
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

  let _trn_pure_planar =
    max(max(_trn_tri.x, _trn_tri.y), max(_trn_tri.z, _trn_tri.w)) <= 0.0 &&
    max(max(_trn_mstr.x, _trn_mstr.y), max(_trn_mstr.z, _trn_mstr.w)) <= 0.0;

  var _trn_w = _trn_authored;
  var _trn_colors: array<vec4<f32>, 4>;
  var _trn_normals: array<vec3<f32>, 4>;
  var _trn_orms: array<vec3<f32>, 4>;
  var _trn_emissions: array<vec3<f32>, 4>;
  var _trn_hblend = false;

  for (var _i = 0; _i < 4; _i = _i + 1) {
    let _layer_idx = i32(_trn_indices[_i]);
    let _is_height = _trn_modes[_i] == 1.0;
    if (_layer_idx < 0 || (!_is_height && _trn_authored[_i] <= 1e-5)) {
      _trn_colors[_i] = vec4<f32>(1.0);
      _trn_normals[_i] = select(_trn_geom_n, vec3<f32>(0.0, 0.0, 1.0), _trn_pure_planar);
      _trn_orms[_i] = vec3<f32>(1.0, 0.5, 0.0);
      _trn_emissions[_i] = vec3<f32>(0.0);
      _trn_w[_i] = 0.0;
      continue;
    }
    if (_trn_pure_planar) {
      let _f = _trn_freqs[_i];
      let _s = _trn_layer(_layer_idx, _trn_metres * _f, _trn_ddx * _f, _trn_ddy * _f);
      _trn_colors[_i] = _s.color;
      _trn_normals[_i] = _s.normalHeight.xyz;
      _trn_orms[_i] = _s.orm;
      _trn_emissions[_i] = _s.emission;
      if (_is_height) {
        _trn_w[_i] = clamp(_trn_authored[_i] * 2.0 - 1.0 + _s.normalHeight.w, 0.0001, 1.0);
        _trn_hblend = true;
      }
    } else {
      let _sample = _trn_sample_layer_resolved(
        _layer_idx,
        _trn_pos,
        _trn_dpx,
        _trn_dpy,
        _trn_freqs[_i],
        _trn_tri[_i],
        _trn_mfreqs[_i],
        _trn_mstr[_i],
        _trn_last_mip,
        _trn_geom_n,
        _trn_t,
        _trn_b,
      );
      _trn_colors[_i] = _sample.color;
      _trn_normals[_i] = _sample.worldNormal;
      _trn_orms[_i] = _sample.orm;
      _trn_emissions[_i] = _sample.emission;
      if (_is_height) {
        _trn_w[_i] = clamp(_trn_authored[_i] * 2.0 - 1.0 + _sample.height, 0.0001, 1.0);
        _trn_hblend = true;
      }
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
  var _trn_n_raw = select(_trn_geom_n, vec3<f32>(0.0, 0.0, 1.0), _trn_pure_planar) * _trn_def;
  var _trn_ao = _trn_def;
  var _trn_rough = 0.5 * _trn_def;
  var _trn_metal = 0.0;
  var _trn_em = vec3<f32>(0.0);
  for (var _i = 0; _i < 4; _i = _i + 1) {
    let _wi = _trn_w[_i];
    _trn_col = _trn_col + _trn_colors[_i] * _wi;
    _trn_n_raw = _trn_n_raw + _trn_normals[_i] * _wi;
    _trn_ao = _trn_ao + _trn_orms[_i].x * _wi;
    _trn_rough = _trn_rough + _trn_orms[_i].y * _wi;
    _trn_metal = _trn_metal + _trn_orms[_i].z * _wi;
    _trn_em = _trn_em + _trn_emissions[_i] * _wi;
  }

  if (_trn_pure_planar) {
    n = _trn_planar_world_normal(_trn_n_raw, _trn_geom_n, _trn_t, _trn_b);
  } else {
    n = select(_trn_geom_n, normalize(_trn_n_raw), dot(_trn_n_raw, _trn_n_raw) > 1e-8);
  }

  base = _trn_col.rgb;
  alpha = saturate(_trn_col.a);
  ao = saturate(_trn_ao);
  roughness = clamp(_trn_rough, 0.04, 1.0);
  metallic = saturate(_trn_metal);
  emissive = _trn_em;${tail}
`;
}

function buildIdsFsSurfaceWgsl(backend: TerrainFsHookBackend, hasCustomSurface: boolean): string {
  const extra = backend.extraExpr;
  const tail = hasCustomSurface ? buildCustomSurfaceTailWgsl(backend, 'ids') : '';
  return /* wgsl */ `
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

  let _trn_pos = in.local_pos;
  let _trn_dpx = dpdx(_trn_pos);
  let _trn_dpy = dpdy(_trn_pos);
  let _trn_freq = ${extra}[0].x;
  let _trn_h_lo = u32(${extra}[1].x);
  let _trn_h_hi = u32(${extra}[1].y);
  let _trn_detail_p = ${extra}[3];
  let _trn_tri_sharp = ${extra}[4].x;
  let _trn_tri_lo = u32(${extra}[4].y);
  let _trn_tri_hi = u32(${extra}[4].z);
  let _trn_mfreq = ${extra}[5].x;
  let _trn_mac_lo = u32(${extra}[5].y);
  let _trn_mac_hi = u32(${extra}[5].z);
  let _trn_mstr = ${extra}[6].x;
  let _trn_last_mip = ${extra}[7].x;
  let _trn_geom_n = select(-raw_n, raw_n, is_front);
  let _trn_t_raw = vec3<f32>(1.0, 0.0, 0.0) - _trn_geom_n * _trn_geom_n.x;
  let _trn_t = select(vec3<f32>(0.0, 0.0, 1.0), normalize(_trn_t_raw), dot(_trn_t_raw, _trn_t_raw) > 1e-6);
  let _trn_b = cross(_trn_t, _trn_geom_n);

  if (_trn_detail_p.z > 0.5) {
    let _trn_det_uv = _trn_pos.xz * _trn_detail_p.x;
    let _trn_det = textureSampleGrad(t_normal, ${backend.detailSamplerExpr}, _trn_det_uv, _trn_dpx.xz * _trn_detail_p.x, _trn_dpy.xz * _trn_detail_p.x);
    let _trn_bias = exp2((_trn_det * 2.0 - vec4<f32>(1.0)) * _trn_detail_p.y);
    var _trn_mod = _trn_weights;
    for (var _di = 0; _di < 3; _di = _di + 1) {
      let _al = _trn_ids[_di];
      if (_al != 255u && _trn_weights[_di] > 0.0) {
        _trn_mod[_di] = _trn_mod[_di] * _trn_bias[_al & 3u];
      }
    }
    let _trn_tot = _trn_mod.x + _trn_mod.y + _trn_mod.z;
    if (_trn_tot > 0.0) {
      _trn_weights = _trn_mod * ((_trn_weights.x + _trn_weights.y + _trn_weights.z) / _trn_tot);
    }
  }

  var _trn_s_col = array<vec4<f32>, 3>(vec4<f32>(1.0), vec4<f32>(1.0), vec4<f32>(1.0));
  var _trn_s_wn = array<vec3<f32>, 3>(_trn_geom_n, _trn_geom_n, _trn_geom_n);
  var _trn_s_orm = array<vec3<f32>, 3>(vec3<f32>(1.0, 0.5, 0.0), vec3<f32>(1.0, 0.5, 0.0), vec3<f32>(1.0, 0.5, 0.0));
  var _trn_s_em = array<vec3<f32>, 3>(vec3<f32>(0.0), vec3<f32>(0.0), vec3<f32>(0.0));
  var _trn_hblend = false;
  for (var _slot = 0; _slot < 3; _slot = _slot + 1) {
    let _w = _trn_weights[_slot];
    if (_w <= 0.0) { continue; }
    let _lid = _trn_ids[_slot];
    if (_lid != 255u) {
      let _bit = 1u << (_lid & 15u);
      let _use_tri = select((_trn_tri_hi & _bit) != 0u, (_trn_tri_lo & _bit) != 0u, _lid < 16u);
      let _use_mac = select((_trn_mac_hi & _bit) != 0u, (_trn_mac_lo & _bit) != 0u, _lid < 16u);
      let _use_h = select((_trn_h_hi & _bit) != 0u, (_trn_h_lo & _bit) != 0u, _lid < 16u);
      let _layer = _trn_sample_layer_resolved(
        i32(_lid),
        _trn_pos,
        _trn_dpx,
        _trn_dpy,
        _trn_freq,
        select(0.0, _trn_tri_sharp, _use_tri),
        select(0.0, _trn_mfreq, _use_mac),
        select(0.0, _trn_mstr, _use_mac),
        _trn_last_mip,
        _trn_geom_n,
        _trn_t,
        _trn_b,
      );
      _trn_s_col[_slot] = _layer.color;
      _trn_s_wn[_slot] = _layer.worldNormal;
      _trn_s_orm[_slot] = _layer.orm;
      _trn_s_em[_slot] = _layer.emission;
      if (_use_h) {
        _trn_weights[_slot] = clamp(_w * 2.0 - 1.0 + _layer.height, 0.0001, 1.0);
        _trn_hblend = true;
      }
    }
  }
  if (_trn_hblend) {
    let _trn_hsum = _trn_weights.x + _trn_weights.y + _trn_weights.z;
    if (_trn_hsum > 0.0) {
      _trn_weights = _trn_weights / _trn_hsum;
    }
  }

  var _trn_col = vec4<f32>(0.0);
  var _trn_wn_raw = vec3<f32>(0.0);
  var _trn_orm = vec3<f32>(0.0);
  var _trn_em = vec3<f32>(0.0);
  for (var _slot = 0; _slot < 3; _slot = _slot + 1) {
    let _w = _trn_weights[_slot];
    if (_w <= 0.0) { continue; }
    _trn_col = _trn_col + _trn_s_col[_slot] * _w;
    _trn_wn_raw = _trn_wn_raw + _trn_s_wn[_slot] * _w;
    _trn_orm = _trn_orm + _trn_s_orm[_slot] * _w;
    _trn_em = _trn_em + _trn_s_em[_slot] * _w;
  }

  n = select(_trn_geom_n, normalize(_trn_wn_raw), dot(_trn_wn_raw, _trn_wn_raw) > 1e-8);

  base = _trn_col.rgb;
  alpha = saturate(_trn_col.a);
  ao = saturate(_trn_orm.x);
  roughness = clamp(_trn_orm.y, 0.04, 1.0);
  metallic = saturate(_trn_orm.z);
  emissive = _trn_em;${tail}
`;
}

function composeTerrainHelperWgsl(baseSamplingWgsl: string, surfaceWgsl?: string): string {
  if (surfaceWgsl === undefined) return baseSamplingWgsl;
  return `${baseSamplingWgsl}\n${terrainCustomSurfaceContractWgsl()}\n${surfaceWgsl}`;
}

export function buildTerrainBakedWeights4BglShader(forwardExtras = true, surfaceWgsl?: string) {
  return buildKernel4BglCustomSurfaceProgram({
    skinned: false,
    forwardExtras,
    extraVec4Count: TERRAIN_BAKED_EXTRA_VEC4_COUNT,
    customGroup1BindingsWgsl: TERRAIN_BAKED_BINDINGS_WGSL,
    helperWgsl: composeTerrainHelperWgsl(TERRAIN_LAYER_SAMPLING_WGSL, surfaceWgsl),
    fsSurfaceWgsl: buildWeightsFsSurfaceWgsl(BACKEND_4BGL, surfaceWgsl !== undefined),
  });
}

export function buildTerrainBakedWeightsCardCaptureShader(surfaceWgsl?: string) {
  return buildKernel4BglCustomCardCaptureWgsl({
    skinned: false,
    extraVec4Count: TERRAIN_BAKED_EXTRA_VEC4_COUNT,
    customGroup1BindingsWgsl: TERRAIN_BAKED_BINDINGS_WGSL,
    helperWgsl: composeTerrainHelperWgsl(TERRAIN_LAYER_SAMPLING_WGSL, surfaceWgsl),
    fsSurfaceWgsl: buildWeightsFsSurfaceWgsl(BACKEND_4BGL_CARD, surfaceWgsl !== undefined),
  });
}

export function buildTerrainBakedWeightsDeferredGbufferShader(
  compact = false,
  withTemporal = false,
  surfaceWgsl?: string,
) {
  return buildKernel4BglCustomDeferredGbufferWgsl(
    {
      skinned: false,
      extraVec4Count: TERRAIN_BAKED_EXTRA_VEC4_COUNT,
      customGroup1BindingsWgsl: TERRAIN_BAKED_BINDINGS_WGSL,
      helperWgsl: composeTerrainHelperWgsl(TERRAIN_LAYER_SAMPLING_WGSL, surfaceWgsl),
      fsSurfaceWgsl: buildWeightsFsSurfaceWgsl(BACKEND_4BGL, surfaceWgsl !== undefined),
    },
    compact,
    withTemporal,
  );
}

export function buildTerrainBakedIds4BglShader(forwardExtras = true, surfaceWgsl?: string) {
  return buildKernel4BglCustomSurfaceProgram({
    skinned: false,
    forwardExtras,
    extraVec4Count: TERRAIN_BAKED_EXTRA_VEC4_COUNT,
    customGroup1BindingsWgsl: TERRAIN_BAKED_BINDINGS_WGSL,
    helperWgsl: composeTerrainHelperWgsl(TERRAIN_LAYER_SAMPLING_WGSL, surfaceWgsl),
    fsSurfaceWgsl: buildIdsFsSurfaceWgsl(BACKEND_4BGL, surfaceWgsl !== undefined),
  });
}

export function buildTerrainBakedIdsCardCaptureShader(surfaceWgsl?: string) {
  return buildKernel4BglCustomCardCaptureWgsl({
    skinned: false,
    extraVec4Count: TERRAIN_BAKED_EXTRA_VEC4_COUNT,
    customGroup1BindingsWgsl: TERRAIN_BAKED_BINDINGS_WGSL,
    helperWgsl: composeTerrainHelperWgsl(TERRAIN_LAYER_SAMPLING_WGSL, surfaceWgsl),
    fsSurfaceWgsl: buildIdsFsSurfaceWgsl(BACKEND_4BGL_CARD, surfaceWgsl !== undefined),
  });
}

export function buildTerrainBakedIdsDeferredGbufferShader(
  compact = false,
  withTemporal = false,
  surfaceWgsl?: string,
) {
  return buildKernel4BglCustomDeferredGbufferWgsl(
    {
      skinned: false,
      extraVec4Count: TERRAIN_BAKED_EXTRA_VEC4_COUNT,
      customGroup1BindingsWgsl: TERRAIN_BAKED_BINDINGS_WGSL,
      helperWgsl: composeTerrainHelperWgsl(TERRAIN_LAYER_SAMPLING_WGSL, surfaceWgsl),
      fsSurfaceWgsl: buildIdsFsSurfaceWgsl(BACKEND_4BGL, surfaceWgsl !== undefined),
    },
    compact,
    withTemporal,
  );
}

export function buildTerrainUniformFallbackSurfaceSpec(
  mode: 'weights' | 'ids',
  surfaceWgsl?: string,
  hash?: string,
): KernelUniformFallbackSurfaceSpec {
  const key = hash === undefined ? `ecs.uf.terrain:${mode}` : `ecs.uf.terrain:${mode}:cs:${hash}`;
  return {
    key,
    extraVec4Count: TERRAIN_BAKED_EXTRA_VEC4_COUNT,
    helperWgsl: composeTerrainHelperWgsl(terrainLayerSamplingUniformWgsl(), surfaceWgsl),
    fsSurfaceWgsl:
      mode === 'weights'
        ? buildWeightsFsSurfaceWgsl(BACKEND_UNIFORM_FALLBACK, surfaceWgsl !== undefined)
        : buildIdsFsSurfaceWgsl(BACKEND_UNIFORM_FALLBACK, surfaceWgsl !== undefined),
    customTextures: TERRAIN_UNIFORM_CUSTOM_TEXTURES,
  };
}

// Minimal self-contained RT Custom Hit ABI header matching `dynamic-gi/common/shared-common.wgsl`
// and `RT_CUSTOM_HIT_SHARED_WGSL`. Keeping this local avoids pulling the full
// `@forgeax/engine-shader/internal/kernel-wgsl` barrel into `@forgeax/engine-render-kernel`.
const TERRAIN_RT_HIT_ABI_WGSL = /* wgsl */ `
const RT_MAT_FLAG_DOUBLE_SIDED: u32 = 1u << 0u;

struct SceneRtInstance {
  world: mat4x4<f32>,
  prev_world: mat4x4<f32>,
  ids: vec4<u32>,
  flags: vec4<u32>,
  albedo_roughness: vec4<f32>,
  emissive_metallic: vec4<f32>,
  geom: vec4<u32>,
  tex_slots: vec4<u32>,
  uv_xform0: vec4<f32>,
  uv_xform1: vec4<f32>,
  subsurface: vec4<f32>,
};

struct SceneRtTriangle {
  w0: vec4<u32>,
  w1: vec4<u32>,
  w2: vec4<u32>,
};

struct RtCustomHitRecord {
  origin_hit_t: vec4<f32>,
  rd_cone: vec4<f32>,
  meta0: vec4<u32>,
  target_info: vec4<u32>,
  throughput_hitd: vec4<f32>,
  accum_rad_maxd: vec4<f32>,
};

struct RtEvalSurface {
  albedo_roughness: vec4<f32>,
  emissive_metallic: vec4<f32>,
  normal_flags: vec4<u32>,
  subsurface: vec4<f32>,
  clearcoat_aniso: vec4<f32>,
};

fn oct_unpack_snorm2x16(packed: u32) -> vec3<f32> {
  let e = unpack2x16snorm(packed);
  var n = vec3<f32>(e.x, e.y, 1.0 - abs(e.x) - abs(e.y));
  if (n.z < 0.0) {
    let sx = select(-1.0, 1.0, n.x >= 0.0);
    let sy = select(-1.0, 1.0, n.y >= 0.0);
    let ox = (1.0 - abs(n.y)) * sx;
    let oy = (1.0 - abs(n.x)) * sy;
    n.x = ox;
    n.y = oy;
  }
  let len2 = dot(n, n);
  return select(vec3<f32>(0.0, 1.0, 0.0), n * inverseSqrt(max(len2, 1e-12)), len2 > 1e-12 && len2 <= 1e30);
}

fn oct_encode(n_in: vec3<f32>) -> vec2<f32> {
  let inv_l1 = 1.0 / max(abs(n_in.x) + abs(n_in.y) + abs(n_in.z), 1e-6);
  let n = n_in * inv_l1;
  var e = n.xy;
  if (n.z < 0.0) {
    e = vec2<f32>(
      (1.0 - abs(n.y)) * select(-1.0, 1.0, n.x >= 0.0),
      (1.0 - abs(n.x)) * select(-1.0, 1.0, n.y >= 0.0),
    );
  }
  return e;
}
`;

function buildTerrainRtHitEvalWgsl(evalBodyWgsl: string): string {
  return /* wgsl */ `
${TERRAIN_RT_HIT_ABI_WGSL}

struct MaterialUniform {
  albedo: vec4<f32>,
  pbr_params: vec4<f32>,
  emissive_occ: vec4<f32>,
  normal_extra: vec4<f32>,
  uv_xform0: vec4<f32>,
  uv_xform1: vec4<f32>,
  physical0: vec4<f32>,
  physical1: vec4<f32>,
  physical2: vec4<f32>,
  physical3: vec4<f32>,
  clip_control: vec4<f32>,
  clip_planes: array<vec4<f32>, 6>,
  transmission0: vec4<f32>,
  transmission1: vec4<f32>,
  subsurface: vec4<f32>,
  extra: array<vec4<f32>, ${TERRAIN_BAKED_EXTRA_VEC4_COUNT}>,
};

@group(0) @binding(0) var<uniform> u_eval: vec4<u32>;
@group(0) @binding(1) var<storage, read> s_bin_offsets: array<u32>;
@group(0) @binding(2) var<storage, read> s_sorted_indices: array<u32>;
@group(0) @binding(3) var<storage, read> s_custom_hits: array<RtCustomHitRecord>;
@group(0) @binding(4) var<storage, read> rt_instances: array<SceneRtInstance>;
@group(0) @binding(5) var<storage, read> rt_triangles: array<SceneRtTriangle>;
@group(0) @binding(6) var<storage, read_write> out_eval_surfaces: array<RtEvalSurface>;
@group(0) @binding(7) var<uniform> u_mat: MaterialUniform;
@group(0) @binding(8) var t_albedo: texture_2d<f32>;
@group(0) @binding(9) var s_albedo: sampler;
@group(0) @binding(10) var t_normal: texture_2d<f32>;
@group(0) @binding(14) var terrainColorLayers: texture_2d_array<f32>;
@group(0) @binding(15) var terrainNormalHeightLayers: texture_2d_array<f32>;
@group(0) @binding(16) var terrainOrmLayers: texture_2d_array<f32>;
@group(0) @binding(17) var terrainEmissionLayers: texture_2d_array<f32>;
@group(0) @binding(18) var terrainLayerSampler: sampler;

struct TerrainLayerSample {
  color: vec4<f32>,
  normalHeight: vec4<f32>,
  orm: vec3<f32>,
  emission: vec3<f32>,
};

fn _trn_inv_mat3(m: mat3x3<f32>) -> mat3x3<f32> {
  let c0 = m[0];
  let c1 = m[1];
  let c2 = m[2];
  let r0 = cross(c1, c2);
  let r1 = cross(c2, c0);
  let r2 = cross(c0, c1);
  let det = dot(c0, r0);
  if (abs(det) < 1e-12) {
    return mat3x3<f32>(vec3<f32>(1.0, 0.0, 0.0), vec3<f32>(0.0, 1.0, 0.0), vec3<f32>(0.0, 0.0, 1.0));
  }
  let inv_d = 1.0 / det;
  return transpose(mat3x3<f32>(r0 * inv_d, r1 * inv_d, r2 * inv_d));
}

fn _trn_xform_normal(model: mat4x4<f32>, n: vec3<f32>) -> vec3<f32> {
  let c0 = model[0].xyz;
  let c1 = model[1].xyz;
  let c2 = model[2].xyz;
  let det_sign = select(1.0, -1.0, dot(c0, cross(c1, c2)) < 0.0);
  let wn = (cross(c1, c2) * n.x + cross(c2, c0) * n.y + cross(c0, c1) * n.z) * det_sign;
  let len2 = dot(wn, wn);
  return select(vec3<f32>(0.0, 1.0, 0.0), wn * inverseSqrt(len2), len2 > 1e-12);
}

fn _trn_decode_uv(tri: SceneRtTriangle, bary: vec2<f32>) -> vec2<f32> {
  let uv0 = vec2<f32>(bitcast<f32>(tri.w0.x), bitcast<f32>(tri.w0.y));
  let uv1 = vec2<f32>(bitcast<f32>(tri.w0.z), bitcast<f32>(tri.w0.w));
  let uv2 = vec2<f32>(bitcast<f32>(tri.w1.x), bitcast<f32>(tri.w1.y));
  let w0 = 1.0 - bary.x - bary.y;
  return uv0 * w0 + uv1 * bary.x + uv2 * bary.y;
}

fn _trn_authored_weights(uv: vec2<f32>) -> vec4<f32> {
  let control_size = vec2<f32>(textureDimensions(t_albedo, 0));
  let control_uv = (saturate(uv) * (control_size - vec2<f32>(1.0)) + vec2<f32>(0.5)) / max(control_size, vec2<f32>(1.0));
  return textureSampleLevel(t_albedo, s_albedo, control_uv, 0.0);
}

fn _trn_layer_rt(index: i32, uv: vec2<f32>, lod: f32) -> TerrainLayerSample {
  let layer = max(0, index + 1);
  return TerrainLayerSample(
    textureSampleLevel(terrainColorLayers, terrainLayerSampler, uv, layer, lod),
    textureSampleLevel(terrainNormalHeightLayers, terrainLayerSampler, uv, layer, lod),
    textureSampleLevel(terrainOrmLayers, terrainLayerSampler, uv, layer, lod).xyz,
    textureSampleLevel(terrainEmissionLayers, terrainLayerSampler, uv, layer, lod).xyz,
  );
}

@compute @workgroup_size(64, 1, 1)
fn cs_eval_hit_surface(@builtin(global_invocation_id) gid: vec3<u32>) {
  let bin_id = u_eval.x;
  let start = s_bin_offsets[bin_id * 2u];
  let cnt = s_bin_offsets[bin_id * 2u + 1u];
  if (gid.x >= cnt) {
    return;
  }
  let sorted_slot = start + gid.x;
  if (sorted_slot >= arrayLength(&s_sorted_indices)) {
    return;
  }
  let hit_idx = s_sorted_indices[sorted_slot];
  if (hit_idx >= arrayLength(&s_custom_hits) || hit_idx >= arrayLength(&out_eval_surfaces)) {
    return;
  }
  let rec = s_custom_hits[hit_idx];
  let inst_idx = rec.meta0.x;
  if (inst_idx >= arrayLength(&rt_instances)) {
    return;
  }
  let inst = rt_instances[inst_idx];
  let prim_idx = rec.meta0.y;
  let bary = unpack2x16unorm(rec.meta0.z);
  let rd = rec.rd_cone.xyz;
  let hit_t = rec.origin_hit_t.w;
  let cone_spread = max(rec.rd_cone.w, 0.015);
  let hit_pos = rec.origin_hit_t.xyz + rd * hit_t;
  let mat_flags = inst.geom.z;
  let is_double_sided = (mat_flags & RT_MAT_FLAG_DOUBLE_SIDED) != 0u;
  let tri_off = inst.geom.x;
  let tri_cnt = inst.geom.y;
  let tri_len = arrayLength(&rt_triangles);

  var uv = vec2<f32>(0.5, 0.5);
  var wn = vec3<f32>(0.0, 1.0, 0.0);
  var face_wn = vec3<f32>(0.0, 1.0, 0.0);
  var has_tri = false;
  if (prim_idx < tri_cnt && (tri_off + prim_idx) < tri_len) {
    let tri = rt_triangles[tri_off + prim_idx];
    uv = _trn_decode_uv(tri, bary);
    let n0 = oct_unpack_snorm2x16(tri.w1.z);
    let n1 = oct_unpack_snorm2x16(tri.w1.w);
    let n2 = oct_unpack_snorm2x16(tri.w2.x);
    let w0 = 1.0 - bary.x - bary.y;
    let ln_raw = n0 * w0 + n1 * bary.x + n2 * bary.y;
    let face_ln = oct_unpack_snorm2x16(tri.w2.y);
    let ln_len2 = dot(ln_raw, ln_raw);
    let ln = select(face_ln, ln_raw * inverseSqrt(ln_len2), ln_len2 > 1e-6);
    wn = _trn_xform_normal(inst.world, ln);
    face_wn = _trn_xform_normal(inst.world, face_ln);
    has_tri = true;
  }

  let is_backface = has_tri && dot(face_wn, rd) > 0.0;
  if (is_backface && !is_double_sided) {
    let packed_geom_bf = pack2x16snorm(oct_encode(-face_wn));
    out_eval_surfaces[hit_idx] = RtEvalSurface(
      vec4<f32>(0.0, 0.0, 0.0, inst.albedo_roughness.w),
      vec4<f32>(0.0, 0.0, 0.0, inst.emissive_metallic.w),
      vec4<u32>(packed_geom_bf, mat_flags, 1u, packed_geom_bf),
      vec4<f32>(0.0),
      vec4<f32>(0.0),
    );
    return;
  }
  if (is_backface) {
    wn = -wn;
    face_wn = -face_wn;
  }
  if (dot(wn, rd) > 0.0) {
    wn = normalize(wn - rd * (dot(wn, rd) + 0.05));
  }

  let obj_to_world = mat3x3<f32>(inst.world[0].xyz, inst.world[1].xyz, inst.world[2].xyz);
  let pos_os = _trn_inv_mat3(obj_to_world) * (hit_pos - inst.world[3].xyz);
  let _trn_metres = pos_os.xz;
  let ndotv = clamp(abs(dot(face_wn, -rd)), 0.05, 1.0);
  let _trn_cone_w = max(hit_t * cone_spread, 1e-4) / max(ndotv, 0.2);
  let _trn_layer_dims = vec2<f32>(textureDimensions(terrainColorLayers, 0));
  let _trn_tex_res = max(_trn_layer_dims.x, _trn_layer_dims.y);
${evalBodyWgsl}
  let _trn_nt_len2 = dot(_trn_nt_raw, _trn_nt_raw);
  let _trn_nt = select(
    vec3<f32>(0.0, 0.0, 1.0),
    _trn_nt_raw * inverseSqrt(max(_trn_nt_len2, 1e-8)),
    _trn_nt_len2 > 1e-8,
  );
  let _trn_ref = select(vec3<f32>(1.0, 0.0, 0.0), vec3<f32>(0.0, 0.0, 1.0), abs(wn.x) > 0.9);
  let _trn_t_raw = _trn_ref - wn * dot(wn, _trn_ref);
  let _trn_t_len2 = dot(_trn_t_raw, _trn_t_raw);
  let _trn_t = select(
    vec3<f32>(0.0, 0.0, 1.0),
    _trn_t_raw * inverseSqrt(max(_trn_t_len2, 1e-6)),
    _trn_t_len2 > 1e-6,
  );
  let _trn_b = cross(_trn_t, wn);
  let _trn_out_raw = _trn_t * _trn_nt.x + _trn_b * _trn_nt.y + wn * _trn_nt.z;
  let _trn_out_len2 = dot(_trn_out_raw, _trn_out_raw);
  var out_n = select(wn, _trn_out_raw * inverseSqrt(max(_trn_out_len2, 1e-8)), _trn_out_len2 > 1e-8);
  if (dot(out_n, rd) > 0.0) {
    out_n = normalize(out_n - rd * (dot(out_n, rd) + 0.05));
  }

  var _keep: f32 = 0.0;
  if (u_eval.w == 0xdeadbeefu) {
    _keep += u_mat.albedo.x;
    _keep += textureSampleLevel(t_albedo, s_albedo, vec2<f32>(0.0), 0.0).x;
    _keep += textureSampleLevel(t_normal, terrainLayerSampler, vec2<f32>(0.0), 0.0).x;
    _keep += f32(
      textureDimensions(terrainColorLayers, 0).x +
      textureDimensions(terrainNormalHeightLayers, 0).x +
      textureDimensions(terrainOrmLayers, 0).x +
      textureDimensions(terrainEmissionLayers, 0).x
    );
  }
  out_eval_surfaces[hit_idx] = RtEvalSurface(
    vec4<f32>(max(_trn_col.rgb + vec3<f32>(_keep * 0.0), vec3<f32>(0.0)), clamp(_trn_rough, 0.04, 1.0)),
    vec4<f32>(max(_trn_em, vec3<f32>(0.0)), saturate(_trn_metal)),
    vec4<u32>(pack2x16snorm(oct_encode(out_n)), mat_flags, 0u, pack2x16snorm(oct_encode(face_wn))),
    inst.subsurface,
    vec4<f32>(0.0),
  );
}
`;
}

const TERRAIN_WEIGHTS_RT_EVAL_BODY_WGSL = /* wgsl */ `
  var _trn_authored = _trn_authored_weights(uv);
  let _trn_freqs = u_mat.extra[0];
  let _trn_modes = u_mat.extra[1];
  let _trn_indices = u_mat.extra[2];
  let _trn_detail_p = u_mat.extra[3];

  if (_trn_detail_p.z > 0.5) {
    let _trn_det_dims = vec2<f32>(textureDimensions(t_normal, 0));
    let _trn_det_lod = clamp(log2(max(_trn_cone_w * _trn_detail_p.x * max(_trn_det_dims.x, _trn_det_dims.y), 1.0)), 0.0, 10.0);
    let _trn_det = textureSampleLevel(t_normal, terrainLayerSampler, _trn_metres * _trn_detail_p.x, _trn_det_lod);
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
    let _layer_idx = i32(_trn_indices[_i]);
    let _is_height = _trn_modes[_i] == 1.0;
    if (_layer_idx < 0 || (!_is_height && _trn_authored[_i] <= 1e-5)) {
      _trn_colors[_i] = vec4<f32>(1.0);
      _trn_normals[_i] = vec4<f32>(0.0, 0.0, 1.0, 0.0);
      _trn_orms[_i] = vec3<f32>(1.0, 0.5, 0.0);
      _trn_emissions[_i] = vec3<f32>(0.0);
      _trn_w[_i] = 0.0;
      continue;
    }
    let _freq = _trn_freqs[_i];
    let _lod = clamp(log2(max(_trn_cone_w * _freq * _trn_tex_res, 1.0)), 0.0, 10.0);
    let _sample = _trn_layer_rt(_layer_idx, _trn_metres * _freq, _lod);
    _trn_colors[_i] = _sample.color;
    _trn_normals[_i] = _sample.normalHeight;
    _trn_orms[_i] = _sample.orm;
    _trn_emissions[_i] = _sample.emission;
    if (_is_height) {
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
    if (i32(_trn_indices[_i]) >= 0 && _trn_modes[_i] == 2.0) {
      _trn_w = _trn_w * (1.0 - _trn_authored[_i]);
      _trn_def = _trn_def * (1.0 - _trn_authored[_i]);
      _trn_w[_i] = _trn_authored[_i];
    }
  }

  var _trn_col = vec4<f32>(1.0) * _trn_def;
  var _trn_nt_raw = vec3<f32>(0.0, 0.0, 1.0) * _trn_def;
  var _trn_rough = 0.5 * _trn_def;
  var _trn_metal = 0.0;
  var _trn_em = vec3<f32>(0.0);
  for (var _i = 0; _i < 4; _i = _i + 1) {
    let _wi = _trn_w[_i];
    _trn_col = _trn_col + _trn_colors[_i] * _wi;
    _trn_nt_raw = _trn_nt_raw + _trn_normals[_i].xyz * _wi;
    _trn_rough = _trn_rough + _trn_orms[_i].y * _wi;
    _trn_metal = _trn_metal + _trn_orms[_i].z * _wi;
    _trn_em = _trn_em + _trn_emissions[_i] * _wi;
  }
`;

const TERRAIN_IDS_RT_EVAL_BODY_WGSL = /* wgsl */ `
  let _trn_size = textureDimensions(t_albedo, 0);
  let _trn_point = saturate(uv) * vec2<f32>(_trn_size - vec2<u32>(1u));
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
  let _trn_uv = _trn_metres * _trn_freq;
  let _trn_lod = clamp(log2(max(_trn_cone_w * _trn_freq * _trn_tex_res, 1.0)), 0.0, 10.0);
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
      let _layer = _trn_layer_rt(i32(_trn_ids[_slot]), _trn_uv, _trn_lod);
      _trn_col = _trn_col + _layer.color * _w;
      _trn_nt_raw = _trn_nt_raw + _layer.normalHeight.xyz * _w;
      _trn_orm = _trn_orm + _layer.orm * _w;
      _trn_em = _trn_em + _layer.emission * _w;
    }
  }
  let _trn_rough = _trn_orm.y;
  let _trn_metal = _trn_orm.z;
`;

export function buildTerrainBakedWeightsRtHitEvalWgsl(): string {
  return buildTerrainRtHitEvalWgsl(TERRAIN_WEIGHTS_RT_EVAL_BODY_WGSL);
}

export function buildTerrainBakedIdsRtHitEvalWgsl(): string {
  return buildTerrainRtHitEvalWgsl(TERRAIN_IDS_RT_EVAL_BODY_WGSL);
}
