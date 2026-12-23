import { expect, it, vi } from 'vitest';
import { createRenderTargetAuthoring } from '../target-authoring';

function sampledTarget(owner: ReturnType<typeof createRenderTargetAuthoring>) {
  const target = owner.createRenderTarget({
    shape: '2d',
    width: 4,
    height: 4,
    format: 'rgba8unorm',
    mipLevels: 1,
    sampleCount: 1,
    sampled: true,
    readback: false,
  });
  if (!target.ok) throw target.error;
  const source = owner.createRenderTargetTextureSource(target.value, {
    aspect: 'color',
    dimension: '2d',
    mipLevel: 0,
  });
  if (!source.ok) throw source.error;
  return { target: target.value, source: source.value };
}

it('isolates render target sources and their lifetimes on hosts without Web Crypto', () => {
  vi.stubGlobal('crypto', undefined);
  try {
    const first = createRenderTargetAuthoring();
    const second = createRenderTargetAuthoring();
    try {
      const a = sampledTarget(first);
      const b = sampledTarget(second);
      expect(a.source.id).toBe(b.source.id);
      expect(a.source.owner).not.toBe(b.source.owner);
      expect(first.resolveRenderTargetTextureSource(a.source)?.target).toBe(a.target);
      expect(second.resolveRenderTargetTextureSource(a.source)).toBeUndefined();
      first.dispose();
      expect(first.resolveRenderTargetTextureSource(a.source)).toBeUndefined();
      expect(second.resolveRenderTargetTextureSource(b.source)?.target).toBe(b.target);
    } finally {
      first.dispose();
      second.dispose();
    }
  } finally {
    vi.unstubAllGlobals();
  }
});
