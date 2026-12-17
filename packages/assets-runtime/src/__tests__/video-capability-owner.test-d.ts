import type { RhiCaps } from '@forgeax/engine-types/internal/rhi';
import { expectTypeOf } from 'vitest';
import type { VideoCapabilityDevice } from '../video-source-provider';

expectTypeOf<VideoCapabilityDevice['caps']['externalTexture']>().toEqualTypeOf<
  RhiCaps['externalTexture']
>();
