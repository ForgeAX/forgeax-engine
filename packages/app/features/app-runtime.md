# App Host & Plugin Assembly

## Overview

`@forgeax/engine/app` is the host adapter assembling a ForgeAX application from Cordis plugins (`forge.json#roots` or programmatic `createApp` from `@forgeax/engine/app/browser`). It measures host frame delta once, calls `world.update(deltaSeconds)`, and submits rendering—supporting both single-thread and split Engine/Render/Kernel Web Worker execution without changing game code.

## Minimal Usage

```ts
import type {} from '@forgeax/engine/app';
import type { Plugin } from '@forgeax/engine/plugin';

export const game: Plugin.Object<Record<string, never>> = {
  name: 'my-game/engine',
  inject: ['world', 'assets', 'gameHost'],
  apply(ctx) {
    ctx.effect(function* () {
      ctx.gameHost?.setPointerLockAllowed?.(false);
      yield () => {};
    });
  },
};
```

## Parameters & Defaults

| Mechanism / Option | Default | Purpose |
|:--|:--|:--|
| `forge.json#roots` | `engine` + `frontend` + optional `build` | Selects entry plugin GUIDs without writing a custom boot loop |
| `ctx.effect(function* () { ... })` | Scoped teardown | Releases entities, systems, listeners, and asset handles on reload or dispose |
| `execution: { bootstrap, workers }` | Workers `'auto'` | Runs World/Assets in Engine Worker, WebGPU/WebGL2 in Render Worker, numeric kernels in Kernel Workers; inspect via `app.execution.report()` |
| `time: { fixedDeltaSeconds, maxStepsPerUpdate, maxDeltaSeconds }` | World-owned policy | Forwarded to `World`; systems read `Time` / `FixedTime` resources |
| `animation: { cadence: 'fixed' }` | Variable cadence | Aligns skeletal animation to fixed ticks across Main and Worker realms |
| `canvasPixelRatio` (`devkitAppOptions`) | Desktop `1`, mobile 720p short-side cap | Override with positive finite scale or `'device'` (`window.devicePixelRatio`) |
| `gameHost.setPointerLockAllowed(bool)` | `true` | Cursor-aimed games call `false` once in `apply` |
| `defineGameChannel` / `gameHost.port` | Typed cross-realm messaging | Frontend reads `host.presentationPort ?? host.port`; engine reads `host.port` |
| `defineGameSaveFormat` / `gameHost.saves` | Versioned save slots | Schema-validated persistence with explicit migrations |
| `configuration.setQuality(...)` | `device-default` | Switches quality presets/groups dynamically across worker boundaries |
| `app.execution.setFrameRateLimit(fps \| null)` | `null` (display rate) | Caps presentation rate without changing World time |
| `app.releaseSurfacePreserveWorld()` / `restoreSurface()` | Surface handoff | Temporarily relocates presentation surface while preserving World/Renderer identity |
| `createGameTest({ plugins })` | Headless test World | Runs ECS/physics gameplay tests in Node without a browser (`pnpm test`) |

## Limits & Diagnostics

- Never create a parallel `requestAnimationFrame` loop or secondary canvas; register `Update` / `FixedUpdate` systems instead.
- Read presented Render FPS via `subscribeBrowserFrameCompleted(canvas, fn)` (`event.presentation === 'ready'`), not main-thread `requestAnimationFrame` or ECS `Update` tick counts (both keep ticking at display/fixed rate when Render Worker is GPU-bound).
- `app.stop()` pauses frame scheduling; `app.dispose()` drains the Cordis realm and releases simulation/host/renderer ownership.
- On renderer device loss, App pauses frame admission until `renderer.recover()` succeeds; `faulted` requires dispose + recreate (`app.execution.rebuild()` after poisoned Worker state).
- Inspect live worker/render health via `pnpm exec forgeax dev status --detail --json`, `markLoadTimeline` / `collectLoadTimeline`, and `packages/engine/examples/app-takeoff.ts`.

## Device defaults and explicit quality

`resolveEngineStartup` is the pure composition entry. Device settings are merged
root-to-leaf, then project settings. A project preset overrides stored choices at startup. With device-default, a
stored choice can replace the recommendation and explicit project groups take
precedence individually. A later `setQuality` call supplies a new explicit selection.
The Android and iOS browser and native Forward profiles supply
`pcfMobile3` for directional shadows when the light uses automatic filtering.
Switching quality adjusts the shadow budget independently. See the
[directional light settings](../../render/features/cascaded-shadows.md#directional-filter-selection).
On Android and iOS the built-in recommendation starts at medium. It proposes low
for up to 3 GiB of observed memory, entry GPU families (Adreno 61x, Mali G31,
G51 and G52), or at most four logical cores combined with up to 4 GiB or a
GLES/WebGL2 backend. These are initial heuristics. Missing observations do not
trigger a low recommendation. Neither model names nor observed frame rates
participate in this rule. Hosts can supply `memoryGiB`, `logicalCores`, `gpuFamily`
and `graphicsBackend`. The browser adapter reads exposed memory and concurrency. On Android a one-pixel WebGL probe can also identify a GPU family when the renderer string is available. Native Player uses kernel adapter and backend observations
plus observed memory and logical cores when available. Explicit project device profiles still own their defaults. Inherited `maximumQuality` ceilings cannot be
relaxed by a child. Missing parents, cycles, duplicate definitions, ambiguous
matches, unknown fields and invalid owner parameters fail before construction.
`rendering.qualityLimits` retains precise ceilings and cannot increase a tier's
work. Definitions, constructor plans and realm copies are immutable.

Android and iOS browser and native hosts default to Standard Forward at
Medium. This applies both to the device recommendation and to an explicit
Medium preset. The project can select a different path at startup with
`settings.rendering.renderPath`. Changing quality preserves that selection.

Mobile Forward leaves ambient occlusion off unless the project requests it.
Use `settings.rendering.ambientOcclusion: { enabled: true }` for SSAO. An authored
profile or an AO parameter block also supplies its own choice. Low and Medium
evaluate enabled SSAO at half the scene extent per axis. High uses the scene
extent. An explicit prepass opt-out or direct output prevents this depth reader.

On Android and iOS browser and native hosts, the effective resolution group
sets the scene short-side limit to 540 pixels for Low or 720 for Medium.
It replaces the preset percentage scale. Smaller targets are never enlarged.
An explicit view `maxRenderShortSide` wins, including zero to disable the cap.
Project scale limits and adaptive scaling can reduce resolution further.
The HUD stays at presentation resolution. Direct output requires explicit
opt-in because it bypasses composition. WeChat retains its own sizing policy.
