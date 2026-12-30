import { composeWgslModules } from '../../wgsl-slice-helpers.js';
import { KERNEL_FULLSCREEN_TRIANGLE } from '../shared-pbr-wgsl.js';
import { SSR_WGSL_ASSETS } from '../wgsl-slices/ssr.js';

export const WGSL_KERNEL_SSR_HISTORY_COPY = /*#__PURE__*/ (() =>
  composeWgslModules([
    KERNEL_FULLSCREEN_TRIANGLE,
    SSR_WGSL_ASSETS['core/passes/ssr-history-copy'],
  ]))();
