# `@forgeax/engine-render`

ECS render components, `Materials` authoring factories, `ActiveCamera` routing, `RenderFeature` extensibility, and `KernelRenderHost` orchestration for ForgeAX Engine's linear HDR WebGPU/WebGL2 pipeline.

## Feature Documentation

Start with the owning per-feature docs (registered in [schemas/engine-features.json](../../schemas/engine-features.json)):

- [Standard Render Pipeline & Cameras](features/standard-pipeline.md) (`rendering.pipeline`)
- [Cluster LOD and streamed geometry](features/cluster-lod.md) (`rendering.cluster-lod`)
- [Direct Lights & Cascaded Shadows](features/cascaded-shadows.md) (`rendering.lighting.shadows`)
- [Physical Atmosphere & Skylight IBL](features/atmosphere-sky.md) (`rendering.lighting.atmosphere`)
- [Volumetric Clouds](features/volumetric-clouds.md) (`rendering.lighting.volumetric-clouds`)
- [Height Fog & Volumetric Fog](features/fog-and-volumetric-fog.md) (`rendering.lighting.fog`)
- [Planar Reflections](features/planar-reflection.md) (`rendering.reflections.planar`)
- [Screen-Space Reflections (SSR)](features/screen-space-reflection.md) (`rendering.reflections.ssr`)
- [Reflection Probes & Cube Cameras](features/reflection-probes.md) (`rendering.reflections.probes`)
- [PBR Materials & Surface Extensions](features/pbr-materials.md) (`rendering.materials`)
- [Post-Processing, AA & Tone Mapping](features/post-processing.md) (`rendering.post-processing`)
- Consumer skills: [Render Pipeline Skill](features/standard-pipeline.md) · [Material Skill](features/pbr-materials.md)

## Package Responsibility

- Owns public ECS rendering components (`Camera`, `MeshFilter`, `MeshRenderer`, `DirectionalLight`, `PointLight`, `SpotLight`, `Atmosphere`, `Skylight`, `SkyboxBackground`, `Fog`, `VolumetricFog`, `VolumetricCloudLayer`, `PlanarReflection`, `ScreenSpaceReflection`, `ReflectionProbe`, `AmbientOcclusion`, `Instances`), `Materials` factories, and `KernelRenderHost`.
- Unused features add zero startup or per-frame GPU passes; all scene lighting runs in linear HDR with Reverse-Z depth.

## Spot shadows in linked fog

Set both `SpotLight.castShadow` and `SpotLight.castVolumetricShadow` to true to reuse the spot's surface shadow in a medium that selects it through `VolumetricFog.light` or the paired `spotLight` field. The volumetric flag defaults to false. It does not request another shadow map. An unavailable layer leaves the selected spot unshadowed. A paired point light remains independent. Automatically collected local lights do not use this selected-light path.

## Pipeline & Extensibility Contracts

The ECS asset bridge copies one current record per synchronous read from the built-in registry. Material reads preserve the admitted shader projection and resolve texture handles separately. These consumer-owned copies do not reserve a fixed snapshot of the dependency tree. Registry storage and fixed snapshots still share the configured byte limit. Custom snapshot providers keep their own read and disposal semantics.

### RenderFeature: the producer seam

- Custom passes plug into the ordered frame graph via `RenderFeature` / `createFullscreenRenderFeature` without replacing unrelated pipeline optimizations or diagnostics.

### RenderFeature: the producer seam (first-read index)

- A `RenderFeature` declares `identity`, optional `extract(ctx)` source snapshot, and GPU graph pass registration; submission/completion feedback hooks advance feature history only after accepted GPU submission.

### Render publication

- Scene sync consumes replicated ECS worlds (`WorldReplica`) and published asset versions once per admitted frame, preserving single authority between simulation and render threads.

### Multi-camera viewports and composition

- Multiple cameras compose deterministically through `CameraView` viewports/clear policies or `setActiveCamera(world, entity, viewEntity?)`, where `entity` supplies pose/projection and `viewEntity` supplies companion effects.

### Querying the composed region

- Composed screen/region queries read explicit frame outputs and return structured readiness/bounds results rather than assuming synchronous readback.

### Visible-surface observation

- Supports bounded visible-surface and material draw observation for completed frames without adding per-frame overhead when disabled.

### Renderer-wide graph allocation inspection

- Exposes bounded transient target and graph resource diagnostics for memory/allocation regression audits.

### Direct mesh draw parameters

- Per-entity draw parameters (tint, lighting channels, custom uniforms) attach via typed draw-parameter components without mutating shared material assets.

### World-owned instances and CPU bounds

