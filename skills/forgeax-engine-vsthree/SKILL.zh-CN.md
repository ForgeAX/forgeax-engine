---
name: forgeax-engine-vsthree
description: 受控多题 A/B 视觉质量、Token 与耗时评测流程，将 ForgeAX 原生 API 直接与上游原生 Three.js 对比。用于运行盲评自进化轮次、定位引擎根因并统筹 PR 与归档闭环。
---

# ForgeAX 原生 vs 原生 Three.js 视觉 A/B 盲评与自进化迭代流程

[English](SKILL.md)

本 Skill 用于执行公平、可复现、严格盲评的 A/B 实验：在相同的高画质上限 3D 场景题目下，将 **ForgeAX Engine 原生开发方式** 直接与 **上游原生 `three`（如 `three@0.187.0`，不经过任何 ForgeAX 兼容层）** 对比，基于公开物理渲染文献、引擎契约与 `rhi-debug` 证据定位画质和效率根因，干净地迭代引擎，并在后续无引导盲评中验证泛化提升。

## 1. 基线控制、封包核验与中性初始化

保持除渲染技术栈外的全部变量一致，确保盲评结论、耗时与 Token 数据反映真实引擎差异：

1. **工作区隔离**：在引擎仓之外新建独立目录（如 `~/projects/forgeax-visual-ab/<round-id>/`），包含两个同级子项目：
   - `arm-native`：基于候选 `.tgz` 内 `empty` 模板初始化的 ForgeAX 原生项目。
   - `arm-vanilla-three`：极简 Vite + TypeScript + 上游 `three`（`three@0.187.0`、`@types/three`、`vite` 及 Playwright 截图脚本）项目，**零 `@forgeax/*` 依赖**。
2. **本地封包引擎候选 `.tgz`**：
   - 在独立 `.worktrees/<branch>` 内保持**干净的 git 工作区**（`pack-engine.mjs` 拒绝 dirty checkout）。
   - 全新工作树构建前先同步子模块（`third_party/blitz`、`third_party/wgpu`）以及 WASM 产物（`pnpm -F @forgeax/engine-render-wasm fetch-wasm` 等）。
   - 使用 `--templates empty` 封包：
     ```bash
     node scripts/forgeax/pack-engine.mjs --version 0.8.0-vsthree.rN --templates empty --output /tmp/engine-pack-out
     ```
   - **封包完整性门禁**：核验 `tar -tzf <tgz>` 中含 **0 个**预构建 `api-index.json`（禁止夹带过期索引），且包含 `package/authoring/templates/empty/package.json`。
3. **中性 `arm-native` 初始化**：
   - 一律从 `.tgz` 解压 `package/authoring/templates/empty`（禁止使用预置场景/UI 的 `game-3d`）。
   - 将 `package.json` 中的 `"@forgeax/engine"` 固定为 `"file:../../engine-packages/forgeax-engine-<version>.tgz"`，执行 `pnpm install --no-frozen-lockfile`，拷贝 `node_modules/@forgeax/engine/authoring/skills` 到 `skills/`，执行 `pnpm exec forgeax project skill install --json` 与 `pnpm exec forgeax project skill verify --json`，并确认未写入多余的 `@forgeax/engine-devkit` 依赖。
4. **浏览器沙箱与宿主机计时纪律**：
   - 全部非 DevKit 的 Chromium/Playwright 截图脚本（含 `arm-vanilla-three`）必须显式以 `chromiumSandbox: true` 启动（仅 DevKit 拥有在确认沙箱失败后的单次降级重试权）。
   - 避免将重型本地构建（`pnpm build:engine`、`vitest`、`PR-Merger` rebase）与计时 A/B 轮次重叠；若多条进化轨同机并行，需显式标注，不做跨轮绝对耗时对比。

## 2. 多题场景设计、零引导约束与技术栈隔离

两路拿到**完全相同的场景描述与交付清单**，仅前置渲染技术栈要求不同：

