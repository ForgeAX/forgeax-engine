import { KERNEL_SSAO_COS_SIN_TURNS_WGSL } from '../core-pipeline-wgsl.js';
import {
  KERNEL_FULLSCREEN_OUTPUT,
  KERNEL_FULLSCREEN_TRIANGLE,
  KERNEL_FULLSCREEN_VERTEX,
} from '../shared-pbr-wgsl.js';
import { HZB_WGSL_ASSETS } from '../wgsl-slices/hzb.js';
import { SSAO_WGSL_ASSETS } from '../wgsl-slices/ssao.js';

export const WGSL_KERNEL_SSAO_FULL_DEPTH = SSAO_WGSL_ASSETS['core/passes/ssao-full-depth']
  .replaceAll('__FX_TPL_0__', String(KERNEL_FULLSCREEN_OUTPUT))
  .replaceAll('__FX_TPL_1__', String(KERNEL_FULLSCREEN_VERTEX))
  .replaceAll('__FX_TPL_2__', String(KERNEL_SSAO_COS_SIN_TURNS_WGSL));

export const WGSL_KERNEL_HZB_SEED = /*#__PURE__*/ (() =>
  HZB_WGSL_ASSETS['core/passes/hzb-seed'].replaceAll(
    '__FX_TPL_0__',
    String(KERNEL_FULLSCREEN_TRIANGLE),
  ))();

export const WGSL_KERNEL_HZB_SEED_MSAA = /*#__PURE__*/ (() =>
  HZB_WGSL_ASSETS['core/passes/hzb-seed-msaa'].replaceAll(
    '__FX_TPL_0__',
    String(KERNEL_FULLSCREEN_TRIANGLE),
  ))();

export const WGSL_KERNEL_HZB_REDUCE = /*#__PURE__*/ (() =>
  HZB_WGSL_ASSETS['core/passes/hzb-reduce'].replaceAll(
    '__FX_TPL_0__',
    String(KERNEL_FULLSCREEN_TRIANGLE),
  ))();
