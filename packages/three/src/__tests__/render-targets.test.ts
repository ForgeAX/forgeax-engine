import type { RenderTarget as NativeTarget, Renderer } from '@forgeax/engine-render';
import CubeRenderTarget from 'three/src/renderers/common/CubeRenderTarget.js';
import {
  DepthTexture,
  FloatType,
  HalfFloatType,
  LinearMipmapLinearFilter,
  RedFormat,
  RenderTarget,
  RGFormat,
  SRGBColorSpace,
  UnsignedByteType,
} from 'three/src/Three.Core.js';
import { describe, expect, it, vi } from 'vitest';
import { RenderTargets, targetDescriptor } from '../render-targets';
import { textureCoordinates } from '../texture';

function fixture(features: readonly string[] = ['float32-filterable', 'float32-blendable']) {
  let id = 0;
  const renderer = {
    nativeDevice: () => ({ ok: true, value: { features: new Set(features) } }),
    createRenderTarget: vi.fn(() => ({ ok: true, value: { id: ++id } as unknown as NativeTarget })),
    resizeRenderTarget: vi.fn(() => ({ ok: true, value: undefined })),
    createRenderTargetTextureSource: vi.fn(() => ({
      ok: true,
      value: { kind: 'render-texture-source', source: 'target', id: ++id, owner: 'fixture' },
    })),
    prepareRenderTargetEnvironment: vi.fn(async () => ({
      ok: true,
      value: {
        source: { kind: 'render-target-environment' },
        release: () => ({ ok: true, value: undefined }),
      },
    })),
    destroyRenderTarget: vi.fn(() => ({ ok: true, value: undefined })),
  };
  return { renderer, targets: new RenderTargets(renderer as unknown as Renderer) };
}

