import { VFX_WGSL_ASSETS } from '../wgsl-slices/vfx.js';

// --- VFX ---
export const VFX_SIMULATE_WGSL = VFX_WGSL_ASSETS['vfx/simulate'];
const VFX_BILLBOARD_FRAGMENT_WGSL = VFX_WGSL_ASSETS['vfx/billboard-fragment'];
export const VFX_BILLBOARD_WGSL = /*#__PURE__*/ (() =>
  VFX_WGSL_ASSETS['vfx/billboard'].replaceAll(
    '__FX_TPL_0__',
    String(VFX_BILLBOARD_FRAGMENT_WGSL),
  ))();
export const VFX_BILLBOARD_VB_WGSL = /*#__PURE__*/ (() =>
  VFX_WGSL_ASSETS['vfx/billboard-vb'].replaceAll(
    '__FX_TPL_0__',
    String(VFX_BILLBOARD_FRAGMENT_WGSL),
  ))();
