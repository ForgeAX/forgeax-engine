# Custom WGSL Surface & Material Shaders

## Overview

Two authoring routes inject custom WGSL `evaluate_surface(input: SurfaceInput) -> SurfaceData` into Standard PBR lighting, CSM shadows, planar reflections, SSR, and fog:

| Route | Entrypoint (`@forgeax/engine/render`) | Cook Required? | Key Rule |
| --- | --- | --- | --- |
| **Runtime inline `surfaceWgsl`** | `Materials.standard({ surfaceWgsl, parameters?, values?, planarReflection? })` or `Materials.surface({ shadingModel, surfaceWgsl, ... })` | No | `SurfaceInput`, `SurfaceData`, `default_surface_data(input)`, `material.<param>`, and referenced `proc*` atoms bind automatically. Do not mix stock `baseColor`/`roughness` on `Materials.standard({ surfaceWgsl })`; `Materials.surface` allows model-specific fields (`default-lit`, `clear-coat`, `two-sided-foliage`, `cloth`, `subsurface`, `subsurface-profile`, `preintegrated-skin`, `thin-translucent`, `hair`, `eye`) |
| **Pre-cooked `surfaceModule`** | `Materials.standard({ surfaceModule: '<ns>::<name>', parameters, values })` | Yes (`.pack.ts`) | Declare `#define_import_path <ns>::<name>`, `#import forgeax_material::surface_v1` & `parameters`, load by GUID (`assets.load(guid, 'material')`) |

## Minimal Usage

