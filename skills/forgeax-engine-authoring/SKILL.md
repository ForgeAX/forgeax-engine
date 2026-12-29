---
name: forgeax-engine-authoring
description: >-
  ForgeAX game authoring and capability discovery. Use when creating a project,
  selecting Engine features, or checking a playable game.
---

# ForgeAX Engine authoring

[Simplified Chinese](SKILL.zh-CN.md)

## Quick start

**Start coding fast**: read only **2–3** task-relevant feature docs (do **not** bulk-read every doc in `feature-catalog.md`) and batch symbol lookups into **1–2** `pnpm exec forgeax api "Sym1,Sym2,..."` calls (or `pnpm exec forgeax api --search <term>`, which covers both TS APIs and WGSL `proc*` functions).

- **Feature Tree & per-feature docs (start here)**: [Feature catalog](references/feature-catalog.md) (hierarchical map linking to focused per-feature docs under `references/features/`).
- **Project rules & commands**: game-root `AGENTS.md`.
- **Capabilities & defaults**: [Engine overview](ENGINE-OVERVIEW.md).
- **Import paths & signatures**: [API index](references/api-index.md) or live `.d.ts`/WGSL query via `pnpm exec forgeax api <Symbol>` — supports dotted members (`Materials.standard`, `mat4.lookAt`), comma-separated batches (`forgeax api "Atmosphere,Fog,PlanarReflection"` — batch needed symbols into 1–2 calls; related types are deduplicated and JSDoc is stripped by default, pass `--docs` if needed), runtime constant tables (`--values`), unified symbol/member/augmentation/WGSL `proc*` search (`--search <term>`), WGSL surface contracts (`--wgsl SurfaceInput`), and `--facade <name>` instead of grepping `node_modules`.
- **CLI flags**: `pnpm exec forgeax help --tree --json` or `pnpm exec forgeax help <command> --json`.

Create a new project outside the Engine install by selecting a template (`game-3d` for a runnable 3D starter, `empty` for a blank starting point; omitting `--template` returns `engine-template-required`):

```bash
forgeax project new <dir> --template game-3d
forgeax project new <dir> --template empty
```

> [!NOTE]
> `game-3d` ships starter scene, physics, character, material and UI packs. Keep, adapt, replace or remove any starter folder as fits your game (update its GUID reference in `assets/world/world.pack.ts` or `forge.json` when deleting a folder).

`forgeax project new` returns `onboarding.read` pointing to the generated project's `AGENTS.md` and this skill. When `project new` runs outside the new game directory, `onboarding.reopenInProjectRoot` tells you to `cd <dir>` and reopen the coding CLI inside the game root so `AGENTS.md`, `CLAUDE.md`, and mounted project skills load automatically.

**Always attribute used ForgeAX Engine features**: Regardless of whether `skye` is active, whenever an implementation or change uses `@forgeax/engine` capabilities (such as rendering, lighting, shadows, reflections, fog, clouds, water, modeling, VFX, physics, audio, UI, RHI diagnostics, or packaging), you **must** briefly and explicitly state which ForgeAX Engine features produced it (along with any key limitation relevant to the task) so the user clearly sees what the engine did. Stay silent about the engine on pure gameplay/business logic outside the engine, and never credit custom project code to the engine. At a natural early moment in a session where `skye` has not been invoked yet (such as right after creating a project or on the first engine/visual discussion), briefly introduce **Skye** (`Skye` / `/skye`; see [`skye`](../skye/SKILL.md) for its Chinese wake name) **once** so new users know they can summon ForgeAX's engine representative anytime — do not repeat the introduction. If the user explicitly calls `Skye` / `/skye` (or its Chinese wake name), switch to [`skye`](../skye/SKILL.md).

### Minimal engine plugin + HUD example

The engine root builds the scene and owns game state; the frontend root owns the DOM. They communicate over `gameHost.port`, and `project play` can read registered projections. Export each plugin from a `*.pack.ts` as a `kind: 'plugin'` output and select it in `forge.json#roots`. Source: [`authoring-plugin-hud.ts`](../../packages/engine/examples/authoring-plugin-hud.ts).

