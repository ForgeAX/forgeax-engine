import { CloudLayerInvalidParameterError } from '../errors';
import { CLOUD_SAMPLED_MAX_STEPS } from './policy';

export interface CloudViewSettings {
  readonly viewMinSamples: number;
  readonly viewDistanceToMaxSamplesMeters: number;
  readonly viewTraceDownsample: number;
}

export function invalidCloudView(
  view: CloudViewSettings,
): CloudLayerInvalidParameterError | undefined {
  const { viewMinSamples, viewDistanceToMaxSamplesMeters, viewTraceDownsample } = view;
  if (
    !Number.isInteger(viewMinSamples) ||
    viewMinSamples < 1 ||
    viewMinSamples > CLOUD_SAMPLED_MAX_STEPS
  )
    return new CloudLayerInvalidParameterError(
      'viewMinSamples',
      viewMinSamples,
      `an integer from 1 through ${CLOUD_SAMPLED_MAX_STEPS}`,
    );
  if (!Number.isFinite(viewDistanceToMaxSamplesMeters) || viewDistanceToMaxSamplesMeters < 0)
    return new CloudLayerInvalidParameterError(
      'viewDistanceToMaxSamplesMeters',
      viewDistanceToMaxSamplesMeters,
      'zero to inherit or a finite positive distance in meters',
    );
  if (viewTraceDownsample !== 2 && viewTraceDownsample !== 4)
    return new CloudLayerInvalidParameterError(
      'viewTraceDownsample',
      viewTraceDownsample,
      '2 or 4',
    );
  return undefined;
}
