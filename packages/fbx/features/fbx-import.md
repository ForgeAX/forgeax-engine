# FBX Scene & Skinning Import

## Overview

`@forgeax/engine/fbx` imports binary and ASCII Autodesk `.fbx` models, hierarchies, PBR/Phong-mapped materials, skeletal skins, animation clips, and LOD groups via `ufbx` compiled to WebAssembly, normalizing units and axes into ForgeAX Pack assets.

## Minimal Usage

Place `character.fbx` and a sibling `character.fbx.meta.json` (`"importer": "fbx"`) under `assets/`, then cook and verify with `pnpm exec forgeax asset verify --json`:

```ts
import * as fbx from '@forgeax/engine/fbx';

void fbx;
```

## Parameters & Defaults

| Aspect | Behavior | Notes |
|:--|:--|:--|
| Parser backend | Embedded `ufbx` WASM (`packages/fbx/pkg/fbx-wasm.wasm`) | Self-contained build-time parsing with no external native FBX SDK dependency |
| Units & axis normalization | Normalized to right-handed Y-up meters | Converts centimeters/Z-up authoring files into ForgeAX meters and `+Y` up |
| Hierarchies, skins & LODs | Emits cooked `MeshAsset`, `MaterialAsset`, `AnimationClip`, and `SceneAsset` sub-assets | Preserves multi-level FBX `LODGroup` children and skeletal bind poses |
| `importSettings.meshCollision` | Default `false` | Optional build-time collision cooking for static/convex physics shapes |

## Limits & Diagnostics

- External textures referenced by `.fbx` must live inside the Pack's asset root (relative paths) so dependency closure and DDC keys stay valid.
- Inspect `AssetEvidence` (`packageUrl`, `notCooked`, `stale`, `unknown`) and `forgeax asset inspect <guid> --json` on import failures.
- See `packages/fbx/README.md` for parity details and CLI FBX inspection flags (`@forgeax/engine/fbx/cli-fbx`).
