import type { AmbientOcclusionData } from '@forgeax/engine-render';
import type { KernelStandardOutputEffectsInput } from '@forgeax/engine-render-kernel';
import type { ToneMapping } from 'three/src/Three.Core.js';
import type { DirectTslPostGraphPlan } from './direct/direct-tsl-post-compiler';

export const renderThreePostProcessing = Symbol('renderThreePostProcessing');
export const disposeThreePostProcessing = Symbol('disposeThreePostProcessing');
export const getDirectCompatibilityLedger = Symbol('getDirectCompatibilityLedger');

export interface ThreePostProcessing {
  readonly tslPostGraph?: DirectTslPostGraphPlan | undefined;
  readonly ao?: Omit<Partial<AmbientOcclusionData>, 'quality'> & {
    readonly thickness?: number | undefined;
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
  readonly toneMapping?: ToneMapping;
  readonly toneMappingExposure?: number;
}
