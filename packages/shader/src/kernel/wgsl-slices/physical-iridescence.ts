import physicalIridescenceSource from '../../material/physical/iridescence.wgsl?raw';
import { withoutImportPath } from '../../wgsl-slice-helpers.js';

/** Single-authority thin-film Airy iridescence Fresnel from `material/physical/iridescence.wgsl`. */
export const PHYSICAL_IRIDESCENCE_WGSL = /*#__PURE__*/ (() =>
  withoutImportPath(physicalIridescenceSource))();
