# Sea Finishing

Walk the pier, cast a line, and sail to the first offshore fishing spot in this first-person fishing game. The harbor, fish, coral, sky and water are generated at runtime or during Pack cooking. The native ocean uses the same wave spectrum for the water surface and the boat's motion.

## Run from the engine root

Use a desktop browser with WebGPU. The first launch compiles the water shaders and can take several minutes.

```sh
pnpm install --frozen-lockfile
pnpm build:engine
pnpm --filter @forgeax/app-showcase-sea-finishing dev
```

Skip the opening or follow the guide to the pier. Click the view to capture the mouse. Use WASD to walk, Shift to run and Space to cast. Use Q and E to steer the rod while fighting a fish. Open the fishing spot list to sail to the first marker and press F to return. F1 opens the environment controls.

## Verify

```sh
pnpm --filter @forgeax/app-showcase-sea-finishing typecheck
pnpm --filter @forgeax/app-showcase-sea-finishing test
pnpm --filter @forgeax/app-showcase-sea-finishing build
pnpm --filter @forgeax/app-showcase-sea-finishing play:harbor
```

The harbor check uses the Chinese UI and a fresh save. It captures the shallow water, departure and offshore arrival. The game sources and exported settings come from Sea Finishing at `db7e1612d66e`. Edit gameplay settings in the source game's Excel tables and export them before synchronizing the showcase.