- `Instances` owns per-instance transforms and conservative world bounds inside ECS storage so frustum culling and instanced drawing stay allocation-free.
- Single-camera `KernelRenderHost.renderWorld` accepts `cullInstanceDepth: true` to test ordinary instance bounds against the current camera before uploading depth and velocity pairs. The default is off. Compaction retains source order and submitted history for hidden members. It costs one CPU pass and up to 128 extra CPU bytes per participating member. Missing bounds, custom velocity shaders and multi-view batches keep the full stream. Cluster selection, shadow casters and ray tracing keep their own visibility.

- Experimental `occludeStaticInstanceDepth: true` requires `cullInstanceDepth: true`, Deferred and an active `clusterLod.twoPassOcclusion` view. It partitions eligible rigid opaque streams against prior depth and retests deferred members against current early depth before velocity. Moving streams, unavailable history, unsupported materials, streams above 4096 visible rows and draws outside the 4 MiB scratch budget keep the regular path. The option defaults to off. Measure both depth phases and the effect on cluster recovery.

### Skin palettes

- GPU skinning reads published joint-matrix palettes via scene/skin contracts; `@forgeax/engine-render` has no direct dependency on `@forgeax/engine-animation`.

### GPU-driven PBR / Shadow / Skin navigation

- Rigid, skinned, instanced, forward, and deferred passes share one Standard PBR, CSM shadow, and environment lighting implementation.

### Paired physics admission

- Render-side terrain/water/SDF geometry shares authoritative bounds and height contracts with physics consumers.

## Lighting, Reflections & Shadows Contracts

### Directional light shafts

- `DirectionalLight` configures pre-TAA radial scattering occlusion (`lightShaftOcclusion`) for Atmosphere/Fog/VolumetricFog and pre-TAA additive bloom (`lightShaftBloom`, up to four lights, UE 5.9 `after-transparent` order) without private temporal history; inspect active state via `renderer.inspect().lightShafts`.

### Atmosphere and aerial perspective

- Physical Rayleigh/Mie sky scattering couples to the primary shadow-casting `DirectionalLight` and feeds `Skylight` IBL automatically when no `equirect` override is set; see [Atmosphere feature doc](features/atmosphere-sky.md).

### Direct light multiscattering quality

- Energy-conserving multiscattering DFG compensation preserves bright metallic reflectance across high roughness values.

### Surface direct-light channels

- Lighting channel bitmasks scope direct lights to matching receivers without duplicating passes.

### Point and spot shadow authoring & view inspection

- Point and spot shadow maps pack into managed shadow atlases with per-light bias and RHI inspection support; see [Shadows feature doc](features/cascaded-shadows.md).

### Capsule character shadows

- Analytical capsule shadow occluders provide soft grounded contact shadows beneath skinned characters.

### Planar reflection capture

- Mirrors the active/observed camera view matrix (`inv(ctx.camera.view)`) across the authored plane (matching UE 5.9 `PlanarReflectionRendering.cpp`), recaptures on camera cuts, and takes precedence over SSR and IBL; see [Planar Reflections feature doc](features/planar-reflection.md).

### SSR admission and bounded inspection

- Hi-Z screen-space reflection tracing runs for opaque glossy surfaces within `maxRoughness` and attenuates by `(1 - planar.a)` when planar coverage is active; see [SSR feature doc](features/screen-space-reflection.md).

### Dynamic reflection probes

- Local `ReflectionProbe` cubemaps (with optional `boxProjection`) and `CubeCamera` captures fill disoccluded specular lighting ahead of global `Skylight`; see [Probes feature doc](features/reflection-probes.md).

## Materials & Surface Contracts

### MaterialAsset render contract

- Consumes canonical `MaterialAsset` payloads compiled by `@forgeax/engine-shader-compiler`; unbaked dynamic variants fail admission explicitly; see [Materials feature doc](features/pbr-materials.md).

### Independent standard scalar maps

- Metallic, roughness, occlusion, and physical extension maps support independent UV transforms and channel packing.

### Alpha hash

- Stochastic alpha-hash coverage enables order-independent cutout transparency compatible with TAA and shadow prepasses.

### Projected decals

- On supported Standard Forward views, `ProjectedDecal` projects onto prepass depth. Ordinary and Cluster LOD receivers using built-in opaque PBR sample the resulting color, normal and roughness before direct lighting. When enabled, the separate Forward GBuffer samples the same atlas for built-in receivers, so indirect lighting uses the projected material. Custom GBuffer writers keep their own material response.
- With HWRT directional shadows, the same trace and filter supply the visibility channel of the 2×2 screen atlas. Projection alone needs no depth pyramid. Disabling the last decal removes the automatic atlas request. Other screen effects can still request their own resources.
- Budget the atlas against the internal scene extent. Both doubled dimensions must fit the device texture limit. A 3840×2160 internal view uses a 7680×4320 atlas. Its RGBA16F storage plus the three projection channels totals 48 bytes per internal pixel before resource aliasing.
- Disabling the Forward prepass retains the HDR decal pass. Deferred uses its own GBuffer path.

