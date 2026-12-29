# 从 Unreal Engine 5.0 到 5.9，ForgeAX 值得做什么

2026 年 12 月 15 日 · 依据[引擎总纲](PRINCIPLES.zh-CN.md) · 核对 [ForgeAX 源码 3ee9a47046f](https://github.com/ForgeAX/forgeax-engine/tree/3ee9a47046f8e9916f00a330dfc2770b1445e0fa) · 立项建议

[逐项讨论与取舍](FEATURE-REVIEW.zh-CN.md) · [特性清单](#features) · [首批四项](#priorities) · [后续八项](#next) · [间接光实验](#gi) · [逐版对照](#versions) · [5.9 全表](#five-nine) · [跨版本观察](#patterns) · [已有与暂缓](#skip) · [统计口径](#data)

**我建议 ForgeAX 实现 12 项具体特性，另做 1 项技术实验。** 如果只能先做一项，我选 **GPU 草地与地表散布**。项目给出一张密度图、一种网格和分布规则，就能在大面积地形上长出贴合地表的草、碎石或花。AI 能写出漂亮的分布函数。要保证地形切换细节层级时草根不悬空、草影不脱节、整块卸载后不留下旧实例，需要直接用到渲染器掌握的那一帧数据。

<a id="features"></a>
## ForgeAX 特性清单

下表保留初次筛选的建议，后续逐项判断见[引擎特性讨论与取舍](FEATURE-REVIEW.zh-CN.md)。建议并行验证前四项。01 和 02 可以直接看出画面差异，03 关注首次遇到新内容时的等待，04 让团队知道画质升级究竟占了多少资源。验收结果待实测。

| 顺序 | UE 的具体特性与版本 | ForgeAX 要交付什么 | 从哪里动手 |
|:--|:--|:--|:--|
| **01 · 首批** | [5.6 GPU Grass and Micro-Scattering](https://portal.productboard.com/epicgames/1-unreal-engine-public-roadmap/c/1232-gpu-grass-and-micro-scattering) | [GPU 草地与地表散布](#grass) · 地形图层长出成片草木、碎石，改一小片只更新那一片 | Terrain、Render |
| **02 · 首批** | [5.8 Fog Screen Space Scattering](https://portal.productboard.com/epicgames/1-unreal-engine-public-roadmap/c/2400-fsss-fog-screen-space-scattering-experimental-) | [雾的屏幕空间散射](#fog) · 远处灯牌在浓雾里晕开，近处栏杆轮廓仍清楚 | Render Kernel |
| **03 · 首批** | [5.1–5.4 PSO Precaching](https://portal.productboard.com/epicgames/1-unreal-engine-public-roadmap/c/1433-programmatic-pso-precaching) | [按关卡预热渲染管线](#pso) · 进街区前准备实用组合，首次绘制能查到哪条漏了或晚了 | Render Kernel、App |
| **04 · 首批** | [5.2 Render Resource Viewer](https://portal.productboard.com/epicgames/1-unreal-engine-public-roadmap/c/995-render-resource-viewer-experimental-) 与 [5.9 Memory Snapshot Actor Attribution](https://dev.epicgames.com/documentation/en-us/unreal-engine/unreal-engine-5-9-release-notes) | [GPU 资源查看器](#memory) · 点一张贴图，查占用、全部已知引用者和仍未释放的原因 | Render、DevKit、View |
| 05 | [5.8 MegaLights 的 Light Finder](https://portal.productboard.com/epicgames/1-unreal-engine-public-roadmap/c/2295-megalights) | [局部灯查找与阴影优先级](#lights) · 点选地面找出影响它的灯，指定关键灯优先投影 | Render、RHI Debug |
| 06 | [5.7 Nanite Foliage](https://portal.productboard.com/epicgames/1-unreal-engine-public-roadmap/c/2219-nanite-foliage-skinning-experimental-) 与 [5.9 Dynamic Wind](https://dev.epicgames.com/documentation/en-us/unreal-engine/unreal-engine-5-9-release-notes) | [可交互植被风场](#wind) · 一阵风吹过草、树和飘尘，角色经过时草向两侧伏倒 | Render、VFX |
| 07 | [5.8 PCG Manual Editing](https://portal.productboard.com/epicgames/1-unreal-engine-public-roadmap/c/1230-manual-editing) | [生成结果的局部修改与恢复](#overrides) · 重新生成后保留挪动的树和清空的小路 | Pack、Scene |
| 08 | [5.6–5.8 Fast Geometry Streaming](https://portal.productboard.com/epicgames/1-unreal-engine-public-roadmap/c/2292-fast-geometry-streaming-experimental-) | [静态几何批量流送](#fastgeo) · 成批装卸街区的墙、屋顶和路面，门和拾取物仍独立 | App、Scene、Render |
| 09 | [5.7–5.8 Foot Definition for Retargeting](https://portal.productboard.com/epicgames/1-unreal-engine-public-roadmap/c/2306-foot-definition-for-retargeting) | [脚掌与脚趾接触重定向](#feet) · 同一段走路动画换到长靴、短腿角色，保住落跟和蹬地 | Animation |
| 10 | [5.4–5.8 Chaos Visual Debugger](https://portal.productboard.com/epicgames/1-unreal-engine-public-roadmap/c/1496-chaos-visual-debugger-beta) | [物理逐步回看](#physics) · 从踩空那一帧回看碰撞体、检测轨迹和接触点 | Physics、Rapier3D、View |
| 11 | [5.6–5.8 Preview Platform](https://portal.productboard.com/epicgames/1-unreal-engine-public-roadmap/c/2333-preview-platform) | [真机画质配置预览](#preview) · 在开发机重现手机的分辨率、贴图档位、能力限制和降级 | App、DevKit |
| 12 | [5.9 Doodle](https://dev.epicgames.com/documentation/en-us/unreal-engine/unreal-engine-5-9-release-notes) | [可返回现场的画面批注](#doodle) · 圈出穿帮处，保存帧、视角和对象，改完再对照 | DevKit、View |
| 实验 | [5.8 Lumen Lite](https://portal.productboard.com/epicgames/1-unreal-engine-public-roadmap/c/2296-lumen-lite-beta-) | [无硬件光追设备上的昼夜间接光](#gi) · 先验证两套预烘焙光照之间的连续过渡 | Render Kernel、Pack |

**取舍依据。** 游戏可以自写分布规则、风格化材质、脚步节奏与灯光偏好。引擎承担跨地形、渲染阶段、模拟步、资源版本和设备的正确性。以下用“雨夜港口”描述玩家能看到的结果，方便把几项功能放在同一段玩法里检查。它是建议的验收场景。

<a id="priorities"></a>
## 一、首批四项，交付到什么程度

<a id="grass"></a>
### 01　GPU 草地与地表散布

**作者怎样用。** 在泥地图层上按密度种草，在碎石层铺石子，用遮罩留下小路。项目提供网格、材质、密度或图层权重、种子、可见距离及可选分布函数。把草换成贝壳只需替换这些输入。需要采摘或碰撞的植株继续用普通游戏对象。

**现有与新增。** [Terrain](packages/terrain/README.md) 已能按视图选细节层级（LOD），[提交记录](packages/terrain/src/submitted-surface.ts)能核对实际绘制的地表。[GPU 间接绘制](packages/render-kernel/src/gpu-driven-batch.ts)已有批次和剔除基础。新增按地形小块生成候选点、在 GPU 上筛选并用间接绘制提交实例的路径。点位由稳定的地形坐标和种子决定，高度随本次提交的地形三角形变化。可见距离和相机只影响筛选与密度，不能给整片地重新抽签。

**第一版验收。** 用十万个候选点做对照，镜头跨越地块接缝，走远再返回，局部改高度和密度。既有点位在相同条件下复现，路径内无草，相邻未改块不重建，草根不随 LOD 悬空。颜色、深度和阴影对同一实例使用一致的变形。没有计算着色器时允许项目换用稀疏的预生成实例。对照项目直接生成的实例批次，报告等密度下 CPU 准备时间、上传字节、GPU 时间和峰值显存。禁止逐株建实体或每帧读回全部点位。首版只覆盖地形，任意网格表面散布另议。

<a id="fog"></a>
### 02　雾的屏幕空间散射（FSSS）

**作者怎样用。** 在已有体积雾上调散射强度和扩散范围。雨夜的霓虹灯隔着浓雾形成柔光，镜头走近、雾变薄时光晕收窄。把同样亮的灯放到无雾巷子里，灯牌仍清晰。

**现有与新增。** [体积雾](packages/render-kernel/src/pipeline/features/froxel-volumetric-fog-feature.ts)已有沿视线积分、保边上采样和合成。按 [Epic 的散射效果](https://dev.epicgames.com/documentation/en-us/unreal-engine/exponential-height-fog-in-unreal-engine)补一个可关闭的场景颜色扩散步骤，用雾的透过率和深度约束邻域采样。先在有场景颜色可读的 HDR 路径支持全局雾与局部体积雾。直出路径明确报告不可用。首版不处理云与独立粒子烟雾。

**第一版验收。** 从[现有合成读回测试](packages/render-kernel/src/__tests__/froxel-volumetric-fog.dawn.test.ts)扩展。固定曝光、关闭 Bloom，比较无雾、薄雾、浓雾，测灯牌亮度剖面及近处黑栏杆的边缘污染。移动镜头穿过局部雾边界要连续。关掉散射应回到原图，帧捕获中无额外渲染通道和临时纹理。开启时单列颜色复制、滤波和合成成本。

<a id="pso"></a>
### 03　按关卡预热渲染管线（PSO Precaching）

**作者怎样用。** 运行一次代表性路线，导出该街区在首次绘制前需要的管线清单。下次进入准备半径就按预算开始编译。首次出现冰面时，分别报告主材质、深度和阴影管线是已命中、清单缺失、编译未赶上，还是当前后端无法观测。游戏可给少见的关键效果显式添加一条准备请求。

**现有与新增。** 已有[阴影材质预热](packages/render-kernel/src/host-bridge/custom-surface-sync.ts)、[命令流预热](packages/render-kernel/rust/crates/kernel-wgpu/src/executor_memory.rs)和 [Vulkan 磁盘缓存](packages/render-kernel/rust/crates/kernel-wgpu/src/pipeline_cache.rs)。新增跨运行可重建的清单，以及[街区准备阶段](packages/app/src/streaming/world-streaming.ts)到首次实际使用的统计。用着色器内容、顶点布局、通道、目标格式、采样数和渲染状态核对组合，复用现有管线创建与缓存。清单只存配方，运行时句柄和驱动二进制留在本机。先打通浏览器 WebGPU 的一条完整路线。后端无法在帧间安全编译时，只在显式加载阶段准备。

**第一版验收。** 参照 [UE 的预热统计](https://dev.epicgames.com/documentation/unreal-engine/pso-precaching-for-unreal-engine)，刻意删掉一个阴影组合、推迟一个主材质组合，分别报出漏项与迟到。只改颜色常量不重编，换输出格式或着色器不能误命中。重启浏览器比较无清单、有清单和热缓存，单列下载、解码、上传与编译。首次转镜时最慢一帧的耗时要下降，同时检查首次可操作时间、漏画和内存峰值。若等待只移到启动阶段，保留诊断，停用自动预热。

<a id="memory"></a>
### 04　GPU 资源查看器与共享引用追踪

**作者怎样用。** View 和命令行可按占用排序、筛选纹理或缓冲区、对比两次快照。点一行能看到谁在用它、来自哪个 Pack 输出、哪次提交还没结束。也能从当前对象反查关联资源。首版支持材质贴图和网格顶点、索引缓冲区。

**现有与新增。** [画面与对象引用](packages/devkit/src/evidence-reference.ts)、[资产来源](packages/types/src/asset-evidence.ts)、[分配与最后一次提交的生命周期](packages/render-kernel/src/host-bridge/contracts/texture-residency.ts)各自存在。新增按需快照，按设备上的实际分配及代次去重，连接到资源版本、引用对象和来源。已知分配字节、格式推算值、驱动无法观测的开销分列。只能确认部分引用时标明覆盖范围。View 和 CLI 共读一份结果。

**第一版验收。** 两棵树共用一张只有第 0 级的 2048 × 2048 RGBA8 贴图，第三棵树独用另一张同规格贴图。首张贴图的逻辑大小是 16 MiB，两张合计 32 MiB。删第一棵树时共享贴图仍在，删第二棵后能区分缓存保留、在途使用与已释放。确认释放后快照减少一份，不能声称驱动立即归还同等物理显存。关闭采集后不持续建立全场景反向索引。

<a id="next"></a>
## 二、后续八项，各自可以独立交付

<a id="lights"></a>
### 05　局部灯查找与阴影优先级

**借鉴范围。** 采用 MegaLights 的 Light Finder 交互，沿用 ForgeAX 的分簇光照。点击一个不透明表面，列出该像素所属分簇里的候选灯、通过距离和通道判断的灯、实际得到阴影的灯及原因。项目能指定关键灯。在预算内优先保证它，再按可见影响分配剩余阴影，给相邻帧的切换留出滞后区间。

**改动与验收。** [分簇列表](packages/render-kernel/src/pipeline/cluster-lighting.ts)、[标准管线的阴影槽位](packages/render-kernel/src/pipeline/standard-renderer-passes.ts)和[点光源诊断](packages/render-kernel/src/host-bridge/contracts/camera-and-components.ts)已有各自的事实。让查询读取同一次提交的选择。按聚光灯一面、点光源六面计算开销，遵守各自图集容量。在[阴影压力场景](apps/perf/shadow-stress/README.md)增加超预算的候选灯，打乱创建顺序并在交界处来回走。指定船灯应始终有影，其他灯不能逐帧争抢同一槽位，淘汰只影响投影。候选不等于像素贡献，遇到自定义着色无法判定时保留未知。首版不引入随机选灯和专用降噪。

<a id="wind"></a>
### 06　可交互植被风场

**交付。** 支持一个世界空间的风向与强度、局部阵风、移动推开区域。草、旗帜和飘尘能读到同一时刻的风。作者用自己的变形函数决定弯曲、回弹或完全忽略它。首个场景用 01 的草地，独立树木也可接入。

**改动与验收。** 从[现有粒子力场](packages/vfx/README.md#managed-force-fields)和[自定义表面运动测试](packages/render/src/__tests__/live-surface-v1-motion.dawn.test.ts)出发，让材质和粒子共享采样输入。风吹弯草时，阴影、深度、速度和剔除边界都要随之变化。录一段角色跑过草地、突然停住、切镜再返回的序列。检查脚边推开、恢复方向、画面边缘被误剔除和拖影。上一时刻跟随实际提交，不因跳过一帧而提前推进。无需逐株物理刚体。

<a id="overrides"></a>
### 07　生成结果的局部修改与恢复

**交付。** 让 TypeScript 生成器输出的具名对象可排除、移动、替换材质、撤销单项修改。项目可在邻近的源文件里保存这些改动，生成器重跑时给出已应用、目标丢失和冲突列表。首版限定带稳定键的场景对象，不给每株临时草分配长期身份。

**改动与验收。** [Pack](packages/pack/README.md)已有输出键和实例覆盖，[Scene](packages/scene/README.md#explicit-instance-field-writes)能寻址实例字段。把跨次生成的排除与恢复接到这些来源上。移走挡门的树、删掉路中石头、换掉长椅材质，再改变密度、打乱顺序、保存并重新打开。改动仍归原对象。去掉生成键、重复用键或把树改成不兼容的对象时明确报出冲突，禁止按最近坐标猜测。撤销后取最新生成结果，避免恢复成过期的场景副本。

<a id="fastgeo"></a>
### 08　静态几何批量流送（FastGeo 的第一步）

**交付。** 构建时把同一街区内网格、材质和渲染状态相同的固定摆件自动合为实例批次。只接收能安全合并的静态内容，保留从每个实例到源对象的对应关系。带脚本、独立交互或跨对象依赖的内容走原路径。碰撞按原有规则生效。

**改动与验收。** [街区构建](packages/app/src/streaming/cook/world-cook.ts)已区分游戏对象、静态内容和远景代理，[关卡准备](packages/app/src/levels/candidate-render-source.ts)已经分步处理。新增构建时合批，沿用[现有关卡准备与激活](packages/app/src/levels/candidate-domains.ts)。在[浏览器流送测试](packages/app/__tests__/world-streaming.browser.test.ts)里加入成排货箱、可开的门和带碰撞的码头。高速穿越、反向折返、延迟一个批次后，拾取仍指向正确货箱，门可开，地面有支撑，旧批次不会重现。与现有路径及作者手写实例比较激活耗时、峰值内存、完成帧尾部和剔除范围。

<a id="feet"></a>
### 09　脚掌与脚趾接触重定向

**交付。** 在骨骼映射里允许声明足底平面、脚跟接触点和趾关节。将同一条行走动画迁给脚长、鞋底厚度与腿长不同的模型时，分别保留脚跟着地、全掌支撑、脚尖蹬离。走路状态机、步频和脚步声仍由项目控制。

**改动与验收。** [重定向](packages/animation/src/retarget-core.ts)已有按比例固定脚部，[运行时贴地](packages/animation/src/rig-feet.ts)已有锁脚和骨盆调整。新增足底几何约束，在[离线转换](packages/animation/src/retarget-clip.ts)与实时转移动作时共用，避免再叠一次高度修正。在平地和斜坡上分别对短腿角色与厚底靴角色测支撑期滑移、最大穿地、脚尖离地时刻与骨盆起伏。缺趾骨时必须保持原有脚踝模式可用。

<a id="physics"></a>
### 10　物理逐步回看

**交付。** 在调试时指定角色和时间窗。发生踩空时，能前后单步看当时的碰撞形状、位姿、射线或形状查询、过滤条件、命中与接触法线。每个渲染帧可跳转到它引用的固定模拟步，View 可叠画，命令行可读出同样的记录。

**改动与验收。** 关联[查询](packages/physics/src/scene-query.ts)、[接触快照](packages/physics/src/contact-query.ts)和 [Rapier3D 查询实现](packages/physics-rapier3d/src/native-query-operations.ts)。增加按对象筛选、有字节上限的历史。用同一座冰桥分别制造碰撞晚一个模拟步、查询掩码排除桥面、画面插值滞后三个例子，回看应能分辨。测试一帧零步、一帧多步和实体编号复用。回看只读历史，时间窗以外明确缺失，不要求重新模拟整个游戏。

<a id="preview"></a>
### 11　真机画质配置预览

**交付。** 从手机导出实际生效的画布尺寸、像素比、贴图 mip 档位、资源预算、渲染后端、可用特性与降级理由。开发机加载这份配置后并排预览，列出复现成功、无法模拟和与原机不同的项目。

**改动与验收。** [启动配置](packages/app/src/configuration-core.ts)已有设备事实和画质选择。补齐运行后的实际采用值，与[后端选择报告](packages/app/src/execution/__tests__/render-backend-report.unit.test.ts)对照。用真机上的低分辨率贴图和不支持的渲染特性各做一次验证。桌面预览只能收紧本机能力，不能伪造硬件支持。切回默认后恢复原图。帧率、显存压力、温升和前后台恢复仍在原设备验收。

<a id="doodle"></a>
### 12　可返回现场的画面批注

**交付。** 暂停查看某一帧，圈选、画箭头或写一句话。保存截图、标注、视角、帧号和可解析的来源。把这条引用交给 AI，修完后能回到相同视角并排看前后两张图。与 04 联用时，从同帧已捕获的对象跳到相关资源。

**改动与验收。** [已有引用](packages/devkit/src/evidence-reference.ts)能表达区域、对象和相机，[对比测试](packages/devkit/src/__tests__/evidence-reference.unit.test.ts)已有条件校验。新增保存笔迹与回到现场的操作。更换窗口尺寸和像素比后，标记仍对准原图。对象删掉并复用编号后，只显示历史来源。无法恢复关卡状态时标出差异，避免声称复现。View 不移动或编辑游戏对象。

<a id="gi"></a>
## 三、单独做一个实验，验证浏览器上的昼夜间接光

**值得动手，但先做一个房间。** [UE 5.8 Lumen Lite](https://www.unrealengine.com/news/unreal-engine-5-8-is-now-available)用带探针遮挡的辐照度场降低动态间接光成本。ForgeAX [已有相似的收集模式](packages/render-kernel/src/host-bridge/contracts/standard-profile.ts)，但这条路径依赖原生硬件光追，[没有光线查询能力时会关闭](packages/runtime/src/__tests__/gi-lumen-fallback.dawn.test.ts)。另有[预烘焙探针的采样与合成实现](packages/render-kernel/src/pipeline/features/baked-field-feature.ts)，一次接收一份体积。

**我们试什么。** 让同一静态房间在浏览器 WebGPU 上从正午平滑过渡到傍晚，人物走过窗边时也收到间接光。先准备两份网格布局、探针位置和遮挡几何一致的光照数据，按时间混合解码后的线性辐照度。项目仍控制太阳、直射光和时间曲线。传统 [UE 预计算光照场景](https://dev.epicgames.com/documentation/en-us/unreal-engine/using-precomputed-lighting-scenarios-in-unreal-engine)支持切换光照。双场连续混合是给 ForgeAX 的方案，承诺范围限于固定几何和两种照明之间的过渡。

**决定是否转正。** 对照单场加色调变化、双场混合和独立烘焙的中间时刻，检查墙角明暗、隔墙漏光和动态人物受光，记录下载量、双份驻留峰值、每帧采样成本。端点要与单场一致。第二份迟到时继续显示第一份，布局或几何不符时拒绝混合。若中间时刻只得到整体调色可达到的效果，或目标手机负担不起两份数据，实验到此结束。动态开门后的光传播超出这个方案的能力。

<a id="versions"></a>
## 四、十个版本逐项对照

版本号链接到 Epic 发布公告，数字链接到当期公开路线图。下表选取代表性特性，包含当期新增、改进和成熟度变化。某项在一行出现，并不表示它在这一版首次实现。

| 版本与发布日期 | 路线图卡片 | 当期代表性特性 | ForgeAX 的对应任务 |
|:--|--:|:--|:--|
| [5.0](https://www.unrealengine.com/en-US/blog/unreal-engine-5-is-now-available) · 2022-04-05 | [70](https://portal.productboard.com/epicgames/1-unreal-engine-public-roadmap/tabs/46-unreal-engine-5-0) | Nanite 虚拟几何、Lumen 动态全局光照与反射、虚拟阴影贴图、时域超分辨率（TSR）。世界分区、数据层、分层细节模型（HLOD）、Chaos 物理、全身 IK、MetaSounds 和内存分析 | 从 Nanite 中单独评估 [Visibility Buffer](FEATURE-REVIEW.zh-CN.md#visibility-buffer)。另见[间接光实验](#gi)与[资源引用追踪](#memory)。 |
| [5.1](https://www.unrealengine.com/en-US/blog/unreal-engine-5-1-is-now-available) · 2022-11-15 | [76](https://portal.productboard.com/epicgames/1-unreal-engine-public-roadmap/tabs/80-unreal-engine-5-1) | 改进动态光影、植被与 Nanite。按需编译着色器、自动收集管线状态对象（PSO）、虚拟资产、大世界坐标、动作匹配实验和移动延迟渲染 | 从实际绘制收集组合，生成[关卡预热清单](#pso)。 |
| [5.2](https://www.unrealengine.com/en-US/blog/unreal-engine-5-2-is-now-available) · 2023-05-11 | [45](https://portal.productboard.com/epicgames/1-unreal-engine-public-roadmap/tabs/85-unreal-engine-5-2) | 程序化内容生成（PCG）和 Substrate 材质体系进入实验阶段。增加渲染资源查看器、DX12 管线预缓存改进、Chaos 软组织模拟和原生 Apple Silicon 编辑器 | 做[GPU 资源查看器](#memory)，让每一笔纹理和网格占用能追到内容。 |
| [5.3](https://www.unrealengine.com/en-US/blog/unreal-engine-5-3-is-now-available) · 2023-09-06 | [68](https://portal.productboard.com/epicgames/1-unreal-engine-public-roadmap/tabs/88-unreal-engine-5-3) | 虚拟阴影贴图达到可用于生产的状态。新增或改进 Nanite 地形、稀疏体纹理、正交渲染、PCG 分层生成、刚体与场景查询、多进程资源构建、导入后重导入 | 在现有场景查询上做[逐步回看](#physics)，生成内容加[可恢复的修改](#overrides)。 |
| [5.4](https://www.unrealengine.com/en-US/blog/unreal-engine-5-4-is-now-available) · 2024-04-23 | [142](https://portal.productboard.com/epicgames/1-unreal-engine-public-roadmap/tabs/106-unreal-engine-5-4) | 动作匹配进入生产阶段。TSR 的稳定性、渲染硬件接口（RHI）并行化、着色器构建、可编程 PSO 预缓存、PCG 运行时分层生成、Chaos 可视调试、Niagara 轻量发射器 | 补[预热漏项和迟到统计](#pso)、[物理逐步回看](#physics)。复用已有 TSR 历史恢复。 |
| [5.5](https://www.unrealengine.com/en-US/blog/unreal-engine-5-5-is-now-available) · 2024-11-12 | [129](https://portal.productboard.com/epicgames/1-unreal-engine-public-roadmap/tabs/109-unreal-engine-5-5) | 海量动态灯光方案 MegaLights 开始实验，Substrate 进入 Beta。渲染并行、光照函数图集、PCG 的 GPU 计算实验、异步装载、Zen 构建产物分发、Chaos 回放继续演进 | 做[局部灯查找与阴影优先级](#lights)，复用灯光函数图集。 |
| [5.6](https://www.unrealengine.com/news/unreal-engine-5-6-is-now-available) · 2025-06-03 | [129](https://portal.productboard.com/epicgames/1-unreal-engine-public-roadmap/tabs/124-unreal-engine-5-6) | 硬件光追与虚拟阴影优化、GPU 性能分析器 2.0、快速静态几何流送实验、PCG 草地与分层计算、增量构建实验、设备配置和资产内存分析。MetaHuman 创作进入编辑器 | 做[GPU 草地](#grass)、[静态几何批量流送](#fastgeo)和[设备预览](#preview)。 |
| [5.7](https://www.unrealengine.com/news/unreal-engine-5-7-is-now-available) · 2025-11-12 | [104](https://portal.productboard.com/epicgames/1-unreal-engine-public-roadmap/tabs/127-unreal-engine-5-7) | PCG 框架与 Substrate 达到生产阶段。MegaLights 和增量构建处于 Beta，Nanite 植被与蒙皮仍在实验。改进脚部接触与动作重定向，引入实验性 AI 助手 | 做[植被风场](#wind)、[脚掌接触重定向](#feet)。保留现有代码式材质入口。 |
| [5.8](https://www.unrealengine.com/news/unreal-engine-5-8-is-now-available) · 2026-06-23 | [118](https://portal.productboard.com/epicgames/1-unreal-engine-public-roadmap/tabs/129-unreal-engine-5-8) | MegaLights 达到生产阶段。Lumen Lite 为 Beta，网格地形、风格化着色和 MCP 服务仍在实验。PCG 支持保留人工调整，新增世界分区分析，改进平台预览和增量构建 | 做[雾的屏幕空间散射](#fog)和[生成后局部修改](#overrides)。单独验证[昼夜间接光](#gi)。 |
| [5.9](https://www.unrealengine.com/news/unreal-engine-5-9-is-now-available) · 2026-12-10 | [26](https://dev.epicgames.com/community/unreal-engine/roadmap) | 新站列出视口标注、内存引用归因、面向 Agent 的性能工具、浏览器平台、高斯泼溅等。发行说明另有 Nanite 剔除改进和实验性动态风场 | 做[画面批注](#doodle)、[共享资源追踪](#memory)与[风场交互](#wind)。 |

> [!NOTE]
> [旧站迁移公告](https://portal.productboard.com/epicgames/1-unreal-engine-public-roadmap/c/2467-disclaimer)指向 [Epic 开发者社区](https://dev.epicgames.com/community/unreal-engine/roadmap)。5.8 的 119 张卡中有 1 张公告，表中已扣除。5.9 的 26 张卡是新站公开选择的主题，不能用它和 5.8 的卡数比较开发规模。[5.8 发布时的计划](https://www.unrealengine.com/news/unreal-engine-5-8-is-now-available)随后发生了变化，以 [5.9 的正式公告](https://www.unrealengine.com/news/unreal-engine-5-9-is-now-available)为准。**引擎版本已经发布，单项能力仍可能是实验性或 Beta。**

<a id="five-nine"></a>
## 五、5.9 的 26 项如何取舍

下表按[新路线图](https://dev.epicgames.com/community/unreal-engine/roadmap)的六个栏目列全 26 项。名称用中文概括。最后一列是 ForgeAX 的取舍。

| 栏目 | 路线图中的项目 | 建议 |
|:--|:--|:--|
| 世界创作 · 3 | 动画框架、高斯泼溅、视口标注 | 实现 [12 画面批注](#doodle)。高斯泼溅等实景采集项目验证，暂不另建动画框架。 |
| 玩法开发 · 7 | 大规模个体动画与移动、StateTree 图形查看、状态完成及转移控制、调试绘制、大规模角色、通用 UI 与输入路由、界面视图模型与世界内控件 | [10 物理回看](#physics)复用调试绘制。其余保留现有入口，暂不引入新框架。 |
| 生成与自动化 · 8 | Lore 版本控制、编辑器 Python、外部 Agent、MCP 制作工具集、助手 UI 工具集、Fab 资产接口、GaiA 动作生成、Unreal Canvas | 让项目代码、CLI 和 Agent 共用可验证的引擎操作。模型、素材市场和创作界面允许替换。 |
| 规模与性能 · 3 | 内存快照的对象归因、MCP 性能工具、Unreal Insights 的 MCP 接入 | 做 [04 共享资源追踪](#memory)。性能查询沿用现有命令，暂不增加一套 MCP 服务。 |
| 虚拟制作 · 3 | nDisplay、电影渲染图、Composure 合成 | 当前没有为多屏摄影棚和影视制作建设产品线的理由。 |
| 跨端交付 · 2 | Web 平台、OpenXR 扩展 | Web 先交付 [03 管线预热](#pso)，真机支持 [11 配置预览](#preview)。XR 扩展按有设备的游戏需求选择。 |

两个细节会改变优先级。[正式说明](https://www.unrealengine.com/news/unreal-engine-5-9-is-now-available)中，Web 路径仍属实验性，使用 WebAssembly、WebGPU 与移动渲染器，当时需要源码构建和 C++ 项目。ForgeAX 可以在真实游戏的下载、首次操作、更新和降级上做对照，不能仅凭技术栈宣称领先。另一个细节是 [5.9 发行说明](https://dev.epicgames.com/documentation/en-us/unreal-engine/unreal-engine-5-9-release-notes)把资产归因、追踪控制与画面批注分别列出。对 AI 来说，三者串起来才回答得了“刚才这里为什么卡，改完真的好了吗”。

### 一个比功能清单更有用的反例

Epic 在 [5.9 Web 移植复盘](https://www.unrealengine.com/news/how-we-shipped-unreal-engine-5-9-for-the-web-with-an-agent-swarm)中记录了两个细节。一个 Agent 为减少卡顿，给 WebGPU 另写了一套有效的管线缓存，却重复了引擎已有的跨平台预缓存机制。另一次渲染命令复用的改动在桌面看起来正常，在 iPhone 上却严重影响了实际游戏。复盘描述的是 MegaJam 预览版的开发过程，不能据此断定最终版仍有同样的缺陷。

这正好检验总纲里“让 AI 自己写”的边界。AI 写出专项解，证明有一条路走得通。接着要看原来那条公共路径为什么没有被选中。若已有能力难以发现，就修入口。若它接不住新后端，就补缺少的那一步。只有当专项解在相同负载下仍明显更好，才值得让两套实现长期并存。**最有用的积累，是让下一次做这个判断时，手里多一份真实设备上的对照。**

**关于 UE6。** Epic 在[方向说明](https://www.unrealengine.com/news/the-road-to-ue-6)中提出把 UE 与 UEFN 汇合，推进 Verse、内容互通和 Agent 工作流。这是未来方向。对 ForgeAX，值得吸收的是内容能跨工具流动、操作能由代码复用。没有理由据此再造语言、交易体系或联机平台。

<a id="patterns"></a>
## 六、哪些问题值得连续投入好几个版本

| 反复出现的难题 | 可以沿版本核对的变化 | 我们可以复用的判断 |
|:--|:--|:--|
| 第一次画出来的代价 | [5.1 收集管线组合](https://portal.productboard.com/epicgames/1-unreal-engine-public-roadmap/c/852-automated-pso-gathering) → [5.2 预缓存](https://portal.productboard.com/epicgames/1-unreal-engine-public-roadmap/c/1000-dx12-pso-precaching) → [5.4 程序控制预热](https://portal.productboard.com/epicgames/1-unreal-engine-public-roadmap/c/1433-programmatic-pso-precaching) | 同一种材质在不同目标格式、深度和阴影路径可能需要不同管线。预热值得证明的是玩家少等了多久。 |
| 生成之后还能改 | [5.2 初始 PCG](https://portal.productboard.com/epicgames/1-unreal-engine-public-roadmap/c/1016-procedural-content-generation-framework-experimental-) → [5.3 分层](https://portal.productboard.com/epicgames/1-unreal-engine-public-roadmap/c/1100-hierarchical-generation) → [5.5 GPU 计算](https://portal.productboard.com/epicgames/1-unreal-engine-public-roadmap/c/1224-gpu-compute-experimental) → [5.7 框架成熟](https://portal.productboard.com/epicgames/1-unreal-engine-public-roadmap/c/2161-pcg-framework-is-production-ready-) → [5.8 局部人工修改](https://portal.productboard.com/epicgames/1-unreal-engine-public-roadmap/c/1230-manual-editing) | AI 能写生成器。引擎更适合让生成结果有稳定身份，作者改过的一棵树在下一轮生成后仍能被认出。 |
| 光影的可负担性 | [5.5 多灯实验](https://portal.productboard.com/epicgames/1-unreal-engine-public-roadmap/c/1265-megalights-experimental-) → [5.6 阴影成本](https://portal.productboard.com/epicgames/1-unreal-engine-public-roadmap/c/1260-virtual-shadow-maps-optimizations) → [5.7 多灯 Beta](https://portal.productboard.com/epicgames/1-unreal-engine-public-roadmap/c/2134-megalights-beta-) → [5.8 多灯成熟及较低成本的间接光](https://www.unrealengine.com/news/unreal-engine-5-8-is-now-available) | 把“画得出来”推进到“运动时仍稳定、目标设备也能承受”。多灯、投影和间接光是三笔不同的成本。 |
| 从数字回到内容 | [5.0 内存分析](https://portal.productboard.com/epicgames/1-unreal-engine-public-roadmap/c/471-memory-insights) → [5.2 渲染资源](https://portal.productboard.com/epicgames/1-unreal-engine-public-roadmap/c/995-render-resource-viewer-experimental-) → [5.6 GPU 时间](https://portal.productboard.com/epicgames/1-unreal-engine-public-roadmap/c/1669-gpu-profiler-2-0) → [5.8 按世界分区定位](https://portal.productboard.com/epicgames/1-unreal-engine-public-roadmap/c/1901-world-partition-insights) → [5.9 共享引用者](https://dev.epicgames.com/documentation/en-us/unreal-engine/unreal-engine-5-9-release-notes) | 性能计数要能追到玩家看见的内容。共享资产的总占用与删掉某个对象能释放的内存必须分开。 |
| 交互中的物理误差 | [5.3 查询与刚体](https://portal.productboard.com/epicgames/1-unreal-engine-public-roadmap/c/1149-chaos-core-rigid-body-and-scene-query) → [5.4 物理可视调试](https://portal.productboard.com/epicgames/1-unreal-engine-public-roadmap/c/1496-chaos-visual-debugger-beta) → [5.7 脚部接触](https://portal.productboard.com/epicgames/1-unreal-engine-public-roadmap/c/2180-better-foot-contact-and-proportioned-retargeting) → [5.8 碰撞形状检查](https://portal.productboard.com/epicgames/1-unreal-engine-public-roadmap/c/2346-chaos-visual-debugger) | 模拟正确、姿态插值正确、玩家看起来踩稳，是需要分别验证的三件事。 |
| 世界变化时的等待 | [5.4 渲染并行](https://portal.productboard.com/epicgames/1-unreal-engine-public-roadmap/c/1427-rhi-render-parallelization) → [5.6 几何流送](https://portal.productboard.com/epicgames/1-unreal-engine-public-roadmap/c/2022-fast-geometry-streaming-plugin-experimental-) → [5.7 增量构建](https://portal.productboard.com/epicgames/1-unreal-engine-public-roadmap/c/2176-incremental-cooking-beta-) → [5.8 调整重建范围](https://portal.productboard.com/epicgames/1-unreal-engine-public-roadmap/c/2315-incremental-cooking-beta-) | 从“改了一点内容”到“看见这次改动”，分别量离线构建、传输、主线程装配和真正可见的时刻。 |

<a id="skip"></a>
## 七、哪些现有特性可以跳过，哪些大系统暂缓

核对实现后，以下五项直接沿用。源码与测试表明已有对应机制，无法据此断言达到了 UE 的画质或性能。

| UE 特性 | 已有实现 | 本轮决定 |
|:--|:--|:--|
| [5.4 TSR 历史恢复](https://portal.productboard.com/epicgames/1-unreal-engine-public-roadmap/c/1261-temporal-super-resolution) | [遮挡物移开后的恢复测试](packages/render-kernel/src/__tests__/tsr-taa-plumbing.dawn.test.ts) | 接入植被时验证运动和遮挡，跳过第二套时域重建 |
| [5.5 Light Function Atlas](https://portal.productboard.com/epicgames/1-unreal-engine-public-roadmap/c/1751-light-function-atlas) | [灯光函数图集](packages/render/src/components/light-function.ts) | 让 05 识别其参与的灯，继续使用现有图集 |
| [5.7 自定义 HLOD](https://portal.productboard.com/epicgames/1-unreal-engine-public-roadmap/c/2159-custom-hlods) | [项目可指定远景代理](packages/app/README.md#world-streaming) | 08 优化静态批次，保留已有代理切换 |
| [5.7 脚部接触](https://portal.productboard.com/epicgames/1-unreal-engine-public-roadmap/c/2180-better-foot-contact-and-proportioned-retargeting) | [贴地与锁定测试](packages/animation/src/__tests__/rig-feet.integration.test.ts) | 09 只补足底几何和趾关节转移 |
| [5.8 中档间接光](https://portal.productboard.com/epicgames/1-unreal-engine-public-roadmap/c/2296-lumen-lite-beta-) | [原生辐照度场与探针遮挡](packages/shader/src/kernel-srp/features/lumen-sparse-rc-passes.ts) | 复用原生收集方式，浏览器另做小范围实验 |

### 暂缓的大系统

| 看起来值得跟进 | 现在的边界 | 能改变判断的证据 |
|:--|:--|:--|
| 完整的 Nanite、虚拟阴影贴图、MegaLights 随机采样和 Substrate 材质体系 | 首批沿用现有剔除、网格分级、阴影缓存和自定义着色，05 只做灯光查找与阴影分配 | 真实资产规模下，传统方案在相同质量和内存预算内持续失败，小型替代实验能稳定胜出 |
| 高斯泼溅、任意拓扑地形、复杂软组织与流体 | 可以在项目里试一个可移除的实现 | 有真实采集场景、洞穴或可变形交互需求，且遮挡、碰撞、流送等共同问题值得由引擎承担 |
| 完整 PCG 图编辑器、全套行为树与角色玩法框架 | 提供生成、查询、动画采样和可视检查。项目自己表达规则 | 不同游戏独立选择同一机制，第二次深度定制后仍比直接写项目代码划算 |
| 内嵌聊天、专属模型工作台、全面 MCP 化 | 保留 CLI、项目初始化和技能自动安装。只为现有工具无法完成的真实操作补接口 | 同一操作通过新入口能减少错误、丢失上下文或人工干预，并且没有第二份状态 |
| 虚拟摄影棚、通用服务器、跨游戏经济或新语言 | 不从综合引擎的业务边界推导 ForgeAX 的投入 | 需要独立的产品目标、长期使用者和投入判断 |

回到[总纲](PRINCIPLES.zh-CN.md#choice)。如果强模型用现成库和少量项目代码能更好地解决这些问题，就选那条路。若只有一段光照算法、一项资源诊断或一个浏览器交付工具胜出，就让游戏可以只用这一项。**衡量这份路线图的结果，是下一款游戏能多做成什么，以及它第二次改变主意时还剩下多少自由。**

<a id="data"></a>
## 附录 · 如何读这些数字

[Productboard 旧站](https://portal.productboard.com/epicgames/1-unreal-engine-public-roadmap)的 9 个页签共 882 张卡。按公开卡片编号去重，逐页核对浏览器中的卡片链接，扣除 1 张迁移公告后统计 881 项。每项按网页当时所属栏目计一次。这里把近义栏目合并，以便跨版本阅读。例如 PCG 和世界建造放在一起，影视与媒体合并虚拟制片、动态图形、制片渲染、媒体和协议。分类反映展示方式，一项功能可以在多个版本重复出现。

| 分组 | 5.0 | 5.1 | 5.2 | 5.3 | 5.4 | 5.5 | 5.6 | 5.7 | 5.8 | 合计 |
|:--|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|
| 渲染 | 8 | 8 | 8 | 11 | 13 | 19 | 10 | 6 | 4 | 87 |
| 世界与生成 | 5 | 6 | 1 | 11 | 24 | 15 | 23 | 13 | 15 | 113 |
| 角色与动画 | 4 | 7 | 5 | 6 | 14 | 13 | 19 | 19 | 21 | 108 |
| 模拟与特效 | 3 | 2 | 5 | 5 | 11 | 7 | 9 | 10 | 9 | 61 |
| 建模与资产 | 16 | 13 | 6 | 7 | 11 | 9 | 2 | 2 | 5 | 71 |
| 构建与平台 | 13 | 5 | 4 | 7 | 11 | 13 | 17 | 8 | 13 | 91 |
| 框架与编辑 | 9 | 16 | 6 | 7 | 16 | 14 | 13 | 15 | 16 | 112 |
| 音频 | 3 | 7 | 2 | 3 | 6 | 5 | 10 | 6 | 8 | 50 |
| 影视与媒体 | 9 | 12 | 8 | 11 | 36 | 34 | 26 | 25 | 27 | 188 |
| 合计 | 70 | 76 | 45 | 68 | 142 | 129 | 129 | 104 | 118 | 881 |

[新站](https://dev.epicgames.com/community/unreal-engine/roadmap)另列 26 项，采用六个新栏目。合看两站有 907 条版本记录，不能理解成 907 个互不重复的功能。版本表选取与决策相关的代表项，原始条目见各版本链接。卡片数量不能换算成 Epic 的人力，也不能决定 ForgeAX 的投入比例。发行日期与发布时的成熟度优先采用对应版本公告和发行说明。
