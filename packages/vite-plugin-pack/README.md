# `@forgeax/engine-vite-plugin-pack`

Vite plugin bridging ForgeAX `*.pack.ts` / Pack asset cooking, Derived Data Cache (DDC) lifecycle, and HMR pack-index publication into development and production builds.

## Feature Documentation

- [Scriptable Packs & GUID Asset Loading](../pack/features/pack-pipeline.md) (`assets.pack`)
- Consumer guide: [Assets Skill](../pack/features/pack-pipeline.md)

## Package Responsibility

- Discovers authored Pack sources, runs ScriptablePack / native cookers in bounded isolated preparation, and writes content-addressed DDC outputs.
- Publishes `PackIndexEntry` manifests (`@forgeax/engine-types`) for dev server catalog transport and static production bundles.
- Propagates incremental revisions cleanly on source edits without rebuilding unchanged assets.

## Lifecycle & Contracts

- **Explicit DDC lifecycle**: Development and production builds share deterministic cook keys; cold import publication resolves dependencies before exposing updated revisions.
- **Catalog facts**: Producer fields emitted into the pack index are authoritative catalog metadata; invalid or missing source outputs fail explicitly with structured diagnostics rather than publishing partial entries.
- **Idle revision probes**: Dev server polling avoids redundant re-cooks while preserving hot reload on real file changes.

## Verification

- `pnpm --filter @forgeax/engine-vite-plugin-pack test`
