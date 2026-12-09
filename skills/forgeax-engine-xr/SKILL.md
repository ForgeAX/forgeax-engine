---
name: forgeax-engine-xr
description: >-
  ForgeAX vendor-neutral native OpenXR 1.1 Full-Space ECS, Vulkan2 takeover,
  Single-Pass Multiview, Quad UI layers, and Actions/Hands. Use when building,
  debugging, or verifying VR/MR across desktop GPU, Android OpenXR, and headsets.
---

# forgeax-engine-xr

[Simplified Chinese](SKILL.zh-CN.md)

Vendor-neutral OpenXR 1.1 Full-Space route for ForgeAX native XR games. Keep
engine core packages free of headset-vendor branches and use failure-domain
tiered verification so math, rendering, ABI, and lifecycle defects are settled
before physical headset testing.

## Ownership and vendor-neutrality boundary

- **Engine core (zero vendor branches)**: `@forgeax/engine-xr` (`packages/xr`),
  asymmetric-FOV Reverse-Z projection (`packages/render`), per-view temporal
  history isolation and `OpenXrPresentationState` (`packages/render-kernel`),
  Khronos OpenXR 1.1 C-ABI + `XR_KHR_vulkan_enable2 → wgpu_hal::vulkan` takeover
  + `NativeOpenXrFrameDriver` + native HRTF mixer (`packages/native-runtime`),
  `InputSnapshot.xr` (`packages/input`), `AudioSource.spatialModel` (`packages/audio`),
  and reference scenes (`apps/xr-lab`).
- **Outer distribution flavors only**: Headset-specific manifest markers,
  packaged loaders (`libopenxr_loader.so`), and store/commercial SDK bridges
  live strictly under `packages/platform-native/hosts/android/xr-flavors/`
  (`openxr-generic/`, `openxr-pico/`, etc.).
- **Dynamic capability negotiation**: Discover extensions via
  `xrEnumerateInstanceExtensionProperties`, swapchain formats via
  `xrEnumerateSwapchainFormats`, eye dimensions via
  `xrEnumerateViewConfigurationViews`, `wgpu::Features::MULTIVIEW` from the
  exposed Vulkan adapter, and reference space via `LOCAL_FLOOR → LOCAL`
  fallback. Never hardcode eye resolutions or vendor names in core code.

## 4-tier failure-domain verification ladder

Each tier settles a distinct class of failure. Never substitute a lower tier's
pass for a higher tier's claim, and never optimize performance against emulator
translation jitter.

| Tier | Environment | Proves (settle here before advancing) | Does NOT prove |
| :--- | :--- | :--- | :--- |
| **Tier 1** | Desktop real GPU + unit/integration tests | Asymmetric-FOV Reverse-Z math & sign (`m[2][2] = +near/(far-near)`), stereo disparity & occlusion (SBS + Anaglyph optical calibration room / Virtual Pit), Single-Pass Multiview pixel parity (`max_diff == 0` vs Dual-Pass), static UI zero-reraster, strict swapchain drop order, `frame_token` fencing, ECS/physics/input/audio contracts | Real OpenXR loader discovery, C-ABI enum/struct validation against a runtime, Android package visibility, device GPU performance |
| **Tier 2** | ARM64 OpenXR emulator + real Khronos loader | Real `libopenxr_loader.so` discovery, Android 11+ `<queries>` broker access, `xrInitializeLoaderKHR`, Khronos `openxr.h`/`openxr_platform.h` enum & struct layouts, `XR_KHR_vulkan_enable2 → wgpu_hal::vulkan` takeover, session state transitions (`Ready`/`Stopping`/`Focused`), 6-DOF world-locked view rotation (`R^T * T(-p)`), Action Sets, `XR_EXT_hand_tracking`, multi-layer `xrEndFrame` (`Projection + Quad`), zero-crash cold launch | Retail GPU throughput, 72/90Hz frame pacing, thermal behavior, or wear comfort (QEMU/ANGLE/MoltenVK jitter and mouse pose-stream rebound are emulator noise—do not tune engine hotspots against them) |
| **Tier 3** | Retail headset over ADB | Real silicon Vulkan adapter (e.g. Adreno), dynamic high-res swapchains, steady target refresh rate (`72/90Hz`), hardware `FrmCpu`/`FrmGpu`/`MTP`/`ATWGPU`/clock/thermal headroom, zero stuck/skipped frames, real IPD & physical hand/controller tracking, `--spatial` compositor captures | Subjective visual comfort, dizziness, HUD ergonomics, interaction feel |
| **Tier 4** | Human wear checklist | Stereo fusion without double vision or Y-inversion, real IMU 6-DOF smoothness, Quad HUD legibility/placement, grab/pinch ergonomics | Automated CI regression coverage |

