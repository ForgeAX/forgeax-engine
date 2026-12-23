---
name: forgeax-engine-wechat
description: >-
  ForgeAX WeChat Mini Game development and diagnosis. Use when building or running
  an ordinary game with official AI DevTools, validating simulator/phone behavior,
  or investigating native UI, rendering, performance and memory.
---

# forgeax-engine-wechat

[Simplified Chinese](SKILL.zh-CN.md)

Use Tencent's installed `wechatide-skill` for the exact official CLI contract.
This skill supplies Engine integration, reusable scripts under `scripts/`, and field-tested diagnosis.
Start with the relevant row below; run any script with `--help` for its exact flags.

## Choose the next action

| Task | Owner contract / script |
| --- | --- |
| Build, compress, validate and transfer the ordinary publication | [DevKit WeChat packaging](../../packages/devkit/README.md#wechat-mini-game), [Packaged Catalog and binary assets](../../packages/platform-wechat/README.md#packaged-catalog-and-binary-assets), [build_digest_probe.mjs](scripts/build_digest_probe.mjs) |
| Own one simulator, find the actual game realm, inspect UI and drive controls | [wechatide.py](scripts/wechatide.py), [wait_game.py](scripts/wait_game.py), [recover_simulator_report.py](scripts/recover_simulator_report.py), [trace_simulator_keyboard.py](scripts/trace_simulator_keyboard.py) |
| Discover an Android phone, capture screens, drive input and set up reverse port forwarding | [android_device.py](scripts/android_device.py), [android_game_capture.py](scripts/android_game_capture.py), [android_game_input.py](scripts/android_game_input.py), [android_reverse.py](scripts/android_reverse.py) |
| Startup stalls, missing native error fields, package reads or plugin waits | [diagnose_phone_startup.py](scripts/diagnose_phone_startup.py), [phone_startup_report_prefix.js](scripts/phone_startup_report_prefix.js), [phone_report_recovery.mjs](scripts/phone_report_recovery.mjs) |
| Prepare independent native contacts on Android | [android_game_multitouch.py](scripts/android_game_multitouch.py) |
| WASM growth, native completion or resources not retiring | [analyze_phone_lifetime.py](scripts/analyze_phone_lifetime.py), [measure_wasm.mjs](scripts/measure_wasm.mjs), [Packaged native graphics initialization](../../packages/platform-wechat/README.md#packaged-native-graphics-initialization) |
| Slow frames, host contention, UI/scene CPU and GPU attribution | [analyze_frame_receipts.mjs](scripts/analyze_frame_receipts.mjs), [profile_game_cpu.mjs](scripts/profile_game_cpu.mjs), [analyze_game_scene_profile.mjs](scripts/analyze_game_scene_profile.mjs), [mac_headroom.py](scripts/mac_headroom.py), [android_headroom.py](scripts/android_headroom.py), [Engine performance](../forgeax-engine-performance/SKILL.md) |
| Repeatable walk/run/jump and camera rotation with completed-frame timing | [build_gameplay_benchmark.mjs](scripts/build_gameplay_benchmark.mjs), [run_simulator_gameplay_benchmark.mjs](scripts/run_simulator_gameplay_benchmark.mjs), [run_phone_gameplay_benchmark.py](scripts/run_phone_gameplay_benchmark.py), [analyze_gameplay_performance.mjs](scripts/analyze_gameplay_performance.mjs) |
| HTML/CSS layout, glyphs, controls and GPU UI parity | [ui-blitz contract](../../packages/ui-blitz/README.md), [build_blitz_probe.py](scripts/build_blitz_probe.py), [run_ui_gpu_benchmark.mjs](scripts/run_ui_gpu_benchmark.mjs), [analyze_ui_cpu_profile.py](scripts/analyze_ui_cpu_profile.py) |
| Clipped/missing pixels or an unexplained backend difference | [sample_canvas.py](scripts/sample_canvas.py) and [read_canvas.js](scripts/read_canvas.js), then [capture_rhi.py](scripts/capture_rhi.py), [collect_shader_sources.py](scripts/collect_shader_sources.py), and [forgeax-engine-rhi-debug](../../packages/rhi-debug/features/rhi-frame-debug.md) |
| Native clock/display, missing globals, resource startup or Host lifecycle | [Bootstrap standards and published text](../../packages/platform-wechat/README.md#bootstrap-standards-and-published-text), [Execution scope](../../packages/platform-wechat/README.md#execution-scope) |
| Local execution and Worker boundaries | [Execution scope](../../packages/platform-wechat/README.md#execution-scope), [Same-realm message channels](../../packages/platform-wechat/README.md#same-realm-message-channels), [build_worker_probe.mjs](scripts/build_worker_probe.mjs) |
| Native sockets, audio, remote resources or disk cache | [Native multiplayer transport](../../packages/platform-wechat/README.md#native-multiplayer-transport), [Native audio](../../packages/platform-wechat/README.md#native-audio), [Remote publications and disposable disk cache](../../packages/platform-wechat/README.md#remote-publications-and-disposable-disk-cache) |
| Run the reusable script regression suite | [test_scripts.py](scripts/test_scripts.py) and `skills/forgeax-engine-wechat/scripts/__tests__/` |

## Quick start & workflow

Check [the package contract](../../packages/platform-wechat/features/wechat-mini-game.md#host-contract)
when inspecting UI. The generated host mounts Blitz from the initialized wgpu
module. Look for a dirty `screen-native-ui` pass and the final composite. A separate
`ui.wasm.br` indicates a stale package.

1. Build the WeChat Mini Game bundle from the game root via the Engine CLI (`pnpm exec forgeax help project package --json` for target flags) so the WASM/glue/asset bundle closure stays aligned.
2. Confirm `compileType: "game"`, the project path, AppID, and target in WeChat DevTools (using Tencent's installed `wechatide-skill` for official DevTools CLI operations).
3. Debug in the cheapest environment that reproduces the issue: desktop browser WebGL for gameplay/logic, WeChat simulator for native Host/UI/bundle startup, and a real device for GPU drivers, touch, network and frame-rate checks.
4. For rendering defects without an obvious startup/asset error, capture a frame with [forgeax-engine-rhi-debug](../../packages/rhi-debug/features/rhi-frame-debug.md). Keep AppIDs, account state, QR images and raw logs out of tracked sources.
