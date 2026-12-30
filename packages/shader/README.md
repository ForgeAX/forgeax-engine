# `@forgeax/engine-shader`

Embedded WGSL PBR/atmosphere/reflection/shadow/post-processing shaders, `forgeax_material::surface_v1` extension hooks, and shared kernel-frame shading contracts.

## Feature Documentation

- [Custom WGSL Surface & Material Shaders](features/custom-surface-shaders.md) (`rendering.shaders`)
- [Cluster emission and shadow reuse](../render/features/cluster-lod.md#flat-selection-and-shadow-reuse) (`rendering.cluster-lod`)
- [PBR Materials & Surface Extensions](../render/features/pbr-materials.md) (`rendering.materials`)
- Consumer guide: [Shader Skill](features/custom-surface-shaders.md)

## Surface Cache page updates

Direct lighting and radiosity share one tile buffer. Each pass limits work to its configured update budget and the physical tile capacity. The scheduler reserves the complete page in the final priority bucket and the global allocation before advancing history. Rejected pages retain their previous frame and temporal indices. Reservation order within a bucket depends on GPU scheduling. A short remainder can go unused.

## Virtual shadow map caster layouts

During regular virtual shadow map caster collection, adjacent rigid opaque draws share a position layout only when the current stride, position offset and format match. Each draw reads the current mesh streams. The shared descriptor keeps vertex step mode and shader location 0. Stride and offset are in bytes. A missing position attribute defaults to float32x3 at offset 0. Masked, skinned and custom adapter layouts interrupt reuse, as does starting another collection.

Rigid masked casters with split streams select their raster program by the bound position and UV formats, byte strides, byte offsets and stream mask. The default position format, `float32x3`, keeps its existing key.

## Package Responsibility

- Owns built-in WGSL libraries (`default-standard-pbr.wgsl`, `planar-reflection.wgsl`, `hzb-ssr-ssao-wgsl.ts`, atmosphere/fog/DynamicGI/VSM/water shaders) and shared DFG LUT data.
- Ensures rigid, skinned, instanced, forward, and deferred paths share one lighting and environment-compositing implementation.

## Virtual shadow map uploads

Preparation writes changed caster bounds and raster draw parameters, pending invalidation rectangles and frame uniforms. On the first failed write, the controller discards the plan and retains pending invalidations. The standard pass host returns the original error before recording. Earlier writes may remain in the buffers. Retry with the current inputs and commit only after submission succeeds. Replaced work buffers and projected shadow captures that have already been submitted wait for completion when the backend provides `onSubmittedWorkDone`. Reused slices keep their prior readers across a failed or discarded resize. If completion registration throws, the controller retains the affected group, discards the pending plan and rethrows the same error.

A synchronous override of `prepareForTopology` or `prepareFrame` can forward once to the original method on the same receiver and return its plan. A topology override can also call its own controller directly once. A synchronous cancellation or device recovery during upload stops the remaining writes. Nested hosts handle their own errors. If a nested preparation withdraws the original plan before the hook returns, the pass host rejects the outer attempt even if the hook returns the nested plan. If an override makes multiple attempts and returns no plan, the host cannot identify the selected failure and keeps the usual skip or capability fallback.

A plan borrows its buffers from the controller until the next preparation, discard or recovery. The standard renderer calls `isVirtualShadowMapPlanCurrent` before and after resolving raster programs, then again after recording and before submission. A spread copy keeps the original lifetime. A custom plan that supplies its own buffers owns their validity. This check is independent of GPU completion.

## Regular virtual shadow map programs

The controller and renderer bridge leave regular raster programs unresolved so consumers can replace the plan’s resolver. The standard renderer checks adjacent runs of equal layout keys before beginning a frame. If registration fails or returns zero, it discards the prepared frame and retains pending invalidations for retry. The graph uses the existing program cache.

## Virtual shadow map history after a batch abort

Call `commitPreparedFrame()` after successful submission. Later views in the same batch can use the new mapping before the outer flush publishes it. An abort restores the published frame identity. If a submitted view may have overwritten pages, fresh pool readbacks stop and the next view rebuilds the mapping. The last completed telemetry sample remains available. A discarded retry keeps the rebuild pending. Another abort after submission requests it again.

An empty abort or a discarded first preparation preserves history when the pool is unchanged. When replacing or disabling a submitted pool, the controller defers buffer retirement until `onSubmittedWorkDone` settles if the backend provides it. If registration throws synchronously, the controller keeps the affected buffers, releases any unsubmitted replacements and rethrows the error. A returned promise still retires the buffers on either fulfillment or rejection.

Starting another preparation discards the previous unsubmitted plan before a completion hook can publish it. If one replacement succeeds and a later one fails, diagnostics reflect the buffers still owned by the controller. A retired pool no longer exposes inspection handles.

When a work slice grows, each reused slice retains its own submission history. The same lifetime rule applies to the optional projected shadow readback buffer. If a completion hook calls `dispose()` or `recover()`, the interrupted preparation publishes no plan. Disposal releases owned buffers once, and recovery drops the old device handles without destroying reused IDs. A nested `prepareFrame()` during preparation returns `undefined`. A batch abort, publication or explicit discard that interrupts a registration also cancels that handoff. Previously registered buffers still retire on their original completions. The controller checks ownership internally. Direct queue callers keep the existing request fields and callback receiver. A direct request is visible to a synchronous `flushImmediate()` during registration. If registration throws before the queue releases or drops the request, the caller still owns the buffers. A flush that already released them is final. Active bytes include projected shadow readback storage until retirement transfers its charge to the pending queue.

## Optional cluster raster comparison

Call `classifyClusterRasterBounds(tables)` on the decoded [static cluster tables](../pack/README.md#static-raster-bounds) before uploading bounds or allocating comparison resources. A missing table, a size mismatch or a table over the storage budget keeps the existing selected and fallback hardware draws. `available` only confirms the table size. The view, device and compiled shader still determine whether the comparison can use compute.

## Cloud view sampling

The cloud kernel reads its shell radius from the atmosphere parameters and uses the same ground origin in trace, shadow, sky capture and composition. Main-view budget distance and minimum steps are carried in `CloudFrame.view_sampling`. The trace grid and its depth range texture share one extent. Sky capture keeps its own sampling policy.

## Volumetric fog composition

The fog composite runs before upscaling. Frustum padding, projected bounds and scissor restoration use the graph’s aligned HDR scene extent, falling back to the current frame dimensions for an unscaled target. The resolved fog texture has its own extent for reconstruction tap spacing. Fullscreen UVs span the scene attachment independently of the scissor.

Each authored medium reserves its own packed visibility layers. The scene depth setting requests four shadow samples per RGBA8 layer, rounded up to at least two layers per owner and bounded by 256 total layers. Three media at depth 32 use 24 layers, or 47.46 MiB at 960 × 540. The graph tracks the configured count and grid extents. Each frame compacts the visible media in authoring order and dispatches only their layers. A box crossing a frustum plane leaves the other boxes’ depth stride and the optical history signature intact.

Integration sorts ray entry and exit distances, skips gaps and samples only the media covering each interval. Opaque depth clips the last step without redistributing earlier samples. The farthest contributing endpoint supplies the temporal reprojection distance.

## Temporal super resolution

TemporalUpscaler analysis uses the aligned scene extent. Separate translucency is composed at that extent because reconstruction derives its sampling grid from the bound color texture. The raster path keeps rejection and flicker error at output size to match the history attachments in those passes. The history scale applies to color and stability, while half output is relative to the display.

The compute path without coverage or secondary reactivity stores dilated motion and depth and the moiré history at the aligned input extent. The shading guide stays at output size to preserve its filtered sampling grid. When the input size changes, TemporalUpscaler reads the last submitted textures at their previous extent while it writes a new pair for each history. A failed submission discards the new pairs.

`inspectHistoryBudget().transientGraphBytes` sums the requested temporary texture descriptors before graph aliasing, including optional half output and resolve. Use device counters to measure residency and DRAM traffic.

## MaterialAsset and shader route

- Authoring shorthands and custom `surfaceModule` materials compile through `@forgeax/engine-shader-compiler` into validated WGSL variants with explicit bind-group layouts and zero silent shader fallbacks.

## Standard surface contract

- Standard raster surfaces can use `surfaceAbsolutePositionWS(input)` for world-anchored patterns and `surfaceSampleNormalWS(input, normalMapRgb, strength)` to decode OpenGL tangent-space normal maps into face-oriented world-space normals without screen-space derivatives. Inline surfaces have these helpers by default. Modules can import them from `forgeax_material::surface_v1`. Keep `input.positionWS` for render-space lighting and fine derivatives, since absolute coordinates retain f32 precision.
- The helper uses the current view's translation in Standard forward, full and compact G-buffer (including temporal variants), and rigid cutout depth and shadow passes. Eligible rigid Cluster LOD draws share the surface shader. This adds no texture bindings and leaves pass eligibility unchanged. Vertex deformation inputs and ray hits are outside this raster contract.
- Custom `surfaceModule` hooks import `SurfaceInput` / `SurfaceData` from `forgeax_material::surface_v1` and `material` from `forgeax_material::parameters`, returning linear albedo, world normal, metallic, roughness, emissive, and AO.

## Fragment color output

- All scene shaders write linear HDR radiance prior to post-processing; tone mapping, bloom, and sRGB display encoding belong strictly to the camera post-processing stack.

## Geometric optical interface

- Planar reflections (`samplePlanarReflection`), SSR, reflection probes, and transmission/refraction evaluate in consistent right-handed world space with deterministic reflection precedence (`Planar > SSR > Probe > Skylight IBL`).

## Standard material programs

Built-in Standard Forward programs specialize a known zero metallic factor on both the uniform and scene layouts. Nonzero factors share the dynamic program. Changing the factor across zero selects a program from the same parent. The packed roughness channel, dielectric highlights, environment lighting and energy compensation remain active. Unknown factors and custom surfaces retain their existing behavior.

## Mobile Forward

For a native sRGB grade, the bound pass uniforms select a compact program only for neutral white balance, zero fringe and vignette, straight output and a supported dither policy. Both programs use the same exposure, tone curve and alpha as the general grade. Bloom, LUTs, linear intermediates and unsupported finish settings retain the general path. Camera changes take effect without rebuilding the graph.

Uniform Forward omits diffuse and specular occlusion math only when the material cannot sample occlusion, screen masks are absent and no custom surface inputs can override visibility. The existing material and pass features select this path. It retains the same DFG and multiple scattering terms.

When a fixed, reduced scene is graded before spatial upscaling, the neutral sRGB Filmic path can sample a 32³ RGBA8 volume. Both the scene input and the encoded grade are 8-bit UNORM. The renderer builds the volume from the existing Filmic transform on first use and releases the 128 KiB texture at disposal. The upload needs another 128 KiB of temporary pixel data. Interpolation is approximate, especially at saturated gamut boundaries. Exposure precedes lookup. Alpha and encoding dither stay on the scene pixel grid, and explicit FXAA still runs before upscaling.

The bound uniforms are checked on every prepare. The volume requires a nonnegative combined exposure at most one and no auto-exposure input. Other curves (including ACES Filmic), authored LUTs, HDR inputs, other output gamuts and unsupported grading settings keep their existing paths. A rejected volume or shader registration keeps analytic grading available.

The same prepared camera inputs select the texture and shader entry. With no bloom, bounded sRGB and explicit gamma 2.2 use separate entries. The former reads the six-stop sRGB volume directly. The latter shares its HDR mapping with the bloom path.

When a fixed scene-size cap reduces the render extent, standard output v2 grades at scene resolution before spatial upsampling to an 8-bit UNORM display. The scene pass dithers before the compact encoded store when dithering is enabled. FXAA runs at scene resolution only when selected. The display pass upsamples before native UI composition. For straight alpha with no display grain, sharpening or final dithering, the pass reuses the two-binding presentation blit. The pass checks the packed settings on each prepare so a camera edit can restore the full finish without rebuilding the graph. Full-size output, temporal reconstruction, lens flare, linear readback and barrel distortion keep their existing routes.

The Grade pass selects its curve from the tone mode packed for the current frame. The entry point, target format and known curve identify the program. Exposure, white point and effect strengths stay in uniforms. Changing the curve reuses the graph and the material programs. Unknown codes retain the dynamic shader. Encode, FXAA and Final do not request curve variants.

On the uniform Forward path, opaque draws use a scene-color program when the packed direct-output mode is disabled. This removes inline tone mapping and display encoding while preserving fog, HDR guards and material alpha. Direct output, transparent draws and hosts without this information retain the general path. Both opaque programs share their binding layout.

When the frame graph assigns opaque fog to a later pass, the default opaque uniform Forward program omits inline fog and its view flag reads. Mixed materials retain fog for transparent fragments. An unknown owner keeps runtime fog selection. Changing ownership selects a program with the same material and binding layout.

The uniform Forward path normalizes directional vectors when writing its private light table. Clustered draws still normalize directions read from the independent cluster texture. A zero or degenerate directional vector keeps the upward lighting fallback. Spot and area light vectors retain their original encoding.

Opaque receivers use a single additional view program when the uploaded view-projection matrix proves a perspective view and the environment is a prefiltered cube. Orthographic, ambiguous, unfiltered and missing-cube views share the general program. Neither the camera transform nor a specific cube ID enters the key.

Opaque uniform Forward draws omit the clipping tests only when both the view and material have no planes. Changing either input selects the corresponding program without changing the parent material or the binding layout. A missing view description retains the general program.

Uniform Forward uses the same primary-light test as storage-backed Forward. When the current view declares only one directional light, opaque draws omit both the extra directional loop and local lighting. A second directional light restores the loop. Local lights and unknown light lists retain the general program. Light counts within each family reuse the same program, and switching families preserves the binding layout. Transparent draws retain their general lighting path.

Standard material `staticSwitches.specularAa` defaults to enabled on smooth surfaces. Select `false` only when normal variation needs no filtering. `staticSwitches.mobileBrdf` opts into approximate joint visibility and a fitted single-scatter environment response. Explicit BRDF or direct DFG LUTs retain their original evaluation. Only the fit can use half precision, and only when the active device enables it. Both switches participate in the material program key.

`atmosphere.diffuseIrradiance` defaults to `'sh'`, using L2 spherical harmonics coefficients from the submitted physical sky once they match its current revision. Choosing `'cube'`, pending reads, and non-compute backends use the cosine-hemisphere irradiance mip of the GGX-prefiltered sky cubemap. A supplied sky polynomial takes precedence. The fitted BRDF uses the constant and linear bands.

An explicit `forwardDirectionalShadowReceiver` of `'screen'` allows eligible skinned receivers. A directional mask can reuse the regular material and lighting bindings. Dedicated projected channels, a supplied 2D prefilter or a custom receiver retain their separate contract. Missing coverage keeps direct shadow evaluation. The automatic policy remains conservative for skinned scenes.

## Mobile aerial perspective

Perspective backgrounds use the sky-view table when the packed observer is safely inside the atmosphere and color and depth have the same sample count (1x or 4x). Both programs test scene depth and evaluate the solar disc with transmittance. At 4x they use the same depth sample as the general path. Orthographic rays, near-boundary and orbital cameras, explicit integration, cloud shadows and 4x color with center-sample depth retain the general program. Selection follows the current view even when the graph is reused.

Fast aerial perspective views generate and sample the primary sky table in the same world-space azimuth basis. A camera turn updates the viewing rays and aerial volume independently. The sky signature tracks the observer radius above the five-metre floor, the quantized local up vector, both suns, the medium and the sample counts. Local up is measured from the planet centre on an absolute grid, with exact coordinates near the basis singularity. The table-only vertex stage interpolates unnormalized perspective rays. Fragments normalize before mapping. Depth rejection and solar-disc shading remain per pixel. Orthographic views, RGB aerial transport and reflection capture keep their own table invalidation rules.

The mobile rendering profile defaults to fast aerial perspective on Low, Medium and High. Its camera volume has 32 × 32 × 4 texels with 1, 2, 3 and 4 integration samples along successive slices. The RGB mode applies independent channel transmittance in two draws. Fast mode stores the average transmittance in alpha and composites in one draw. Explicit mode and sample settings take priority. The desktop fast volume retains 16 slices.

Mirror clipping and alternate sky parameterizations retain the general background. Fullscreen receivers use the source pixel UV directly. A perspective height segment starts at the camera, while a general ray keeps its per-pixel origin. World-space receivers still project the shaded point. Packed sampling reads a single bilinear slice when the second slice has zero weight or clamps to the first one.

Fast raster composition stacks 32 × 32 slices vertically in a filterable RGBA16F texture. The sampler clamps XY to texel centers within each slice, filters each contributing plane once and blends in depth. Four slices occupy 32 KiB. Hardware interpolation can round differently from manual filtering. The compute path samples a 3D texture directly. RGB raster composition and clustered integer tables keep their packed layout.

Clustered receivers read the volume from the end of their integer table. The producer publishes the depth above the view flag byte. Both the 3D and packed receivers use the same quadratic distribution, near fade and trilinear interpolation. Atmospheric lighting of exponential height fog is independent of AP precision. Check RGB and fast in the same view, especially around the horizon, at the AP start and on transparent surfaces.

## LOD coverage ABI

- Alpha-hash and LOD cross-fade coverage share a deterministic screen-space dither/coverage ABI across opaque prepass, shadow, and base passes.

## GPU-driven PBR / Shadow / Skin navigation

- Rigid, skinned, and deferred shader entry points consume the same packed camera, light cluster, CSM shadow, and environment uniform layouts.

## Verification

- `pnpm --filter @forgeax/engine-shader test`

See [Standard material inputs](#standard-material-inputs),
[Forward lighting and shadow selection](#forward-lighting-and-shadow-selection)
and [opaque shader selection](#opaque-shader-selection-and-pass-ownership)
for material instance reuse, pipeline specialization and the packed surface layout.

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
[forward input checks](src/__tests__/forward-surface-inputs.unit.test.ts).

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

Uniform Forward resolves an incremental object edit and a batch entry through
the same draw builder. Each draw owns its scalar snapshot. The world matrix,
palette and custom material inputs keep their existing references. An edit
resolves scoped resource keys before building the draw.

An opaque instance batch can split around skinned geometry as view depth
changes. A singleton at a slice edge keeps the instance layout when the
adjacent run contains a compatible pair. It binds one additional 128-matrix
page (8 KiB) and draws one instance without changing draw order. The decision
uses the current draws and the same material and geometry compatibility test
as batching. Transparent draws retain their ordered runs.

Uniform Forward selects clear coat, sheen, anisotropy and iridescence from
the same static layer bits. Opaque input eligibility is independent of the
lobe mix. Built-in materials with a single UV footprint and sampler can
multiply coat strength by R and coat roughness by G. Identical descriptors
share one lookup. Different textures occupy separate slots. Texture IDs
only affect bindings. Slots with independent UV transforms or samplers keep
their scalar input, as does a pair that cannot fit the fragment texture
limit. Custom Surface and shared weighted transparency retain their layouts.

Atmosphere LUTs share a quantized medium signature within each sky feature.
Each check compares the input components, including in-place color edits.
Only changed scalars need formatting. The signature describes the inputs.
Each LUT keeps separate pending and committed state for its output.

An opaque Uniform draw without screen masks or inline SSR can sample the
base lobe's fitted DFG at bindings 16 and 17. These slots are independent
of contact shadows (10) and ambient occlusion (15). The fragment texture
budget includes the extra texture before admitting coat maps. Custom
surfaces, unlit materials and the explicit mobile BRDF retain their own paths.

On first use a renderer with filterable RG16F encodes the two coefficients
of `approximateDirectDfg` in a 256 × 256 texture (256 KiB). It samples both
axes logarithmically over perceptual roughness [0.045, 1] and view cosine
[0.0001, 1]. Their sum supplies the direct energy for the compensation term.
The fit uses floating-point shading with bounded interpolation and storage
error. It leaves the existing Three.js lookup and the GGX visibility function
unchanged. An unavailable or rejected allocation keeps the analytic program
for this renderer. A successful upload lives until renderer disposal and
its staging data is released after upload.

Fast aerial composition uses the final packed View to identify a perspective
height segment that starts at the eye, covers opaque surfaces and has zero
directional scatter. Both graph owners select the entry and its bindings
together. The CPU packs the translated eye density at float 325 for this
entry only. Distant sky radiance and sky opacity remain active. Mirrors,
orthographic views, exclusion planes and other fog laws use the full ray.
Gather keeps the PCF grid in floating point. The load path uses integer
texel coordinates with the same receiver-plane offsets and weights.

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

The opaque Uniform Forward parent can select `opaque-single-matrix` for a
verified single-joint mesh with an in-range linear palette and independent
depth. Its vertex program loads one bone and preserves the same local-space
and world-space composition as the general program. The variant key is
independent of the number and identity of bones. Screen-space lighting,
transparency, custom programs and shared depth keep their existing routes.
The physical vertex layout is independent of the skin calculation. Uniform
color, depth, shadow and OIT programs share the same input decoder for
52-byte rows. Layout ID 10 supplies four unsigned joint indices at location
4 and constant weights. Layout ID 2 keeps both floating-point attributes.
The program cache distinguishes the layouts on the same material parent.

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

## Procedural Material Atoms (`forgeax_material::procedural_v1`)

`procedural_v1.wgsl` (`PROCEDURAL_V1_WGSL`) owns pure, stage-agnostic procedural
math atoms shared by runtime `surfaceWgsl`, cooked `surfaceModule`, and GPU
texture-generator raster passes: hashes (`procHash*`), periodic 2D and world 3D
noise (`procNoise2Tile`, `procFbm2Tile`, `procRidged2Tile`, `procNoise3`,
`procFbm3`, `procRidged3`), exact-border Voronoi (`procVoronoi2Tile`,
`procVoronoi3`), structural grids and organics (`procTileGrid`,
`procHerringboneGrid`, `procHexGrid`, `procWoodGrain`, `procWeave`), shaping
helpers (`procWarpUv2`, `procLevels`, `procHeightBlend`, `procGradient3`,
`procGradient4`), and world-space Class 1 weathering modulators
(`procMacroVariation`, `procWorldWetness`, `procUpwardLayerMask`). Built-in GPU
texture filter modules live under `GPU_TEXTURE_BUILTIN_FILTERS`
(`forgeax::proc-slope-blur`, `forgeax::proc-blur`, `forgeax::proc-directional-warp`,
`forgeax::proc-height-to-normal`, `forgeax::proc-height-to-ao`,
`forgeax::proc-normal-to-curvature`, `forgeax::proc-toksvig-mip`). Runtime
consumers inject `PROCEDURAL_V1_WGSL` on demand only when referenced.
