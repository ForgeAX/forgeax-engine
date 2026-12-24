# 3D Text, MSDF Fonts & Signage Textures

## Overview

ForgeAX provides two complementary, Worker-safe paths for crisp 3D text without external font bloat:

1. **MSDF 3D `GlyphText` (`@forgeax/engine/render/authoring` + `@forgeax/engine/font`)**: Build-time `.ttf` -> `1024x1024` MSDF atlas baking (`forgeax asset import <font.ttf>`) rendered via the `GlyphText` ECS component with resolution-independent `fwidth` antialiasing, shared GPU layout caching, optional camera billboard or 3D `worldOriented: true` placement, and linear HDR `color` for Bloom.
2. **Procedural `OffscreenCanvas` 2D PBR Signage Textures**: Worker-safe 2D Canvas typography uploaded once into a mipped `TextureAsset` (`rgba8unorm-srgb`, `mips: { kind: 'generate' }`) for rich multilingual/CJK calligraphy, borders, gradients, and emblems that participate natively in PBR roughness, clearcoat, `emissiveTexture` Bloom, and planar reflections at zero runtime CPU cost.

## Minimal Usage

### 1. World-Space or Billboard MSDF `GlyphText`

```ts
import { GlyphText } from '@forgeax/engine/render/authoring';
import { Transform } from '@forgeax/engine/scene';

// Font asset baked from a .ttf via `forgeax asset import <font.ttf>`
const font = (await engine.assets.load(fontGuid, 'font')).unwrap();

world.spawn(
  { component: Transform, data: { pos: [0, 3.2, -4] } },
  {
    component: GlyphText,
    data: {
      fontHandle: font,
      text: 'OPEN 24H',
      fontSize: 0.08,
      worldOriented: true,         // false = camera billboard; true = fixed 3D wall/sign orientation
      color: [4.0, 1.2, 0.3, 1.0], // linear HDR RGBA drives Bloom cleanly
    },
  },
).unwrap();
```

### 2. Worker-Safe `OffscreenCanvas` 2D -> Mipped PBR `TextureAsset` (CJK / Stylized Signage)

Engine plugins execute in a DedicatedWorker where `document.createElement('canvas')` is unavailable. Use standard `OffscreenCanvas` once during asset creation, then attach the texture to `baseColorTexture` / `emissiveTexture`:

```ts
import { Materials } from '@forgeax/engine/render';
import type { TextureAsset } from '@forgeax/engine/types';

const canvas = new OffscreenCanvas(512, 256);
const ctx2d = canvas.getContext('2d')!;
ctx2d.fillStyle = '#140c10';
ctx2d.fillRect(0, 0, 512, 256);
ctx2d.font = '700 84px "Hiragino Mincho ProN", "Noto Serif CJK JP", serif';
ctx2d.textAlign = 'center';
ctx2d.textBaseline = 'middle';
ctx2d.fillStyle = '#ff6a2b';
ctx2d.fillText('CAFE · 茶屋', 256, 128);

const rgba = new Uint8Array(ctx2d.getImageData(0, 0, 512, 256).data.buffer);
const texAsset: TextureAsset = {
  kind: 'texture',
  shape: { viewDimension: '2d', extent: { width: 512, height: 256 } },
  format: 'rgba8unorm-srgb',
  colorSpace: 'srgb',
  data: rgba,
  mips: { kind: 'generate' },
};
const tex = assets.create(texAsset).unwrap();
const mat = assets.create(
  Materials.standard({
    baseColorTexture: { texture: tex, sampler },
    emissiveTexture: { texture: tex, sampler },
    emissive: [1, 1, 1],
    emissiveIntensity: 4.5,
  }),
).unwrap();
```

## Parameters & Defaults

| Path | Best For | Key Parameters / Notes |
| --- | --- | --- |
| `GlyphText` (MSDF) | Dynamic 3D labels, floating numbers, Latin/fixed-charset signs crisp at any zoom | `fontHandle`, `text`, `fontSize`, `worldOriented` (`false` billboard / `true` 3D transform), `color` (linear HDR RGBA). Bake custom charsets via `importSettings.charset` + `fieldRange`. |
| `OffscreenCanvas` PBR Texture | Arbitrary CJK/Japanese/multilingual signage, borders, glow gradients, posters | Use `512x512`–`1024x1024`, `rgba8unorm-srgb`, `mips: { kind: 'generate' }`, and anisotropic clamp sampler. Never hand-encode pixel bitmaps when `OffscreenCanvas` is available. |
| `@forgeax/engine/ui` | Screen-space 2D HUD / menus | Mounted in `#game-ui`; keep separate from 3D world text. |

## Limits & Diagnostics

- **No DOM in Worker**: Always use `OffscreenCanvas`, never `document.createElement('canvas')`, inside engine plugins.
- **Mipmaps prevent shimmer**: Always set `mips: { kind: 'generate' }` on procedural signage textures so oblique 3D signs stay legible without aliasing.
- **MSDF input format**: `forgeax asset import` accepts `.ttf` files (OTF/WOFF2 fail fast with `unsupported-font-format`).
