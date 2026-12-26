<!-- LANG-SWITCH -->
**Language**: **English** · [简体中文](README.zh-CN.md)

# ForgeAX Empty Game

This project pins one dependency for the Engine and its authoring tools, `@forgeax/engine`. See [AGENTS.md](AGENTS.md) for quick references and commands. Open your AI coding CLI inside this game root so `AGENTS.md`, `CLAUDE.md`, and project skills load automatically; call `Skye` (`/skye`) whenever you want engine-representative advice or project diagnosis.

This is the Engine's minimal authoring starting point: one asset directory, one native scene Pack with zero entities, and an extensible plugin-composition entry.
It supplies neutral initial content for 2D and other game types.
Add each behavior as a native Cordis Plugin under `assets/` and declare the
project entry in `forge.json#roots`; runtime composes everything through that entry.

> [!NOTE]
> The default scene retains the asset chain with zero entities. No camera is a valid state, not an error. Logic and UI run normally; the game can declare cameras, renderable entities and other capabilities when needed.

```bash
pnpm exec forgeax project check --json
pnpm exec forgeax dev start
pnpm exec forgeax project play scripts/playthrough.mjs --json
pnpm test
pnpm exec forgeax project build --json
pnpm typecheck
pnpm exec forgeax project package --output release/empty-game-web.zip --json
```

## Optional View

From the game root, run `pnpm exec forgeax project view --json`. Open the returned URL and confirm the selected project.

## Project Boundaries

| Path | Responsibility |
|:--|:--|
| `forge.json` | Authoritative project identity, default scene and persistent plugin composition. |
| `assets/` | Sole content root for scenes, `*.pack.ts`, `*.pack.json`, external files and their `.meta.json`. |
| `assets/__tests__/` | Vitest tests beside authored source. |
| `assets/world/world.scene.pack.json` | Directly loadable zero-entity scene asset for 2D and other game types. |

Builds regenerate `pack-index.json`, cooked packages, DDC and `dist/` from authored
source. External images, glTF, fonts and audio retain stable identity in sibling
`.meta.json` files. Prefer `*.pack.ts` for procedural GUIDs, dependencies and outputs; reusable logic belongs in ordinary `lib.ts`.

After building, `forgeax project package --format web-zip` includes root `README.md` (and optional `docs/feedback.md` if present) verbatim. Keep secrets out of any bundled markdown file.

The plugin defined in `assets/scene-owner.pack.ts` instantiates the default scene; its configuration retains the scene GUID.
