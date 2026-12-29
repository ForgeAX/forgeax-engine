# glTF 2.0 Scene & Material Import

## Overview

`@forgeax/engine/gltf` imports standard glTF 2.0 (`.gltf` / `.glb`) meshes, PBR metallic-roughness materials, texture coordinate transforms, skin joints, morph targets, and animation clips into cooked ForgeAX Pack assets with deterministic GUIDs.

## Minimal Usage

Place `model.glb` and a sibling `model.glb.meta.json` under `assets/`:

```json
{
  "schemaVersion": "1.0.0",
  "kind": "external-asset-package",
  "importer": "gltf",
  "source": "model.glb",
  "importSettings": { "meshCollision": false },
  "subAssets": [
    {
      "guid": "019fb7ce-3600-7000-8000-000000000101",
      "sourceIndex": 0,
      "sourceKey": "scene/model",
      "kind": "scene"
    }
  ]
}
```

## Parameters & Defaults

| Feature / Setting | Behavior | Notes |
|:--|:--|:--|
| Coordinate system & units | Right-handed Y-up, meters | Matches ForgeAX world coordinates natively without handedness conversion |
| PBR materials & extensions | Base color, metallic-roughness (G=roughness, B=metallic), normal, occlusion (R), emissive, clearcoat, sheen, transmission, anisotropy, `KHR_texture_transform` | Per-slot UV `coordinates.set` (`0 \| 1`) and `coordinates.transform` preserve exact glTF bindings |
| `importSettings.meshCollision` | Default `false` | Set `true` to cook collision attachments for `@forgeax/engine/physics` (`Collider.mesh`) |
| Skins, morphs & animations | Imported as cooked `SceneAsset`, `SkinAsset`, and `AnimationClip` sub-assets | Tangent morph deltas preserve 4-component handedness |

## Animation from an installed module

Run `pnpm exec forgeax asset import --path assets/model.glb --json` once for older imports when only a dependency references the animation components. The build reads skin sub-assets and the importer's `importSettings.diagnostics.hasMorphTargets` flag from project metadata. The importer sets the flag for decoded targets and removes it when a replacement mesh has none. Keep the generated metadata with its source.

## Limits & Diagnostics

- Validate imported glTF packs and inspect generated sub-asset GUIDs with `pnpm exec forgeax asset verify --json` and `asset list --json`.
- Inspect `AssetEvidence` (`packageUrl`, `notCooked`, `stale`, `unknown`) when an imported GUID fails to resolve at runtime.
- See `packages/gltf/README.md` for supported glTF extensions and pure-function parser APIs.
