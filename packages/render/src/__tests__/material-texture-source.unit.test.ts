import { describe, expect, it } from 'vitest';
import type { createRenderTargetAuthoring } from '../publication/target-authoring';
import { materialTextureSourceFields } from '../render-system-extract';
import type { RenderTargetDescriptor } from '../targets/contracts';
import { CanvasTexture, canvasTextureState } from '../textures/canvas-texture';

const descriptor: RenderTargetDescriptor = {
  shape: '2d',
  width: 8,
  height: 8,
  format: 'rgba8unorm',
  mipLevels: 1,
  sampleCount: 1,
  sampled: true,
  readback: false,
};

function value<T>(result: { ok: true; value: T } | { ok: false; error: unknown }): T {
  if (!result.ok) throw result.error;
  return result.value;
}

function _targetSource(host: ReturnType<typeof createRenderTargetAuthoring>) {
  const target = value(host.createRenderTarget(descriptor));
  return {
    target,
    source: value(
      host.createRenderTargetTextureSource(target, {
        aspect: 'color',
        dimension: '2d',
        mipLevel: 0,
      }),
    ),
  };
}

describe('material texture source projection', () => {
  it('derives source fields from the published parameter schema', () => {
    const fields = materialTextureSourceFields([
      { name: 'roughness', type: 'f32' },
      { name: 'albedo', type: 'texture2d' },
      { name: 'normal', type: 'texture2d_array' },
      { name: 'sampler', type: 'sampler' },
    ]);
    expect([...(fields ?? [])]).toEqual(['albedo', 'normal']);
  });

  it('shares one Canvas state across cloned material tokens and retires it explicitly', () => {
    const canvas = { width: 8, height: 8 } as OffscreenCanvas;
    const texture = new CanvasTexture(canvas, { flipY: false });
    const clone = structuredClone(texture.source);
    const first = canvasTextureState(clone);
    expect(first?.canvas).toBe(canvas);
    expect(first?.flipY).toBe(false);
    texture.update();
    expect(canvasTextureState(clone)).toBe(first);
    expect(first?.version).toBe(2);
    expect(canvasTextureState({ ...clone, owner: 'foreign' })).toBeUndefined();
    texture.dispose();
    expect(first?.lifetime.signal.aborted).toBe(true);
    expect(canvasTextureState(clone)).toBeUndefined();
    texture.update();
    expect(first?.version).toBe(2);
    expect(canvas.width).toBe(8);
  });
});
