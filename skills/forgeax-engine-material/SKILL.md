---
name: forgeax-engine-material
description: ForgeAX MaterialAsset authoring and visibility route. Use when creating, loading, or debugging materials, textures, lighting response, or material readiness.
---

# forgeax-engine-material

[Simplified Chinese](SKILL.zh-CN.md)

## Quick start: author, cook, load

Author a `MaterialAsset` via `Materials.*` (`@forgeax/engine/render`) inside a Pack, load by GUID (`await assets.load(materialGuid, 'material')`), bind to `MeshRenderer.materials`, and release the caller reference in plugin `ctx.effect` teardown. See [`material-assets.ts`](../../packages/engine/examples/material-assets.ts).

For built-in assets from `@forgeax/engine/content`:
- Default checker Standard material: `EngineContent.materials.default`.
- Volumetric cloud material & presets: `EngineContent.clouds` (see [`forgeax-engine-render-pipeline`](../forgeax-engine-render-pipeline/SKILL.md#volumetric-clouds)).
- Water material family & presets: `WaterContent.materials` (`@forgeax/engine/water/content`, see [`forgeax-engine-water`](../forgeax-engine-water/SKILL.md)).

## Material domain factories

| Consumer | Factory (`@forgeax/engine/render`) | Notes |
|:--|:--|:--|
| PBR mesh | `Materials.standard({ ... })` / `Materials.surface({ shadingModel, ... })` | Linear RGB numeric tuples (`Materials.srgb(...)` / `color.linearRgb(...)` for sRGB hex) |
| Unlit / Matcap / Normal / Lambert | `Materials.unlit(...)`, `Materials.matcap(...)`, `Materials.normal(...)`, `Materials.lambert(...)` | Light-independent or stylized surfaces |
| Projected decal | `Materials.decal({ baseColor, baseColorTexture, normalTexture, roughnessTexture, ... })` | Consumed by `ProjectedDecal` |
| Volumetric cloud | `Materials.volume.cloud({ model, parameters })` & `Materials.volume.cloudInstance({ material, parameters, overrides })` | Consumed by `VolumetricCloudLayer` |
| Fullscreen post-process | `Materials.postProcess({ module, reads: ['color', 'depth'] })` | Assigned in order to `Camera.postEffects` |
| Light function | `Materials.lightFunction({ module, parameters, values })` | Modulates direct lights |

## Standard PBR slots and texture coordinates

- Texture values use `{ texture: guid, sampler: guid, coordinates?: { set: 0 | 1, transform: { offset: [u, v], scale: [su, sv], rotation: rad } } }`.
- Color spaces: `baseColorTexture` and `emissiveTexture` use `'srgb'`; `normalTexture`, `metallicRoughnessTexture` (G = roughness, B = metallic), `occlusionTexture` (R), and scalar/weight masks use `'linear'`.
- Alpha & blending: `alphaMode: 'opaque' | 'mask' | 'blend'`, `alphaCutoff` (for `'mask'`), `doubleSided: boolean`, `blendMode` (`'normal'` / `'additive'` / `'premultiplied'`).
- Points and Lines: `Points` consumes vertex colors (`RGB`/`RGBA`) and `Points` component size/shape; `Lines` rejects vertex colors.

## Shading models and optional physical features

Select native shading models via `Materials.surface({ shadingModel, ... })`:
- `default-lit`: Standard PBR (metallic/roughness, IOR, specular, emissive).
- `unlit`: Emissive/albedo output unaffected by scene lighting.
- `clear-coat`: `clearcoat`, `clearcoatRoughness`.
- `two-sided-foliage`: Two-sided leaf backlighting via `diffuseTransmission` + tint/mask.
- `cloth`: Directional fuzz via `clothWeight`, `sheenColor`, `sheenRoughness`.
- `subsurface`: Opaque wax/jade backlighting via `subsurfaceColor`, `subsurfaceOpacity`.
- `thin-translucent`: Single-sheet tinted glass via `transmittanceColor`, `surfaceCoverage`, `coatingOpacity`.
- `hair`: Hair cards (`alphaCutoff`, `roughness`, `backlit`, root-to-tip tangents or U).
- `eye`: Corneal refraction (`baseColorTexture`, `irisRegion: [centerU, centerV, radius]`, `irisDepth`).
- Low-level Standard extensions: enable `clearcoat`, `sheen`, `anisotropy` (`anisotropyStrength`, `anisotropyRotation`, linear `anisotropyTexture`), `iridescence`, `transmission` (`transmission`, `thickness`, `attenuationDistance`, `attenuationColor`), or `diffuseTransmission` through `staticSwitches: { <feature>: true }`.
- **Custom WGSL Surface modules**: pass `surfaceModule` on `Materials.surface` / `Materials.standard`. Optional `deform_vertex` runs in color and shadow-caster passes; optional `finish_surface` is forward-only and requires `forwardOnly: true` on opaque custom surfaces.

## Lighting, shadows, and visibility boundaries

- **Light units**: `DirectionalLight.intensity` is lux; `PointLight.intensity` and `SpotLight.intensity` are candela (`I / d^2`, squared range window `clamp(1 - (d / range)^4, 0, 1)^2`); `color` is linear RGB. Camera `exposure` applies after lighting in the tone/output stage.
- **Shadow bias**: Directional/Spot `depthBias` is a normalized light-depth offset (default `0.00001`), not world meters. Generated Standard/Unlit casters preserve authored culling (`back` by default).
- **Visibility**: Entity visibility is a render/scene boundary (`RenderVisibility` / `ShadowParticipation`), not a material field.
- **Color writes & overlays**: Coplanar decals/overlays use `Materials.decal` or explicit polygon/depth-bias ordering rather than z-fighting meshes.
- **Three.js facade note**: `@forgeax/engine/three` is a compatibility facade; custom `Material.onBeforeCompile` hooks fail with `three-migration-required` — author custom surfaces as cooked native `MaterialAsset` / WGSL modules instead.

## Recovery checklist

1. **White/flat textured mesh**: verify texture/sampler slot values hold resolved asset GUIDs (cooked) and `colorSpace` matches texture format (`rgba8unorm-srgb` vs `rgba8unorm`).
2. **Black surface**: confirm the scene has a `DirectionalLight` and/or `Skylight` (or `Atmosphere`), and check `metallic` / `baseColor` linear values.
3. **Missing shadows**: confirm `DirectionalLight.castShadow: true`, entity `ShadowParticipation.cast !== false`, and custom materials include a `ShadowCaster` pass.
4. **Cook or load failure**: read `.code`, `.detail`, and `.hint` (or `forgeax asset inspect <guid> --json`), fix the source/producer, and recook. For opaque GPU shading discrepancies, capture a frame via [`forgeax-engine-rhi-debug`](../forgeax-engine-rhi-debug/SKILL.md).