```ts
import { Materials } from '@forgeax/engine/render';

// 1. Runtime inline WGSL surface hook (Materials.standard — inputs via parameters/values only)
const heightSlopeBlend = Materials.standard({
  parameters: [{ name: 'blendHeight', type: 'f32', default: 2.0 }],
  values: { blendHeight: 2.5 },
  surfaceWgsl: /* wgsl */ `
    fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
      var s = default_surface_data(input);
      let slopeMask = smoothstep(0.45, 0.78, input.vertexNormalWS.y);
      let altitude = surfaceAbsolutePositionWS(input).y;
      let heightMask = smoothstep(material.blendHeight - 1.0, material.blendHeight + 1.5, altitude);
      let layer = slopeMask * heightMask;
      s.baseColor = mix(vec3<f32>(0.12, 0.12, 0.13), vec3<f32>(0.78, 0.8, 0.82), layer);
      s.roughness = mix(0.82, 0.45, layer);
      return s;
    }
  `,
});

// 2. Pair inline WGSL with a shading model via Materials.surface
const foliageMat = Materials.surface({
  shadingModel: 'two-sided-foliage',
  diffuseTransmission: 0.72,
  diffuseTransmissionColor: [0.3, 0.85, 0.18],
  surfaceWgsl: /* wgsl */ `
    fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
      var s = default_surface_data(input);
      s.baseColor = vec3<f32>(0.22, 0.48, 0.16);
      return s;
    }
  `,
});

// 3. World-space weathering layered over a GPU-baked texture set
const mossyStone = Materials.surface({
  shadingModel: 'default-lit',
  parameters: [
    { name: 'albedoMap', type: 'texture' },
    { name: 'normalMap', type: 'texture' },
    { name: 'ormMap', type: 'texture' },
    { name: 'waterY', type: 'f32', default: 0.0 },
  ],
  values: { albedoMap: stone.albedo, normalMap: stone.normal, ormMap: stone.orm, waterY: 0.15 },
  surfaceWgsl: /* wgsl */ `
    fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
      var s = default_surface_data(input);
      let wp = surfaceAbsolutePositionWS(input);
      let uv = input.uv0 * 2.0;
      let col = textureSample(albedoMap, albedoMap_sampler, uv).rgb;
      let nRgb = textureSample(normalMap, normalMap_sampler, uv).rgb;
      let orm = textureSample(ormMap, ormMap_sampler, uv);
      let stoneN = surfaceSampleNormalWS(input, nRgb, 1.0);
      let macroVar = procMacroVariation(wp, 0.35, 0.55);
      let moss = procUpwardLayerMask(wp, stoneN, 0.62, 5.0, 0.85);
      let baseCol = mix(col * macroVar.x, vec3<f32>(0.09, 0.17, 0.06), moss * 0.72);
      let baseRough = mix(clamp(orm.g + macroVar.y, 0.08, 0.98), 0.88, moss * 0.72);
      let wet = procWorldWetness(wp, material.waterY, 0.55, baseCol, baseRough);
      s.baseColor = wet.rgb;
      s.normalWS = normalize(mix(stoneN, input.vertexNormalWS, moss * 0.45));
      s.roughness = wet.a;
      s.occlusion = orm.r;
      s.metallic = orm.b;
      return s;
    }
  `,
});

// 4. Pre-cooked surfaceModule (WGSL file declares `#define_import_path game::wet_ground`)
const wetGround = Materials.standard({
  planarReflection: true,
  surfaceModule: 'game::wet_ground',
  parameters: [{ name: 'wetness', type: 'f32' }],
  values: { wetness: 0.82 },
});
```

## Parameters & Defaults

| Contract / Helper | Signature / Value | Rule |
| --- | --- | --- |
| `default_surface_data(input)` | `-> SurfaceData` | Initializes all PBR and active shading-model fields from `u_mat` + vertex attributes |
| `surfaceAbsolutePositionWS(input)` | `-> vec3<f32>` | [Absolute world position](../README.md#standard-surface-contract) for world-locked patterns (e.g. `floor(pos.xz / 128.0)`); use `input.positionWS` for render-space math and `input.positionOS` for local patterns |
| `surfaceSampleNormalWS(input, normalMapRgb, strength)` | `-> vec3<f32>` | Derivative-free OpenGL tangent-space normal decoder (safe in Compute visibility, Deferred, Forward, WebGL2, Ray-Hit; falls back cleanly without tangents) |
| `surfacePerturbNormal(normalWS, positionWS, height, strength)` | `-> vec3<f32>` | Screen-space height-gradient bump normal (world units at `strength = 1`; routes deferred to raster GBuffer; compute/ray-hit return normalized input) |
| `surfaceTriplanarWeights(normal, sharpness)` | `-> vec3<f32>` | Normalized `pow(abs(normal), sharpness)` UV-free blend weights |
| `deform_vertex(input: SurfaceVertexInput) -> SurfaceVertex` | optional hook | Displaces `positionOS`/`normalOS`/`uv0..uv7` in color, depth, shadow, and motion passes (start from `surfaceVertex(input)`; optional `deform_vertex_previous(input) -> vec3<f32>`) |
| `surfaceInstanceCustomData(input, index, defaultValue)` | `-> f32` | Reads `Instances.customData` (also `surfaceInstanceCustomData3` and `surfaceVertexInstanceCustomData`) |
| `parameters` / `values` | `f32`, `vec2`, `vec3`, `vec4`, `texture` | Uniforms exposed as `material.<name>`; textures as `<name>` + `<name>_sampler` |
| `SurfaceData.normalWS` / `input.frameTime` | unit world vector / seconds | Perturbs lighting, SSR, and planar reflections; `frameTime` drives animation |

### WGSL `SurfaceInput`, `SurfaceVertexInput` & `SurfaceData` ABI (`forgeax_material::surface_v1`)

```wgsl
struct SurfaceInput {
  positionOS: vec3<f32>, positionWS: vec3<f32>,
  geometricNormalWS: vec3<f32>, vertexNormalWS: vec3<f32>, tangentWS: vec4<f32>,
  viewDirectionWS: vec3<f32>, uv0..uv7: vec2<f32>, vertexColor: vec4<f32>,
  frontFacing: bool, uvFootprint0: vec4<f32>, uvFootprint1: vec4<f32>,
  objectToWorld: mat3x3<f32>, frameTime: f32, materialTextureMipBias: f32,
  instanceRandom: f32, instanceColor: vec3<f32>,
  instanceCustomDataCount: u32, instanceCustomDataOffset: u32,
};
struct SurfaceVertexInput {
  positionOS: vec3<f32>, normalOS: vec3<f32>, uv0..uv7: vec2<f32>,
  frameTime: f32, instanceRandom: f32,
  instanceCustomDataCount: u32, instanceCustomDataOffset: u32,
};
struct SurfaceData {
  baseColor: vec3<f32>, normalWS: vec3<f32>, metallic: f32, roughness: f32,
  emissive: vec3<f32>, occlusion: f32, opacity: f32, alphaClipThreshold: f32, reactive: f32,
  // Conditional: thinSheet / subsurface / diffuseTransmission: vec4<f32>, iris: vec4f, hairTangentWS: vec3f
};
```

### Built-in Procedural WGSL Atoms (`forgeax_material::procedural_v1`)

Auto-injected when referenced in `surfaceWgsl` or `GpuTextures.bakePbr` (zero cost when unused; `#import forgeax_material::procedural_v1` in cooked modules). Avoid WGSL reserved words (`macro`, `ref`, `type`, `match`, `mod`). `*Tile` functions multiply `uv * period` internally — keep `uv` in `[0, 1]`.