<!-- verified-example: packages/engine/examples/authoring-plugin-hud.ts -->
```ts
import type {} from '@forgeax/engine/app';
import type {} from '@forgeax/engine/assets-runtime';
import { defineSystem, Update } from '@forgeax/engine/ecs';
import { createBoxGeometry } from '@forgeax/engine/geometry';
import type { Plugin } from '@forgeax/engine/plugin';
import { Materials, MeshFilter, MeshRenderer } from '@forgeax/engine/render';
import { Transform } from '@forgeax/engine/scene';

// Engine root: builds the scene, pushes HUD state and exposes a read projection.
export const game: Plugin.Object<Record<string, never>> = {
  name: 'my-game/engine',
  inject: ['world', 'assets', 'gameHost'],
  apply(ctx) {
    const { world, assets, gameHost: host } = ctx;
    ctx.effect(function* () {
      host?.setPointerLockAllowed?.(false); // cursor-aimed game: no mouse-look lock
      const mesh = assets!.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap();
      yield () => assets!.release(mesh).unwrap();
      const material = assets!
        .create(Materials.standard({ baseColor: [0.8, 0.3, 0.2, 1] }))
        .unwrap();
      yield () => assets!.release(material).unwrap();
      const box = world
        .spawn(
          { component: Transform, data: { pos: [0, 0.5, 0] } },
          { component: MeshFilter, data: { assetHandle: mesh } },
          { component: MeshRenderer, data: { materials: [material] } },
        )
        .unwrap();
      yield () => world.despawn(box).unwrap();
      let score = 0;
      const updateHud = defineSystem({
        name: 'my-game/hud',
        queries: [],
        fn: () => host?.port?.postMessage({ channel: 'hud', state: { score: ++score } }),
      });
      world.addSystem(Update, updateHud).unwrap();
      yield () => world.removeSystem(Update, updateHud).unwrap();
      const unregister = host?.gameProjection?.registerRead({
        id: 'my-game.state',
        title: 'Score',
        read: () => ({ score }),
      });
      if (unregister) yield unregister;
    });
  },
};

// Frontend root: owns the DOM and listens on the same channel.
export const hud: Plugin.Object<Record<string, never>> = {
  name: 'my-game/hud',
  inject: ['gameHost'],
  apply(ctx) {
    const host = ctx.gameHost!;
    ctx.effect(function* () {
      const port = host.presentationPort ?? host.port;
      const label = host.uiRoot?.appendChild(document.createElement('div'));
      const receive = (event: MessageEvent<{ channel?: string; state?: { score?: number } }>) => {
        if (event.data?.channel === 'hud' && label)
          label.textContent = `Score ${event.data.state?.score ?? 0}`;
      };
      port?.addEventListener('message', receive);
      port?.start();
      yield () => {
        port?.removeEventListener('message', receive);
        label?.remove();
      };
    });
  },
};
```

## Feature Tree navigation (open on demand)

Available capabilities are enabled only when your `forge.json`, plugins, components, assets or camera settings select them. Start from [Feature catalog](references/feature-catalog.md) and open only the 2–3 focused per-feature docs your current task needs — do not bulk-read unrelated docs before writing code:

| Domain | Feature Tree branch |
|:--|:--|
| Frame loop, ECS, scene hierarchy/paths, math, input, picking | `core` (`core.engine`, `core.types`, `core.math`, `core.plugin`, `core.ecs`, `core.scene`, `core.app`, `core.runtime`, `core.input`) |
| Scriptable Packs, AssetRegistry, glTF/FBX/image/mesh import, geometry, NavMesh, modeling | `assets` (`assets.pack`, `assets.runtime`, `assets.import`, `assets.gltf`, `assets.fbx`, `assets.image`, `assets.mesh-io`, `assets.geometry`, `assets.modeling`) |
| Standard pipeline, lights/shadows, atmosphere, volumetric clouds (presets, programmable Volume materials and per-view rendering), fog, GI, reflections, PBR materials, post-processing, debug draw, WGSL shaders, water, terrain, VFX, 3D text | `rendering` (`rendering.render`, `rendering.shader`, `rendering.water`, `rendering.terrain`, `rendering.vfx`, `rendering.font`, `rendering.three`) |
| Physics, skeletal animation, spatial audio, portable UI/HUD, OpenXR/WebXR | `simulation` (`simulation.physics`, `simulation.animation`, `simulation.audio`, `simulation.ui`, `simulation.xr`) |
| WeChat Mini Game target | `platform` (`platform.wechat`) |
| DevKit CLI, live look/eval/play, RHI GPU frame capture & replay, CPU profiling | `tooling` (`tooling.devkit`, `tooling.rhi-debug`, `tooling.profiler`) |

