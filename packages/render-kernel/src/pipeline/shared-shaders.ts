import type {
  KernelStandardCameraInput,
  KernelStandardFogInput,
  KernelSurfaceMaterialInput,
} from './types.js';

// Shared shader programs and vertex input layouts for the desktop and Standard pipelines.

// Each pipeline owns its descriptor arrays, including the public Standard layouts.
export function standardVertexLayout(): readonly GPUVertexBufferLayout[] {
  return [
    {
      arrayStride: 48,
      attributes: [
        { shaderLocation: 0, offset: 0, format: 'float32x3' },
        { shaderLocation: 1, offset: 12, format: 'float32x3' },
        { shaderLocation: 2, offset: 24, format: 'float32x2' },
        { shaderLocation: 3, offset: 32, format: 'float32x4' },
      ],
    },
  ];
}

export function skinnedVertexLayout(): readonly GPUVertexBufferLayout[] {
  return [
    {
      arrayStride: 80,
      attributes: [
        { shaderLocation: 0, offset: 0, format: 'float32x3' },
        { shaderLocation: 1, offset: 12, format: 'float32x3' },
        { shaderLocation: 2, offset: 24, format: 'float32x2' },
        { shaderLocation: 3, offset: 32, format: 'float32x4' },
        { shaderLocation: 4, offset: 48, format: 'float32x4' },
        { shaderLocation: 5, offset: 64, format: 'float32x4' },
      ],
    },
  ];
}

export function debugLineVertexLayout(): readonly GPUVertexBufferLayout[] {
  return [
    {
      arrayStride: 28,
      attributes: [
        { shaderLocation: 0, offset: 0, format: 'float32x3' },
        { shaderLocation: 1, offset: 12, format: 'float32x4' },
      ],
    },
  ];
}

export const KERNEL_FULLSCREEN_OUTPUT = /* wgsl */ `struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
};`;

export const KERNEL_FULLSCREEN_VERTEX = /* wgsl */ `@vertex
fn vs_main(@builtin(vertex_index) idx: u32) -> VsOut {
  var p = array<vec2<f32>, 3>(vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
  var uv = array<vec2<f32>, 3>(vec2(0.0, 1.0), vec2(2.0, 1.0), vec2(0.0, -1.0));
  var o: VsOut;
  o.pos = vec4<f32>(p[idx], 0.0, 1.0);
  o.uv = uv[idx];
  return o;
}`;

export const KERNEL_FULLSCREEN_TRIANGLE = /* wgsl */ `${KERNEL_FULLSCREEN_OUTPUT}
${KERNEL_FULLSCREEN_VERTEX}`;

const KERNEL_VIEW_FIELDS = /* wgsl */ `  view_proj: mat4x4<f32>,
  cascade_vp: array<mat4x4<f32>, 4>,
  cascade_splits: vec4<f32>,
  cascade_atlas_rect: array<vec4<f32>, 4>,
  camera_pos_exposure: vec4<f32>,
  sky_color_intensity: vec4<f32>,
  ground_color_bias: vec4<f32>,
  light_meta: vec4<u32>,
  shadow_atlas_meta: vec4<f32>,
  fog_params0: vec4<f32>,
  fog_params1: vec4<f32>,
  fog_params2: vec4<f32>,`;

export function fogModeToCode(mode: KernelStandardFogInput['mode'] | undefined): number {
  if (mode === 'exp') return 1;
  if (mode === 'exp2') return 2;
  return mode === 'linear' ? 3 : 0;
}

/** CPU writer for the shared prefix of both ViewUniform shader layouts. */
export class KernelViewUniform {
  readonly f32: Float32Array;
  private readonly u32: Uint32Array;
  readonly bytes: Uint8Array;

  constructor(byteLength: number) {
    const buffer = new ArrayBuffer(byteLength);
    this.f32 = new Float32Array(buffer);
    this.u32 = new Uint32Array(buffer);
    this.bytes = new Uint8Array(buffer);
  }

  begin(camera: Pick<KernelStandardCameraInput, 'viewProj' | 'position' | 'exposure'>): void {
    const f = this.f32;
    f.fill(0);
    f.set(camera.viewProj);
    f[100] = camera.position[0];
    f[101] = camera.position[1];
    f[102] = camera.position[2];
    f[103] = camera.exposure ?? 1;
  }

  cascade(index: number, vp: Float32Array | undefined): void {
    const base = 16 + index * 16;
    if (vp) this.f32.set(vp, base);
    else this.f32[base] = this.f32[base + 5] = this.f32[base + 10] = this.f32[base + 15] = 1;
  }

