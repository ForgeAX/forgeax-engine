import type { AmbientOcclusionData } from '@forgeax/engine-render';
import type { KernelStandardOutputEffectsInput } from '@forgeax/engine-render-kernel';

import type { Pass } from 'three/examples/jsm/postprocessing/Pass.js';
import type { ThreeFullscreenEntry, ThreeFullscreenPass } from './fullscreen-pass';

export const renderThreePostProcessing = Symbol('renderThreePostProcessing');
export const threeFullscreenPass = Symbol('threeFullscreenPass');

export function isThreeFullscreenPass(pass: Pass): pass is ThreeFullscreenPass {
  return threeFullscreenPass in pass;
}

export interface ThreePostProcessing {
  /** Enabled fullscreen passes in composer order. */
  readonly fullscreen?: readonly ThreeFullscreenEntry[];
  readonly ao?: Omit<Partial<AmbientOcclusionData>, 'quality'> & {
    readonly samples: number | undefined;
    readonly downsample?: boolean;
  };
  readonly bloom?: {
    readonly intensity: number;
    readonly radius: number;
    readonly threshold: number;
  };
  readonly fxaa?: boolean;
  readonly outputEffects?: KernelStandardOutputEffectsInput;
}
