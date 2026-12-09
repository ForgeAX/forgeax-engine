---
name: forgeax-engine-authoring
description: >-
  ForgeAX game authoring and capability discovery. Use when creating a project,
  selecting Engine features, or checking a playable game.
---

# ForgeAX Engine authoring

[Simplified Chinese](SKILL.zh-CN.md)

## Quick start

- **Project rules & commands**: game-root `AGENTS.md`.
- **Capabilities & defaults**: [Engine overview](ENGINE-OVERVIEW.md).
- **Import paths & signatures**: [API index](references/api-index.md) (handy before grepping `node_modules`).
- **CLI flags**: `pnpm exec forgeax help --tree --json` or `pnpm exec forgeax help <command> --json`.

Create a new project outside the Engine install by selecting a template (`game-3d` for a runnable 3D starter, `empty` for a blank starting point; omitting `--template` returns `engine-template-required`):

```bash
forgeax project new <dir> --template game-3d
forgeax project new <dir> --template empty
```

> [!NOTE]
> `game-3d` ships starter scene, physics, character, material and UI packs. Keep, adapt, replace or remove any starter folder as fits your game (update its GUID reference in `assets/world/world.pack.ts` or `forge.json` when deleting a folder).

`forgeax project new` returns `onboarding.read` pointing to the generated project's `AGENTS.md` and this skill.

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

## Topic skill routing (open on demand)

Available capabilities are enabled only when your `forge.json`, plugins, components, assets or camera settings select them. Open a skill only when you need its details:

| Need | Skill |
|:--|:--|
| Frame loop, execution tier, input, plugin assembly | `forgeax-engine-app`, `forgeax-engine-ecs`, `forgeax-engine-state` |
| Scenes, imports (glTF/FBX/textures/audio/fonts), Packs, GUID loading | `forgeax-engine-assets` |
| Procedural or editable hard-surface meshes in `.pack.ts` | `forgeax-engine-modeling` |
| PBR materials, textures, custom WGSL shaders | `forgeax-engine-material`, `forgeax-engine-shader` |
| Lighting, shadows, sky, fog, AA, post-processing, volumetric clouds | [`forgeax-engine-render-pipeline`](../forgeax-engine-render-pipeline/SKILL.md) |
| Custom volumetric cloud texture sets | [`forgeax-engine-cloud-authoring`](../forgeax-engine-cloud-authoring/SKILL.md) |
| Lakes, rivers, oceans, waves, foam, buoyancy, underwater | [`forgeax-engine-water`](../forgeax-engine-water/SKILL.md) |
| Particles, trails, ribbons, beams, GPU VFX | `forgeax-engine-vfx` |
| Rigid bodies, colliders, raycasts, character movement | `forgeax-engine-physics` |
| Pathfinding, NavMesh, avoidance | `forgeax-engine-navigation` |
| HUDs, menus, modals, portable HTML/CSS UI | `forgeax-engine-ui` |
| BGM, SFX, 3D spatial audio, buses | `forgeax-engine-audio` |
| Immediate-mode debug shapes | `forgeax-engine-debug-draw` |
| Black frame, wrong bindings, GPU pass inspection | `forgeax-engine-rhi-debug` |
| CLI commands, live dev, preview, playthrough, packaging | [`forgeax-engine-cli`](../forgeax-engine-cli/SKILL.md) |

For a full list of engine capability names, see [the capability catalog](references/feature-catalog.md) if needed.

## Visual check tips

- Use `forgeax dev look --hide-ui true --json` against a running `dev start --headless true` for quick scene screenshots while tuning lighting, materials, fog or camera framing.
- Use `forgeax asset preview --kind scene --guid <guid> --json` to render a `SceneAsset` through its authored camera without running gameplay.
- Use `forgeax project play <script> --json` when you want to verify real input, gameplay state and final frames.
- Useful things to sanity-check when inspecting a screenshot: exposure/brightness (no blown-out whites or crushed blacks), colour saturation (fog or cool `Skylight` fill can wash out colours), figure/ground contrast, camera framing/occlusion, and whether placeholder template assets were replaced as intended.

## Plugin asset authoring

Export small native behaviors from a `*.pack.ts` file and split larger implementations into regular TypeScript modules. Persistent definitions live in Packs, and `forge.json#roots` selects their GUIDs. Use `forgeax asset plugin inspect` if you need to check a plugin's `sourceKey` or definitions, and keep scene/DOM cleanup inside `ctx.effect()`.
