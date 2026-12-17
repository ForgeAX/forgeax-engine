import type { RenderPipelineAsset } from '@forgeax/engine-types';

export type StandardOutputContract = NonNullable<
  NonNullable<RenderPipelineAsset['config']>['outputContract']
>;

export function isStandardOutputContract(value: unknown): value is StandardOutputContract {
  return value === 'standard-output-v1' || value === 'standard-output-v2';
}
