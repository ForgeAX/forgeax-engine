import { expectTypeOf, it } from 'vitest';
import type { HoleCutOptions } from '../model-op-types';
import type { ThreadSpec } from '../threads';

it('requires numeric ThreadSpec on tapped holes and closes segments vs tolerance', () => {
  expectTypeOf<{ major: number; pitch: number; tapDrill: number }>().toExtend<ThreadSpec>();
  expectTypeOf<'M8'>().not.toExtend<ThreadSpec>();
  expectTypeOf<{
    kind: 'tapped';
    thread: ThreadSpec;
    depth: 'through';
    centers: [];
    segments: 12;
    tolerance: 1e-4;
  }>().not.toExtend<HoleCutOptions>();
});