- **标准 5 题轮次**：每轮覆盖 **5 个互不重复的纯 3D 视觉题目**（约 2/3 环境氛围工艺 + 1/3 多部件程序化建模），与历史轮次零撞题。轮换涵盖白天户外、丰富植被花卉、雨夜湿滑反射、室内建筑、太空科幻及风格化题材，确保胜率验证引擎广度而非单一打光套路。
- **自包含与纯画面**：禁止外网下载模型或贴图（全部几何与 PBR 贴图程序化生成或复用 `@forgeax/engine/content` / `@forgeax/engine/water/content`）。不评玩法，禁止 HUD、UI 叠加、FPS 角标或水印。
- **严格零引导**：Prompt 中禁止提及任何具体引擎 API、类名、参数名、旧 skill 名称或调参配方，让 `arm-native` 完全通过 `AGENTS.md` → `forgeax-engine-authoring` → 特性树目录与叶文档自主发现和调用。
- **4 张标准截图**（`1280×720` 无损 PNG，保存于 `shots/`）：
  1. `shots/shot-1-hero.png` — 广角主景建立镜头；
  2. `shots/shot-2-mid.png` — 中景建筑、核心主体与 PBR 材质工艺；
  3. `shots/shot-3-closeup.png` — 近景光照、表面微结构、叶片/湿润反射特写；
  4. `shots/shot-4-aerial.png` — 俯瞰鸟瞰总览（整体布局、地形/水体、天空与地平线）。
- **严格范式隔离与互盲**：
  - `arm-vanilla-three` 纯用上游 `three`（允许 `three/addons/...` 与 WebGLRenderer/WebGPURenderer），零 `@forgeax/*`。
  - `arm-native` 纯用 ForgeAX 原生 API（`@forgeax/engine/<package>`），严禁导入 `@forgeax/engine/three` 或安装 `three`。
  - 禁止互相查看同级 `../arm-*` 目录，完工后必须关闭 dev/preview 与浏览器进程。

## 3. 两层 `5+10` 编排、模型分层与会话生命周期

在不膨胀主控上下文的前提下并行推进 5 道题：

1. **两层 `5+10` 拓扑**：
   - **路径管理员（Track Manager）** 负责选题、封包、跨轨协调、合成盲评 HTML、揭晓归因与引擎演进决策。
   - **5 名题目协调员（`R<N>{A..E}-Coord`）** 各自主管 1 道题下的 2 名并行创作者（`Native` + `Three`），自动处理新目录信任提示、按定时/事件节拍巡检（使用 `schedule` 每 3–5 分钟检查，禁止忙等 sleep 循环）、执行隔离审计、提取 transcript 指标、封存 `blind-key.json`、清理残余进程并向上回告完成。
2. **模型分层规范**：
   - **路径管理员**保持最高推理档位。
   - 路径管理员之下的 AGY CLI 子层级清晰分档：**协调员 / 复核 / 归档 / `PR-Merger` 等管理与杂活层**使用中档（如 `--model gemini-helium-medium`）；**3D 场景与游戏创作 Worker** 使用高/极高档（如 `--model gemini-helium-xhigh`）。
   - 同一道对照题的双臂必须使用**完全一致的运行环境与模型**。
3. **桌面端 `Gemini.app`（`gemini-chat`）创作轨（使用时）**：
   - 桥接层 FIFO 队列已保障并发安全，多轨可同时并行使用，无需人工独占锁。
   - 跑前做 `gemini-chat doctor` 预检，每个协调员维护各自私有的 `--cursor` 文件与独立会话前缀，首轮显式传 `--mcp "Local Shell"`，且只操作和删除本轨自己创建的会话。
4. **归档后回收会话硬规则**：
   - 封版时仅停止活跃监听（`gemini-chat watch --stop` / 巡检定时器）。
   - **必须保留全部原作者与协调员会话**（含 Console 与桌面端）贯穿盲评、追问、人类反馈和归档全流程。
   - 只有在**远端 `forgeax-engine-evolve` 归档提交核实成功之后**，才按该轮确切名单关闭或删除对应会话。

## 4. 隔离审计、指标封存与可交互无损盲评 HTML