  atlas(tiled: boolean, inverseSize: number, z: number, w: number): void {
    const f = this.f32;
    for (let c = 0; c < 4; c++) {
      const base = 84 + c * 4;
      f[base] = tiled ? (c & 1) * 0.5 : 0;
      f[base + 1] = tiled ? (c >> 1) * 0.5 : 0;
      f[base + 2] = tiled ? 0.5 : 1;
      f[base + 3] = tiled ? 0.5 : 1;
    }
    f[116] = f[117] = inverseSize;
    f[118] = z;
    f[119] = w;
  }

  atlasGrid(cols: number, rows: number, invW: number, invH: number): void {
    const f = this.f32;
    const cSafe = Math.max(1, cols);
    const rSafe = Math.max(1, rows);
    const wScale = 1 / cSafe;
    const hScale = 1 / rSafe;
    for (let c = 0; c < 4; c++) {
      const base = 84 + c * 4;
      f[base] = (c % cSafe) * wScale;
      f[base + 1] = Math.floor(c / cSafe) * hScale;
      f[base + 2] = wScale;
      f[base + 3] = hScale;
    }
    f[116] = invW;
    f[117] = invH;
    f[118] = cSafe;
    f[119] = rSafe;
  }

  skylight(
    sky: readonly [number, number, number],
    intensity: number,
    ground: readonly [number, number, number],
    bias: number,
  ): void {
    const f = this.f32;
    f[104] = sky[0];
    f[105] = sky[1];
    f[106] = sky[2];
    f[107] = intensity;
    f[108] = ground[0];
    f[109] = ground[1];
    f[110] = ground[2];
    f[111] = bias;
  }

  lights(count: number, shadow: boolean, shadowIndex: number, cascadeCount: number): void {
    this.u32[112] = count;
    this.u32[113] = shadow ? 1 : 0;
    this.u32[114] = shadowIndex;
    this.u32[115] = cascadeCount;
  }

  fog(fog?: KernelStandardFogInput): void {
    const f = this.f32;
    f[120] = fog?.color[0] ?? 0;
    f[121] = fog?.color[1] ?? 0;
    f[122] = fog?.color[2] ?? 0;
    f[123] = fogModeToCode(fog?.mode);
    f[124] = fog?.density ?? 0.02;
    f[125] = fog?.heightFalloff ?? 0;
    f[126] = fog?.near ?? 10;
    f[127] = fog?.far ?? 100;
    f[128] = fog?.maxOpacity ?? 1;
  }
}

export const KERNEL_STANDARD_VIEW_UNIFORM = /* wgsl */ `struct ViewUniform {
${KERNEL_VIEW_FIELDS}
  clip_plane: vec4<f32>,
  env_meta: vec4<f32>,
  light_extra: array<vec4<f32>, 48>,
  view_mat: mat4x4<f32>,
};`;

export const KERNEL_SCENE_OBJECT = /* wgsl */ `struct SceneObjectGpu {
  world: mat4x4<f32>,
  params0: vec4<f32>,
  params1: vec4<f32>,
};`;

export function writeKernelMaterialUniform(
  out: Float32Array,
  input: KernelSurfaceMaterialInput,
  transparent: boolean,
  hasNormalMap: boolean,
  extraFlags = 0,
): void {
  out[0] = input.baseColor[0];
  out[1] = input.baseColor[1];
  out[2] = input.baseColor[2];
  out[3] = input.baseColor[3];
  out[4] = input.roughness ?? 0.5;
  out[5] = input.metallic ?? 0;
  out[6] = input.alphaCutoff ?? 0.5;
  out[7] =
    (transparent ? 1 : 0) |
    (input.alphaMode === 'mask' ? 2 : 0) |
    (hasNormalMap ? 4 : 0) |
    extraFlags;
  out[8] = input.emissive?.[0] ?? 0;
  out[9] = input.emissive?.[1] ?? 0;
  out[10] = input.emissive?.[2] ?? 0;
  out[11] = input.occlusionStrength ?? 1;
  out[12] = input.normalScale ?? 1;
  out[13] = out[14] = out[15] = 0;
}

export const KERNEL_STANDARD_MATERIAL_UNIFORM = /* wgsl */ `struct MaterialUniform {
  albedo: vec4<f32>,
  pbr_params: vec4<f32>,
  emissive_occ: vec4<f32>,
  normal_extra: vec4<f32>,
  uv_xform0: vec4<f32>,
  uv_xform1: vec4<f32>,
};`;

