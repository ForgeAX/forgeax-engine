import type {
  KernelAssetApi,
  RenderKernelExecutionTarget,
  TextureId,
} from '@forgeax/engine-render-kernel';
import { describe, expect, it } from 'vitest';
import { DirectTslPostController } from '../direct/direct-tsl-post-controller';
import { DepthTexture } from '../index';

describe('DirectTslPostController depth-only aspect binding contract', () => {
  it('falls back to depth32float zero-depth texture when external texture is a non-depth placeholder', () => {
    const createdTextures: Array<{ readonly id: number; readonly format: number }> = [];
    let nextTexId = 100;
    const assets = {
      createTexture(desc: { readonly format: number }) {
        const id = nextTexId++;
        createdTextures.push({ id, format: desc.format });
        return { ok: true as const, value: id as TextureId };
      },
    } as unknown as KernelAssetApi;
    const kernel = {} as RenderKernelExecutionTarget;

    const placeholderRgbaId = 42 as TextureId;
    const realDepthId = 77 as TextureId;
    const unwrittenDepth = new DepthTexture(64, 64);
    const readyDepth = new DepthTexture(64, 64);

    const controller = new DirectTslPostController(
      assets,
      'rgba16float',
      'bgra8unorm',
      kernel,
      (tex) => {
        if (tex === readyDepth) {
          return { textureId: realDepthId, isDepthTexture: true };
        }
        // Simulates DirectAssetCache.ensureTexture returning the 1x1 Rgba8Unorm black placeholder
        // for an unwritten RenderTarget / DepthTexture before its producer pass has run.
        return { textureId: placeholderRgbaId, isDepthTexture: false };
      },
    );

    const viewCalls: Array<{
      readonly slot: number;
      readonly texId: number;
      readonly view: unknown;
    }> = [];
    const builder = {
      bindTextureView(slot: number, texId: TextureId, view: unknown) {
        viewCalls.push({ slot, texId: texId as number, view });
      },
      bindTexture() {},
    };
    const res = { bindTexture() {} };
    const gt = {
      sceneColor: { kind: 'graph-texture', id: 1 },
      depthView: { kind: 'graph-view', id: 2 },
      passTextures: [],
    };
    const bindPostTextureSlot = Reflect.get(controller, 'bindPostTextureSlot') as (
      bind: { readonly flatBinding: number; readonly isDepthTexture: boolean },
      src: { readonly kind: 'external-texture'; readonly texture: DepthTexture },
      b: typeof builder,
      r: typeof res,
      g: typeof gt,
    ) => void;

    bindPostTextureSlot.call(
      controller,
      { flatBinding: 3, isDepthTexture: true },
      { kind: 'external-texture', texture: unwrittenDepth },
      builder,
      res,
      gt,
    );
    bindPostTextureSlot.call(
      controller,
      { flatBinding: 4, isDepthTexture: true },
      { kind: 'external-texture', texture: readyDepth },
      builder,
      res,
      gt,
    );

    expect(createdTextures).toHaveLength(1);
    const zeroDepthId = createdTextures[0]?.id;
    expect(viewCalls).toEqual([
      { slot: 3, texId: zeroDepthId, view: { aspect: 'depth-only' } },
      { slot: 4, texId: realDepthId as number, view: { aspect: 'depth-only' } },
    ]);
  });
});
