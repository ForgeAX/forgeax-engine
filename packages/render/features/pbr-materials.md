# PBR Materials & Surface Extensions

## Overview

Mental model: author a `MaterialAsset` via `Materials.*` (`@forgeax/engine/render`) inside a Pack (or runtime `assets.create(...)`), bind handles to `MeshRenderer.materials`, and release caller references in `ctx.effect` teardown. `Materials.standard` and `Materials.surface` construct metallic-roughness PBR descriptors supporting `default-lit`, `unlit`, `clear-coat`, `two-sided-foliage`, `cloth`, `subsurface`, `thin-translucent`, `hair`, and `eye` shading models alongside `Materials.decal`, `Materials.postProcess`, `Materials.lightFunction`, and `Materials.volume.cloud`.

## Minimal Usage

```ts
import { Materials } from '@forgeax/engine/render';

const mat = assets.create(
  Materials.standard({
    baseColor: [0.18, 0.19, 0.21, 1],
    metallic: 0.0,
    roughness: 0.45,
    normalTexture: { texture: macroNormal, sampler: repeatSampler, coordinates: { transform: { scale: [1, 6] } } },
    clearcoat: 0.35,
    clearcoatRoughness: 0.14,
    // Independent UV tiling for high-frequency detail normals
    clearcoatNormalTexture: {
      texture: detailNormal,
      sampler: repeatSampler,
      coordinates: { transform: { scale: [14, 84] } },
    },
    emissive: [1, 0.6, 0.2],
    emissiveIntensity: 3.5,
  }),
).unwrap();

// Two-pass thin-translucent material (surfaceCoverage = geometric mask, default 1.0)
const thinGlass = assets.create(
  Materials.surface({
    shadingModel: 'thin-translucent',
    transmittanceColor: [0.84, 0.9, 0.96],
    surfaceCoverage: 1.0,
    coatingOpacity: 0.0,
    roughness: 0.04,
    ior: 1.52,
    renderState: { cullMode: 'none' },
  }),
).unwrap();

// Refractive volume transmission (automatically routed to post-backdrop queue 3002)
// Keep baseColor near white and transmission near 1.0 for clear refractive media (1 - transmission is opaque diffuse)
const transmissiveVolume = assets.create(
  Materials.standard({
    baseColor: [1, 1, 1, 1],
    roughness: 0.06,
    transmission: 0.96,
    ior: 1.333,
    thickness: 0.6,
    attenuationColor: [0.35, 0.72, 0.82],
    attenuationDistance: 2.0,
  }),
).unwrap();
```

### Worker-Safe Procedural 2D Canvas Textures (`OffscreenCanvas`)

Engine plugins run in a DedicatedWorker without `document.createElement('canvas')`. Use standard `OffscreenCanvas` 2D for crisp typography, signage, and vector patterns, then upload raw RGBA bytes into a `TextureAsset`:

```ts
import type { TextureAsset } from '@forgeax/engine/types';

const canvas = new OffscreenCanvas(512, 512);
const ctx2d = canvas.getContext('2d')!;
ctx2d.fillStyle = '#120818';
ctx2d.fillRect(0, 0, 512, 512);
ctx2d.font = 'bold 72px "Hiragino Sans", "PingFang SC", sans-serif';
ctx2d.fillStyle = '#ff3b8d';
ctx2d.fillText('OPEN 24H', 40, 260);
const rgba = new Uint8Array(ctx2d.getImageData(0, 0, 512, 512).data.buffer);
const texAsset: TextureAsset = {
  kind: 'texture',
  format: 'rgba8unorm-srgb',
  colorSpace: 'srgb',
  mips: { kind: 'generate' },
  shape: { viewDimension: '2d', extent: { width: 512, height: 512 } },
  data: rgba,
};
const tex = assets.create(texAsset).unwrap();
```

## Parameters & Defaults

