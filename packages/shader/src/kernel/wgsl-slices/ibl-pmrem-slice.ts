import iblPmremSource from '../../ibl-pmrem.wgsl?raw';
import iblPrefilterSource from '../../ibl-prefilter.wgsl?raw';
import iblSharedSource from '../../ibl-shared.wgsl?raw';
import { shaderSection, withoutImportPath } from '../../wgsl-slice-helpers.js';

/** Standalone single-authority GPU PMREM prefilter shader composed from `ibl-prefilter.wgsl`. */
export const IBL_PREFILTER_PMREM_WGSL = /*#__PURE__*/ (() =>
  [
    'const PI: f32 = 3.14159265;',
    shaderSection(iblSharedSource, 'fn radicalInverseVdC(', 'fn iblDGGX('),
    shaderSection(iblSharedSource, 'fn importanceSampleGGX(', 'fn fresnelSchlickRoughness('),
    withoutImportPath(iblPmremSource),
    iblPrefilterSource.replace(/^\s*#(define_import_path|import)[^\n]*\n/gm, ''),
  ].join('\n'))();
