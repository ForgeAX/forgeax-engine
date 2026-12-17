# `@forgeax/app-showcase-native-physics-verify`

Four-platform native physics visual verification showcase (`V1`–`V6`), progressive ablation benchmark suite (`L0`–`L4` × `S1`–`S5`), and offline single-file SVG/Canvas HTML dashboard generator.

## Entrypoints & Source Layout

- [src/types.ts](src/types.ts): Shared `VerificationReport`, `BenchmarkReport`, `PhysicsCapabilitiesProbe`, and `Fxp1WorldConfig` contracts.
- [src/backend/fxp1-codec.ts](src/backend/fxp1-codec.ts): Little-endian 4-byte-aligned `FXP1` command/query binary wire encoder/decoder and C-ABI capability probe binding.
- [src/cases/index.ts](src/cases/index.ts): Deterministic `V1`–`V6` visual & automated assertions plus `< 1e-3 m` cross-backend scalar trajectory parity and `< 1e-6 m` snapshot rollback checks.
- [src/bench/ablation-runner.ts](src/bench/ablation-runner.ts): `L0`–`L4` progressive ablation runner across non-sleeping `S1`–`S5` workloads.
- [src/html-dashboard/render-html.ts](src/html-dashboard/render-html.ts): Zero-dependency offline single-file SVG/Canvas dashboard generator.
- [scripts/run-verify-and-bench.mjs](scripts/run-verify-and-bench.mjs): Headless Dawn WebGPU screenshot + verification + ablation CLI runner writing outputs strictly outside the repository.

## Running Locally

```bash
# Interactive browser preview
pnpm --filter @forgeax/app-showcase-native-physics-verify dev

# Unit tests (FXP1 wire codec, V1-V6 assertions, offline HTML dashboard)
pnpm --filter @forgeax/app-showcase-native-physics-verify test

# Headless Dawn WebGPU smoke (V1-V6 PNG screenshots + parity + ablation + report.html)
pnpm --filter @forgeax/app-showcase-native-physics-verify verify:smoke

# Full 60-warmup + 300-sample (+ optional 1,800-frame 30s thermal) ablation run
pnpm --filter @forgeax/app-showcase-native-physics-verify verify:full
```
