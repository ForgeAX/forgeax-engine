---
name: forgeax-engine-vsthree
description: 受控 A/B 视觉质量、Token 与耗时评测流程，将 ForgeAX 原生 API 直接与上游原生 Three.js 对比。用于在引擎迭代中衡量画质上限、AI 创作直觉与开发效率。
---

# ForgeAX 原生 vs 原生 Three.js 视觉 A/B 盲评与自进化迭代流程

[English](SKILL.md)

本 Skill 用于执行公平、可复现、严格盲评的 A/B 实验：在相同的高画质上限 3D 场景题目下，将 **ForgeAX Engine 原生开发方式** 直接与 **上游原生 `three`（Three.js 本身，例如 `three@0.187.0`，不经过 `@forgeax/engine/three` 或任何游戏引擎适配层）** 对比，定位画面与效率差距的真实根因，对照 UE 5.9 源码与 `rhi-debug` 证据迭代引擎与特性文档，并在新一轮无引导盲评中验证提升。

## 1. 启动前严格控制基线

保持除渲染技术栈外的全部变量一致，确保盲评结论与 Token/耗时统计反映真实引擎差距而非环境噪音：

1. **工作区隔离**：在引擎仓之外新建独立目录（如 `~/projects/forgeax-visual-ab/<round-id>/`），包含两个同级子项目：
   - `arm-native`：基于候选版本 `.tgz` 内 `empty` 模板初始化的 ForgeAX 原生项目。
   - `arm-vanilla-three`：极简 Vite + TypeScript + 上游 `three`（如 `three@0.187.0`、`@types/three`、`vite` 及 Playwright 截图脚本）项目，**零 `@forgeax/*` 依赖**。
2. **本地打包引擎候选 `.tgz`**：
   - 在独立引擎工作树（`.worktrees/<branch>`）内保持**干净的 git 工作区**（`pack-engine.mjs` 拒绝 dirty checkout）。
   - 若上游 `main` 改动过 Rust/WASM crate，先同步 WASM 校验产物：`pnpm -F @forgeax/engine-render-wasm fetch-wasm`。
   - 执行打包：
     ```bash
     pnpm exec node scripts/forgeax/pack-engine.mjs --version 0.8.0-vsthree.rN --output ~/projects/forgeax-visual-ab/engine-packages
     ```
3. **基于本地 `.tgz` 初始化中性 `arm-native`**：
   - 一律使用 `empty` 模板（禁止使用预置场景/相机/UI 的 `game-3d`）。
   - 注意：`forgeax project new` 在版本号不匹配 `0.0.0-` 或 `-local.` 时会从 npm registry 拉包。对 `0.8.0-vsthree.rN` 这类本地候选包，直接从 `.tgz` 解压 `package/authoring/templates/empty`，将 `package.json` 的 `@forgeax/engine` 指向 `file:../../engine-packages/forgeax-engine-<version>.tgz`，执行 `pnpm install --no-frozen-lockfile` 与 `pnpm exec forgeax project init --install false`（若额外写入 `@forgeax/engine-devkit` 则移除），交接前验证 `pnpm typecheck` 与 `pnpm exec forgeax project build` 通过。
4. **一致模型与运行环境**：两路使用相同的 Agent CLI（`agy --dangerously-skip-permissions -i "<prompt>"`）、相同模型（如 `Gemini 4 Neon (High)`）与同一台机器。

## 2. 场景题目、零引导约束与技术栈隔离

两路拿到**完全相同的场景描述与交付要求**，仅前置的渲染路径约束不同：

- **高上限视觉测试维度**：每轮可更换具体题材（如雨夜海港电车老街、黄昏灯塔石桥、古运河夜景等），但持续覆盖核心视觉压测轴：
  - 室外建筑体量与砖石/木材/金属 PBR 质感对比；
  - 湿润地面/水洼反射（`PlanarReflection` / `SSR` / `ReflectionProbe`）；
  - 真实水体（`SingleLayerWater` 海洋/运河/海港波浪与岸线泡沫）；
  - 体积云 + 物理大气或夜景天空盒 + HDR 光照与冷暖色温对比（暖色实用灯具 vs 冷色暮光/月光）；
  - 雾效/空气透视、HDR Bloom、阴影/接触阴影/AO，以及必要时的清晰 3D 招牌文字。
- **自包含规则**：禁止外网下载模型或贴图，所有几何与 PBR 贴图均程序化生成或复用引擎内置资产（`@forgeax/engine/content`、`@forgeax/engine/water/content`）。
- **纯画面规则**：不评玩法，禁止任何 HUD、UI 文字、FPS 角标或水印。
- **严格零引导规则**：Prompt 中**禁止**提及具体引擎 API 名称、参数名、旧 skill 名称或调参技巧。让 `arm-native` 完全通过项目自带的 `AGENTS.md` → `forgeax-engine-authoring` → 特性树目录与单特性文档自主学习与创作。
- **4 张标准机位截图**（`1280×720` PNG，无 HUD，输出到 `shots/`）：
  1. `shots/shot-1-hero.png` — 广角主景建立镜头；
  2. `shots/shot-2-mid.png` — 中景建筑与 PBR 材质工艺；
  3. `shots/shot-3-closeup.png` — 近景光照、湿润反射与细节；
  4. `shots/shot-4-aerial.png` — 俯瞰鸟瞰总览（布局、水体、天空/地平线）。
