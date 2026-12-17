# ForgeAX Native Mobile Host Templates (`android/` & `ios/`)

Standard native host shells for shipping ForgeAX games on Android and iOS while preserving full access to Gradle/Maven, Xcode/SwiftPM/CocoaPods commercial SDKs (Login, IAP, Ads, Push, Analytics).

## Mobile 3-Thread Model

Both `ForgeaxGameActivity` (Android) and `ForgeaxGameViewController` (iOS) strictly enforce three isolated execution threads:

1. **OS UI Main Thread**: owns the native surface (`SurfaceView` / `CAMetalLayer`), touch/input delivery, IME keyboard, safe-area & lifecycle events, and commercial SDK UI modals. Never blocks on JS or GPU frames.
2. **Dedicated High-Priority JS Game Thread**: owns the main `v8::Isolate` (iOS runs strictly in `--jitless` mode), woken on VSync by `Choreographer` (Android) or a lock-free `CADisplayLink` signal (`ForgeaxLockFreeVsyncSignal` on iOS).
3. **Dedicated Rust Render Thread**: owned internally by Layer 1 `libforgeax_native` (`wgpu` Vulkan / Metal swapchain and submission queue).

Game assets are read directly without unpacking:
- **Android**: `AAssetManager` registered into Layer 1 VFS (`androidResources.noCompress` keeps assets uncompressed inside the APK).
- **iOS**: `Bundle.main` folder reference under `Resources/game/` read directly by Layer 1 VFS.

## Android Integration (`hosts/android/`)

1. Copy `hosts/android/` into your game repository (or export via DevKit mobile staging).
2. Drop the prebuilt engine runtime `.aar` into `app/libs/` and staged game bundle into `app/src/main/assets/`.
3. Add commercial SDK dependencies directly in `app/build.gradle.kts` (`dependencies { ... }`).
4. Subclass `ForgeaxGameActivity`, override `onRegisterPlugins()`, and register Kotlin `ForgeaxBridgePlugin` implementations with `ForgeaxNativeBridge.register(...)`.
5. Build with `./gradlew :app:assembleRelease`. Uncompressed 16 KB ELF page alignment (`useLegacyPackaging = false`) is enabled by default for Android 15+.

## iOS Integration (`hosts/ios/`)

1. Copy `hosts/ios/` into your game repository.
2. Place `ForgeaxRuntime.xcframework` into `Frameworks/` (or static archives in `Libs/`) and staged game assets into `Resources/game/`.
3. Add commercial SDKs via Swift Package Manager in `project.yml` (`packages:`) or a standard `Podfile`.
4. Generate the Xcode project with XcodeGen:
   ```bash
   xcodegen generate
   ```
5. Subclass `ForgeaxGameViewController`, override `registerPlugins()`, and register Swift `ForgeaxBridgePlugin` implementations via `ForgeaxNativeBridge.shared.register(...)`.
6. Built-in `URLSessionNetworkPlugin` automatically provides OS-native HTTPS (`forgeax.http`) and WebSocket (`forgeax.ws`) using system TLS/ATS/IPv6 with zero bundled TLS library bloat.

## Upgrading the Engine Runtime

Engine upgrades never require modifying game Activity/ViewController code or commercial SDK glue:
- **Android**: replace `app/libs/forgeax-runtime-*.aar` with the new version and rebuild.
- **iOS**: replace `Frameworks/ForgeaxRuntime.xcframework` with the new version and rebuild.
- Verify ABI compatibility automatically via `FORGEAX_NATIVE_ABI_HASH` and `node packages/native-runtime/scripts/verify-native.mjs`.