// Bloom parameters are threshold, intensity and inverse texture dimensions.
export const WGSL_KERNEL_BLOOM_EXTRACT_H = /* wgsl */ `
struct BloomUniform {
  params: vec4<f32>,
};
@group(0) @binding(0) var t_src: texture_2d<f32>;
@group(0) @binding(1) var s_src: sampler;
@group(0) @binding(2) var<uniform> u_bloom: BloomUniform;
${KERNEL_FULLSCREEN_TRIANGLE}
fn bright_pass(c: vec3<f32>, thresh: f32) -> vec3<f32> {
  if (thresh < 0.0) { return max(c, vec3<f32>(0.0)); }
  let lum = dot(c, vec3<f32>(0.2126, 0.7152, 0.0722));
  let contrib = max(lum - thresh, 0.0) / max(lum, 1e-4);
  return max(c * contrib, vec3<f32>(0.0));
}
@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let dx = vec2<f32>(u_bloom.params.z * 1.5, 0.0);
  let t = u_bloom.params.x;
  var acc = bright_pass(textureSample(t_src, s_src, in.uv).rgb, t) * 0.227027;
  acc = acc + bright_pass(textureSample(t_src, s_src, in.uv + dx).rgb, t) * 0.1945946;
  acc = acc + bright_pass(textureSample(t_src, s_src, in.uv - dx).rgb, t) * 0.1945946;
  acc = acc + bright_pass(textureSample(t_src, s_src, in.uv + dx * 2.0).rgb, t) * 0.1216216;
  acc = acc + bright_pass(textureSample(t_src, s_src, in.uv - dx * 2.0).rgb, t) * 0.1216216;
  acc = acc + bright_pass(textureSample(t_src, s_src, in.uv + dx * 3.0).rgb, t) * 0.0702703;
  acc = acc + bright_pass(textureSample(t_src, s_src, in.uv - dx * 3.0).rgb, t) * 0.0702703;
  return vec4<f32>(acc, 1.0);
}
`;

const KERNEL_PBR_BINDINGS_BODY = /* wgsl */ `${KERNEL_SCENE_OBJECT}
struct SceneLightGpu {
  position_range: vec4<f32>,
  direction_intensity: vec4<f32>,
  color_outer_cos: vec4<f32>,
  flags_meta: vec4<u32>,
};

@group(0) @binding(0) var<uniform> u_view: ViewUniform;
@group(1) @binding(0) var<uniform> u_mat: MaterialUniform;
@group(1) @binding(1) var t_albedo: texture_2d<f32>;
@group(1) @binding(2) var s_albedo: sampler;
@group(1) @binding(3) var t_normal: texture_2d<f32>;
@group(1) @binding(4) var t_metallic_roughness: texture_2d<f32>;
@group(1) @binding(5) var t_emissive: texture_2d<f32>;
@group(1) @binding(6) var t_occlusion: texture_2d<f32>;
@group(2) @binding(0) var<storage, read> s_objects: array<SceneObjectGpu>;
@group(2) @binding(1) var<storage, read> s_lights: array<SceneLightGpu>;
@group(2) @binding(2) var t_shadow: texture_depth_2d;
@group(2) @binding(3) var s_shadow: sampler_comparison;`;

const KERNEL_SKIN_BINDING = /* wgsl */ `
@group(2) @binding(4) var<storage, read> s_skin_joints: array<mat4x4<f32>>;`;

export function kernelPbrBindings(skinned: boolean): string {
  const base = `${KERNEL_STANDARD_MATERIAL_UNIFORM}\n${KERNEL_PBR_BINDINGS_BODY}`;
  return skinned ? `${base}${KERNEL_SKIN_BINDING}` : base;
}

const KERNEL_SKIN_INPUTS = /* wgsl */ `
  @location(4) joints: vec4<f32>,
  @location(5) weights: vec4<f32>,`;

const KERNEL_SKIN_MATRIX = /* wgsl */ `
  let slot_raw = u32(max(obj.params1.w, 0.0) + 0.5);
  var skin_mat = obj.world;
  if (slot_raw > 0u) {
    let base_j = slot_raw - 1u;
    let blended =
      s_skin_joints[base_j + u32(joints.x + 0.5)] * weights.x +
      s_skin_joints[base_j + u32(joints.y + 0.5)] * weights.y +
      s_skin_joints[base_j + u32(joints.z + 0.5)] * weights.z +
      s_skin_joints[base_j + u32(joints.w + 0.5)] * weights.w;
    if (obj.params1.z > 0.5) {
      skin_mat = obj.world * blended;
    } else {
      skin_mat = blended;
    }
  }`;

