# PBR Materials & Surface Extensions

## Overview

Mental model: author a `MaterialAsset` via `Materials.*` (`@forgeax/engine/render`) in a Pack or runtime `assets.create(...)`, bind to `MeshRenderer.materials`, release in `ctx.effect`.

| Need | Route (`@forgeax/engine/render`) | Key Rule |
| --- | --- | --- |
| PBR / clearcoat / glass / iridescence / anisotropy | `Materials.standard({ ... })` | Numeric RGB is scene-linear (`#rrggbb` auto-converts); `metallic`/`roughness` multiply texture B/G |
| Shading model / inline WGSL + model | `Materials.surface({ shadingModel, ... })` | `default-lit`, `unlit`, `clear-coat`, `two-sided-foliage`, `cloth`, `subsurface`, `thin-translucent`, `hair`, `eye` |
| Child material sharing parent shader | `Materials.instance({ parent, values?, staticSwitches? })` | Inherits root domain/passes/params (depth `<= 8`); overrides values & `staticSwitches` |
| Tileable PBR textures (albedo+normal+ORM) | `GpuTextures.bakePbr` + `GpuTextures.pbrBindings` | 100% GPU `rgba16float` height->normal/AO/curv + Toksvig mips; `pbrBindings` sets `roughness: 1, metallic: 1` |
| Cutout card / scalar mask / 2D signage | `GpuTextures.bake2D` / `bakeScalar` / `OffscreenCanvas` | `alphaCoverageThreshold: 0.38–0.45` on cutouts; `OffscreenCanvas` is Worker-safe (`rgba8unorm-srgb`) |
| World-space weathering / decals / clouds | Inline `surfaceWgsl` / `Materials.decal` / `.volume.cloud` | Never mix stock `baseColor`/`roughness` on `Materials.standard({ surfaceWgsl })`; also `.unlit`, `.lambert`, `.postProcess`, `.lightFunction` |

## Minimal Usage

```ts
import { GpuTextures, Materials } from '@forgeax/engine/render';

// 1. Standard PBR + dual-scale clearcoat + HDR emission (or refractive glass: transmission: 0.96, ior: 1.52, dispersion: 1.2, thickness: 0.6, attenuationColor, attenuationDistance)
const mat = assets.create(Materials.standard({
  baseColor: [0.18, 0.19, 0.21, 1], metallic: 0, roughness: 0.45,
  normalTexture: { texture: macroNormal, sampler: repeatSampler, coordinates: { transform: { scale: [1, 6] } } },
  clearcoat: 0.35, clearcoatRoughness: 0.14,
  clearcoatNormalTexture: { texture: detailNormal, sampler: repeatSampler, coordinates: { transform: { scale: [14, 84] } } },
  emissive: [1, 0.6, 0.2], emissiveIntensity: 3.5,
})).unwrap();

// 2. Thin-translucent glass pane (surfaceCoverage default 1.0)
const thinGlass = assets.create(Materials.surface({
  shadingModel: 'thin-translucent', transmittanceColor: [0.84, 0.9, 0.96],
  surfaceCoverage: 1.0, coatingOpacity: 0.0, roughness: 0.04, ior: 1.52, renderState: { cullMode: 'none' },
})).unwrap();

// 3. GPU procedural PBR set (replaces CPU Uint8Array loops)
const brick = GpuTextures.bakePbr(assets, {
  size: 1024, slopeBlur: { intensity: 0.4, mode: 'min', noiseScale: 14, seed: 3 },
  normalStrength: 2.6, ao: { radius: 12, strength: 1.3 }, curvature: { radius: 2, strength: 1.4 },
  params: { seed: 7, mortarGap: 0.06 },
  heightWgsl: /* wgsl */ `
    fn fs_height(uv: vec2<f32>) -> vec4<f32> {
      let t = procTileGrid(uv, vec2<f32>(4.0, 8.0), 0.5, vec2<f32>(params.mortarGap, params.mortarGap * 1.4), 0.08, params.seed);
      let g = procFbm2Tile(uv, vec2<f32>(16.0, 16.0), 4u, params.seed + 5.0);
      return vec4<f32>(mix(0.14 + g * 0.06, 0.52 + t.tilt * 0.16 + g * 0.14, t.mask), t.mask, t.tileId, g);
    }
  `,
  colorizeWgsl: /* wgsl */ `
    fn fs_pbr(uv: vec2<f32>, h: vec4<f32>, n: vec3<f32>, ao: f32, curv: f32) -> GpuPbrOut {
      let clay = procGradient3(h.z * 0.7 + h.w * 0.3, vec3<f32>(0.24, 0.065, 0.04), vec3<f32>(0.38, 0.11, 0.065), vec3<f32>(0.50, 0.19, 0.10), 0.5);
      let wear = smoothstep(0.54, 0.78, curv) * h.y;
      return GpuPbrOut(mix(vec3<f32>(0.42, 0.39, 0.34), mix(clay, clay * 1.3 + vec3<f32>(0.05), wear * 0.55), h.y), ao, mix(0.92, clamp(0.76 - wear * 0.16, 0.45, 0.94), h.y), 0.0);
    }
  `,
}).unwrap();
yield () => brick.dispose();
const brickMat = assets.create(Materials.standard({ baseColor: [1, 1, 1, 1], ...GpuTextures.pbrBindings(brick, { sampler: repeatSampler, scale: [2, 2] }) })).unwrap();
```

For inline `surfaceWgsl` and `proc*` WGSL signatures, see [Custom WGSL Surface & Material Shaders](../../shader/features/custom-surface-shaders.md).

## Parameters & Defaults

