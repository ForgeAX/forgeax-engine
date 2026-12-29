// The draw command carries seven bits. Preserve previously emitted keys and
// share the same three receiver shapes with the GLES material program cache.
export type ForwardCascadeMode = 'none' | 'single' | 'cascaded';
export function forwardCascadeMode(count: number | undefined): ForwardCascadeMode {
  if (count === 0) return 'none';
  if (count === 1) return 'single';
  // Unknown counts retain the general receiver, including its live count.
  return 'cascaded';
}

// These flags select the GLES source within its existing parent material.
export const UNIFORM_NO_CSM = 16;
export const UNIFORM_SINGLE_CSM = 32;
export const UNIFORM_CSM_MASK = UNIFORM_NO_CSM | UNIFORM_SINGLE_CSM;
// Program-only. A view can opt out only while the draw also has no material plane.
export const UNIFORM_NO_CLIP = 64;
export const UNIFORM_GATHER_CSM = 256;
export const UNIFORM_PER_PIXEL_SUN = 512;
// The plain opaque path omits the pair together. Either producer keeps the shared layout.
export const UNIFORM_NO_SCREEN_MASKS = 1024;
// Program-only bit. Scene color and direct output have identical bindings.
export const UNIFORM_SCENE_COLOR_ONLY = 2048;
// Only the primary-only family omits the extra directional loop. No layout or draw bits.
export const UNIFORM_PRIMARY_ONLY = 4096;
// Program only. The frame graph owns fog for opaque draws; no additional bindings.
export const UNIFORM_EXTERNAL_OPAQUE_FOG = 8192;
// One common camera/IBL program. All other combinations share the general program.
export const UNIFORM_PREFILTERED_PERSPECTIVE = 16384;

// Use the mask-free texture budget only after a successful LUT upload.
export const UNIFORM_FITTED_DFG = 32768;

export function uniformUsesFittedDfg(flags: number): boolean {
  return (flags & UNIFORM_FITTED_DFG) !== 0 && !uniformUsesScreenMasks(flags);
}

export function uniformUsesScreenMasks(flags: number): boolean {
  return (flags & UNIFORM_NO_SCREEN_MASKS) === 0;
}

export function uniformCascadeFlags(count: number | undefined): number {
  const mode = forwardCascadeMode(count);
  return mode === 'none' ? UNIFORM_NO_CSM : mode === 'single' ? UNIFORM_SINGLE_CSM : 0;
}

const HIGH_BIT = 64;
export const FORWARD_PRIMARY_ONLY = 8;
export const FORWARD_NO_EXTRA_DIRECTIONALS = 16;
export const FORWARD_NO_LOCALS = 32;
export const MOBILE_PCF3 = 8;

// Old keys 0..7, 8..15, 16..23 and 32..39 carry the light family
// directly. The remaining banks carry a zero or one-hot family in bits
// 0..2. The complement is available for a second meaning in each bank.
//                     one-hot          complemented          bit 6
//   24 (no SSR)       no CSM           also no captures      simple view
//   40 (no SSR)       single PCF3      also no captures      simple view
//   48 (SSR)          PCF3             no CSM                single PCF3
//   56 (no SSR)       cascaded PCF3    also no captures      simple view
// SSR/captures still follow the view even if the atlas is absent.
const NO_CSM_NO_SSR = 24;
const SINGLE_NO_SSR = 40;
const PCF3_WITH_SSR = 48;
const CASCADED_NO_SSR = 56;
const FAMILY_MASK = 7;
const BANK_MASK = 56;

export function forwardPassVariant(
  filter: number,
  lighting: number,
  noInlineSsr = false,
  noCaptures = false,
  simpleView = false,
  primaryCascades?: number,
): number {
  const family = lighting >>> 3;
  const mode = forwardCascadeMode(primaryCascades);
  const single = mode === 'single';
  if (mode === 'none' || filter === MOBILE_PCF3) {
    if (noInlineSsr) {
      const bank = mode === 'none' ? NO_CSM_NO_SSR : single ? SINGLE_NO_SSR : CASCADED_NO_SSR;
      const view = simpleView && lighting === FORWARD_PRIMARY_ONLY ? HIGH_BIT : 0;
      return view | bank | (noCaptures ? family ^ FAMILY_MASK : family);
    }
    if (mode === 'none') return PCF3_WITH_SSR | (family ^ FAMILY_MASK);
    return PCF3_WITH_SSR | family | (single ? HIGH_BIT : 0);
  }
  return (filter & FAMILY_MASK) | lighting | (single ? HIGH_BIT : 0);
}

const bank = `(fx_pass_variant & ${BANK_MASK}u)`;
const high = `((fx_pass_variant & ${HIGH_BIT}u) != 0u)`;
const complemented = `(countOneBits(fx_pass_variant & ${FAMILY_MASK}u) > 1u)`;
const mobile = `(${bank} >= ${SINGLE_NO_SSR}u)`;
const noSsr = `(${bank} == ${NO_CSM_NO_SSR}u || (fx_pass_variant & ${SINGLE_NO_SSR}u) == ${SINGLE_NO_SSR}u)`;
export const FORWARD_PASS_NO_CSM_WGSL = `(${bank} == ${NO_CSM_NO_SSR}u || (${bank} == ${PCF3_WITH_SSR}u && ${complemented}))`;
export const FORWARD_PASS_ALLOWS_SSR_WGSL = `!${noSsr}`;
export const FORWARD_PASS_SINGLE_CSM_WGSL = `(${bank} == ${SINGLE_NO_SSR}u || (${high} && !${noSsr}))`;
export const FORWARD_PASS_SIMPLE_VIEW_WGSL = `(${high} && ${noSsr})`;
export const FORWARD_PASS_SKIP_CAPTURES_WGSL = `(${noSsr} && ${complemented})`;
const family = `select(fx_pass_variant, fx_pass_variant ^ ${FAMILY_MASK}u, ${complemented})`;
export const FORWARD_PASS_LIGHTING_WGSL = `select(fx_pass_variant, ${family} << 3u, ${mobile} || ${bank} == ${NO_CSM_NO_SSR}u)`;
export const FORWARD_PASS_FILTER_WGSL = `select(select(fx_pass_variant & 7u, ${MOBILE_PCF3}u, ${mobile}), 0u, ${FORWARD_PASS_NO_CSM_WGSL})`;

