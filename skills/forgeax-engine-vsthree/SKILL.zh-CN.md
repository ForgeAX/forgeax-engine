---
name: forgeax-engine-vsthree
description: 控制变量的 3D 画质、Token 消耗与耗时 A/B 盲评实验流程，用于在相同高天花板 3D 场景命题下对比 ForgeAX 引擎原生方式与 @forgeax/engine/three 接口，并驱动引擎渲染默认效果与 Agent 易用性迭代。
---

# ForgeAX 原生 vs Three.js 3D 画质盲评与引擎迭代流程

[English](SKILL.md)

本 skill 固化了一套可复现、控制变量、严格盲评的 A/B 对照实验流程，用于客观衡量 **ForgeAX 引擎原生开发** 与 **`@forgeax/engine/three` 接口** 在同一 3D 高画质场景命题下的画面上限、耗时与 Token 成本，将差距拆解为可落地的引擎改进项，并在改完引擎后用完全相同的题目跑下一轮验证提升。

## 1. 开跑前固定控制变量

确保除「渲染技术路径」以外的所有条件完全一致，避免环境噪声干扰盲评和成本统计：

1. **独立工作目录**：在引擎仓库外部新建干净实验目录（如 `~/projects/forgeax-visual-ab/<run-id>/`），下设两个互不干扰的工程：
   - `arm-three`（Three.js 接口组）
   - `arm-native`（ForgeAX 原生组）
2. **中性空模板**：两组统一使用 `--template empty` 初始化（不要用自带默认 3D 场景/相机的 `game-3d`）：
   ```bash
   forgeax project new --root "$DIR/arm-three" --template empty --id "visual-ab-three" --name "Visual AB Three" --package-name "forgeax-visual-ab-three"
   forgeax project new --root "$DIR/arm-native" --template empty --id "visual-ab-native" --name "Visual AB Native" --package-name "forgeax-visual-ab-native"
   ```
3. **锁定同一引擎版本**：将两组 `package.json` 固定到同一个 `@forgeax/engine` 版本（基线轮用 `@next`，优化验证轮用引擎 worktree 打包出的同一份本地 tarball），提前跑通 `pnpm install` 与 `pnpm exec forgeax project check`。
4. **同模型同环境**：两组使用相同 Agent CLI（`agy --dangerously-skip-permissions -i "<prompt>"`）、相同模型并在同一台机器并行执行。

## 2. 统一场景命题与严格路径隔离

两组收到完全一致的画面命题与交付要求，唯一差异是开头的渲染路径约束：

- **默认高天花板测试命题**（兼顾天空/体积云/大气雾/海洋水面反射/PBR 石材金属/建筑光影与构图）：
  - **「黄昏雨后的海滨石桥灯塔码头」**：礁石岬角上的风化石砌灯塔（观景挑台、铁艺栏杆、玻璃灯室、暖金主灯与光晕）+ 斜顶守塔人石屋（木门窗与暖光窗景）；多孔古石拱桥、雨后湿润石板路与水洼镜面反光、防波堤、栓船桩、复古暖光路灯、系泊木渔船/小艇、木栈道与木箱缆绳；起伏海浪、夕阳高光反射、浅水过渡与岸边浪花；低角度暖金落日与冷蓝天光对比、晚霞天空与云层、雨后薄海雾、HDR Bloom、接触阴影与 AO；海岸松/草丛与海鸥。
  - **自包含约束**：禁止从外网下载模型或贴图，全部采用程序化几何/纹理或引擎自带资产。
  - **纯画面导向**：不考虑复杂玩法，严禁显示任何 HUD、UI 文字、按钮、帧率角标或水印。
- **4 张统一规格成品截图**（`1280×720` PNG，保存在各项目 `shots/` 下）：
  1. `shots/shot-1-hero.png` — 全景英雄主构图（灯塔、石桥、码头、海面与黄昏晚霞）
  2. `shots/shot-2-mid.png` — 中景建筑与材质细节（石屋、石板、路灯、木船与砖石木质质感）
  3. `shots/shot-3-closeup.png` — 近景光影与湿润反射特写（石板水洼/海面夕阳反射、灯具金属与风化石材）
  4. `shots/shot-4-aerial.png` — 高空斜俯瞰全景（岬角、石桥、防波堤码头布局与海面波光）
- **严格路径隔离**：
  - **`arm-three`**：必须通过 `@forgeax/engine/three`（及内置 Three addons）搭建与渲染全部 3D 场景，不得混用原生 `@forgeax/engine/render`、`@forgeax/engine/water` 等渲染组件。
  - **`arm-native`**：必须完全使用 ForgeAX 原生架构与渲染管线（`ecs`、`scene`、`render`、`water`、`vfx`、`geometry`、`modeling`、`app`、Pack/Plugin、原生材质与后处理），**严禁导入 `@forgeax/engine/three`**。