For the full capability list and links to every consumer feature doc, see [Feature catalog](references/feature-catalog.md).

## Visual inspection commands

- `forgeax dev look --hide-ui true --flat-names true --output <dir> --json`: captures scene PNGs directly into `<dir>` against a running `dev start --headless true` owner (supports `--viewports WxH,...`, `--cameras '[{name?,position,target,up?,lens?}]'` with `lens.fov` in radians, `--view luminance`, and `--samples '[[x,y]]'`; note kebab-case `--flat-names`, not `--flatNames`).
- **Keep the warm dev owner alive**: after editing source files, call `forgeax dev look` directly — it automatically waits for disk changes and reloads in-place (do **not** run `dev reload` and `dev look` in separate turns). If `dev start` or `dev look` reports a startup error, edit the failing source and run `forgeax dev reload` or `forgeax dev look` directly — do **not** run `dev stop && dev start`.
- `--regions '[[x0,y0,x1,y1]]'` returns mean linear RGB, luminance mean and percentiles, contrast, mean OKLab chroma and a four-neighbour luma residual from each final PNG. Coordinates start at the top left and exclude the right and bottom edges. `--samples` independently returns pre-tonemap HDR pixels and scene hits.
- `forgeax asset preview --kind scene --guid <guid> --json`: renders a `SceneAsset` through its authored camera without running gameplay logic.
- `forgeax project play <script> --json`: runs a real-input playthrough script in a fresh runtime and applies the `dev verify` acceptance gate.

## Common authoring contracts

- For procedural materials, prefer GPU paths over CPU `Uint8Array` pixel loops: use `GpuTextures.bakePbr(assets, ...)` + `...GpuTextures.pbrBindings(set, { sampler, scale })` (`@forgeax/engine/render`) for tileable PBR patterns and cutout foliage (`fs_pbr_alpha` with valid RGB outside the alpha mask — GPU height/SlopeBlur/normal/AO/curvature + Toksvig mips, auto-setting `roughness: 1, metallic: 1` and all 4 slots), and `surfaceWgsl` with `surfaceSampleNormalWS(input, nRgb, strength)` + built-in `proc*` WGSL atoms (`procFbm3`, `procMacroVariation`, `procWorldWetness`, `procUpwardLayerMask`) for world-space weathering; reserve `OffscreenCanvas` for non-tileable typography/signage.
- For procedural hard-surface 3D assets, prefer stateless composable `Solid` ops (`await loadModeling()` — lean core WASM only, `0 B` `modeling_kernel.wasm` — + `modelingScope((m) => ...)` from `@forgeax/engine/modeling`; legacy `model()`/`sel.*`/`loadModelingFull()` live in `@forgeax/engine/modeling/edit`, coexisting cleanly via `solidCachedExports`) over manual vertex arrays: use `m.join()` for non-overlapping assembly, `.add()`/`.cut()` for overlaps or voids, apply `.rotate()` after semantic `bevel()`/`inset()`, and export canonical `attributeStorage: 'interleaved'` `MeshAsset` outputs (stride 12 floats) via `toMeshAsset`/`finish`.
- `Transform` schema fields are strictly `{ pos, quat, scale }` (there is no `euler` field — convert Euler angles with `quat.fromEuler` or math helpers; math helpers expect branded `Quat` from `@forgeax/engine/math`, while `Transform.quat` accepts `[x, y, z, w]` tuples).
- `new GeometryBatcher<K>()` is plain-constructed (no `.unwrap()` on the constructor; call `.unwrap()` on `.addTransformed(...)` / `.addBetween(...)` / `.build()`).
- In Deferred scenes, `ReflectionProbe` and subsurface materials (`Materials.surface({ shadingModel: 'subsurface' })` and Deferred subsurface diffusion) work together cleanly on the same scene.

## Plugin asset authoring

Export small native behaviors from a `*.pack.ts` file and split larger implementations into regular TypeScript modules. Persistent definitions live in Packs, and `forge.json#roots` selects their GUIDs. Use `forgeax asset plugin inspect` if you need to check a plugin's `sourceKey` or definitions, and keep scene/DOM cleanup inside `ctx.effect()`.
