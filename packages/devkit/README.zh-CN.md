# `@forgeax/engine-devkit`

[English](README.md) · **简体中文**

ForgeAX 命令行（`forgeax`）与开发宿主后端，提供项目脚手架、检查构建、持久化 `dev start` / 批量多机位 `dev look` / `dev eval`、`rhi` GPU 截帧与跨平台交付能力。

`dev look --regions` 返回各机位最终 PNG 的矩形区域数据。`--samples` 独立读取色调映射前的 HDR 像素及场景命中信息。[坐标与单位](features/devkit-cli-workflow.md#parameters--defaults)。

## 特性文档与契约

- 特性说明：[ForgeAX DevKit CLI & Live Observation](features/devkit-cli-workflow.md)（`tooling.devkit`）、[RHI GPU Frame Capture & Replay](../rhi-debug/features/rhi-frame-debug.md)（`tooling.rhi-debug`）
- 包级门面与核心契约：[Persistent live control](README.md#persistent-live-control)、[Startup diagnostics](README.md#startup-diagnostics)、[RHI debug operations](README.md#rhi-debug-operations)
- 消费者指南：[CLI Skill](features/devkit-cli-workflow.md)
