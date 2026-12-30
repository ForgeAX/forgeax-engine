<!-- LANG-SWITCH -->
**Language**: [English](TECHNICAL-REFERENCES.md) · **简体中文**

# 技术参考与 Agent 优先闭环研发方法

ForgeAX Engine 是一款采用 Apache-2.0 协议开源的 TypeScript / WebGPU / Rust WASM 三维游戏引擎，面向构建 3D 游戏的 AI Agent。本文阐述引擎如何通过 **Agent 优先的闭环研发方法** 持续研究、设计、实现与验证各项能力，并按子系统整理引擎各模块所参考的**公开学术论文、开放图形与平台标准以及宽松协议开源项目**。

**快速导航：**
[Agent 优先闭环研发方法](#agent-first-rd) ·
[ECS 与多 Worker 运行时](#ecs-runtime) ·
[RenderGraph 与可见性剔除](#rendergraph-visibility) ·
[ClusterLod 几何流送](#cluster-lod) ·
[DynamicGI 全局光照](#dynamic-gi) ·
[虚拟阴影图与直接阴影](#shadows) ·
[PBR 材质与光照](#pbr-materials) ·
[大气、体积云雾与后处理](#atmosphere-post) ·
[时域超分与抗锯齿](#temporal-aa) ·
[单层水体、海洋 FFT 与浮力](#water-fluid) ·
[VFX、地形、物理、导航、动画与建模](#simulation-modeling) ·
[UI、3D 文本、音频、资产与 XR](#ui-assets-xr) ·
[开源署名与协议边界](#attribution-summary)

---

<a id="agent-first-rd"></a>
## 1. Agent 优先闭环研发方法

ForgeAX Engine 围绕人类与 AI Agent 之间的清晰职责分工展开研发（详见[引擎总纲](PRINCIPLES.zh-CN.md)与[工作规则](AGENTS.zh-CN.md)）：

- **人类负责定义目标、产品需求、架构约束、画质/性能预算以及最终验收标准。**
- **AI Agent 端到端执行完整工程闭环**——覆盖公开技术文献调研、净室架构设计、第一性原理实现、真实 GPU 自动化验证以及真实游戏与展示场景消费反哺。

```mermaid
flowchart LR
    HUMAN["人类目标与验收标准<br/>投入方向 · 预算 · 试玩裁决"]
    LIT["1. 公开文献与开放标准调研<br/>SIGGRAPH · EGSR · HPG · GDC · JCGT<br/>W3C · Khronos · OpenXR · 开源项目"]
    SPEC["2. 净室架构与设计规格<br/>TypeScript · WebGPU/WGSL · Rust/WASM<br/>单一事实来源 · 显式失败契约"]
    IMPL["3. 第一性原理实现<br/>净室代码实现 · 确定性数据布局<br/>宽松开源署名登记于 NOTICE"]
    VERIFY["4. 多层级自动化验证<br/>单测/属性测 · rhi-null · Node Dawn / 原生 wgpu<br/>浏览器套件 · RHI Debug .rhitape 抓帧"]
    CONSUME["5. 真实游戏与展示场景消费<br/>完整游戏 · 回归场景 · 视效验收<br/>易用性 · 画质 · 帧时实测"]

    HUMAN --> LIT
    LIT --> SPEC
    SPEC --> IMPL
    IMPL --> VERIFY
    VERIFY --> CONSUME
    CONSUME -->|"反例、性能瓶颈与接口摩擦"| SPEC
    CONSUME -->|"可玩产物与实测证据"| HUMAN
```

### 闭环研发的五个核心阶段

1. **公开技术文献与开放标准调研**
   Agent 在设计每项算法前系统检索公开技术资料：同行评审学术论文（ACM SIGGRAPH、ACM TOG、EGSR、HPG、I3D、JCGT、JGT、Eurographics、SIAM）、公开行业大会课程（SIGGRAPH Physically Based Shading 与 Advances in Real-Time Rendering 系列课程、GDC）、开放工业标准（W3C WebGPU、WGSL、Web Audio，Khronos glTF 2.0、KTX 2.0、OpenXR 1.1，ANSI/IES LM-63），以及宽松协议开源项目（MIT、Apache-2.0、BSD、Zlib、BSL-1.0、OFL-1.1）。

2. **面向 ForgeAX 架构的净室设计规格**
   在编写运行时代码前，Agent 结合 ForgeAX Engine 的原生边界撰写自包含设计规格：ESM TypeScript 公共契约、Archetype SoA（结构体数组）ECS 权威数据归属、面向统一 Rust `wgpu`/`naga` RenderKernel 的二进制 `SceneDelta`（`FXK1`）同步协议、基于稳定 GUID 的 `ScriptablePack` 构建期资产管线，以及闭合联合类型的 `Result<T, E>` 结构化错误契约。

3. **第一性原理净室实现**
   Agent 直接依据数学物理推导与公开规范，在 TypeScript、WGSL 与 Rust/WASM 中独立完成实现。凡借鉴或适配宽松开源项目的算法、预计算查找表或兼容层，其上游版权声明、许可协议全文与文件范围均完整记录于 [NOTICE](NOTICE) 并归档于 [THIRD_PARTY_LICENSES](THIRD_PARTY_LICENSES/README.md)。

4. **多层级自动化测试与真实 GPU 验证**
   每项能力均通过多层互补证据链完成验收，而非仅依赖弱 Mock：
   - **纯 CPU 与结构门禁：** 单元测试、基于 `fast-check` 的属性测试、热路径零分配检查及 `rhi-null` 结构验证。
   - **真实 GPU 执行：** Node Dawn 无头 WebGPU 测试（`pnpm test:dawn`）、原生 Rust `wgpu` 测试（含硬件 Ray Query 一致性验证），以及真实 Chromium WebGPU/WebGL2 浏览器测试（`pnpm test:browser`）。
   - **逐 Pass GPU 帧级观测：** 借助 [RHI Debug](packages/rhi-debug/features/rhi-frame-debug.md) 录制自包含 `.rhitape` v7 帧文件（`rhi summary --passes`、`rhi inspect`、`rhi read`、`rhi timing`），Agent 可在修改着色器前后直接检视 Pass 调度、资源绑定、中间 HDR/深度纹理像素、非有限值（NaN/Inf）及可复现 GPU 耗时。

5. **真实游戏与展示场景消费反哺**
   引擎特性从不以孤立 Demo 作为终点。AI Agent 直接通过 `forgeax` CLI（[DevKit](packages/devkit/README.md)）消费这些引擎能力来开发完整 3D 游戏、交互场景与画质回归工程。真实游戏生产中暴露的 API 易用性问题、跨系统同步边界（如动画/物理/渲染一致、多 Worker 复制、移动端/WebGL2 退化路径）、视觉瑕疵与帧时抖动，会直接回流驱动引擎迭代并沉淀为长期回归测试。

---

<a id="subsystem-catalog"></a>
## 2. 按子系统划分的公开技术参考目录

下表按 ForgeAX Engine 实际具备的技术子系统，列出对应负责包、核心实现机制以及公开技术文献与开源参考。

<a id="ecs-runtime"></a>
### 2.1 Archetype ECS、调度系统与多 Worker 运行时

**负责包：** [ECS](packages/ecs/README.md) · [Scene](packages/scene/README.md) · [App](packages/app/README.md) · [Plugin](packages/plugin/README.md) · [Runtime](packages/runtime/README.md) · [Math](packages/math/README.md) · [Three 兼容层](packages/three/README.md)

**核心实现机制：**
- Archetype SoA ECS，将组件以紧凑类型化数值列（`f32`、`f64`、`i32`、`u32`、`bool`、定长/变长数组及带代次校验的 `EntityHandle`）存储，提供零对象分配的 `Query.spans()` / `Query.batches()` 连续遍历以及 `FrameArena` / `BufferLease` 有界内存服务。
- 确定性 `FixedUpdate` / `Update` / `PostUpdate` 调度阶段、固定步长累加模拟以及 `ChildOf` / `Children` 层级变换传播。
- 多层级 Worker 执行模型（`main-serial`、`engine-worker`、`shared`），通过 `WorldReplica` 增量复制（无活对象跨线程传递）与持久 Kernel Worker 池上的 `SharedArrayBuffer` `QuerySpan` 分片保持单一逻辑 World。
- 原生 Cordis `Context / Entry / Fiber` 插件运行时，以声明式 `inject / provide / effect` 统一依赖注入与确定性退出清理。
- 显式输出参数优先、面向 WebGPU `[0, 1]` NDC 与 Reverse-Z 投影的向量/矩阵/四元数/色彩数学库。
- Three.js r187 对象、材质、灯光与 RenderTarget 兼容层，可将 Three.js 场景直接翻译为原生 RenderKernel 提交。

| 技术主题 | 公开参考资料 | 类型 / 协议 |
|:--|:--|:--|
| 面向数据设计与 Archetype SoA ECS | Mike Acton, *Data-Oriented Design and C++*, CppCon 2014；Archetype SoA 分块存储与 `ChildOf`/`Children` 层级关系约定参考 [Bevy Engine (`bevy_ecs`)](https://github.com/bevyengine/bevy)（Apache-2.0 OR MIT） | 大会演讲 / Apache-2.0 OR MIT |
| 固定步长模拟循环 | Glenn Fiedler, *Fix Your Timestep!*, Gaffer On Games, 2004（固定步长累加器与渲染插值经典架构） | 技术文章 |
| 向量、矩阵、四元数与包围体数学 | [gl-matrix](https://github.com/toji/gl-matrix)（MIT）、[wgpu-matrix](https://github.com/greggman/wgpu-matrix)（MIT）、[glam-rs](https://github.com/bitshifter/glam-rs)（Apache-2.0 OR MIT）、`bevy_math`（`smooth_nudge`、基数 Catmull-Rom 样条），以及 [Babylon.js](https://github.com/BabylonJS/Babylon.js)（Apache-2.0，AABB 中心包围球默认计算） | 开源基础库 |
| Three.js 兼容接口 | [Three.js](https://github.com/mrdoob/three.js)（r187 / r184 兼容 API、TSL 与随附 `examples/jsm` 加载器；完整署名见 [NOTICE](NOTICE)） | MIT 协议 |

---

<a id="rendergraph-visibility"></a>
### 2.2 RenderGraph、StandardPipeline（前向/延迟渲染）与可见性剔除

**负责包：** [Render](packages/render/README.md) · [RenderKernel](packages/render-kernel/README.md) · [Render WASM](packages/render-wasm/README.md) · [Shader](packages/shader/README.md) · [Shader Compiler](packages/shader-compiler/README.md) · [RHI Debug](packages/rhi-debug/README.md)

**核心实现机制：**
- `FrameRecorder` 与声明式/命令式 RenderGraph：自动推导 Pass 依赖、资源用途与生命周期，执行两遍线性瞬态 RenderTarget 池化及兼容光栅 Pass 合并。
- `StandardPipeline` 线性 HDR 前向（Forward）与延迟 G-Buffer（Deferred）路径共享同一套标准光照与环境合成着色器，采用 Reverse-Z 浮点深度（支持可选无限远平面）、固定 4 组 BindGroupLayout 契约（`[view, material, mesh-array, instances]`）、二进制 `SceneDelta`（`FXK1`）增量同步及屏幕空间投影贴花（Projected Decals）。
- 基于对数深度切片（Logarithmic-Z Froxel）的分簇前向/延迟（Clustered Forward/Deferred）局部光源划分。
- GPU 驱动视锥剔除与间接索引绘制压缩，以及支持同帧解遮挡恢复的两阶段 Reverse-Z 层级深度缓冲（Two-Pass HZB）遮挡剔除。
- 可见性缓冲（Visibility Buffer）渲染路径（在支持 `TEXTURE_INT64_ATOMIC` 的原生适配器上支持 64 位原子纹理可见性）。
- 基于 `naga` 与 `naga_oil` 的构建期 WGSL 模块组合（`#define_import_path` / `#import`）、静态校验、绑定反射与 GLSL 降级生成。

| 技术主题 | 公开参考资料 | 类型 / 协议 |
|:--|:--|:--|
| RenderGraph 渲染图架构 | Yuriy O'Donnell, *FrameGraph: Extensible Rendering Architecture in Frostbite*, GDC 2017 | GDC 演讲 |
| 分簇光照（Clustered Shading） | Ola Olsson, Markus Billeter & Ulf Assarsson, *Clustered Deferred and Forward Shading*, HPG 2012, 87–96；对数深度 Froxel 划分参考 [Bevy Engine](https://github.com/bevyengine/bevy) | 学术论文 / Apache-2.0 OR MIT |
| GPU 驱动管线与两阶段 HZB 遮挡剔除 | Ulrich Haar & Sebastian Aaltonen, *GPU-Driven Rendering Pipelines*, ACM SIGGRAPH 2015 Course: Advances in Real-Time Rendering in Games | SIGGRAPH 课程 |
| 可见性缓冲（Visibility Buffer） | Christopher A. Burns & Warren A. Hunt, *The Visibility Buffer: A Cache-Friendly Approach to Deferred Shading*, JCGT, 2(2), 55–69, 2013 | 学术论文 |
| Reverse-Z 浮点深度精度 | Nathan Reed, *Depth Precision Visualized*, 2015；反向 `[1, 0]` 浮点深度与无限远平面投影 | 技术文献 |
| WGSL 编译与模块组合 | [gfx-rs/wgpu 与 naga](https://github.com/gfx-rs/wgpu)（Apache-2.0 OR MIT）；[bevyengine/naga_oil](https://github.com/bevyengine/naga_oil)（Apache-2.0 OR MIT） | 开源基础库 |
| GPU 帧捕获与检视（`rhi-debug`） | [RenderDoc](https://github.com/baldurk/renderdoc)（MIT，离线 GPU 抓帧回放边界与默认纹素色彩显示映射） | MIT 协议 |

---

<a id="cluster-lod"></a>
### 2.3 ClusterLod 网格流送与 GPU 驱动几何

**负责包：** [ClusterLod 特性文档](packages/render/features/cluster-lod.md) · [Import](packages/import/README.md) · [Render](packages/render/README.md) · [RenderKernel](packages/render-kernel/README.md)

**核心实现机制：**
- 离线层级网格簇（Meshlet / Cluster）DAG LOD 构建器（`buildClusterLod`、`encodeClusterLod`、`buildClusterLodStreamingPackage`），输出整块常驻（`FXCL`）或常驻根 + 完整性校验细节页（`FXCR` + `FXCP`）流送包，并保证整组替换原子切换。
- 主视图与阴影视图基于屏幕空间投影边长误差阈值（`targetPixelsPerEdge`、`shadowTargetPixelsPerEdge`）独立选择几何精细度，并支持正交阴影平面裁剪结果的跨帧复用。
- GPU 计算着色器遍历支持扁平发射与中位分割空间树层级遍历（`hierarchy-frustum`），结合 GPU 视锥剔除、可选 Reverse-Z HZB 两阶段遮挡剔除及池化间接索引缓冲。

| 技术主题 | 公开参考资料 | 类型 / 协议 |
|:--|:--|:--|
| 网格分簇与简化 | Arseny Kapoulkine, [meshoptimizer](https://github.com/zeux/meshoptimizer)（Meshlet 分簇、边折叠简化、顶点/索引缓存优化） | MIT 协议 |
| 层级簇 DAG 与连续 LOD | Hugues Hoppe, *View-Dependent Refinement of Progressive Meshes*, ACM SIGGRAPH 1997；Yoon 等, *Quick-VDR: Interactive View-Dependent Rendering of Massive Models*, IEEE Visualization 2004；Garland & Heckbert, *Surface Simplification Using Quadric Error Metrics*, ACM SIGGRAPH 1997 | 学术论文 |
| GPU 驱动簇剔除与间接发射 | Ulrich Haar & Sebastian Aaltonen, *GPU-Driven Rendering Pipelines*, ACM SIGGRAPH 2015 Course: Advances in Real-Time Rendering in Games | SIGGRAPH 课程 |

---

<a id="dynamic-gi"></a>
### 2.4 DynamicGI（屏幕探针收集、世界辐射缓存、表面缓存与光线追踪）

**负责包：** [DynamicGI 特性文档](packages/render/features/global-illumination.md) · [Render](packages/render/README.md) · [RenderKernel](packages/render-kernel/README.md) · [Shader](packages/shader/README.md)

**核心实现机制：**
- 可选启用的硬件光追多弹射动态全局光照（`DynamicGI`），运行于支持 Ray Query 与 `BLAS` / `TLAS` 加速结构的原生 Rust `wgpu` 后端；在不支持硬件光追的平台上提供跨平台屏幕空间全局光照（`SSGI`）及 `Skylight` / `ReflectionProbe` 回退方案。
- **屏幕探针收集（Screen-Probe Gather）：** 自适应屏幕空间辐射探针采样、八面体方向编码与双边时空重建滤波。
- **世界空间辐射缓存（World Radiance Cache）：** 以摄像机为中心的 4 级稀疏间接索引 Clipmap 网格、带 LIFO 空闲链表 / LRU 淘汰与对数优先级分桶的二维物理探针池、Clarberg 等面积八面体辐射编码、余弦卷积辐照度图集、切比雪夫可见性矩以及视差校正探针插值。
- **表面缓存（Surface Cache）：** 面向参与网格的多方向网格卡片（Mesh-Card）图集参数化、按预算分配的物理瓦片池以及分帧直接光与多弹射辐射度更新。
- **屏幕空间间接光照（`SSGI`）：** 32 位可见性位掩码地平线追踪（`SSILVB`），配合可选 HZB Mip 采样与基于运动向量的时域方差钳制。

| 技术主题 | 公开参考资料 | 类型 / 协议 |
|:--|:--|:--|
| 八面体方向与辐照度编码 | Zina H. Cigolle, Sam Donow, Daniel Evangelakos, Michael Mara, Morgan McGuire & Quirin Meyer, *A Survey of Efficient Representations for Independent Unit Vectors*, JCGT, 3(2), 1–30, 2014 | 学术论文 |
| 等面积球面/八面体映射 | Petrik Clarberg, *Fast Equal-Area Mapping of the (Hemi)Sphere using SIMD*, JGT, 13(3), 53–68, 2008 | 学术论文 |
| 实时探针与辐射场全局光照 | Zander Majercik, Jean-Philippe Guertin, Derek Nowrouzezahrai & Morgan McGuire, *Dynamic Diffuse Global Illumination with Ray-Traced Irradiance Fields*, JCGT, 8(2), 1–30, 2019（切比雪夫可见性与辐照度探针原理） | 学术论文 |
| 时空方差引导滤波 | Christoph Schied, Anton Kaplanyan, Chris Wyman 等, *Spatiotemporal Variance-Guided Filtering: Real-Time Reconstruction for Path-Traced Global Illumination (SVGF)*, HPG 2017 | 学术论文 |
| 屏幕空间可见性位掩码间接光照（SSILVB） | Olivier Therrien, Yannick Levesque & Guillaume Gilet, *Screen Space Indirect Lighting with Visibility Bitmask*, HPG 2023 | 学术论文 |
| 硬件光追查询执行 | Khronos Vulkan `VK_KHR_ray_query` / Direct3D 12 Inline Raytracing / Metal Ray Tracing 规范（经由 [gfx-rs/wgpu](https://github.com/gfx-rs/wgpu) 调用） | 开放规范 / Apache-2.0 OR MIT |

---

<a id="shadows"></a>
### 2.5 虚拟阴影图（VSM）、级联阴影图与直接阴影

**负责包：** [直接光照与阴影特性文档](packages/render/features/cascaded-shadows.md) · [Render](packages/render/README.md) · [RenderKernel](packages/render-kernel/README.md) · [Shader](packages/shader/README.md)

**核心实现机制：**
- **虚拟阴影图（Virtual Shadow Maps, VSM）：** 虚拟 Clipmap 层级、64 KiB 物理深度页池、GPU 页表间接寻址、动态投射物/实例脏窗口失效机制、与 ClusterLod 阴影投射深度集成、面向体积雾的外层虚拟页按需请求，以及阴影图光线步进软阴影（SMRT）。
- **级联阴影图（CSM）与局部阴影图集：** 平行光太阳 CSM 与级联过渡混合、透视聚光灯阴影图集、最大主轴立方体点光源阴影深度重建。
- **阴影滤波与偏移：** 百分比渐近软阴影（PCSS）、5 点旋转 Vogel 圆盘 PCF、可分离 PCFSoft、移动端 3×3 接收平面深度偏移 PCF（`pcfMobile3`）、世界空间接收法线偏移、屏幕空间接触阴影及蒙皮角色解析胶囊阴影。

| 技术主题 | 公开参考资料 | 类型 / 协议 |
|:--|:--|:--|
| 虚拟阴影图与分页阴影 Clipmap | Markus Giegl & Michael Wimmer, *Queried Virtual Shadow Maps*, ACM I3D 2007；Ola Olsson, Erik Sintorn, Viktor Kämpe, Markus Billeter & Ulf Assarsson, *Efficient Virtual Shadow Maps for Many Lights*, ACM I3D 2014 | 学术论文 |
| 级联阴影图（PSSM / CSM） | Fan Zhang, Hanqiu Sun, Leilei Xu & Lee Kit Lun, *Parallel-Split Shadow Maps for Large-Scale Virtual Environments*, ACM VRCIA 2006；Rouslan Dimitrov, *Cascaded Shadow Maps*, NVIDIA Technical Report, 2007 | 学术论文 / 技术报告 |
| 百分比渐近软阴影（PCSS） | Randima Fernando, *Percentage-Closer Soft Shadows*, ACM SIGGRAPH 2005 Sketches | 学术论文 |
| 接收平面偏移与 PCF 滤波 | Ignacio Castaño, *Shadow Mapping Summary*；William Reeves, David Salesin & Robert Cook, *Rendering Antialiased Shadows with Depth Maps (PCF)*, ACM SIGGRAPH 1987；Vogel 圆盘与可分离 PCFSoft 参考 [Three.js](https://github.com/mrdoob/three.js)（MIT） | 学术论文 / MIT |
| 局部阴影投影与接收法线偏移 | 最大主轴立方体点光源阴影深度重建与世界空间接收法线偏移参考 [Bevy Engine](https://github.com/bevyengine/bevy)（Apache-2.0 OR MIT）；透视聚光灯阴影深度重建参考 [Godot Engine](https://github.com/godotengine/godot)（MIT） | 开源参考 |

---

<a id="pbr-materials"></a>
### 2.6 基于物理的材质与光照（PBR）

**负责包：** [PBR 材质特性文档](packages/render/features/pbr-materials.md) · [Render](packages/render/README.md) · [Shader](packages/shader/README.md)

**核心实现机制：**
- **微表面 Cook-Torrance BRDF：** Trowbridge-Reitz / GGX 法线分布函数、高度相关 Smith 遮蔽阴影可见性（`Vis_SmithJoint`）、带低 $F_0$ 掠射衰减的 Schlick 菲涅耳项，以及基于双尺度有理 + Bernstein 多项式 DFG 拟合的多重散射能量守恒补偿（同时兼容预计算 16×16 直接光 DFG LUT）。
- **面光源与光度学照明：** 线性变换余弦（LTC）多边形/矩形面光源（64×64 RGBA16F 预计算查找表）、普朗克黑体色温（Kelvin）、ANSI/IES LM-63 配光曲线以及灯光函数（Light Function）投影。
- **物理表面扩展（`Materials.standard` 与 `Materials.surface`）：**
  - 电介质**清漆层（Clearcoat）**（`KHR_materials_clearcoat`），支持独立 UV 与法线贴图；
  - **光泽绒面与布料（Sheen / Cloth）**：Charlie 微表面绒面（`KHR_materials_sheen`）及带方向反照率能量守恒的逆 GGX 布料模型；
  - **薄膜干涉虹彩（Thin-Film Iridescence）**：基于 Airy 光谱干涉模型，统一支持电介质与金属（`KHR_materials_iridescence`）；
  - **各向异性（Anisotropy）**：双基底正交化各向异性 GGX 与环境反射弯曲法线近似（`KHR_materials_anisotropy`）；
  - **次表面散射（SSS）**：Burley 归一化扩散屏幕空间径向散射与 Beer-Lambert 阴影厚度透射；
  - **透射、体积吸收与色散**：背景 Mip 折射透射、Beer-Lambert 体积吸收与阿贝数色散（`KHR_materials_transmission`、`KHR_materials_volume`、`KHR_materials_dispersion`），以及 `thin-translucent`、`two-sided-foliage`、`hair`、`eye` 着色模型。
- **高光抗锯齿与 GPU 程序化 PBR 纹理图：** 几何法线方差粗糙度展宽（`specular-aa.wgsl`）以及高度优先的 `GpuTextures.bakePbr` 管线，在 GPU 上生成 Scharr 法线、地平线 AO、多尺度曲率与 Toksvig/LEADR 协同 Mipmap。
- **基于图像的光照（IBL）与色彩管理：** 拆分求和（Split-Sum）GGX PMREM / CubeUV 预滤波、二阶球谐函数（L2 SH）漫反射辐照度、Lagarde 高光遮蔽、GPU 影棚柔光箱环境烘焙、随机 Alpha-Hash 镂空覆盖、双边局部曝光、Display-P3 广色域输出，以及 Filmic / ACES / AgX / Khronos PBR Neutral / Reinhard / Cineon 色调映射。

| 技术主题 | 公开参考资料 | 类型 / 协议 |
|:--|:--|:--|
| 原则化微表面 PBR 与拆分求和 IBL | Brent Burley, *Physically Based Shading at Disney*, ACM SIGGRAPH 2012 Course；Brian Karis, *Physically Based Shading Course Notes: Real-Time Split-Sum Image-Based Lighting & Microfacet Shading*, ACM SIGGRAPH 2013 Course: Physically Based Shading in Theory and Practice | SIGGRAPH 课程 |
| GGX 法线分布与 Smith 可见性 | T. S. Trowbridge & K. P. Reitz, *Average Irregularity Representation of a Rough Surface for Ray Reflection*, JOSA 65(5), 1975；Bruce Walter, Stephen R. Marschner, Hongsong Li & Kenneth E. Torrance, *Microfacet Models for Refraction through Rough Surfaces*, EGSR 2007；Eric Heitz, *Understanding the Masking-Shadowing Function in Microfacet-Based BRDFs*, JCGT 3(2), 2014 | 学术论文 |
| 多重散射能量守恒补偿 | Eric Heitz, Johannes Hanika, Eugene d'Eon & Carsten Dachsbacher, *Multiple-Scattering Microfacet BSDFs with the Smith Model*, ACM TOG (SIGGRAPH 2016)；Christopher Kulla & Alejandro Conty, *Revisiting Physically Based Shading at Imageworks*, ACM SIGGRAPH 2017 Course；Emmanuel Turquin, *Practical Multiple Scattering Compensation for Microfacet Models*, ILM Technical Memo, 2019 | 学术论文 / 课程 / 技术备忘录 |
| 菲涅耳与光度学 / 高光遮蔽 | Christophe Schlick, *An Inexpensive BRDF Model for Physically-Based Rendering*, Eurographics 1994；Sébastien Lagarde & Charles de Rousiers, *Moving Frostbite to Physically Based Rendering 3.0*, ACM SIGGRAPH 2014 Course | 学术论文 / SIGGRAPH 课程 |
| LTC 多边形面光源 | Eric Heitz, Jonathan Dupuy, Stephen Hill & David Neubelt, *Real-Time Polygonal-Light Shading with Linearly Transformed Cosines*, ACM TOG (SIGGRAPH 2016), 35(4)；[selfshadow/ltc_code](https://github.com/selfshadow/ltc_code)（类 BSD-2-Clause）及 [Three.js](https://github.com/mrdoob/three.js) 查找表转换（MIT） | 学术论文 / 宽松开源 |
| 绒面与布料（Sheen / Cloth） | Alejandro Conty Estevez & Christopher Kulla, *Production Friendly Microfacet Sheen BRDF*, ACM SIGGRAPH 2017 Course；Khronos `KHR_materials_sheen` 规范 | SIGGRAPH 课程 / 开放规范 |
| 薄膜干涉虹彩 | Laurent Belcour & Pascal Barla, *A Practical Extension to Microfacet Theory for the Modeling of Varying Iridescence*, ACM TOG (SIGGRAPH 2017), 36(4)；Khronos `KHR_materials_iridescence` 规范 | 学术论文 / 开放规范 |
| 各向异性反射 | Khronos `KHR_materials_anisotropy` 规范；环境反射弯曲法线近似参考 [Google Filament](https://github.com/google/filament)（Apache-2.0） | 开放规范 / Apache-2.0 |
| 次表面散射（归一化扩散） | Per H. Christensen & Brent Burley, *Approximate Reflectance Profiles for Efficient Subsurface Scattering*, Pixar Technical Memo 15-04 / ACM SIGGRAPH 2015 Talks | 技术备忘录 / SIGGRAPH 报告 |
| 透射、体积吸收与色散 | Khronos glTF 2.0 扩展规范：`KHR_materials_clearcoat`、`KHR_materials_transmission`、`KHR_materials_volume`、`KHR_materials_ior`、`KHR_materials_dispersion` | 开放规范 |
| 高光抗锯齿与切线空间法线 | Michael Toksvig, *Mipmapping Normal Maps*, JGT 10(3), 65–71, 2005；Jonathan Dupuy 等, *Linear Efficient Antialiased Displacement and Reflectance Mapping (LEADR)*, ACM TOG (SIGGRAPH Asia 2013)；Anton S. Kaplanyan 等, *Filtering Distributions of Normals for Shading Antialiasing*, HPG 2016；Morten Mikkelsen, *Simulation of Wrinkled Surfaces Revisited*（MikkTSpace）, 哥本哈根大学硕士论文, 2008；Eric Lengyel, *Computing Tangent Space Basis Vectors for an Arbitrary Mesh*, Terathon Software, 2001 | 学术论文 / 学位论文 |
| 球谐函数辐照度 | Ravi Ramamoorthi & Pat Hanrahan, *An Efficient Representation for Irradiance Environment Maps*, ACM SIGGRAPH 2001, 497–500 | 学术论文 |
| 随机 Alpha 哈希覆盖 | Chris Wyman & Morgan McGuire, *Hashed Alpha Testing*, ACM I3D 2017；物体空间哈希实现参考 [Three.js](https://github.com/mrdoob/three.js)（MIT） | 学术论文 / MIT |
| 色调映射与色彩管理 | [Khronos PBR Neutral Tone Mapping](https://github.com/KhronosGroup/ToneMapping)（Apache-2.0）；[ACES](https://github.com/ampas/aces-dev)（学院色彩编码系统）；Troy Sobotka AgX 显示变换；Erik Reinhard 等, *Photographic Tone Reproduction for Digital Images*, SIGGRAPH 2002；ANSI/IES LM-63 配光格式 | 开放规范 / 学术论文 |

---

<a id="atmosphere-post"></a>
### 2.7 大气散射、体积云、体积雾与后处理

**负责包：** [大气与天空光](packages/render/features/atmosphere-sky.md) · [体积云](packages/render/features/volumetric-clouds.md) · [高度雾与体积雾](packages/render/features/fog-and-volumetric-fog.md) · [后处理](packages/render/features/post-processing.md) · [屏幕空间反射](packages/render/features/screen-space-reflection.md) · [平面反射](packages/render/features/planar-reflection.md) · [反射探针](packages/render/features/reflection-probes.md)

**核心实现机制：**
- **物理大气与天空光 IBL：** 多 LUT 行星尺度瑞利/米氏/臭氧大气散射（透射率 LUT、多重散射 LUT、天空视图 LUT、三维与移动端快速切片空气透视体），与分时刷新的实时 `Skylight` 立方体贴图捕获及二阶球谐投影联动。
- **体积云：** 行星球壳上的可编程 WGSL Volume 材质，支持双瓣 Henyey-Greenstein 相位散射、多阶散射近似、保守密度与空空间跳过、Beer 投影云影图与云层天空环境光遮蔽（Cloud Sky AO）、蓝噪声时域抖动，以及 1/4 与 1/2 分辨率时域双边重建。
- **高度雾、Froxel 体积雾与丁达尔光束：** 非线性深度切片的 3D Froxel 体积散射（支持平行光及最多 32 盏局部点光/聚光灯）与时域可见性重投影、超过 `maxDistance` 后无缝衔接解析指数高度雾，以及抗锯齿前的平行光体积遮蔽与径向太阳光柱泛光（Light Shafts）。
- **后处理、环境光遮蔽、反射与 OIT：**
  - 能量守恒双滤波降采样/升采样 Bloom 金字塔与双线性配对高斯 Bloom 分档；
  - 地面真值环境光遮蔽（GTAO）及三次多弹射漫反射补偿（`AOMultiBounce`），辅以多级 HZB SSAO；
  - 分层反射优先级体系（`PlanarReflection > HZB SSR > 盒投影 ReflectionProbe > Skylight IBL`）；
  - 基于反向深度线性视距的加权混合顺序无关透明（Weighted Blended OIT）；
  - 64 分箱对数亮度直方图自动曝光（人眼适应）、双边局部曝光、分块景深（Depth of Field）、运动模糊与镜头特效（余弦四次方暗角、色散、胶片颗粒、光学耀斑）。

| 技术主题 | 公开参考资料 | 类型 / 协议 |
|:--|:--|:--|
| 物理天空与大气渲染 | Sébastien Hillaire, *A Scalable and Production Ready Sky and Atmosphere Rendering Technique*, Computer Graphics Forum (EGSR 2020), 39(4), 13–22 | 学术论文 |
| 实时体积云 | Andrew Schneider & Nathan Vos, *The Real-Time Volumetric Cloudscapes of Horizon: Zero Dawn*, ACM SIGGRAPH 2015 Course；*Nubis: Authoring Real-Time Volumetric Cloudscapes with the Decima Engine*, ACM SIGGRAPH 2017 Course；Sébastien Hillaire, *Physically Based Sky, Atmosphere and Cloud Rendering in Frostbite*, ACM SIGGRAPH 2016 Course | SIGGRAPH 课程 |
| Froxel 体积雾与相位散射 | Bart Wronski, *Volumetric Fog: Unified Compute Shader-Based Solution to Atmospheric Scattering*, ACM SIGGRAPH 2014 Course；L. G. Henyey & J. L. Greenstein, *Diffuse Radiation in the Galaxy*, Astrophysical Journal 93, 70–83, 1941 | SIGGRAPH 课程 / 学术论文 |
| 屏幕空间体积光柱 | Kenny Mitchell, *Volumetric Light Scattering as a Post-Process*, GPU Gems 3, Chapter 13, 2007 | 技术专著章节 |
| Bloom 泛光金字塔 | Jorge Jimenez, *Next Generation Post Processing in Call of Duty: Advanced Warfare*, ACM SIGGRAPH 2014 Course: Advances in Real-Time Rendering in Games | SIGGRAPH 课程 |
| 地面真值环境光遮蔽（GTAO） | Jorge Jimenez, Xianchun Wu, Angelo Pesce & Adrian Jarabo, *Practical Real-Time Strategies for Accurate Indirect Occlusion*, ACM SIGGRAPH 2016 Course（含三次 `AOMultiBounce` 近似） | SIGGRAPH 课程 |
| HZB 屏幕空间反射（SSR） | Morgan McGuire & Michael Mara, *Efficient GPU Screen-Space Ray Tracing*, JCGT 3(4), 73–85, 2014；投影空间追踪适配自 [Three.js](https://github.com/mrdoob/three.js)（MIT） | 学术论文 / MIT |
| 加权混合顺序无关透明（OIT） | Morgan McGuire & Louis Bavoil, *Weighted Blended Order-Independent Transparency*, JCGT 2(2), 122–141, 2013（公式 9 深度权重） | 学术论文 |
| 镜头后处理 | 暗角、胶片颗粒与光学耀斑参考 [Three.js](https://github.com/mrdoob/three.js)（`VignetteShader`、`FilmShader`、`Lensflare`，MIT） | MIT 协议 |

---

<a id="temporal-aa"></a>
### 2.8 时域超分与抗锯齿

**负责包：** [后处理与抗锯齿特性文档](packages/render/features/post-processing.md) · [Render](packages/render/README.md) · [RenderKernel](packages/render-kernel/README.md) · [Shader](packages/shader/README.md)

**核心实现机制：**
- **`TemporalUpscaler` 与 `TAA` / `TAAU`：** Halton 亚像素相机抖动、统一速度预通道与最近遮挡体速度膨胀、YCoCg 邻域方差裁剪、Catmull-Rom / Lanczos 历史重采样、输入空间着色/闪烁/摩尔纹历史分析、反应性掩码与解遮挡拒绝、超分场景自动纹理 Mip 偏移补偿，以及自适应动态分辨率缩放（DRS）。
- **空间与硬件抗锯齿：** 3 遍 SMAA v2.8（边缘检测、混合权重、邻域混合）提供无拖影静态锐度；单遍后色调映射 FXAA；前向视图支持 4× 硬件 MSAA 及 MSAA+FXAA 组合。

| 技术主题 | 公开参考资料 | 类型 / 协议 |
|:--|:--|:--|
| 时域抗锯齿与超采样 | Brian Karis, *High-Quality Temporal Supersampling*, ACM SIGGRAPH 2014 Course: Advances in Real-Time Rendering in Games | SIGGRAPH 课程 |
| 方差裁剪与时域超分 | Marco Salvi, *Temporal Super-Sampling*, GDC 2016（YCoCg 色彩空间矩/方差裁剪） | GDC 演讲 |
| 历史重采样与亚像素序列 | Edwin Catmull & Raphael Rom, *A Class of Local Interpolating Splines*, 1974（Catmull-Rom 5 点双三次重采样）；Claude E. Duchon, *Lanczos Filtering in One and Two Dimensions*, Journal of Applied Meteorology, 1979；J. H. Halton, *On the Efficiency of Certain Quasi-Random Sequences of Points*, Numerische Mathematik, 1960 | 学术论文 |
| SMAA v2.8 | Jorge Jimenez, Jose I. Echevarria, Tiago Sousa & Diego Gutierrez, *SMAA: Enhanced Subpixel Morphological Antialiasing*, Computer Graphics Forum (Eurographics 2012), 31(2), 355–364；[iryoku/smaa](https://github.com/iryoku/smaa)（BSD-2-Clause；完整声明保留于 [NOTICE](NOTICE)） | 学术论文 / BSD-2-Clause |
| FXAA | Timothy Lottes, *FXAA*, NVIDIA White Paper, 2009 / FXAA 3.11, 2011；WGSL 边缘搜索适配参考 [Three.js](https://github.com/mrdoob/three.js)（MIT） | 白皮书 / MIT |

---

<a id="water-fluid"></a>
### 2.9 单层水体、频谱海洋 FFT、浅水流体与浮力

**负责包：** [Water](packages/water/README.md)

**核心实现机制：**
- **单层水体（Single-Layer Water, SLW）光学：** Beer-Lambert 指数吸收与双路径透射率、Henyey-Greenstein / Schlick 相位单次散射、边界保护双边不透明深度折射、水下仰视全内反射光学、带 Toksvig/LEADR 粗糙度守恒的 C1 远近叠加细节法线、岸线/波峰/流体模拟泡沫，以及 SSBO 驱动的 3D OBB 排空体（Exclusion Volumes）。
- **海浪合成：** 深水 Gerstner 摆线波（配合大世界坐标模瓦片分块保证 `f32` 相位稳定），以及基于方向性 Phillips / JONSWAP 风浪谱的 GPU 基-2 Stockham FFT 频谱海洋合成。
- **守恒浅水流体模拟：** 二维交错 Marker-and-Cell（MAC）浅水方程（SWE）求解器，结合半拉格朗日单调双三次平流、迎风 Manning 摩擦、通量限制守恒水深积分、刚体 SDF 碰撞体排液扰动及烘焙河流流场图。
- **浮力与样条/四叉树水体几何：** 阿基米德球冠排水体积浮筒浮力求解器（含最小方差拉格朗日乘子支撑权重分配与线性/二次水动力阻力）；Fritsch-Carlson 单调分段三次 Hermite 样条、Shoemake SQUAD 四元数标架与 5 点 Gauss-Legendre 弧长参数化；约束 Delaunay 三角剖分（CDT）与 Clipper2 多边形布尔运算，以及带相机距离连续顶点渐变（Morphing）的 CPU 四叉树水面网格。

| 技术主题 | 公开参考资料 | 类型 / 协议 |
|:--|:--|:--|
| Gerstner 摆线海浪 | Alain Fournier & William T. Reeves, *A Simple Model of Ocean Waves*, ACM SIGGRAPH 1986, 75–84 | 学术论文 |
| 频谱海洋 FFT 与海浪谱 | Jerry Tessendorf, *Simulating Ocean Water*, ACM SIGGRAPH 2001 / 2004 Course Notes（Phillips 方向谱与 Stockham/Cooley-Tukey FFT）；K. Hasselmann 等, *Measurements of Wind-Wave Growth and Swell Decay during the Joint North Sea Wave Project (JONSWAP)*, Deutsche Hydrographische Zeitschrift, A12, 1973 | SIGGRAPH 课程 / 海洋学论文 |
| 浅水流体模拟（SWE / MAC） | Francis H. Harlow & J. Eddie Welch, *Numerical Calculation of Time-Dependent Viscous Incompressible Flow of Fluid with Free Surface (MAC)*, Physics of Fluids 8(12), 1965；Jos Stam, *Stable Fluids*, ACM SIGGRAPH 1999；Nuttapong Chentanez & Matthias Müller, *Real-Time Simulation of Large Bodies of Water with Small Scale Details*, Eurographics/ACM SIGGRAPH SCA 2010 | 学术论文 |
| 参与介质水体光学与水池示例 | Beer-Lambert 透射定律；L. G. Henyey & J. L. Greenstein（1941）/ C. Schlick 相位函数；水池示例着色器参考 [evanw/webgl-water](https://github.com/evanw/webgl-water)（MIT） | 物理定律 / MIT |
| 单调样条、标架与多边形网格化 | Frederick N. Fritsch & Ralph E. Carlson, *Monotone Piecewise Cubic Interpolation*, SIAM Journal on Numerical Analysis 17(2), 238–246, 1980；Ken Shoemake, *Animating Rotation with Quaternion Curves*（SIGGRAPH 1985 / 1987 SQUAD）；[AngusJohnson/Clipper2](https://github.com/AngusJohnson/Clipper2)（BSL-1.0） | 学术论文 / BSL-1.0 |
| 静水浮筒浮力求解 | 国际单位制（SI）下的第一性原理阿基米德球冠排水体积积分、拉格朗日乘子最小方差支撑权重与二次流体阻力推导 | 第一性原理物理 |

---

<a id="simulation-modeling"></a>
### 2.10 GPU VFX、地形、物理、导航、动画与程序化建模

**负责包：** [VFX](packages/vfx/README.md) · [VFX Compiler](packages/vfx-compiler/README.md) · [Terrain](packages/terrain/README.md) · [Physics](packages/physics/README.md) · [Rapier 3D](packages/physics-rapier3d/README.md) · [Geometry](packages/geometry/README.md) · [NavMesh 特性文档](packages/geometry/features/navigation-navmesh.md) · [Animation](packages/animation/README.md) · [Modeling](packages/modeling/README.md) · [Modeling Kernel](packages/modeling-kernel/README.md)

**核心实现机制：**
- **GPU VFX：** 基于计算着色器 `vfx_spawn` / `vfx_update` 的粒子模拟与间接绘制，支持公告板、实例化网格、丝带（Ribbon）、拖尾（Trail）与光束（Beam）、声明式力场（`VfxForceField`）、场景 SDF 碰撞及水面网格发射。
- **地形系统：** 有限 XZ 高度场地形，支持基于屏幕尺寸的连续分区 LOD、$2^k - 1$ 顶点渐变（Morphing）与粗邻边无缝缝合、多图层 PBR 权重/高度/材质 ID 混合、陡坡三平面（Triplanar）投影与宏观去平铺、GPU 烘焙图层纹理数组，以及同步的 Rapier 静态高度场碰撞。
- **物理系统：** 基于 Dimforge Rapier 3D 与 Parry（WASM SIMD 与原生后端）的刚体动力学、关节约束、连续射线/形状查询、派生网格/凸包/高度场/体素碰撞体，以及 `moveAndSlide` 运动学角色控制器。
- **导航系统：** 构建期基于 Recast 体素高度场的 NavMesh 烘焙（`@forgeax/engine/import/navigation-bake`）与运行时凸多边形 A\* / 漏斗算法走廊寻路（`project`、`ground`、`findPath`）。个体转向与局部群体避障由消费走廊路径点的游戏逻辑自主掌控。
- **动画与蒙皮：** 线性混合蒙皮（LBS）、刚性单骨骼矩阵顶点压缩、共享 16 浮点调色板槽位的双四元数蒙皮（DQS）、混合空间、分层遮罩、变形目标（Morph Targets）、解析双骨骼与带关节限位的迭代链式/CCD 逆运动学（IK）、曲线驱动 Spline IK、次级弹簧骨骼动力学，以及基于 BLAKE3 UUIDv8 的目标绑定。
- **程序化建模：** Rust/WASM 流形半边结构（Half-Edge B-Rep）N 边形可编辑网格内核，提供无状态组合式 `Solid` CSG 布尔运算、倒角/圆角/抽壳/扫掠/放样、Catmull-Clark 细分曲面、NURBS 曲线与曲面、二维几何约束草图求解、约束 Delaunay 三角剖分（CDT）、UV 投影/展开/打包、高模到低模 CPU/GPU 贴图烘焙以及确定性 FXEM 序列化。

| 技术主题 | 公开参考资料 | 类型 / 协议 |
|:--|:--|:--|
| GPU 计算粒子与丝带模拟 | Gareth Thomas, *Compute-Based GPU Particle Systems*, GDC 2014（AMD）；间接绘制粒子压缩、丝带/拖尾条带生成与向量场平流 | GDC 演讲 |
| 连续渐变高度场地形 LOD | Filip Strugar, *Continuous Distance-Dependent Level of Detail for Rendering Heightmaps (CDLOD)*, JGT, 14(4), 57–74, 2009（连续顶点渐变与邻边缝合思想应用于 ForgeAX 有界地形分区） | 学术论文 |
| 刚体与角色物理 | [Dimforge Rapier 与 Parry](https://github.com/dimforge/rapier)（[parry](https://github.com/dimforge/parry)，Apache-2.0）——冲量刚体求解器、BVH 粗筛、GJK/EPA 精检与扫掠角色查询 | Apache-2.0 |
| 导航网格烘焙与走廊寻路 | Mikko Mononen, [Recast & Detour](https://github.com/recastnavigation/recastnavigation)（Zlib；通过 `@recast-navigation` 集成构建期体素 NavMesh 烘焙）；Peter E. Hart, Nils J. Nilsson & Bertram Raphael, *A Formal Basis for the Heuristic Determination of Minimum Cost Paths (A\*)*, IEEE Trans. SSC, 1968；D. T. Lee & F. P. Preparata（1984 漏斗算法）。*（如需在走廊路径之上实现游戏侧群体避障，可参考 Jur van den Berg 等, Reciprocal n-Body Collision Avoidance / ORCA, ISRR 2011。）* | Zlib / 学术论文 |
| 骨骼蒙皮与逆运动学 | Ladislav Kavan, Steven Collins, Jiří Žára & Carol O'Sullivan, *Skinning with Dual Quaternions*, ACM I3D 2007 & ACM TOG 27(4), 2008；Li-Chun Tommy Wang & Chih-Cheng Chen, *A Combined Optimization Method for Solving the Inverse Kinematics Problems of Mechanical Manipulators (CCD)*, IEEE Trans. Robotics and Automation 7(4), 1991；Andreas Aristidou & Joan Lasenby, *FABRIK: A Fast, Iterative Solver for the Inverse Kinematics Problem*, Graphical Models 73(5), 2011 | 学术论文 |
| 半边 B-Rep、细分、NURBS 与 CDT | Lutz Kettner, *Using Generic Programming for Designing a Data Structure for Polyhedral Surfaces*, Computational Geometry 13(1), 65–90, 1999；Edwin Catmull & James Clark, *Recursively Generated B-Spline Surfaces on Arbitrary Topological Meshes*, CAD 10(6), 1978；Les Piegl & Wayne Tiller, *The NURBS Book*（第 2 版）, Springer, 1997；L. Paul Chew, *Constrained Delaunay Triangulations*, Algorithmica 4, 1989；Jonathan Richard Shewchuk, *Triangle: Engineering a 2D Quality Mesh Generator and Delaunay Triangulator*, WACG 1996 | 学术论文 / 专著 |

---

<a id="ui-assets-xr"></a>
### 2.11 UI、3D 文本、音频、资产格式、压缩编解码与跨平台 / XR

**负责包：** [UI](packages/ui/README.md) · [Blitz UI](packages/ui-blitz/README.md) · [Font](packages/font/README.md) · [Audio](packages/audio/README.md) · [glTF](packages/gltf/README.md) · [FBX](packages/fbx/README.md) · [Mesh I/O](packages/mesh-io/README.md) · [Image](packages/image/README.md) · [Codec](packages/codec/README.md) · [Pack](packages/pack/README.md) · [Input](packages/input/README.md) · [XR](packages/xr/README.md) · [微信小游戏](packages/platform-wechat/README.md) · [Native Runtime](packages/native-runtime/README.md)

**核心实现机制：**
- **可移植 HTML/CSS UI 与 GPU 二维矢量渲染：** 一套 HTML/CSS/TypeScript UI 创作子集，在浏览器运行原生 Shadow DOM，在微信小游戏与原生桌面/移动/XR 宿主上运行无头 WASM/原生 Blitz（`Stylo` CSS 级联、`Taffy` Flexbox/Grid 布局、`Parley` 文本排版与 `Vello` GPU 稀疏条带矢量光栅化）。
- **3D 文本与标牌：** 构建期 `.ttf` 转多通道有符号距离场（MSDF）字形图集与运行时 `fwidth` 三通道中值抗锯齿（`GlyphText`），以及 Worker 安全的 `OffscreenCanvas` PBR 标牌纹理路径。
- **空间音频：** 领域无关的 ECS 音频意图队列与确定性 `SoundCue` 声道池，配合宿主侧 W3C Web Audio 播放、等功率三维声像定位、方向音锥、无环总线/发送混音图与 PCM16 RIFF/WAV 流式播放。
- **资产格式、编解码与输入：** Khronos glTF 2.0 / GLB（含 `KHR_*` 材质扩展）、`ufbx` WASM FBX 导入器、OBJ/STL/SVG 网格交换、PNG/JPEG/WebP/HDR/EXR/TIFF/KTX2 解码、Basis Universal GPU 纹理转码与编码、Google Draco 几何压缩、Zstandard 二进制超压缩、`SDL_GameControllerDB` 手柄映射表，以及基于稳定 GUID 的 `ScriptablePack` 构建管线。
- **图形接口、跨平台宿主与 XR：** 基于统一 Rust `wgpu` 实现 W3C WebGPU / WGSL，覆盖浏览器 WebGPU、WebGL2 兜底、微信小游戏与原生桌面/移动端（Metal / DX12 / Vulkan / GLES）；厂商无关的 OpenXR 1.1 全空间 ECS 核心，支持单遍多视图立体渲染（Single-Pass Multiview）、Reverse-Z 深度层、Quad UI 空间层与 Actions/Hands 输入。

| 技术主题 | 公开参考资料 | 类型 / 协议 |
|:--|:--|:--|
| 无头 HTML/CSS UI 与 GPU 矢量渲染 | [DioxusLabs/blitz](https://github.com/DioxusLabs/blitz)（Apache-2.0 OR MIT）、[DioxusLabs/anyrender](https://github.com/DioxusLabs/anyrender)（Apache-2.0 OR MIT）、[DioxusLabs/taffy](https://github.com/DioxusLabs/taffy)（MIT OR Apache-2.0）、[linebender/parley](https://github.com/linebender/parley)（Apache-2.0 OR MIT）、[linebender/vello](https://github.com/linebender/vello)（Apache-2.0 OR MIT），以及 [servo/stylo](https://github.com/servo/stylo)（MPL-2.0；源码获取见 [NOTICE](NOTICE)） | 宽松开源 / MPL-2.0 |
| 多通道有符号距离场字体（MSDF） | Viktor Chlumský, *Shape Decomposition for Multi-Channel Distance Fields*, Master's Thesis, Czech Technical University in Prague, 2015 | 硕士学位论文 |
| 空间 Web 音频 | [W3C Web Audio API 规范](https://www.w3.org/TR/webaudio/) | 开放规范 |
| 3D 资产与图像容器格式 | [Khronos glTF 2.0 规范](https://registry.khronos.org/glTF/specs/2.0/glTF-2.0.html)；[Khronos KTX 2.0 规范](https://registry.khronos.org/KTX/specs/2.0/ktxspec.v2.html)；[ufbx](https://github.com/ufbx/ufbx)（MIT OR Unlicense）；[TinyEXR](https://github.com/syoyo/tinyexr) / OpenEXR（BSD-3-Clause）；[UTIF.js](https://github.com/photopea/UTIF.js)（MIT） | 开放规范 / 宽松开源 |
| 几何、纹理与二进制压缩 | [BinomialLLC/basis_universal](https://github.com/BinomialLLC/basis_universal)（Apache-2.0）；[google/draco](https://github.com/google/draco)（Apache-2.0）；[zeux/meshoptimizer](https://github.com/zeux/meshoptimizer)（MIT）；[facebook/zstd](https://github.com/facebook/zstd)（选用 BSD-3-Clause）；[101arrowz/fflate](https://github.com/101arrowz/fflate)（MIT） | 宽松开源 |
| 手柄映射与字体 | [mdqinc/SDL_GameControllerDB](https://github.com/mdqinc/SDL_GameControllerDB)（Zlib）；[notofonts/noto-cjk](https://github.com/notofonts/noto-cjk) Noto Sans SC（OFL-1.1） | Zlib / OFL-1.1 |
| 图形与 XR 平台标准 | [W3C WebGPU 规范](https://www.w3.org/TR/webgpu/)；[W3C WGSL 规范](https://www.w3.org/TR/WGSL/)；[Khronos OpenXR 1.1 规范](https://registry.khronos.org/OpenXR/specs/1.1/html/xrspec.html)；[gfx-rs/wgpu](https://github.com/gfx-rs/wgpu)（Apache-2.0 OR MIT） | 开放规范 / Apache-2.0 OR MIT |

---

<a id="attribution-summary"></a>
## 3. 开源署名与许可协议边界

ForgeAX Engine 采用 [Apache-2.0](LICENSE) 许可协议发布。第三方版权声明、适配算法的文件范围、上游项目地址以及所链接 CSS/样式组件对应的 MPL-2.0 源码获取方式维护于 [NOTICE](NOTICE)，上游协议原文归档于 [THIRD_PARTY_LICENSES](THIRD_PARTY_LICENSES/README.md)。

- **宽松协议开源组件**（MIT、Apache-2.0、BSD-2-Clause / BSD-3-Clause、Zlib、BSL-1.0、OFL-1.1）的署名与许可文本维护于 [NOTICE](NOTICE) 与 [THIRD_PARTY_LICENSES](THIRD_PARTY_LICENSES/README.md)。
- **MPL-2.0 覆盖组件**（原生/WASM Blitz UI 构建所链接的 Servo `stylo` 及配套 CSS 解析 Crate，以及作为构建期开发服务器传递依赖的 `lightningcss`）继续适用 MPL-2.0，并在 [NOTICE](NOTICE) 中提供固定版本的公开源码链接；独立的 ForgeAX Engine 源码文件保持 Apache-2.0 许可。
- **仓库治理规范：** 源码署名、第三方许可元数据与贡献约定记录于 [AGENTS.zh-CN.md](AGENTS.zh-CN.md) 与 [NOTICE](NOTICE)。
- **知识产权与署名联系：** 本免费开源引擎由 AI Agent 在人类引导下大规模开发，整体代码未经人类逐行完全把控；如权利人发现任何潜在侵权或署名遗漏问题，欢迎提交 GitHub Issue 或致信 **forgeax@outlook.com**，我们将第一时间核查并积极配合处理。
