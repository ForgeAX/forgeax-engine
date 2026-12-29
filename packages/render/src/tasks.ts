import type { TaskRegistry } from '@forgeax/engine-types';
export const TEXTURE_TRANSCODE_TASK = 'ktx2.transcode';
export const builtinTaskKinds: TaskRegistry = {
  [TEXTURE_TRANSCODE_TASK]: {
    load: async () => (await import('@forgeax/engine-codec/basis')).textureTranscodeTask,
  },
};
