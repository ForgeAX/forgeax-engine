import { componentSchema } from '@forgeax/engine-ecs/internal';
import { describe, expect, it, vi } from 'vitest';

describe('scene ChildOf module', () => {
  it('registers its Children mirror when imported directly', async () => {
    vi.resetModules();
    const { ChildOf, Children } = await import('../components/children');

    expect(ChildOf.name).toBe('ChildOf');
    expect(componentSchema(Children).entities).toBe('array<entity>');
  });
});
