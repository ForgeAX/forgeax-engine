# forgeax-engine 使用手册：路由层

## MaterialAsset route

Material authoring with `passes`, `values`, and `coordinates`, plus
cook, catalog loading, and structured recovery share one
entry point. Route material work through `packages/render/features/pbr-materials.md` and `packages/shader/features/custom-surface-shaders.md` before
adding a new package surface.

> 你是 forgeax 引擎的**主用户**（AGENTS.md §Core rule）。本 rule 是**常驻路由**——消费者特性文档统一收敛在特性树（`schemas/engine-features.json` → `packages/<owner>/features/<slug>.md`），内部维护/排查/性能工作流路由到对应的内部 skill。

> [!IMPORTANT]
> Load only the 1–2 feature docs or internal workflow skills selected by the current task; add another only when evidence crosses an ownership boundary.

## 任务 → 特性文档 / 内部 skill 索引

| 任务 | 入口（特性文档 / 内部 skill） |
|:--|:--|
| Install Engine, create a game, or discover its capabilities | `forgeax-engine-authoring` + `schemas/engine-features.json` |
| Investigate consumer reports or conversation traces, establish Engine responsibility and improve supported paths | `forgeax-engine-evolve` |
| Internal engine PR code review (architecture boundaries, optimal-minimal design, rendering verification, and IP/clean-room compliance) | `forgeax-engine-code-review` (`skills/forgeax-engine-code-review/SKILL.md`, internal dev-only; excluded from public mirror) |
| Run controlled blind 3D visual, token, and latency A/B benchmarks comparing native ForgeAX directly against vanilla Three.js | `forgeax-engine-vsthree` |
| 渲染特性开发/调试中的视觉异常或多 pass 归因：反射/折射断裂、噪点白点、黑屏/缺物体、光照/阴影、闪烁、后处理或深度/分辨率失配 | **优先用轻量、AI 友好的 RHI Debug**：`packages/rhi-debug/features/rhi-frame-debug.md`（抓真实失败帧 → `rhi summary/inspect/read/timing` 拿 pass 级绑定与中间 RT 证据 → 定位 owning subsystem） |
| WeChat Mini Game / official AI DevTools / simulator / login QR / native host | `packages/platform-wechat/features/wechat-mini-game.md`（内部真机压测与诊断脚本见 `forgeax-engine-wechat`） |
| Native OpenXR 1.1 Full-Space VR/MR, Vulkan2 takeover, Multiview stereo, Quad UI layers, Actions/Hands, or 4-tier XR verification | `packages/xr/features/webxr-sessions.md` |
| Profile CPU/GPU costs, optimize preparation/material/shadow work, compare fixed workloads or contribute reusable performance tools | `forgeax-engine-performance` + `packages/profiler/features/frame-profiler.md` |
| Optimize generated shaders, audit uniform bounds and material branches, or compare selected programs | `forgeax-engine-shader-optimization` |
| HUD / 菜单 / 弹窗 / 设置面板 / `UiAsset` / `mountUi` / 可移植 HTML/CSS / `validateUiAuthoring` / `inspectUi` / 离线 `i18next` | `packages/ui/features/game-ui.md`（物理 owner 为 `packages/ui/` 与 `packages/ui-blitz/`） |
| 引导 app / 跑游戏循环 / 读输入快照 | `packages/app/features/app-runtime.md`、`packages/input/features/input-actions.md` |
| 定义组件 / 写查询与系统 / 关系 / 反射 | `packages/ecs/features/ecs-world.md` |
| 场景身份 / hierarchy / Transform propagation / Catmull-Rom 路径 | `packages/scene/features/scene-hierarchy.md`、`packages/scene/features/scene-paths.md` |
| 骨骼动画 / 混合空间 / IK / 物理骨骼 | `packages/animation/features/skeletal-animation.md` |
| PBR 材质 / 灯光 / 阴影 / 大气 / 体积云 / 雾 / 反射 / 后处理 / GI | `packages/render/features/*.md`（从 `schemas/engine-features.json` 查具体叶子） |
| 可编辑网格建模（`.pack.ts`）与 `forgeax model *` | `packages/modeling/features/procedural-modeling.md` |
| 自定义 WGSL + cooked MaterialAsset module | `packages/shader/features/custom-surface-shaders.md` |
| 几何图元 / 蒙皮 / 静态 NavMesh 寻路 | `packages/geometry/features/geometry-primitives.md`、`packages/geometry/features/navigation-navmesh.md` |
| 向量/矩阵/四元数/颜色/射线数学与拾取 | `packages/math/features/math-primitives.md`、`packages/runtime/features/entity-picking.md` |
| Pack 资产管道 / AssetRegistry / glTF / FBX / Image | `packages/pack/features/pack-pipeline.md`、`packages/assets-runtime/features/asset-registry.md`、`packages/gltf/features/gltf-import.md`、`packages/fbx/features/fbx-import.md` |
| Procedural asset / generator delivery review, Scriptable Pack / Runtime Pack provenance | `forgeax-scriptable-pack-review` |
| Code-first GPU VFX / `ParticleEffectPlayer` / CPU `Points` | `packages/vfx/features/gpu-vfx.md` |
| Single-Layer Water（湖/河/海、波浪、泡沫、浮力、水下） | `packages/water/features/single-layer-water.md` |
| DevKit CLI / live look / eval / play / package | `packages/devkit/features/devkit-cli-workflow.md` |
| 刚体物理 / 碰撞体 / 角色控制器 / 关节 / 布料 | `packages/physics/features/physics-rapier.md` |
| 空间音频 / 总线混音 / 分层音乐 | `packages/audio/features/spatial-audio.md` |
| 即时模式调试绘制（line / sphere / aabb / frustum / arrow / axes） | `packages/render/features/debug-draw.md` |
| 3D 文字 / MSDF 字体 / 招牌贴图 | `packages/font/features/text-rendering.md` |
| 明确错误 / 测试 / CI 出错 / PR CI repair workflow | `forgeax-engine-debug`；复杂渲染问题优先 RHI Debug 路径 |

## feat / bug 合入后维护

任何对 AI 用户面或包结构的影响（公共 API 重命名、入口参数变化、`*ErrorCode` 增删、pack schema 变化、新增或拆分包与特性、反复踩中的坑）必须在同一次 PR 中同步更新 `schemas/engine-features.json`（强制每个 `packages/*` 对应一个非叶节点）与对应的 `packages/<owner>/features/<slug>.md`，并跑通 `pnpm check:feature-tree` 与 `pnpm skills:check`。

Capability changes update machine-readable names and forms in `schemas/engine-capabilities.json` together with the matching `apps/feature-lab` feature (`catalog` must exactly match the capability name) and owning package/feature documentation.