## Pre-hardware structural guardrails (do before headset arrival)

Do not micro-tune GPU shaders or foveation levels before measuring retail
hardware. Instead, land architecture-level guardrails whose benefit is
hardware-independent:

1. **Auto-enable `wgpu::Features::MULTIVIEW` and `wgpu::Features::MULTISAMPLE_ARRAY`**:
   Request `MULTIVIEW` and `MULTISAMPLE_ARRAY` during `xrCreateVulkanDeviceKHR` /
   `device_from_raw` whenever the exposed Vulkan adapter supports them. Rendering
   MSAA 4x into a 2-layer `D2Array` multiview target requires `MULTISAMPLE_ARRAY`
   in `wgpu-core`; fall back cleanly to `sample_count = 1` if unavailable.
2. **Real compositor `XrCompositionLayerQuad` for static UI**: Upload RGBA
   pixels only when dirty; static frames skip acquire/upload/draw (`quad_rerasters`
   stays constant while `quad_skips` increments) and still submit the quad layer
   alongside `XrCompositionLayerProjection`.
3. **Zero-allocation built-in frame telemetry & machine-readable JSON logs**:
   Record per-frame `wait_us`, `locate_input_us`, `cpu_record_us`, `end_frame_us`,
   `frame_interval_us`, `missed_period_count`, `quad_rerasters`/`quad_skips`,
   `depth_layer_submitted`, `passthrough_active`, `active_blend_mode`, `loc_rc`,
   `vflags`, `layers`, and `end_rc` in `OpenXrFrameTelemetry` and emit single-line
   `FORGEAX_XR_TELEMETRY {...}` events for `verify-openxr-device.mjs`.

## Field-tested OpenXR 1.1 + Vulkan2 + Android red lines

Every item below corresponds to a real failure caught by Tier 1/Tier 2 testing
before reaching retail hardware:

- **Audit every C-ABI constant and struct layout against official Khronos headers**:
  Never trust hand-typed `XR_TYPE_*` constants verified only by self-referential
  unit tests. Cross-check against `openxr.h` / `openxr_platform.h` (for example,
  `XR_TYPE_VULKAN_INSTANCE_CREATE_INFO_KHR = 1000090000`,
  `XR_TYPE_VULKAN_DEVICE_CREATE_INFO_KHR = 1000090001`,
  `XR_TYPE_VULKAN_GRAPHICS_DEVICE_GET_INFO_KHR = 1000090003`).
- **Declare Android 11+ `<queries>` for OpenXR broker visibility**:
  Android manifests targeting modern API levels must declare `<queries>` for
  `org.khronos.openxr.runtime_broker`, `org.khronos.openxr.system_runtime_broker`,
  `org.khronos.openxr.OpenXRRuntimeService`, and
  `org.khronos.openxr.OpenXRApiLayerService`, plus `android:extractNativeLibs="true"`
  when loading `libopenxr_loader.so` dynamically.
- **Check `rc < 0` (`XR_FAILED`), never `rc != XR_SUCCESS`, for frame calls**:
  Positive OpenXR status codes such as `XR_FRAME_DISCARDED (9)` from
  `xrBeginFrame` are non-fatal successes. Treating `rc != 0` as fatal deadlocks
  the frame loop after any transition or discarded frame.
- **Guard `xrLocateViews` against untracked transition poses**:
  Locate into a scratch buffer and only commit `last_views` when `rc >= 0`,
  `out_count >= 2`, `XR_VIEW_STATE_ORIENTATION_VALID_BIT` is set, and every
  quaternion has finite non-zero norm. Normalize or fall back to identity
  orientation before `xrEndFrame` so focus/pause transitions never submit
  `{0,0,0,0}` (`-39 XR_ERROR_POSE_INVALID`).
