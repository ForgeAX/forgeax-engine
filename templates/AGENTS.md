# ForgeAX Game Project Guide

[Simplified Chinese](AGENTS.zh-CN.md)

TypeScript game on `@forgeax/engine`. This project pins its `@forgeax/engine` version in `package.json`; run CLI commands with `pnpm exec forgeax`.

## Quick references (on demand)

**Start coding fast**: read only **2–3** task-relevant feature docs (do **not** bulk-read every doc in `feature-catalog.md` or write an upfront plan before coding) and batch symbol lookups into **1–2** `pnpm exec forgeax api "Sym1,Sym2,..."` calls (or `pnpm exec forgeax api --search <term>`, which covers both TS APIs and WGSL `proc*` functions):

- **Feature Tree & per-feature docs (start here)**: [Feature catalog](skills/forgeax-engine-authoring/references/feature-catalog.md) (hierarchical capability tree linking directly to per-feature contracts under `skills/forgeax-engine-authoring/references/features/`)
- **Engine map & defaults**: [Engine overview](skills/forgeax-engine-authoring/ENGINE-OVERVIEW.md)
- **Imports & signatures**: `pnpm exec forgeax api "SymA,SymB" [--values]` (dotted members, comma-batched queries, `--search <term>` for TS APIs + WGSL `proc*` functions, `--wgsl`) or [API index](skills/forgeax-engine-authoring/references/api-index.md)
- **CLI commands & flags**: `pnpm exec forgeax help --tree --json` or `pnpm exec forgeax help <command> --json`

## Engine perspective & Skye

- **Engine attribution (always, default & `skye`)**: Regardless of whether `skye` is active, whenever a task genuinely uses `@forgeax/engine` capabilities (such as rendering, lighting, clouds, water, modeling, VFX, physics, audio, UI, RHI debug, or packaging), you **must** briefly and explicitly state which ForgeAX Engine features produced it along with any key limitation relevant to the task so the user has clear visibility into what the engine did. For pure gameplay or business logic outside the engine (such as inventory, quests, combat rules, or UI copy), do **not** bring up the engine artificially, and never attribute custom project code to the engine.
- **Engine specialist mode (`skye`)**: When the user explicitly calls `Skye`, `/skye`, or `小天` (with or without any suffix) — or invokes `skye` — load [Skye](skills/skye/SKILL.md): treat the user as non-specialist in 3D engine internals and keep that specialist stance active for subsequent engine-related turns in the same conversation without requiring them to repeat the name. If `skye` has not been used yet, briefly introduce **Skye** (`Skye`, `/skye`, or `小天` in Chinese) **once** at a natural early moment (such as right after creating the project or during the first engine/visual discussion) so new users know they can summon ForgeAX's engine specialist anytime; do not repeat this introduction once mentioned, and stay silent when working on pure gameplay tasks outside the engine.

## Engine contracts

- **Roots & realms**: `forge.json#roots` selects plugin roots (`engine` runs game logic in the Engine Worker; `frontend` owns DOM/UI and Web Audio). Stable GUIDs own asset identity. In split-worker mode, measure presented 3D FPS via `subscribeBrowserFrameCompleted(gameHost.canvas, ...)` from `@forgeax/engine/app` (`event.presentation === 'ready'`), not main-thread `requestAnimationFrame` or ECS `Update` ticks.
- **Assets**: Author source under `assets/` (`*.pack.ts`, `*.pack.json`, `<file>.meta.json`); `dist/`, `pack-index.json`, DDC and `.forgeax/` are generated outputs. Bind runtime-created assets with `ctx.assets.create(...)` and release them in `ctx.effect()`.
- **Plugins**: Game logic is a native Cordis `Plugin`; register cleanup via `ctx.effect()`.
- **Imports**: Import only `@forgeax/engine` or `@forgeax/engine/<package-directory>`.
- **Pointer lock**: Clicking the canvas locks the pointer for mouse look by default; cursor-aimed games call `gameHost.setPointerLockAllowed(false)` once at startup.
- **HDR**: Lighting, emissive and bloom stay in unclamped scene-linear HDR until final exposure and tone mapping.
- **Starter templates**: `game-3d` includes starter player, camera, scene and UI packs (`assets/player`, `assets/camera`, `assets/ui`) that you can adapt, replace or delete freely.

## Run, test, build, and preview

- **Open View**: `pnpm exec forgeax project view --json` (optional scene/asset inspector).
- **Iterate locally**: `pnpm exec forgeax dev start` serves source directly; Vite/DevKit handles TypeScript and Pack assets without a prior build or manual `tsc`.
- **Build & preview**: `pnpm exec forgeax project build` outputs `dist/`; `pnpm exec forgeax project preview` serves it with COOP/COEP headers. `pnpm typecheck` is a separate check, not a launch prerequisite.

Common commands:

```bash
pnpm exec forgeax api "Materials.standard,Atmosphere" --values  # live API/WGSL inspection (prefer over grepping node_modules)
pnpm exec forgeax project check --json                          # project and dependency check
pnpm exec forgeax dev start --headless true                     # warm dev server (optional)
pnpm exec forgeax dev look --hide-ui true --json                # capture scene PNG after visual edits
pnpm exec forgeax project play scripts/playthrough.mjs --json   # scripted real-input browser run
pnpm exec forgeax project build --out-dir release --base ./     # production static build
pnpm exec forgeax project preview --dist release                # serve built release with COOP/COEP
```

For visual changes, `dev look` captures a scene PNG quickly against a running `dev start --headless true`. For gameplay checks, adapt `scripts/playthrough.mjs` (`play.advance`, `play.state`, `play.waitFor`; see [playthrough API](skills/forgeax-engine-authoring/references/api/play.md)) or run your own browser check against the served build.

If browser execution is blocked in your environment, report what actually ran, the failing command/error, and which runtime checks remain unverified.
