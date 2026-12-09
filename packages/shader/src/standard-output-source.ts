import colorLutSource from './color-lut.wgsl?raw';
import commonSource from './common.wgsl?raw';
import outputEncodingSource from './output-encoding.wgsl?raw';
import standardOutputV2Source from './standard-output-v2.wgsl?raw';
import toneMappingSource from './tone-mapping.wgsl?raw';

function stripDirectives(source: string): string {
  return source.replace(/^\s*#(?:define_import_path|import)[^\n]*\n?/gm, '');
}

function extractSection(source: string, first: string, next: string): string {
  const start = source.indexOf(first);
  const end = source.indexOf(next, start + first.length);
  if (start < 0 || end < 0) {
    throw new Error(`Missing standard-output WGSL section starting at "${first}"`);
  }
  return source.slice(start, end);
}

const LINEAR_TO_SRGB_AND_DITHER_WGSL = extractSection(
  commonSource,
  'fn linearToSrgbOetf(',
  'struct AtmosphereMedium',
);

const V2_SRGB_CODEC_WGSL = extractSection(
  standardOutputV2Source,
  'fn encodeSrgb(',
  'fn sampleScene(',
);

const V2_LUMA_HASH_WGSL = extractSection(standardOutputV2Source, 'fn luma(', 'fn finishNoise(');

/**
 * Single-authority tone mapping, output gamut, and sRGB OETF composed directly
 * from `common.wgsl`, `output-encoding.wgsl`, and `tone-mapping.wgsl` (shared by
 * both `standard-tonemap` and inline `directOutput` shaders).
 */
export const STANDARD_TONEMAP_CORE_WGSL = [
  LINEAR_TO_SRGB_AND_DITHER_WGSL,
  stripDirectives(outputEncodingSource),
  stripDirectives(toneMappingSource),
].join('\n');

/**
 * Single-authority output gamut, tone mapping (including UE Filmic #5694 and
 * Reinhard Extended whitePoint #5709), sRGB codec, 3D LUT sampler, and grain hash
 * composed directly from `output-encoding.wgsl`, `tone-mapping.wgsl`, `color-lut.wgsl`,
 * and `standard-output-v2.wgsl`.
 */
export const STANDARD_OUTPUT_CORE_WGSL = [
  STANDARD_TONEMAP_CORE_WGSL,
  stripDirectives(colorLutSource),
  V2_SRGB_CODEC_WGSL,
  V2_LUMA_HASH_WGSL,
].join('\n');

export interface StandardOutputKernelOptions {
  readonly withColorLut: boolean;
  readonly linearLdr: boolean;
  readonly entryPoint?: string | undefined;
  readonly glareBinding?: 3 | 4 | undefined;
  readonly aeCandidateKind?: 'none' | 'uniform' | 'texture' | undefined;
}

/**
 * Builds the single-authority kernel tonemap/output/grade WGSL program backed by
 * `@forgeax/engine-shader` `tone-mapping.wgsl`, `output-encoding.wgsl`, `color-lut.wgsl`,
 * and `standard-output-v2.wgsl`.
 */
export function buildStandardOutputKernelWgsl(options: StandardOutputKernelOptions): string {
  const entryPoint = options.entryPoint ?? 'fs_main';
  const aeKind = options.aeCandidateKind ?? 'uniform';
  const glareDecl =
    options.glareBinding === 3
      ? '\n@group(0) @binding(3) var t_glare: texture_2d<f32>;'
      : options.glareBinding === 4
        ? '\n@group(0) @binding(3) var s_glare: sampler;\n@group(0) @binding(4) var t_glare: texture_2d<f32>;'
        : '';
  const lutDecl = options.withColorLut ? '\n@group(0) @binding(5) var t_lut: texture_3d<f32>;' : '';
  const aeDecl =
    aeKind === 'uniform'
      ? '\n@group(0) @binding(6) var<uniform> u_ae_candidate: vec4<f32>;'
      : aeKind === 'texture'
        ? '\n@group(0) @binding(6) var t_ae_candidate: texture_2d<f32>;'
        : '';

  const glareExpr =
    options.glareBinding === 3
      ? '  let glare = textureSampleLevel(t_glare, s_hdr, in.uv, 0.0).rgb;\n  let scene_rgb = rgb + glare;'
      : options.glareBinding === 4
        ? '  let glare = textureSampleLevel(t_glare, s_glare, in.uv, 0.0).rgb;\n  let scene_rgb = rgb + glare;'
        : '  let scene_rgb = rgb;';

  const aeGainExpr =
    aeKind === 'uniform'
      ? '  let ae_gain = max(u_ae_candidate.x, 0.0);'
      : aeKind === 'texture'
        ? '  let ae_gain = max(textureLoad(t_ae_candidate, vec2<i32>(0, 0), 0).x, 0.0);'
        : '  let ae_gain = 1.0;';

  const lutBlock = options.withColorLut
    ? `
  if (u_out.barrel_meta.y > 0.0001 && u_out.barrel_meta.z >= 2.0) {
    ldr = sampleColorLut(t_lut, s_hdr, ldr, ColorLutParams(u_out.barrel_meta.y)).rgb;
  }`
    : '';

  const sampleUvExpr = options.linearLdr
    ? '  let sample_uv = in.uv;'
    : '  let sample_uv = apply_barrel_uv(in.uv);';

  const outputTail = options.linearLdr
    ? `  let ldr_clamped = clamp(ldr, vec3<f32>(0.0), vec3<f32>(1.0));
  let ldr_rgb = select(ldr_clamped * alpha, ldr_clamped, straight_alpha);
  return vec4<f32>(ldr_rgb, alpha);`
    : `  let display_linear = clamp(toOutputGamut(ldr, output_gamut), vec3<f32>(0.0), vec3<f32>(1.0));
  var encoded = encodeSrgb(display_linear);
  let has_grade =
    any(u_out.shadow_tint.rgb != vec3<f32>(0.0)) ||
    abs(u_out.wb_g.w - 1.0) > 0.001 ||
    u_out.wb_b.w > 0.001;
  if (has_grade) {
    let l = dot(encoded, vec3<f32>(0.2126, 0.7152, 0.0722));
    encoded = encoded + u_out.shadow_tint.rgb * clamp(1.0 - l * 3.0, 0.0, 1.0);
    encoded = mix(vec3<f32>(l), encoded, u_out.wb_g.w);
    if (u_out.wb_b.w > 0.001) {
      let c = clamp(encoded, vec3<f32>(0.0), vec3<f32>(1.0));
      encoded = mix(c, c * c * (vec3<f32>(3.0) - 2.0 * c), u_out.wb_b.w);
    }
    encoded = clamp(encoded, vec3<f32>(0.0), vec3<f32>(1.0));
  }
  let grain_i = u_out.vignette_color.w;
  if (grain_i > 0.0001) {
    let px = floor((in.pos.xy - vec2<f32>(0.5)) / max(u_out.grain_meta.x, 1.0)) + vec2<f32>(0.5);
    let seed = px + fract(u_out.grain_meta.y * vec2<f32>(7.31, 3.17)) * vec2<f32>(311.7, 173.3);
    let grain = hash12(seed) + hash12(seed + vec2<f32>(57.3, 57.3)) - 1.0;
    let luma_v = luma(encoded);
    let weight = mix(1.0, 0.30, smoothstep(0.25, 0.9, luma_v)) * (0.35 + 0.65 * smoothstep(0.0, 0.08, luma_v));
    encoded = clamp(encoded + vec3<f32>(grain * grain_i * weight), vec3<f32>(0.0), vec3<f32>(1.0));
  }
  let out_rgb = select(encoded * alpha, encoded, straight_alpha);
  return vec4<f32>(out_rgb, alpha);`;

  return /* wgsl */ `
struct OutputUniform {
  // x=TONEMAP_SHADER_MODE, y=vignette_intensity, z=vignette_softness, w=manual_exposure
  params: vec4<f32>,
  // xyz=whiteBalance row 0, w=vignette_radius
  wb_r: vec4<f32>,
  // xyz=whiteBalance row 1, w=saturation (default 1.0)
  wb_g: vec4<f32>,
  // xyz=whiteBalance row 2, w=contrast (default 0.0)
  wb_b: vec4<f32>,
  // rgb=vignette_color, w=grain_intensity
  vignette_color: vec4<f32>,
  // x=grain_size, y=elapsed_seconds, z=output_gamut (0=srgb, 1=display-p3), w=propagate_alpha
  grain_meta: vec4<f32>,
  // rgb=shadow_tint offset, w=white_point
  shadow_tint: vec4<f32>,
  // x=barrel_strength, y=center_x, z=center_y, w=inv_radius_sq
  barrel_params: vec4<f32>,
  // x=aspect, y=lut_strength, z=lut_size, w=straight_alpha_output
  barrel_meta: vec4<f32>,
};

@group(0) @binding(0) var t_hdr: texture_2d<f32>;
@group(0) @binding(1) var s_hdr: sampler;
@group(0) @binding(2) var<uniform> u_out: OutputUniform;${glareDecl}${lutDecl}${aeDecl}

struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) idx: u32) -> VsOut {
  let p = vec2<f32>(f32((idx << 1u) & 2u), f32(idx & 2u));
  var out: VsOut;
  out.pos = vec4<f32>(p * 2.0 - 1.0, 0.0, 1.0);
  out.uv = vec2<f32>(p.x, 1.0 - p.y);
  return out;
}

${STANDARD_OUTPUT_CORE_WGSL}

fn apply_barrel_uv(uv: vec2<f32>) -> vec2<f32> {
  let strength = u_out.barrel_params.x;
  if (abs(strength) < 1e-6) {
    return uv;
  }
  let cx = u_out.barrel_params.y;
  let cy = u_out.barrel_params.z;
  let inv_r2 = u_out.barrel_params.w;
  let aspect = u_out.barrel_meta.x;
  let px = 2.0 * aspect * (uv.x - cx);
  let py = 2.0 * (uv.y - cy);
  let scale = (1.0 - strength) / max(1.0 - strength * (px * px + py * py) * inv_r2, 1e-5);
  return clamp(
    vec2<f32>(cx + (uv.x - cx) * scale, cy + (uv.y - cy) * scale),
    vec2<f32>(0.0),
    vec2<f32>(1.0),
  );
}

@fragment
fn ${entryPoint}(in: VsOut) -> @location(0) vec4<f32> {
${sampleUvExpr}
  let hdr = textureSample(t_hdr, s_hdr, sample_uv);
  // UE 5.8.1 PostProcessTonemap.usf (FLAG_ALPHA_CHANNEL): opaque backbuffers force OutColor.a = 1.0
  // and skip unpremultiply/repremultiply; only propagate SceneColor.a when clearAlpha < 1.0.
  let propagate_alpha = u_out.grain_meta.w > 0.5;
  let alpha = select(1.0, clamp(hdr.a, 0.0, 1.0), propagate_alpha);
  let straight_alpha = !propagate_alpha || u_out.barrel_meta.w > 0.5;
  let rgb = select(hdr.rgb / max(alpha, 1e-6), hdr.rgb, straight_alpha);
${glareExpr}
${aeGainExpr}
  let metered_signed = clamp(scene_rgb, vec3<f32>(-65504.0), vec3<f32>(65504.0)) * ae_gain;
  let wb_signed = vec3<f32>(
    dot(u_out.wb_r.xyz, metered_signed),
    dot(u_out.wb_g.xyz, metered_signed),
    dot(u_out.wb_b.xyz, metered_signed),
  );
  let mode = u32(u_out.params.x + 0.5);
  let output_gamut = select(OUTPUT_GAMUT_SRGB, OUTPUT_GAMUT_DISPLAY_P3, u_out.grain_meta.z > 0.5);
  let white_point = select(4.0, u_out.shadow_tint.w, u_out.shadow_tint.w > 1e-5);
  let tone_in = select(max(wb_signed, vec3<f32>(0.0)), wb_signed, mode == 0u || mode == 2u);
  var ldr = mapTone(tone_in, u_out.params.w, white_point, mode, output_gamut);${lutBlock}
  if (u_out.params.y > 0.001) {
    let centered = in.uv * 2.0 - vec2<f32>(1.0);
    let dist = length(centered);
    let radius = u_out.wb_r.w;
    let softness = max(u_out.params.z, 0.001);
    let vig_t = smoothstep(radius, radius + softness, dist) * clamp(u_out.params.y, 0.0, 1.0);
    ldr = mix(ldr, u_out.vignette_color.rgb, vig_t);
  }
${outputTail}
}
`;
}
