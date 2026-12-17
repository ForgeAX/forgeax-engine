# ForgeAX Game 2D

This project pins one dependency for the Engine and its authoring tools, `@forgeax/engine`. See [AGENTS.md](AGENTS.md) for quick references and commands.

A small, complete 2D platformer to start from: a tile level, a character on 2D physics, coins, a goal, a win state and a restart. Run right with `A` / `D` or the arrow keys, jump with `Space`, and press `Enter` after winning to play again.

```bash
pnpm exec forgeax project check --json
pnpm exec forgeax dev start
pnpm test
pnpm exec forgeax project play scripts/playthrough.mjs --json
pnpm exec forgeax project build --json
pnpm typecheck
pnpm exec forgeax project package --output release/game-2d-web.zip --json
```

## Where things are

| Path | Responsibility |
|:--|:--|
| `forge.json` | Project identity and the root plugin the runtime starts from. |
| `assets/game.pack.ts` | The root plugin. It mounts physics, the rules, the view and the test projection, in that order. |
| `assets/physics.pack.json` | Selects the 2D physics backend. |
| `assets/game/level.ts` | The level as text, one character per one-metre tile. Edit it to change the level. |
| `assets/game/rules.ts` | Movement, coins, the goal, the phases and the restart. Needs only the World, physics and input. |
| `assets/game/view.ts` | The generated tile atlas, the level and actor Tilemaps and the follow camera. Decides no rule. |
| `assets/game/projection.ts` | The game state as plain data for `project play` and inspection tools. |
| `assets/__tests__/rules.test.ts` | Gameplay tests that run the rules in Node, with real physics and scripted keys. |
| `scripts/playthrough.mjs` | A real browser wins the level with real keys and restarts it. |

## How it is built

- **Rules and view are separate plugins.** The rules mark each entity with an `Actor` kind and keep a `GameState` resource. The view reads those and draws. This is why the rules can be tested without a renderer.
- **One run, one scope.** Everything a run adds (colliders, coins, the player, its system) goes through a `createWorldScope`. Winning and pressing `Enter` closes the scope and starts a new one; the tests check that the entity count returns to its starting value.
- **Phases belong to the game.** `Phase` is `'playing' | 'won'`, and `rules.ts` holds the only transitions. Add your own (`'title'`, `'paused'`, `'lost'`) there.
- **Contacts are read, not polled.** Coin and goal pickups come from `physics.collisionEvents(cursor)`, so each touch is handled once.
- **The level is a few boxes.** `mergeGridRectangles` turns runs of solid tiles into static colliders. The character moves with `physics.moveAndSlide`.
- **Art is generated.** `view.ts` paints a tile atlas in code so the starter ships no binary files. Replace `paintAtlas` with a loaded texture when you have art. Actors are one-tile Tilemaps on a child entity; use a sprite material when you need rotation or blending.

## Two kinds of test

`pnpm test` checks rules and simulation in Node in about a second. `project play` checks that the game loads, draws and responds to real input in a browser. A passing rules test does not show that the game renders; keep both.

After building, `forgeax project package --format web-zip` includes root `README.md` (and optional `docs/feedback.md` if present) verbatim. Keep secrets out of any bundled markdown file.
