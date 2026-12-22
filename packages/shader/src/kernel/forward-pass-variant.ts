// Ordinary PSOs retain their original keys. A receiver and one mutually exclusive
// lighting family share six bits with the zero (dynamic receiver) fallback.
// One independent bit covers a coherent view, not a product of per-effect switches.
const SIMPLE_MOBILE_VIEW = 64;
export const FORWARD_PRIMARY_ONLY = 8;
export const FORWARD_NO_EXTRA_DIRECTIONALS = 16;
export const FORWARD_NO_LOCALS = 32;
export const MOBILE_PCF3 = 8;

// No valid light family combines these two bits. In this range the low three
// bits encode the lighting family instead, leaving all previous keys unchanged.
const MOBILE_PCF3_TAG = FORWARD_NO_EXTRA_DIRECTIONALS | FORWARD_NO_LOCALS;
// With no inline SSR, the four unused patterns in the PCF3 bank encode the
// same lighting families without local captures. The family is zero or one
// hot, so its three-bit complement is unambiguous. Preserve all older keys.
const NO_INLINE_SSR = 8;
const FAMILY_MASK = 7;
export function forwardPassVariant(
  filter: number,
  lighting: number,
  noInlineSsr = false,
  noCaptures = false,
  simpleView = false,
): number {
  if (filter !== MOBILE_PCF3) return (filter & 7) | lighting;
  const family = lighting >>> 3;
  if (!noInlineSsr) return MOBILE_PCF3_TAG | family;
  const view = simpleView && lighting === FORWARD_PRIMARY_ONLY ? SIMPLE_MOBILE_VIEW : 0;
  return view | noInlineSsrTag | (noCaptures ? family ^ FAMILY_MASK : family);
}

const noInlineSsrTag = MOBILE_PCF3_TAG | NO_INLINE_SSR;
export const FORWARD_PASS_ALLOWS_SSR_WGSL = `((fx_pass_variant & ${noInlineSsrTag}u) != ${noInlineSsrTag}u)`;

const isMobilePcf3 = `((fx_pass_variant & ${MOBILE_PCF3_TAG}u) == ${MOBILE_PCF3_TAG}u)`;
export const FORWARD_PASS_SKIP_CAPTURES_WGSL = `(!${FORWARD_PASS_ALLOWS_SSR_WGSL} && countOneBits(fx_pass_variant & ${FAMILY_MASK}u) > 1u)`;
const family = `select(fx_pass_variant, fx_pass_variant ^ ${FAMILY_MASK}u, ${FORWARD_PASS_SKIP_CAPTURES_WGSL})`;
export const FORWARD_PASS_LIGHTING_WGSL = `select(fx_pass_variant, ${family} << 3u, ${isMobilePcf3})`;
export const FORWARD_PASS_FILTER_WGSL = `select(fx_pass_variant & 7u, ${MOBILE_PCF3}u, ${isMobilePcf3})`;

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
  return sampler + template.replace('__FX_PCF3_ROWS__', read);
}

// Only a generated, lit Forward body consumes the pass interface. A complete
// WGSL module (including an arbitrary project shader) is always self-contained.
export type SceneShaderSource = string | { readonly forwardBody: string };

export function linkForwardPass(source: SceneShaderSource, specialize: boolean, shaderF16 = false) {
  if (typeof source === 'string') return { code: source, passVariant: false };
  // The literal default keeps these shared helpers valid in standalone,
  // deferred, uniform and non-specialized modules.
  let body = source.forwardBody;
  // Finish inserting global bindings before emitting module directives.
  if (body.includes('__FX_PCF3_ROWS__')) body = mobilePcf3Shader(body, specialize);
  // An active device capability, independent of filterable texture support.
  if (shaderF16 && body.includes(DFG_SCALAR)) {
    body = `enable f16;\n${body.replace(DFG_SCALAR, 'alias MobileDfgScalar = f16;')}`;
  }
  if (specialize)
    body = body.replaceAll(
      '/*__FX_SIMPLE_VIEW__*/false',
      `((fx_pass_variant & ${SIMPLE_MOBILE_VIEW}u) != 0u)`,
    );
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
