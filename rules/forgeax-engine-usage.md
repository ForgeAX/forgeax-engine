# forgeax-engine 使用手册：路由层

## MaterialAsset route

Material authoring with `passes`, `values`, `parent`, and `coordinates`, plus
cook, catalog loading, and structured recovery share one
entry point. Route material work through the material and shader skills before
adding a new package surface.

> 你是 forgeax 引擎的**主用户**（AGENTS.md §Core rule）。本 rule 是**常驻路由**——按任务名挑一个 `forgeax-engine-*` skill load 其正文；它**不教 API**，API 教学在各 skill 正文。

> [!IMPORTANT]
> Load the skill selected by the current task; add another only when evidence crosses an ownership boundary. Names and descriptions provide discovery without loading every skill.

## 任务 → skill 索引

| 任务 | skill |
|:--|:--|
| Install Engine, create a game, or discover its capabilities | `forgeax-engine-authoring` |
| Investigate consumer reports or conversation traces, establish Engine responsibility and improve supported paths | `forgeax-engine-evolve` |
| 渲染特性开发/调试中的视觉异常或多 pass 归因：反射/折射断裂、噪点白点、黑屏/缺物体、光照/阴影、闪烁、后处理或深度/分辨率失配、浏览器/后端分歧 | **优先用轻量、AI 友好的 `forgeax-engine-rhi-debug`**：抓真实失败帧 → `rhi summary/inspect/read/timing` 拿 pass 级绑定与中间 RT 证据 → 定位 owning subsystem；不要只凭截图猜 shader，再按证据加载领域 skill |
| WeChat Mini Game / official AI DevTools / simulator / login QR / native host | `forgeax-engine-wechat` |
| Native OpenXR 1.1 Full-Space VR/MR, Vulkan2 takeover, Multiview stereo, Quad UI layers, Actions/Hands, or 4-tier XR verification | `forgeax-engine-xr` |
| Reach AAA-level results: measured frame rate, high-end lighting and surfaces, rich procedural content; or a frame that looks flat, empty, stretched or slow | `forgeax-engine-3a`, then the owning skill it routes to |
| Profile CPU/GPU costs, optimize preparation/material/shadow work, compare fixed workloads or contribute reusable performance tools | `forgeax-engine-performance` |
| HUD / 菜单 / 弹窗 / 设置面板 / `UiAsset` / `mountUi` / 可移植 HTML/CSS / `validateUiAuthoring` / `inspectUi` / 离线 `i18next` | `forgeax-engine-ui`（物理 owner 为 `packages/ui/` 与 `packages/ui-blitz/`） |
| 引导 app / 跑游戏循环 / 读输入快照 | `forgeax-engine-app` |
| 定义组件 / 写查询与系统 / 关系 / 反射 | `forgeax-engine-ecs` |
| `NetSession` / replication / protocol-v2 / reconnect / resync / ACK / `SessionId` vs `PeerId` | `@forgeax/engine-net`（见 `packages/net/README.md`） |
| WebSocket endpoint / browser 或 Node connector / binary frame | `@forgeax/engine-net/websocket`（见 `packages/net/src/websocket/README.md`） |
| multiplayer Snake consumer / reconnect browser journey / visual falsifier evidence | `forgeax-visual` + `apps/multiplayer-snake/README.md` |
| 场景身份 / hierarchy / Transform propagation / `scenePlugin` | `@forgeax/engine-scene`（见 `packages/scene/README.md`） |
| Skin / joint binding / skeletal errors | `@forgeax/engine-geometry/skinning`（见 `packages/geometry/src/skinning/README.md`） |
| Animation graph / player / property tracks / IK / skeletal retargeting | `@forgeax/engine-animation`（见 `packages/animation/README.md`） |
| Spring bone secondary motion / authored physical rig / partial skeletal blend | `forgeax-engine-physics` → `packages/animation/README.md` Managed skeletal motion; use fixed animation and ordinary saved Pack configuration |
| Render vocabulary / frame stages / Renderer construction | `@forgeax/engine/render` + `forgeax-engine-app`（物理 owner 为 `packages/render/`，见 `packages/render/README.md`） |
| 让东西可见：MeshFilter + MeshRenderer + Material + 灯光（含 `forgeax::sprite-lit` per-light forward） | `forgeax-engine-material` |
| Model a game mesh in code (hard-surface, organic, curves/surfaces, rigs, UVs and bakes) and check it with `forgeax model *` | `forgeax-engine-modeling`（owner `packages/modeling/README.md` + `reference/`） |
| 写自定义 WGSL + cooked MaterialAsset module | `forgeax-engine-shader` |
| 加 pass / 后处理 / tonemap / bloom / fxaa / skybox | `forgeax-engine-render-pipeline` |
| Mount or tune an existing volumetric cloud layer, switch instances, or configure wind and cloud shadows | `forgeax-engine-render-pipeline` |
| Match reference cloud shapes, bake a four-texture cloud set, or repair cloud banding or coverage traced to texture inputs | `forgeax-engine-cloud-authoring` |
| Assemble a renderer, diagnose backend selection, or recover a lost renderer | `forgeax-engine-app` + `packages/runtime/README.md` assembly owner |
| Vec/Mat/Quat/Color / 从 mat4 读 pose / screenToRay | `forgeax-engine-math` |
| authored package → cook/catalog → assets.load（glTF .glb/.gltf / FBX .fbx）| `forgeax-engine-assets` |
| Procedural asset / generator delivery review, Scriptable Pack / Runtime Pack provenance, parameters, cold recovery | `forgeax-scriptable-pack-review` |
| Code-first GPU VFX source / WGSL hooks and imports / Pack v2 cook and GUID load / `ParticleEffectPlayer` / persistent GPU billboard or mesh output | `forgeax-engine-vfx`; add `forgeax-engine-assets` when changing shared Pack/catalog transport and `forgeax-engine-render-pipeline` when changing the generic RenderFeature graph seam |
| Lakes, rivers, oceans, custom water, Single-Layer Water optics/foam/underwater, surface queries, buoyancy, local fluid, caustics, or GPU/CPU WaterMesh switching and seams | `forgeax-engine-water`; add `forgeax-engine-rhi-debug` for pass-level pixel anomalies |
| Advanced shallow water / River Bake / World Ocean FFT patch | `forgeax-engine-water` + `forgeax-engine-material` → `packages/water/README.md#advanced-simulation-entry`; add `forgeax-engine-assets` for Bake publication and `forgeax-engine-render-pipeline` for producer work/resource lifetime |
| inspector (JSON-RPC WS) / kubectl 式 CLI 子命令 | `forgeax-engine-cli` |
| Saved Catmull-Rom paths / world-distance motion / camera rails / patrols / physics desired poses | `forgeax-engine-ecs` → `packages/navigation/src/path/README.md`; use `forgeax-engine-assets` for Pack/GUID delivery |
| Graph/grid routes / static NavMesh baking and projection / local avoidance / physical character following / wall overlap or obstacle avoidance | `forgeax-engine-navigation`; add `forgeax-engine-physics` when a solid body must collide |
| RigidBody / Collider / PhysicsWorld (rapier 2D/3D) | `forgeax-engine-physics` |
| AudioSource / AudioListener / bus 拓扑 | `forgeax-engine-audio` |
| immediate-mode 调试可视化：line / sphere / aabb / frustum / arrow / axes | `forgeax-engine-debug-draw` |
| Tint or hit-flash one entity without a new material: `MeshRenderer.tint` (+ `Timer`/`Tween` for a flash) | `packages/render/README.md` → Per-entity tint |
| Hover / click / touch on world entities: `Pickable` + `PointerTargets` (enter, leave, press, release, click per pointer) | `@forgeax/engine/runtime/picking`（无独立 skill,见 `packages/runtime/src/picking/README.md` → Pointer targets); cursor-lock gate in `forgeax-engine-app` |
| 拾取 ray/pick：屏幕→实体 `pick` / 顶点级 `pickVertex` / tile-cell `pickTile` / `PickError` | `@forgeax/engine-runtime/picking`（无独立 skill,见 `packages/runtime/src/picking/README.md`) |
| World-space labels: name tag / damage number / floating score (`GlyphText`, faded and moved by `Timer` + `Tween`) | `@forgeax/engine/render/authoring`（无独立 skill,见 `packages/render/README.md` → World labels); timers in `forgeax-engine-ecs` |
| Glyph layout and mesh baking / tile cell encoding / video playback | `@forgeax/engine/font` / `@forgeax/engine/geometry` / `@forgeax/engine/assets-runtime` |
| 明确错误 / 测试 / CI 出错 — 症状索引与 owner 路由 | `forgeax-engine-debug`；复杂渲染问题优先上面的 RHI Debug 路径 |
| Every update after opening a PR / `CI-Repair-From` / passed-check reuse | `forgeax-engine-debug` → PR CI repair workflow; mandatory for all subsequent PR pushes |
| Slow/flaky CI, instrumented cold producers, native Dawn placement, Browser work budgets, changed-source focused reruns or missing artifacts | `forgeax-engine-debug` → `scripts/ci/README.md`; retain complete owners and original deadlines |
| 轻量 RHI 录帧 / replay / 离线 per-pass inspect & GPU timing (`capture` → `summary`/`inspect`/`read`/`timing`) — 查 bindings + draw/dispatch + 中间 RT PNG 与耗时对比 | `forgeax-engine-rhi-debug` |

聚合非 1:1 对包：`input` 折进 `app`,`pack` 折进 `assets`,`geometry` 折进 `material`。包名册全表：`AGENTS.md §Packages`。

API 签名 / error 码 / capability 全表 SSOT 在 `packages/<pkg>/src/` 与 `packages/<pkg>/README.md`,skill 正文不复述,顺其"深入"锚点跳。

## feat / bug 合入后维护

任何对 AI 用户面的影响（公共 API 重命名、入口参数变化、`*ErrorCode` 增删、pack schema 变化、内置组件/系统默认行为变化、新增 `@forgeax/engine-*` 包、反复踩中的坑）必须在 finalize 前同步对应 skill。plan 阶段加 milestone `M-N: 同步 forgeax-engine-<cluster> skill`,与代码同 PR。direct-edit 也算。

基线：commit [`5c8c90f1`](https://github.com/ForgeAX/forgeax-engine/commit/5c8c90f1) (2026-06-03, #297) 一次性产出 11 skill;累积偏离显著时再统一 bump。
