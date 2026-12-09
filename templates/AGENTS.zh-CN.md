**语言**：[English](AGENTS.md) · **简体中文**

> [!NOTE]
> 本文供人阅读；工具入口为英文 `AGENTS.md`。命令、API 和工程约束与英文版一致。

# ForgeAX 游戏工程指南

基于 `@forgeax/engine` 的 TypeScript 游戏。本项目在 `package.json` 中固定 `@forgeax/engine` 版本；通过 `pnpm exec forgeax` 运行 CLI 命令。

## 快速参考（按需查阅）

按当前任务需要查阅即可，写代码前无需通读文档或先写规划文件：

- **引擎能力与默认行为**：[引擎概览](skills/forgeax-engine-authoring/ENGINE-OVERVIEW.md)
- **导入路径与签名**：[API 索引](skills/forgeax-engine-authoring/references/api-index.md)
- **CLI 命令与参数**：`pnpm exec forgeax help --tree --json` 或 `pnpm exec forgeax help <command> --json`
- **专题技能**（按需打开）：`forgeax-engine-app`（循环/输入）、`forgeax-engine-ecs` / `forgeax-engine-state`、`forgeax-engine-render-pipeline`（相机/光照/天空/后处理）、`forgeax-engine-material` / `forgeax-engine-shader`、`forgeax-engine-modeling`、`forgeax-engine-physics`、`forgeax-engine-ui`、`forgeax-engine-vfx`、`forgeax-engine-water`、`forgeax-engine-audio`、`forgeax-engine-assets`、`forgeax-engine-cli`。

## 引擎契约

- **根插件与执行域**：`forge.json#roots` 选择插件根（`engine` 在 Engine Worker 中运行游戏逻辑，`frontend` 负责 DOM/UI 与 Web Audio）。稳定 GUID 标识资产身份。
- **资产**：在 `assets/` 中创作源文件（`*.pack.ts`、`*.pack.json`、`<file>.meta.json`）；`dist/`、`pack-index.json`、DDC 和 `.forgeax/` 为生成产物。运行时创建的资产用 `ctx.assets.create(...)` 绑定，并在 `ctx.effect()` 中释放。
- **插件**：游戏逻辑是原生 Cordis `Plugin`，清理逻辑注册在 `ctx.effect()` 中。
- **导入路径**：仅导入 `@forgeax/engine` 或 `@forgeax/engine/<package-directory>`。
- **指针锁定**：默认点击画布会锁定指针用于鼠标视角；光标瞄准类游戏在启动时调用一次 `gameHost.setPointerLockAllowed(false)`。
- **HDR**：光照、自发光与 bloom 在最终曝光与色调映射前均保持未钳制的场景线性 HDR 值。
- **初始模板**：`game-3d` 自带示例角色、相机、场景和 UI（`assets/player`、`assets/camera`、`assets/ui`），可按需修改、替换或直接删除。

## 运行、测试、构建与预览

- **打开 View**：`pnpm exec forgeax project view --json`（可选的场景与资产检查工具）。
- **本地迭代**：`pnpm exec forgeax dev start` 直接服务源码；Vite/DevKit 会自动处理 TypeScript 和 Pack 资产，无需预先 build 或手动 `tsc`。
- **构建与预览**：`pnpm exec forgeax project build` 生成 `dist/`，`pnpm exec forgeax project preview` 带 COOP/COEP 头提供本地预览。`pnpm typecheck` 是独立检查，不是启动前提。

常用命令：

```bash
pnpm exec forgeax project check --json                          # 工程与依赖检查
pnpm exec forgeax dev start --headless true                     # 预热开发服务（可选）
pnpm exec forgeax dev look --hide-ui true --json                # 视觉改动后快速抓取场景 PNG
pnpm exec forgeax project play scripts/playthrough.mjs --json   # 真实输入与状态的脚本游玩
pnpm exec forgeax project build --out-dir release --base ./     # 静态发行构建
pnpm exec forgeax project preview --dist release                # 带 COOP/COEP 预览发行版
```

做视觉调整时，`dev look` 可在已启动的 `dev start --headless true` 上快速出图。需要玩法验收时，可按游戏逻辑调整 `scripts/playthrough.mjs`（`play.advance`、`play.state`、`play.waitFor`，见 [playthrough API](skills/forgeax-engine-authoring/references/api/play.md)）或使用自己的浏览器检查方式。

如果当前环境无法启动浏览器，如实说明已运行的检查、失败命令及报错，以及尚未验证的运行时项即可。
