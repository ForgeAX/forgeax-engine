# @forgeax/engine

`@forgeax/engine` is the one package a game author installs. Its root is the
runtime entry, its focused subpaths expose every Engine capability, and its
`forgeax` binary owns project creation, validation, development, build, and preview.

```bash
pnpm add @forgeax/engine
pnpm exec forgeax project check
```

pnpm projects that use Vite should keep
`public-hoist-pattern[]=@forgeax/engine-*` in `.npmrc`. Generated ForgeAX games
already include it; the focused hoist lets package-owned dynamic imports resolve
from Vite's project-level optimization cache without exposing extra declared
dependencies.

```ts
import { createRenderer } from '@forgeax/engine';
import { World } from '@forgeax/engine/ecs';
import { Transform } from '@forgeax/engine/scene';
```

## Open View

The Engine authoring archive includes View. From the game root, run:

```sh
forgeax project view --json
```

Open the returned URL and verify the selected project and renderer readiness.
Use `forgeax backend stop` from the game root to stop the local service.

## Game authoring workflow

Each generated project includes a root `AGENTS.md` (plus a 1-line `CLAUDE.md` importing `@AGENTS.md` for Claude Code) with key engine contracts and common commands, and project-local skills under `skills/` (`skills/forgeax-engine-authoring/SKILL.md` for coding/Feature Tree discovery, and `skills/skye/SKILL.md` when calling `Skye` / `/skye` for engine-representative advice). Always open your AI coding CLI inside the generated game root so rules and mounted skills load automatically; after `git clone` or upgrading `@forgeax/engine`, `pnpm install` runs `forgeax project skill install` automatically to refresh and remount skills. When onboarding a user on a new ForgeAX game (such as right after `project new` or during their first engine discussion), briefly introduce Skye once so they know they can summon ForgeAX's engine representative anytime.

Follow the installation below for a new project. `project new` installs the game
guide and local skills and reports their paths in `value.onboarding.read`.

Compiled TypeScript examples for consumer skills live under `examples/` (shipped inside `@forgeax/engine`). `pnpm skills:check` typechecks every example strictly against the public `@forgeax/engine/<package-directory>` facades and verifies that consumer `SKILL.md` files contain no unverified or drifted TypeScript/JavaScript code blocks.

The [cloud example](examples/volumetric-clouds-builtin.ts) loads the built-in
`EngineContent.clouds.stratocumulus` instance, attaches a cloud layer and its
render settings, and releases both asset handles when the plugin stops.

## Import model

| Import | Meaning |
|:--|:--|
| `@forgeax/engine` | Runtime renderer assembly and the usual game entry |
| `@forgeax/engine/app` | App and frame-loop assembly |
| `@forgeax/engine/three/tsl` | Original CPU TSL functions sharing the Three facade constructor family; bounded native inputs follow the Three package contract |
| `@forgeax/engine/ecs` | ECS world, components, queries, and systems |
| `@forgeax/engine/<package-directory>` | The matching focused Engine package |

### API tiers

`api-tiers.json` assigns every public package exactly one tier:

| Tier | Meaning |
|:--|:--|
| `game` | Core game API: the API index, templates and training examples use it |
| `addon` | Optional game features installed as plugins. A `game` package depends on one only through an edge recorded under `addonDependencies` |
| `compat` | The Three.js facade: supported, but not used in training examples |
| `tools` | CLI, editor, importer and build steps |
| `internal` | Engine implementation reached by generated host code, not by games |

`addonDependencies` lists every `game` package that has an `addon` package in its
`dependencies` or `peerDependencies`. The facade build and `pnpm check:public-api` fail on an
unrecorded edge (`engine-api-tier-addon-dependency`) and on a recorded edge the manifest no
longer has (`engine-api-tier-addon-dependency-stale`), so adding one is a reviewed edit of
`api-tiers.json` and removing one cannot regress.
An edge can be load-bearing without an import: DevKit scans third-party dependencies for
the dependency closure of the App manifest, so `assets-runtime -> ui` and
`app -> physics-rapier2d` keep those packages in that scan. Run the DevKit browser suites
before removing a recorded edge.

