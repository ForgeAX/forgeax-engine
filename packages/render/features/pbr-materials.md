# PBR Materials & Surface Extensions

## Overview

Mental model: author a `MaterialAsset` via `Materials.*` (`@forgeax/engine/render`) inside a Pack or runtime `assets.create(...)`, bind handles to `MeshRenderer.materials`, and release caller handles in `ctx.effect` teardown.

| Need | Engine Route (`@forgeax/engine/render`) | Key Rule |
| --- | --- | --- |
| Standard PBR / clearcoat / glass / iridescence / anisotropy | `Materials.standard({ ... })` | Numeric RGB is scene-linear; `#rrggbb` auto-converts; `metallic`/`roughness` multiply texture B/G channels |
| Specialized shading model or inline WGSL + model | `Materials.surface({ shadingModel, ... })` | Supports `default-lit`, `unlit`, `clear-coat`, `two-sided-foliage`, `cloth`, `subsurface`, `thin-translucent`, `hair`, `eye` |
| Tileable PBR texture set (albedo + normal + ORM) | `GpuTextures.bakePbr(assets, ...)` + `GpuTextures.pbrBindings(set, ...)` | 100% GPU `rgba16float` height -> normal/AO/curv -> Toksvig co-mipmaps; `pbrBindings` sets `roughness: 1, metallic: 1` |
| Single RGBA cutout card or scalar mask | `GpuTextures.bake2D` / `GpuTextures.bakeScalar` | Pass `alphaCoverageThreshold: 0.38–0.45` on cutout cards for alpha-weighted coverage-preserving GPU mips |
| World-space weathering / continuous noise | Inline `surfaceWgsl` + `proc*` WGSL atoms | Zero texture memory; never mix stock `baseColor`/`roughness` on `Materials.standard({ surfaceWgsl })` |
| Crisp 2D signage, typography, vector icons | `OffscreenCanvas` -> `TextureAsset` (`rgba8unorm-srgb`) | Worker-safe (`document` is unavailable in Engine Worker) |
| Decals / post / light cookies / clouds | `Materials.decal` / `.postProcess` / `.lightFunction` / `.volume.cloud` | Domain factories (`unlit`, `lambert`, `matcap`, `normal` also available) |

## Minimal Usage

```ts
import { GpuTextures, Materials } from '@forgeax/engine/render';

// 1. Standard PBR + dual-scale clearcoat normals + HDR emission
const mat = assets.create(
  Materials.standard({
    baseColor: [0.18, 0.19, 0.21, 1],
    metallic: 0.0,
    roughness: 0.45,
    normalTexture: { texture: macroNormal, sampler: repeatSampler, coordinates: { transform: { scale: [1, 6] } } },
    clearcoat: 0.35,
    clearcoatRoughness: 0.14,
    clearcoatNormalTexture: {
      texture: detailNormal,
      sampler: repeatSampler,
      coordinates: { transform: { scale: [14, 84] } },
    },
    emissive: [1, 0.6, 0.2],
    emissiveIntensity: 3.5,
  }),
).unwrap();

// 2. Refractive crystal / solid glass (queue 3002, depth-writing, auto backdrop mips)
const crystal = assets.create(
  Materials.standard({
    baseColor: [0.96, 0.99, 1.0, 1],
    roughness: 0.04,
    transmission: 0.96,
    ior: 1.52,
    dispersion: 1.2,
    thickness: 0.6,
    attenuationColor: [0.35, 0.72, 0.82],
    attenuationDistance: 2.0,
  }),
).unwrap();

// 3. Thin-translucent glass pane (surfaceCoverage = geometric mask, default 1.0)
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

// 4. Runtime inline surfaceWgsl (declare inputs via parameters + values)
const weatheredStone = assets.create(
  Materials.surface({
    shadingModel: 'default-lit',
    parameters: [
      { name: 'mossTint', type: 'vec3', default: [0.16, 0.28, 0.1] },
      { name: 'mossStrength', type: 'f32', default: 0.45 },
    ],
    values: { mossTint: [0.18, 0.3, 0.11], mossStrength: 0.5 },
    surfaceWgsl: /* wgsl */ `
      fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
        var s = default_surface_data(input);
        let wp = surfaceAbsolutePositionWS(input);
        let mask = procUpwardLayerMask(wp, input.vertexNormalWS, 0.55, 4.0, 0.85) * material.mossStrength;
        s.baseColor = mix(vec3<f32>(0.24, 0.23, 0.21), material.mossTint, mask);
        s.roughness = mix(0.72, 0.88, mask);
        return s;
      }
    `,
  }),
).unwrap();

// 5. GPU procedural PBR texture set (replaces CPU Uint8Array pixel loops)
const brick = GpuTextures.bakePbr(assets, {
  size: 1024,
  slopeBlur: { intensity: 0.4, mode: 'min', noiseScale: 14, seed: 3 },
  normalStrength: 2.6,
  ao: { radius: 12, strength: 1.3 },
  curvature: { radius: 2, strength: 1.4 },
  params: { seed: 7, mortarGap: 0.06 },
  heightWgsl: /* wgsl */ `
    fn fs_height(uv: vec2<f32>) -> vec4<f32> {
      let t = procTileGrid(uv, vec2<f32>(4.0, 8.0), 0.5, vec2<f32>(params.mortarGap, params.mortarGap * 1.4), 0.08, params.seed);
      let g = procFbm2Tile(uv, vec2<f32>(16.0, 16.0), 4u, params.seed + 5.0);
      let h = mix(0.14 + g * 0.06, 0.52 + t.tilt * 0.16 + g * 0.14, t.mask);
      return vec4<f32>(h, t.mask, t.tileId, g);
    }
  `,
  colorizeWgsl: /* wgsl */ `
    fn fs_pbr(uv: vec2<f32>, h: vec4<f32>, n: vec3<f32>, ao: f32, curv: f32) -> GpuPbrOut {
      let clay = procGradient3(h.z * 0.7 + h.w * 0.3, vec3<f32>(0.24, 0.065, 0.04), vec3<f32>(0.38, 0.11, 0.065), vec3<f32>(0.50, 0.19, 0.10), 0.5);
      let wear = smoothstep(0.54, 0.78, curv) * h.y;
      let albedo = mix(vec3<f32>(0.42, 0.39, 0.34), mix(clay, clay * 1.3 + vec3<f32>(0.05), wear * 0.55), h.y);
      let rough = mix(0.92, clamp(0.76 - wear * 0.16, 0.45, 0.94), h.y);
      return GpuPbrOut(albedo, ao, rough, 0.0); // linear RGB -> hardware sRGB-encoded
    }
  `,
}).unwrap();
yield () => brick.dispose();

const brickMat = assets.create(
  Materials.standard({
    baseColor: [1, 1, 1, 1],
    ...GpuTextures.pbrBindings(brick, { sampler: repeatSampler, scale: [2, 2] }),
  }),
).unwrap();
```