export function kernelPbrVertex(skinned: boolean, withVertexColor = false): string {
  const transform = skinned ? 'skin_mat' : 'obj.world';
  const tangentBlock = withVertexColor
    ? `  let has_vcolor = tangent.w > 1.5;
  out.v_color = select(vec3<f32>(1.0, 1.0, 1.0), tangent.xyz, has_vcolor);
  let has_tangent = !has_vcolor && abs(tangent.w) > 0.5;
  if (has_tangent) {
    let wt = (${transform} * vec4<f32>(tangent.xyz, 0.0)).xyz;
    let t_len = length(wt);
    let t_norm = select(vec3<f32>(1.0, 0.0, 0.0), wt / t_len, t_len > 1e-6);
    out.world_t = vec4<f32>(t_norm, tangent.w);
  } else {
    out.world_t = vec4<f32>(0.0, 0.0, 0.0, 0.0);
  }`
    : `  let wt = (${transform} * vec4<f32>(tangent.xyz, 0.0)).xyz;
  let t_len = length(wt);
  let t_norm = select(vec3<f32>(1.0, 0.0, 0.0), wt / t_len, t_len > 1e-6);
  out.world_t = vec4<f32>(t_norm, select(1.0, tangent.w, abs(tangent.w) > 0.5));`;
  return /* wgsl */ `struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) world_pos: vec3<f32>,
  @location(1) world_n: vec3<f32>,
  @location(2) uv: vec2<f32>,
  @location(3) world_t: vec4<f32>,
  @location(4) tint: vec4<f32>,${withVertexColor ? '\n  @location(5) v_color: vec3<f32>,' : ''}
};

@vertex
fn vs_main(
  @location(0) pos: vec3<f32>,
  @location(1) normal: vec3<f32>,
  @location(2) uv: vec2<f32>,
  @location(3) tangent: vec4<f32>,${skinned ? KERNEL_SKIN_INPUTS : ''}
  @builtin(instance_index) inst: u32,
) -> VsOut {
  let obj = s_objects[s_instance_rows[inst]];${skinned ? KERNEL_SKIN_MATRIX : ''}
  let wp = ${transform} * vec4<f32>(pos, 1.0);
  var out: VsOut;
  out.pos = u_view.view_proj * wp;
  out.world_pos = wp.xyz;
  let wn = (${transform} * vec4<f32>(normal, 0.0)).xyz;
  let n_len = length(wn);
  out.world_n = select(vec3<f32>(0.0, 1.0, 0.0), wn / n_len, n_len > 1e-6);
${tangentBlock}
  out.uv = uv;
  let has_tint = obj.params0.w > 0.0;
  out.tint = select(vec4<f32>(1.0, 1.0, 1.0, 1.0), obj.params0, has_tint);
  return out;
}`;
}

