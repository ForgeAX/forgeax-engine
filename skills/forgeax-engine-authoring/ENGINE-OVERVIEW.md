# Engine overview: capabilities and defaults

Quick map of `@forgeax/engine` capabilities, [Feature catalog](references/feature-catalog.md) routes, and key defaults. Read only 2–3 task-relevant feature docs and batch lookups into 1–2 `pnpm exec forgeax api Sym1 Sym2 ...` (or `--search <term>`) calls. Full symbol lists also live in [API index](references/api-index.md).

## Capability map

| Game need | Key APIs | Feature Tree ID |
|:--|:--|:--|
| Loop, input, plugins | App host, `InputSnapshot`, Cordis plugins, `forge.json` roots | `core.app.runtime`, `core.input.actions`, `core.plugin.lifecycle` |
| ECS & hierarchy | `World`, `Update`/`FixedUpdate`, resources, `Transform` | `core.ecs.world`, `core.scene.hierarchy` |
| Pipeline, lights, sky, fog, post, AA, reflections | `Camera`, `DirectionalLight`, `Atmosphere`, `Skylight`, `Fog`, `VolumetricFog`, `LocalExposure`, `AmbientOcclusion`, SSR, `PlanarReflection`, `ReflectionProbe`, TemporalUpscaler/TAA/MSAA/SMAA/FXAA | `rendering.render.pipeline`, `rendering.render.lighting.*`, `rendering.render.reflections.*`, `rendering.render.post-processing` |
| Volumetric clouds | `VolumetricCloudLayer`, `VolumetricCloudRendering`, `EngineContent.clouds`, `Materials.volume.cloud` | `rendering.render.lighting.volumetric-clouds` |
| Water (oceans, lakes, rivers, pools) | Standalone `createWaterMaterialAsset` or `WaterZone` + `WaterBody` + `WaterContent` (auto-enabled by DevKit) | `rendering.water.single-layer` |
| Terrain heightfields | `Terrain`, `terrainWeightsFromSlopeHeight`, `terrainSampleWorld`, `scatterOnTerrain`, optional `surfaceWgsl` | `rendering.terrain.heightfield` |
| Materials & WGSL shaders | `Materials.standard/surface/unlit/lambert/decal`, `GpuTextures.bakePbr/bake2D/bakeScalar/bakeStudioEnvironment`, `surfaceWgsl`/`surfaceModule` | `rendering.render.materials`, `rendering.shader.surface` |
| Sync primitives & batching (0 WASM) | `@forgeax/engine/geometry`: primitives, `transformGeometry`, `orientGeometryBetween`, `GeometryBatcher`, `InstanceBatcher`, `MeshBuilder` | `assets.geometry.primitives` |
| Hard-surface solids & foliage | `@forgeax/engine/modeling`: `loadModeling` + `modelingScope` (`Solid` ops, `m.join()`, 6 spatial checks, interleaved `MeshAsset`); 0-WASM foliage (`createGrassTuftGeometry`, `buildBranchSkeletonGeometry`, `createRibbonGeometry`, `scatterOnLobeField`, `transferLobeFieldNormals`); legacy `/edit` | `assets.modeling.procedural`, `assets.modeling.foliage` |
| Packs, assets & importers | `*.pack.ts`, `AssetRegistry`, glTF/FBX/image/mesh import | `assets.pack.pipeline`, `assets.runtime.registry`, `assets.gltf.import`, `assets.fbx.import` |
| Animation, physics, nav, VFX, audio, UI, 3D text | Skin/IK/morphs, Rapier 3D (`moveAndSlide`), Catmull-Rom/NavMesh, GPU VFX, Web Audio, `UiAsset`/`mountUi`, MSDF `GlyphText`/`OffscreenCanvas` | `simulation.*`, `core.scene.paths`, `assets.geometry.navmesh`, `rendering.vfx.particles`, `rendering.font.text` |
| Debug, picking, RHI, CLI | Debug Draw, `pick`/`pickVertex`, `.rhitape` capture/timing, `forgeax project build/check/play`, `dev look` | `rendering.render.debug-draw`, `core.runtime.picking`, `tooling.rhi-debug.capture`, `tooling.devkit.cli` |

## Engine boundaries and defaults

- **Sun & shadows**: First shadow-casting `DirectionalLight` (else first) drives CSM and `Atmosphere`. `DirectionalLight.sourceAngle` (deg, default `0.5357`) controls sun disc, specular lobe, and PCSS penumbra. Other directionals cast no shadows.
- **No 3D sprites / Phong / Toon / `toneMapped: false`**: Rotate an unlit quad for billboards; use `Materials.standard/surface/unlit/lambert` or `surfaceWgsl`; tonemapping lives on `Camera`.
- **Colors & instancing**: `Lines` has no per-vertex color; `Instances` supports per-instance linear RGB `colors` (`3*N` -> `input.instanceColor`), `customData`, and `randomSeed`.
- **Surface shaders**: Use `deform_vertex` for vertex displacement (no raw sun/sky bindings; use `@forgeax/engine/water` for water).
- **Fog & Atmosphere**: When `Atmosphere.heightFogContribution > 0`, keep sunny `Fog.color: [0, 0, 0]` (use `Fog.directionalInscatteringLuminance` for sun-side forward scatter). `near`/`far` apply only to linear fog; use `Fog.startDistance` for exponential height fog.
- **Pointer lock & imports**: Canvas click takes pointer lock by default (`gameHost.setPointerLockAllowed(false)` disables). Always import from `@forgeax/engine/<facade>` (`EntityHandle` from `/ecs`; `AssetHandle`, `MeshAsset`, `TextureAsset`, `srgbToLinear` from `/types`).