- **互相隔离**：明确要求两组不得读取兄弟目录 `../arm-*`，完工后停止自己启动的临时 dev/preview 服务。

## 3. 在本地 Console 拉起并巡检并行 `agy` 子会话

1. 通过 `forgeax-console.sh --local-auth discover` 和 `sessions list` 确认本机 `console-mac` 与当前父会话 ID。
2. 调用 `POST /api/sessions` 创建两个子会话：`command: "agy"`、`args: ["--dangerously-skip-permissions", "-i", prompt]`、`parent: { consoleId, sessionId }`（注意 `agy` 必须用 `-i` 传初始提示词，不能走位置参数 `initialPrompt`）。
3. 确认两个目录通过信任提示并进入 `workStatus: "working"`（绑定 `resumeId`）；墙钟计时以信任确认后 `transcript.jsonl` 第一条记录时间戳至最后一条 `PLANNER_RESPONSE` 时间戳为准。
4. 通过定时巡检（每 3–5 分钟，不密集轮询）跟踪进度，直到两组都 `workStatus: "completed"` 且交齐 4 张 PNG。

## 4. 隔离审计、封存数据与组织盲评

在向评审者展示任何图片或数据之前，先完成以下准备：

1. **路径隔离审计**：用 `rg "@forgeax/engine/three"` 确认 `arm-native` 零实际导入，同时确认 `arm-three` 确实通过 Three 接口渲染。
2. **截图质量核验**：逐张核查 8 张 PNG 为 `1280×720`、无黑屏/白屏、无 HUD/水印/可暴露身份的文字。
3. **精确核算并封存统计指标**（从各自 `transcript.jsonl` 提取，盲评完成前严禁剧透）：
   - 总耗时（秒 / 分钟）与规划轮次（`PLANNER_RESPONSE` 步数）
   - `input_tokens`（新增输入）、`cache_read_tokens`（缓存命中）、`output_tokens`（输出）与总 Token
   - 工具开销拆分：`read_file` 总数与查引擎 `skills/` 文档次数、编辑/写文件次数、命令执行与失败次数
4. **随机匿名化包装**：使用加密随机数将两组随机映射为 **作品 A / 作品 B**，拷贝到匿名目录 `blind-review/work-A/` 与 `blind-review/work-B/`，把密钥与指标封存到独立 JSON，并生成左右并排的 `blind-review/index.html` 盲评页。
5. **严格盲评纪律**：评审者给出盲评结论与观感前，不透露哪组先完成、各花多久或各烧了多少 Token。

## 5. 揭晓、拆因归责与闭环迭代

收到评审者的盲评结论后：

1. **揭晓对照表**：公布 A/B 对应技术路线、完整耗时/Token/工具开销对比表。
2. **基于实证拆解根因**（结合 transcript 报错日志、场景源码及引擎源码 / RHI Debug 抓帧）：
   - **引擎渲染与默认联动缺陷**：如大气/IBL 方向或天空与物体色调割裂、远景雾/空气透视融合不足、水体背光/阴影发黑或边界接缝、体积云与环境光照脱节等。
   - **Agent API 与文档摩擦**：如首帧冷编译超时（`frameTimeoutMs`）、CLI/组件参数静默失败（如 `dev look --cameras` 弧度制、`VolumetricCloudLayer` 参数越界直接跳过渲染）、子系统样板代码过长（如体积云手写 `cloud.wgsl` + 材质/实例装配、海洋四对象手工串 GUID 装配）、或文档分散导致反复查十余份 skill 等。
   - **子系统创作难度审计**：重点审计原生组源码中核心视觉子系统（如云、海/水体、大气/雾）的实际代码行数、手工 GUID/着色器/贴图接线负担与卡点，评估结构性降门槛空间。
   - 将单次 Agent 构图失误（如道具摆位不当）与系统性引擎缺陷严格区分。