export function kernelPbrLighting(
  compare: 'textureSampleCompareLevel' | 'textureSampleCompare',
): string {
  return /* wgsl */ `fn sample_cascade_pcf(cascade_idx: u32, world_pos: vec3<f32>, n: vec3<f32>) -> vec2<f32> {
  let bias_scale = 0.04 * (1.0 + f32(cascade_idx) * 0.6);
  let shadow_clip = u_view.cascade_vp[cascade_idx] * vec4<f32>(world_pos + n * bias_scale, 1.0);
  let shadow_ndc = shadow_clip.xyz / max(shadow_clip.w, 1e-5);
  let tile_uv = vec2<f32>(shadow_ndc.x * 0.5 + 0.5, 0.5 - shadow_ndc.y * 0.5);
  let in_bounds = tile_uv.x >= 0.002 && tile_uv.x <= 0.998 &&
    tile_uv.y >= 0.002 && tile_uv.y <= 0.998 &&
    shadow_ndc.z >= 0.0 && shadow_ndc.z <= 1.0;
  let rect = u_view.cascade_atlas_rect[cascade_idx];
  let texel = u_view.shadow_atlas_meta.xy;
  let min_uv = rect.xy + texel;
  let max_uv = rect.xy + rect.zw - texel;
  let atlas_uv = clamp(rect.xy + tile_uv * rect.zw, min_uv, max_uv);
  let cmp_depth = shadow_ndc.z - u_view.ground_color_bias.w * (1.0 + f32(cascade_idx) * 0.45);
  var sum = ${compare}(t_shadow, s_shadow, atlas_uv, cmp_depth);
  sum = sum + ${compare}(t_shadow, s_shadow, clamp(atlas_uv + vec2<f32>(texel.x, 0.0), min_uv, max_uv), cmp_depth);
  sum = sum + ${compare}(t_shadow, s_shadow, clamp(atlas_uv - vec2<f32>(texel.x, 0.0), min_uv, max_uv), cmp_depth);
  sum = sum + ${compare}(t_shadow, s_shadow, clamp(atlas_uv + vec2<f32>(0.0, texel.y), min_uv, max_uv), cmp_depth);
  sum = sum + ${compare}(t_shadow, s_shadow, clamp(atlas_uv - vec2<f32>(0.0, texel.y), min_uv, max_uv), cmp_depth);
  return vec2<f32>(sum * 0.2, select(0.0, 1.0, in_bounds));
}

fn sample_point_shadow_pcf(
  base_slot: u32,
  light_pos: vec3<f32>,
  near_z: f32,
  far_z: f32,
  world_pos: vec3<f32>,
  n: vec3<f32>,
) -> f32 {
  let d = (world_pos + n * 0.04) - light_pos;
  let ad = abs(d);
  var face: u32 = 0u;
  var z_eye: f32 = 1.0;
  var ndc_xy = vec2<f32>(0.0);
  if (ad.x >= ad.y && ad.x >= ad.z) {
    if (d.x >= 0.0) {
      face = 0u;
      z_eye = d.x;
      ndc_xy = vec2<f32>(d.z, d.y) / z_eye;
    } else {
      face = 1u;
      z_eye = -d.x;
      ndc_xy = vec2<f32>(-d.z, d.y) / z_eye;
    }
  } else if (ad.y >= ad.x && ad.y >= ad.z) {
    if (d.y >= 0.0) {
      face = 2u;
      z_eye = d.y;
      ndc_xy = vec2<f32>(d.x, d.z) / z_eye;
    } else {
      face = 3u;
      z_eye = -d.y;
      ndc_xy = vec2<f32>(d.x, -d.z) / z_eye;
    }
  } else {
    if (d.z >= 0.0) {
      face = 4u;
      z_eye = d.z;
      ndc_xy = vec2<f32>(-d.x, d.y) / z_eye;
    } else {
      face = 5u;
      z_eye = -d.z;
      ndc_xy = vec2<f32>(d.x, d.y) / z_eye;
    }
  }
  let in_range = z_eye > near_z && z_eye < far_z;
  let tile_uv = clamp(vec2<f32>(ndc_xy.x * 0.5 + 0.5, 0.5 - ndc_xy.y * 0.5), vec2<f32>(0.0), vec2<f32>(1.0));
  let slot = base_slot + face;
  let cols_u = max(u32(u_view.shadow_atlas_meta.z + 0.5), 1u);
  let cols = f32(cols_u);
  let rows = max(u_view.shadow_atlas_meta.w, 1.0);
  let col = f32(slot % cols_u);
  let row = f32(slot / cols_u);
  let rect_xy = vec2<f32>(col / cols, row / rows);
  let rect_zw = vec2<f32>(1.0 / cols, 1.0 / rows);
  let texel = u_view.shadow_atlas_meta.xy;
  let min_uv = rect_xy + texel;
  let max_uv = rect_xy + rect_zw - texel;
  let atlas_uv = clamp(rect_xy + tile_uv * rect_zw, min_uv, max_uv);
  let safe_z = max(z_eye, near_z);
  let ndc_z = (far_z * (safe_z - near_z)) / max(safe_z * (far_z - near_z), 1e-5);
  let cmp_depth = ndc_z - u_view.ground_color_bias.w;
  var sum = ${compare}(t_shadow, s_shadow, atlas_uv, cmp_depth);
  sum = sum + ${compare}(t_shadow, s_shadow, clamp(atlas_uv + vec2<f32>(texel.x, 0.0), min_uv, max_uv), cmp_depth);
  sum = sum + ${compare}(t_shadow, s_shadow, clamp(atlas_uv - vec2<f32>(texel.x, 0.0), min_uv, max_uv), cmp_depth);
  sum = sum + ${compare}(t_shadow, s_shadow, clamp(atlas_uv + vec2<f32>(0.0, texel.y), min_uv, max_uv), cmp_depth);
  sum = sum + ${compare}(t_shadow, s_shadow, clamp(atlas_uv - vec2<f32>(0.0, texel.y), min_uv, max_uv), cmp_depth);
  return select(1.0, sum * 0.2, in_range);
}

fn eval_shadow(world_pos: vec3<f32>, n: vec3<f32>, cam_dist: f32) -> f32 {
  if (u_view.light_meta.y == 0u) {
    return 1.0;
  }
  let cascade_count = max(1u, min(u_view.light_meta.w, 4u));
  var chosen: u32 = cascade_count - 1u;
  if (cascade_count > 1u) {
    if (cam_dist <= u_view.cascade_splits.x) {
      chosen = 0u;
    } else if (cascade_count > 2u && cam_dist <= u_view.cascade_splits.y) {
      chosen = 1u;
    } else if (cascade_count > 3u && cam_dist <= u_view.cascade_splits.z) {
      chosen = 2u;
    }
  }
  let s0 = sample_cascade_pcf(chosen, world_pos, n);
  if (s0.y > 0.5) {
    return s0.x;
  }
  if (chosen + 1u < cascade_count) {
    let s1 = sample_cascade_pcf(chosen + 1u, world_pos, n);
    return select(1.0, s1.x, s1.y > 0.5);
  }
  return 1.0;
}

fn d_ggx(ndoth: f32, alpha: f32) -> f32 {
  let a2 = alpha * alpha;
  let d = ndoth * ndoth * (a2 - 1.0) + 1.0;
  return a2 / max(PI * d * d, 1e-6);
}

fn g_schlick_ggx(ndotx: f32, k: f32) -> f32 {
  return ndotx / max(ndotx * (1.0 - k) + k, 1e-5);
}

fn f_schlick(cos_theta: f32, f0: vec3<f32>) -> vec3<f32> {
  return f0 + (vec3<f32>(1.0) - f0) * pow(clamp(1.0 - cos_theta, 0.0, 1.0), 5.0);
}`;
}