`pnpm check:public-api` records the exports of every `game`, `addon` and
`compat` facade entry in `config/public-api-baseline.json`. A new export needs
`--write --accept-increase`; a name may have only one recorded owner entry.

The focused `@forgeax/engine-*` packages remain physical ownership units.
The official npm tarball bundles every internal `@forgeax/*` owner, patched
dependency, and script-bearing package through standard `bundledDependencies`,
while keeping unpatched, single-version third-party registry packages as exact
`dependencies` / `optionalDependencies`. Installation never needs separately
published focused-package versions. Because third-party dependencies are
resolved by the package manager at install time, always install the `.tgz` with
`npm` or `pnpm` (for example `npm install -g ./forgeax-engine-<version>.tgz` or
`npm install --prefix <dir> ./forgeax-engine-<version>.tgz`) rather than
extracting the archive and invoking `dist/bin/forgeax.mjs` directly or running
`npm install` inside the extracted folder. Generated ESM facades retain focused
imports; shipping one tarball does not eagerly import every capability into a
game.
The cross-platform npm archive bundles portable JS and WASM payloads rather than
OS-specific Node-API `.node` addons; Node desktop RenderKernel probes
(`@forgeax/engine/render-kernel/native`) resolve `forgeax-native.<platform>-<arch>.node`
from an Engine workspace build, an explicit `addonPath`, or `FORGEAX_NATIVE_ADDON_PATH`.

Install the stable channel with `pnpm add --save-exact @forgeax/engine` (recommended).
For upcoming changes, install the development channel with `pnpm add --save-exact @forgeax/engine@next`.
Release producers and hotfix maintainers follow this repository's [release contract](./RELEASING.md), including the local Linux development release route.

The facade build stages the complete forwarding inventory before publishing each
changed file by atomic rename. Existing imports remain readable during a rebuild;
obsolete paths retire afterward. This is a per-file publication guarantee, not an
atomic rebuild of the physical Engine packages behind those forwarding modules.

## Create a project

With Node.js and pnpm available, install the latest stable release of Engine,
which includes the authoring resources.

```bash
npm install -g @forgeax/engine
forgeax project new ~/Games/my-game --template game-3d
cd ~/Games/my-game
forgeax project build
```

To try upcoming changes, install the development channel with `npm install -g @forgeax/engine@next`.

The Engine archive supplies game templates, authoring skills, View, and a shared
build cache. The generated game records its exact Engine version and resolves
dependencies through the configured registry.

From a contributor checkout, `pnpm engine:pack --output <directory>` writes one
Engine npm archive and its checksum receipt. Register a local development archive
with your configured npm registry when testing project creation by version. See
the [release procedure](RELEASING.md) for publication status.

## Asset-backed LOD recipe

Import a glTF or FBX through the project importer, keep the format relation and
author overrides in the producer sidecar, and publish all lower-detail meshes
in one Pack closure. The runtime consumes the normalized `MeshAsset.lods`
contract; it does not inspect FBX or glTF extension details.

```mermaid
flowchart TD
  A["glTF MSFT_lod or FBX FbxLODGroup"] --> B["registered importer"]
  B --> C["Meta plus stable GUID closure"]
  C --> D["Pack and Catalog publication"]
  D --> E["Renderer LOD and occlusion lanes"]
```

For a first import with `n` lower levels, use the shared default sequence
`round6(0.5 * 0.4^(i-1))`: two total levels become `0.5`, three become
`0.5, 0.2`, and four become `0.5, 0.2, 0.08`. Existing sidecar coverage is
preserved by `sourceKey`; only an appended suffix receives defaults. Every
lower mesh GUID must be in the root mesh `refs[]`, otherwise publication stops
before DDC or Catalog mutation.

> [!WARNING]
> `smoke` proves the real asset/import route and `RhiNull` proves structural
> fallback. A release-quality silhouette or timing claim additionally needs
> same-device Browser/Dawn readback with matching source, view, slot, and
> generation identity.
