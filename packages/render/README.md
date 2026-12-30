# `@forgeax/engine-render`

ECS render components, `Materials` authoring factories, `ActiveCamera` routing, `RenderFeature` extensibility, and `KernelRenderHost` orchestration for ForgeAX Engine's linear HDR WebGPU/WebGL2 pipeline.

## Feature Documentation

Start with the owning per-feature docs (registered in [schemas/engine-features.json](../../schemas/engine-features.json)):

- [Standard Render Pipeline & Cameras](features/standard-pipeline.md) (`rendering.pipeline`)
- [Cluster LOD and streamed geometry](features/cluster-lod.md) (`rendering.cluster-lod`)
- [Direct Lights & Cascaded Shadows](features/cascaded-shadows.md) (`rendering.lighting.shadows`)
- [Physical Atmosphere & Skylight IBL](features/atmosphere-sky.md) (`rendering.lighting.atmosphere`)
- [Volumetric Clouds](features/volumetric-clouds.md) (`rendering.render.lighting.volumetric-clouds`) covers `Materials.volume.cloud`, the WGSL Volume interface, layer geometry, rendering policy and per-view diagnostics.
- [Height Fog & Volumetric Fog](features/fog-and-volumetric-fog.md) (`rendering.lighting.fog`)
- [Planar Reflections](features/planar-reflection.md) (`rendering.reflections.planar`)
- [Screen-Space Reflections (SSR)](features/screen-space-reflection.md) (`rendering.reflections.ssr`)
- [Reflection Probes & Cube Cameras](features/reflection-probes.md) (`rendering.reflections.probes`)
- [PBR Materials & Surface Extensions](features/pbr-materials.md) (`rendering.materials`)
- [Post-Processing, AA & Tone Mapping](features/post-processing.md) (`rendering.post-processing`)
- Consumer skills: [Render Pipeline Skill](features/standard-pipeline.md) · [Material Skill](features/pbr-materials.md)

## Package Responsibility

- Owns public ECS rendering components (`Camera`, `MeshFilter`, `MeshRenderer`, `DirectionalLight`, `PointLight`, `SpotLight`, `Atmosphere`, `Skylight`, `SkyboxBackground`, `Fog`, `VolumetricFog`, `VolumetricCloudLayer`, `VolumetricCloudRendering`, `PlanarReflection`, `ScreenSpaceReflection`, `ReflectionProbe`, `AmbientOcclusion`, `Instances`), `Materials` factories, and `KernelRenderHost`.
- Unused features add zero startup or per-frame GPU passes; all scene lighting runs in linear HDR with Reverse-Z depth.

## Spot shadows in linked fog

Set both `SpotLight.castShadow` and `SpotLight.castVolumetricShadow` to true to reuse the spot's surface shadow in a medium that selects it through `VolumetricFog.light` or the paired `spotLight` field. The volumetric flag defaults to false. It does not request another shadow map. An unavailable layer leaves the selected spot unshadowed. A paired point light remains independent. Automatically collected local lights do not use this selected-light path.

## Preparing hidden mesh pipelines