向评审者展示任何画面或数字之前：

1. **范式隔离与图片核验**：确认 `arm-native` 零 `three` / `@forgeax/engine/three` 导入、`arm-vanilla-three` 零 `@forgeax/*` 导入，所有 PNG 均为精确 `1280×720`、非黑屏且无 HUD/水印/可识别文字。
2. **提取并封存 `transcript.jsonl` 精确指标**：
   - 总耗时（`endedAt - startedAt`）、**Shell 执行耗时**（区分 CLI/构建开销与模型思考耗时）、对话轮数与规划步数。
   - Token 明细（未命中缓存 `input_tokens`、`cache_read_tokens`、`output_tokens`、总 Token）。
   - 工具调用分布（`read_file`、特性树目录与叶文档阅读数、文件编辑数、`run_command` 与**失败命令数**）。
   - **零提示原生 API 采纳率**：统计新下沉的引擎原语、材质开关与渲染特性在无任何提示词下被自主发现并使用的比例。
3. **每题独立密码学盲化与可交互单文件 Base64 HTML**：
   - 每道题独立用 `crypto.randomInt(2)` 随机映射 `{arm-native, arm-vanilla-three}` 为 `A` / `B`，写入 `blind-key.json`。
   - 生成 **100% 自包含的单文件盲评 HTML**（完整轮次合成 5 题总页，定向复测出单题页），必须包含：
     - 全部 PNG 以无损静态 `<img src="data:image/png;base64,...">` 直嵌在 HTML 标签上（严禁把数十 MB 的 PNG Base64 仅放在内联 `<script>` 字典里靠 JS 回填，否则禁用脚本/QuickLook/沙箱预览器会全图丢失；卷帘与灯箱按需复用静态 `<img>` 的 `.src`；零外链或 `file://` 路径，Base64 之外零技术栈泄露）。
     - **每题独立的 `选 A / 选 B` 投票按钮**、顶部实时计票栏以及**一键复制结果按钮**（内置 `document.execCommand('copy')` 兜底，确保 `file://` 打开也能直接复制）。
     - 可折叠的中性题面（剔除技术栈名）以及**高清灯箱（支持空格键 `Space` A↔B 原位切图与 `←`/`→` 切换机位）**。
4. **严格盲评纪律**：评审者给出盲评裁决前，不得透露完成先后、耗时或 Token。

## 5. 揭晓、根因归类、狗食自测与引擎迭代

评审者给出盲评裁决与画面反馈后：

1. **四类根因拆解**（基于 transcript、场景源码与 GPU 抓帧证据）：
   - **渲染/着色器/管线缺陷**：光照、曝光、色调映射、阴影、反射、水体、雾效、体积云等真实视觉错误。
   - **易用性、默认值与通用几何原语缺口**：缺失可组合几何原语、单位/朝向陷阱、繁琐的 TRS 转换、静默丢参数等。
   - **CLI / DevKit 效率与 Shell 开销**：冷帧首帧耗时过长、CLI 启动延迟、`forgeax api` / `dev look` 摩擦、重复命令报错等。动架构前务必先在已交付项目上跑一次**空闲宿主机对照探针**，将多路并行争抢放大与真实负载无关开销（轮数、读文档上下文税、报错体冗余、重复冷重启）严格剥离。
   - **特性树与纯事实文档缺口**：缺失单位/边界契约、遗漏内置资产指针或 opt-in 开关等。
   - 严格区分单次 Agent 构图失误与系统性引擎缺口。
2. **洁净室物理渲染依据、中性命名与策略去重**：
   - 渲染、光照、曝光、分档、水体、雾效与体积云数学应以公开图形学文献、ForgeAX 架构契约及已验证的 `rhi-debug` GPU 抓帧为依据（严禁查阅或引用第三方闭源引擎源码）。
   - 明确区分**新工程默认**与**底层内核默认**、**分档预设表**与**手动覆盖范围**、以及**已弃用常量**与真实运行时公式。
   - 存在相近策略时，只保留**唯一主线策略**（不并列保留重复枚举/模式，同时尊重已发布数值与 wire 版本边界）；公开与内部标识符、常量、预设、文件名和注释中**严禁出现第三方引擎商标或品牌标识**。
