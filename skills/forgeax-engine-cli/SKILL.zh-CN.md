# forgeax-engine-cli 中文参考

[English tool entry](SKILL.md)

供人阅读的简体中文版本；工具入口仍为英文 `SKILL.md`。

## 快速契约

从游戏根目录执行 `pnpm exec forgeax <path> ... --json`（或加 `--root <dir>`）。精确参数以 `forgeax help <path> --json` 为准（`help --tree --json` 列出完整命令树）。

| 步骤 | 命令 | 说明 |
|:--|:--|:--|
| 校验工程 | `project check` | 检查 Node/pnpm、清单、依赖并试烘 JSON 资产 |
| 单测/类型 | `pnpm test`、`pnpm typecheck` | `project test` 运行工程测试门禁（见 [App 指南](../forgeax-engine-app/SKILL.zh-CN.md)） |
| 资产检查 | `asset verify`、`asset list`、`asset inspect <guid>`、`asset plugin inspect` | 检查 GUID、sidecar、Pack 闭包与根插件 GUID |
| 启动实时游戏 | `dev start [--headless true] [--backend auto]` | 持久化热运行时；默认有头，`--backend auto` 优先硬件 GPU |
| 运行状态 | `dev status [--detail]` | 返回 `phase`、`revision`、`url` 及帧统计；`--detail` 展开 `workers`/`execution` |
| 运行验收 | `dev verify [--revision <rev>] [--require-ui]` | 运行时验收门禁；`blocked` 即不通过 |
| 脚本实玩 | `project play <script>` | 在独立运行时执行真实输入回放 |
| 截图 | `dev capture [--output <png>] [--checkpoint <name>]` | 须打开核验 PNG 文件 |
| 画面迭代 | `dev look [--hide-ui true] [--viewports WxH,...] [--cameras '[…]']` | 等待最新改动、反射探针与 2 个新帧后出图（`lens.fov` 为垂直弧度，严格在 `(0, Math.PI)` 内） |
| HDR/泛光探针 | `dev look --view luminance`、`dev look --samples '[[x,y]]'` | 曝光前亮度热力图（相对 bloom 阈值档位）与逐像素 HDR/表面回读（最多 32 点） |
| 实时求值 | `dev eval --revision <rev> --code '<js>'` | 必须带 `revision`；`_import('@forgeax/engine/<facade>')` 解析公开模块 |
| 相机/查找 | `dev find --name <n>`、`dev focus --name <n>`、`dev camera set/release` | 临时观察相机，不修改场景文件 |
| 重载/停止 | `dev reload`、`dev stop` | 重载使旧 `revision` 与实体引用失效 |
| 生产构建 | `project build`、`project preview` | 构建并本地 HTTP 预览 `dist/` |
| 发布打包 | `project package [--format web-zip\|single-html\|tauri\|native] [--output <file>]` | 仅在需要发布包时执行 |
| 交互查看器 | `project view`、`backend status`、`backend stop` | 交互式场景与资产审阅 |

- **版本与就绪**：每次观察均返回 `revision`，传给 `eval` 防陈旧调用；实时命令在 `--ready-timeout-ms`（默认 `120000`）内自动等待热重载完成。
- **Worker 超时预算**：`package.json#forgeax.startupTimeoutMs`（DevKit 默认 `null` 不限时）与 `package.json#forgeax.frameTimeoutMs`（稳态默认 `2000` ms；冷启动场景装填与材质着色器编译自动使用启动预算）。
- **画布倍率**：通过 `devkitAppOptions.canvasPixelRatio` 配置（正有限数或 `'device'`，省略默认 `1`）。
- **宿主浏览器**：仅 owner 启动的页面持有 App bridge 令牌（`dev status.url` 不含令牌，外部标签页可正常游玩但桥接返回 `4403` / `live-bridge-not-owner`）。
- **紧凑 JSON**：默认省略大字段并在 `omitted.fields` 列出，按需加 `--detail`。

## 画面迭代与实时检查

光照/材质/相机调优时保持一个 `dev start --headless true --json` 宿主：
- `dev look` 相机对象：`{ name?, position, target, up?, lens?: { fov?, near?, far? } }`；`lens.fov` 必须为严格在 `(0, Math.PI)` 内的垂直弧度（角度乘 `Math.PI / 180`），`near > 0`、`far > near`，非法值立即报 `live-look-invalid-camera`。
- `dev eval` 中 `_import()` 只能引用公开 `@forgeax/engine/<facade>` 子路径。

<a id="browser-compositor-capture"></a>
## 浏览器合成截图与实玩脚本

在 `project play <script>` 中：等待 `html[data-forgeax-input="open"]` 后再发送输入；在调用 `capture(name)` 前写入 `document.documentElement.dataset.forgeaxCaptureReady`；单次阻塞运行，不要轮询。

## 生产构建与打包

- `project build --json` 生成 `dist/` 与 `dist/forgeax-dist.json` 摘要；`project preview --json` 提供本地 HTTP 预览。
- `project package` 支持 `web-zip`、`single-html`、`tauri`、`native` 格式。

<a id="rhicapture-single-frame-capture"></a>
### rhiCapture：单帧 GPU 抓帧

仅用于排查无法解释的渲染或着色器问题：
1. 以 `pnpm exec forgeax dev start --headless true --rhi-capture true --json` 启动宿主（设备创建时挂载，运行中不可切换）。
2. 复现目标机位（`dev camera set` / `dev look`）。
3. 执行 `pnpm exec forgeax rhi capture --json` 抓取 `.rhitape`，按 [`forgeax-engine-rhi-debug`](../forgeax-engine-rhi-debug/SKILL.zh-CN.md) 分析 Pass、绑定、WGSL 与纹理回读。
4. 排查完毕后运行 `dev stop --json` 关闭宿主。

### CPU 性能剖析

用 `dev profile`（参数见 `forgeax help dev profile --json`）采集 JS/Worker CPU Profile。
