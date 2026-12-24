**语言**：[English](SKILL.md) · **简体中文**

> [!NOTE]
> 本文供人阅读；工具入口为英文 `SKILL.md`。

# forgeax-engine-wechat

ForgeAX 微信小游戏开发与诊断。适用于通过官方 AI DevTools 构建或运行普通游戏、验证模拟器和真机行为，以及调查原生 UI、渲染、性能与内存。

准确的官方 CLI 契约以腾讯已安装的 `wechatide-skill` 为准。本技能提供 Engine 集成、`scripts/` 下的可复用工具与经过实测的诊断流程。从下方相关行开始，脚本参数用 `--help` 查看。

## 选择下一步

| 任务 | 所属契约 / 脚本 |
|:--|:--|
| 构建、压缩、验证和传输普通发行产物 | [DevKit 微信打包](../../packages/devkit/README.md#wechat-mini-game)、[打包目录与二进制资产](../../packages/platform-wechat/README.md#packaged-catalog-and-binary-assets)、[build_digest_probe.mjs](scripts/build_digest_probe.mjs) |
| 管理一个模拟器，找到实际游戏 realm，检查 UI 并操作控件 | [wechatide.py](scripts/wechatide.py)、[wait_game.py](scripts/wait_game.py)、[recover_simulator_report.py](scripts/recover_simulator_report.py)、[trace_simulator_keyboard.py](scripts/trace_simulator_keyboard.py) |
| 发现 Android 手机、截屏、驱动输入与反向端口转发 | [android_device.py](scripts/android_device.py)、[android_game_capture.py](scripts/android_game_capture.py)、[android_game_input.py](scripts/android_game_input.py)、[android_reverse.py](scripts/android_reverse.py) |
| 启动卡住、原生错误字段缺失、包读取或插件等待 | [diagnose_phone_startup.py](scripts/diagnose_phone_startup.py)、[phone_startup_report_prefix.js](scripts/phone_startup_report_prefix.js)、[phone_report_recovery.mjs](scripts/phone_report_recovery.mjs) |
| 在 Android 准备独立的原生触点 | [android_game_multitouch.py](scripts/android_game_multitouch.py) |
| WASM 增长、原生完成或资源未释放 | [analyze_phone_lifetime.py](scripts/analyze_phone_lifetime.py)、[measure_wasm.mjs](scripts/measure_wasm.mjs)、[原生图形初始化](../../packages/platform-wechat/README.md#packaged-native-graphics-initialization) |
| 帧慢、Host 争用、UI 与场景 CPU/GPU 归因 | [analyze_frame_receipts.mjs](scripts/analyze_frame_receipts.mjs)、[profile_game_cpu.mjs](scripts/profile_game_cpu.mjs)、[analyze_game_scene_profile.mjs](scripts/analyze_game_scene_profile.mjs)、[mac_headroom.py](scripts/mac_headroom.py)、[android_headroom.py](scripts/android_headroom.py) |
| 可复用的 Engine 优化技术，离线 CPU/GPU 或 A/B 分析 | [Engine 性能](../forgeax-engine-performance/SKILL.zh-CN.md) |
| 使用已完成帧计时，重复行走、跑步、跳跃及相机旋转 | [build_gameplay_benchmark.mjs](scripts/build_gameplay_benchmark.mjs)、[run_simulator_gameplay_benchmark.mjs](scripts/run_simulator_gameplay_benchmark.mjs)、[run_phone_gameplay_benchmark.py](scripts/run_phone_gameplay_benchmark.py)、[analyze_gameplay_performance.mjs](scripts/analyze_gameplay_performance.mjs) |
| HTML/CSS 布局、字形、控件和 GPU UI 一致性 | [ui-blitz 契约](../../packages/ui-blitz/README.md)、[build_blitz_probe.py](scripts/build_blitz_probe.py)、[run_ui_gpu_benchmark.mjs](scripts/run_ui_gpu_benchmark.mjs)、[analyze_ui_cpu_profile.py](scripts/analyze_ui_cpu_profile.py) |
| 像素被裁切、缺失或后端差异原因不明 | 先用 [sample_canvas.py](scripts/sample_canvas.py) / [read_canvas.js](scripts/read_canvas.js) 做画布正向对照，再用 [capture_rhi.py](scripts/capture_rhi.py)、[collect_shader_sources.py](scripts/collect_shader_sources.py) 与 [RHI Debug](../../packages/rhi-debug/features/rhi-frame-debug.md) |
| 原生时钟与显示、全局对象缺失、资源启动或 Host 生命周期 | [启动标准与文本读取](../../packages/platform-wechat/README.md#bootstrap-standards-and-published-text)、[执行范围](../../packages/platform-wechat/README.md#execution-scope) |
| 本地执行与 Worker 边界 | [执行范围](../../packages/platform-wechat/README.md#execution-scope)、[同域消息通道](../../packages/platform-wechat/README.md#same-realm-message-channels)、[build_worker_probe.mjs](scripts/build_worker_probe.mjs) |
| 原生 socket、音频、远程资源或磁盘缓存 | [原生联机传输](../../packages/platform-wechat/README.md#native-multiplayer-transport)、[原生音频](../../packages/platform-wechat/README.md#native-audio)、[远程发行与磁盘缓存](../../packages/platform-wechat/README.md#remote-publications-and-disposable-disk-cache) |
| 运行可复用脚本回归测试 | [test_scripts.py](scripts/test_scripts.py) 与 `skills/forgeax-engine-wechat/scripts/__tests__/` |

## 以实际游戏为权威

确认 `compileType: "game"`、DevTools 主机上的工程路径、AppID 和预期目标。复用已提供的值。阅读已安装官方技能的版本，检查状态，并通过其 UI 完成实际登录及客户端设置。二维码需要用户处理时，显示真实图片并发送明确的输入通知；只有进度图片可能被忽略。

通过负责该功能的 Engine 或 DevKit 生产器构建。保留完整匹配的 WASM、glue、来源信息及产物清单。导入成功、预览上传、夹具或独立 GL fence，都不能替代普通 App/World/Catalog 路径及 Renderer 完成的场景帧。

选择能复现失败且成本最低的环境。使用硬件 WebGL 的 Mac 浏览器可加速所属模块修复；官方模拟器验证其原生 Host，手机验证自身运行时与驱动。仅手机发生的失败需要直接手机证据，不绕行未变化的模拟器。每项结果记录实际目标和后端，并遵循用户当前优先级。

默认迭代顺序：所属模块回归测试 → 官方模拟器中的完整普通游戏 → 手机。共享 CPU 工作、Bundle 验证和启动逻辑，应先本地复现，再开始另一轮漫长的手机周期。模拟器路径正常后，用手机验证原生下载与网络、设备 GPU、触控、生命周期和最终 FPS；模拟器吞吐不能证明手机预算达标。若已证实仅手机失败，保留模拟器对照，直接诊断失败目标。

没有明确启动或资产原因的渲染失败，遵循 [forgeax-engine-rhi-debug](../../packages/rhi-debug/features/rhi-frame-debug.md)：先捕获失败帧，检查工作和资源，再进行推测性着色器修改。性能问题先建立 Host 资源余量和可重复负载；分别开展正确性捕获、侵入式分析和无插桩验收。

只保留一个本任务拥有的活动模拟器，不使用时关闭。保留其他会话的工程和手机活动。原生输入前观察前台，目标变化时停止。输入坐标必须对应已审阅的当前截图。

将已复现的所属模块失败转为小范围回归测试；复用未变化的构建与资产。将命令、源码身份、实际交互、已完成帧、原始失败和已审阅截图一起保存。只发布脱敏结果，图片链接必须可访问。账号状态、AppID、设备身份、二维码图片和原始日志保留在跟踪源码之外。

证据缺失时扩展所属诊断入口。收集、有界传输、清理、测试和解释在本目录中一并维护；临时探针成功后，先归入该路径再重复依赖。日常调查不要依赖修改生成代码块或私有全局对象。明确展示不可用能力和未完成报告。
