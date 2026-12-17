import type { AssetGuid, MeshAsset } from '@forgeax/engine/types';
import { castingJob, placePackedCasting } from './cast-assets.ts';
import { liftFingerprint } from './lift-pump-model.ts';
import { materialRef } from './material-ids.ts';
import { bakeLiftPump } from './pump-bake.ts';
import { smooth } from './pump-model.ts';

function place(low: MeshAsset, material: AssetGuid): MeshAsset {
  const mesh = placePackedCasting(low, material);
  return {
    ...mesh,
    materialSlots: mesh.materialSlots.map((slot) =>
      slot.slotName === 'scroll'
        ? { ...slot, defaultMaterial: materialRef('scroll-enamel') }
        : slot,
    ),
  };
}

export const { job: liftJob, outputs: liftOutputs } = castingJob({
  name: 'recovery-lift-pump',
  key: 'mesh/lift-pump',
  bake: bakeLiftPump,
  fingerprint: { liftFingerprint, smooth, finishVersion: 6 },
  place,
});
