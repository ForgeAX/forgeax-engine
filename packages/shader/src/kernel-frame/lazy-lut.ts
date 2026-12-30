import type { KernelAssetApi, KernelTextureDesc } from './kernel-interfaces.js';
import type { TextureId } from './kernel-primitives.js';

// Resolve on first use, before encoding. Never change pipelines midway through
// a stable view, retry a rejected upload each frame, or retain the staging bytes.
export function createLazyLut(
  assets: Pick<KernelAssetApi, 'createTexture' | 'destroyTexture'>,
  desc: KernelTextureDesc,
  bake: () => Uint8Array,
) {
  let texture: TextureId | undefined;
  let attempted = false;
  return {
    get(): TextureId | undefined {
      if (attempted) return texture;
      attempted = true;
      const result = assets.createTexture(desc, bake());
      if (result.ok && result.value !== 0) texture = result.value;
      return texture;
    },
    dispose(): void {
      attempted = true;
      if (texture) assets.destroyTexture(texture);
      texture = undefined;
    },
  };
}
