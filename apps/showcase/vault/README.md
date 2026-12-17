# Vault

A ForgeaX Engine industrial turbine hall and pump vault showcase. Six procedurally modeled pump sets line a concrete colonnade beneath sodium-warm pendant lamps, volumetric dust cones, damp far-end haze, a glazed control room, and a wet planar-reflective aisle floor.

## Opening View and Controls

The showcase opens in photo mode on the authored turbine-hall key shot (`SHOT3` in `assets/hall/placement.ts`), looking down the aisle from the entrance toward the far control booth. Moving or looking releases the held camera into a third-person follow view:

- `W` `A` `S` `D` to move, `Shift` to run, `Space` to jump
- Click to lock pointer or hold right mouse button to look around, `Esc` to release
- `T` to toggle between robot and truck modes

## Procedural Sources

All scene content lives as text programs under `assets/`:

- `assets/hall/` — Hall architecture, board-formed concrete piers and plinths, pump machinery, WGSL dust motes, and painted exterior vista
- `assets/scene.pack.ts` — Hall layout, pendant spotlights, volumetric fog volumes, reflection probe, and camera effects (TAA, ACES Filmic tonemapping, bloom, SSR, and planar floor reflection)
- `assets/camera/` — Opening key-shot hold and third-person follow camera plugin
- `assets/player/` and `assets/ui/` — Walkable third-person character, physics controller, checkpoints, and HUD

## Commands

From the Engine workspace after `pnpm build:engine`:

```bash
pnpm --filter @forgeax/app-showcase-vault check
pnpm --filter @forgeax/app-showcase-vault typecheck
pnpm --filter @forgeax/app-showcase-vault build
pnpm --filter @forgeax/app-showcase-vault smoke:browser
```

Run `pnpm --filter @forgeax/app-showcase-vault preview` to inspect the release build or `pnpm --filter @forgeax/app-showcase-vault dev` for live authoring.
