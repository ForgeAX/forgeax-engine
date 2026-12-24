# Runtime Frame & Phase Profiler

## Overview

`@forgeax/engine/profiler` provides opt-in, bounded, zero-overhead-when-disabled CPU phase capture producing schema-validated `ProfileCapture` artifacts (`validateProfileCapture`, `buildProfileModel`, `compareProfileCaptures`) across App, Engine Worker, and Render realms.

## Minimal Usage

```ts
import {
  buildProfileModel,
  createProfiler,
  validateProfileCapture,
} from '@forgeax/engine/profiler';

const profiler = createProfiler();
const started = profiler.startCapture({ frameLimit: 120, eventLimit: 1024 });
if (started.ok) {
  const finished = started.value.finish();
  if (finished.ok) {
    const checked = validateProfileCapture(finished.value);
    if (checked.ok) {
      const model = buildProfileModel(checked.value, { orderEvidence: 'recorder-closure' });
      void model;
    }
  }
}
```

## Parameters & Defaults

| Export / Option | Default / Behavior | Notes |
|:--|:--|:--|
| `createProfiler()` | Opt-in (`createApp(..., { profiler })`) | When omitted, zero capture records or profiler event objects are allocated |
| `startCapture({ frameLimit, eventLimit })` | Explicit hard capacity caps | Guarantees bounded memory during capture windows |
| `profiler.phaseCatalog` | Authoritative App/Render phase hierarchy | Never hand-duplicate phase lists in external tools |
| `validateProfileCapture` / `buildProfileModel` / `compareProfileCaptures` | Schema-validated offline analysis | Runtime validator uses generated checks with zero `eval`/`Function` construction (CSP/native safe) |

## Limits & Diagnostics

- For timed live captures from a running DevKit session, run `pnpm exec forgeax dev profile --json` (`forgeax help dev profile --json`).
- For GPU per-pass timestamps and shader bottlenecks, use `forgeax rhi timing` (`tooling.rhi-debug.capture`) or `gpuPassTiming` on renderer assembly; `@forgeax/engine/profiler` measures CPU phases only.
- See `packages/profiler/README.md` for `ProfileCapture` schema details and phase catalog maintenance.
