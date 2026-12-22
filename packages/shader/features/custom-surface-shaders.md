# Custom WGSL Surface & Material Shaders

## Overview

Two authoring paths inject custom WGSL `evaluate_surface(input: SurfaceInput) -> SurfaceData` into Standard PBR lighting, CSM shadows, planar reflections, SSR, and fog:

1. **Runtime inline `surfaceWgsl`**: pass WGSL directly to `Materials.standard({ surfaceWgsl, parameters, values, planarReflection })` or `Materials.surface({ shadingModel, surfaceWgsl, ... })` (including multi-pass `thin-translucent`). Compiles directly at runtime with `SurfaceInput`, `SurfaceData`, `default_surface_data(input)`, and `material.<param>` bound automatically—no `.pack.ts` cook required.
2. **Pre-cooked `surfaceModule`**: give WGSL source a package-owned `#define_import_path`, import engine modules (`forgeax_material::surface_v1`, `forgeax_material::parameters`), declare matching `parameters`/`values` on the root `MaterialAsset`, cook through the Pack build pipeline, and load by GUID (`assets.load(guid, 'material')`).

## Minimal Usage

```ts
import { Materials } from '@forgeax/engine/render';

// 1. Runtime inline WGSL surface hook (no .pack.ts cook required)
const heightSlopeBlend = Materials.standard({
  parameters: [{ name: 'blendHeight', type: 'f32', default: 2.0 }],
  values: { blendHeight: 2.5 },
  surfaceWgsl: /* wgsl */ `
    fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
      var s = default_surface_data(input);
      let slopeMask = smoothstep(0.45, 0.78, input.vertexNormalWS.y);
      let heightMask = smoothstep(material.blendHeight - 1.0, material.blendHeight + 1.5, input.positionWS.y);
      let layer = slopeMask * heightMask;
      s.baseColor = mix(vec3<f32>(0.12, 0.12, 0.13), vec3<f32>(0.78, 0.8, 0.82), layer);
      s.roughness = mix(0.82, 0.45, layer);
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
| `surfaceTriplanarWeights(normal, sharpness)` | Built-in `vec3<f32>` blend weights | Normalized `pow(abs(normal), sharpness)` weights for UV-free 3D triplanar shading across steep faces |
| `surfacePerturbNormal(normalWS, positionWS, height, strength)` | Built-in screen-space bump normal helper | Mikkelsen / UE `PerturbNormalHQ` tangent-projected normal perturbation from any scalar height field (`dpdx`/`dpdy` in fragment passes; returns normalized `normalWS` in compute/ray-hit) |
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
  // Conditional fields enabled by shadingModel:
  // thinSheet : vec4<f32> (thin-translucent), subsurface : vec4<f32> (subsurface),
  // iris : vec4f (eye), hairTangentWS : vec3f (hair)
};
```

## Limits & Diagnostics

- Custom `evaluate_surface` modules do not receive raw sun/sky bindings directly; for standalone water-like refraction use `model: 'single-layer-medium'`. Calling `surfacePerturbNormal` uses screen-space derivatives and automatically routes deferred shading through the raster GBuffer pass instead of compute visibility shading.
- Unbaked dynamic material variants fail early with explicit diagnostics rather than silently falling back.
- Declare every texture/video parameter binding explicitly in the material contract (`texture_external` uses `textureSampleBaseClampToEdge` with top-left `uv.y = 0`); blended custom materials apply `translucent_fog(view, worldPos, color, alpha)` from `forgeax_view::fog`.
- Recovery codes: branch on `shader-module-id-missing`, `shader-module-id-duplicate`, `shader-module-not-found`, `shader-module-namespace-reserved`, `material-reflection-binding-mismatch`, `material-specialization-not-cooked`, and `material-specialization-stale-generation` and fix the source/cook boundary before draw.

### Standard material inputs

The shared material and view writers own bounds on stored values, including
fog, aerial units, mip bias, occlusion weight, specular color and IOR.
Keep bounds on sampled products, normalized vectors and computed denominators
at the consumer. A nonnegative HDR component can exceed one.

The Standard parent selects one common opaque recipe when the texture layout,
coverage and output flags prove it safe. Other flag combinations share the
general program. The common path keeps scene and compact alpha semantics
separate. Direct-light work depends on a nonempty light list and a nonzero
object channel mask. Sky lighting and emission remain independent. See the
[forward input checks](../src/__tests__/forward-surface-inputs.unit.test.ts).

## Forward lighting and shadow selection

A material describes its surface. The Forward pass owns light selection,
directional filtering and inline SSR. Standard, layered materials and authored
surfaces using engine lighting carry the same typed Forward body to registration.
The linker emits the WGSL declaration and the draw's specialization flag
together. A change of lights can reuse the same material and shader source.
Reload and recovery link the original body against the current device.
Self-contained WGSL, unlit programs and separate screen passes keep their
own interfaces. Transparent draws never supply the opaque pass constant.

The standard Forward pass selects a light family and a directional receiver
together at pipeline creation. The six-bit key reserves 48, 49, 50 and 52
for the mobile 3×3 receiver with inline screen-space reflections available.
When no history slot exists and deferred SSR is not enabled, keys 56, 57,
58 and 60 preserve the same light families and omit the inline trace.
A camera cut only invalidates history. It does not select a new key.
If the binding owner also confirms both local captures are absent and both
view planar IDs are zero, keys 63, 62, 61 and 59 omit the planar and probe
lookups respectively for those four families. Environment lighting stays
active. Publishing either resource restores the full capture path. Unknown
bindings and older keys retain their meanings. The raw and uniform paths use four rows of four explicit
depth loads. Screen projection already provides a non-filtering sampler for
four gathers. All three use fractional border weights and a soft depth test.
The seam policy can still request a second cascade. For raw receivers the
view uploader derives the inverse transition from the active first cascade
and the width of a single layer. The filter selects the meaning of
`shadow_pcss_params.x` (inverse transition for mobile 3×3, angular tangent
for PCSS). Cached shadow projections follow the same packing path.

The built-in scene-indexed Standard opaque layout uses the inactive volume
parameters at floats 68–71 for dielectric F0 (RGB) and F90. Metallic and
base color still mix per pixel. The ordinary 1.5 IOR and unit specular
weight give F0 of 0.04. Raw IOR and tint remain available to the GBuffer
and layered layouts. The uniform fallback keeps its specular weight quantization and stores
the corresponding dielectric reflectance in physical3.w. Direct lights share
one energy term outside the loops and skip the Fresnel bias fit unless a
custom lookup is selected. Indirect paths share the base lobe fit
after shadow and light traversal to avoid carrying both components across it.
Clearcoat retains its own fit. The probe replaces sky irradiance once, including with an environment
cube and an explicit additive hemisphere.

An opaque surface omits translucency GI and its SSR overrides. Ordinary SSR,
AO, geometric normal spread, custom F0 overrides and iridescence remain part
of their owning material paths.

Forward Standard evaluates the dielectric response once per active environment
path. The environment supplies reflection and multiple scattering. The combined
environment and hemisphere irradiance supplies the diffuse term. A custom
indirect-lighting hook receives both components after this evaluation. A
diffuse-only sky without a reflection source needs just the diffuse response.

## Opaque shader selection and pass ownership

The shading model, active layers and static features determine the shader
variant. Depth bias changes raster state and reuses the same shader selection.
A declared layer stays active when its animated weight reaches zero. The
built-in standard-only opaque variant is available on opted-in backends.

The built-in opaque Uniform path uses the same material eligibility check.
A plain Standard draw omits the extra physical terms from direct and indirect
lighting. Declaring an extra layer retains the physical shader even at zero
weight. The primary directional light's shadow filter belongs to the view.
Opted-in scene draws specialize it at pipeline creation. Uniform draws select
a program on the same parent for one comparison, five taps or either PCSS
budget. Bias, cascade selection and shadow visibility remain dynamic.

Standard Forward evaluates the primary directional light first, then any
additional directionals. Only local lights (point, spot and area) use the
per-cell grid or the flat local span. Each path calls the material's direct
lighting evaluation with the prepared light direction and radiance. The
five-slot and extended shading models share the scene traversal. Uniform
opaque and weighted transparency share the uniform traversal.

The first positive-intensity directional that casts shadows leads the
directional list. Otherwise the first directional leads. The shadow atlas,
channel masks and light modifiers retain their source indices. The direct
uniform table reserves rows for directionals within its 32-light capacity,
then admits locals with their channel and shadow metadata. Local light
limits apply even if the camera has no culling grid.

Scene draws emit the directional evaluation once, with the primary at the
front of the span. Opted-in opaque pipelines specialize from the view's
admitted spans. They omit the local path when empty, or stop after the first
directional if no additional directionals exist. Only a sole directional in
the original list allows direct row-zero access. Uniform opaque programs omit
the local loop if the view has no local lights. An unknown light list retains local support. No variant per
light count, intensity or texture identity is needed. The separate screen
shadow receiver layout only binds the light tree and keeps its tree walk.

On the built-in five-slot Standard Forward path, each renderer resolves a
shared runtime parent from the declared texture roles before selecting a
program. The parent owns the binding layout and creates variants on demand.
Two Base Color instances can use different images and roughness values while
sharing the same parent and program for the same draw context. Skinning,
pass features and raster state can select different variants of that parent.
Each instance retains its own parameter buffer, resource keys and bindings.
A missing image uses the slot fallback until the binding is ready. The
authored `Materials.standard()` asset stays flat. It carries no parent ID.

The resolved normal source selects a lazy variant on this parent. Three.js
requests face normals for an explicit `flatShading` material or a triangle
mesh without a normal attribute. The four-group and uniform paths use the
same basis. Smooth programs normalize the interpolated normal and honor
mirrored winding. Flat programs reconstruct the raster-facing normal from
position derivatives and omit specular normal broadening. Both modes retain
authored normal and bump maps. Extended Standard programs carry this choice
in the material program key across their raster passes.

MeshBuilder repairs unusable normals on surfaced vertices at build time.
If a smooth normal still collapses after deformation or interpolation, its
guard uses world +Y before the face sign. It cannot recover the triangle's
orientation. Use explicit flat shading when face normals are intended.
Programs shared across normal modes retain the material flag and the
geometric fallback, including visibility compute and mixed pass overrides.

For built-in Standard Forward draws, the renderer derives texture reads from
the material's resolved slots. Adding or removing a map, or changing its use
from a tangent normal to a height field or from occlusion to alpha, selects a
matching program on demand. Replacing an image in the same slot reuses the
program. No author switch is needed. The shader omits unused samples and
their dependent work, including height differences and normal decoding.
Other consumers such as anisotropy can still require UV derivatives.

The uniform path also omits unused core texture bindings. The shared
four-group scene layout keeps its binding contract. A pass that overrides
the program for a mixed queue, such as order-independent transparency, can
still use a general shader. Custom Surface programs retain their own contracts.

In a Deferred frame, each opaque surface has one color shading path. A
compatible writer stores the surface in the GBuffer for deferred lighting.
The current ForgeAX Standard GBuffer lacks an encoding for clear coat
weight and roughness. The Deferred renderer therefore shades those surfaces
directly into the existing color and depth attachments after lighting.
`needsForwardInDeferred` describes this pass assignment for the current
encoding. The Forward renderer shades those surfaces in its opaque pass.
Auxiliary passes such as shadow casting and depth prepasses can share a queue. The
GBuffer exclusions and forward draws use the same queue partition, so each
surface contributes once. Transparent surfaces have separate pass rules.
