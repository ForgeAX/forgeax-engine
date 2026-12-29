import { BLOOM_FILTER_WGSL } from '../../embedded-wgsl.js';
import { KERNEL_FULLSCREEN_TRIANGLE } from '../shared-pbr-wgsl.js';
import { BLOOM_WGSL_ASSETS } from '../wgsl-slices/bloom.js';

// --- Bloom Kernels ---
export const WGSL_KERNEL_BLOOM_PREFILTER = /*#__PURE__*/ (() =>
  BLOOM_WGSL_ASSETS['post/bloom/prefilter']
    .replaceAll('__FX_TPL_0__', String(KERNEL_FULLSCREEN_TRIANGLE))
    .replaceAll('__FX_TPL_1__', String(BLOOM_FILTER_WGSL)))();
