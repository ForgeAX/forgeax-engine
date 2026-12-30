# Custom WGSL Surface & Material Shaders

## Overview

Two authoring routes inject `evaluate_surface(input: SurfaceInput) -> SurfaceData` into Standard PBR lighting, CSM shadows, reflections, and fog:

| Route | Entrypoint (`@forgeax/engine/render`) | Cook? | Key Rule |
| --- | --- | --- | --- |
| **Inline `surfaceWgsl`** | `Materials.standard({ surfaceWgsl, parameters?, values?, planarReflection? })` or `Materials.surface({ shadingModel, surfaceWgsl, ... })` | No | `SurfaceInput`, `SurfaceData`, `default_surface_data`, `material.<param>`, and referenced `proc*` bind automatically. Never mix stock `baseColor`/`roughness` on `Materials.standard({ surfaceWgsl })` |
| **Cooked `surfaceModule`** | `Materials.standard({ surfaceModule: '<ns>::<name>', parameters, values })` | `.pack.ts` | Declare `#define_import_path <ns>::<name>`, `#import forgeax_material::surface_v1` & `parameters`; load via `assets.load(guid, 'material')` |

## Minimal Usage

```ts
import { Materials } from '@forgeax/engine/render';

// Runtime inline WGSL + PBR textures + proc* world weathering
const mossyStone = Materials.surface({
  shadingModel: 'default-lit',
  parameters: [
    { name: 'albedoMap', type: 'texture' }, { name: 'normalMap', type: 'texture' },
    { name: 'ormMap', type: 'texture' }, { name: 'waterY', type: 'f32', default: 0 },
  ],
  values: { albedoMap: stone.albedo, normalMap: stone.normal, ormMap: stone.orm, waterY: 0.15 },
  surfaceWgsl: /* wgsl */ `
    fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
      var s = default_surface_data(input);
      let wp = surfaceAbsolutePositionWS(input); let uv = input.uv0 * 2.0;
      let col = textureSample(albedoMap, albedoMap_sampler, uv).rgb;
      let orm = textureSample(ormMap, ormMap_sampler, uv);
      let stoneN = surfaceSampleNormalWS(input, textureSample(normalMap, normalMap_sampler, uv).rgb, 1.0);
      let mv = procMacroVariation(wp, 0.35, 0.55);
      let moss = procUpwardLayerMask(wp, stoneN, 0.62, 5.0, 0.85);
      let wet = procWorldWetness(wp, material.waterY, 0.55, mix(col * mv.x, vec3<f32>(0.09, 0.17, 0.06), moss * 0.72), mix(clamp(orm.g + mv.y, 0.08, 0.98), 0.88, moss * 0.72));
      s.baseColor = wet.rgb; s.normalWS = normalize(mix(stoneN, input.vertexNormalWS, moss * 0.45));
      s.roughness = wet.a; s.occlusion = orm.r; s.metallic = orm.b;
      return s;
    }
  `,
});
// Cooked module: Materials.standard({ planarReflection: true, surfaceModule: 'game::wet_ground', parameters: [{ name: 'wetness', type: 'f32' }], values: { wetness: 0.82 } })
```

## Parameters & Defaults