| Parameter | Default | Meaning |
| --- | --- | --- |
| `baseColor` / `baseColorTexture` | `[1, 1, 1, 1]` | Linear albedo RGBA (`baseColorTexture` must use `rgba8unorm-srgb`) |
| `metallic` / `roughness` / `metallicRoughnessTexture` | `0` / `0.5` | glTF convention: **G = roughness**, **B = metallic**, linear (`rgba8unorm`). Each channel multiplies its scalar. Set `roughness: 1` and `metallic: 1` to preserve both authored channels. A scalar roughness of 0.5 halves G. |
| `normalTexture` / `normalScale` | unset / `[1, 1]` | Tangent-space OpenGL normal map (`rgba8unorm`, linear) |
| `clearcoat` / `clearcoatRoughness` / `clearcoatNormalTexture` | `0` / `0` / unset | Secondary glossy coat lobe; `clearcoatNormalTexture` accepts its own `coordinates.transform.scale` for dual-scale macro + micro normals |
| `emissive` / `emissiveIntensity` / `emissiveTexture` | `[0, 0, 0]` / `1` | Unclamped scene-linear HDR emission (`2.0–8.0` drives clear HDR Bloom) |
| `transmission` / `ior` / `thickness` / `attenuationColor` / `attenuationDistance` | `0` / `1.5` / `0` / `[1, 1, 1]` / `Infinity` | Refractive volume transmission through the opaque scene backdrop (`t_scene_backdrop`); `transmission > 0` routes to post-backdrop queue `3002` with `depthWrite: false`. Per `KHR_materials_transmission`, `(1 - transmission)` remains opaque diffuse `baseColor`, so clear glass/water requires `transmission` near `1.0` with neutral `baseColor` and volume tinting via `attenuationColor` / `attenuationDistance` |
| `planarReflection` | `false` | Opts into inline planar reflection compositing (works directly at runtime on built-in `Materials.standard` and inline `surfaceWgsl` materials) |
| `surfaceWgsl` | unset | Runtime inline WGSL implementing `evaluate_surface(input: SurfaceInput) -> SurfaceData` (with `default_surface_data(input)` and optional `parameters`/`values`), compiled at runtime without `.pack.ts` cooking. On `Materials.standard({ surfaceWgsl, ... })`, custom surfaces are mutually exclusive with built-in convenience fields (`baseColor`, `metallic`, `roughness`, `normalTexture`, etc.); use `Materials.surface({ shadingModel, surfaceWgsl, ... })` to pair inline WGSL with a shading model (`'default-lit'`, `'clear-coat'`, `'two-sided-foliage'`, `'cloth'`, `'subsurface'`, `'thin-translucent'`, etc.) |
| `staticSwitches` | unset | All Standard static switches (`textures`, `normalMapping`, `clearcoat`, `sheen`, `anisotropy`, `iridescence`, `transmission`, `alphaClipping`, `alphaHash`, `triplanarProjection`, `objectSpaceNormal`, `directMultiscattering`, `environmentBrdfApprox`, etc.) work directly at runtime on built-in `Materials.standard`; pre-cooked `surfaceModule` materials require `.pack.ts` cooking |
| `triplanar` | unset (`{ space: 'world', scale: 1, sharpness: 4 }` when set) | World- or object-space triplanar sampling (`triplanar: { space: 'world' \| 'object', scale?, sharpness? }`, automatically sets `staticSwitches.triplanarProjection`); supported on core and extended PBR slots including `clearcoatNormalTexture` (only `bumpTexture` and `displacementTexture` are rejected with `TRIPLANAR_UNSUPPORTED`) |
| `alphaMode` / `alphaCutoff` / `alphaHash` | `'preserve'` / unset / `false` | `alphaMode` is `'preserve' \| 'opaque' \| 'premultiplied'` (output fragment alpha independent of depth/shadow coverage). Use `alphaCutoff` (`[0, 1]`) for cutout masking, `alphaHash: true` for stochastic coverage, or `renderState: { blend, depthWriteEnabled: false }` + transparent `queue` for alpha blending (setting `renderState.blend` routes to Forward) |
| `renderState` / `twoSidedNormalFlip` | `{ cullMode: 'back' }` / `true` | Raster state overrides: use `renderState: { cullMode: 'none' }` for two-sided sheets/banners (there is no `doubleSided` field), plus `blend`, `depthWriteEnabled`, `depthCompare`, and `alphaToCoverageEnabled`. Set `twoSidedNormalFlip: false` on `two-sided-foliage` crossed cards carrying transferred/bent canopy normals (`transferLobeFieldNormals` / `transferRadialNormals` / `transferNormalsFromMesh`) so backfaces preserve outward lighting instead of flipping normals inward; for cutout cards (`alphaMode: 'opaque'`, `staticSwitches: { alphaClipping: true }`, `alphaCutoff`), dilate opaque edge RGB into transparent pixels to avoid dark mip fringes |
| `Materials.surface({ shadingModel, ... })` | `'default-lit'` | Supports `'unlit'`, `'clear-coat'`, `'two-sided-foliage'` (`diffuseTransmission`), `'cloth'` (`clothWeight` material shading blend where `0` passes through to standard PBR, plus `sheenColor`), `'subsurface'` (`subsurfaceColor`/`subsurfaceOpacity`/`subsurfaceRadius` with CSM Beer-Lambert thickness transmission, ambient sky subsurface wrap, and optional `clearcoat` coat), `'thin-translucent'` (`transmittanceColor`, geometric mask `surfaceCoverage` default `1.0`, top-coat `coatingOpacity` default `0.0`), `'hair'`, and `'eye'` |
| Domain factories | `Materials.decal`, `Materials.postProcess`, `Materials.lightFunction`, `Materials.unlit`, `Materials.lambert`, `Materials.matcap`, `Materials.normal` | Specialized material families for `ProjectedDecal`, `Camera.postEffects`, light cookies/functions, and stylized surfaces |

