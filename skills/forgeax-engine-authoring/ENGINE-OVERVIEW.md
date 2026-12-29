# Engine overview: capabilities and defaults

Quick map of what `@forgeax/engine` provides, where to look up details in the [Feature catalog](references/feature-catalog.md), and key engine defaults/limits. Start coding fast: read only 2–3 task-relevant feature docs (do not bulk-read every doc in `feature-catalog.md`) and batch symbol lookups into 1–2 `pnpm exec forgeax api "Sym1,Sym2,..."` calls (or `pnpm exec forgeax api --search <term>`, which covers both TS APIs and WGSL `proc*` functions). Complete per-domain symbol coverage also lives in the source-generated [API index](references/api-index.md).

Capabilities are enabled only when your `forge.json`, plugins, components, assets or camera settings use them.

## Capability map

| Game need | Engine capability | Feature Tree ID (`references/feature-catalog.md`) |
|:--|:--|:--|
| Frame loop, input (keyboard, mouse, gamepad, pointer lock, action mapping), plugins, pause/resume | App host, `InputSnapshot`, Cordis plugins, `forge.json` roots | `core.app.runtime`, `core.input.actions`, `core.plugin.lifecycle` |
| Entities, components, queries, `Update` / `FixedUpdate`, game states | ECS world, schedules, deferred commands, typed resources | `core.ecs.world`, `core.scene.hierarchy` |
| Camera, sun & lights, shadows, directional light shafts (occlusion & radial sun-shaft bloom), sky, fog, HDR, tone mapping, bloom, AO, SSR, planar reflections, probes, AA (TSR/TAA/MSAA/SMAA/FXAA/MSAA_FXAA), DoF, motion blur, decals | Standard render pipeline, camera & light components, `Atmosphere` / `SkyboxBackground`, `Fog`, camera post effects | `rendering.render.pipeline`, `rendering.render.lighting.*`, `rendering.render.reflections.*`, `rendering.render.post-processing` |
| Volumetric clouds, cloud shadows and sky occlusion | `VolumetricCloudLayer`, `VolumetricCloudRendering`, `EngineContent.clouds` and programmable Volume materials | `rendering.render.lighting.volumetric-clouds` |
| Oceans, lakes, rivers, pools, fountains, stepped basins, waves, foam, underwater, surface queries, buoyancy | Single-Layer Water: standalone `createWaterMaterialAsset` on any `MeshRenderer`, or full `WaterZone` + `WaterBody` (`ocean`/`lake`/`river`) + `WaterContent` (auto-enabled by DevKit) | `rendering.water.single-layer` |
| Outdoor landscapes, cliffs, multi-biome splat heightfields, prop grounding & scatter | `Terrain`, `terrainWeightsFromSlopeHeight`, `terrainSampleWorld`, `scatterOnTerrain`, per-layer `triplanar`/macro anti-tiling, crack-free section LOD, optional `surfaceWgsl` | `rendering.terrain.heightfield` |
| Materials, GPU procedural textures, custom surface shaders | `Materials.standard / surface / unlit / lambert / decal`, `GpuTextures.bakePbr` (tileable PBR & `fs_pbr_alpha` cutout maps) / `bake2D` / `bakeScalar` / `bakeStudioEnvironment`, inline `surfaceWgsl` & cooked `surfaceModule` (`api/render.md`) | `rendering.render.materials`, `rendering.shader.surface` |
| Sync mesh primitives, Platonic polyhedra, TRS/between transforms, batching | `@forgeax/engine/geometry` (sync, zero-WASM): primitives, Platonic solids, `transformGeometry`, `orientGeometryBetween`, `GeometryBatcher`, `InstanceBatcher`, `MeshBuilder`, `readMeshTriangles` (`api/geometry.md`) | `assets.geometry.primitives` |
| Hard-surface solids, foliage/branching/ribbons, parametric grids, scatter, normal transfer, NURBS, auto-UVs | `@forgeax/engine/modeling` (`loadModeling` core-only + `modelingScope` for stateless Rust-resident `Solid` ops, `sweep`/`shell`/`inset`/`bevel`, `m.join()` vs `.add()`/`.cut()`, `FaceDir`, 6 spatial checks, interleaved `MeshAsset`; zero-WASM foliage/surface helpers incl. `createRibbonGeometry` `pivot: 'top'`, `buildBranchSkeletonGeometry`, `scatterOnLobeField`, `transferLobeFieldNormals`; legacy `model()`/`sel`/`rig` + `loadModelingFull()` at `@forgeax/engine/modeling/edit`; `/surface`, `/recipes`, `/bake`) | `assets.modeling.procedural`, `assets.modeling.foliage` |
| glTF / FBX / textures / audio / fonts, GUID loading, packs | Importers, `*.pack.ts`, `AssetRegistry`, scene instantiation | `assets.pack.pipeline`, `assets.runtime.registry`, `assets.gltf.import`, `assets.fbx.import` |
| Skinning, animation clips, graphs, IK, morph targets | Animation and skin systems | `simulation.animation.skeletal` |
| Rigid bodies, colliders, raycasts, character controller (`moveAndSlide`) | Rapier 3D physics | `simulation.physics.rigid-body` |
| Paths and navigation | Saved Catmull-Rom paths, static Recast NavMesh queries | `core.scene.paths`, `assets.geometry.navmesh` |
| Particles, sparks, fire, smoke, trails, ribbons, beams | CPU `Points` fields; GPU VFX (burst, billboard, mesh, ribbon, trail, beam) | `rendering.vfx.particles` |
| BGM, SFX, 3D spatial audio, buses | `AudioSource`, `AudioListener`, `createSoundCuePlayer`, host Web Audio | `simulation.audio.spatial` |
| HUD, menus, modals, settings panels, UI assets, offline localization | `UiAsset`, `mountUi`, `UI_AUTHORING_PROFILE`, `inspectUi` | `simulation.ui.hud` |
| World-space 3D text & signage textures | MSDF `GlyphText` and Worker-safe `OffscreenCanvas` PBR textures | `rendering.font.text` |
| Debug lines and shapes, screen picking | Immediate-mode Debug Draw, `Pickable`/`PointerTargets`, `pick`/`pickVertex` | `rendering.render.debug-draw`, `core.runtime.picking` |
| Black frame, wrong pixels, GPU pass inspection & timing | RHI frame capture (`.rhitape`), replay, per-draw inspect & timing | `tooling.rhi-debug.capture` |
| Build, look-dev, play-test, release | `forgeax project build / check / play / package`, `dev look` | `tooling.devkit.cli` |

