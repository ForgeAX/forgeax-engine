---
name: forgeax-engine-assets
description: >-
  ForgeAX authoring-to-runtime asset route with GUID identity and producer-owned recovery.
  Use when authoring, importing, cooking, loading, validating, or repairing any game asset.
---

# forgeax-engine-assets

[Simplified Chinese](SKILL.zh-CN.md)

## Asset authority and GUID identity

Pack sources (`*.pack.ts` / `*.pack.json`) and imported source files plus `.meta.json` own authored authority. Import and native cook produce validated artifacts; DDC is disposable cache; Catalog is a runtime projection.

- Derive deterministic GUIDs via `AssetGuid.format(AssetGuid.derive(packageId, sourceKey))` (`@forgeax/engine/pack/source`).
- Every `sourceKey` must use **lowercase kebab-case** path segments (e.g. `'mesh/stone-bridge'`, `'material/wet-stone'`, `'plugin/engine'`).
- Load assets by GUID through `assets.load(guid, kind)` and release caller references via `assets.release(handle)` inside plugin `ctx.effect` teardown.
- For runtime-generated assets (procedural meshes, textures, materials created during play), call `assets.create(...)` and release in `ctx.effect` teardown; never create handles per frame.

## Engine Content library

Built-in engine assets live under `@forgeax/engine/content` (`packages/engine/content/assets/`). Mount them in `forge.json`:

```json
{
  "assetLibraries": ["@forgeax/engine/content"]
}
```

Import stable GUID constants from `@forgeax/engine/content` (base library, zero water dependency) or `@forgeax/engine/water/content` (optional Water domain):

| Catalog | Export | Built-in assets |
|:--|:--|:--|
| Base meshes | `EngineContent.meshes` | `cube`, `sphere`, `cylinder`, `cone`, `torus`, `capsule`, `plane`, `quad`, `nine-slice-quad`, `triangle` (unit `[-0.5, 0.5]` bounds) |
| Base material & texture | `EngineContent.materials.default`, `EngineContent.textures.checker`, `EngineContent.samplers.checker` | Mipmapped checker Standard material, texture, and 16x anisotropic repeat sampler |
| Starter audio | `EngineContent.sounds` | `jump`, `land`, `step-1`, `step-2`, `step-3`, `pickup`, `confirm`, `cancel`, `hit`, `error` (`kind: 'audio'`) |
| Volumetric clouds | `EngineContent.clouds` | `material` (UE `M_SimpleVolumetricCloud`-aligned 3D procedural cloud material) + presets `cumulus`, `stratocumulus`, `overcast`, `wispy` (`cloud-material-instance`), plus `SIMPLE_VOLUMETRIC_CLOUD_PARAMETERS` |
| Water (opt-in) | `WaterContent` (`@forgeax/engine/water/content`) | `materials` (`ocean`, `ocean-surf`, `lake`, `river`, `far`, `water-info`, `underwater`, `*-lod`), GPU-generated `textures` (`normal`, `foam`, `foam-normal`, `surf-foam`, `river-diffuse`, `river-normal`, `noise`, `volume-noise`, `impulse-noise`), and `sampler` |

Library sources are read-only; copy a Pack into a project asset root to fork its source. Library errors: `project-asset-library-unresolved` (missing package/binding) and `project-asset-library-invalid` (invalid manifest `assetRoot`).

## ScriptablePack authoring route

A ScriptablePack (`*.pack.ts`) exports `definePack({ schemaVersion: '2.0.0', packageId, name, plugins?, sceneComponents?, build })`:
- Declare `plugins: true` when exporting `engine` / `build` root plugins (export plugin objects and bind their GUIDs in `forge.json#roots`).
- Declare `sceneComponents: [...]` for every ECS component serialized inside `SceneAsset` entities.
- Procedural textures: use `textureFrom` / `normalFromHeight` (`@forgeax/engine/pack/source` or `@forgeax/engine/image`) with explicit `colorSpace: 'srgb'` for albedo/emissive and `'linear'` for normal/metallicRoughness/occlusion, plus `mips: true`.
- GPU-generated textures: use `gpuTextureOutputs` (`@forgeax/engine/pack/source`) for byte-free runtime generation.
- Validate packs and closure with `pnpm exec forgeax asset verify --json` and `asset list --json`.

## View Pack parameters

Declare editable `parameters` on `definePack` (scalar, boolean, vector, color, enum) with deterministic JSON-literal defaults so ForgeAX View can inspect and override values without mutating Pack source code; `build({ values })` receives validated parameter values.

## Volumetric cloud assets

Mount `EngineContent.clouds` directly on `VolumetricCloudLayer` (no custom WGSL required), or instantiate custom parameter overrides against `EngineContent.clouds.material`:
- Built-in preset: `{ material: EngineContent.clouds.material, materialInstance: EngineContent.clouds.cumulus }` (or `stratocumulus`, `overcast`, `wispy`).
- Custom instance of built-in cloud material: `Materials.volume.cloudInstance({ material: EngineContent.clouds.material, parameters: SIMPLE_VOLUMETRIC_CLOUD_PARAMETERS, overrides: { coverage: 0.6, extinctionPerMeter: 0.005 } })`.
- Custom WGSL cloud program: `Materials.volume.cloud({ model: { kind: 'program', source: 'cloud.wgsl' }, parameters })` with `cloud.wgsl` placed beside the `.pack.ts` file.

See [Render Pipeline: Volumetric clouds](../forgeax-engine-render-pipeline/SKILL.md#volumetric-clouds) for `VolumetricCloudLayer` fields and bounds, and [Cloud texture authoring](../forgeax-engine-cloud-authoring/SKILL.md) for custom 4-texture sampled programs.

## Lighting and material assets

- `MaterialAsset`: authored root (`Materials.standard`, `Materials.surface`, `Materials.unlit`, `Materials.decal`, `Materials.postProcess`, `Materials.lightFunction`) -> cooked artifact -> `assets.load(guid, 'material')` -> `MeshRenderer.materials`.
- `SpotLight.iesProfile` / `PointLight.iesProfile` / `RectAreaLight.iesProfile`: build-time cooked `IesProfileAsset` loaded by GUID (no runtime parser).
- `SpotLight.cookie` / `RectAreaLight.sourceTexture`: ordinary 2D `TextureAsset` loaded by GUID.
- Recovery: inspect structured error `.code`/`.detail`/`.hint` or `asset inspect <guid> --json`, repair the source/producer, and rebuild/re-cook rather than creating app-local fallbacks.
