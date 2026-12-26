# ForgeAX Game 3D

This project pins one dependency for the Engine and its authoring tools, `@forgeax/engine`. Start with [AGENTS.md](AGENTS.md). Open your AI coding CLI inside this game root so `AGENTS.md`, `CLAUDE.md`, and project skills load automatically; call `Skye` (`/skye`) whenever you want engine-representative advice or project diagnosis.

A small runnable third-person demo to start your game from, with a transforming red-and-blue
armored robot built by the native modeling toolchain. Click the game to lock the camera;
move with <kbd>W</kbd><kbd>A</kbd><kbd>S</kbd><kbd>D</kbd>, look with the mouse (or hold the
right mouse button), jump with <kbd>Space</kbd>, run with <kbd>Shift</kbd>, release with
<kbd>Esc</kbd>. Press <kbd>T</kbd> (touch: **Transform**) to become a truck; then
<kbd>W</kbd>/<kbd>S</kbd> throttle and <kbd>A</kbd>/<kbd>D</kbd> steer.

**Read single files on demand; do not cat the whole template.** This page is the index. Per-folder
details, deletion steps, packs, UI realms, lighting, materials and coordinates are in
[`docs/guide.md`](docs/guide.md); open only the section you need.

## Skeleton index

| Path | Purpose |
|:--|:--|
| `forge.json` | Plugin roots: `roots.engine` (game), `roots.frontend` (UI) and `roots.build` (modeling asset job). |
| `assets/game.pack.ts`, `physics.pack.json` | Engine root: composes physics and the scene. Keep. |
| `assets/world/world.pack.ts` | Scene instance; lists feature plugins by GUID. |
| `assets/scene.pack.ts` | Level: ground, obstacles, sun, sky, ambient, camera and player entities, colliders. |
| `assets/player/` | Movement, transform and walk animation, `game-3d.player` read projection, HUD state; `convoy-*.ts` and `modeling-build.pack.ts` author the robot. |
| `assets/camera/` | Pointer-lock third-person camera. |
| `assets/player/character.pack.ts`, `assets/shared/player-rig.ts` | Placeholder robot character (asset job sources, joint hierarchy); reshape it into your game's hero. See "Procedural character" in the guide. |
| `assets/materials.pack.ts`, `assets/shaders/` | Standard materials and GPU texture generators for paving and rusted iron. |
| `assets/geometry.pack.ts` | Primitive meshes for the level. |
| `assets/ui/` | HUD and touch controls (frontend realm). |
| `assets/shared/` | Ids, port messages and tuning shared by features. |
| `scripts/*.mjs` | Optional `project play` journeys (`playthrough.mjs`, `checkpoint-playthrough.mjs`, `convoy-playthrough.mjs`, `sound-playthrough.mjs`); PlayContext API in [`api/play.md`](skills/forgeax-engine-authoring/references/api/play.md). |

## Shortest paths

- **Replace the player:** edit `assets/player/player.ts` (logic) and `assets/player/character.pack.ts`
  (model; the robot is a placeholder for your own hero); or delete `assets/player/` and remove its GUID from `assets/world/world.pack.ts`.
- **Replace the camera:** edit how `eye` and `look` move in `assets/camera/camera.pack.ts`; or delete `assets/camera/` and
  remove its GUID from `assets/world/world.pack.ts`.
- Edit `assets/scene.pack.ts` to replace the level. Keep collision for walkable and blocking
  surfaces. See [Remove or hide starter content](docs/guide.md#remove-or-hide-starter-content).
- After deleting a feature, run `project check` and update any playthrough script you still want to use.

## Commands

```bash
pnpm exec forgeax project check --json
pnpm exec forgeax project play scripts/playthrough.mjs --require-ui --json
pnpm exec forgeax project play scripts/checkpoint-playthrough.mjs --require-ui --json
pnpm exec forgeax project build --json
pnpm exec forgeax project play scripts/playthrough.mjs --release --require-ui --json
```

While iterating, `project play` takes `--from <step>` for a top-level step with a `setup`.
`--time-scale` runs game time in lockstep (faster), so tune difficulty and pass/fail in
real time; final acceptance runs without either.

Use **Save checkpoint** after moving. On the next launch, the game restores position and view once the player’s physics body is ready. Music starts when the Host has an audio output; jumping, landing and a committed save play sound cues from the Engine Content starter set (`assets/player/player-sounds.ts`).

## Optional View

From the game root, run `pnpm exec forgeax project view --json`. Open the returned URL and confirm the selected project.

To look at a scene without playing, list its GUID with `pnpm exec forgeax asset list --type scene --json`
and render it through its authored camera with
`pnpm exec forgeax asset preview --kind scene --guid <guid> --json`.

`docs/feedback.md` is optional; if present, it is included in `forgeax project package --format web-zip` alongside this README.