3. **收敛提出最小最优改进方案**：优先在 owning package（`packages/render`、`packages/shader`、`packages/water`、`packages/app`、`packages/devkit`、`skills/`）修默认值、联调链路、创作易用性与明确报错，不堆砌临时包装层。
   - **Skill 纯信息边界与瘦身**：引擎 Skill 只提供精炼、准确的事实契约（单位、范围、默认值、内置 `EngineContent` / `WaterContent` 资产 GUID、失败模式与 `packages/engine/examples/` 经编译验证示例），**不引导也不规定用户/Agent 该如何构图或调色**。每轮优化同步为臃肿的消费者 Skill 瘦身，剔除主观审美说教与消费端无关的仓库内部噪声，补齐缺失的事实边界。
   - **强制 `rhi-debug` 真 GPU 回读实证与 Dawn/Lavapipe 双端意识**：画面出现异常暗缝、背阴发亮、裁切、缺失反射或偏色时，必须先用单线程抓帧模式（`forgeax dev start --headless true --workers '{"engine":false,"render":false,"kernels":false}' --rhi-capture true` + `forgeax rhi capture`）抓取真实 `.rhitape`，在引擎 worktree 回放并通过 `rhi read` 核对真实 GPU Uniform（`u_view` / `u_mat` / `extra[...]`）及目标 Pass 裁剪图，修前修后以 GPU 读回实证闭环，禁止凭空猜改。每笔着色器/管线修复必须过 Dawn 真 GPU 回归（`vitest run --project dawn`），并注意避免在延迟光照大着色器中引入重循环手动 `textureLoad` 导致 CI 软件 Vulkan（`Lavapipe`/`llvmpipe`）冷编译超时（优先使用 `shadow_sample_compare_2d_array` / `textureSampleCompareLevel` 等硬件原生比较指令）。
4. **构建新版引擎并按阶段目标选择三种验证模式（严禁混用目标）**：
   - 基于改进后的引擎 worktree 打包本地 `@forgeax/engine` tarball。
   - **模式 A — 原会话就地升级迭代（测 AI 零指导升级）**：将新版引擎包路径与版本发给**原 `arm-native`（作品 A）会话**，由原会话自行升级引擎并迭代优化现有作品。
     - **严禁代改与零指导纪律**：协调者**不得亲自修改游戏项目**，也**不得给原会话任何构图建议、调参提示或问题点拨**，只说明新版引擎包位置/版本与优化目标，确保提升真实反映引擎与事实文档的改进。
   - **模式 B — 同题全新盲评复测（测端到端 AI 自然创作）**：在全新 `--template empty` 双目录上锁定新版引擎 tarball（或刚合入 `main` 的新包），按完全相同命题重跑平行 `agy` 盲评，对照前后两轮胜负、耗时与 Token 消耗。
   - **模式 C — 能力上限直接调优与引擎 Bug 收敛（测引擎渲染天花板）**：当明确进入「验证引擎本身渲染能力能否追平或超越 Three.js」阶段时，允许协调者直接在 `arm-native` 上调优材质、光照、大气与场景参数（仍严禁引入 `@forgeax/engine/three`），剥离场景创作噪音，将剩余画面瑕疵严格归类为**参数调优项**或**真引擎 Bug / 能力缺口**并严格对照 UE 源码修复。
5. **空白上下文子代理盲评闭环（100 分制固定量表）**：
   - 为快速量化跨版本演进（如 `vN → vN+1`），将 8 张 `1280×720` PNG 拷入扁平匿名目录（`entry-1/shot-1..4.png` 与 `entry-2/shot-1..4.png`），每轮重新随机打乱 A/B 顺序且不带任何仓库/引擎线索。
   - 启动全新空白上下文的只读 `research` 子代理，仅允许读取这 8 张图，并严格按固定 100 分量表打分：
     1. 构图与剪影（15 分）
     2. 光影、阴影与反射（20 分）
     3. PBR 材质、湿润度与微细节（20 分）
     4. 水体与岸线真实感（15 分）
     5. 大气、天空、云层与黄昏氛围（15 分）
     6. 画面纯净度、抗锯齿与无瑕疵收尾（15 分）
   - 同步产出四镜头 `/10` 单评、具体像素区域优缺点清单，以及含 2× 局部裁剪对比的 HTML 对比页（`compare-vN.html`）。
6. **引擎 PR 与 CI 收尾门禁**：
   - 推送前先同步最新 `origin/main`，本地跑通 `ci-core` 静态门禁（`check:code-file-lines`、`check:function-complexity`、`check:public-api`、`check:runtime-boundaries`、`lint:grep`、`lint`、`skills:check`）及对应单元测试与 Dawn GPU 套件。
   - 盯守 GitHub Actions 直至全部必需分片（`ci-core`、`WebGPU compatibility`、`vitest-dawn`、`vitest-browser`、`unit-tests`、`view-integration`、`smoke-fleet`、`shared-inputs-browser`）100% 飘绿后，执行压缩合入。
7. **持续沉淀实验流程**：每次迭代中新增的流程约束、审计维度或验证模式，同步记录回 `skills/forgeax-engine-vsthree/SKILL.md` 与 `SKILL.zh-CN.md`，便于后续反复复用。