- **严格范式隔离**：
  - **`arm-vanilla-three`**：必须直接使用上游 `three`（允许 `three/addons/...` 与 WebGLRenderer/WebGPURenderer）完成全部渲染，不得依赖 ForgeAX 或其他引擎封装。
  - **`arm-native`**：必须纯用 ForgeAX 原生 API（`@forgeax/engine/<package>`、原生 Pack/Plugin、原生着色器与后处理），严禁导入 `@forgeax/engine/three` 或安装 `three`。
- **互相不可见**：明确禁止两路读取同级 `../arm-*` 目录，并在收尾时停止所有 dev/preview 进程。

## 3. 通过 Console 并行拉起与监控 `agy` 子会话

1. 通过 `forgeax-console.sh --local-auth discover` 与 `sessions list` 获取本地 Console（`console-mac`）和父会话 ID。
2. 调用 `POST /api/sessions` 创建两个子会话：`command: "agy"`、`args: ["--dangerously-skip-permissions", "-i", prompt]`，并绑定 `parent: { consoleId, sessionId }`（`agy` 必须使用 `-i`，不可传位置参数）。
3. 确认两路完成工作区信任并进入 `workStatus: "working"`，记录绑定会话 ID。以信任确认后的首条 `transcript.jsonl` 时间戳到最终 `PLANNER_RESPONSE` 时间戳计算真实耗时。
4. 通过定时唤醒（每 3–5 分钟检查一次，禁止忙轮询）跟进直到两路均 `completed` 且各自 4 张截图就绪。

## 4. 隔离审计、封存指标与交付无损 Base64 独立盲评 HTML

向评审者展示任何图像或数据之前：

1. **验证范式隔离**：确认 `arm-native` 零 `@forgeax/engine/three` 或 `three` 导入；确认 `arm-vanilla-three` 零 `@forgeax/*` 依赖。
2. **验证截图完整性**：核对 8 张 PNG 均为 `1280×720`、非黑屏、无 HUD/水印/可识别文字。
3. **提取精确运行指标**（盲评揭晓前严格封存）：
   - 总耗时（`endedAt - startedAt`）、规划步数（`PLANNER_RESPONSE` 计数）；
   - `input_tokens`（未命中缓存）、`cache_read_tokens`、`output_tokens` 与总 Token；
   - 工具调用分布：`read_file` 总数、特性树阅读数（特性目录与单特性文档）、旧 skill 阅读数、文件编辑数、命令执行数及**失败命令数**。
4. **密码学随机盲化与 Base64 内嵌**：
   - 将 `{arm-vanilla-three, arm-native}` 随机映射为 `作品 A` / `作品 B`，将 8 张图拷贝至匿名目录 `blind-review-rN/work-A/` 与 `work-B/`，把密钥和指标写入 `sealed-key-and-metrics.json`。
   - 生成**100% 自包含的单文件盲评 HTML**（`blind-review-rN/index.html`），所有 PNG 必须以 `data:image/png;base64,...` 内嵌（禁止外链相对路径或 `file://` 路径，避免打开时图片失效）。
5. **严格盲评纪律**：评审者给出盲评结论前，不得泄露哪一路先完成、各自耗时或 Token 数据。

## 5. 揭晓、根因归类与引擎迭代

评审者给出盲评结论后：

1. **揭晓对照表**：公开 A/B 映射与耗时、步数、Token、命令失败数及文档阅读量对照。
2. **三类根因拆解**（基于 transcript、场景源码与 `rhi-debug` 抓帧证据）：
   - **真实引擎渲染/着色器/管线缺陷**：如无 Atmosphere 时体积云 Skylight SH DC 缺失、平面反射方向错误、冷启动 PMREM 探针延迟、阴影偏移瑕疵、雾/Bloom/色调映射缺陷等。
   - **易用性与默认值缺口**：如灯光 Kelvin 色温开关（`useTemperature`/`temperature`）、成对字段默认值（`WaterZoneInput.farWaterLevelM`）、冷帧超时、静默丢参数、过重的接入样板代码。
   - **特性树与文档缺口**：缺少最小可运行示例、缺少内置 `EngineContent`/`WaterContent` GUID 说明、遗漏 opt-in 开关（如 `devkitAppOptions: { water: true }`）或缺失特性文档。
   - 将单次 Agent 构图失误与系统性引擎缺口明确区分。