## Engine boundaries and defaults

Good to know so you don't get surprised:

- **Directional lights**: The first `DirectionalLight` with `castShadow` (otherwise the first one) is the sun: it alone casts cascaded shadows and drives the `Atmosphere`. Every other `DirectionalLight` lights the scene without shadows.
- **3D sprites**: No camera-facing `Sprite` billboards in 3D by default — rotate an unlit quad toward the camera.
- **Per-vertex / per-instance color**: `Lines` has no per-vertex color (use separate materials per color). `Instances` supports optional per-instance linear RGB `colors` (`Float32Array`, `3 * instanceCount`, multiplying `baseColor` and exposed as `SurfaceInput.instanceColor`), `customData`/`numCustomDataFloats`, and `randomSeed`.
- **Material models**: No Phong or Toon model built in; use `Materials.standard` (with roughness/metallic), `Materials.surface`, `Materials.unlit`, `Materials.lambert`, or a custom `surfaceModule`.
- **Tone mapping**: Configured per camera, not per material (no `toneMapped: false`).
- **Surface shaders**: Cannot displace vertices (update vertex buffers with `assets.writeRange`) and do not receive separate sun/sky bindings directly (lighting comes from the material model; for water surfaces use Single-Layer Water via `createWaterMaterialAsset` or `WaterZone`/`WaterBody` from `@forgeax/engine/water`).
- **Fog**: Applied analytically in linear HDR; the same hex color can look brighter in Three.js (which applies fog after tone mapping), so author a darker fog color if porting values.
- **Pointer lock**: Clicking the canvas takes pointer lock by default; cursor-aimed games call `gameHost.setPointerLockAllowed(false)` once.
- **Imports & handle types**: Always import from `@forgeax/engine` or `@forgeax/engine/<package-directory>` (e.g. `type EntityHandle` from `@forgeax/engine/ecs`, `type AssetHandle`, `type MeshAsset`, `type TextureAsset`, `srgbToLinear` from `@forgeax/engine/types`).
