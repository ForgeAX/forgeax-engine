import { castingJob } from './cast-assets.ts';
import { bakeRecorderDrive } from './pump-bake.ts';
import { smooth } from './pump-model.ts';
import { recorderFingerprint } from './recorder-drive-model.ts';

export const { job: recorderJob, outputs: recorderOutputs } = castingJob({
  name: 'tide-recorder-drive',
  key: 'mesh/recorder-drive',
  bake: bakeRecorderDrive,
  fingerprint: { recorderFingerprint, smooth },
});
