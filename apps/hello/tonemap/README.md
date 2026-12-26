# hello-tonemap

This compatibility sample explicitly selects extended Reinhard for its HDR sphere
and white-point reference. Native cameras default to Filmic.

## Run locally

```bash
pnpm --filter @forgeax/hello-tonemap dev      # vite dev server -> http://localhost:5173
pnpm --filter @forgeax/hello-tonemap build    # vite production build
pnpm --filter @forgeax/hello-tonemap smoke    # dawn-node 60-frame headless smoke
```

## Source roadmap

| Path | Purpose |
|:--|:--|
| `index.html` | `<canvas id="app">` host page |
| `src/main.ts` | Bootstrap + sphere + standard PBR material + Camera with the **tonemap trio fields** (`tonemap: TONEMAP_REINHARD_EXTENDED` / `exposure: 1.0` / `whitePoint: 8.0`) + intensity-2 DirectionalLight |
| `scripts/smoke-dawn.mjs` | dawn-node headless smoke. AC-07 (no `(255, 255, 255)` integer-white burn anywhere on frame) + AC-08 (highlight site readback in `(0.3, 1.0)` per channel) + AC-09 (reference PNG ε ≤ 0.05 on subsequent runs) |
| `vite.config.ts` | Mirror of `apps/hello/room/vite.config.ts`; `forgeaxShader()` injected so the production build carries the 3-entry shader manifest (pbr + unlit + tonemap) |

## Output settings

The sample sets `Camera.tonemap` to `TONEMAP_REINHARD_EXTENDED` and `whitePoint` to 8.
`TONEMAP_NONE` explicitly bypasses the curve. The current `game-3d` template inherits
the camera default.