const KERNEL_PUNCTUAL_SHADOW = /* wgsl */ `
      if (light.flags_meta.y != 0u && u_view.light_meta.y != 0u) {
        if (kind == 1u) {
          if (extra.x >= 0.0) {
            let p_slot = u32(extra.x + 0.5);
            let p_near = max(extra.z, 0.02);
            let p_far = max(extra.w, p_near + 0.5);
            atten = atten * sample_point_shadow_pcf(p_slot, light.position_range.xyz, p_near, p_far, in.world_pos, geom_n);
          }
        } else if (light.flags_meta.z > 0u) {
          let slot = min(light.flags_meta.z - 1u, 3u);
          let sp = sample_cascade_pcf(slot, in.world_pos, geom_n);
          if (sp.y > 0.5) {
            atten = atten * sp.x;
          }
        }
      }`;

// The geometry and normal inputs have been sampled by the material fragment.
export function kernelPbrDirectLighting(localShadows: boolean, extendedLights = false): string {
  const maxLights = extendedLights ? '48u' : '16u';
  const decayBlock = extendedLights
    ? `      let extra = u_view.light_extra[i];
      let decay = extra.y;
      if (decay <= 0.0) {
        atten = 1.0;
      } else if (abs(decay - 2.0) < 0.001) {
        atten = 1.0 / dist_sq;
      } else {
        atten = 1.0 / pow(max(dist, 0.05), decay);
      }`
    : `      atten = 1.0 / dist_sq;`;
  const spotBlock = extendedLights
    ? `        let inner_cos = max(extra.x, outer_cos + 0.001);
        let cone = smoothstep(outer_cos, inner_cos, cos_theta);`
    : `        let inner_cos = min(1.0, outer_cos + (1.0 - outer_cos) * 0.35);
        let cone = smoothstep(outer_cos, max(inner_cos, outer_cos + 0.001), cos_theta);`;
  return /* wgsl */ `  let to_cam = u_view.camera_pos_exposure.xyz - in.world_pos;
  let cam_dist = length(to_cam);
  let v = to_cam / max(cam_dist, 1e-5);
  let ndotv = max(dot(n, v), 0.001);
  let f0 = mix(vec3<f32>(0.04), base, metallic);
  let alpha_r = roughness * roughness;
  let k_direct = ((roughness + 1.0) * (roughness + 1.0)) * 0.125;

  let dir_shadow = eval_shadow(in.world_pos, geom_n, cam_dist);
  let light_count = min(u_view.light_meta.x, ${maxLights});
  let shadow_idx = u_view.light_meta.z;

  var direct = vec3<f32>(0.0);
  for (var i: u32 = 0u; i < light_count; i = i + 1u) {
    let light = s_lights[i];
    let kind = light.flags_meta.x;
    var l = vec3<f32>(0.0, 1.0, 0.0);
    var atten = 1.0;
    if (kind == 0u) {
      let d_len = length(light.direction_intensity.xyz);
      l = select(vec3<f32>(0.0, 1.0, 0.0), -light.direction_intensity.xyz / d_len, d_len > 1e-6);
      if (i == shadow_idx && light.flags_meta.y != 0u) {
        atten = dir_shadow;
      }
    } else {
      let to_light = light.position_range.xyz - in.world_pos;
      let dist_sq = max(dot(to_light, to_light), 0.0025);
      let dist = sqrt(dist_sq);
      l = to_light / dist;
${decayBlock}
      let rng = light.position_range.w;
      if (rng > 0.0 && rng < 1e8) {
        let ratio = dist / rng;
        let win = clamp(1.0 - ratio * ratio * ratio * ratio, 0.0, 1.0);
        atten = atten * win * win;
      }
      if (kind == 2u) {
        let spot_dir = normalize(light.direction_intensity.xyz);
        let cos_theta = dot(-l, spot_dir);
        let outer_cos = light.color_outer_cos.w;
${spotBlock}
        atten = atten * cone;
      }${localShadows ? KERNEL_PUNCTUAL_SHADOW : ''}
    }
    let ndotl = max(dot(n, l), 0.0);
    if (ndotl > 0.0 && atten > 0.0) {
      let h = normalize(l + v);
      let ndoth = max(dot(n, h), 0.0);
      let hdotv = max(dot(h, v), 0.0);
      let d_term = d_ggx(ndoth, alpha_r);
      let g_term = g_schlick_ggx(ndotv, k_direct) * g_schlick_ggx(ndotl, k_direct);
      let f_term = f_schlick(hdotv, f0);
      let spec = (d_term * g_term * f_term) / max(4.0 * ndotv * ndotl, 0.001);
      let kd = (vec3<f32>(1.0) - f_term) * (1.0 - metallic);
      let radiance = light.color_outer_cos.rgb * light.direction_intensity.w * atten;
      direct = direct + (kd * base * (1.0 / PI) + spec) * radiance * ndotl;
    }
  }`;
}

