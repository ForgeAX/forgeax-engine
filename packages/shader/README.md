# `@forgeax/engine-shader`

Embedded WGSL PBR/atmosphere/reflection/shadow/post-processing shaders, `forgeax_material::surface_v1` extension hooks, and shared kernel-SRP shading contracts.

## Feature Documentation

- [Custom WGSL Surface & Material Shaders](features/custom-surface-shaders.md) (`rendering.shaders`)
- [Cluster emission and shadow reuse](../render/features/cluster-lod.md#flat-selection-and-shadow-reuse) (`rendering.cluster-lod`)
- [PBR Materials & Surface Extensions](../render/features/pbr-materials.md) (`rendering.materials`)
- Consumer guide: [Shader Skill](features/custom-surface-shaders.md)

## Package Responsibility

- Owns built-in WGSL libraries (`default-standard-pbr.wgsl`, `planar-reflection.wgsl`, `hzb-ssr-ssao-wgsl.ts`, atmosphere/fog/Lumen/VSM/water shaders) and shared DFG LUT data.
- Ensures rigid, skinned, instanced, forward, and deferred paths share one lighting and environment-compositing implementation.

## Optional cluster raster comparison

Call `classifyClusterRasterBounds(tables)` on the decoded [static cluster tables](../pack/README.md#static-raster-bounds) before uploading bounds or allocating comparison resources. A missing table, a size mismatch or a table over the storage budget keeps the existing selected and fallback hardware draws. `available` only confirms the table size. The view, device and compiled shader still determine whether the comparison can use compute.

## Volumetric fog composition

The fog composite runs before upscaling. Frustum padding, projected bounds and scissor restoration use the graph’s aligned HDR scene extent, falling back to the current frame dimensions for an unscaled target. The resolved fog texture has its own extent for reconstruction tap spacing. Fullscreen UVs span the scene attachment independently of the scissor.

Each authored medium reserves its own packed visibility layers. The scene depth setting requests four shadow samples per RGBA8 layer, rounded up to at least two layers per owner and bounded by 256 total layers. Three media at depth 32 use 24 layers, or 47.46 MiB at 960 × 540. The graph tracks the configured count and grid extents. Each frame compacts the visible media in authoring order and dispatches only their layers. A box crossing a frustum plane leaves the other boxes’ depth stride and the optical history signature intact.

Integration sorts ray entry and exit distances, skips gaps and samples only the media covering each interval. Opaque depth clips the last step without redistributing earlier samples. The farthest contributing endpoint supplies the temporal reprojection distance.

## Temporal super resolution

TSR analysis uses the aligned scene extent. Separate translucency is composed at that extent because reconstruction derives its sampling grid from the bound color texture. The raster path keeps rejection and flicker error at output size to match the history attachments in those passes. The history scale applies to color and stability, while half output is relative to the display.

The compute path without coverage or secondary reactivity stores dilated motion and depth and the moiré history at the aligned input extent. The shading guide stays at output size to preserve its filtered sampling grid. When the input size changes, TSR reads the last submitted textures at their previous extent while it writes a new pair for each history. A failed submission discards the new pairs.

`inspectHistoryBudget().transientGraphBytes` sums the requested temporary texture descriptors before graph aliasing, including optional half output and resolve. Use device counters to measure residency and DRAM traffic.

## MaterialAsset and shader route

- Authoring shorthands and custom `surfaceModule` materials compile through `@forgeax/engine-shader-compiler` into validated WGSL variants with explicit bind-group layouts and zero silent shader fallbacks.

## Standard surface contract

- Custom `surfaceModule` hooks import `SurfaceInput` / `SurfaceData` from `forgeax_material::surface_v1` and `material` from `forgeax_material::parameters`, returning linear albedo, world normal, metallic, roughness, emissive, and AO.

## Fragment color output

- All scene shaders write linear HDR radiance prior to post-processing; tone mapping, bloom, and sRGB display encoding belong strictly to the camera post-processing stack.

## Geometric optical interface

- Planar reflections (`samplePlanarReflection`), SSR, reflection probes, and transmission/refraction evaluate in consistent right-handed world space with Unreal Engine 5.9 precedence (`Planar > SSR > Probe > Skylight IBL`).

## Mobile Forward

With a fixed sub-native scene size and spatial FXAA, grading and FXAA use the scene extent. The display pass upsamples and dithers before native UI composition. Temporal reconstruction, lens flare and direct output keep their own routes.

Standard material `staticSwitches.specularAa` defaults to enabled on smooth surfaces. Select `false` only when normal variation needs no filtering. `staticSwitches.mobileBrdf` opts into approximate joint visibility and a fitted single-scatter environment response. Explicit BRDF or direct DFG LUTs retain their original evaluation. Only the fit can use half precision, and only when the active device enables it. Both switches participate in the material program key.

`atmosphere.diffuseIrradiance` defaults to `'sh'`, using L2 spherical harmonics coefficients from the submitted physical sky once they match its current revision. Choosing `'cube'`, pending reads, and non-compute backends use the cosine-hemisphere irradiance mip of the GGX-prefiltered sky cubemap. A supplied sky polynomial takes precedence. The fitted BRDF uses the constant and linear bands.

An explicit `forwardDirectionalShadowReceiver` of `'screen'` allows eligible skinned receivers. A directional mask can reuse the regular material and lighting bindings. Dedicated projected channels, a supplied 2D prefilter or a custom receiver retain their separate contract. Missing coverage keeps direct shadow evaluation. The automatic policy remains conservative for skinned scenes.

## Mobile aerial perspective

The mobile rendering profile defaults to fast aerial perspective on Low, Medium and High. Its camera volume has 32 × 32 × 4 texels with 1, 2, 3 and 4 integration samples along successive slices. The RGB mode applies independent channel transmittance in two draws. Fast mode stores the average transmittance in alpha and composites in one draw. Explicit mode and sample settings take priority. The desktop fast volume retains 16 slices.

The packed path places the volume at the end of its integer table. The producer publishes the depth above the view flag byte. Both the 3D and packed receivers use the same quadratic distribution, near fade and trilinear interpolation. Atmospheric lighting of exponential height fog is independent of AP precision. Check RGB and fast in the same view, especially around the horizon, at the AP start and on transparent surfaces.

## LOD coverage ABI

- Alpha-hash and LOD cross-fade coverage share a deterministic screen-space dither/coverage ABI across opaque prepass, shadow, and base passes.

## GPU-driven PBR / Shadow / Skin navigation

- Rigid, skinned, and deferred shader entry points consume the same packed camera, light cluster, CSM shadow, and environment uniform layouts.

## Verification

- `pnpm --filter @forgeax/engine-shader test`

See [Standard material inputs](features/custom-surface-shaders.md#standard-material-inputs),
[Forward lighting and shadow selection](features/custom-surface-shaders.md#forward-lighting-and-shadow-selection)
and [opaque shader selection](features/custom-surface-shaders.md#opaque-shader-selection-and-pass-ownership)
for material instance reuse, pipeline specialization and the packed surface layout.
