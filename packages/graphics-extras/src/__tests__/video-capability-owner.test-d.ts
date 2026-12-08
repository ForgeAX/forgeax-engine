import type { RhiCaps } from '@forgeax/engine-rhi';
import { expectTypeOf } from 'vitest';
import type { VideoCapabilityDevice } from '../video-source-provider';

expectTypeOf<VideoCapabilityDevice['caps']['externalTexture']>().toEqualTypeOf<
  RhiCaps['externalTexture']
>();
