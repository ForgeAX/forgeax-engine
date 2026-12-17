---
name: forgeax-engine-xr
description: >-
  ForgeAX 厂商中立原生 OpenXR 1.1 Full-Space ECS、Vulkan2 接管、单通道 Multiview、
  合成器 Quad UI 图层、手柄/手势输入与四层真机前置验收。用于在桌面 GPU、Android OpenXR
  模拟器及零售头显上构建、移植、排障或验收 VR/MR 特性。
---

# forgeax-engine-xr

[English](SKILL.md)

ForgeAX 原生 OpenXR 1.1 Full-Space 路线。核心包保持零头显厂商分支，并通过按失效域拆分的四层验收阶梯，在接触物理头显之前提前锁死数学、渲染、ABI 与生命周期正确性。

## 归属与厂商中立边界

- **引擎核心（零厂商分支）**：`@forgeax/engine-xr`（`packages/xr`）、非对称 FOV Reverse-Z 投影（`packages/render`）、按 `viewKey` 隔离的时域历史与 `OpenXrPresentationState`（`packages/render-kernel`）、Khronos OpenXR 1.1 C-ABI + `XR_KHR_vulkan_enable2 → wgpu_hal::vulkan` 接管 + `NativeOpenXrFrameDriver` + 原生 HRTF 混音器（`packages/native-runtime`）、`InputSnapshot.xr`（`packages/input`）、`AudioSource.spatialModel`（`packages/audio`）以及参考实验场（`apps/xr-lab`）。
- **仅在外层发行 flavor 隔离厂商差异**：头显专属 manifest 标记、打包 `libopenxr_loader.so` 与商业 SDK 桥接严格放在 `packages/platform-native/hosts/android/xr-flavors/`（`openxr-generic/`、`openxr-pico/` 等）。
- **动态能力协商**：运行时通过 `xrEnumerateInstanceExtensionProperties` 探测扩展、`xrEnumerateSwapchainFormats` 协商格式、`xrEnumerateViewConfigurationViews` 获取推荐分辨率、按适配器能力自动开启 `wgpu::Features::MULTIVIEW`，并采用 `LOCAL_FLOOR → LOCAL` 回退。核心代码不得写死单眼分辨率或厂商名。

## 四层按失效域验收阶梯

每一层只负责消灭对应失效域的问题；严禁用低层通过替代高层结论，也严禁对着模拟器的翻译层噪声做性能优化。

| 层级 | 环境 | 能证实什么（进下一层前必须在此锁死） | 不能证实什么 |
| :--- | :--- | :--- | :--- |
| **Tier 1** | 桌面真 GPU + 单测/集成 | 非对称 FOV Reverse-Z 数学与符号（`m[2][2] = +near/(far-near)`）、立体视差与深度遮挡（光学标定室 / Virtual Pit SBS + Anaglyph 实图）、单通道 Multiview 与双通道像素等价（`max_diff == 0`）、静态 UI 零重绘、严格 Swapchain 析构序、`frame_token` 围栏、ECS/物理/输入/音频契约 | 真实 OpenXR Loader 发现、真实运行时 ABI 校验、Android 包可见性、真机 GPU 性能 |
| **Tier 2** | ARM64 OpenXR 模拟器 + 官方 Khronos Loader | `libopenxr_loader.so` 加载、Android 11+ `<queries>` broker 可见性、`xrInitializeLoaderKHR`、Khronos `openxr.h`/`openxr_platform.h` 枚举与结构体布局、`XR_KHR_vulkan_enable2 → wgpu_hal::vulkan` 接管、会话状态切换（`Ready`/`Stopping`/`Focused`）、6-DOF 世界锁定旋转（`R^T * T(-p)`）、Action Sets、`XR_EXT_hand_tracking`、多图层 `xrEndFrame`（`Projection + Quad`）、冷启无崩溃 | 零售芯片吞吐、72/90Hz 帧节奏、热节流或佩戴舒适度（QEMU/ANGLE/MoltenVK 帧时抖动与鼠标位姿流回弹属模拟器噪声，绝不据此微调引擎热点） |
| **Tier 3** | 零售真机 ADB 遥测 | 真实硬件 Vulkan 适配器（如 Adreno）、动态高分 Swapchain、稳帧 `72/90Hz`、硬件 `FrmCpu`/`FrmGpu`/`MTP`/`ATWGPU`/频率与温升余量、`Stuck/Skip=0`、真实瞳距与物理手势/手柄追踪、`--spatial` 空间合成实图 | 主观佩戴舒适度、眩晕、HUD 观感与交互手感 |
| **Tier 4** | 真人佩戴核查 | 双眼自然融合（无重影/无 Y 翻转）、真实 IMU 6-DOF 延迟与流畅度、Quad HUD 锐度与位置、抓取/捏合手感 | 自动化 CI 回归覆盖 |

