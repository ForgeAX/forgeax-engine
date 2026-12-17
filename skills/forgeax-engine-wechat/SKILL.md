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
This skill supplies Engine integration, reusable tools and field-tested diagnosis.
Start with the relevant row; the historical observations in Sources are scoped
results, not a requirement to repeat every past experiment.

## Choose the next action

| Task | Read |
| --- | --- |
| New session or an unfamiliar symptom | Field guide |
| Install/find official tools; connect a remote machine | Setup |
| Login QR, client authorization, pending tasks and tool-result handling | Tooling |
| Build, compress, validate and transfer the ordinary publication | Build |
| Own one simulator, find the actual game realm, inspect UI and drive controls | Simulator |
| Discover a phone, use official preview, capture original failures and edit forms | Android device |
| Startup stalls, missing native error fields, package reads or plugin waits | Structured startup workflow |
| Prepare independent native contacts on Android | Multi-touch |
| WASM growth, native completion or resources not retiring | Memory diagnosis |
| Slow frames, host contention, UI/scene CPU and GPU attribution | Performance |
| Repeatable walk/run/jump and camera rotation with completed-frame timing | Gameplay benchmark |
| HTML/CSS layout, glyphs, controls and GPU UI parity | Blitz |
| Joystick, run, jump, camera and input cancellation | Mobile game |
| Clipped/missing pixels or an unexplained backend difference | Canvas positive control, then RHI capture and shader sources |
| Native clock/display, missing globals, resource startup or Host lifecycle | Engine integration |
| Local execution, classic Worker or V2 admission and integration | Worker execution |
| Native sockets, audio, remote resources or disk cache | Native services |
| Select a reusable script or its regression suite | Toolbox |
| Decide what a result proves and publish evidence | Verification |
| Check official authorities or dated qualification | Sources |

## Quick start & workflow

1. Build the WeChat Mini Game bundle from the game root via the Engine CLI (`pnpm exec forgeax help project package --json` for target flags) so the WASM/glue/asset bundle closure stays aligned.
2. Confirm `compileType: "game"`, the project path, AppID, and target in WeChat DevTools (using Tencent's installed `wechatide-skill` for official DevTools CLI operations).
3. Debug in the cheapest environment that reproduces the issue: desktop browser WebGL for gameplay/logic, WeChat simulator for native Host/UI/bundle startup, and a real device for GPU drivers, touch, network and frame-rate checks.
4. For rendering defects without an obvious startup/asset error, capture a frame with [forgeax-engine-rhi-debug](../forgeax-engine-rhi-debug/SKILL.md). Keep AppIDs, account state, QR images and raw logs out of tracked sources.