function kernelShadowShader(skinned: boolean): string {
  return /* wgsl */ `
struct ShadowViewUniform {
  view_proj: mat4x4<f32>,
  light_vp: mat4x4<f32>,
};
${KERNEL_SCENE_OBJECT}
@group(0) @binding(0) var<uniform> u_view: ShadowViewUniform;
@group(2) @binding(0) var<storage, read> s_objects: array<SceneObjectGpu>;${skinned ? KERNEL_SKIN_BINDING : ''}
@group(3) @binding(0) var<storage, read> s_instance_rows: array<u32>;

@vertex
fn vs_shadow(
  @location(0) pos: vec3<f32>,${skinned ? KERNEL_SKIN_INPUTS : ''}
  @builtin(instance_index) inst: u32,
) -> @builtin(position) vec4<f32> {
  let obj = s_objects[s_instance_rows[inst]];${skinned ? KERNEL_SKIN_MATRIX : ''}
  return u_view.light_vp * (${skinned ? 'skin_mat' : 'obj.world'} * vec4<f32>(pos, 1.0));
}
`;
}

export const WGSL_KERNEL_SHADOW_DEPTH = kernelShadowShader(false);
export const WGSL_KERNEL_SHADOW_SKINNED = kernelShadowShader(true);

export const WGSL_KERNEL_SKYBOX = /* wgsl */ `
struct SkyUniform {
  inv_view_proj: mat4x4<f32>,
  zenith_intensity: vec4<f32>,
  horizon_pad: vec4<f32>,
  ground_pad: vec4<f32>,
};
@group(0) @binding(0) var<uniform> u_sky: SkyUniform;
struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) ndc: vec2<f32>,
};
@vertex
fn vs_main(@builtin(vertex_index) idx: u32) -> VsOut {
  var p = array<vec2<f32>, 3>(vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
  var o: VsOut;
  o.pos = vec4<f32>(p[idx], 0.0, 1.0);
  o.ndc = p[idx];
  return o;
}
@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let near_w = u_sky.inv_view_proj * vec4<f32>(in.ndc, 0.0, 1.0);
  let far_w = u_sky.inv_view_proj * vec4<f32>(in.ndc, 1.0, 1.0);
  let dir = normalize(far_w.xyz / max(abs(far_w.w), 1e-5) - near_w.xyz / max(abs(near_w.w), 1e-5));
  let y = dir.y;
  var col = u_sky.horizon_pad.rgb;
  if (y >= 0.0) {
    col = mix(u_sky.horizon_pad.rgb, u_sky.zenith_intensity.rgb, pow(clamp(y, 0.0, 1.0), 0.65));
  } else {
    col = mix(u_sky.horizon_pad.rgb, u_sky.ground_pad.rgb, pow(clamp(-y, 0.0, 1.0), 0.5));
  }
  return vec4<f32>(col * u_sky.zenith_intensity.w, 1.0);
}
`;

export const WGSL_KERNEL_BLOOM_BLUR_V = /* wgsl */ `
struct BloomUniform {
  params: vec4<f32>,
};
@group(0) @binding(0) var t_src: texture_2d<f32>;
@group(0) @binding(1) var s_src: sampler;
@group(0) @binding(2) var<uniform> u_bloom: BloomUniform;
${KERNEL_FULLSCREEN_TRIANGLE}
@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let dy = vec2<f32>(0.0, u_bloom.params.w * 1.5);
  var acc = textureSample(t_src, s_src, in.uv).rgb * 0.227027;
  acc = acc + textureSample(t_src, s_src, in.uv + dy).rgb * 0.1945946;
  acc = acc + textureSample(t_src, s_src, in.uv - dy).rgb * 0.1945946;
  acc = acc + textureSample(t_src, s_src, in.uv + dy * 2.0).rgb * 0.1216216;
  acc = acc + textureSample(t_src, s_src, in.uv - dy * 2.0).rgb * 0.1216216;
  acc = acc + textureSample(t_src, s_src, in.uv + dy * 3.0).rgb * 0.0702703;
  acc = acc + textureSample(t_src, s_src, in.uv - dy * 3.0).rgb * 0.0702703;
  return vec4<f32>(acc, 1.0);
}
`;

