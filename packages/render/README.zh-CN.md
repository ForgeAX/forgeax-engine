# `@forgeax/engine-render`

[English](README.md) · **简体中文**

ForgeAX 线性 HDR WebGPU/WebGL2 渲染管线的 ECS 渲染组件、`Materials` 材质工厂、`ActiveCamera` 机位路由、`RenderFeature` 扩展点与 `KernelRenderHost` 编排入口。

## 特性文档索引

所有渲染特性均在 [schemas/engine-features.json](../../schemas/engine-features.json) 注册并按单特性独立维护：

- [Standard Render Pipeline & Cameras](features/standard-pipeline.md)（`rendering.pipeline`）
- [簇选级与几何流送](features/cluster-lod.md)（`rendering.cluster-lod`）
- [Direct Lights & Cascaded Shadows](features/cascaded-shadows.md)（`rendering.lighting.shadows`）
- [Physical Atmosphere & Skylight IBL](features/atmosphere-sky.md)（`rendering.lighting.atmosphere`）
- [Volumetric Clouds](features/volumetric-clouds.md)（`rendering.render.lighting.volumetric-clouds`）涵盖 Volume 材质、`VolumetricCloudLayer`、`VolumetricCloudRendering` 和逐视图诊断。
- [Height Fog & Volumetric Fog](features/fog-and-volumetric-fog.md)（`rendering.lighting.fog`）
- [Planar Reflections](features/planar-reflection.md)（`rendering.reflections.planar`）
- [Screen-Space Reflections (SSR)](features/screen-space-reflection.md)（`rendering.reflections.ssr`）
- [Reflection Probes & Cube Cameras](features/reflection-probes.md)（`rendering.reflections.probes`）
- [PBR Materials & Surface Extensions](features/pbr-materials.md)（`rendering.materials`）
- [Post-Processing, AA & Tone Mapping](features/post-processing.md)（`rendering.post-processing`）

包级契约与外部锚点索引见英文 [README.md](README.md)；工作流与排查指南见 [Render Pipeline Skill](features/standard-pipeline.md) 与 [Material Skill](features/pbr-materials.md)。

## 预热隐藏网格的绘制管线

加载时可为隐藏的网格开启 `MeshRenderer.preparePipelines`，请求[预热前向表面管线](features/standard-pipeline.md#preparing-hidden-meshes)。支持该能力的内核会按实际网格和材质的各个绘制通道准备管线，无需为网格创建可见行。预热后请关闭该标志。

## 实例预深度

单相机 Deferred 可在 `KernelRenderHost.renderWorld` 启用 `cullInstanceDepth: true`，按当前视锥压紧深度和速度矩阵。实验选项 `occludeStaticInstanceDepth: true` 默认关闭，还需当前视图正在运行 `clusterLod.twoPassOcclusion`。静态不透明流按历史深度分组，延后成员在速度通道前用本帧早深度复测。运动、历史不可用、材质不支持、单流视锥内超过 4096 行或超出 4 MiB 临时预算时保留普通路径。测量应包括两阶段深度和簇恢复开销。

## 骨架上的刚性部件

一个网格可以包含由不同关节驱动的多个刚性部件。使用线性蒙皮，将每个顶点的第一槽权重设为 1，其他三槽设为 0，Uniform 前向绘制就能按条件自动选择单矩阵顶点程序。多权重和双四元数绑定继续使用通用程序，包括临时回落到矩阵的双四元数姿态。游戏无需增加材质开关或设备配置。对满足条件的 Uniform 三角网格，渲染器只存四个单字节关节索引，使用固定权重，每顶点节省 28 字节。资产、表面属性和动画保持不变。

## Uniform 绘制的变换更新

刚体网格只有一条仍有效的绘制记录时，桥接层可以沿用场景已有的变换批次，只提交矩阵。提交前先合成父节点变换和相机原点偏移。绕序翻转、记录缺失或退役、多行、实例化、蒙皮、形变和 LOD 选择仍走完整的绘制记录准备流程。同一帧稍后发生材质覆盖时，以重建后的记录为准。使用场景绑定的管线仍通过原有数据块传播变换。桥接层持有批次，按移动行数峰值扩容，销毁时释放。

## 运动矢量历史

刚体、实例变换、蒙皮关节、自定义速度材质与运动矢量相机在每次准备时只读最近一次成功提交的状态。渲染器在单帧或最外层批次收到 `ready` 回执时统一推进本次编码使用的历史；提交失败、`pending-pipelines` 或批次取消时丢弃暂存状态，重试继续沿用原来的上一帧历史。绘制列表中的模型矩阵只借用到下次收集，需要长期保留时请复制。

## 体积雾的聚光阴影

当介质通过 `VolumetricFog.light` 或配对字段 `spotLight` 指定聚光灯时，同时开启该灯的 `castShadow` 和 `castVolumetricShadow` 即可复用表面阴影。后者默认关闭，不额外申请阴影图。当视图没有为该灯分配可用层时，该聚光灯按无遮挡处理。配对的点光源独立计算。自动收集的局部光源不走这条显式关联路径。

## 移动端默认配置

App 和 Runtime 通过内部入口 `render/internal/host-data` 共用[硬件选择规则](src/device/mobile-device-policy.ts)。Android 的图形后端选择和画质推荐共用 GPU 架构信息。代码里指定的画质优先。机型和实测帧率不参与默认分档。

## 投影贴花

支持预投射的 Standard Forward 视图中，`ProjectedDecal` 使用深度预通道。普通网格和 Cluster LOD 的内置不透明 PBR 材质在直接光照前采样贴花的颜色、法线和粗糙度。启用独立 Forward GBuffer 时，内置接收材质复用同一图集，让间接光照使用投影后的材质。自定义 GBuffer 写入器保留自己的材质响应。开启硬件光追方向阴影时，原有追踪和滤波结果写入 2×2 屏幕图集的可见性通道。单独投射无需深度金字塔。关闭最后一个贴花后不再自动请求图集，其他屏幕效果仍可申请自己的资源。按场景内部分辨率计算图集预算，宽高翻倍后都须符合设备纹理尺寸上限。3840×2160 内部视图对应 7680×4320 图集，RGBA16F 图集加三路投射通道在资源复用前合计每个内部像素 48 字节。关闭前向深度预通道时保留 HDR 贴花通道。延迟渲染沿用自身的 GBuffer 路径。

## Standard 材质共享

内置 `Materials.standard()` 每次校验输入并生成一份独立的扁平材质资产。在同一模块内，声明和静态开关相同的实例共享只读参数表和材质层配置。两个只用 Base Color 的实例可以分别绑定不同的贴图和粗糙度。换图沿用原定义，增加法线贴图会选择另一份定义。蒙皮和透射按需选择绘制工序。显式队列和光栅化设置只影响当前实例，仍复用程序声明。自定义 Surface 保持自己的声明方式。详见[共享 Standard 材质定义](README.md#shared-standard-definitions)。