| Helper / Contract | Rule |
| --- | --- |
| `default_surface_data(in) -> SurfaceData` | Initializes PBR & active shading-model fields from `u_mat` + vertex attributes |
| `surfaceAbsolutePositionWS(in) -> vec3<f32>` | [Absolute world position](../README.md#standard-surface-contract) (`positionWS` = render space; `positionOS` = local) |
| `surfaceSampleNormalWS(in, nRgb, str) -> vec3<f32>` | Derivative-free OpenGL tangent-space normal decoder (safe on Compute/Deferred/Forward/WebGL2/Ray-Hit) |
| `surfacePerturbNormal(nWS, posWS, h, str)` / `surfaceTriplanarWeights(n, sharp)` | Screen-space bump (raster) / UV-free normalized `pow(abs(n), sharp)` weights |
| `deform_vertex(in: SurfaceVertexInput) -> SurfaceVertex` | Optional vertex displacement across color/depth/shadow/motion (start from `surfaceVertex(in)`) |
| `surfaceInstanceCustomData(in, idx, def) -> f32` | Reads `Instances.customData` (also `*CustomData3`, `surfaceVertexInstanceCustomData`) |
| `parameters` (`bool\|f32\|i32\|u32\|vec2..4\|color\|texture*`) | Uniforms -> `material.<name>`; textures -> `<name>` + `<name>_sampler` |

### WGSL ABI (`forgeax_material::surface_v1`)

```wgsl
// SurfaceInput: positionOS/WS: vec3f, geometricNormalWS/vertexNormalWS: vec3f, tangentWS: vec4f, viewDirectionWS: vec3f,
//   uv0..uv7: vec2f, vertexColor: vec4f, frontFacing: bool, uvFootprint0/1: vec4f, objectToWorld: mat3x3f,
//   frameTime: f32, materialTextureMipBias: f32, instanceRandom: f32, instanceColor: vec3f, instanceCustomDataCount/Offset: u32
// SurfaceVertexInput: positionOS/normalOS: vec3f, uv0..uv7: vec2f, frameTime/instanceRandom: f32, instanceCustomDataCount/Offset: u32
// SurfaceData: baseColor/normalWS/emissive: vec3f, metallic/roughness/occlusion/opacity/alphaClipThreshold/reactive: f32
//   (conditional: thinSheet/subsurface/diffuseTransmission: vec4f, iris: vec4f, hairTangentWS: vec3f)
```

### Procedural WGSL Atoms (`forgeax_material::procedural_v1`)

Auto-injected when referenced in `surfaceWgsl` or `GpuTextures.bakePbr` (0 cost unused; `#import forgeax_material::procedural_v1` in cooked modules). Avoid reserved words (`macro`, `ref`, `type`, `match`, `mod`). `*Tile` functions take `uv` in `[0, 1]`.

```wgsl
// ProcVoronoi { f1, edge, cellId, cellUv: vec2f } | ProcTile { mask, edge, tileId, localUv: vec2f, random: vec3f, tilt }
fn procHash11(n: f32) -> f32; fn procHash21(p: vec2f) -> f32; fn procHash22(p: vec2f) -> vec2f; fn procHash23(p: vec2f) -> vec3f
fn procHash31(p: vec3f) -> f32; fn procHash33(p: vec3f) -> vec3f; fn procWrap2(c: vec2f, per: vec2f) -> vec2f
fn procQuintic2(t: vec2f) -> vec2f; fn procQuintic3(t: vec3f) -> vec3f; fn procGrad2(c: vec2f, seed: f32) -> vec2f
// Noise (octaves u32 1u..8u):
fn procNoise2Tile(uv: vec2f, per: vec2f, seed: f32) -> f32; fn procFbm2Tile(uv: vec2f, per: vec2f, oct: u32, seed: f32) -> f32; fn procRidged2Tile(uv: vec2f, per: vec2f, oct: u32, seed: f32) -> f32
fn procNoise3(p: vec3f) -> f32; fn procFbm3(p: vec3f, oct: u32) -> f32; fn procRidged3(p: vec3f, oct: u32) -> f32
// Patterns:
fn procVoronoi2Tile(uv: vec2f, per: vec2f, jit: f32, seed: f32) -> ProcVoronoi; fn procVoronoi3(p: vec3f, jit: f32) -> vec2f // (f1, f2-f1)
fn procTileGrid(uv: vec2f, cnt: vec2f, stag: f32, gap: vec2f, bev: f32, seed: f32) -> ProcTile; fn procHerringboneGrid(uv: vec2f, cnt: f32, gap: f32, bev: f32, seed: f32) -> ProcTile
fn procHexGrid(uv: vec2f, cnt: vec2f, gap: vec2f, bev: f32, seed: f32) -> ProcTile; fn procWoodGrain(uv: vec2f, rings: f32, warp: f32, seed: f32) -> f32; fn procWeave(uv: vec2f, cnt: vec2f, tight: f32) -> vec2f
// Shaping, palettes & weathering (+ surface_v1 normal decoder):
fn procWarpUv2(uv: vec2f, per: vec2f, str: f32, seed: f32) -> vec2f; fn procLevels(v: f32, inMin: f32, inMax: f32, gamma: f32) -> f32; fn procHeightBlend(hA: f32, hB: f32, mB: f32, c: f32) -> f32
fn procGradient3(t: f32, c0: vec3f, c1: vec3f, c2: vec3f, mid: f32) -> vec3f; fn procGradient4(t: f32, c0: vec3f, c1: vec3f, c2: vec3f, c3: vec3f, t1: f32, t2: f32) -> vec3f
fn procMacroVariation(wp: vec3f, scale: f32, str: f32) -> vec2f; fn procWorldWetness(wp: vec3f, waterY: f32, bandH: f32, col: vec3f, rough: f32) -> vec4f
fn procUpwardLayerMask(wp: vec3f, nWS: vec3f, thresh: f32, sharp: f32, nScale: f32) -> f32; fn surfaceSampleNormalWS(input: SurfaceInput, nRgb: vec3f, str: f32) -> vec3f
```

## Limits & Diagnostics

- **Offline check**: Run `pnpm exec forgeax project check --json` to validate static `surfaceWgsl` and `GpuTextures.bakePbr` snippets with Rust Naga before `dev look` (`SurfaceData` uses `occlusion`, not `ao`).
- **Cutouts & diffuse transmission**: On 4-group Deferred, set `alphaClip: true` without blending and UV0-only inputs (`s.opacity <= s.alphaClipThreshold` discards). Add `cullMode: 'none'` + `staticSwitches: { diffuseTransmission: true }`, `s.normalWS = input.geometricNormalWS`, `s.diffuseTransmission = vec4f(linearTint, mask)`.
- **Bindings, fog & fail-closed codes**: No raw sun/sky bindings (use `@forgeax/engine/water` for water); declare every texture (`texture_external` uses `textureSampleBaseClampToEdge`); blended shaders call `translucent_fog(view, worldPos, color, alpha)`. Unbaked variants fail closed (`shader-module-id-missing`, `shader-module-id-duplicate`, `shader-module-not-found`, `shader-module-namespace-reserved`, `material-reflection-binding-mismatch`, `material-specialization-not-cooked`, `material-specialization-stale-generation`).
