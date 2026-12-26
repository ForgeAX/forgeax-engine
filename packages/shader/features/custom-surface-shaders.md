# Custom WGSL Surface & Material Shaders

## Overview

Two authoring paths inject custom WGSL `evaluate_surface(input: SurfaceInput) -> SurfaceData` into Standard PBR lighting, CSM shadows, planar reflections, SSR, and fog:

1. **Runtime inline `surfaceWgsl`**: pass WGSL directly to `Materials.standard({ surfaceWgsl, parameters?, values?, planarReflection? })` (mutually exclusive with built-in Standard convenience fields like `baseColor` or `roughness` — declare inputs via `parameters`/`values`) or `Materials.surface({ shadingModel, surfaceWgsl, ... })` (supports `'default-lit'`, `'clear-coat'`, `'two-sided-foliage'`, `'cloth'`, `'subsurface'`, `'subsurface-profile'`, `'preintegrated-skin'`, `'thin-translucent'`, `'hair'`, and `'eye'`, allowing model-specific fields alongside `surfaceWgsl`). Compiles directly at runtime with `SurfaceInput`, `SurfaceData`, `default_surface_data(input)`, and `material.<param>` bound automatically—no `.pack.ts` cook required.
2. **Pre-cooked `surfaceModule`**: give WGSL source a package-owned `#define_import_path`, import engine modules (`forgeax_material::surface_v1`, `forgeax_material::parameters`), declare matching `parameters`/`values` on the root `MaterialAsset`, cook through the Pack build pipeline, and load by GUID (`assets.load(guid, 'material')`).

## Minimal Usage

```ts
import { Materials } from '@forgeax/engine/render';

// 1. Runtime inline WGSL surface hook (no .pack.ts cook required;
//    do not mix with default Standard fields like baseColor/roughness on Materials.standard)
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

// 1b. Pair inline WGSL with a specialized shading model via Materials.surface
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

// 2. Pre-cooked surfaceModule (resolved from Pack build artifacts)
const wetGround = Materials.standard({
  planarReflection: true,
  surfaceModule: 'game::wet_ground',
  parameters: [{ name: 'wetness', type: 'f32' }],
  values: { wetness: 0.82 },
});
```

For pre-cooked `surfaceModule` files (e.g. `assets/wet-ground.wgsl`), declare `#define_import_path game::wet_ground`, import `SurfaceInput` / `SurfaceData` from `forgeax_material::surface_v1` and `material` from `forgeax_material::parameters`, and return populated `SurfaceData`.

## Parameters & Defaults

