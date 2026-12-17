import type { AssetGuid, MeshAsset } from '@forgeax/engine/types';
import { castingJob } from './cast-assets.ts';
import { dockFingerprint } from './dock-rib-model.ts';
import { Kit } from './kit.ts';
import { bakeDockRibs } from './pump-bake.ts';
import { finish, smooth } from './pump-model.ts';

function place(low: MeshAsset, material: AssetGuid): MeshAsset {
  const kit = new Kit();
  const slot = 'dock-casting';
  for (const z of [16.22, 20.82, 25.42, 30.02]) {
    kit.add(slot, low, [-19.65, 0, z]);
    if (z !== 16.22) kit.add(slot, low, [-4.21, 0, z], [1, 1, 1], [0, Math.PI, 0]);
  }
  return kit.finish({ [slot]: material });
}

export const { job: dockJob, outputs: dockOutputs } = castingJob({
  name: 'dock-rib-casting',
  key: 'mesh/dock-portals',
  bake: bakeDockRibs,
  sharedMeshKey: 'mesh/rocker-spring',
  fingerprint: { dockFingerprint, finish, smooth, layout: 3 },
  place,
});
