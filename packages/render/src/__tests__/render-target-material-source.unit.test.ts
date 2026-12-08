import { describe, expect, it } from 'vitest';
import { materialRenderTargetSourceForField } from '../record/main-pass-material';
import type { MaterialSnapshot } from '../render-system-extract';
import type { RenderTargetDescriptor } from '../targets/contracts';
import {
  createRenderTargetMaterialSource,
  renderTargetMaterialSourceIdentity,
  validateRenderTargetMaterialSource,
} from '../targets/material-source';
import { createRenderTargetOwner } from '../targets/owner';

const descriptor: RenderTargetDescriptor = {
  shape: '2d',
  width: 32,
  height: 16,
  format: 'rgba8unorm-srgb',
  mipLevels: 'full',
  sampleCount: 1,
  sampled: true,
  readback: false,
};

function target() {
  const owner = createRenderTargetOwner({ rendererId: Symbol('renderer'), getGeneration: () => 4 });
  const created = owner.create(descriptor);
  if (!created.ok) throw created.error;
  return created.value;
}

describe('RenderTarget material source', () => {
  it('binds one target generation and one exact view subresource', () => {
    const binding = createRenderTargetMaterialSource(target(), descriptor, {
      source: {
        kind: 'render-texture-source',
        owner: crypto.randomUUID(),
        id: 1,
        source: 'target',
      },
      aspect: 'color',
      dimension: '2d',
      mipLevel: 2,
      generation: 4,
    });
    expect(binding.ok).toBe(true);
    if (!binding.ok) return;
    expect(binding.value.source).toBeDefined();
    expect(binding.value.generation).toBe(4);
    expect(binding.value.view).toMatchObject({ dimension: '2d', mipLevel: 2 });
    expect(
      validateRenderTargetMaterialSource(binding.value, {
        target: binding.value.target,
        shape: '2d',
        format: 'rgba8unorm-srgb',
        dimension: '2d',
        mipLevel: 2,
        generation: 4,
      }).ok,
    ).toBe(true);
  });

  it('rejects a wrong shape, format, view, or stale generation before binding', () => {
    const binding = createRenderTargetMaterialSource(target(), descriptor, {
      source: {
        kind: 'render-texture-source',
        owner: crypto.randomUUID(),
        id: 1,
        source: 'target',
      },
      aspect: 'color',
      dimension: '2d',
      mipLevel: 0,
      generation: 4,
    });
    expect(binding.ok).toBe(true);
    if (!binding.ok) return;
    const wrong = validateRenderTargetMaterialSource(binding.value, {
      target: binding.value.target,
      shape: 'cube',
      format: 'rgba16float',
      dimension: 'cube',
      mipLevel: 1,
      generation: 5,
    });
    expect(wrong.ok).toBe(false);
    if (!wrong.ok)
      expect(['render-target-state-invalid', 'render-target-descriptor-invalid']).toContain(
        wrong.error.code,
      );
  });

  it('uses the renderer-owned physical view resolver before material bind assembly', () => {
    const binding = createRenderTargetMaterialSource(target(), descriptor, {
      source: {
        kind: 'render-texture-source',
        owner: crypto.randomUUID(),
        id: 1,
        source: 'target',
      },
      aspect: 'color',
      dimension: '2d',
      mipLevel: 0,
      generation: 4,
    });
    expect(binding.ok).toBe(true);
    if (!binding.ok) return;
    const material = {
      textureSources: new Map([['baseColorTexture', binding.value.source]]),
    } as unknown as MaterialSnapshot;
    const physicalView = {} as NonNullable<typeof binding.value.textureView>;
    const resolved = materialRenderTargetSourceForField(material, 'baseColorTexture', () => ({
      ...binding.value,
      textureView: physicalView,
    }));
    expect(resolved?.textureView).toBe(physicalView);
  });

  it('sources the depth of a single-sample 2D target with a depth attachment', () => {
    const owner = crypto.randomUUID();
    const options = { aspect: 'depth', dimension: '2d', mipLevel: 0, generation: 4 } as const;
    const token = (id: number) =>
      ({ kind: 'render-texture-source', owner, id, source: 'target' }) as const;
    const logical = target();
    const depth = { ...descriptor, depth: 'depth32float' } as const;
    const source = createRenderTargetMaterialSource(logical, depth, {
      ...options,
      source: token(1),
    });
    expect(source.ok && source.value.aspect).toBe('depth');
    const color = createRenderTargetMaterialSource(logical, depth, {
      ...options,
      aspect: 'color',
      source: token(2),
    });
    // Two views of one target never share a bind group.
    expect(renderTargetMaterialSourceIdentity(token(1))).not.toBe(
      color.ok ? renderTargetMaterialSourceIdentity(token(2)) : undefined,
    );
    for (const rejected of [descriptor, { ...depth, shape: 'cube' }] as const) {
      const result = createRenderTargetMaterialSource(logical, rejected, {
        ...options,
        dimension: rejected.shape,
        source: token(3),
      });
      expect(result.ok).toBe(false);
    }
    // A multisampled depth is sampled through a resolve its target declares.
    const multisampled = { ...depth, sampleCount: 4 } as const;
    expect(
      createRenderTargetMaterialSource(logical, multisampled, { ...options, source: token(4) }).ok,
    ).toBe(false);
    expect(
      createRenderTargetMaterialSource(
        logical,
        { ...multisampled, sampledDepth: true },
        { ...options, source: token(5) },
      ).ok,
    ).toBe(true);
  });

  it('binds a whole 2D chain as a view distinct from its level-0 source', () => {
    const owner = crypto.randomUUID();
    const token = (id: number) =>
      ({ kind: 'render-texture-source', owner, id, source: 'target' }) as const;
    const logical = target();
    const options = { aspect: 'color', dimension: '2d', mipLevel: 0, generation: 4 } as const;
    const single = createRenderTargetMaterialSource(logical, descriptor, {
      ...options,
      source: token(1),
    });
    const chain = createRenderTargetMaterialSource(logical, descriptor, {
      ...options,
      mipLevels: 'chain',
      source: token(2),
    });
    expect(single.ok && chain.ok).toBe(true);
    if (!single.ok || !chain.ok) return;
    expect(single.value.view.mipChain).toBe(false);
    expect(chain.value.view.mipChain).toBe(true);
    expect(renderTargetMaterialSourceIdentity(chain.value.source)).not.toBe(
      renderTargetMaterialSourceIdentity(single.value.source),
    );
  });

  it('rejects a chain that does not start at level 0 of a 2D target', () => {
    const source = {
      kind: 'render-texture-source',
      owner: crypto.randomUUID(),
      id: 1,
      source: 'target',
    } as const;
    const offset = createRenderTargetMaterialSource(target(), descriptor, {
      source,
      aspect: 'color',
      dimension: '2d',
      mipLevel: 1,
      mipLevels: 'chain',
      generation: 4,
    });
    const cube = createRenderTargetMaterialSource(
      target(),
      { ...descriptor, shape: 'cube', height: 32 },
      {
        source,
        aspect: 'color',
        dimension: 'cube',
        mipLevel: 0,
        mipLevels: 'chain',
        generation: 4,
      },
    );
    for (const result of [offset, cube]) {
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe('render-target-descriptor-invalid');
    }
  });
});
