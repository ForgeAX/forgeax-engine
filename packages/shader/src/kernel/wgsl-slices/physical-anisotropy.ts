import physicalAnisotropySource from '../../material/physical/anisotropy.wgsl?raw';
import { withoutImportPath } from '../../wgsl-slice-helpers.js';

/** Single-authority dual-basis anisotropic GGX & bent reflection normal helpers from `material/physical/anisotropy.wgsl`. */
export const PHYSICAL_ANISOTROPY_WGSL = /*#__PURE__*/ (() =>
  withoutImportPath(physicalAnisotropySource))();