export const WGSL_KERNEL_BLOOM_COMPOSITE = /* wgsl */ `
struct BloomUniform {
  params: vec4<f32>,
};
@group(0) @binding(0) var t_bloom: texture_2d<f32>;
@group(0) @binding(1) var s_bloom: sampler;
@group(0) @binding(2) var<uniform> u_bloom: BloomUniform;
${KERNEL_FULLSCREEN_TRIANGLE}
@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let b = textureSample(t_bloom, s_bloom, in.uv).rgb * u_bloom.params.y;
  return vec4<f32>(b, 1.0);
}
`;

/** The portable shader requests mip zero inside its non-uniform edge branch. */
export function kernelFxaaShader(fixedMip: boolean): string {
  const sample = (uv: string) =>
    fixedMip
      ? `textureSampleLevel(t_ldr, s_ldr, ${uv}, 0.0)`
      : `textureSample(t_ldr, s_ldr, ${uv})`;
  return /* wgsl */ `
struct FxaaUniform {
  inv_size: vec4<f32>,${fixedMip ? '' : ' // x=1/w, y=1/h'}
};
@group(0) @binding(0) var t_ldr: texture_2d<f32>;
@group(0) @binding(1) var s_ldr: sampler;
@group(0) @binding(2) var<uniform> u_fxaa: FxaaUniform;
${KERNEL_FULLSCREEN_TRIANGLE}
fn luma(rgb: vec3<f32>) -> f32 {
  return dot(rgb, vec3<f32>(0.299, 0.587, 0.114));
}
@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let px = u_fxaa.inv_size.xy;
  let rgb_m = textureSample(t_ldr, s_ldr, in.uv).rgb;
  let rgb_nw = textureSample(t_ldr, s_ldr, in.uv + vec2<f32>(-px.x, -px.y)).rgb;
  let rgb_ne = textureSample(t_ldr, s_ldr, in.uv + vec2<f32>(px.x, -px.y)).rgb;
  let rgb_sw = textureSample(t_ldr, s_ldr, in.uv + vec2<f32>(-px.x, px.y)).rgb;
  let rgb_se = textureSample(t_ldr, s_ldr, in.uv + vec2<f32>(px.x, px.y)).rgb;
  let l_m = luma(rgb_m);
  let l_nw = luma(rgb_nw);
  let l_ne = luma(rgb_ne);
  let l_sw = luma(rgb_sw);
  let l_se = luma(rgb_se);
  let l_min = min(l_m, min(min(l_nw, l_ne), min(l_sw, l_se)));
  let l_max = max(l_m, max(max(l_nw, l_ne), max(l_sw, l_se)));
  if (l_max - l_min < max(0.0312, l_max * 0.125)) {
    return vec4<f32>(rgb_m, 1.0);
  }
  var dir = vec2<f32>(-((l_nw + l_ne) - (l_sw + l_se)), (l_nw + l_sw) - (l_ne + l_se));
  let dir_reduce = max((l_nw + l_ne + l_sw + l_se) * 0.03125, 0.0078125);
  let rcp_dir_min = 1.0 / (min(abs(dir.x), abs(dir.y)) + dir_reduce);
  dir = clamp(dir * rcp_dir_min, vec2<f32>(-8.0), vec2<f32>(8.0)) * px;
  let rgb_a = 0.5 * (
    ${sample('in.uv + dir * (1.0 / 3.0 - 0.5)')}.rgb +
    ${sample('in.uv + dir * (2.0 / 3.0 - 0.5)')}.rgb
  );
  let rgb_b = rgb_a * 0.5 + 0.25 * (
    ${sample('in.uv + dir * -0.5')}.rgb +
    ${sample('in.uv + dir * 0.5')}.rgb
  );
  let l_b = luma(rgb_b);
  let out_rgb = select(rgb_b, rgb_a, l_b < l_min || l_b > l_max);
  return vec4<f32>(out_rgb, 1.0);
}
`;
}

export function kernelDebugLinesShader(): string {
  return /* wgsl */ `
struct DebugViewUniform {
  view_proj: mat4x4<f32>,
  exposure: vec4<f32>,
};
@group(0) @binding(0) var<uniform> u_view: DebugViewUniform;
struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) color: vec4<f32>,
};
@vertex
fn vs_main(@location(0) pos: vec3<f32>, @location(1) color: vec4<f32>) -> VsOut {
  var o: VsOut;
  o.pos = u_view.view_proj * vec4<f32>(pos, 1.0);
  o.color = color;
  return o;
}
@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  return vec4<f32>(in.color.rgb * u_view.exposure.x, in.color.a);
}
`;
}
