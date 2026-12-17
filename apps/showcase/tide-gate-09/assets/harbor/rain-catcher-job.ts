import { castingJob } from './cast-assets.ts';
import { bakeCatcher } from './pump-bake.ts';
import { smooth } from './pump-model.ts';
import { catcherFingerprint } from './rain-catcher-model.ts';

export const { job: catcherJob, outputs: catcherOutputs } = castingJob({
  name: 'market-rain-catcher',
  key: 'mesh/rain-catcher',
  bake: bakeCatcher,
  fingerprint: { catcherFingerprint, smooth },
});
