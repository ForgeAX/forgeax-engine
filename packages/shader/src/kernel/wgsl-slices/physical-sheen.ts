import physicalSheenSource from '../../material/physical/sheen.wgsl?raw';
import { preprocessWgslDefines, withoutImportPath } from '../../wgsl-slice-helpers.js';

/** Single-authority KHR Charlie sheen lobe (`CLOTH_SHADING_MODEL` off) from `material/physical/sheen.wgsl`. */
export const PHYSICAL_SHEEN_WGSL = /*#__PURE__*/ (() =>
  preprocessWgslDefines(withoutImportPath(physicalSheenSource), new Set()))();