## 无真机前应前置的结构性护栏

在拿到真机实测数据前，不要盲目微调 Shader、注视点渲染（FFR）或分辨率缩放；优先落地与芯片无关、确定有益的结构性护栏：

1. **按适配器能力自动开启 `wgpu::Features::MULTIVIEW` 与 `MULTISAMPLE_ARRAY`**：在 `xrCreateVulkanDeviceKHR` / `device_from_raw` 阶段自动请求 `MULTIVIEW` 和 `MULTISAMPLE_ARRAY`，支持单 pass 双眼 MSAA 4x（`D2Array` 瞬态 resolve）；不支持 `MULTISAMPLE_ARRAY` 时平滑回退 1x，不支持 `MULTIVIEW` 时自动回退双通道。
2. **静态 UI 走真实合成器 `XrCompositionLayerQuad`**：仅脏帧上传 RGBA 像素；静态帧跳过 acquire/upload/draw（保持 `quad_rerasters` 不变、`quad_skips` 递增），并随 `XrCompositionLayerProjection` 一同提交。
3. **零分配逐帧探针与机读 `FORGEAX_XR_TELEMETRY` JSON**：在 `OpenXrFrameTelemetry` 记录 `wait_us`、`locate_input_us`、`cpu_record_us`、`end_frame_us`、`frame_interval_us`、`missed_period_count`、`quad_rerasters`/`quad_skips`、`depth_layer_submitted`、`passthrough_active`、`active_blend_mode`、`layers`、`end_rc`，并输出单行 JSON 供 `verify-openxr-device.mjs` 自动判定门禁。

## 实战踩坑红线清单（OpenXR 1.1 + Vulkan2 + Android 16）

以下每条均为 Tier 1/Tier 2 实测提前拦截的真实缺陷：