For non-tileable 2D signage in Workers, rasterize with `new OffscreenCanvas(512, 512)`, extract `new Uint8Array(ctx2d.getImageData(0, 0, 512, 512).data.buffer)`, and pass to `assets.create({ kind: 'texture', format: 'rgba8unorm-srgb', colorSpace: 'srgb', mips: { kind: 'generate' }, shape: { viewDimension: '2d', extent: { width: 512, height: 512 } }, data: rgba })`.

## Parameters & Defaults

| Parameter | Default | Contract |
| --- | --- | --- |
| `baseColor` / `baseColorTexture` | `[1, 1, 1, 1]` | Linear RGBA (`#rrggbb`/`#rrggbbaa` auto-converts); texture must be `rgba8unorm-srgb` |
| `metallic` / `roughness` / `metallicRoughnessTexture` | `0` / `0.5` | glTF packing: **G = roughness, B = metallic** (`rgba8unorm` linear); scalars multiply channels (set both `1` when using texture) |
| `normalTexture` / `normalScale` | unset / `[1, 1]` | OpenGL tangent-space normal map (`rgba8unorm` linear) |
| `clearcoat` / `clearcoatRoughness` / `clearcoatNormalTexture` | `0` / `0` / unset | Secondary dielectric coat (`F0 = 0.04`) with independent UV `coordinates.transform.scale` |
| `emissive` / `emissiveIntensity` / `emissiveTexture` | `[0, 0, 0]` / `1` | Scene-linear HDR (`2.0–8.0` drives clear HDR Bloom) |
| `transmission` / `ior` / `thickness` / `attenuationColor` / `attenuationDistance` / `dispersion` | `0` / `1.5` / `0` / `[1, 1, 1]` / `Infinity` / `0` | Refracts `t_scene_backdrop` (queue `3002`, depth-writing, shadow-casting, auto backdrop mips, `baseColor * Beer-Lambert`, `KHR_materials_dispersion = 20 / Vd`: `0.33` crown glass, `0.67` lead crystal, `0.6–3.5` cut crystal/prisms). Transparent interiors (`queue: 3000`) refract cleanly; keep outer glass single-pass at default `queue: 3002` and use `queue: 3003` for post-glass overlays |
| `iridescence` / `iridescenceIor` / `iridescenceThicknessMinimum` / `iridescenceThicknessMaximum` | `0` / `1.3` / `100` / `400` | Belcour-Barla Airy thin-film interference (nm) on dielectrics & metals (direct + IBL); optional `iridescenceThicknessTexture` (G channel) |
| `anisotropyStrength` | `0` | Signed brushed anisotropy (negative swaps tangent/bitangent 90°); preserves stretched IBL under SSR |
| `planarReflection` | `false` | Opts into inline planar reflection compositing on built-in `Materials.standard` and inline `surfaceWgsl` |
| `triplanar` | unset (`{ space: 'world', scale: 1, sharpness: 4 }`) | World/object triplanar on all core & extended PBR slots incl. `clearcoatNormalTexture` (`bumpTexture`/`displacementTexture` -> `TRIPLANAR_UNSUPPORTED`) |
| `alphaMode` / `alphaCutoff` / `alphaHash` | `'preserve'` / unset / `false` | `alphaMode`: `'preserve' \| 'opaque' \| 'premultiplied'`. Use `alphaCutoff` (`[0, 1]`) for cutouts, `alphaHash: true` for stochastic coverage, or `renderState: { blend, depthWriteEnabled: false }` + transparent `queue` for blending (routes to Forward) |
| `renderState` / `twoSidedNormalFlip` | `{ cullMode: 'back' }` / `true` | No `doubleSided` key — use `renderState: { cullMode: 'none' }`. Set `twoSidedNormalFlip: false` on crossed foliage cards with transferred/bent normals (`transferLobeFieldNormals` / `transferRadialNormals` / `transferNormalsFromMesh`) |
| `staticSwitches` | unset | All Standard switches (`textures`, `normalMapping`, `clearcoat`, `sheen`, `anisotropy`, `iridescence`, `transmission`, `alphaClipping`, `alphaHash`, `triplanarProjection`, `objectSpaceNormal`, `directMultiscattering`, `environmentBrdfApprox`) work at runtime; pre-cooked `surfaceModule` needs `.pack.ts` |
| `Materials.surface({ shadingModel })` | `'default-lit'` | `'subsurface'`: `subsurfaceColor`, `subsurfaceOpacity` (**`0` = max translucency, `1` = opaque**, default **`0.35`**; no `subsurfaceRadius`). `'cloth'`: `clothWeight`, `sheenColor`. `'two-sided-foliage'`: `diffuseTransmission`. `'thin-translucent'`: `transmittanceColor`, `surfaceCoverage` (`1.0`), `coatingOpacity` (`0.0`). Also `'clear-coat'`, `'unlit'`, `'hair'`, `'eye'` |

