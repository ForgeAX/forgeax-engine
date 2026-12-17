---
name: forgeax-engine-shader
description: ForgeAX WGSL composition, reflection, and cooked shader contracts. Use when authoring or debugging custom shaders, parameter schemas, bindings, or shader readiness.
---

# forgeax-engine-shader

[Simplified Chinese](SKILL.zh-CN.md)

## Route

The recovery route is structured error inspection followed by source or cook
repair before the first draw. Per-slot `coordinates` stay on the material
texture value.

1. Give the WGSL source a package-owned `#define_import_path`.
2. Import engine modules such as `forgeax_view::common` and
   `forgeax_pbr::brdf`.
3. Declare the same fields in the root `MaterialAsset` `parameters`, optional
   `parent`, and `values`; use `passes[].program.module` for the module identity.
4. Run build composition, reflection, and material cook.
5. Load the `MaterialAsset` by GUID (`configurePackIndex`, `assets.load(guid, 'material')`, `assets.read(handle)` for detached inspection) and inspect structured readiness errors before the first draw. See the compiled example in [`material-assets.ts`](../../packages/engine/examples/material-assets.ts).

## Shader primitives and draw parameters

- **Optical primitives**: import pure geometric refraction/caustic helpers from `forgeax_optics::interface` ([Shader contract](../../packages/shader/README.md#geometric-optical-interface)).
- **Per-draw numeric vectors**: use `MeshDrawParameters` from `@forgeax/engine/render` for draw-varying float vectors in a custom direct mesh shader ([Render contract](../../packages/render/README.md#direct-mesh-draw-parameters)).
- **Textured single-layer medium / Water surfaces**: declare textures in material parameters and sample generated symbols; see [`forgeax-engine-water`](../forgeax-engine-water/SKILL.md) and [`packages/water/README.md`](../../packages/water/README.md#material-family).
- **TAA/TSR texture sampling**: custom Standard Surface modules that sample textures directly should pass `SurfaceInput.materialTextureMipBias` to `sampleSurfaceTexture` or `textureSampleBias`.

## External (video) textures

A parameter `{ name: 'videoTexture', type: 'texture_external' }` reflects to a
WGSL `texture_external` binding plus its `videoTexture_sampler`, and derives an
`externalTexture` layout entry. Import both from
`forgeax_material::parameters` and sample with
`textureSampleBaseClampToEdge(videoTexture, videoTexture_sampler, uv)` (no
mips, no `textureSample`). The same slot accepts a zero-copy video
frame, a copied frame when `caps.externalTexture` is false, or an imported
`GPUTexture`, so one shader serves every backend. The frame keeps source
orientation: `uv.y = 0` is the image top (no flip).

## Blended custom materials and fog

A custom WGSL material drawn with a blend state imports
`forgeax_view::fog::{translucent_fog}` and returns
`translucent_fog(view, worldPos, color, alpha)` as its final color, applying it once
per writer. The renderer picks straight, premultiplied or additive composition from
the blend state and binds the unfogged View for opaque draws, so the same program
serves both. Clip-space producers reconstruct `worldPos` with `ndc_world`.

## Coordinate inputs

Custom Standard Surface coverage uses the root's existing static choices:
`alphaClipping` selects the Surface output threshold and `alphaHash` opts into
hash coverage. `Materials.standard` defaults both off for a custom Surface;
`alphaClip` publishes `alphaClipping`, not a pass tag. JSON roots use the same
switches. Do not infer custom coverage from stock parameter names or the legacy
`alphaMask` receipt: that pair describes stock inputs, not entry side effects.
Preserve authored discard and independent LOD/view/local clipping, and verify
the cooked direct and scene-index programs before claiming an opaque entry.
Builtin Unlit and skinned Standard select camera clipping independently from
material-local planes. Unlit color/depth use the explicit alpha-mask lane;
its temporal coverage remains exact. Alpha helpers return a rejection value,
and fragment entry points own the discard; do not extend the nested-discard
allowlist to admit a new helper.

The built-in and custom paths use named texture values. `coordinates.set`
selects the vertex coordinate input and `coordinates.transform` applies offset,
scale, and rotation. Do not add a global material coordinate selector; it
cannot represent glTF materials whose slots use different inputs.

## Built-in tone mapping

The built-in `forgeax::tonemap` module is a fullscreen output shader, not a
MaterialAsset shader. Its public mode IDs are exported as
`TONEMAP_SHADER_MODE` from `@forgeax/engine/shader`; Camera constants in
`@forgeax/engine/render` consume that typed binding contract.

The named curves are `linear`, `reinhard`, `cineon`, `aces-filmic`, `agx`, and
`neutral`, matching Three r184. `reinhard-extended` is the separate ForgeAX
luminance-domain curve; `ue-filmic` is Unreal's default Filmic curve and
settings. Every active mode receives linear HDR color and
exposure, writes linear LDR color, and relies on the display attachment for the
final encoded output. The WGSL formulas live in
[`src/tonemap.wgsl`](../../packages/shader/src/tonemap.wgsl); do not copy them
into a material, app, or another shader module.

To validate a change, compile the shader through the normal build composition
path and compare the resulting final capture against the Three r184 analytic
oracle. A source-name match without formula and output-domain parity is not a
passing result.

## GPU-driven scene-index materials

Use the [LOD coverage ABI](../../packages/shader/README.md#lod-coverage-abi)
when composing scene-index vertex entries. Import `sceneInstances` from
`forgeax_view::common` for Skin palette addressing and read
`sceneInstances[visible.x].customDataStart`. LOD selection stays with the GPU
cull; the material only applies its published coverage.

> [!IMPORTANT]
> Migration: a cooked scene-index material must not read `Mesh` rows or treat
> `visible.x` as a per-batch index. Resolve transforms, temporal flags and
> probe identity with `sceneIndexDraw(visible.x)` from
> `forgeax_view::common`, and pass `bitcast<f32>(visible.w)` to
> `applyLodCoverage`.

Scene-index Morph uses the common module's position, normal and tangent accessors
before world transformation or skinning. Its compact target records and channel
mask come from the Render producer; do not assume position-only target strides.
Canonical tangent deltas have four components; imported glTF deltas have zero W
and preserve handedness. Never read the four-component stream with an XYZ stride.

## Contract and reflection

The compiler derives uniform layout, sampler/texture bindings, and injection
slots from the MaterialAsset parameter contract. WGSL reflection must match the
derived layout. A mismatch is a build or cook failure and must be repaired at
the source boundary.

Native selected-entry `effects` accompany binding reads. Missing legacy effects
are unknown; never infer an effect-free entry from parameter names, source text
or another entry in the module. Preserve depth/sample-mask/storage effects and
pipeline alpha-to-coverage when considering a position-only prepass. Contradictory
native facts for identical source require producer repair.

## Recovery

| Code | Recovery |
|:--|:--|
| `shader-module-id-missing` | Add a compiler-native module identifier |
| `shader-module-id-duplicate` | Keep one source for the module id |
| `shader-module-not-found` | Add the module to the build source catalog |
| `shader-module-namespace-reserved` | Choose a user-owned namespace |
| `material-reflection-binding-mismatch` | Align WGSL bindings with the root contract and re-cook |
| `material-specialization-not-cooked` | Run the cook path for the requested selection |
| `material-specialization-stale-generation` | Re-cook after dependent source changes settle |

For every failure, switch on `error.code` and read `error.detail` and
`error.hint`. A demo failure routes to the engine or cook boundary; it is not
fixed by changing the demo's material data. This is the recovery route.

## Routing

`forgeaxShader()` publishes built-in templates and the runtime prepares selected programs. See the [shader plugin contract](../../packages/vite-plugin-shader/README.md). After changing shader profiles, restart or reload the dev server before visual checks; for an observed shader mismatch, inspect the captured pipeline via [`forgeax-engine-rhi-debug`](../forgeax-engine-rhi-debug/SKILL.md).

- Material shape: [`forgeax-engine-material`](../forgeax-engine-material/SKILL.md)
- Asset catalog and pack roots: [`forgeax-engine-assets`](../forgeax-engine-assets/SKILL.md)
- Shader package: [`packages/shader/README.md`](../../packages/shader/README.md)

## Runtime source ownership

`MaterialShaderProgram` owns immutable CPU facts and a `sourceReference`; `.source`
borrows complete WGSL from its immutable source owner. Runtime raw strings remain
whole: never rebuild a fragment pool while receiving a library or material.
Build-produced manifest references and their integrity checks remain supported.
Registry lookup indexes the same program,
without a separate facts cache. Managed module factories preserve this source owner
so prewarm/runtime hits do not expand or hash it again. Full descriptor/state equality
and device-local native completion still govern pipeline reuse.

Registry `sourceLimits` bounds new dynamic source bytes and registration/schema/module
alias slots, including failed schema retention. Fixed startup/background source inputs
are a closed constructor snapshot under finite input safety, not a runtime static flag.
Fork/adoption preserve used allowance; rejected admission leaves previous artifacts
usable. Use `sourceInspection()` and the [Shader README](../../packages/shader/README.md)
for the actual ownership and defaults; source quotas are not GPU/VRAM capacities.

## Cooked material CPU preparation

Cooked programs enter ShaderRegistry through `installMaterialArtifactBytes` with
verified byte digests, schemas and ABI/read metadata. Inspect availability with
`materialArtifactDeclaration` or `materialShaderIdentifiers`; an ordinary
`materialArtifact` / `findMaterialArtifact` lookup prepares that selected WGSL.
Keep Worker publication and device recovery on declaration/adoption paths so they
do not decode every variant. Source-dependent validation still runs before a
prepared program is returned. Artifact loading/decompression and GPU compilation
retain their existing timing; this route adds no runtime compiler.

## Three surface expression recipes

For original r187 Standard/Basic NodeMaterial expressions, use the explicit
`cookThreeSurface` build entry and `bindThreeSurface` player binding described in
[Three's owning contract](../../packages/three/README.md#cooked-surface-expressions).
Keep admission and lowering on the same private typed DAG; use native
cook/reflection for layout and publication. Preserve ordinary material fast
paths and the owning contract's explicit rebind boundary. Reject inputs outside
the documented subset with a typed source path; qualify stage consumers
independently. Do not invoke NodeMaterial.build, NodeBuilder, GLSL translation
or the compiler from the player.
An existing ordinary map slot may bind a completed native 2D target alongside
independent expression roots. Cook the slot membership and await the target write;
this does not admit render-target TextureNodes or framebuffer-dependent graphs.
