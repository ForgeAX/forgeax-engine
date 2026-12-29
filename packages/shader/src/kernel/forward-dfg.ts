// Uniform Forward clamps perceptual roughness to [0.045,1] and NoV to [1e-4,1].
// Put both endpoints at texel centres. Log axes concentrate samples at grazing
// angles and low roughness where the analytic fit changes fastest.
export const DFG_EDGE = 256;
export const DFG_ROUGHNESS_STOPS = -Math.log2(0.045);
export const DFG_VIEW_STOPS = -Math.log2(1e-4);

// Preserve the identity of the contact and AO slots in captures and fixed layouts.
export const UNIFORM_DFG_TEXTURE = 16;
export const UNIFORM_DFG_SAMPLER = 17;
export const UNIFORM_DFG_BINDINGS = `@group(0) @binding(${UNIFORM_DFG_TEXTURE}) var t_forward_dfg: texture_2d<f32>;
@group(0) @binding(${UNIFORM_DFG_SAMPLER}) var s_forward_dfg: sampler;`;

export const UNIFORM_DFG_LOOKUP = `let fb_dfg_uv = log2(vec2f(roughness, ndotv)) * vec2f(${(1 - 1 / DFG_EDGE) / DFG_ROUGHNESS_STOPS}, ${(1 - 1 / DFG_EDGE) / DFG_VIEW_STOPS}) + ${1 - 0.5 / DFG_EDGE};
  let fb_ibl_dfg = textureSampleLevel(t_forward_dfg, s_forward_dfg, fb_dfg_uv, 0.0).rg;
  let fb_ms_comp = pbr_comp_from_energy(f0, fb_ibl_dfg.x + fb_ibl_dfg.y);`;
