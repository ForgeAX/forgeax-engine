# Highlands

A ForgeaX Engine coastal highlands showcase featuring a reservoir loch, hydroelectric dam and gorge, survey rover, procedural conifer forest, volumetric clouds and valley mist, and an atmospheric dawn-to-morning mountain range.

## Key Shots and Controls

`ACTIVE_SHOT` in `assets/shared/active-shot.ts` switches the showcase between its key framings and paired lighting rows (`assets/shared/time-of-day.ts`):

- `'approach'` (default, Shot 1) — Morning framing over the wet gravel track, parked survey rover, gorge, reservoir loch, and distant mountain range with analytic sky, volumetric cumulus clouds, light shafts, and planar lake reflections.
- `'threshold'` (Shot 2) — Pre-dawn blue-hour framing from the concrete service walkway past the illuminated portal doorway toward the dam spillway and misty canyon below.
- `'play'` — Releases the held key-shot camera into free third-person roaming (`WASD` move, `Shift` run, `Space` jump, right-drag or click to look, `T` to transform).

## Procedural Sources

All scene content lives as text programs under `assets/`:

- `assets/env/` — Heightfield terrain, distant mountain range, dam and spillway, approach road, service portal threshold, instanced foliage/rocks, and baked volumetric mist fields
- `assets/conifer/` — Procedural conifer species, needle atlases, and distant impostors
- `assets/rover/` — Procedurally modeled survey rover and baked surfaces
- `assets/sky/`, `assets/shaders/`, `assets/vfx/` — Volumetric cloud shader, dawn sky panorama, lake surface shader, and outlet spray VFX
- `assets/scene.pack.ts` — Full scene assembly, deferred rendering setup, cascaded sun shadows, TSR, bloom, reflections, and volumetric fog layers

## Commands

From the Engine workspace after `pnpm build:engine`:

```bash
pnpm --filter @forgeax/app-showcase-highlands check
pnpm --filter @forgeax/app-showcase-highlands typecheck
pnpm --filter @forgeax/app-showcase-highlands build
pnpm --filter @forgeax/app-showcase-highlands smoke:browser
```

Run `pnpm --filter @forgeax/app-showcase-highlands preview` to inspect the release build or `pnpm --filter @forgeax/app-showcase-highlands dev` for live authoring.