3. **引擎修复与文档规范**：
   - **严格对齐本地最新 UE 源码（UE 5.9.0）**：修改渲染、光照、阴影、水体、雾效或体积云前，必须先核对本地 Unreal Engine 5.9 参考源码与数学公式，严禁自己发明非物理 hack，并通过单测与真实 Dawn GPU 测试（`vitest run --project dawn`）证明。
   - **强制 `rhi-debug` GPU 抓帧举证**：定位视觉异常时，使用单线程抓帧模式（`forgeax dev start --headless true --workers '{"engine":false,"render":false,"kernels":false}' --rhi-capture true` → `forgeax rhi capture`）抓取 `.rhitape`，用 `rhi summary --passes` / `rhi inspect` / `rhi read` 核对真实 GPU uniform 与中间 RT 输出；同时避免在延迟大着色器中引入导致 Lavapipe/llvmpipe CI 超时的重度展开循环。
   - **纯事实特性树文档**：在 `packages/<owner>/features/<slug>.md` 记录纯事实契约（入口、单位、默认值、边界、内置资产、最小示例、诊断码），并注册到 `schemas/engine-features.json`（强制每个 `packages/*` 包 1 对 1 对应一个非叶节点）。禁止在文档里写审美或构图指导。
4. **PR 前受控实机复验**：
   - 打包新版候选 `.tgz`（`rN+1`），在原盲评目录的**独立副本**（如 `arm-native-verify-<fix>`，绝不修改归档盲评目录）上实跑验证，交付修改前后 Base64 独立对比 HTML，确认 0 控制台/页面报错。
5. **区分三类验证模式（不可混用）**：
   - **Mode A（原会话无引导原地升级）**：仅把新 `.tgz` 发回原 `arm-native` 会话，不给任何美术或代码提示，检验引擎升级本身的增益。
   - **Mode B（全新题目双盲 A/B 复测）**：拉起全新双路无引导会话（`arm-native` vs `arm-vanilla-three`），验证端到端泛化提升。
   - **Mode C（引擎上限直调验证）**：直接调优 `arm-native`（仍禁 Three.js），剥离 Agent 创作噪音以定位引擎真实渲染上限与缺陷。
   - **自动化空白上下文子代理盲评（100 分制）**：中间版本快速评估时，拉起全新的只读空白上下文 `research` 子代理，仅读取匿名化后的 8 张 PNG，按固定 100 分量表打分（构图 15、光影反射 20、PBR 材质细节 20、水体岸线 15、大气天空云雾 15、画面洁净度与抗锯齿 15）。

## 6. 自进化管理会话多子会话协同机制

在 `forgeax-engine` 项目中运行持续自进化管理会话时：

1. **管理会话负责全局调度、隔离与门禁**：
   - 管理会话驻留在 `forgeax-engine`，统筹每轮盲评题材、汇总封存指标与评审结论、规划每批引擎 PR 与回归验证。
   - 严禁切换主工作区分支；每次引擎改动均在独立 `.worktrees/<branch>` 内完成并在合入后清理。
2. **向专用子会话派发并行工作**：
   - **双路盲评子会话**：通过 Console 在 `~/projects/forgeax-visual-ab/<round-id>/` 下并行启动 `arm-native` 与 `arm-vanilla-three` 两个 `agy` 子会话，保持严格零引导与跨目录隔离。
   - **独立引擎迭代子会话**：当一轮复盘暴露出多条互不耦合的改进项（例如 `packages/render` 渲染修复 vs 特性树/文档/工具链收敛），分别在各自独立的 `.worktrees/<branch>` 拉起子会话并行实现与自验，由管理会话统一协调合入顺序与基线同步。
   - **盲评复核子代理**：在提交给人类评审前，可先派空白上下文只读子代理做快速 100 分制初筛，再交付无损 Base64 盲评 HTML 给人类做最终盲评裁决。
3. **PR 与 CI 闭环门禁**：
   - 推送前本地跑通全部相关门禁（`tsc -b`、`check:feature-tree`、`check:package-readmes`、`check:public-api`、`check:public-import-examples`、`check:code-file-lines`、`check:runtime-boundaries:dist`、`skills:check`、`check:doc-links`、`lint` 及对应单测/Dawn GPU 测试）。
   - 修改渲染/内核宿主或 WebGPU 相关文件时，在提交信息与 PR 描述中写明 `WebGPU-Compatibility-Review: <具体审查结论与证据>`。
   - 盯紧 CI 至全部必需分片全绿（偶发抖动仅在本地复验稳定后重跑），运行 `pnpm run ci:merge-candidate check --pr <num>` 并压缩合入 `main`，再从最新 `origin/main` 打包下一轮 `.tgz`。
4. **持续沉淀到本 Skill**：每轮迭代形成的新规范、踩坑与门禁约束，及时同步回 `skills/forgeax-engine-vsthree/SKILL.md` 与 `SKILL.zh-CN.md`。