## Limits & Diagnostics

- **Color-space rule**: `Materials.standard` accepts `#rrggbb` / `#rrggbbaa` sRGB hex strings directly on `baseColor` / `emissive` (auto-converted to linear). Numeric RGB/RGBA tuples are **scene-linear RGB**, not sRGB — convert hex strings or sRGB tuples explicitly with `srgbToLinear('#ff9238')` (from `@forgeax/engine/types`, returning `[number, number, number]` for 3/6-digit hex literals and `[number, number, number, number]` for 8-digit hex literals). Albedo and emissive texture maps must use `rgba8unorm-srgb`; normal, metallicRoughness, and occlusion maps must use linear `rgba8unorm`. Mixing them washes out or crushes contrast.
- **Typed asset handles**: Import `type AssetHandle` from `@forgeax/engine/types` and parameterize it with string kind literals (`AssetHandle<'mesh' | 'texture' | 'material'>`), not asset payload types like `MeshAsset`.
- **Avoid stretched UVs on non-uniformly scaled primitives**: `createBoxGeometry` and `createRoundedBoxGeometry` default to `[0, 1]` UVs per face regardless of physical dimensions, and `transformGeometry` preserves existing UVs. For isotropic surfaces (stone, concrete, rock), use `triplanar: { space: 'world', scale: 1, sharpness: 4 }`; for directional materials (wood grain, planks, masonry on rotated or merged parts), run `projectBoxUvs(mesh, { scale, alignAxis: 'longest' })` (from `@forgeax/engine/geometry`) in local space before world rotation/merging.
- **Uniform clearcoat behavior**: `clearcoat` adds a second dielectric specular lobe over the base surface; modulate it with `clearcoatTexture` / `clearcoatRoughnessTexture` when only parts of a surface should carry a coat.
- **Thin-translucent `surfaceCoverage` semantics**: `surfaceCoverage` (default `1.0`) is the geometric surface mask (matching UE `ThinTranslucent` material coverage), not optical opacity. Keep `surfaceCoverage: 1.0` for continuous panes and control transmission via `transmittanceColor` and opaque surface deposit via `coatingOpacity`.
- **Triplanar slot contract**: `triplanarProjection` supports all core and extended PBR texture slots (including `clearcoatNormalTexture`, scaling frequency by the slot's `coordinates.transform.scale`). `bumpTexture` and `displacementTexture` remain unsupported and return `TRIPLANAR_UNSUPPORTED`.
- **Release handles**: Release runtime `assets.create(...)` textures and materials in `ctx.effect()` cleanup.
- There is no built-in Phong or Toon model; use `standard`/`unlit`/`lambert` or attach a custom `surfaceModule`.
- Tone mapping is configured per `Camera`, not per material (no `toneMapped: false`).
