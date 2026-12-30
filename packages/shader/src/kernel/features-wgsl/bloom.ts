import { BLOOM_FILTER_WGSL } from '../../embedded/bloom.js';
import { composeWgslModules } from '../../wgsl-slice-helpers.js';
import { KERNEL_FULLSCREEN_TRIANGLE } from '../shared-pbr-wgsl.js';
import { BLOOM_WGSL_ASSETS } from '../wgsl-slices/bloom.js';

// --- Bloom Kernels ---
export const WGSL_KERNEL_BLOOM_PREFILTER = /*#__PURE__*/ (() =>
  composeWgslModules([
    KERNEL_FULLSCREEN_TRIANGLE,
    BLOOM_FILTER_WGSL,
    BLOOM_WGSL_ASSETS['post/bloom/prefilter'],
  ]))();

// Canonical #5410 Bloom stages built on @forgeax/engine-shader `bloom-filter.wgsl`
// (`bloomGaussian` + `bloomAttachmentColor` round-to-nearest-even for `rg11b10ufloat`).
export const WGSL_KERNEL_BLOOM_EXTRACT_H = /*#__PURE__*/ (() =>
  composeWgslModules([
    KERNEL_FULLSCREEN_TRIANGLE,
    BLOOM_FILTER_WGSL,
    BLOOM_WGSL_ASSETS['core/passes/bloom-extract-h'],
  ]))();

export const WGSL_KERNEL_BLOOM_BLUR_H = /*#__PURE__*/ (() =>
  composeWgslModules([
    KERNEL_FULLSCREEN_TRIANGLE,
    BLOOM_FILTER_WGSL,
    BLOOM_WGSL_ASSETS['core/passes/bloom-blur-h'],
  ]))();

export const WGSL_KERNEL_BLOOM_BLUR_V = /*#__PURE__*/ (() =>
  composeWgslModules([
    KERNEL_FULLSCREEN_TRIANGLE,
    BLOOM_FILTER_WGSL,
    BLOOM_WGSL_ASSETS['core/passes/bloom-blur-v'],
  ]))();
