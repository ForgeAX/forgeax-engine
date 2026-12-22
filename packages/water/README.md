# @forgeax/engine-water

`@forgeax/engine-water` implements ForgeAX Engine's water simulation, spline geometry cooking, quadtree meshing, surface queries, semi-implicit damped buoyancy, 3D OBB exclusion volumes, and Single-Layer Water (SLW) kernel rendering subsystems aligned to Unreal Engine 5.8. All Pack sources and runtime contracts operate directly in **meters, XZ-horizontal, and +Y-up**.

## Start with a lake

The [Lake Starter](examples/lake/) is a complete runnable water project. Copy it from `@forgeax/engine-water` or `packages/water/examples/lake`:

1. Create a project outside the SDK with `forgeax project new /path/to/projects/lake-preview --template game-3d`.
2. Copy [`forge.json`](examples/lake/forge.json) over the project manifest (mounting `"assetLibraries": ["@forgeax/engine/content"]`, with `roots.engine` and `roots.build` derived from the Pack's `packageId` via `AssetGuid.derive(packageId, 'plugin/engine' | 'plugin/build')`) and [`assets/lake/`](examples/lake/assets/lake/) under `assets/`.
3. Run `forgeax project check`, then capture a hardware frame with `forgeax project capture --headless true --backend hardware --output lake.png --json` to verify visible water coverage over the lake bed.

The starter [Pack](examples/lake/assets/lake/lake.pack.ts) authors a concise `WaterZone`, a `lake` `WaterBody`, and a Gerstner `WaveSet` using `buildWaterPackOutputs` (which automatically wires stock `WaterContent.materials` slots from `@forgeax/engine/water/content` and syncs `maxWaveHeightM`). Its build root sets `devkitAppOptions.water: true`, installing the `appWater` addon (see [App entry](#app-entry)). Place graded opaque terrain below the lowest wave trough, embed water boundaries underneath dry shore terrain above `baseHeightM + maxWaveHeightM`, and size the `WaterZone` to cover the shoreline.

Water installs three canonical ECS resource tokens via the [Scene plugin](#scene-plugin) (`WATER_SYSTEM_RESOURCE`, `WATER_BUOYANCY_RESOURCE`, and `WATER_VISUAL_CONTACTS_RESOURCE`). Live runtime state is inspected on demand via pure-JSON `inspectWaterScene(world, options?)` from `@forgeax/engine/water/scene`, while hardware RHI tiers (`high`, `medium`, `low`, `disabled`) are classified deterministically by `inspectWaterRenderCapabilities` from `@forgeax/engine/water/render`.

<a id="optional-gpu-watermesh"></a>
## Architecture Overview

- **`WaterZone` & CPU Quadtree `WaterMesh`**: Partitioned on the CPU using pure bounding-box and contour overlap (`MAX_WATER_MESH_TREE_NODES = 131_071`) with continuous camera-distance vertex morphing and 96-byte instance records (`WATER_MESH_INSTANCE_SCHEMA_VERSION = 8`, `WATER_MESH_INSTANCE_STRIDE_BYTES = 96`). Optional `farExtentM` and `farMaterialGuid` extend the horizon with a flat far ring.
- **`WaterBody` & Monotone Spline Geometry**: Supports `lake` (closed CDT polygon with island `holes`), `river` (open Fritsch-Carlson monotone cubic Hermite spline with Gauss-Legendre arc-length parameterization, per-point width/depth/velocity/audio metadata, and `paddingM` dilation), `ocean` (annular island cutout mesh stitched to zone/ocean extents), and `custom` override meshes.
- **Render-Graph `WaterInfo` Capture**: `EcsWaterInfoSync` (`water-info-sync.ts`) extracts view-windowed orthographic bounds and 18-float triangle streams (`groundVertices`, `waterVertices`, `dilationVertices`) directly from `WATER_SYSTEM_RESOURCE` into the GPU 3-pass (`Depth` -> `Color` -> `Blur`) `createWaterInfoKernelFeature` producer.
- **Single-Layer Water (`SLW`), 3D OBB Exclusion & Underwater**: `EcsWaterSync` (`water-surface-sync.ts`) drives Forward SLW and Compact/Full Deferred GBuffer SLW (`water-tile-reset`, `water-tile-classify`, `water-slw-inner-color`, `water-ssr-trace`, `water-reflection-composite`), active sub-viewport guard-clamped bilinear/bilateral hardware opaque-depth refraction rejection, Beer-Lambert dual-path transmittance, Schlick phase single-scattering, 3-channel foam, body-filtered 3D OBB `WaterExclusionVolume` surface clipping, and drydock-aware kernel underwater post-processing.
- **Spectral `OceanFFT` & Conservative Shallow `Fluid`**: Kernel compute/raster features (`createWaterOceanFftKernelFeature` via `WATER_OCEAN_FFT_RESOURCE` and `createWaterFluidKernelFeature` via `WaterFluidSimulation`) provide frequency-domain ocean waves/foam and single-track conservative shallow-water ripples/wakes.
- **Synchronous `Buoyancy` & `Query`**: Deterministic Gerstner + spline/baked surface evaluation (`WaterSystem.queryBody`, `queryWaterBodySnapshot`) and fixed-step rigid-body pontoon buoyancy (`WaterPontoonSet`, `stepWaterBuoyancy`) with semi-implicit drag clamping and calm-water hydrostatic equilibrium sleep gating.

## Pack input boundary

Author water assets in `.pack.ts` (`schemaVersion: '2.0.0'`) or `.pack.json` (`3.0.0`) and cook them through `buildWaterPackOutputs(sources, { packageId, bodyWorldTransformsM? })`. `buildWaterPackOutputs` accepts concise UE-aligned inputs (`WaterZoneSourceInput`, `WaterWaveSetSourceInput`, `WaterBodySourceInput`) and normalizes them into strict runtime assets before validation and geometry cooking (while remaining 100% compatible with explicit full objects):

- **Concise `WaterZoneSourceInput`**: Only `kind: 'water-zone'` and `extentM: { spanXM, spanZM }` are required. Omitted fields default to a safe power-of-two `tileSizeM` bounded within `MAX_WATER_MESH_TREE_NODES = 131_071`, `tessellationFactor: 4`, `lodScale: 1`, and `waterInfo` (`256x256`, `'rgba16f'`, `blurRadius: 2`, `localTessellation: false`, supporting partial `waterInfo` overrides).
- **Concise `WaterWaveSetSourceInput`**: Supports `waveSource.kind === 'generated'` (defaulting `generatorId` to `SIMPLE_GERSTNER_WAVE_GENERATOR_ID` `'forgeax.gerstner.simple'`, version `'1'`, and filling `SIMPLE_GERSTNER_WAVE_GENERATOR_DEFAULTS` — 16-wave wind spectrum, `sum(steepness) = 0.655` — with partial `generatorConfig` override support) or `'predefined'` wave lists. Defaults `depthMaskM: 1.5`, `timeSource: 'scene-clock'`, and auto-derives conservative `maxWaveHeightM` from wave amplitudes when omitted. Keep total `steepness` across waves strictly `< 1.0` (`0.45–0.75` recommended).
- **Concise `WaterBodySourceInput`**:
  - Omitted material slots auto-populate via `waterMaterialFamilySlots({ guids: WaterContent.materials }, body.type)`.
  - Omitted `maxWaveHeightM` auto-syncs from the referenced `waveSetGuid` in the same `buildWaterPackOutputs` batch (or `0` when unreferenced); defaults `baseHeightM: 0`, `overlapPriority: 0`, `flags` (`affectsWaterInfo` / `affectsWaterMesh` enabled except on `custom`), and `collision: { type: 'none', enabled: false }`.
  - Spline points may be authored concisely as `{ positionM: [x, y, z], ...optionalOverrides }`, defaulting `closed` (`true` for `lake`/`ocean`, `false` for `river`), `interpolationVersion: 'water-spline/2'`, `interpolationMode` (`'curve-clamped'` with smooth XZ tangents on `river`, `'linear'` on `lake`/`ocean`/`custom`), unit `rotationQuat`, `up: [0, 1, 0]`, `rollAngle: 0`, `angleUnit: 'degrees'`, `widthM` (`20.48` river / `1` others), `depthM` (`1.5`), `velocityMPerSec` (`1.28` river / `0` others), and `audioIntensity` (`1` river / `0` others).
  - Closed `lake` polygons auto-derive `queryFootprint` from `spline.points` when omitted; `ocean` bodies with omitted `spline` default to a minimal closed interior spline with `centerOnWaterZone: false` when `savedZoneLocationWorldXZ` is omitted (zone-centered oceans supply `savedZoneLocationWorldXZ` and `bodyWorldTransformsM[sourceKey]`). Cooked V2 bodies (`waterGeometryVersion: 2`) emit undilated `waterInfoMesh` and, when `shapeDilationM > 0`, `dilatedWaterInfoMeshGuid`.

## Scene plugin

`@forgeax/engine/water/scene` exports `waterScenePlugin`, `installWaterRenderWorld`, pure-JSON `inspectWaterScene(world, options?)` (`WaterSceneInspection`, `WaterSceneInspectOptions`, `WaterSceneIssue`), scene reconciliation helpers, and system schedule sets (`WaterSceneReconcile`, `WaterSceneCollisionReconcile`, `WaterBuoyancy`, `WaterBuoyancyCompletion`, `WaterContactProbes`).

- `waterScenePlugin` registers asset decoders, reconciles `WaterZoneInstance`, `WaterBodyInstance`, and 3D OBB `WaterExclusionVolume` entities against `WaterSystem` (reusing immutable frozen receipts on unchanged frames without per-frame clone churn), updates terrain ground providers, and maintains physics collision candidates.
- `inspectWaterScene(world, options?)` (`options?: { viewId?: string }`) returns an on-demand, strictly JSON-serializable `WaterSceneInspection`:
  - `admitted`: `boolean`
  - `zones`: `readonly { zoneId: string; extentM: readonly [number, number]; renderTargetResolution: readonly [number, number]; bodyCount: number }[]`
  - `bodies`: `readonly { bodyId: string; zoneId: string | null; bodyType: 'river' | 'lake' | 'ocean' | 'custom'; overlapPriority: number; waveCount: number; hasMaterialSlots: boolean }[]`
  - `exclusionVolumes`: `{ totalCount: number; activeCount: number }`
  - `view`: `{ activeZoneId: string | null; cameraSubmerged: boolean; cameraExcluded: boolean; visibleTileCount: number; lodCount: number }`
  - `simulation`: `{ fluidEnabled: boolean; activeRippleSourceCount: number; buoyantBodyCount: number; sleepingBuoyantBodyCount: number }`
  - `issues`: `readonly { code: string; severity: 'error' | 'warning'; subjectId: string | null; message: string }[]`

## Render entry

`@forgeax/engine/water/render` exports:
- `kernelWater` and `KernelWaterSystems`: wires `EcsWaterInfoSync`, `EcsWaterFluidSync`, `EcsWaterOceanSync`, and `EcsWaterSync` onto `KernelRenderHost`.
- `inspectWaterRenderCapabilities`: maps `RenderInspection` state and RHI capabilities into deterministic tiers (`high`, `medium`, `low`, `disabled`) and execution modes (`compute`, `raster`, or `disabled`) for WaterInfo, shallow fluid, tiled SLW classification, SSR, spectral OceanFFT, and underwater post-processing.

## App entry

Pass `water: appWater` from `@forgeax/engine/water/app` to `createApp`, or declare `devkitAppOptions.water: true` in a DevKit project's build root. `appWater` installs `waterScenePlugin` on the primary World, `kernelWater` on the kernel render host, and `installWaterRenderWorld` on render Workers without duplicating legacy `RenderFeature` bridges.

<a id="optional-terminal-surface-continuity"></a>
## Multi-Body Watershed Topology

When joining `lake`, `river`, and `ocean` bodies in a `WaterZone`:
- `EcsWaterSync` resolves overlapping water bodies automatically by `overlapPriority` (higher wins, with `river > lake > custom > ocean` tie-break), subtracting higher-priority footprints from lower-priority surfaces so overlapped bodies do not double-blend or poke through.
- Embed shoreline boundaries, river side/cap margins, and ocean island holes underneath opaque dry terrain above `baseHeightM + maxWaveHeightM` so horizontal Gerstner displacement never exposes gaps.
- Standalone `river` bodies do not upload Gerstner waves; where a river overlaps a `lake` or `ocean`, transition tiles inherit target wave motion attenuated by `1 - clamp(speed / waveVelocityMaskThresholdMPerSec, 0, 1)` (default `1.0 m/s`).
- For seamless estuaries at a shared water elevation, share one `WaveSet` and `baseHeightM` with `depthMaskM: 0` (or well below boundary depth), ramp river endpoint `velocityMPerSec` smoothly to `0` at junctions so `flowWeight` does not jump across the boundary, keep `flowmapSpeed` in `0.002–0.006`, and share root optical coefficients (`absorptionPerM`, `scatteringPerM`, `waterAlbedo`, `roughness`).

## Wave and Query Contracts

- **Dispersion & LWC Phase**: Deep-water dispersion $\omega = \sqrt{g k}$ ($g = 9.8\text{ m/s}^2$, $k = 2\pi / \lambda$) cooks CPU horizontal scale $Q = \text{steepness} / k$ (meters) and GPU $q = \text{steepness} / (A k)$ (unitless). GPU wave phase splits world coordinates by `WATER_WAVE_LWC_TILE_LENGTH_M = 20_971.52 m` with a `4 m` tile-edge blend. Each unique `WaveSet` uploads up to `WATER_WAVE_UPLOAD_CAPACITY = 4_096` waves per view.
- **CPU Surface Queries & 3D OBB Exclusion**: `WaterSystem.queryBody(guid, query)` (and pure `queryWaterBodySnapshot`) evaluates water surface location, normal, depth, immersion, and horizontal velocity at world XZ while honoring active 3D OBB `WaterExclusionVolume` rules (`addListedBodiesToExclusion` / `removeListedBodiesFromExclusion`). `ComputeDepth` and `ComputeImmersionDepth` imply `ComputeLocation`; `SimpleWaves` requires `IncludeWaves`.
- **Baked River Grids**: `encodeWaterRiverBakeTexture` and `decodeWaterRiverBake` serialize RGBA16F/RGBA32F baked river height/depth/velocity grids; `WaterSystem.publishBakedQueryGrid` and `clearBakedQueryGrid` manage generation-qualified query grids per mounted `WaterBody`.
- **Quadtree LOD & Continuous Morphing**: `buildWaterMeshView` selects `RawLOD` and `LogicalLOD` from nearest node AABB camera distance using `lodScale` and `tessellationFactor`, morphing vertices continuously across LOD rings before evaluating Gerstner displacement so mixed-LOD tile edges remain watertight without side-tables.

## Synchronous Buoyancy and Basic DI

Attach `WaterPontoonSet` (`configurationVersion: 1`, 1–32 spherical pontoons anchored in root-local coordinates or descendant sockets) to a dynamic 3D rigid-body root. During the fixed-step physics schedule, `WaterBuoyancy` queries the active `WaterSystem` at each pontoon center, integrates immersed spherical-cap displacement volume (`sphericalCapVolumeM3`), clamps linear and angular hydrodynamic drag against the semi-implicit momentum ceiling so large `dt` steps never reverse velocity, gates Rapier sleep/wake around calm-water hydrostatic equilibrium so stationary floating props sleep at zero solver cost until excited by waves, flow, or water-level changes, and records force and `splashWakeEvents` on `WATER_BUOYANCY_RESOURCE`.

<a id="advanced-simulation-entry"></a>
## Local Fluid Simulation

- **Shallow Fluid & Ripples (`WaterFluidSimulation`)**: Binds a `WaterBody` entity to a `water-simulation-recipe` (`system: 'fluid-simulation'`, `configurationVersion: 2` recommended for signed shallow-water divergence and free-surface elevation over sloped beds). Gameplay injects disturbances via `enqueueImpulse` (replicated across Worker boundaries through `WaterFluidImpulseStream`), and `EcsWaterFluidSync` drives `createWaterFluidKernelFeature` in compute or raster mode.
- **Obstacle Contact Probes (`WaterContactProbeSet`)**: Attached to rocks, pilings, piers, and hulls to feed contact foam and local wake impulses into `WATER_VISUAL_CONTACTS_RESOURCE` and the fluid solver.
- **Frequency-Domain Ocean FFT (`WATER_OCEAN_FFT_RESOURCE`)**: `EcsWaterOceanSync` drives `createWaterOceanFftKernelFeature` (`16` to `1024` resolution, compute FFT with automatic `'gerstner-fallback'` when compute is unavailable), publishing tileable spectral displacement, slope normals, and Jacobian crest foam textures to SLW materials.

## Shared Gerstner geometry

`waterGerstnerSurfaceSource(world.identity, bodySnapshot)` and `waterGerstnerSurfaceBindings` (`@forgeax/engine/water/caustics`) bind the active `water-frame/3` buffers to custom render passes and caustics producers for fixed-height Lake or Ocean bodies. In WGSL, `forgeax_material::water_waves::sampleWaterGerstnerSurface` evaluates position, geometric normal, and tangents on the pre-displacement XZ plane using the exact draw wave clock.

## Optional caustics

Import `@forgeax/engine/water/caustics` for `createWaterGerstnerCausticsFeature`, `createWaterCausticsReceiverFeature`, `waterCausticsFieldResource`, and `waterCausticsFieldPass`. When registering custom shader roots for caustics, retain `...materialShaderSourceRoots()` before appending `@forgeax/engine-water/caustics/shaders/*` so core material shader imports remain resolvable.

## Material Family

`buildWaterMaterialFamily(packageId, prefix, rootValues, options?)` authors the 17-slot `WATER_MATERIAL_FAMILY_KEYS` flat material family (`root`, `instance`, `river`, `lake`, `ocean`, `custom`, `river-to-lake`, `river-to-ocean`, `-lod` variants, `far`, `hlod`, `water-info`, `underwater`, `custom-underwater`); stock GUIDs and lazy packs ship on `WaterContent` (`@forgeax/engine/water/content`), and `waterMaterialFamilySlots` maps a body kind to its slot references.

Key material, shader hook, and optical contracts:
- **Custom WGSL Shader Hooks & Stock Textures (`WaterMaterialFamilyOptions`)**: Pass optional `{ stockTextures, surfaceModule, deformationModule, branchModules }` to `buildWaterMaterialFamily` (`stockTextures: true` auto-binds stock `WaterContent.textures` & `WaterContent.sampler` for any omitted texture keys):
  - `surfaceModule` (default `DEFAULT_WATER_SURFACE_MODULE` = `'forgeax_material::water_surface'`): non-empty WGSL `#define_import_path` module identifier exporting `fn evaluate_surface(input: SingleLayerWaterSurfaceInput) -> SingleLayerWaterSurfaceData`.
  - `deformationModule` (default `DEFAULT_WATER_DEFORMATION_MODULE` = `'forgeax_material::water_deformation_default'`, applied to wave-deformed branches): non-empty WGSL `#define_import_path` module identifier exporting `fn deform_water_vertex(input: WaterDeformationInput) -> WaterDeformationOutput` (15-input `water-deformation/1` contract).
  - `branchModules`: optional per-branch overrides on the **14 Single-Layer Water surface branches** (rejecting `'water-info'`, `'underwater'`, and `'custom-underwater'`).
- **Beer-Lambert & Schlick Phase Optics**: `absorptionPerM`, `scatteringPerM`, `waterAlbedo`, `phaseG`, `colorScaleBehindWater`, `maximumOpticalDistanceM`, `roughness`, `fresnelRoughness`, `specular` (deriving physical dielectric IOR), `refractionPixelNormalStrength`, and `refractionDepthBias`. Hardware opaque-depth samples (`water-no-water-raw-depth`) with active-viewport `0.55`-texel guard clamping reject foreground objects above the water surface and prevent sub-viewport refraction bleed.
- **Vertex Mapping, Dynamic Bounds & Exclusion Clipping**: `waterVertexMapping` enables WaterInfo vertex height mapping on near/transition surfaces (disabled on `-lod`, `far`, `hlod`, and `custom`). `waterDynamicBoundsClip` clips post-WPO fragments against dynamic WaterInfo bounds, while up to 4 per-draw body-filtered 3D OBB `WaterExclusionVolume` slots clip excluded interior fragments and suppress underwater post-processing inside drydocks.
- **Three-Channel Foam & Physical Neutral Default**: Shoreline depth foam (`sceneDepthFoamAmount`, `sceneDepthFoamWidthM`, `foamDepthMinimumM`), contact/fluid foam (`contactFoamAmount`, shared `FoamRT` / fluid field), and Gerstner crest compression foam (`surfaceCrestFoamAmount`, `surfaceCrestFoamCompressionMinimum`, `surfaceCrestFoamCompressionRange`) are shaped by `foamPower`, `foamBoost`, `foamHeightBias`, `foamContrast`, `foamRoughness`, and linear HDR additive `foamEmissiveColor` (defaulting to physical neutral `[0, 0, 0]`) whenever `waterFoamTexture` is bound.
- **Camera Post-Processing & Immersion**: `Camera.postProcessing` (default `true`) gates underwater post-processing (`underwaterSettings`); disabling it resets view immersion to the `-0.01 m` outside sentinel while keeping visual underwater intent, geometric intersection, and gameplay audio immersion events decoupled.
