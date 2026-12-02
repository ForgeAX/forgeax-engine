import { castingJob } from './cast-assets.ts';
import { fanFingerprint } from './fan-casting-model.ts';
import { bakeFanCasting } from './pump-bake.ts';
import { smooth } from './pump-model.ts';

export const { job: fanJob, outputs: fanOutputs } = castingJob({
  name: 'quay-fan-casting',
  key: 'mesh/fan-casting',
  bake: bakeFanCasting,
  fingerprint: { fanFingerprint, smooth, responseMip: 1 },
});
