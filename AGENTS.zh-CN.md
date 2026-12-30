**语言**：[English](AGENTS.md) · **简体中文**

> [!NOTE]
> 本文供人阅读。工具识别的入口为英文 `AGENTS.md`；本文与其保持相同的工作约束。

# Engine 工作规则

ForgeAX 是面向 AI Agent 的 TypeScript 3D 游戏引擎。减少局部改动需要理解的概念。优先采用单一权威、派生状态和封闭联合类型。在负责该行为的子系统修复问题，避免演示专用补丁与平行注册表。优先改进 API，避免兼容垫片。迁完消费者后移除重复路径，遵守已发布 API 和传输协议的版本边界。

## 判断哪些工作属于引擎

决定产品范围时，参照 [ForgeAX 引擎总纲](PRINCIPLES.zh-CN.md)。和同一个 AI 自由选库、自己实现的方案比较。看玩家得到了什么，作者改变主意后还能复用什么，没选这项功能的游戏又付出了什么。

- 投入[高表现、高性能、资产、物理、跨平台交付与 View](README.zh-CN.md#features)。游戏项目决定玩法、操作手感、联机策略和服务器框架。保留 3D 游戏的 HUD、纹理和屏幕空间计算。停止发展独立的 2D 游戏栈。
- 从实际消费者出发。能跨游戏提升品质、降低成本或提高可靠性的机制值得积累。现有基础能力足够时，优先让项目直接实现。增加选项前，先清除闲置策略及其交付成本。保留 Agent 技能的自动安装、复制、挂载、修复和验证。
- **开放性。** 游戏应能只替换一项决策，继续使用无关的优化和诊断能力。改动这条边界时，同时验证默认与定制用法，说明损失的能力或额外开销。未启用的路径不参与启动与逐帧工作。
- **可靠性与可观测性。** 明确状态归属、失败与恢复行为。验证实际输出和相关失败路径。Agent 无需打开 View 就能检查结果。View 保持可选，让人的反馈指向同一次运行、同一帧或同一版资产。

## 从任务出发

- 阅读受影响包的 README 和已实现的契约。`@forgeax/engine` 是公开运行时与 CLI 的统一入口；实现仍由 `packages/<owner>` 负责。不要根据架构摘要推断 API。
- 按[任务路由](rules/forgeax-engine-usage.md)查找本仓库的技能。除非用户选择了特定流程，否则直接编辑。保留相关验收关卡。
- 不得切换主检出目录的分支。在隔离的 `.worktrees/<branch>` 工作树中提交；保留无关改动、活动会话和共享资源。交付后删除自己的干净工作树。
- 保持入口简短。引擎总纲与工作规则随引擎源码一起维护，中英文同步更新。入口需要的说明和链接应能在本仓库内找到。模块契约放在所属包的 README 中。不要在入口追加功能历史、包清单或部署日志。

## 净室开发与知识产权治理

ForgeAX Engine 采用 Apache-2.0 开源许可。所有贡献者与 AI Agent 在编写源码、着色器、资产、测试、技能与文档时必须严格遵守净室来源约束：

- **允许的技术参考：** 公开学术论文（SIGGRAPH、GDC、HPG、EGSR）、公开图形与平台规范（WebGPU、WGSL、Vulkan、glTF、OpenXR）、宽松开源项目（MIT、Apache-2.0、BSD；凡改编算法或数据表均须在 [NOTICE](NOTICE) 中明确署名），以及基于第一性原理的数学与物理推导。
- **严禁接触或引用闭源/专有引擎及商业工具源码：** 严禁挂载、读取、摘抄或翻译任何专有或 source-available 许可的游戏引擎、渲染器及商业 DCC/资产工具源码（例如 Unity、Unreal Engine、CryEngine、Frostbite、Autodesk/Adobe 等商业工具及其他受 EULA 限制的代码库）。严禁在代码、着色器、注释、测试或文档中引用外部专有源码路径、行号、控制台变量或厂商专有内部符号前缀。
- **保持厂商中立命名：** 严禁将任何第三方游戏引擎、渲染器或商业 DCC 产品的商标用作 ForgeAX Engine 的特性、模块、API、文件路径或渲染 pass 名称，统一采用行业通用的图形学与工程术语（例如 `DynamicGI`、`TemporalUpscaler`、`VirtualShadowMap`、`ClusterLod`、`SurfaceCache`、`RadianceCache`、`ScreenProbe`）。
- **真正净室实现与合规资产：** 严禁打包未经核验或受 EULA 限制的二进制与媒体资产；严禁通过对翻译代码做表面删注释或改名来冒充净室重写。保持 [NOTICE](NOTICE) 与 `THIRD_PARTY_LICENSES/` 准确完整，并在交付前通过许可证与知识产权合规检查。

## 运行时架构与性能

- 面向持续局部变化设计。零变更、稀疏和密集变更的已接纳帧均执行常规阶段。禁止按全场或子系统未变跳过整个阶段。由写入端按行、区间和受影响的消费者处理变化，也可采用成本可控的顺序遍历。发现变化的成本包括兼容层在游戏写入时触发的观察。通过实际同线程或 Worker 入口验证同一个持续变化的场景，并标明各项耗时发生在哪条线程。
- 优化已支持的特性时保留 Three.js 接口和可观察行为。用常规 Three.js 调用覆盖对象引用、原地修改、矩阵更新和资源释放。游戏负责玩法及面向 Three.js 的接入，兼容层负责把 Three.js 语义转为原生输入，引擎负责 ECS 发布、资源生命周期与 Worker 同步。
- World 状态、渲染场景和每条设备提交队列各有唯一所有者。交接时明确所有权。本地和 Worker 接收端只在接纳资源版本时绑定一次不可变程序数据，借用的输入始终读取当前值。成功发送才推进源发布游标，实际提交才推进画面历史并确认效果，最后一个读者结束后才复用存储。
- 内置管线按当前视图依赖顺序生成 pass。直接路径要能承担冷帧和连续全失效。可选 bundle、阴影副本等加速默认关闭，启用须证明其在变化输入上的净收益，并明确字节预算与退役时机。
- 容量内逐实体、逐 draw、逐 pass 的引擎热循环以零分配为目标。临时区、传输、待办工作和常驻资源按所有者及字节限额管理，替换峰值计入同时存活的新旧资源。迟到回执的判定状态以活动消费者和在途工作为上限。在持续变化的场景中覆盖移除、身份复用和乱序完成。
- 在相同画质和有效完成工作量下，用轮换局部编辑、密集更新、冷启动和真实游戏持续运动验收。记录变更帧 CPU、完成间隔、长尾、自然 GC 和常驻内存。在等价负载下，渲染 CPU 耗时和画面完成间隔以达到或优于固定版本的 Three.js 为目标。报告两者的实测数据和差距。仅静止帧更快不能通过验收。

## 实现

- 仅使用 ESM TypeScript，遵循 `tsconfig.base.json` 的严格选项。通过 schema 声明组件、资源和事件。预期失败返回结构化 `Result`；封闭错误码联合与可辨识详情由源码所属模块维护，并进行穷尽处理。
- 运行时模块使用显式 Host 输入和 Engine 所有的诊断，不从打包器元数据或隐式进程环境推断开发模式。工具和平台适配器负责提供这些输入。交付前运行 `pnpm check:runtime-boundaries` 及其构建产物对应检查。
- 源码和 Agent 指引使用英文。遵循 Biome、包命名规则及 `packages/runtime/README.md` 的命名约定。避免冗余包装、状态副本和兼容路径；传输协议与错误码兼容性遵循已记录的版本边界。
- **Skill 维护（`skills/`）：** 面向游戏消费者的引擎 skill 收敛为**唯一入口**（`skills/forgeax-engine-authoring`），由生成的特性树目录、单特性文档与 API 索引支撑，不再新增并行的专题消费者 skill。`skills/` 下其余目录均为引擎内部维护/压测/排查 skill，通过 `CONSUMER_EXCLUDED_SKILLS` 排除在消费者包之外。保持 skill 精炼纯事实，不写审美引导，保持 `SKILL.md` 与 `SKILL.zh-CN.md` 同步，并通过 `pnpm skills:check` 与 `node scripts/forgeax/check-engine-examples.mjs`。
- **特性树与包文档治理（`schemas/engine-features.json`、`packages/*/README.md`）：** 所有 `packages/*/README.md`（含 `README.zh-CN.md`）必须严格控制在 **400 行以内**（`pnpm check:package-readmes`），仅作为包级门面（职责、边界、公开入口与本包特性索引）。引擎全部包与特性及其父子层次关系必须在 `schemas/engine-features.json`（遵循 `schemas/engine-features.schema.json`）中数据化声明：**`packages/*` 下每个工作区包必须 1 对 1 对应特性树中的一个非叶节点（`"package": "<pkg>"`，至少包含一个子特性）**，每个叶子特性必须有对应的独立说明文档 `packages/<owner>/features/<slug>.md`（不超过 300 行，包含 `Overview`、`Minimal Usage`、`Parameters & Defaults`、`Limits & Diagnostics` 四节）。内部实现包标记 `"audience": "internal"`，从而让 CI 强制 100% 包覆盖的同时保持消费者 `feature-catalog.md` 聚焦游戏能力。凡新增、拆分、改名或下线包或特性，必须在同一次改动中同步更新 `schemas/engine-features.json` 及对应特性文档，并通过 `pnpm check:feature-tree`。
- 测试放在最近的所属模块 `__tests__/` 中。运行器专用文件名和 `bench/*.bench.ts` 遵循[测试布局规则](scripts/check-test-layout.mjs)。对可复现的问题，在相同路径先复现失败，修复所属模块后再通过相关检查。
- 在所属 manifest、版本策略和锁文件中修复漏洞，不修改安装产物或缓存；通过全新消费者验证。保持 `pnpm-lock.yaml` 和 `bun.lock` 同步；这些输入变化时运行 `pnpm sync:check` 和渠道对齐检查。

## 证据与检查

> [!IMPORTANT]
> 被阻塞的必需检查仍属于未验证。保留失败记录，尝试受支持的恢复方式，并报告缺失的证据。不得用更弱的 mock 或 CPU 结果替代运行时、像素、GPU、浏览器或设备验收。

- 渲染特性开发与调试可结合读代码、对照参考实现、运行截图与截帧分析。**[RHI Debug](packages/rhi-debug/features/rhi-frame-debug.md)** 是引擎内置的轻量、AI 友好 GPU 截帧与读回工具（`rhi summary --passes`、`rhi inspect`、`rhi read`、`rhi timing`）：只要出现画面异常（反射/折射断裂、噪点白点、光照或后处理异常、深度/分辨率或绑定失配）或需要多 pass 归因与改动前后 GPU 耗时对比，先捕获实际帧核对逐 pass 绑定和中间输出，再修改着色器，不要只凭截图和代码猜测下手。明确的启动、资产或 schema 错误交给其所属模块。
- 基础初始化、`pnpm build:engine` 和 CPU 测试不需要 Dawn 工具链。Engine、RHI 或 hello 变更保留维护中的 **60 个已完成帧**核心冒烟测试、`pnpm test:browser` 和 `pnpm test:dawn`；浏览器路径失败需要浏览器证据。更长的持续测试需明确选择。参见 [CI 操作](scripts/ci/README.md)及 `scripts/ci/dawn-smoke-roster.json`。
- 启动 Chromium 必须设置 `chromiumSandbox: true`；修复无特权运行器，不要传递禁用沙箱的参数。连接运行器时使用用户提供的准确 SSH 端点，不猜测嵌套容器。
- CI 在自托管 Linux 运行器池上采用精简的单次构建扇出流水线，PR 执行目标控制在 15 分钟内（排队时间单独报告）。推送修复前在本地用相关 `pnpm ci:focus` 检查验证。不得直接推送 main。CI 变化需更新 [CI 操作指南](scripts/ci/README.md) 和受影响的技能路由。
- 从相关构建、类型、单元和 lint 检查开始；捷径不能替代必需验收。移动或新增测试时使用 `pnpm test:layout`。指标遵循 `schemas/forgeax-metrics.schema.json`；质量基线和完整命令见 [CI 指南](scripts/ci/README.md)和[工作区命令](package.json)。
- 不提交任何 `reports` 目录，也不将其上传为 CI 产物。可执行模板、测试夹具及必需许可证和来源信息仍是源码资产。原始测量数据放在源码检出目录之外。提交前运行 `pnpm check:ip-compliance`、`pnpm check:no-reports` 和 `node scripts/ci/check-root-docs.mjs`。

## 按需阅读细节

| 任务 | 契约 |
|:--|:--|
| 包所有权或生命周期变化 | 从[引擎架构](README.zh-CN.md#architecture)定位模块，再读所属包的 README、公开导出和调用方 |
| 资产创作与发布 | [资产权威 schema](schemas/asset-authority.schema.json)、Pack README 和[Pack 与 AssetRegistry 特性文档](packages/pack/features/pack-pipeline.md) |
| Engine 打包与 npm 发布 | [发布契约](packages/engine/RELEASING.md)。晋升只消费已封存的 Candidate 字节，保留原始版本和来源 |
| 公开 Engine 源码 | 带有 `.forgeax-public-distribution` 的源码不依赖私有资产或子模块。保留已检入的 WASM 载荷和 `pnpm build:engine` 构建路径。见[源码构建](README.zh-CN.md#get-started) |
| View 与工具集成 | `tools/view` 直接位于主仓内。运行时包不依赖 View 或 React |
| 游戏与 CLI 工作 | [DevKit CLI 特性文档](packages/devkit/features/devkit-cli-workflow.md)；`forgeax` 是公开入口，必需模板以 Engine 安装目录之外的目录为目标 |
| 构建设置、命令与测试命名 | [快速开始](README.zh-CN.md#get-started)、[工作区命令](package.json)、[测试布局](scripts/check-test-layout.mjs)和 [CI 指南](scripts/ci/README.md) |
