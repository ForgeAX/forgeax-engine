# OpenXR / WebXR Stereo Sessions

## Overview

`@forgeax/engine/xr` provides vendor-neutral OpenXR 1.1 Full-Space ECS contracts, stereo asymmetric-FOV projection integration, compositor `XrCompositionLayerQuad` static UI layers, and Actions/Hands input (`InputSnapshot.xr`) with zero headset-vendor branches in engine core.

## Minimal Usage

```ts
import * as xr from '@forgeax/engine/xr';

// Core XR ECS components and session contracts remain vendor-neutral;
// headset-specific Android manifests and loaders live under outer xr-flavors.
void xr;
```

## Parameters & Defaults

| Layer / Contract | Behavior & Guardrails | Notes |
|:--|:--|:--|
| Dynamic capability negotiation | Discovers extensions (`xrEnumerateInstanceExtensionProperties`), swapchain formats, eye dimensions, `wgpu::Features::MULTIVIEW` + `MULTISAMPLE_ARRAY`, and `LOCAL_FLOOR -> LOCAL` fallback | Never hardcode eye resolutions or vendor names in engine core |
| Reverse-Z depth layer | `XrCompositionLayerDepthInfoKHR` maps `min_depth (0.0) -> near_z = far_m` and `max_depth (1.0) -> far_z = near_m` | Use `reverse_z_depth_layer_info()` for ForgeAX Reverse-Z depth |
| Static Quad UI layer | Uploads RGBA pixels only when dirty (`quad_skips` increments while `quad_rerasters` stays flat) | Transitions `VkImage` back to `VK_IMAGE_LAYOUT_COLOR_ATTACHMENT_OPTIMAL` before `xrReleaseSwapchainImage` |
| Zero-allocation telemetry | Emits `FORGEAX_XR_TELEMETRY {...}` (`wait_us`, `cpu_record_us`, `end_frame_us`, `missed_period_count`, `quad_rerasters`, `quad_skips`) | Consumed by `forgeax xr verify` |
| CLI workflow | `forgeax xr doctor`, `forgeax xr build-apk --flavor openxr-generic\|openxr-pico`, `forgeax xr verify --auto-emulator\|--device <serial>` | Always target explicit ADB serials (`-s <serial>`) |

## Limits & Diagnostics

- **OpenXR status checks**: Check `rc < 0` (`XR_FAILED`), never `rc != XR_SUCCESS`; positive status codes like `XR_FRAME_DISCARDED (9)` are non-fatal.
- **Pose & destruction guards**: Guard `xrLocateViews` against untracked transition poses (`XR_VIEW_STATE_ORIENTATION_VALID_BIT` + finite non-zero quaternion) and drop every `wgpu::Texture`/`TextureView` wrapper BEFORE calling `xrDestroySwapchain`.
- **4-tier verification**: Settle math/Multiview parity on Desktop GPU (Tier 1), Khronos C-ABI/loader/lifecycle on ARM64 OpenXR emulator (Tier 2), real silicon pacing/thermals on retail headset (Tier 3), and comfort in human wear checks (Tier 4).
- See `packages/xr/README.md` and `packages/platform-native/hosts/android/xr-flavors/README.md`.