3. **强制 `rhi-debug` GPU 抓帧举证**：
   - 定位画面缺陷或分析各 Pass 耗时时，用单线程无头抓帧（`forgeax dev start --headless true --workers '{"engine":false,"render":false,"kernels":false}' --rhi-capture true` → `forgeax rhi capture`）抓取 `.rhitape`，通过 `rhi summary --passes` / `rhi inspect` / `rhi read` 核对真实 GPU 绑定、uniform 与中间 RT，并警惕拖垮 Lavapipe/llvmpipe CI 的重度延迟着色器循环。
4. **极克制原子化原语与盲评前狗食验证**：
   - 严禁将具体业务预设（如特定植物品种）下沉到核心引擎包，只沉淀高度通用、可组合的原子几何与渲染原语（如带状曲面塑形、水密轮廓细分、帧阵列、法线传递、分布采样、批处理器）。
   - 重大建模或创作内核升级封包跑盲评之前，先在独立高覆盖度展示场景中真机 WebGPU 狗食自测：逐张肉眼审图、回收高频一致的 API 摩擦，并果断裁剪零使用率的冗余辅助函数。
5. **纯事实特性树文档与三类验证模式**：
   - 在 `packages/<owner>/features/<slug>.md` 记录纯事实契约、精确单位/默认值/边界、最小可运行示例与工艺红线（确保 `schemas/engine-features.json` 覆盖 1 对 1 包映射）。
   - 严禁混用三类验证模式：**Mode A**（原会话无引导原地升级）、**Mode B**（全新题目双盲 A/B 或原题面零提示重跑）、**Mode C**（引擎上限直调以剥离创作噪音）；中间快筛可用空白上下文只读子代理做 100 分制初评（构图 15、光影反射 20、PBR/细节 20、水体/环境 15、大气/天空 15、洁净度与抗锯齿 15）。

## 6. 独立 `PR-Merger`、远端归档与本 Skill 持续演进

1. **独立自治 `PR-Merger` 子会话**：
   - 绝不动主 checkout 分支。在 `.worktrees/<branch>` 内本地跑通全部门禁（`pnpm build:engine`、`check:feature-tree`、`check:package-readmes`、`check:public-api`、`check:function-complexity`、`check:code-file-lines`、源码与产物 `check:runtime-boundaries`、`skills:check`、`check:doc-links`、`check:no-reports`、`check-root-docs.mjs`、Biome 及对应单测/Dawn/浏览器测试）。
   - 修改渲染/内核/WebGPU 相关文件时，在提交信息和 PR 描述中附带 `WebGPU-Compatibility-Review: <审查结论与证据>`。
   - 将 rebase、提 PR、盯 CI 分片、根因修复（严禁削弱测试）、`pnpm run ci:merge-candidate check --pr <num>`、压缩合入与清理工作树委托给独立 `PR-Merger` 子会话（`--model gemini-helium-medium`），使路径管理员无需等待 CI 即可立即推进下一轮迭代。
2. **远端归档闭环（`forgeax-engine-evolve`）**：
   - 由独立归档子会话（`--model gemini-helium-medium`）拉取最新 `main`，归档全部无损 PNG、源码、题面、盲评映射、指标与人类反馈/追问，**核实远端提交成功之后**再按确切名单回收本轮会话。
3. **多轨并行协调**：
   - 多条自进化轨并行时，通过顶层总控统一协调轮次编号、包后缀、工作树归属、PR 合入顺序与 `forgeax-engine-evolve` 归档推送锁，杜绝互踩。
4. **持续同步本 Skill**：
   - 每当一轮实践或复盘沉淀出新的稳定流程规范、门禁或工程准则，在当轮收口时同步更新 `skills/forgeax-engine-vsthree/SKILL.md` 与 `SKILL.zh-CN.md`，不再只留在外围交接文档中。