## Limits & Diagnostics

- **Color-space & linear albedo**: Numeric RGB tuples are **scene-linear** (convert sRGB explicitly via `srgbToLinear('#ff9238')` or `srgbToLinear(hex, 1)` from `@forgeax/engine/types`). In `GpuTextures.bakePbr` `colorizeWgsl`, output **linear RGB** (polished steel/iron around `0.15–0.45`, not `0.65–0.95`). Mixing `rgba8unorm-srgb` (albedo/emissive) and linear `rgba8unorm` (normal/ORM) washes out or crushes contrast.
- **GPU procedural cutout & graphs**: For alpha-cutout PBR sets, implement `fn fs_pbr_alpha(uv, h, n, ao, curv) -> GpuPbrAlphaOut` (`GpuPbrAlphaOut(vec4<f32>(albedoRgb, alpha), ao, rough, metal)`) and compute valid RGB even where `alpha == 0.0`; pair `alphaCoverageThreshold` (`0.38–0.45`, matching `alphaCutoff`) with `alphaToCoverageEnabled: true` to prevent distance thinning or dark fringes. Use `GpuTextures.createGraph(assets, recipe)` for custom multi-pass DAGs (`forgeax::proc-slope-blur`, `proc-blur`, `proc-directional-warp`, `proc-height-to-normal`, `proc-height-to-ao`, `proc-normal-to-curvature`, `proc-toksvig-mip`), `keepHeight: true` for `set.height`, and `assets.update(set.generator, { values })` to re-bake live. Avoid WGSL reserved words (`macro`, `ref`, `type`, `match`, `mod`); see [Custom WGSL Surface & Material Shaders](../../shader/features/custom-surface-shaders.md) for the full `proc*` signature table and `surfaceSampleNormalWS`.
- **Stretched UVs on non-uniform boxes**: `createBoxGeometry`/`createRoundedBoxGeometry` map `[0, 1]` per face regardless of dimensions. Use `triplanar` for isotropic rock/concrete, or `projectBoxUvs(mesh, { scale, alignAxis: 'longest' })` (`@forgeax/engine/geometry`) in local space before rotation/merging for wood/masonry.
- **Clearcoat, subsurface & glass vessels**: Pair glossy coats (`clearcoatRoughness` `0.05–0.12`) over rougher bases (`0.2–0.5`). Keep wax/jade/amber `subsurfaceOpacity` in `0.15–0.45` (`0.85+` suppresses scattering). For liquid inside crystal vessels, author inner liquid as an **opaque** shaded/subsurface core and use short-range colored `PointLight`s at the base for transmitted tabletop caustics instead of flat emissive decals.
- **Handles & non-features**: Parameterize `AssetHandle<'mesh' | 'texture' | 'material'>` (`@forgeax/engine/types`) with kind literals, not payload types. Release runtime `assets.create(...)` handles in `ctx.effect()` teardown. No built-in Phong/Toon model (use `standard`/`unlit`/`lambert` or `surfaceWgsl`), and tonemapping lives on `Camera` (no `toneMapped: false`).
