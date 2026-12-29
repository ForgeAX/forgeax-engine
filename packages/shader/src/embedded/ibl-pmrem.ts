import iblPmremSource from '../ibl-pmrem.wgsl?raw';
import iblSamplingSource from '../ibl-sampling.wgsl?raw';
import { withoutImportPath } from './helpers.js';

/** Single-authority CubeUV PMREM array sampling helpers from `ibl-pmrem.wgsl`. */
export const PMREM_ARRAY_SAMPLING_WGSL = /*#__PURE__*/ withoutImportPath(iblPmremSource);

/** Single-authority reflection probe box projection helper from `ibl-sampling.wgsl`. */
export const IBL_BOX_PROJECT_WGSL = /*#__PURE__*/ (() => {
  const start = iblSamplingSource.indexOf('fn box_project(');
  if (start < 0) throw new Error('ibl-sampling.wgsl missing box_project');
  return iblSamplingSource.slice(start);
})();
