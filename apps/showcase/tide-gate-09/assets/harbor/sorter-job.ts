import { castingJob } from './cast-assets.ts';
import { bakeSorter } from './pump-bake.ts';
import { smooth } from './pump-model.ts';
import { sorterFingerprint } from './sorter-shell-model.ts';

export const { job: sorterJob, outputs: sorterOutputs } = castingJob({
  name: 'transfer-house-pressed-skin',
  key: 'mesh/sorter-skin',
  bake: bakeSorter,
  fingerprint: { sorterFingerprint, smooth },
});
