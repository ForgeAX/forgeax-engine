**语言**：[English](AGENTS.md) · **简体中文**

> [!NOTE]
> 本文供人阅读。工具识别的入口为英文 `AGENTS.md`；本文与其保持相同的工作约束。

# Engine 工作规则

这是以 AI 为主要用户的 TypeScript 游戏引擎。减少读者需要同时理解的概念，而不是追求更少的代码行数。优先采用单一权威、派生状态和封闭联合类型。修复负责该功能的子系统，不要添加演示专用绕过方案或平行注册表。优先采用更好的 API，而不是兼容垫片；已发布的传输协议和 API 变更仍须遵循版本规则。

## 从任务出发

- 阅读受影响包的 README 和已实现的契约。`@forgeax/engine` 是公开运行时与 CLI 的统一入口；实现仍由 `packages/<owner>` 负责。不要根据架构摘要推断 API。
- 不得切换主检出目录的分支。在隔离的 `.worktrees/<branch>` 工作树中提交；保留无关改动、活动会话和共享资源。交付后删除自己的干净工作树。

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
- 测试放在最近的所属模块 `__tests__/` 中；运行器专用文件名和 `bench/*.bench.ts` 遵循参考文档。可复现缺陷必须有同路径回归关卡：先复现失败，再修复所属模块，最后通过相关检查。
- 在所属 manifest、版本策略和锁文件中修复漏洞，不修改安装产物或缓存；通过全新消费者验证。保持 `pnpm-lock.yaml` 和 `bun.lock` 同步；这些输入变化时运行 `pnpm sync:check` 和渠道对齐检查。

## 证据与检查

> [!IMPORTANT]
> 被阻塞的必需检查仍属于未验证。保留失败记录，尝试受支持的恢复方式，并报告缺失的证据。不得用更弱的 mock 或 CPU 结果替代运行时、像素、GPU、浏览器或设备验收。

- 渲染特性开发与调试可结合读代码、对照参考实现、运行截图与截帧分析。**[RHI Debug](skills/forgeax-engine-rhi-debug/SKILL.zh-CN.md)** 是引擎内置的轻量、AI 友好 GPU 截帧与读回工具（`rhi summary --passes`、`rhi inspect`、`rhi read`、`rhi timing`）：只要出现画面异常（反射/折射断裂、噪点白点、光照或后处理异常、深度/分辨率或绑定失配）或需要多 pass 归因与改动前后 GPU 耗时对比，先捕获实际帧核对逐 pass 绑定和中间输出，再修改着色器，不要只凭截图和代码猜测下手。明确的启动、资产或 schema 错误交给其所属模块。
- 基础初始化、`pnpm build:engine` 和 CPU 测试不需要 Dawn 工具链。Engine、RHI 或 hello 变更保留维护中的 **60 个已完成帧**核心冒烟测试、`pnpm test:browser` 和 `pnpm test:dawn`；浏览器路径失败需要浏览器证据。更长的持续测试需明确选择。参见 [CI 操作](scripts/ci/README.md)及 `scripts/ci/dawn-smoke-roster.json`。
- 启动 Chromium 必须设置 `chromiumSandbox: true`；修复无特权运行器，不要传递禁用沙箱的参数。连接运行器时使用用户提供的准确 SSH 端点，不猜测嵌套容器。
- CI 在自托管 Linux 运行器池上采用精简的单次构建扇出流水线，PR 执行目标控制在 15 分钟内（排队时间单独报告）。推送修复前在本地用相关 `pnpm ci:focus` 检查验证。不得直接推送 main。CI 变化需更新 [CI 操作指南](scripts/ci/README.md) 和受影响的技能路由。
- 从相关构建、类型、单元和 lint 检查开始；捷径不能替代必需验收。移动或新增测试时使用 `pnpm test:layout`。指标遵循 `schemas/forgeax-metrics.schema.json`；质量基线和完整命令见 CI 指南及参考。

## 按需阅读细节

| 任务 | 契约 |
|:--|:--|
| 包所有权或生命周期变化 | 模块设计映射，然后阅读所属包 README |
| 资产创作与发布 | [资产权威 schema](schemas/asset-authority.schema.json)、Pack README 和[资产技能](skills/forgeax-engine-assets/SKILL.zh-CN.md) |
| Engine 打包与 npm 发布 | [发布契约](packages/engine/RELEASING.md)。晋升只消费已封存的 Candidate 字节，保留原始版本和来源 |
| 公开 Engine 源码 | `.forgeax-public-distribution`：不要求私有资产或子模块；已检查的 WASM 载荷和 `pnpm build:engine` 足以完成源码构建；参见源码模式细节 |
| View 与工具集成 | View 源码契约；View 使用固定 gitlink，Harness 浮动；运行时包不依赖 View 或 React |
| 游戏与 CLI 工作 | [CLI 技能](skills/forgeax-engine-cli/SKILL.zh-CN.md)；`forgeax` 是公开入口，必需模板以 Engine 安装目录之外的目录为目标 |
| 构建设置、命令与测试命名 | 贡献者参考和 CONTRIBUTING |
