import oitSource from '../oit.wgsl?raw';
import oitCompositeSource from '../oit-composite.wgsl?raw';
import oitKernelSource from '../oit-kernel.wgsl?raw';
import { joinWgsl, shaderSection } from './helpers.js';

/**
 * Canonical McGuire-Bavoil eq.(9) constants, `OitOutput`, and `oitDepthWeight`
 * extracted directly from `packages/shader/src/oit.wgsl` (single WGSL authority).
 */
export const OIT_COMMON_WGSL = /*#__PURE__*/ (() =>
  shaderSection(oitSource, 'const OIT_WEIGHT_MIN', 'fn oitAccumulate('))();

/** Authoritative RenderKernel WBOIT accumulation WGSL (`vs_main`, `fs_oit`). */
export const OIT_ACCUM_KERNEL_WGSL = /*#__PURE__*/ (() =>
  joinWgsl(OIT_COMMON_WGSL, oitKernelSource))();

/** Authoritative RenderKernel WBOIT in-place composite WGSL (`vs_oit_composite`, `fs_oit_composite`). */
export const OIT_COMPOSITE_KERNEL_WGSL = /*#__PURE__*/ (() =>
  joinWgsl(OIT_COMMON_WGSL, oitCompositeSource))();
