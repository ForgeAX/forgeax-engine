# `@forgeax/engine-rhi-debug`

Lightweight, AI-friendly GPU frame capture (`.rhitape`), offline replay, per-pass inspection, buffer/texture readback, and GPU pass timing toolkit for ForgeAX Engine.

## Feature Documentation

- [RHI GPU Frame Capture & Replay](features/rhi-frame-debug.md) (`tooling.rhi-debug`)
- Consumer workflow guide: [RHI Debug Skill](features/rhi-frame-debug.md)

## Package Responsibility

- Records RHI device/queue commands, retained resource seeds, and pass metadata into portable `.rhitape` containers (`TapeContainerIndex`, `TapeBlobEntry`).
- Replays captures deterministically on Dawn or WebGPU for pass summaries, binding inspection, raw pixel/buffer readback, and GPU timestamp profiling.

## Images, atlases, and HDR texels

- `rhi read` inspects raw `rgba16float`, `rgba8unorm`, depth32float, 2D-array, and cubemap texels (individual mip levels and array slices) and exports tone-mapped or depth-visualized PNGs for verification.

## Structured compute and ray-query buffers

- Inspects storage/uniform buffer records, dispatch dimensions, and read/write `@group(G) @binding(B)` accesses across compute and HWRT ray-query passes.

## Per-pass GPU timing

- Collects hardware/backend GPU timestamp intervals per render and compute pass (`rhi timing`) for before/after pass-level cost attribution.

## Replay GPU benchmark

- Supports isolated multi-iteration GPU replay timing on a sealed `.rhitape` capture to separate GPU pass cost from CPU/JS host overhead.

## Streaming large captures

- Uses indexed chunked `.rhitape` containers so multi-megabyte textures and buffers stream on demand without loading entire captures into memory at once.

## GPU UI work and retained contents

- Reports `unseededResources` explicitly whenever retained history textures or GPU UI targets lack initial bytes at the start of a captured frame; recapture the producer frame before trusting history-dependent pixels.

## Verification

- `pnpm --filter @forgeax/engine-rhi-debug test`
