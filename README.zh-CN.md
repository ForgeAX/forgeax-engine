<!-- LANG-SWITCH -->
**Language**: [English](README.md) · **简体中文**

<p align="center">
  <img src="packages/app/src/forgeax-logo.svg" width="96" alt="天工引擎 ForgeAX" />
</p>

<h1 align="center">ForgeAX Engine</h1>

<p align="center">
  <strong>面向 AI Agent 的 TypeScript 3D 游戏引擎。</strong>
</p>

<p align="center">
  把游戏独有的玩法写在项目里。<br/>
  按需复用引擎的渲染、模拟、资产管线和工具。
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue.svg" alt="License: Apache-2.0" /></a>
  <a href="https://github.com/ForgeAX/forgeax-engine/actions/workflows/public-source.yml"><img src="https://github.com/ForgeAX/forgeax-engine/actions/workflows/public-source.yml/badge.svg" alt="CI" /></a>
  <a href="https://forgeax.github.io/"><img src="https://img.shields.io/badge/docs-forgeax.github.io-brightgreen.svg" alt="Docs" /></a>
  <img src="https://img.shields.io/badge/TypeScript-ESM-3178c6.svg" alt="TypeScript ESM" />
  <img src="https://img.shields.io/badge/rendering-WebGPU-ff6a00.svg" alt="WebGPU" />
</p>

<p align="center">
  <a href="#made-with-forgeax">游戏展示</a> ·
  <a href="#features">投入方向</a> ·
  <a href="#get-started">开始使用</a> ·
  <a href="#ai-efficiency">AI 能效</a> ·
  <a href="#architecture">引擎架构</a> ·
  <a href="#explore">深入阅读</a>
</p>

[**ForgeAX 引擎总纲**](PRINCIPLES.zh-CN.md) · 当 AI 能为每款游戏现写一套实现，我们为什么还要做引擎？

> [!IMPORTANT]
> **只改一处，其他能力还能继续用吗？** 项目自写移动规则时，应能继续查询物理世界。自定义顶点动画时，阴影也应随之变化。评估扩展能力时，要看游戏能复用什么，又必须放弃什么。

<a id="made-with-forgeax"></a>
## 用 ForgeAX 制作

这些游戏都基于本引擎，通过 `forgeax` CLI 与 AI 优先的工作流创作。

<table>
  <tr>
    <td width="50%" align="center">
      <a href="https://forgeax.github.io/games/tiangong-warframe/"><img src="https://forgeax.github.io/assets/games/covers/tiangong-warframe.jpg" alt="天工战甲" width="100%" /></a><br/>
      <strong>天工战甲</strong> · 机甲动作 / 3D
    </td>
    <td width="50%" align="center">
      <a href="https://forgeax.github.io/games/ai-weapon-spirit/"><img src="https://forgeax.github.io/assets/readme/games/ai-weapon-spirit.jpg" alt="我的 AI 队友不可能是上古器灵！" width="100%" /></a><br/>
      <strong>我的 AI 队友不可能是上古器灵！</strong> · ARPG / 3D
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <a href="https://forgeax.github.io/games/go-karts/"><img src="https://forgeax.github.io/assets/readme/games/go-karts.jpg" alt="萌宠卡丁车" width="100%" /></a><br/>
      <strong>萌宠卡丁车</strong> · 竞速 / 3D
    </td>
    <td width="50%" align="center">
      <a href="https://forgeax.github.io/games/brotato-v2/"><img src="https://forgeax.github.io/assets/readme/games/brotato-v2.jpg" alt="腐坏农场" width="100%" /></a><br/>
      <strong>腐坏农场</strong>
    </td>
  </tr>
</table>

<p align="center"><a href="https://forgeax.github.io/showcase/">查看完整游戏展示 →</a></p>

<a id="features"></a>
## 六个投入方向

ForgeAX 专注于 3D 游戏。Agent 在项目里编写游戏特有的行为。引擎集中解决能通过共享算法、硬件验证和跨项目可靠运行持续积累价值的问题。

