import { castingJob } from './cast-assets.ts';
import { bakeSheave } from './pump-bake.ts';
import { finish, smooth } from './pump-model.ts';
import { sheaveFingerprint } from './sheave-model.ts';

export const { job: sheaveJob, outputs: sheaveOutputs } = castingJob({
  name: 'cable-loft-return-sheave',
  key: 'mesh/sheave',
  bake: bakeSheave,
  fingerprint: { sheaveFingerprint, finish, smooth },
});
