# Vite Pack HMR & Build Plugin

## Overview

`@forgeax/engine/vite-plugin-pack` is the internal Vite plugin that discovers `*.pack.ts` / `*.pack.json` and external `.meta.json` asset packages, executes isolated ScriptablePack/native cookers against the content-addressed DDC, serves hot-reloaded `CatalogSource` updates (`createCatalogHotSubscription`, `reloadAssetHost()`), and emits verified `PackIndexEntry` production bundles.

## Minimal Usage

Mounted automatically by DevKit's generated Vite configuration (`pluginPack`):

```ts
import type * as vitePluginPack from '@forgeax/engine/vite-plugin-pack';

type VitePackSurface = typeof vitePluginPack;
void (undefined as unknown as VitePackSurface);
```

## Parameters & Defaults

| Export / Mechanism | Role | Notes |
|:--|:--|:--|
| `pluginPack` | Main Vite plugin | Orchestrates dev HMR, incremental cook invalidation, and production static Pack emission |
| `createCatalogHotSubscription` / `reloadAssetHost()` | Live catalog updates | Publishes `producerReadiness`, `runtimeBinding`, `sourceKey`, `generation`, and `lastKnownGood` (`preview-LKG`) |
| `@forgeax/engine/vite-plugin-pack/http-artifact` | HTTP artifact serving | Streams cooked binary payloads and `AssetEvidence` (`packageUrl`, `notCooked`, `stale`, `unknown`) |

## Limits & Diagnostics

- Development and production builds share identical deterministic cook keys; inspect discrepancies via `lookup/verify --guid --project --catalog --json`.
- Structured cook failures preserve last-known-good (`preview-LKG`) preview artifacts while surfacing structured diagnostics instead of crashing the dev server.
- See `packages/vite-plugin-pack/README.md` for full DDC and HMR contracts.
