import { deriveAnimationTargetId } from '@forgeax/engine/animation/target-id';
import { definePack, definePackageId } from '@forgeax/engine/pack/source';
import { type AnimationClip, ok } from '@forgeax/engine/types';
import { HUNTER_PATHS, HUNTER_WEAPON_PATH } from '../contracts/hunter-bind.ts';
import { HUNTER_ACTIONS, bakeHunterClip } from '../rig/hunter-clips.ts';

export default definePack({
  schemaVersion: '2.0.0',
  packageId: definePackageId('893a6496-82cd-5469-b21d-29b4a8340ee4'),
  name: 'Souls Greatsword Player / Ashen Hunter Motions',
  build: () => {
    const ids = [...HUNTER_PATHS, HUNTER_WEAPON_PATH].map(deriveAnimationTargetId);
    const clips: Record<string, AnimationClip> = {};
    for (const state of HUNTER_ACTIONS) {
      const { duration, tracks } = bakeHunterClip(state);
      clips['animation-clip/' + state.replaceAll('_', '-')] = {
        kind: 'animation-clip',
        duration,
        channels: tracks.map((track) => ({
          targetId: ids[track.node],
          property: track.property,
          sampler: {
            input: track.times,
            output: track.values,
            interpolation: 'LINEAR',
          },
        })),
      };
    }
    return ok(clips);
  },
});
