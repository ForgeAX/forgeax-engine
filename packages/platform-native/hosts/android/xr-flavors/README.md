# Android OpenXR Distribution Flavors

Engine core packages (`@forgeax/engine-xr`, `@forgeax/engine-render`, `@forgeax/engine-render-kernel`, `@forgeax/engine-native-runtime`) remain strictly vendor-neutral and target OpenXR 1.1 + capability gates only.

Headset-specific packaging metadata and `libopenxr_loader.so` binaries live here as outer Android manifest/Gradle flavors:

- `openxr-generic/`: Standard Khronos OpenXR 1.1 manifest (`org.khronos.openxr.intent.category.IMMERSIVE_HMD`).
- `openxr-pico/`: PICO OS 6 Full-Space manifest overlay (`pvr.app.type=vr`, `pvr.sdk.version=OpenXR`) paired with the PICO OpenXR Loader AAR/SO in `app/libs/`.

Commercial platform SDKs (account login, IAP, achievements) are registered in the game repository's subclass of `ForgeaxXrActivity.onRegisterPlugins()` via `ForgeaxNativeBridge`, never inside engine core packages.