| Contract | Rule | Intuition |
|:--|:--|:--|
| `surfaceWgsl` | Inline WGSL defining `evaluate_surface(input: SurfaceInput) -> SurfaceData` (and optional `deform_vertex` / `deform_vertex_previous`) | Compiles directly at runtime on `Materials.standard` and `Materials.surface` (including `planarReflection: true`, `two-sided-foliage`, `clear-coat`, `cloth`, `subsurface`, and multi-pass `thin-translucent`) |
| `default_surface_data(input)` | Built-in `SurfaceData` initializer | Seeds `baseColor`, `normalWS`, `metallic`, `roughness`, `emissive`, `occlusion`, `opacity`, `alphaClipThreshold`, and active shading-model fields from `u_mat` + vertex attributes |
| `surfaceAbsolutePositionWS(input)` | [Absolute world position](../README.md#standard-surface-contract) as `vec3<f32>` | Standard raster surfaces can anchor patterns with `floor(surfaceAbsolutePositionWS(input).xz / 128.0)`. Keep `input.positionWS` for render-space calculations and `input.positionOS` for mesh-local patterns. |
| `surfaceTriplanarWeights(normal, sharpness)` | Built-in `vec3<f32>` blend weights | Normalized `pow(abs(normal), sharpness)` weights for UV-free 3D triplanar shading across steep faces |
| `surfacePerturbNormal(normalWS, positionWS, height, strength)` | Built-in screen-space bump normal helper | Fragment derivatives of height relative to `positionWS` give a surface gradient. `strength` multiplies that gradient before normal normalization. At unit strength the height scale is in world units. For `height = A sin(k x)` along a planar world axis the continuous slope is `A k cos(k x)`. Constant offsets cancel. Compute and ray-hit stages return the normalized input normal |
| `deform_vertex(input: SurfaceVertexInput) -> SurfaceVertex` | Optional vertex displacement hook | Displaces `positionOS`, `normalOS`, and `uv0..uv7` in color, depth, shadow, and motion-vector passes; start from `surfaceVertex(input)`. Optional `deform_vertex_previous(input) -> vec3<f32>` supplies prior-frame object-space position |
| `surfaceInstanceCustomData(input, index, defaultValue)` | Per-instance custom float reader | Reads `Instances.customData` float at `index` (also `surfaceInstanceCustomData3` for `vec3<f32>` and `surfaceVertexInstanceCustomData` in `deform_vertex`) |
| `surfaceModule` | `#define_import_path <ns>::<name>` | Registers pre-cooked WGSL module resolved by the Pack/shader compiler |
| `parameters` / `values` | Typed uniform fields (`f32`, `vec2`, `vec3`, `vec4`, textures) | Exposed as `material.<name>` in WGSL |
| `SurfaceData.normalWS` | World-space unit vector | Perturbs lighting, SSR, and planar reflection distortion |
| `input.frameTime` | Seconds | Drives procedural ripples, scrolling, and animated shaders |

### WGSL `SurfaceInput`, `SurfaceVertexInput` & `SurfaceData` ABI (`forgeax_material::surface_v1`)

```wgsl
struct SurfaceInput {
  positionOS : vec3<f32>,
  positionWS : vec3<f32>,
  geometricNormalWS : vec3<f32>,
  vertexNormalWS : vec3<f32>,
  tangentWS : vec4<f32>,
  viewDirectionWS : vec3<f32>,
  uv0..uv7 : vec2<f32>,
  vertexColor : vec4<f32>,
  frontFacing : bool,
  uvFootprint0 : vec4<f32>,
  uvFootprint1 : vec4<f32>,
  objectToWorld : mat3x3<f32>,
  frameTime : f32,
  materialTextureMipBias : f32,
  instanceRandom : f32,              // [0, 1) per-instance hash (0.0 non-instanced)
  instanceColor : vec3<f32>,         // linear RGB from Instances.colors (default vec3(1.0))
  instanceCustomDataCount : u32,
  instanceCustomDataOffset : u32,
};

struct SurfaceVertexInput {
  positionOS : vec3<f32>,
  normalOS : vec3<f32>,
  uv0..uv7 : vec2<f32>,
  frameTime : f32,
  instanceRandom : f32,
  instanceCustomDataCount : u32,
  instanceCustomDataOffset : u32,
};

struct SurfaceData {
  baseColor : vec3<f32>,
  normalWS : vec3<f32>,
  metallic : f32,
  roughness : f32,
  emissive : vec3<f32>,
  occlusion : f32,
  opacity : f32,
  alphaClipThreshold : f32,
  reactive : f32,
  // Conditional fields:
  // thinSheet : vec4<f32> (thin-translucent), subsurface : vec4<f32> (subsurface),
  // iris : vec4f (eye), hairTangentWS : vec3f (hair)
  // diffuseTransmission : vec4<f32> (opt-in rigid double-sided cutout)
};
```

## Limits & Diagnostics

### Rigid cutouts

For a rigid, depth-writing `Materials.standard` surface on the four-group
deferred path, set `alphaClip: true` and omit blending. In `evaluate_surface`,
use one sample for color and opacity. For example, a mesh can encode a
constant array layer per triangle in the alpha byte of its vertex color.

```wgsl
let layer = i32(round(input.vertexColor.a * 255.0));
let texel = textureSample(layers, layers_sampler, input.uv0, layer);
s.baseColor = texel.rgb * input.vertexColor.rgb * input.instanceColor;
s.opacity = texel.a;
s.alphaClipThreshold = 0.5;
```

The G-buffer, camera depth prepass and CSM use the same surface. Opacity at or below the threshold is discarded. A nonpositive threshold uses the material cutoff.
Surviving samples write opaque HDR alpha as in forward. Supply straight RGB in `s.baseColor`, even with premultiplied textures.
Depth passes evaluate only coverage. Use UV0, positions, vertex colors or instance data independent of camera direction and shading normals. Surfaces that read UV1 through UV7 stay on the ordinary material path. Rigid cutout coverage and its diffuse transmission extension require UV0-only sampling.
Raster derivatives follow each projection, so camera and shadow mip levels can differ. The temporal G-buffer clips velocity with color.
The separate opaque velocity pass excludes masked draws. Skinned, deformed, alpha-hashed, forward-only and `finish_surface` programs retain their depth behavior.

**Diffuse transmission** is available on the compact deferred raster path. Add `renderState: { cullMode: 'none' }` and `staticSwitches: { diffuseTransmission: true }` to the rigid Standard cutout above.
Start with `default_surface_data(input)`. Use `s.normalWS = input.geometricNormalWS;` for a view-facing normal and `s.diffuseTransmission = vec4<f32>(linearTint, mask.r);` for the linear RGB tint and diffuse fraction.
The compact custom word stores square-root RGB and the fraction at 8 bits each, clamped to [0, 1]. Reuse existing samples without extra texture slots or attachments.
The fraction reduces front diffuse and controls back diffuse on nonmetallic surfaces. Zero (default) preserves ordinary shading. Opacity and cutoff alone control coverage and solid shadows.
Use custom parameter names. The scalar layer, specialized shading models, full deferred and forward lighting keep their existing behavior.

### Other constraints

- Custom `evaluate_surface` modules do not receive raw sun/sky bindings directly; for standalone water-like refraction use `model: 'single-layer-medium'`. Calling `surfacePerturbNormal` uses screen-space derivatives and automatically routes deferred shading through the raster GBuffer pass instead of compute visibility shading.
- Unbaked dynamic material variants fail early with explicit diagnostics rather than silently falling back.
- Declare every texture/video parameter binding explicitly in the material contract (`texture_external` uses `textureSampleBaseClampToEdge` with top-left `uv.y = 0`); blended custom materials apply `translucent_fog(view, worldPos, color, alpha)` from `forgeax_view::fog`.
- Recovery codes: branch on `shader-module-id-missing`, `shader-module-id-duplicate`, `shader-module-not-found`, `shader-module-namespace-reserved`, `material-reflection-binding-mismatch`, `material-specialization-not-cooked`, and `material-specialization-stale-generation` and fix the source/cook boundary before draw.