- **对照官方 Khronos 头文件审计全部 C-ABI 枚举与结构体**：不能只靠手写常量自测；必须逐项核对 `openxr.h` / `openxr_platform.h`（如 `XR_TYPE_VULKAN_INSTANCE_CREATE_INFO_KHR = 1000090000`、`DEVICE = 1000090001`、`GRAPHICS_DEVICE_GET_INFO = 1000090003`）。
- **Android 11+ 必须声明 OpenXR `<queries>` 包可见性**：在 manifest 声明 `org.khronos.openxr.runtime_broker`、`system_runtime_broker`、`OpenXRRuntimeService`、`OpenXRApiLayerService`，动态加载 `libopenxr_loader.so` 时配合 `android:extractNativeLibs="true"`。
- **帧接口必须按 `rc < 0`（`XR_FAILED`）判错，绝不能用 `rc != XR_SUCCESS`**：如 `xrBeginFrame` 返回正值 `XR_FRAME_DISCARDED (9)` 属于非致命成功态，误判为错误会直接锁死帧循环。
- **`xrLocateViews` 必须防过渡帧零四元数**：先读入临时缓冲，仅在 `rc >= 0`、`out_count >= 2`、`XR_VIEW_STATE_ORIENTATION_VALID_BIT` 置位且四元数模长有效时覆盖 `last_views`；`xrEndFrame` 提交前强制归一化/回退单位四元数，防止焦点切换触发 `-39 (XR_ERROR_POSE_INVALID)`。
- **严守 Vulkan2 Swapchain 布局与析构序**：`xrReleaseSwapchainImage` 前 color/quad 图像必须回到 `VK_IMAGE_LAYOUT_COLOR_ATTACHMENT_OPTIMAL`（对 Quad 图像执行 `queue.write_texture` 后需补一个 `LoadOp::Load` 空 pass 完成布局转换）；所有包装外部 `VkImage` 的 `wgpu::Texture` 必须在 `xrDestroySwapchain` 之前释放，且先销毁 Swapchain/Space/Session 再销毁 `XrInstance`。
- **抓取速度历史重置与手柄/手势跟踪器隔离**：抓取开始时清空抛掷速度环形缓冲；手柄握持与手势捏合使用独立 tracker，避免手柄归零立即松开手势捏住的物体。
- **Reverse-Z 深度层必须满足 `near_z > far_z`**：按 OpenXR 1.1 `XR_KHR_composition_layer_depth` 规范，`min_depth (0.0)` 对应 `near_z`、`max_depth (1.0)` 对应 `far_z`。Reverse-Z（`1.0 = near_m`、`0.0 = far_m`）必须传 `near_z = far_m`（如 `100.0`）、`far_z = near_m`（如 `0.05`），统一经 `reverse_z_depth_layer_info()` 构造。
- **双层 Multiview MSAA 4x 必须启用 `wgpu::Features::MULTISAMPLE_ARRAY`**：未启用时 `wgpu-core` 会在创建 `D2Array` + `sample_count=4` 纹理时 panic；必须动态协商并安装 Android Rust panic hook，确保线程 panic 直出 `logcat`。
- **ADB 命令必须显式指定 `-s <serial>` / `--device`（或 `--auto-emulator`）**：先查 `adb devices -l`，严禁误触旁路连接的其他手机或模拟器。

## 快速验收入口

- 桌面真 GPU 立体标定 / Multiview / Virtual Pit / 析构序测试：
  `cargo test --manifest-path packages/render-kernel/rust/Cargo.toml -p forgeax-render-kernel-wgpu xr_`
- Native Runtime C-ABI、OpenXR 常量、捏合算法、HRTF 与遥测测试：
  `cargo test --manifest-path packages/native-runtime/rust/Cargo.toml --no-default-features --features io`
- Android ARM64 NDK OpenXR Vulkan `.so` 交叉编译检查：
  `cargo build --manifest-path packages/native-runtime/rust/Cargo.toml --target aarch64-linux-android --no-default-features --features "io,openxr-vulkan"`
- 统一 CLI 入口（`packages/devkit`）：
  - `forgeax xr doctor` — 核查 Android SDK/NDK/JDK、Rust `aarch64-linux-android` target、XR flavor 清单、脚本与在线 ADB 设备。
  - `forgeax xr build-apk --flavor openxr-generic|openxr-pico --out /tmp/forgeax-openxr.apk` — 一键交叉编译并签名 OpenXR Android ARM64 APK。
  - `forgeax xr verify --auto-emulator --scene kernel`（真机用 `--device <HMD_SERIAL> --flavor openxr-pico --build --scene smoke|kernel [--passthrough]`）— 自动装包、拉起采样、执行 Tier 2/3 门禁并在仓库外产出 JSON + HTML 验收报告。
- 等效直接脚本：`node packages/native-runtime/scripts/build-openxr-android-apk.mjs` 与 `node packages/native-runtime/scripts/verify-openxr-device.mjs`。
- TypeScript 套件：`packages/xr`、`apps/xr-lab`、`packages/render`（`asymmetric-fov`）、`packages/render-kernel`（`temporal-history-views`）、`packages/input`（`xr-input-snapshot`）。
- 权威契约入口：
  - `packages/xr/README.md`
  - `packages/native-runtime/rust/src/xr_openxr_abi.rs`
  - `packages/native-runtime/rust/src/xr_openxr_session.rs`
  - `packages/render-kernel/rust/crates/kernel-wgpu/src/xr_presentation.rs`
  - `packages/platform-native/hosts/android/xr-flavors/README.md`