- **Preserve Vulkan2 swapchain layout and destruction order**:
  OpenXR expects released color/quad swapchain `VkImage`s in
  `VK_IMAGE_LAYOUT_COLOR_ATTACHMENT_OPTIMAL`. After `queue.write_texture` on a
  quad swapchain image, execute a `LoadOp::Load` render pass to transition the
  image back before `xrReleaseSwapchainImage`. Drop every `wgpu::Texture` /
  `TextureView` wrapper BEFORE calling `xrDestroySwapchain`, and destroy
  swapchains/spaces/session before `xrDestroyInstance`.
- **Reset grab velocity history and isolate hand vs controller trackers**:
  Clear throw-velocity ring buffers on grab start so pre-grab movement never
  corrupts release velocity; keep controller squeeze and hand-pinch trackers
  independent so zero controller input does not drop a pinched object.
- **Reverse-Z `XrCompositionLayerDepthInfoKHR` requires `near_z > far_z`**:
  Per OpenXR 1.1 `XR_KHR_composition_layer_depth`, `min_depth (0.0)` maps to
  `near_z` and `max_depth (1.0)` maps to `far_z`. For ForgeAX Reverse-Z
  (`1.0 = near_m`, `0.0 = far_m`), pass `near_z = far_m` (e.g. `100.0`) and
  `far_z = near_m` (e.g. `0.05`) via `reverse_z_depth_layer_info()`.
- **Request `wgpu::Features::MULTISAMPLE_ARRAY` for 2-layer MSAA 4x**:
  `wgpu-core` rejects `sample_count > 1` on `D2Array` (`depth_or_array_layers = 2`)
  unless `MULTISAMPLE_ARRAY` is enabled on the `wgpu::Device`. Always negotiate
  it dynamically alongside `MULTIVIEW` and install an Android Rust panic hook so
  render-thread validation panics surface immediately in `logcat`.
- **Always target explicit ADB serials (`-s <serial>`)**:
  Verify `adb devices -l` first and pass explicit `-s <serial>` / `--device`
  (or `--auto-emulator` for Tier 2) so unrelated attached phones are never touched.

## Quick verification anchors

- Desktop real-GPU stereo / Multiview / Virtual Pit / drop-order tests:
  `cargo test --manifest-path packages/render-kernel/rust/Cargo.toml -p forgeax-render-kernel-wgpu xr_`
- Native runtime C-ABI, OpenXR constants, pinch math, HRTF, and telemetry tests:
  `cargo test --manifest-path packages/native-runtime/rust/Cargo.toml --no-default-features --features io`
- Android ARM64 NDK OpenXR Vulkan `.so` cross-compile check:
  `cargo build --manifest-path packages/native-runtime/rust/Cargo.toml --target aarch64-linux-android --no-default-features --features "io,openxr-vulkan"`
- Unified CLI entrypoints (`packages/devkit`):
  - `forgeax xr doctor` — inspects Android SDK/NDK/JDK, Rust `aarch64-linux-android` target, XR flavors, scripts, and online ADB devices.
  - `forgeax xr build-apk --flavor openxr-generic|openxr-pico --out /tmp/forgeax-openxr.apk` — one-command ARM64 `.so` + signed OpenXR APK build.
  - `forgeax xr verify --auto-emulator --scene kernel` (or `--device <HMD_SERIAL> --flavor openxr-pico --build --scene smoke|kernel [--passthrough]`) — installs, runs timed soak, enforces Tier 2/3 acceptance gates, and writes JSON + HTML reports outside git.
- Direct scripts (equivalent):
  `node packages/native-runtime/scripts/build-openxr-android-apk.mjs` and
  `node packages/native-runtime/scripts/verify-openxr-device.mjs`.
- TypeScript XR / XR Lab / render / input suites:
  `packages/xr`, `apps/xr-lab`, `packages/render` (`asymmetric-fov`), `packages/render-kernel` (`temporal-history-views`), `packages/input` (`xr-input-snapshot`).
- Authoritative contracts:
  - `packages/xr/README.md`
  - `packages/native-runtime/rust/src/xr_openxr_abi.rs`
  - `packages/native-runtime/rust/src/xr_openxr_session.rs`
  - `packages/render-kernel/rust/crates/kernel-wgpu/src/xr_presentation.rs`
  - `packages/platform-native/hosts/android/xr-flavors/README.md`
