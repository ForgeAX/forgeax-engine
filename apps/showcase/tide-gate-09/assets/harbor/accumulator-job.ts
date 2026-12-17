import { bellFingerprint } from './accumulator-model.ts';
import { castingJob } from './cast-assets.ts';
import { bakeBell } from './pump-bake.ts';
import { smooth } from './pump-model.ts';

export const { job: bellJob, outputs: bellOutputs } = castingJob({
  name: 'garden-surge-bell',
  key: 'mesh/accumulator',
  bake: bakeBell,
  fingerprint: { bellFingerprint, smooth },
});
