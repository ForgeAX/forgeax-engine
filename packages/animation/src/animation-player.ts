// Animation playback and code-owned control share one ECS component.
// Direct mode owns clips/times/weights/speeds with equal lengths. masks is empty
// (all unmasked), or has one shared mask handle per slot; 0 is unmasked.
// A mask multiplies target influence before per-channel normalization;
// it does not restore a reference pose or implement absolute alpha blending.

import { defineComponent } from '@forgeax/engine-ecs';

export const AnimationPlayer = defineComponent('AnimationPlayer', {
  // The render/animation owner re-resolves clip assets in the target World;
  // playback clocks and weights remain portable simulation state.
  clips: { type: 'array<asset<animation-clip>>' },
  times: { type: 'array<f64>' },
  weights: { type: 'array<f32>' },
  speeds: { type: 'array<f32>' },
  // Empty = unmasked; otherwise one World-local mask handle per clip slot (0 = unmasked).
  masks: { type: 'array<shared<AnimationMask>>', transient: true },
  // Rig-bound direct playback only. Empty = every slot on the base layer; otherwise
  // one entry per slot, 0 = base, k = the rig definition's layers[k - 1].
  layers: { type: 'array<u8>' },
  // Empty = every slot follows `looping`; otherwise one entry per slot, 0 clamps at the
  // clip's end (one-shot actions) and 1 loops.
  loops: { type: 'array<u8>' },
  paused: { type: 'bool', default: false },
  looping: { type: 'bool', default: true },
});
