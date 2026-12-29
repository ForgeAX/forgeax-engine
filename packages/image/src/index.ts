// @forgeax/engine-image -- main entry public surface.
//
// Browser-safe pure functions translate disk-side image bytes + sidecar
// settings into POD that the runtime AssetRegistry.uploadTexture path
// consumes (plan-strategy section 3.2 sequence A; charter P5 producer /
// consumer split). Node-only decoders (parseImage / decodeImageFromFile)
// are split into Node-only sub-exports per feat-20260524-browser-safe-subexports
// and are NOT re-exported from this main entry -- import them via:
//   - `@forgeax/engine-image/parse-image`            (Node-only sub-export)
//   - `@forgeax/engine-image/decode-image-from-file` (Node-only sub-export)
//
// Main entry surface (browser-safe):
//   - decodeImageInBrowser           -- browser-mode createImageBitmap path
//   - toAssetPack(meta)     -- POD -> external-asset-package envelope
//   - subAssetKey / subAssetKeyEqual -- gltf-aligned sub-asset matching
//   - reimportReuseMeta              -- two-phase GUID preservation
//   - imageError / ImageErrorImpl    -- structured 4-field error class
//   - decodeHdr                      -- HDR sub-export passthrough (legacy)

export type { Result, ResultErr, ResultOk } from '@forgeax/engine-types';
export { err, ok } from '@forgeax/engine-types';
export { IMAGE_ERROR_EXPECTED, ImageErrorImpl, imageError } from './errors.js';
export { decodeHdr } from './hdr-decoder.js';
export { decodeImageInBrowser } from './image-decoder-browser.js';
export type { ExistingExternalAssetPackage } from './reimport-reuse-meta.js';
export { reimportReuseMeta } from './reimport-reuse-meta.js';
export {
  equirectContribution,
  prepareRuntimeTexture,
  textureContribution,
} from './runtime/asset-decoders';
export { deriveImageSourceKey } from './source-key.js';
export type { SubAssetKey, SubAssetKeyInput } from './sub-asset-key.js';
export { subAssetKey, subAssetKeyEqual } from './sub-asset-key.js';
export * from './to-asset-pack.js';

import { definePlugin, type Plugin } from '@forgeax/engine-plugin/core';

/** Descriptor plugin for standard PNG/JPEG/WebP image decoding. */
export function imageDecoderPlugin(): Plugin {
  return definePlugin(
    {
      id: 'forgeax.image.decoder',
      displayName: 'Image Decoder',
      realm: 'shared',
      origin: 'engine',
      summary: 'Browser and runtime image decoding for PNG, JPEG, and WebP textures.',
    },
    {
      name: 'image-decoder',
      apply() {
        // Pure decoder functions; registered explicitly by asset assembly when enabled.
      },
    },
  );
}

/** Descriptor plugin for Radiance HDR (RGBE) environment image decoding. */
export function hdrDecoderPlugin(): Plugin {
  return definePlugin(
    {
      id: 'forgeax.image.hdr-decoder',
      displayName: 'HDR Image Decoder',
      realm: 'shared',
      origin: 'engine',
      summary: 'Pure TypeScript Radiance RGBE (.hdr) image decoder.',
    },
    {
      name: 'hdr-decoder',
      apply() {
        // Pure functional decoder; zero startup work.
      },
    },
  );
}