### Public material MRT

- Materials can declare explicit multi-render-target fragment outputs validated against the active pass attachment layout.

### Standard vertex displacement

- Supports bounded vertex displacement contracts where declared in the material/shader layout; surface-only `surfaceModule` hooks do not displace vertices.

## Post-Processing & Output Contracts

### Adaptive dynamic resolution

- Scales internal render resolution within configured min/max bounds to maintain target frame budgets while keeping presentation UI at native resolution.

### Temporal super resolution

- `ANTIALIAS_TAA` runs TAA at native resolution and TAAU at reduced input resolution. `ANTIALIAS_TSR` selects a separate resolver with an opaque guide, input-space shading and flicker analysis, and output-space reconstruction. It never silently switches to TAA.
- Both paths share jitter, motion vectors, Reverse-Z depth and history ownership. The velocity prepass must use the same object transforms and face culling as the opaque pass. Histories advance only after successful GPU submission.
- For rigid objects, instance transforms, skinned joints, custom velocity materials, and the velocity camera, every preparation reads the last submitted state. The renderer settles feature submission hooks once at the outermost `ready` frame or batch end, and discards staged velocity state on rejection, `pending-pipelines`, or batch abort. Treat the model matrices in a collected velocity draw as borrowed until the next collection; copy them before retaining a snapshot.
- For a jittered TSR view, the render host derives the default material texture mip bias from the aligned scene width divided by the output width. At half width the bias is −1.296875. An explicit `surfaceMipBias`, including zero, overrides the default. Standard surface samples and masked velocity share the view value. Ordinary TAA and post-processing inputs do not receive the automatic bias.
- TSR presets set `historyScale`, `historyUpdateQuality` and `rejectionAntiAliasingQuality`. Omitted presets use `1 / epic / 2`. Low uses `1 / low / 0`, medium `1 / medium / 1`, high `1 / high / 1`, and epic `2 / epic / 2`. Spatial AA levels 0, 1 and 2 use 0, 3 and 8 iterations. An effective `historyScale: 2` adds the `tsr-resolve` downsample.
- The compute path supports atomic closest-occluder tests, the dilation reprojection field and optional `thinGeometryDetection` (off by default). The raster fallback requires four HDR color attachments, at least 32 bytes per sample and renderable `rgba16float`, including on WebGL2.
- Compute storage writes and alpha-preserving histories require `rgba16float`. Only the no-alpha raster path can use `rg11b10ufloat` when renderable. Unsupported requests fall back to `rgba16float` before allocation. Automated tests cover synthetic frames and engine hosts. Check mobile devices, game levels and editor comparisons separately.

### SMAA

- Subpixel Morphological Anti-Aliasing provides a non-temporal edge-smoothing option free of ghosting.

### Display-P3 output colour space

- Supports wide-gamut Display-P3 presentation output when the host canvas and browser expose P3 support, falling back cleanly to sRGB.

### Linear HDR optical oracle

- Lighting, fog, bloom, and reflections evaluate in linear HDR radiance prior to per-camera exposure and tone mapping; see [Post-Processing feature doc](features/post-processing.md).

### Three r184 post-processing comparison

- Camera exposure, ACES tone mapping, bloom thresholds, and AA behavior are calibrated against physically based linear HDR baselines rather than post-tonemap sRGB hacks.

The internal `render/internal/host-data` entry exposes mobile device observations and
defaults to the App and Runtime hosts. The Android backend policy and quality
selection use the same [GPU family rules](src/device/mobile-device-policy.ts).
An explicit quality choice takes priority. Frame time and phone model are not
inputs to default quality selection.

## Verification

- `pnpm --filter @forgeax/engine-render test`
- `pnpm check:package-readmes && pnpm check:feature-tree`

See [shared Standard material definitions](features/pbr-materials.md#shared-standard-definitions),
[directional filter selection](features/cascaded-shadows.md#directional-filter-selection)
and [ambient occlusion](features/post-processing.md#ambient-occlusion)
for the Forward path and mobile defaults.

## Camera selection outlines

Add `Outline` to a camera with the selected mesh entity handles. Choose `OutlineOcclusionValue.visible` for a depth-tested silhouette or `OutlineOcclusionValue.all` to show hidden edges in `hiddenColor` as well. An empty selection disables the pass. The runtime transports camera selections with the scene and remaps the entity handles on the receiving side.
