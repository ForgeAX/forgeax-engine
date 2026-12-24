# ForgeAX 引擎特性讨论与取舍

[引擎总纲](PRINCIPLES.zh-CN.md) · [UE 5.0–5.9 路线图研究](UNREAL-ROADMAP.zh-CN.md)

路线图收录备选方向。本页只收录逐项讨论过的特性，按首次讨论的顺序追加。每项保留当前判断、理由和仍待验证的问题。新证据改变判断时，在原条目补记日期与原因。采用、实现和实测分别记录。

| 起点 | 已讨论的特性 | 当前判断 | 下一步要回答的问题 |
|:--|:--|:--|:--|
| UE 5.0 · Nanite | [01　Visibility Buffer（可见性缓冲）](#visibility-buffer) | **值得考虑建设**。独立评估，原型范围待定 | 常规资产已有 LOD，材质各用不同 Shader，不依赖 Bindless 时，能否获得整帧净收益？ |

<a id="visibility-buffer"></a>
## 01　Visibility Buffer

2026-12-15 · 高表现、高性能 · [源码基线 7791f0fe23a](https://github.com/ForgeAX/forgeax-engine/tree/7791f0fe23a8040d706d7cef783bc06a79374d3b)

**讨论结论。** 把可见性缓冲从整套 Nanite 中拆出来，作为 ForgeAX 的独立候选。现阶段可以用普通三角网格和各自绑定贴图的材质来研究。完整 Nanite、通用 Bindless、替换默认渲染路径都尚未决定。下文的实验是建议，目前没有 ForgeAX 的性能结论。

### 普通资产已经有 LOD，为什么还要讨论它？

想象一条商业街。店铺、招牌和街灯都有合适的 LOD，模型不复杂。橱窗里的商品各有不同的材质，做了浮雕、磨损和视角相关的变色。镜头掠过街角，几十件商品最后只露出很小一部分。

- **几何问题**是该提交哪些三角形。Nanite 能在同一网格内按局部屏幕误差选取三角形簇，剔除看不见的部分，并按需调入细节。常规资产能从中再获益多少，取决于网格跨度、遮挡、重复实例和驻留压力。已有 LOD 时，先查清整物体选级还浪费了多少工作。[Epic 的 Nanite 技术说明](https://dev.epicgames.com/documentation/en-us/unreal-engine/nanite-technical-details)
- **材质问题**是哪些像素值得执行昂贵的 Shader。Visibility Buffer 先记录可见表面的身份和深度，再为可见像素取回三角形属性并计算材质。这个顺序在普通网格上也成立。[可见性缓冲原始论文](https://www.jcgt.org/published/0002/02/04/)

区分这两个问题后，评估材质路径就可以固定网格和 LOD。还要注意，现有的深度预通道已经能提前排除大量被遮挡的像素。候选方案必须和这个基线比较。

### 几百种不同 Shader，难道每种都要算一次全屏？

**可以按材质分别提交，每次只处理属于它的工作。** 先以单采样、不透明表面为例。每个可见像素用本帧的实例或绘制记录和图元编号找到材质。将能共用同一着色程序和资源绑定的工作归为一组。即使两个对象使用同一份 Shader，它们各自绑定不同贴图时也可能要分组。

| 组织方式 | 为某一组 B 做什么 | 主要代价 |
|:--|:--|:--|
| 全屏绘制与提前深度测试 | 把材质编号编码进单独的深度缓冲。为 B 画全屏矩形，以深度相等测试提前排除其他组 | 每组仍有绘制和深度测试开销。全屏覆盖不代表全屏执行 B 的材质代码 |
| 屏幕分块（Tile Classification） | 标记含 B 的块，只提交这些块，块内再筛选像素 | B 很零碎时，几乎每个块都可能被标记 |
| 像素分组（Shading Binning） | GPU 把属于 B 的屏幕坐标排在一起，绑定 B 的着色器和贴图，按任务量间接派发 | 分类、坐标读写、几何重建，以及很多小组造成的线程空闲和绑定成本 |

**一个能手算的例子。** 32 × 16 的画面共 512 个像素，分为 32 个 4 × 4 的块。B 始终占 32 个像素。

| B 的分布 | 全屏矩形覆盖 | 命中块的覆盖 | 逐像素清单 | B 的有效输出 |
|:--|--:|--:|--:|--:|
| 正好填满两个块 | 512 | 32 | 32 | 32 |
| 每个块只有一个 B 像素 | 512 | 512 | 32 | 32 |

这里数的是候选位置和有效输出。GPU 时间还取决于提前深度测试、辅助线程、内存访问和工作组利用率。需要相邻像素求导的材质在支持的后端上可以按 2 × 2 像素组执行，并用掩码限制写入。

### 从 Visibility Buffer 到 GBuffer，GPU 实际做什么？

[Epic 早期方案](https://advances.realtimerendering.com/s2021/Karis_Nanite_SIGGRAPH_Advances_2021_final.pdf#page=101)采用分块与材质深度测试。下面是 [GDC 2024 的计算着色方案](https://gdcvault.com/play/1034407/Nanite-GPU-Driven)的简化流程。两者属于不同阶段的技术选择。

1. **统计（Count）**　读取可见性结果，按着色组统计任务量。假设 A、B、C 分别有 240、32、240 个像素。
2. **分配（Reserve）**　为各组分配同一坐标数组中的区间，生成间接派发参数。若按 A、B、C 排列，B 使用下标 240 至 271。
3. **写入（Scatter）**　将每个可见像素的原始屏幕坐标写入所属区间。简单逐像素模式下，三组共用 512 个坐标位置。
4. **着色（DispatchIndirect）**　绑定各组的管线和资源，由 GPU 决定工作组数。B 的线程按坐标取回可见三角形，重建透视正确的属性和纹理采样梯度，执行 B 的材质逻辑，把结果写回原像素。仍可沿用现有的 GBuffer 和延迟光照。

**Bindless 可以让同一 Shader 动态选择贴图，减少因资源绑定不同而分开的组。** 它无法自动合并行为不同的 Shader。没有 Bindless 时，可以将几何数据放在按偏移寻址的共享缓冲中，每组分别绑定贴图。GPU 生成任务量可以避免 CPU 读回计数，管线切换和每组命令仍要计入成本。

### ForgeAX 已经做到哪一步？

| 现有实现 | 对评估的影响 |
|:--|:--|
| [标准渲染配置](packages/render-kernel/src/host-bridge/contracts/standard-profile.ts)与 [GBuffer 写入](packages/shader/src/material/standard-raster-surface.wgsl) | 标准默认配置采用 Forward 并开启深度预通道。Deferred 的可选 `visibleSurface` 随材质结果额外输出身份信息。候选路径要让身份信息先产生，再由它驱动材质计算 |
| [可见表面记录](packages/render-kernel/src/host-bridge/contracts/visible-surface.ts)与[适用范围](packages/render/README.md#visible-surface-observation) | 已有本帧对象与图元的对应关系。尚需验证选中的 LOD、实例代次、顶点与索引范围在着色结束前都指向同一份几何 |
| [GPU 视锥与遮挡剔除](packages/shader/src/gpu-driven-occlusion-cull.wgsl)与[普通网格选级](packages/render-kernel/src/host-bridge/lod-tracker.ts) | GPU 已有剔除实现。当前普通网格的这条路径仍在 TypeScript 中逐实例选 LOD。[旧 GPU 选级](https://github.com/ForgeAX/forgeax-engine/blob/5dbd8bdcb5a0baf7e7766e3e935015a8edd0ae6a/packages/render/src/gpu-driven/lod-projection.wgsl.ts#L108)随[旧渲染器退役](https://github.com/ForgeAX/forgeax-engine/commit/9f09ae2490bd2ae11cdfbb34e0d54554e8beae28)移除。保持两边选级一致，避免混入几何变化的收益 |
| [原生硬件光追的设备能力选择](packages/render-kernel/rust/crates/kernel-wgpu/src/executor_rt.rs) | 已有条件启用纹理绑定数组的实现。浏览器原型应能在没有这项能力时独立运行 |

### 怎样判定值得投入？

**建议的最小原型。** 浏览器 WebGPU，先用普通不透明刚性网格、实例和已有 LOD 链。保留项目自写材质，至少覆盖两个不同 Shader 以及同一 Shader 绑定多套纹理。先验证按组着色能写回现有 GBuffer。透明混合、遮罩裁剪、蒙皮和自定义顶点变形暂不纳入首轮。原型不得要求项目长期维护两份材质。

| 对照 | 必须看清的结果 |
|:--|:--|
| 同一路线比较默认 Forward 加深度预通道、现有 Deferred、候选路径 | 固定分辨率、光照、可见几何和材质输出。单列可见性、分组、属性重建、着色与光照耗时，再比较完成帧间隔的中位数、P95、P99、CPU 提交时间和峰值内存 |
| 固定可见像素数，分别改变材质分布、着色复杂度和着色组数 | 集中与碎片化两端都测。记录非空组数、每组任务数和小派发开销，查清哪些场景受益、哪些退化 |
| 相机移动、切换 LOD、更换贴图、复用实例编号 | 检查轮廓、UV 接缝、纹理层级、法线和运动稳定性。关闭实验后应回到原有渲染路径，无额外常驻资源或逐帧工作 |

**下一次决策看整帧。** 若真实目标设备在同等画质下持续受益，并且项目更换材质仍然自由，再讨论扩大覆盖。若收益只出现在少数重材质场景，可保留为可选路径。若分组与重建吃掉节省的时间，或必须限制项目着色器才能成立，就停止扩张。