| Parameter | Default | Contract |
| --- | --- | --- |
| `baseColor` / `baseColorTexture` | `[1,1,1,1]` | Linear RGBA (`#rrggbb` auto-converts); texture `rgba8unorm-srgb` |
| `metallic` / `roughness` / `metallicRoughnessTexture` | `0` / `0.5` | glTF packing: **G = roughness, B = metallic** (`rgba8unorm`); scalars multiply channels (set `1` with texture) |
| `normalTexture` / `normalScale` | unset / `[1,1]` | OpenGL tangent-space normal (`rgba8unorm` linear) |
| `clearcoat` / `clearcoatRoughness` / `clearcoatNormalTexture` | `0` / `0` / unset | Dielectric coat (`F0 = 0.04`), independent UV `coordinates.transform.scale` |
| `emissive` / `emissiveIntensity` / `emissiveTexture` | `[0,0,0]` / `1` | Scene-linear HDR (`2–8` drives clear Bloom) |
| `transmission` / `ior` / `thickness` / `attenuationColor` / `attenuationDistance` / `dispersion` | `0`/`1.5`/`0`/`[1,1,1]`/`Inf`/`0` | Refracts backdrop (queue `3002`, depth-writing, shadow-casting, auto mips, Beer-Lambert, `dispersion = 20/Vd`: `0.33` crown, `0.67` crystal, `0.6–3.5` prism). Interiors `queue: 3000`, post-glass overlays `3003` |
| `iridescence` / `iridescenceIor` / `iridescenceThicknessMinimum` / `Maximum` | `0`/`1.3`/`100`/`400` | Belcour-Barla Airy thin-film (nm); optional `iridescenceThicknessTexture` (G) |
| `anisotropyStrength` / `planarReflection` | `0` / `false` | Signed brushed anisotropy (neg swaps T/B 90°); `planarReflection` opts into inline mirror compositing |
| `triplanar` | unset (`{ space:'world', scale:1, sharpness:4 }`) | World/object triplanar on PBR slots incl. `clearcoatNormalTexture` (not `bump`/`displacement`) |
| `alphaMode` / `alphaCutoff` / `alphaHash` | `'preserve'` / unset / `false` | `'preserve'\|'opaque'\|'premultiplied'`; `alphaCutoff` cutouts, `alphaHash` stochastic, or `renderState.blend` + `depthWriteEnabled: false` (Forward) |
| `renderState` / `twoSidedNormalFlip` | `{ cullMode:'back' }` / `true` | No `doubleSided` key — use `cullMode: 'none'`. Set `twoSidedNormalFlip: false` with transferred foliage normals |
| `staticSwitches` | unset | All Standard switches work at runtime (`textures`, `normalMapping`, `clearcoat`, `sheen`, `anisotropy`, `iridescence`, `transmission`, `alphaClipping`, `alphaHash`, `triplanarProjection`, `objectSpaceNormal`, `directMultiscattering`, `environmentBrdfApprox`); `surfaceModule` needs `.pack.ts` |
| `Materials.surface({ shadingModel })` | `'default-lit'` | `'subsurface'`: `subsurfaceColor`, `subsurfaceOpacity` (**`0`=max translucency, `1`=opaque**, def `0.35`). `'cloth'`: `clothWeight`, `sheenColor`. `'two-sided-foliage'`: `diffuseTransmission`. `'thin-translucent'`: `transmittanceColor`, `surfaceCoverage` (`1`), `coatingOpacity` (`0`). Also `'clear-coat'`, `'unlit'`, `'hair'`, `'eye'` |

## Limits & Diagnostics

- **Linear color-space**: Numeric RGB is scene-linear (`srgbToLinear('#ff9238')` from `@forgeax/engine/types`); calibrate separately from exposure. `bakePbr` outputs **linear RGB** (polished metal `0.15–0.45`). Never mix `rgba8unorm-srgb` (albedo/emissive) with linear `rgba8unorm` (normal/ORM).
- **Cutout PBR & graphs**: Implement `fn fs_pbr_alpha(uv,h,n,ao,curv) -> GpuPbrAlphaOut` with valid RGB at `alpha == 0`; pair `alphaCoverageThreshold` (`0.38–0.45`) + `alphaToCoverageEnabled: true`. Multi-pass DAGs: `GpuTextures.createGraph(assets, recipe)` (`keepHeight: true`; `assets.update(set.generator, { values })`). Avoid WGSL reserved words (`macro`, `ref`, `type`, `match`, `mod`).
- **Box UVs, tinted covers & dark floors**: Non-uniform boxes stretch `[0,1]` UVs — use `triplanar`, `unwrapUvs({ mode:'box', scale })`, or `remapBoxFaceUvs`. Physical `transmission` Beer-Lambert shifts opposite-hue internal HDR emissives — use `shadingModel: 'clear-coat'` + alpha blend (`queue: 3000`) to preserve hue. Fade dark studio floors with `s.opacity` (`depthWriteEnabled: false`, `queue: 2990`) so grazing `F0=0.04` Fresnel doesn't flare at the rim.
- **Studio lighting, glass vessels & handles**: Use 3–4 lights (4:1–5:1 key:fill, `pcssHigh`), close-range `AmbientOcclusion` (`radius: 0.15–0.20`), and `darkFlagStrength: 0.65–0.75` in `bakeStudioEnvironment`. For liquid in glass, use an opaque/`subsurface` linear-RGB inner core + IBL + outer `transmission` — **never place short-range `PointLight`s cm from vessel bases** (`I/d^2` blows out bottoms). Parameterize `AssetHandle<'mesh'|'texture'|'material'>` with kind literals; release in `ctx.effect()`; no Phong/Toon or `toneMapped: false`.
