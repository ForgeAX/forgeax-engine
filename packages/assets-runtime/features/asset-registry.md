# Runtime AssetRegistry & Hot Catalog

## Overview

`@forgeax/engine/assets-runtime` owns the runtime `AssetRegistry`, GUID-based asset loading (`assets.load`), procedural runtime registration (`assets.create`), reference-counted teardown (`assets.release`), and live `CatalogSource` hot-update subscriptions.

## Minimal Usage

```ts
import { AssetRegistry } from '@forgeax/engine/assets-runtime';

const assets = new AssetRegistry();
// Load a cooked asset by GUID, inspect detached content, and release on teardown:
// const handle = (await assets.load(guid, 'material')).unwrap();
// const material = assets.read(handle).unwrap();
// assets.release(handle).unwrap();
void assets;
```

## Parameters & Defaults

| API / Contract | Role | Semantics |
|:--|:--|:--|
| `assets.load(guid, kind, { signal }?)` | Load cooked asset by GUID | Returns `Result<AssetHandle, AssetError>`; release handles in plugin `ctx.effect` teardown |
| `assets.create(value)` / `assets.replace(handle, next)` | Runtime-created assets | Registers procedural meshes/materials/textures; release on teardown, never allocate per frame |
| `assets.read(handle)` / `update(handle, patch)` / `snapshot(handle)` / `reload(handle, { conflict })` | Detached inspection & mutation | Concurrent writes surface structured `asset-write-conflict` rather than silently overwriting |
| `assets.installDecoder(kind, decoder)` | Opt-in decoder registration | Returns a plain reference-counted lease (`lease.dispose()`) for domain assets (`ui`, `navigation-mesh`, etc.) |
| `CatalogSource` / `CatalogDelta` / `subscribeCatalog` / `enumerateCatalog` | Live catalog projection | Tracks `runtimeBinding`, `generation`, and `sourceKey`; `pluginPack` and `createCatalogHotSubscription` drive `reloadAssetHost()` without breaking an editor pinned consumer |
| `AssetEvidence` (`inspect(guid)`) | Producer-owned readiness | Reports `packageUrl`, `notCooked`, `stale`, and `unknown` states; verify via `lookup/verify --guid --project --catalog --json` |

## Limits & Diagnostics

- Material assets follow the single cooked route: authored root (`Materials.*`) -> native cook -> `assets.load(guid, 'material')` -> `MeshRenderer.materials`, surfacing structured recovery errors (`material-specialization-not-cooked`, `material-parent-not-found`, `material-value-type-mismatch`, `material-reflection-binding-mismatch`).
- Loading a `SceneAsset` with `{ usage: 'render' }` discards CPU vertex/index buffers after GPU upload; omit `usage: 'render'` when CPU picking (`pickTriangle`/`pickVertex`) is needed.
- Inspect failure `.code`, `.detail`, and `.hint` or run `forgeax asset inspect <guid> --json` and repair the producer rather than adding runtime fallback hacks.
- See `packages/assets-runtime/README.md` for full decoder, streaming video, and `CatalogSource` contracts.