| 方向 | 给游戏带来的价值 |
|:--|:--|
| **高表现** | 可编程[材质与着色器](packages/shader/README.md)、光照、阴影和特效。定制外观时，深度、阴影和运动信息应与画面一致。 |
| **高性能** | 在同等画质下容纳更多运动内容。测量实际完成帧、慢帧和内存，计入发现变化的代价。 |
| **资产** | 导入模型、用代码生成几何体，也能[在游戏中实时创建内容](packages/assets-runtime/README.md#content-created-during-play)。需要重复构建的内容可用 [Pack](packages/pack/README.md)。 |
| **物理** | 提供[三维模拟与空间查询](packages/physics/README.md)。项目能独立选择角色控制和移动规则。 |
| **跨平台交付** | 为浏览器、微信小游戏或原生宿主构建，查看实际启用的能力，在目标设备上验证输出。支持范围随后端和特性而异。 |
| **View** | 供人查看资产、场景和运行结果的可选工作区。目标是让人能向 Agent 指出具体结果，并比较不同版本。 |

**开放性、可靠性和可观测性**贯穿六个方向。游戏自行选择联机方案和服务器架构。Agent 无需启动 View 即可通过 CLI 检查共享能力的结果。具体支持范围和限制以所用版本的包契约为准。

<a id="get-started"></a>
## 开始使用

准备好 Node.js 和 pnpm 后，安装最新的稳定版 Engine，创建项目并启动开发环境。

```bash
npm install -g @forgeax/engine
forgeax project new my-game --template game-3d
cd my-game
forgeax dev start
```

如需体验最新开发进展，可安装开发版通道：`npm install -g @forgeax/engine@next`。

需要可视化工作区时，在项目中执行 `forgeax project view --json` 并打开返回的网址。项目创建时会安装 `AGENTS.md`、`CLAUDE.md` 与本地技能——请务必**进入 `my-game/` 目录后再启动你的 AI 编程工具**（Claude Code / Codex / Antigravity 等），规则与技能才会自动加载。想让专业引擎代表帮你诊断项目、挑对能力并讲透优缺点时，直接喊 **「小天」**、**`Skye`** 或 **`/skye`**。

要复现特定版本的环境，请安装发布说明里给出的准确版本。

`game-3d` 是第三人称参考工程，`empty` 是最小起点。先读生成的 README 与技能，再看 [Engine](packages/engine/README.md) 与 [CLI 使用指南](packages/devkit/features/devkit-cli-workflow.md)。

<details>
<summary>运行与验证</summary>

```bash
pnpm exec forgeax help --tree --json
pnpm exec forgeax project check
pnpm exec forgeax dev status --json
pnpm exec forgeax dev capture --json
pnpm exec forgeax dev stop --json
pnpm exec forgeax project test
pnpm exec forgeax project package --format web-zip
```

观察结果携带 `revision`，截图返回 PNG 与报告引用。实体查找、摄像机控制和实例身份约束见 [持久运行实例](packages/devkit/README.md#persistent-live-control)。

</details>

<details>
<summary>从引擎源码构建</summary>

工具链版本以 [`.nvmrc`](.nvmrc)、[`.pnpm-version`](.pnpm-version)、[`.bun-version`](.bun-version) 为准。

```bash
pnpm install
pnpm build:engine
pnpm test
```

| 场景 | 入口 |
|:--|:--|
| 公开源码检出 | 独立公开源码面，带 `.forgeax-public-distribution` 或 `.forgeax-standalone-repository` 标记与预构建 WASM；运行上述 install / build（或 `bun fx setup`），无需私有子模块 |
| 完整贡献者 checkout | 首次 clone 使用 `--recurse-submodules` 获取有权限访问的私有资产；完整应用构建运行 `pnpm build` |
| 单个示例迭代 | 运行 `pnpm build:app hello/triangle`。完整验收见 [CI 指南](scripts/ci/README.md)和 [Dawn 冒烟测试清单](scripts/ci/dawn-smoke-roster.json) |

`pnpm engine:pack --output <目录>` 生成 Engine npm 归档，压缩包上限为 64 MB（64,000,000 字节）。游戏工作参见[创作指南](skills/forgeax-engine-authoring/SKILL.zh-CN.md)。

</details>

<a id="prerequisites"></a>
## 环境要求

- **Node.js**：版本见 [`.nvmrc`](.nvmrc)
- **pnpm**：版本见 [`.pnpm-version`](.pnpm-version)，通过 Corepack 启用（`corepack enable`）
- **Bun**：不低于 [`.bun-version`](.bun-version) 中的版本
- 支持 **WebGPU** 的浏览器（最新版 Chrome / Edge）

<a id="ai-efficiency"></a>
## AI 能效

能效关注**经过验证的结果**，同时考虑错误定位与返工、上下文和工具往返成本。

| 能力 | 如何提高 AI 能效 |
|:--|:--|
| **渲染透明** | [RHI-debug](packages/rhi-debug/README.md) 录制并重放自包含帧，检查 draw/dispatch、binding、资源与像素，定位异常输入 |
| **运行时逻辑与数据透明** | [ECS](packages/ecs/README.md) 显式描述组件、查询和调度；[Remote](packages/remote/README.md) 查询活实例，依据真实状态定位逻辑错误 |
| **资产可编写、可溯源** | [ScriptablePack / Pack](packages/pack/README.md) 以 TypeScript 生成或 JSON 声明内容；稳定 GUID 连接源与产物，修复沿 producer 返回源输入 |
| **插件变更可撤销** | [原生 Cordis](packages/plugin/README.md) 统一依赖、激活与清理；配置更新失败可回到上一个工作的 Fiber |
| **性能与结果可验证** | [Profiler](packages/profiler/README.md) 提供有界 CPU capture 与离线比较；[Preview](packages/devkit/src/preview/README.md)、浏览器截图和项目测试提供运行证据 |
| **CLI 优先操作** | [DevKit](packages/devkit/README.md) 统一 `forgeax` 命令发现、JSON 输入输出和持久实例，使操作可组合、可重复 |
| **按需获取上下文** | [Skills](skills/)、包契约与工具描述逐层展开，只加载当前任务需要的知识 |
| **结构化失败与恢复** | [`Result` 与闭合错误 union](packages/types/README.md) 提供 code、预期、提示与详情；能力、执行层级和恢复状态显式可查 |

> [!NOTE]
> 截图、结构检查和真实 GPU 执行回答不同问题；CPU capture 也不能替代 GPU 性能测量。

<details>
<summary><strong>设计原则</strong></summary>

**让局部修改保持局部。** 避免重复状态源、额外生命周期和隐式分支。

| 设计原则 | 在 ForgeAX 中的落实 |
|:--|:--|
| **AI 是第一用户** | 向 Agent 提供可调用、可验证的操作。人可以在 View 中检查同一份结果 |
| **单一事实来源** | World 拥有游戏状态，Renderer 拥有渲染投影，源资产与 Meta 拥有作者事实；其他层读取或推导 |
| **从声明推导，避免手动同步** | 材质 `paramSchema` 推导布局；RenderGraph 从访问声明推导资源依赖与生命周期；Catalog 从项目声明生成 |
| **组合能力，保持领域边界** | 物理、渲染、资产、音频各自拥有执行数据；插件负责装配，ECS 负责帧内逻辑 |
| **原生生命周期，统一撤销** | Cordis 的 `Context / Entry / Fiber` 管理能力存在性，`inject / provide / effect` 表达依赖、服务与清理 |
| **显式状态与失败** | 闭合 union、结构化错误、明确的能力缺失与 fallback 报告，减少隐藏分支 |
| **构建期准备，运行时消费** | 导入、WGSL 组合与反射、VFX 编译在构建期完成；运行时加载已发布内容 |

参阅[引擎总纲](PRINCIPLES.zh-CN.md)了解这些取舍的理由，参阅[工作规则](AGENTS.zh-CN.md)了解实现和验证要求。

</details>

<a id="architecture"></a>
## 架构

**下图展示 ECS 游戏的执行路径。** World 持有模拟状态。使用 [Three.js 对象](packages/three/README.md) 的项目也可将场景变化直接提交给 RenderKernel，无需在 ECS 里复制一份场景。

```mermaid
flowchart TB
    PROJECT["游戏工程<br/>forge.json · 代码 · 资产源"]
    DEVKIT["DevKit / CLI<br/>项目操作 · 构建 · 检查"]
    COOK["构建期生产<br/>导入 · cook · shader / VFX 编译"]
    ASSETS["AssetRegistry<br/>GUID → 已发布内容"]
    APP["App + 原生 Cordis<br/>realm 装配 · 输入 · 帧节奏 · 生命周期"]
    WORLD["ECS World<br/>状态 · 时间 · Update / FixedUpdate"]
    DOMAINS["领域系统<br/>场景 · 动画 · 物理 · 音频意图"]
    RUNTIME["Runtime<br/>选择后端与服务 · 装配 Renderer"]
    RENDER["Render<br/>持久投影 · extract / prepare / record"]
    GRAPH["RenderGraph<br/>资源访问 · pass 依赖 · 生命周期"]
    RHI["RHI<br/>不透明句柄 · capabilities"]
    GPU["rhi-webgpu / rhi-wgpu<br/>浏览器 WebGPU / wgpu WASM"]
    NULL["rhi-null<br/>结构验证"]
    DEBUG["RHI-debug<br/>capture · replay · inspect"]
    PROJECT --> DEVKIT
    DEVKIT --> COOK
    COOK --> ASSETS
    DEVKIT --> APP
    APP --> WORLD
    APP --> RUNTIME
    WORLD <--> DOMAINS
    RUNTIME --> RENDER
    WORLD -->|"变化证据与场景数据"| RENDER
    ASSETS --> RENDER
    RENDER --> GRAPH
    GRAPH --> RHI
    RHI --> GPU
    RHI --> NULL
    RHI -.->|"可选录制"| DEBUG
```

<details>
<summary><strong>渲染与 GPU</strong></summary>

| 子系统 | 关键设计与职责 | 深入阅读 |
|:--|:--|:--|
| **Render / RenderGraph** | 持久 CPU 投影与能力门控的 GPU Scene；可编程管线与 RenderFeature；图推导依赖、资源使用与生命周期，按声明顺序执行 raster / compute / copy pass | [Render](packages/render/README.md) |
| **Shader / Material** | 材质 schema 推导参数和绑定布局；WGSL 组合、Naga 验证与反射；运行时查询内容寻址的已编译产物 | [Shader](packages/shader/README.md) · [Compiler](packages/shader-compiler/README.md) |
| **GPU VFX** | GPU 模拟与间接绘制；代码定义、构建期编译；粒子、ribbon、trail、billboard 与 mesh 效果 | [VFX](packages/vfx/README.md) · [VFX render](packages/vfx/src/render/README.md) |
| **RHI / 后端** | 跨原生桌面/移动/XR、浏览器 WebGPU 与 WebGL2 兜底统一 Rust `wgpu` 执行，配合 `.rhitape` v7 帧捕获与回放 | [RenderKernel](packages/render-kernel/README.md) · [RHI Debug](packages/rhi-debug/README.md) |

</details>

<details>
<summary><strong>ECS 与多 Worker</strong></summary>

[ECS World](packages/ecs/README.md) 统一管理实体、组件、关系、资源和时间；`Update` / `FixedUpdate` 系统声明访问与调度。[Scene](packages/scene/README.md) 管理层级与变换，游戏通过 ECS 资源管理模式；Renderer 消费 World 变化，维护持久渲染投影。

```mermaid
flowchart LR
    HOST["Host<br/>DOM / UI · 输入 · Web Audio · 帧 credit"]
    ENGINE["Engine Worker<br/>World + Renderer + Assets + 游戏插件"]
    KERNEL["Kernel Worker 池<br/>共享数值列上的 QuerySpan 分片"]
    HOST -->|"输入与一帧执行许可"| ENGINE
    ENGINE -->|"结果与音频意图"| HOST
    ENGINE -->|"满足条件的数值任务"| KERNEL
    KERNEL -->|"完成屏障"| ENGINE
```

| 执行层级 | 放置方式 | 约束与适用边界 |
|:--|:--|:--|
| `shared` | Engine Worker 加持久 Kernel Worker 池 | 需要跨源隔离、SharedArrayBuffer 等能力；仅符合条件的数值任务并行 |
| `engine-worker` | World、Renderer、资产与游戏插件共置于一个 Worker | Host 保留 DOM、输入与音频；需要对应 Worker 渲染能力 |
| `main-serial` | World 与 Renderer 在主线程 | 最直接的串行执行路径 |
| `auto` | 根据能力选择可用层级 | 报告实际选择和原因；显式指定不可用层级则返回错误 |

> [!NOTE]
> 多 Worker 保持**一个逻辑 World**，结构变更串行，不传递活对象或拆分 RenderGraph；共享写入部分失败须重建 World。详见 [App 执行契约](packages/app/README.md#worker-execution) 与 [多线程示例](apps/hello/multithreaded-execution/README.md)。

</details>

<details>
<summary><strong>文本化与脚本化资产</strong></summary>

**程序生成与参数复用，让内容创作进入代码工作流。** AI 能批量生成资产，也能直接编辑文本、审查 diff 和自动验证。

| 创作形式 | 用途 |
|:--|:--|
| **ScriptablePack · `.pack.ts`** | 用函数、循环与组合生成资产集合，复用场景和几何生成逻辑 |
| **参数化实例** | 独立包身份、父源与稀疏覆盖，复用定义生成变体 |
| **Pack · `.pack.json`** | 声明资产、引用与实例参数，直接编辑字段、审查差异 |
| **导入资产与 sidecar** | glTF / FBX / 图像等外部源与元数据，共享身份和 cook 路径 |

> [!IMPORTANT]
> **源与产物分离。** `.pack.ts` 在构建期执行，运行时按稳定 GUID 加载 cook 产物；纹理、模型、音频仍可使用二进制源。修复回到源输入，再重新 cook。详见 [Pack 创作契约](packages/pack/README.md)。

</details>

<details>
<summary><strong>游戏插件与引擎插件</strong></summary>

游戏插件与引擎插件共享原生 Cordis 的依赖、激活、更新与退出机制。

| 插件层次 | 典型职责 | 组合方式 |
|:--|:--|:--|
| 项目装配 | 选择安装哪些插件、配置与所在 realm | `forge.json#roots` 为 engine / frontend / build / host 各根各引用一个插件资产 GUID；DevKit 编译插件程序，交由原生 Loader 激活 |
| 引擎插件 | 场景、输入、物理、音频等服务与 ECS 能力 | 原生 `inject / provide` 声明依赖与服务，通过 `effect` 注册贡献及其逆操作 |
| 游戏插件 | 角色移动、镜头、游戏 UI 与玩法系统 | 参考模板在 `assets/game.pack.ts`（engine 根）用 `mountPluginAsset` 组合子插件资产，UI 由 frontend 根挂载 |

`effect` 的逆操作随 Fiber 退出执行；帧内逻辑由 ECS 调度，插件装配不进入热路径。参考 [插件契约](packages/plugin/README.md) 与 [`game-3d` 根插件](templates/game-3d/assets/game.pack.ts)。

</details>

<details>
<summary><strong>模拟与交互</strong></summary>

| 子系统 | 关键设计与职责 | 深入阅读 |
|:--|:--|:--|
| **物理** | Rapier 3D 负责碰撞查询、固定步模拟与姿态写回。游戏决定请求的运动。 | [Physics](packages/physics/README.md) |
| **动画 / 蒙皮** | 提供片段采样、播放、蒙皮绑定与关节路径解析。游戏决定何时切换动作。 | [Animation](packages/animation/README.md) · [Skinning](packages/geometry/src/skinning/README.md) |
| **输入 / UI / 音频** | 帧起点冻结输入快照；Shadow DOM UI；realm 无关的音频意图交给 Host Web Audio 播放 | [Input](packages/input/README.md) · [UI](packages/ui/README.md) · [Audio](packages/audio/README.md) |

</details>

<a id="explore"></a>
## 深入阅读

| 入口 | 用途 |
|:--|:--|
| [AGENTS.zh-CN.md](AGENTS.zh-CN.md) | 设计公理、模块职责、错误模型、源码工作与验证约束 |
| [技术参考与研发方法](TECHNICAL-REFERENCES.zh-CN.md) | Agent 优先闭环研发方法及各子系统所参考的公开论文、开放标准与开源项目索引 |
| [引擎特性讨论与取舍](FEATURE-REVIEW.zh-CN.md) | 按特性记录讨论结论、判断依据与待验证的问题 |
| [Packages](packages/) | 各包 README 的 API、生命周期与能力契约 |
| [Schemas](schemas/) / [CI 指南](scripts/ci/README.md) | 机器可读契约与验证流程 |
| [Engine skills](skills/) | 按任务发现引擎能力与操作路径 |
| [Apps](apps/) / [Templates](templates/) | 示例、回归场景与游戏起点 |

<a id="contact"></a>
## 社区

- 🌐 官网 —— [forgeax.github.io](https://forgeax.github.io/)
- 📧 邮箱 —— forgeax@outlook.com
- 🐧 QQ 群 —— [点击加入](https://qun.qq.com/certify-share/s/kRjlj8fNt7?_nsp=1)

> [!NOTE]
> 本仓库默认入口 [README.md](README.md) 为英文，本文为简体中文译本。修改内容时请同步维护两种语言。具体能力和限制以链接的包契约为准。

<a id="open-source-and-ip-notice"></a>
## 开源开发说明与知识产权响应

ForgeAX Engine 是一个基于 [Apache-2.0](LICENSE) 协议发布的免费开源项目。本仓库中的大量代码由 AI Agent 在人类目标引导与自动化验证体系下大规模开发演进，整体代码并未经由人类逐行完全把控。

我们尊重所有第三方项目与权利人的知识产权及开源许可协议，第三方署名与许可文本维护于 [NOTICE](NOTICE) 与 [THIRD_PARTY_LICENSES](THIRD_PARTY_LICENSES/README.md)。如您发现本仓库中的任何代码、资源、命名或署名存在潜在侵权或归属遗漏问题，请通过 GitHub Issue 或发送邮件至 **forgeax@outlook.com** 联系我们，我们将第一时间核查并积极配合整改、补齐署名或移除相关内容。

## License

[Apache-2.0](LICENSE).