// Keep the receiver plane, edge weights and row math identical. WGSL gather
// channels are lower-left, lower-right, upper-right, upper-left.
export function mobilePcf3Shader(
  template: string,
  gather: boolean,
  group = 2,
  binding = 28,
): string {
  const read = gather
    ? `
  let uv = (vec2<f32>(start) + vec2<f32>(1.0)) / dims_px;
  let stride = vec2<f32>(2.0) / dims_px;
  let a = textureGather(t_shadow_csm, s_shadow_raw, uv, layer);
  let b = textureGather(t_shadow_csm, s_shadow_raw, uv + vec2<f32>(stride.x, 0.0), layer);
  let c = textureGather(t_shadow_csm, s_shadow_raw, uv + vec2<f32>(0.0, stride.y), layer);
  let d = textureGather(t_shadow_csm, s_shadow_raw, uv + stride, layer);
  columns += mobile_csm_row(vec4<f32>(a.wz, b.wz), ref_z, plane_x, plane_y.x, inv_transition) * wy.x;
  columns += mobile_csm_row(vec4<f32>(a.xy, b.xy), ref_z, plane_x, plane_y.y, inv_transition) * wy.y;
  columns += mobile_csm_row(vec4<f32>(c.wz, d.wz), ref_z, plane_x, plane_y.z, inv_transition) * wy.z;
  columns += mobile_csm_row(vec4<f32>(c.xy, d.xy), ref_z, plane_x, plane_y.w, inv_transition) * wy.w;`
    : `
  for (var row = 0u; row < 4u; row++) {
    let y = ys[row];
    let depths = vec4<f32>(
      textureLoad(t_shadow_csm, vec2<i32>(xs.x, y), layer, 0),
      textureLoad(t_shadow_csm, vec2<i32>(xs.y, y), layer, 0),
      textureLoad(t_shadow_csm, vec2<i32>(xs.z, y), layer, 0),
      textureLoad(t_shadow_csm, vec2<i32>(xs.w, y), layer, 0),
    );
    columns += mobile_csm_row(depths, ref_z, plane_x, plane_y[row], inv_transition) * wy[row];
  }`;
  const sampler = gather
    ? `@group(${group}) @binding(${binding}) var s_shadow_raw: sampler;\n`
    : '';
  return (
    sampler +
    template.replaceAll('__FX_GRID__', gather ? 'f32' : 'i32').replace('__FX_PCF3_ROWS__', read)
  );
}

// Only a generated, lit Forward body consumes the pass interface. A complete
// WGSL module (including an arbitrary project shader) is always self-contained.
export type SceneShaderSource = string | { readonly forwardBody: string };

export function linkForwardPass(source: SceneShaderSource, specialize: boolean, shaderF16 = false) {
  if (typeof source === 'string') return { code: source, passVariant: false };
  // The literal default keeps these shared helpers valid in standalone,
  // deferred, uniform and non-specialized modules.
  let body = source.forwardBody;
  // An active device capability, independent of filterable texture support.
  if (shaderF16 && body.includes(DFG_SCALAR)) {
    body = `enable f16;\n${body.replace(DFG_SCALAR, 'alias MobileDfgScalar = f16;')}`;
  }
  if (specialize)
    body = body.replaceAll('/*__FX_SIMPLE_VIEW__*/false', FORWARD_PASS_SIMPLE_VIEW_WGSL);
  const declaration = specialize ? 'override' : 'const';
  return {
    code: `${body}\n${declaration} fx_pass_variant: u32 = 0u;\n`,
    passVariant: specialize,
  };
}

export function forwardSsrGuard(variant: boolean): string {
  return variant ? `${FORWARD_PASS_ALLOWS_SSR_WGSL} && ` : '';
}

const DFG_SCALAR = 'alias MobileDfgScalar = f32;';

/** Called only for the engine's generated Forward parent, never authored WGSL.
 * The fit works in a bounded domain. Keep visibility, HDR and coordinates in f32.
 */
export function mobileForwardBrdf(body: string): string {
  return (
    body.replaceAll('/*__FX_MOBILE_BRDF__*/false', 'true') +
    `
${DFG_SCALAR}
fn mobile_env_dfg(roughness: f32, nov: f32) -> vec2<f32> {
  let r = vec4<MobileDfgScalar>(-1.0, -0.0275, -0.572, 0.022) * MobileDfgScalar(roughness)
        + vec4<MobileDfgScalar>(1.0, 0.0425, 1.04, -0.04);
  let a004 = min(r.x * r.x, exp2(-9.28 * MobileDfgScalar(nov))) * r.x + r.y;
  return vec2<f32>(vec2<MobileDfgScalar>(-1.04, 1.04) * a004 + r.zw);
}
`
  );
}
