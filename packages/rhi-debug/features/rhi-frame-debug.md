# RHI GPU Frame Capture & Replay

## Overview

`@forgeax/engine/rhi-debug` is ForgeAX's lightweight, AI-friendly GPU frame capture, replay, and per-pass benchmark tool (`.rhitape` v7). Whenever a rendered frame shows visual defects (broken reflections/refraction, speckles/noise, wrong lighting/post-process, black/missing output, backend divergence) or needs per-pass GPU timing, capture the real failing frame and inspect actual pass bindings, uniforms, and render-target readbacks before editing shaders.

## Minimal Usage

```bash
pnpm exec forgeax dev start --headless true --rhi-capture true --json
pnpm exec forgeax rhi capture --json
pnpm exec forgeax rhi summary --artifact <path> --passes --json
pnpm exec forgeax rhi inspect --artifact <path> --work-index <workIndex> --json
pnpm exec forgeax rhi read --artifact <path> --reads '[{"binding":{"group":0,"binding":2},"workIndex":0,"image":{"format":"rgba16float","width":256,"height":256,"png":"probe.png"}}]' --json
pnpm exec forgeax rhi timing <path>
pnpm exec forgeax dev stop --json
```

## Parameters & Defaults

| Command / Concept | Needs Replay Device? | Purpose |
|:--|:--|:--|
| `dev start --rhi-capture true` + `rhi capture` | Live host only | Attaches recorder at device creation (cannot toggle mid-session; `capture-unavailable` if disabled); persists one `.rhitape` with SHA-256 digest and `frameId` |
| `rhi summary --passes [--label <regex>]` | No (reads tape only) | Lists every render/compute pass, targets (label, size, format), draw/dispatch counts, pipeline labels, and `unseededResources` |
| `rhi inspect --work-index <N>` | Default `pipeline`/`bindings`: No; `pixels`/`outputs`: Yes | Inspects bindings (effective offset = `(bufferOffset ?? 0) + (dynamicOffset ?? 0)`), uniforms, shaders, and `outputs` (`color<N>`, `depth`, writable storage) |
| `rhi read --reads '[...]'` | Yes (Node Dawn or Native) | Batch readback of textures/atlases/HDR texels (reports `stats.nonFinite` for NaN/Inf) and paired `atomicAdd` buffers in one consistent replay |
| `rhi diff --artifact <a> --compare <b>` | Depends on mode | Compares two captured `.rhitape` frames structurally or visually |
| `rhi timing <path> [--skip '<regex>'] [--compare <base>]` | Yes | Deterministic replay GPU benchmark (`--warmup 3`, `--repeat 20`); reports `VALID`/`INVALID`, `union` p50 + 95% CI, `trend`, and paired `--skip` / `--compare` deltas |

## Limits & Diagnostics

- **Replay backend & unseeded resources**: Node replay uses optional `upstream-webgpu@npm:webgpu@0.6.2` (Dawn); hardware Ray Query (`BLAS`/`TLAS`) tapes route automatically through `openNativeRhiReplaySession` (`FORGEAX_RHI_REPLAY_PROVIDER=native`). If replay returns `replay-backend-unavailable`, keep `rhi summary` structural evidence and continue with live `dev capture`/`dev eval`. Always check `summary.unseededResources` before trusting replay pixels.
- **Multisampled & OIT passes**: Read 1x resolve targets (`attachments.colorResolveViewHandleIds`) rather than 4x MSAA views; inspect OIT `fs_oit` accumulate + `fs_oit_composite` works separately.
- **Large captures**: Stream GI/large tapes with `uploadTape` (`@forgeax/engine/rhi-debug/browser`, 16 MiB resumable chunks) or cap seeding with `captureFrame({ seed: { maxResourceBytes } })`.
- **Closed `RhiDebugError` codes**: Branch on `capture-unavailable`, `capture-snapshot-failed`, `capture-timeout`, `tape-invalid`, `replay-capability-mismatch`, `replay-position-invalid`, `readback-unsupported`, `readback-failed`.
- See `packages/engine/examples/rhi-debug-capture.ts` and `packages/rhi-debug/README.md`.