`MeshRenderer.preparePipelines` opts a hidden mesh into [Forward surface preparation](features/standard-pipeline.md#preparing-hidden-meshes) during loading. An eligible kernel can warm the resolved mesh and material passes without allocating a visible row. Clear the flag after preparation.

## Pipeline & Extensibility Contracts

The ECS asset bridge copies one current record per synchronous read from the built-in registry. Material reads preserve the admitted shader projection and resolve texture handles separately. These consumer-owned copies do not reserve a fixed snapshot of the dependency tree. Registry storage and fixed snapshots still share the configured byte limit. Custom snapshot providers keep their own read and disposal semantics.

For a hidden entity, use `host.prepareEntityResources(world, entity)`. Before spawning, use `host.ecsSource.assets?.prepareMeshForMaterial(world, meshHandle, materialHandle) === true` for a rigid mesh with one explicit surface. Use the active World and keep both handles alive until use or cancellation. A false result allows a retry. Preparation registers resources without allocating an entity or compiling a draw pipeline.

On split-stream devices, a static colored triangle list drawn only by a packed-color surface can upload just that layout, including its embedded cluster hierarchy. A later ordinary consumer or an explicit `ensureMesh(world, meshHandle)` adds the base layout. Mixed sections, skinned geometry, morph targets, discrete LOD chains, streamed roots and packed tangent frames retain base registration. Replacing a companion-only revision rebuilds its drawn stream. Once the base is resident it can also receive range writes.

`host.ecsSource.assets?.getMeshSyncStats()` reports cumulative mesh transfers accepted by the ECS asset bridge since the last `resetMeshSyncStats()`. Measure across preparation and activation together. `fullUploads` counts the base mesh and each newly admitted vertex-color or UV1 companion separately. Vertex bytes follow the selected split or interleaved stream. An aliased vertex array contributes upload bytes and zero packed bytes. Each transferred index buffer contributes its own bytes.

`companionFullUploads`, `companionPackedVertexBytes`, `companionUploadedVertexBytes` and `companionUploadedIndexBytes` are already included in the corresponding totals. Cache hits and rejected uploads add nothing. A successful upload still counts if cluster registration fails and the mesh is immediately retired. Recreating a retired companion counts as a new upload. Range updates retain their own update and write counts. These counters exclude instance payloads, velocity buffers and driver allocations.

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

### Rigid parts on a skeleton

For a part that moves with one joint per vertex, author a linear skin with
unit weight in the first slot and zero in the other three. A single mesh can
carry many such parts. Uniform Forward can then select a single-matrix
vertex program automatically. Blended joints and dual-quaternion bindings
keep the general path, including a dual-quaternion pose that temporarily
requires matrices. No material flag or device profile is required.
For eligible Uniform triangle meshes, the renderer also packs the fixed
weights and joint data into four bytes. This saves 28 bytes per vertex
without changing the asset, its shading attributes or its animation.

### Uniform draw transforms

A moving rigid mesh with one retained draw can publish its matrix through the existing scene transform batch. The bridge resolves parent motion and the camera origin before submission. Winding changes, a missing or retired draw, multiple rows, instancing, skinning, deformation and LOD selection retain full row preparation. A late material override replaces an earlier pose update for that row. Scene bindings continue to use slab propagation. The batch belongs to the bridge, grows with the peak number of moving rows and is released on disposal.

### Skin palettes

- Scene synchronization consumes each changed global transform once. CPU skinning borrows contiguous transform columns only for ranges with live joints. The same changed identities still drive ordinary mesh updates, winding and LOD checks. The bridge retains no borrowed views after synchronization.
- GPU skinning reads published joint-matrix palettes via scene/skin contracts; `@forgeax/engine-render` has no direct dependency on `@forgeax/engine-animation`.

### GPU-driven PBR / Shadow / Skin navigation

- Rigid, skinned, instanced, forward, and deferred passes share one Standard PBR, CSM shadow, and environment lighting implementation.

### Paired physics admission

- Render-side terrain/water/SDF geometry shares authoritative bounds and height contracts with physics consumers.

## Lighting, Reflections & Shadows Contracts

### Directional light shafts

- `DirectionalLight` configures pre-TAA radial scattering occlusion (`lightShaftOcclusion`) for Atmosphere/Fog/VolumetricFog and pre-TAA additive bloom (`lightShaftBloom`, up to four lights, `after-transparent` order) without private temporal history; inspect active state via `renderer.inspect().lightShafts`.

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

- Mirrors the active/observed camera view matrix (`inv(ctx.camera.view)`) across the authored plane, recaptures on camera cuts, and takes precedence over SSR and IBL; see [Planar Reflections feature doc](features/planar-reflection.md).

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

- `ANTIALIAS_TAA` runs TAA at native resolution and TAAU at reduced input resolution. `ANTIALIAS_TEMPORAL_UPSCALER` selects a separate resolver with an opaque guide, input-space shading and flicker analysis, and output-space reconstruction. It never silently switches to TAA.
- Both paths share jitter, motion vectors, Reverse-Z depth and history ownership. The velocity prepass must use the same object transforms and face culling as the opaque pass. Histories advance only after successful GPU submission.
- For rigid objects, instance transforms, skinned joints, custom velocity materials, and the velocity camera, every preparation reads the last submitted state. The renderer settles feature submission hooks once at the outermost `ready` frame or batch end, and discards staged velocity state on rejection, `pending-pipelines`, or batch abort. Treat the model matrices in a collected velocity draw as borrowed until the next collection; copy them before retaining a snapshot.
- For a jittered TemporalUpscaler view, the render host derives the default material texture mip bias from the aligned scene width divided by the output width. At half width the bias is −1.296875. An explicit `surfaceMipBias`, including zero, overrides the default. Standard surface samples and masked velocity share the view value. Ordinary TAA and post-processing inputs do not receive the automatic bias.
- TemporalUpscaler presets set `historyScale`, `historyUpdateQuality` and `rejectionAntiAliasingQuality`. Omitted presets use `1 / epic / 2`. Low uses `1 / low / 0`, medium `1 / medium / 1`, high `1 / high / 1`, and epic `2 / epic / 2`. Spatial AA levels 0, 1 and 2 use 0, 3 and 8 iterations. An effective `historyScale: 2` adds the `temporal-upscaler-resolve` downsample.
- The compute path supports atomic closest-occluder tests, the dilation reprojection field and optional `thinGeometryDetection` (off by default). The raster fallback requires four HDR color attachments, at least 32 bytes per sample and renderable `rgba16float`, including on WebGL2.
- Compute storage writes and alpha-preserving histories require `rgba16float`. Only the no-alpha raster path can use `rg11b10ufloat` when renderable. Unsupported requests fall back to `rgba16float` before allocation. Automated tests cover synthetic frames and engine hosts. Check mobile devices, game levels and editor comparisons separately.

### SMAA

- Subpixel Morphological Anti-Aliasing provides a non-temporal edge-smoothing option free of ghosting.

### Display-P3 output colour space

- Supports wide-gamut Display-P3 presentation output when the host canvas and browser expose P3 support, falling back cleanly to sRGB.

### Linear HDR optical oracle

- Lighting, fog, bloom, and reflections evaluate in linear HDR radiance prior to per-camera exposure and tone mapping; see [Post-Processing feature doc](features/post-processing.md).

### Camera output

`TONEMAP_FILMIC` is the native default. Camera curve IDs do not encode quality or output gamut.
An explicit `TONEMAP_NONE` bypasses the curve. The renderer still converts to the destination color space.
The [Three.js adapter](../three/features/three-compatibility.md#tone-mapping) translates the renderer's own constants.

The internal `render/internal/host-data` entry exposes mobile device observations and
defaults to the App and Runtime hosts. The Android backend policy and quality
selection use the same [GPU family rules](src/device/mobile-device-policy.ts).
An explicit quality choice takes priority. Frame time and phone model are not
inputs to default quality selection.

## Verification

- `pnpm --filter @forgeax/engine-render test`
- `pnpm check:package-readmes && pnpm check:feature-tree`

See [shared Standard material definitions](#shared-standard-definitions),
[directional filter selection](#directional-filter-selection)
and [ambient occlusion](features/post-processing.md#ambient-occlusion)
for the Forward path and mobile defaults.

### Shared Standard definitions

Each built-in `Materials.standard()` call validates the input and creates a flat material asset with its own values. Within the same module, live instances with the same declarations and static switches share a read-only parameter schema and layer plan. The definition supplies default passes for rigid and skinned geometry, with separate variants when transmission reads scene color. A queue or raster override keeps the program declarations and applies state only to that instance. Custom Surface inputs retain their own declaration path.

Two Base Color instances may bind different textures and roughness values. Replacing a texture in the same slot keeps the definition. Adding a normal map requests a different declaration. Treat shared arrays as immutable and use the authoring options to change state. A serialized asset remains self-contained. The [renderer](../shader/README.md#opaque-shader-selection-and-pass-ownership) selects device programs in its own lifetime.

### Virtual shadow map implementation and telemetry

- Desktop Forward needs compute, four bind groups and an internal depth prepass (`forwardPrepass` automatic or enabled), with contact shadows and HWRT directional shadows disabled; external depth, direct output, Forward screen-shadow projection and VSM debug viewports are outside this path. Forward reconstructs normals from neighboring depths before opaque shading; standard opaque PBR applies projected visibility only to the primary sun (including screen-atlas decals), while transparent surfaces do not consume this mask.
- With `clusterLod.enabled`, each shadow level retains admitted cluster draws up to `clusterLod.maxShadowInstances` (default 256 per level); inspect `getVirtualShadowMapDiagnostics()?.clusterAdmission` for admitted/fallback/rejected rows before GPU culling. All levels use indexed draws by default; set `virtualShadowMap.fineClusterReferences: true` (with `maxWindowClusterIndices` unset) for dense caster references. Source index tables above 65,536 entries use two words per visible cluster span (up to 384 vertices), sharing the window index pool (capped at 32 MiB) and rolling back affected writable pages on overflow (`levels[].cluster.referenceBytes`, `windows[].clusterReferences`, `totalIndexOverflowRollbackPages`).
- Linked volumetric fog requests the outer virtual level alongside screen-visible pages (budget up to 256 outer pages within the physical limit; unmapped froxels remain lit). While VSM is active, the ECS bridge publishes one retained scene row per casting `Instances` member so dirty windows track instance indices, and packs one indirect record per admitted row per level (`readVirtualShadowMapTelemetry()`). Depth pool sizing auto-clamps to `maxPoolBytes`, `maxStorageBufferBindingSize`, and `maxBufferSize` (64 KiB/page, up to 4096 pages; check `poolPages`, `poolBytes`, `replacementPeakBytes`).

## Directional filter selection

Omitting `shadowFilter` stores `DirectionalShadowFilterChoice.auto` until extraction; Android and iOS browser/native Forward views resolve it to `pcfMobile3`, while other views retain `pcfVogel`. Explicit numeric `DirectionalShadowFilterValue` entries retain their meaning across views (legacy scenes storing `6` stay on Vogel); clear overrides with `DirectionalShadowFilterChoice.auto`.

The [shadow quality group](../app/features/app-runtime.md#device-defaults-and-explicit-quality) controls whether a shadow map is available. Android Low defaults to off. With a map enabled, the filter choice is independent of the cascade budget.

`pcfMobile3` evaluates a 3×3 kernel across 16 depth texels with fractional outer weights and a soft reverse-Z test using the first cascade's transition width. With receiver-plane correction enabled, each sample uses its own receiver-plane depth offset to preserve lit slopes without shifting shadows off casters; projection, blend, shadow strength, caster/receiver offsets, and point/spot shadows remain unchanged.

The renderer selects the read operation when building the shader. Four raw depth gathers cover the footprint on the storage-buffer scene path. Uniform receivers use the same gathers on capable backends, including GLES 3.1 and 3.2, for opaque, sorted transparent and OIT draws. WebGL2 (GLSL ES 3.00) and uniform paths without a usable raw sampler read those texels individually. Both forms share the depth comparison and weights. Neither the cascade count nor the quality tier selects the read operation.

`pcf3` keeps its nine taps, `pcfSoft` keeps its existing comparisons, and only `pcssMedium`/`pcssHigh` consume `sourceAngle`-derived penumbra radius and `maxPenumbraTexels`.

### Height fog range check, direct-light units, and temporal visibility

- **Range check (`height-fog-range.dawn.test.ts`)**: When unbounded uniform `VolumetricFog` and exponential `Fog` share an entity, the Deferred screen fog pass starts its integral at `maxDistance` (including off-axis rays) while the volume pass composites near scattering using opaque depth; removing the volume restores the full analytic interval (bounded media, density textures, separate entities, inline Forward, translucent materials, and reflection captures do not reserve a depth interval). For default fog parameters with extinction scale 1, analytic reference density is `0.002 * Math.LN2 ** 2` m⁻¹ and volumetric extinction is `0.001` m⁻¹. Run `packages/render/src/kernel/__tests__/height-fog-range.dawn.test.ts` in the Dawn project to verify 30/60/120/60/30 m transitions and pure-absorption Beer transmittance.
- **Direct-light units**: ECS fog uses normalized Henyey–Greenstein scattering (`irradiance * scattering / 4π` at zero anisotropy) across all sampling modes. Direct kernel callers can set `FroxelVolumetricMediumInput.primaryLightUnits = 'photometric'` for matching behavior; omitting it preserves the earlier direct kernel and Three conventions.
- **Temporal visibility**: Each resolved fog sample stores the endpoint distance from the camera (clipped by scene depth, medium bounds, and `maxDistance`), accounting for camera motion and translated world origin. Temporal reprojection rejects prior endpoints outside the cell's projected world-space half-diagonal and invalidates history on `Camera.historyVersion` changes. The four passes allocate two extra R32Float textures (8 bytes per resolved pixel combined), managed by the history pool and omitted when fog is unused.

## Camera selection outlines

Add `Outline` to a camera with the selected mesh entity handles. Choose `OutlineOcclusionValue.visible` for a depth-tested silhouette or `OutlineOcclusionValue.all` to show hidden edges in `hiddenColor` as well. An empty selection disables the pass. The runtime transports camera selections with the scene and remaps the entity handles on the receiving side.

## GPU Procedural Texture Graphs (`GpuTextures`)

`GpuTextures.createGraph(assets, recipe)`, `GpuTextures.bakePbr(assets, spec)`, and `GpuTextures.pbrBindings(set, options?)` build and bind runtime `TextureGeneratorAsset` and `GpuTextureAsset` handle groups without CPU pixel loops or Pack cooking. `GpuTextures.pbrBindings` returns `{ roughness: 1, metallic: 1, baseColorTexture, normalTexture, metallicRoughnessTexture, occlusionTexture }` (with optional shared `sampler`, UV `set`/`scale`/`offset`/`rotation`, `normalScale`, and `occlusionStrength`) for direct spread into `Materials.standard` or `Materials.surface`. `GpuTextures.bakePbr` runs a height-first GPU raster pipeline (`rgba16float` height/mask pass -> optional `forgeax::proc-slope-blur` and `forgeax::proc-blur` -> 3x3 Scharr `forgeax::proc-height-to-normal` -> 8-direction horizon `forgeax::proc-height-to-ao` -> multi-scale `forgeax::proc-normal-to-curvature` -> sRGB `albedo` + linear `orm` MRT) and emits GPU Toksvig/LEADR co-mipmaps (`forgeax::proc-toksvig-mip`) by default so sub-texel normal variance widens GGX roughness across mip levels on WebGPU, Dawn, and WebGL2. Runtime generators receive an engine-owned UUID, replicate through `AssetClosure` across Worker realms, support live parameter re-baking via `assets.update(set.generator, { values })`, and release cleanly through `set.dispose()`.