```wgsl
// Structs: ProcVoronoi { f1, edge, cellId, cellUv: vec2<f32> }
//          ProcTile    { mask, edge, tileId, localUv: vec2<f32>, random: vec3<f32>, tilt }
// Hashes, wrapping & interpolation:
fn procHash11(n: f32) -> f32
fn procHash21(p: vec2<f32>) -> f32
fn procHash22(p: vec2<f32>) -> vec2<f32>
fn procHash23(p: vec2<f32>) -> vec3<f32>
fn procHash31(p: vec3<f32>) -> f32
fn procHash33(p: vec3<f32>) -> vec3<f32>
fn procWrap2(cell: vec2<f32>, period: vec2<f32>) -> vec2<f32>
fn procQuintic2(t: vec2<f32>) -> vec2<f32>
fn procQuintic3(t: vec3<f32>) -> vec3<f32>
fn procGrad2(cell: vec2<f32>, seed: f32) -> vec2<f32>
// Periodic 2D & continuous 3D noise (octaves: u32 clamped 1u..8u):
fn procNoise2Tile(uv: vec2<f32>, period: vec2<f32>, seed: f32) -> f32
fn procFbm2Tile(uv: vec2<f32>, basePeriod: vec2<f32>, octaves: u32, seed: f32) -> f32
fn procRidged2Tile(uv: vec2<f32>, basePeriod: vec2<f32>, octaves: u32, seed: f32) -> f32
fn procNoise3(p: vec3<f32>) -> f32
fn procFbm3(p: vec3<f32>, octaves: u32) -> f32
fn procRidged3(p: vec3<f32>, octaves: u32) -> f32
// Voronoi, structural grids & organic patterns:
fn procVoronoi2Tile(uv: vec2<f32>, period: vec2<f32>, jitter: f32, seed: f32) -> ProcVoronoi
fn procVoronoi3(p: vec3<f32>, jitter: f32) -> vec2<f32> // (f1, f2 - f1)
fn procTileGrid(uv: vec2<f32>, count: vec2<f32>, stagger: f32, gap: vec2<f32>, bevel: f32, seed: f32) -> ProcTile
fn procHerringboneGrid(uv: vec2<f32>, count: f32, gap: f32, bevel: f32, seed: f32) -> ProcTile // count snapped to 4*k >= 4
fn procHexGrid(uv: vec2<f32>, count: vec2<f32>, gap: vec2<f32>, bevel: f32, seed: f32) -> ProcTile
fn procWoodGrain(uv: vec2<f32>, rings: f32, warp: f32, seed: f32) -> f32
fn procWeave(uv: vec2<f32>, count: vec2<f32>, tightness: f32) -> vec2<f32> // (height, strand: 0=weft, 1=warp)
// Warp, shaping & palettes:
fn procWarpUv2(uv: vec2<f32>, period: vec2<f32>, strength: f32, seed: f32) -> vec2<f32>
fn procLevels(v: f32, inMin: f32, inMax: f32, gamma: f32) -> f32
fn procHeightBlend(hA: f32, hB: f32, maskB: f32, contrast: f32) -> f32
fn procGradient3(t: f32, c0: vec3<f32>, c1: vec3<f32>, c2: vec3<f32>, mid: f32) -> vec3<f32>
fn procGradient4(t: f32, c0: vec3<f32>, c1: vec3<f32>, c2: vec3<f32>, c3: vec3<f32>, t1: f32, t2: f32) -> vec3<f32>
// World-space weathering & tangent-space normal decoder (surface_v1):
fn procMacroVariation(worldPos: vec3<f32>, scale: f32, strength: f32) -> vec2<f32> // (albedoMul, roughDelta)
fn procWorldWetness(worldPos: vec3<f32>, waterY: f32, bandHeight: f32, baseColor: vec3<f32>, roughness: f32) -> vec4<f32> // (rgb, rough)
fn procUpwardLayerMask(worldPos: vec3<f32>, normalWS: vec3<f32>, threshold: f32, sharpness: f32, noiseScale: f32) -> f32
fn surfaceSampleNormalWS(input: SurfaceInput, normalMapRgb: vec3<f32>, strength: f32) -> vec3<f32>
```

## Limits & Diagnostics

- **Rigid cutouts & compact diffuse transmission**: On the four-group deferred path, set `alphaClip: true` without blending, sample color + opacity with UV0-only inputs (`s.opacity <= s.alphaClipThreshold` discards; nonpositive threshold uses material cutoff; write straight RGB in `s.baseColor`; UV1–UV7 or skinned/deformed/alpha-hashed/forward-only/`finish_surface` stay on ordinary paths). Add `renderState: { cullMode: 'none' }` + `staticSwitches: { diffuseTransmission: true }`, set `s.normalWS = input.geometricNormalWS`, and write `s.diffuseTransmission = vec4<f32>(linearTint, mask.r)` (packed as 8-bit sqrt-RGB + fraction in `[0, 1]`).
- **Bindings & fog**: Custom `evaluate_surface` does not receive raw sun/sky bindings (use `model: 'single-layer-medium'` for standalone water-like refraction). Declare every texture/video parameter explicitly (`texture_external` uses `textureSampleBaseClampToEdge`, top-left `uv.y = 0`); blended custom materials apply `translucent_fog(view, worldPos, color, alpha)` from `forgeax_view::fog`.
- **Fail-closed cooking & recovery codes**: Unbaked dynamic variants fail early rather than falling back silently. Handle `shader-module-id-missing`, `shader-module-id-duplicate`, `shader-module-not-found`, `shader-module-namespace-reserved`, `material-reflection-binding-mismatch`, `material-specialization-not-cooked`, and `material-specialization-stale-generation` at the source/cook boundary.
