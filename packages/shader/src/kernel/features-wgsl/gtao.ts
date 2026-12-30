import { GTAO_SLICE_INTEGRAL_WGSL } from '../../embedded-wgsl.js';
import { composeWgslModules } from '../../wgsl-slice-helpers.js';
import { GTAO_WGSL_ASSETS } from '../wgsl-slices/gtao.js';

const GTAO_FULLSCREEN_VS = GTAO_WGSL_ASSETS['ao/gtao/fullscreen-vs'];

export type GtaoNormalEncoding = 'view' | 'view-packed' | 'world';

export function gtaoNormalEncodingCode(encoding: GtaoNormalEncoding | undefined): number {
  if (encoding === 'view-packed') return 1;
  if (encoding === 'world') return 2;
  return 0;
}

export function buildGtaoHorizonWgsl(msaaDepth: boolean): string {
  return composeWgslModules(
    [
      GTAO_FULLSCREEN_VS,
      GTAO_SLICE_INTEGRAL_WGSL,
      GTAO_WGSL_ASSETS['ao/gtao/depth-dims-load-depth-px'],
    ],
    {
      defines: { MSAA_DEPTH: msaaDepth },
    },
  );
}

export function buildGtaoDenoiseWgsl(axis: 'horizontal' | 'vertical'): string {
  return composeWgslModules(
    [GTAO_FULLSCREEN_VS, GTAO_WGSL_ASSETS['ao/gtao/history-binding-decl']],
    {
      defines: { GTAO_DENOISE_HORIZONTAL: axis === 'horizontal' },
    },
  );
}

export const GTAO_DENOISE_H_WGSL = /*#__PURE__*/ buildGtaoDenoiseWgsl('horizontal');
export const GTAO_DENOISE_V_WGSL = /*#__PURE__*/ buildGtaoDenoiseWgsl('vertical');

export function buildGtaoApplyWgsl(msaaDepth: boolean): string {
  return composeWgslModules(
    [GTAO_FULLSCREEN_VS, GTAO_WGSL_ASSETS['ao/gtao/depth-dims-gtao-multi-bounce']],
    {
      defines: { MSAA_DEPTH: msaaDepth },
    },
  );
}