describe('Three native target leases', () => {
  it('stores each r187 color format natively and admits full floats where the device can', () => {
    const format = (options: ConstructorParameters<typeof RenderTarget>[2]) =>
      targetDescriptor(new RenderTarget(4, 4, options)).format;
    expect(format({ format: RedFormat, type: HalfFloatType })).toBe('r16float');
    expect(format({ format: RGFormat, type: UnsignedByteType })).toBe('rg8unorm');
    expect(format({ type: FloatType })).toBe('rgba32float');
    expect(format({ colorSpace: SRGBColorSpace })).toBe('rgba8unorm-srgb');
    expect(() => format({ format: RedFormat, colorSpace: SRGBColorSpace })).toThrow(/RGBA storage/);
    expect(() => format({ type: FloatType, samples: 4 })).toThrow(/cannot be multisampled/);
    const float = new RenderTarget(4, 4, { type: FloatType });
    expect(() => fixture([]).targets.target(float)).toThrow(/float32-filterable/);
    expect(() => fixture().targets.target(float)).not.toThrow();
  });
  it('declares a sampled depth only for a target with a depthTexture', () => {
    const plain = new RenderTarget(4, 4, { samples: 4 });
    expect(targetDescriptor(plain).sampledDepth).toBeUndefined();
    plain.depthTexture = new DepthTexture(4, 4);
    expect(targetDescriptor(plain).sampledDepth).toBe(true);
  });
  it('resolves CubeRenderTarget texture ownership through the admitted projection', async () => {
    const { renderer, targets } = fixture();
    const cube = new CubeRenderTarget(8, { type: HalfFloatType });
    expect(cube.texture.renderTarget).toBeNull();
    targets.target(cube);
    await targets.prepareEnvironment(cube.texture);
    expect(renderer.prepareRenderTargetEnvironment).toHaveBeenCalledTimes(1);
    expect(targets.environment(cube.texture)).toMatchObject({ kind: 'render-target-environment' });
    targets.dispose();
  });
  it('flips target UVs after the authored transform as r187 WebGPU does', () => {
    const target = new RenderTarget(16, 16);
    target.texture.offset.set(0.2, 0.3);
    target.texture.repeat.set(2, 3);
    const coordinates = textureCoordinates(target.texture).unwrap();
    expect(coordinates.transform.offset).toEqual([0.2, 0.7]);
    expect(coordinates.transform.scale).toEqual([2, -3]);
  });
  it('retains one native target and source until source disposal, then readmits', () => {
    const { renderer, targets } = fixture();
    const target = new RenderTarget(16, 8, { type: HalfFloatType, samples: 4 });
    const native = targets.target(target);
    expect(targetDescriptor(target)).toMatchObject({
      format: 'rgba16float',
      sampleCount: 4,
      shape: '2d',
    });
    expect(() => targets.binding(target.texture)).toThrow(
      /renderer-not-ready: RenderTarget sampled before its first completed write/,
    );
    // Nothing selected it for writing: the renderer owes it WebGL's zero fill.
    expect(targets.unwrittenSamples()).toEqual([target]);
    // Once the application selects it, a draw that samples it waits for that write.
    targets.select(target);
    expect(targets.unwrittenSamples()).toEqual([]);
    expect(() => targets.binding(target.texture)).toThrow(/renderer-not-ready/);
    expect(targets.unwrittenSamples()).toEqual([]);
    targets.submitted(target);
    const binding = targets.binding(target.texture);
    expect(targets.target(target)).toBe(native);
    expect(targets.binding(target.texture)).toBe(binding);
    expect(renderer.createRenderTarget).toHaveBeenCalledTimes(1);
    target.setSize(32, 16);
    expect(renderer.destroyRenderTarget).toHaveBeenCalledTimes(1);
    expect(targets.target(target)).not.toBe(native);
    expect(() => targets.binding(target.texture)).toThrow(
      /renderer-not-ready: RenderTarget sampled before its first completed write/,
    );
    targets.dispose();
    expect(renderer.destroyRenderTarget).toHaveBeenCalledTimes(2);
  });
  it('rejects mip-filtered target maps without a generated chain', () => {
    const { targets } = fixture();
    const target = new RenderTarget(8, 8);
    targets.target(target);
    targets.submitted(target);
    target.texture.minFilter = LinearMipmapLinearFilter;
    expect(() => targets.binding(target.texture)).toThrow(/requires generateMipmaps/);
    targets.dispose();
  });
  it('samples a generated chain only through mip filters, and drops it with its storage', () => {
    const { renderer, targets } = fixture();
    const target = new RenderTarget(8, 8, { generateMipmaps: true });
    targets.target(target);
    targets.submitted(target);
    const single = targets.binding(target.texture);
    expect(renderer.createRenderTargetTextureSource).toHaveBeenCalledTimes(1);
    target.texture.minFilter = LinearMipmapLinearFilter;
    const chain = targets.binding(target.texture);
    expect(chain).not.toBe(single);
    expect(targets.binding(target.texture)).toBe(chain);
    expect(renderer.createRenderTargetTextureSource).toHaveBeenCalledTimes(2);
    expect(renderer.createRenderTargetTextureSource).toHaveBeenLastCalledWith(expect.anything(), {
      aspect: 'color',
      dimension: '2d',
      mipLevel: 0,
      mipLevels: 'chain',
    });
    target.samples = 4;
    targets.target(target);
    expect(renderer.resizeRenderTarget).toHaveBeenCalledTimes(1);
    targets.submitted(target);
    expect(targets.binding(target.texture)).not.toBe(chain);
    targets.dispose();
  });
  it('rejects unsupported attachments and automatic mips instead of omitting them', () => {
    const target = new RenderTarget(8, 8, { count: 2 });
    expect(() => targetDescriptor(target)).toThrow(/one Red\/RG\/RGBA/);
    expect(targetDescriptor(new RenderTarget(8, 8, { generateMipmaps: true }))).toMatchObject({
      shape: '2d',
      mipLevels: 'full',
    });
    const cube = new CubeRenderTarget(8, { generateMipmaps: true });
    expect(() => targetDescriptor(cube)).toThrow(/Cube RenderTarget automatic mip/);
  });

  it('tracks live environments and written target status across replacements and resizes', async () => {
    const { targets } = fixture();
    const target = new RenderTarget(16, 16);
    expect(targets.isWritten(target)).toBe(false);
    targets.target(target);
    expect(targets.isWritten(target)).toBe(false);
    targets.submitted(target);
    expect(targets.isWritten(target)).toBe(true);
    target.setSize(32, 32);
    expect(targets.isWritten(target)).toBe(false);

    const cube = new CubeRenderTarget(8, { type: HalfFloatType });
    targets.target(cube);
    await targets.prepareEnvironment(cube.texture);
    const firstEnv = targets.environment(cube.texture);
    expect(targets.isLiveEnvironment(firstEnv)).toBe(true);
    expect(targets.isLiveEnvironment({ kind: 'stale' })).toBe(false);
    targets.dispose();
    expect(targets.isLiveEnvironment(firstEnv)).toBe(false);
  });
});
