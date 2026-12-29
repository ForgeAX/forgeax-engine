import { getPhysicalMaterialWgsl } from '../physical-material-registry.js';
import {
  StandardMaterialLayer as Layer,
  UNIFORM_COAT_BINDING,
  UNIFORM_COAT_ROUGHNESS_BINDING,
  type UniformCoatMap,
} from './standard-material-slots.js';
import { CORE_WGSL_ASSETS } from './wgsl-slices/core.js';

const [coatParams = '', otherParams = ''] =
  CORE_WGSL_ASSETS['core/passes/uniform-physical-parameters'].split('__FX_SHEEN_PARAMS__');
const [sheenParams = '', anisoParams = ''] = otherParams.split('__FX_ANISO_PARAMS__');
const [sheenIndirect = '', coatIndirect = ''] =
  CORE_WGSL_ASSETS['core/passes/uniform-physical-indirect'].split('__FX_COAT_INDIRECT__');

// Match the canonical material layer bits. The general program (-1) keeps
// every lobe, while the standard program (0) has no physical parameters.
export function uniformPhysicalSections(bits: number) {
  const coat = (bits & Layer.clearcoat) !== 0;
  const sheen = (bits & Layer.sheen) !== 0;
  const aniso = (bits & Layer.anisotropy) !== 0;
  const irid = (bits & Layer.iridescence) !== 0 && Boolean(getPhysicalMaterialWgsl().iridescence);
  const params =
    (coat ? coatParams : '  const fb_clearcoat = 0.0; const fb_cc_rough = 1.0;\n') +
    (sheen
      ? sheenParams
      : '  const fb_sheen = 0.0; const fb_sheen_color = vec3<f32>(0.0); const fb_sheen_rough = 1.0;\n') +
    (aniso
      ? anisoParams
      : '  const fb_aniso = 0.0; const fb_aniso_t = vec3<f32>(0.0); const fb_aniso_b = vec3<f32>(0.0);\n');
  return {
    irid: irid ? CORE_WGSL_ASSETS['core/passes/uniform-physical-iridescence'] : '',
    physNormal: aniso ? CORE_WGSL_ASSETS['core/passes/uniform-physical-normal'] : '',
    physParams: coat || sheen || aniso ? params : '',
    physIndirect: (sheen ? sheenIndirect : '') + (coat ? coatIndirect : ''),
  };
}

export function uniformCoatReads(map: UniformCoatMap = 'none') {
  if (map === 'none') return { bindings: '', reads: '', strength: '', roughness: '' };
  const second = map === 'separate';
  const bind = (slot: number, name: string) =>
    `\n@group(0) @binding(${slot}) var ${name}: texture_2d<f32>;`;
  const read = (name: string) =>
    `sample_material_tex_biased(${name}, s_albedo, sample_uv, surface_mip_bias)`;
  return {
    bindings:
      bind(UNIFORM_COAT_BINDING, 't_coat') +
      (second ? bind(UNIFORM_COAT_ROUGHNESS_BINDING, 't_coat_roughness') : ''),
    reads:
      `\n  let coat_rg = ${read('t_coat')};` +
      (second ? `\n  let coat_roughness = ${read('t_coat_roughness')}.g;` : ''),
    strength: map === 'roughness' ? '' : ' * coat_rg.r',
    roughness: second ? ' * coat_roughness' : map === 'strength' ? '' : ' * coat_rg.g',
  };
}
