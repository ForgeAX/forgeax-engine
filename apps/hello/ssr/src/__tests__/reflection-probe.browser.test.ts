import { selectReflectionProbe } from '@forgeax/engine-render';
import { describe, expect, it } from 'vitest';

describe('ReflectionProbe Browser paired evidence contract', () => {
  it('selects a box candidate inside and Skylight outside', () => {
    const fact = {
      entityKey: 4,
      center: [0, 0, 0] as const,
      halfExtents: [1, 1, 1] as const,
      priority: 1,
      intensity: 1,
      resolution: 64,
      revision: 1,
    };
    expect(selectReflectionProbe([fact], [0, 0, 0]).kind).toBe('probe');
    expect(selectReflectionProbe([fact], [2, 0, 0]).kind).toBe('skylight');
  });
});
