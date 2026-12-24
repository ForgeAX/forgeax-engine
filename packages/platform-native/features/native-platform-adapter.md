# Native Desktop & Mobile Platform Adapter

## Overview

`@forgeax/engine/platform-native` is the internal Layer 3 native platform adapter (`Platform`, `NativeHostSpi`, V8 Host integration, and Android/iOS/desktop packaging templates including outer Android OpenXR headset flavors under `hosts/android/xr-flavors/`).

## Minimal Usage

Internal host adapter wired by native packaging and `forgeax project package --format native`:

```ts
import type * as platformNative from '@forgeax/engine/platform-native';

type NativePlatformSurface = typeof platformNative;
void (undefined as unknown as NativePlatformSurface);
```

## Parameters & Defaults

| Surface | Role | Notes |
|:--|:--|:--|
| `@forgeax/engine/platform-native` | Layer 3 `Platform` & `NativeHostSpi` bridge | Connects JS/V8 hosts to Layer 1 `@forgeax/engine/native-runtime` |
| `@forgeax/engine/platform-native/vite` | Build-time Vite integration for native bundles | Packages assets and native bootstrap entries |
| `hosts/android/xr-flavors/` | Outer headset distribution flavors (`openxr-generic`, `openxr-pico`) | Owns Android 11+ `<queries>` broker declarations and `libopenxr_loader.so`; keeps engine core vendor-neutral |

## Limits & Diagnostics

- Native ABI schema changes require regenerating bindings and rebuilding Player, native runtime, and V8 host together so `FORGEAX_NATIVE_ABI_HASH` matches at startup.
- See `packages/platform-native/README.md` and `packages/platform-native/hosts/android/xr-flavors/README.md`.
