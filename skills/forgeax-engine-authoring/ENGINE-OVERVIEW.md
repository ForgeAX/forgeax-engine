# Engine overview: capabilities and defaults

Quick map of what `@forgeax/engine` provides, where to look up details when needed, and key engine defaults/limits. Signatures live in the [API index](references/api-index.md).

Capabilities are enabled only when your `forge.json`, plugins, components, assets or camera settings use them.

## Capability map

| Game need | Engine capability | Skill (open on demand) |
|:--|:--|:--|
| Frame loop, input (keyboard, mouse, gamepad, pointer lock, action mapping), plugins, pause/resume | App host, `InputSnapshot`, Cordis plugins, `forge.json` roots | `forgeax-engine-app` |
| Entities, components, queries, `Update` / `FixedUpdate`, game states | ECS world, schedules, deferred commands, typed resources | `forgeax-engine-ecs` |
| Camera, sun & lights, shadows, sky, fog, HDR, tone mapping, bloom, AO, SSR, AA (MSAA/FXAA/SMAA/TAA), DoF, motion blur, decals, reflections | Standard render pipeline, camera & light components, `Atmosphere` / `SkyboxBackground`, `Fog`, camera post effects | `forgeax-engine-render-pipeline` |
| Volumetric clouds, wind-driven cloud shadows | `VolumetricCloudLayer`, cooked `cloud-material` / `cloud-material-instance` | [Render Pipeline](../forgeax-engine-render-pipeline/SKILL.md#volumetric-clouds) · [Cloud Authoring](../forgeax-engine-cloud-authoring/SKILL.md) |
| Lakes, rivers, oceans, waves, foam, underwater, surface queries, buoyancy, caustics | Water bodies, zones, Single-Layer Water material family, water simulation | [`forgeax-engine-water`](../forgeax-engine-water/SKILL.md) |
| Materials, textures, custom surface shaders | `Materials.standard / unlit / lambert`, `surfaceModule` WGSL, shader variants | `forgeax-engine-material`, `forgeax-engine-shader` |
| Primitive & procedural meshes, extrude / sweep / revolve, editable hard-surface parts | `createBoxGeometry` and siblings, `createMeshBuilder`, `createExtrusionGeometry`, modeling kernel | `forgeax-engine-modeling` |
| glTF / FBX / textures / audio / fonts, GUID loading, packs | Importers, `*.pack.ts`, `AssetRegistry`, scene instantiation | `forgeax-engine-assets` |
| Skinning, animation clips, graphs, IK, morph targets | Animation and skin systems | `forgeax-engine-assets`, `forgeax-engine-app` |
| Rigid bodies, colliders, raycasts, character controller (`moveAndSlide`) | Rapier 2D / 3D physics | `forgeax-engine-physics` |
| Paths and navigation | Graph/grid navigation, static NavMesh, path following | `forgeax-engine-navigation` |
| Particles, sparks, fire, smoke, trails, ribbons, beams | CPU `Points`/`Lines` fields; GPU VFX (burst, billboard, mesh, ribbon, trail, beam) | `forgeax-engine-vfx` |
| BGM, SFX, 3D spatial audio, buses | `AudioSource`, `AudioListener`, host Web Audio backend | `forgeax-engine-audio` |
| HUD, menus, modals, settings panels, UI assets, offline localization | `UiAsset`, `mountUi`, `UI_AUTHORING_PROFILE`, `inspectUi` | `forgeax-engine-ui` |
| Sprites, tilemaps, world-space text, video texture | Sprite / Tilemap / MSDF Text / Video | `forgeax-engine-app`, `forgeax-engine-assets` |
| Debug lines and shapes, picking | Immediate-mode Debug Draw, screen-to-entity and triangle picking | `forgeax-engine-debug-draw` |
| Black frame, wrong pixels, GPU pass inspection | RHI frame capture, replay, per-draw inspect | `forgeax-engine-rhi-debug` |
| Build, look-dev, play-test, release | `forgeax project build / check / play`, `dev look`, scripted playthrough | `forgeax-engine-cli` |

## Engine boundaries and defaults

Good to know so you don't get surprised:

- **Directional lights**: The first `DirectionalLight` with `castShadow` (otherwise the first one) is the sun: it alone casts cascaded shadows and drives the `Atmosphere`. Every other `DirectionalLight` lights the scene without shadows.
- **3D sprites**: No camera-facing `Sprite` billboards in 3D by default — rotate an unlit quad toward the camera.
- **Per-vertex / per-instance color**: No per-vertex color on `Lines` and no per-instance color on `Instances`; use separate materials when different colors are needed.
- **Material models**: No Phong or Toon model built in; use `Materials.standard` (with roughness/metallic), `Materials.unlit`, `Materials.lambert`, or a custom `surfaceModule`.
- **Tone mapping**: Configured per camera, not per material (no `toneMapped: false`).
- **Surface shaders**: Cannot displace vertices (update vertex buffers with `assets.writeRange`) and do not receive separate sun/sky bindings directly (lighting comes from the material model; for standalone water-like surfaces use `model: 'single-layer-medium'`).
- **Fog**: Applied analytically in linear HDR; the same hex color can look brighter in Three.js (which applies fog after tone mapping), so author a darker fog color if porting values.
- **Pointer lock**: Clicking the canvas takes pointer lock by default; cursor-aimed games call `gameHost.setPointerLockAllowed(false)` once.
- **Imports**: Always import from `@forgeax/engine` or `@forgeax/engine/<package-directory>`.
