**语言**：[English](SKILL.md) · **简体中文**

> [!NOTE]
> 本文供人阅读；工具入口为英文 `SKILL.md`。代码示例与参数名保持原文。

# forgeax-engine-3a

用于在 ForgeAX 上提升画面质感与帧率的实用配方和常见踩坑清单，按场景需要取用即可。API 细节见对应领域技能：`forgeax-engine-render-pipeline`（相机/光照/后处理）、`forgeax-engine-material` / `forgeax-engine-shader`（材质与着色器）、`forgeax-engine-modeling`（主角资产建模）、`forgeax-engine-assets`（Pack）、`forgeax-engine-rhi-debug`（抓帧诊断）。

## 推荐推进顺序

打磨高规格场景时，大致按这个顺序能少走弯路：

1. **尺度与统一数据源**：先定好米制尺度，用一个纯函数模块（`heightAt(x, z)`、`surfaceAt(x, z)`）同时驱动地形、散布和玩法出生点。
2. **先立光照**：一个投射阴影的主光（有明确角度）、天空和曝光。先在灰模下把明暗关系立住，再细调纹理。
3. **大面积表面**：地面、墙体和远景占满主要像素，优先做好。
4. **批量散布**：用 `Instances` 和 LOD 铺开环境道具。
5. **大气与镜头**：雾、抗锯齿、bloom、调色。
6. **主角资产**：把精细建模与烘焙预算集中在相机停留的物体上。

迭代技巧：
- 用 `forgeax dev look --hide-ui true --cameras '[...]' --json`（需先运行 `dev start --headless true`）固定 2~3 个常用机位（主视角、1~2 m 近景、最远视距），便于前后对比。
- 重载后如 Shader 变体仍在首帧编译，稍等片刻再截图。
- **不要拿 headless 帧率当性能结论**：无头浏览器会自行限帧（同一场景 headless 可能只有 20 FPS，headed 可达 80+ FPS）。用 [`scripts/frame-intervals.mjs`](scripts/frame-intervals.mjs) 在 headed 下测 p50/p95/max，而不只看均值。
- 查慢帧时，可依次看阶段耗时（`profile capture` / `profile summary`）、JS 热点（[`scripts/cpu-profile.mjs`](scripts/cpu-profile.mjs)）和 GPU Pass（`rhi capture` + `rhi summary --passes` / 空闲 GPU 下的 `rhi timing`）。

## 像素异常排查技巧

先抓帧再改着色器：`rhi summary --passes` 看物体落在哪个 Pass，`rhi inspect --work-index <n> --fields '["pipeline","bindings"]'` 看深度、混合、Shader 源码和绑定，并与同 Pass 正常绘制对比：

- **跨 Pass 绑定对比**：某槽位在一个 Pass 是 `fallback-*` / `*-neutral-*`、在另一个 Pass 是真实纹理，说明该 Pass 没拿到输入。
- **跨 Pass 同物体对比**：颜色 Pass 关了深度写入时，前置 Pass 必须画完全一致的几何与 LOD 选择。
- **逐项开关剥离**：依次关掉雾、阴影或 bloom，常能在几秒内锁定问题来源。
- **天空色破洞**：跨物体被地平线一刀切开、上天色下近黑，说明片元被剔除或没画进去，不是光照/材质问题。
- **关 bloom 就消失的白色光斑/洗白**：是 `NaN`/`Inf` 像素被 bloom 扩散所致。用 `rhi read` 看各 Pass 的 `stats.nonFinite`，找到引入非有限值的 draw，排查网格是否存在零长度法线/切线（参数曲面极点常见）。

## 唯一地形/布局权威

把地形和场景布局写成 `(x, z)` 与种子的纯确定性函数（例如 `heightAt(x, z): number` 与 `surfaceAt(x, z): { height, slope, ... }`，`.pack.ts` 构建内避免 `Math.random`、时钟和 I/O），让地形、道具散布和玩法位置天然对齐。

## 程序化内容

### 噪声与纹理

- 引擎内置可平铺的 `valueNoise` / `fractalNoise`（`@forgeax/engine/modeling`）和 1D Perlin（`@forgeax/engine/math`）。世界空间地形/遮罩可用带可选 `period` 的扭曲脊线/细胞噪声，一套函数兼顾无缝贴图与开放地形。
- 从同一份高度场同时派生反照率和法线贴图（`normalFromHeight`），颜色与受光细节自然对齐。
- `textureFrom` 输入线性色并自行编码 sRGB；法线/粗糙度/AO 等数据图保持线性。
- 自然表面反照率要克制：阳光下的草地在 `0.05–0.15` 线性区间最自然，`0.4` 会发塑料感。
- Value-noise fBm 高度集中在 `0.47` 附近，遮罩阈值建议从 `0.5` 起以 `0.03` 步进微调（`0.3` 往往几乎全满）。

### 网格与散布

- 有机道具可用参数曲面 `p(u, v)` 并由偏导求法线（极点略偏离一步，避免零长度法线）。
- 顶点色可廉价写入遮蔽（底部/根部偏暗、顶部偏亮），Standard 材质会自动与 `baseColor` 相乘。
- 实心道具可用 `generatePackMeshLods` 生成 LOD（`maxError` 在 `[0, 1]`，`levels: [{ triangleRatio, screenSize }]`）。
- 双面薄片需设 `renderState: { cullMode: 'none' }` 且正面绕序与法线方向一致。
- 人工结构/道具推荐用 `model()` 会话（`@forgeax/engine/modeling`）直接获得倒角、加权法线和命名材质槽；小零件在子会话里先倒角再合并。
- 静态道具在构建期写入 `Instances: { transforms }`（每种网格变体一个实体、单位 `Transform`，用抖动网格 + 坡度/高度/聚团噪声放置）。
- 可直接在 Node 中 dry-run 单个 `.pack.ts`（`pack.build({ packageId: pack.packageId })`）快速看输出数量和构建耗时。

### 植被

- 树冠用带 alpha 裁切的枝叶卡（card），避免光滑圆锥/球团带来的玩具感。
- `alphaCutoff` 同时传给 `textureFrom`（保住远处 mip 覆盖率）和 `Materials.standard({ baseColorTexture, alphaCutoff, alphaMode: 'opaque', roughness: 0.9, specular: 0.25, renderState: { cullMode: 'none' } })`。注意：不设 `alphaMode: 'opaque'` 时纹理 alpha 会透出页面底色导致发白。
- 叶片顶点法线朝树冠中心外上方放射，让整棵树作为统一体积受光。
- 植被 LOD 需按更少、更宽的枝卡片显式生成（自动减面会把整张卡删成光杆），用 `lodScreenSize({ radius, distance, fovY })` 计算切换阈值。
- **阴影替身**：alpha-test 树冠在阴影级联里开销很大。可给每种树放一个更窄的不透明低模圆锥 `Instances`（`MeshRenderer.renderLayers: 2`，主相机 `cullMask: 1`，只投阴影不入主视野），树冠设 `ShadowParticipation: { cast: false }`。

## 渲染配方

### 室外光照与地形

| 项目 | 常用配置 | 说明 |
|:--|:--|:--|
| 主光 | `DirectionalLight { direction, color, intensity, castShadow: true }`，仰角 20~40° | `castShadow` 默认 `false` |
| 阴影 | `cascadeCount: 3–4`、`shadowDistance`、`shadowFilter: DirectionalShadowFilterValue.pcssMedium`、`contactShadowLength: 0.3` | 密集草丛/碎石设 `ShadowParticipation: { cast: false }` |
| 天空与环境光 | `Atmosphere {}` + 无资产 `Skylight {}` | 环境光即可见天空。用 `dev look --samples` 测量受光与阴影地面之比：默认值在 50° 太阳下约为 4:1。降低 `Skylight.intensity` 可得到更硬的阴影（0.5 约为 6:1；天空反射同步变暗） |
| 相机 | `tonemap: TONEMAP_ACES_FILMIC`、`antialias: ANTIALIAS_TAA`（轻负载可用 `FXAA`/`SMAA`） | `far` 需覆盖远山网格 |
| Bloom | `bloom: BLOOM_ENABLED, bloomThreshold: 1, bloomIntensity: 0.2–0.3` | 默认阈值容易整屏泛光 |
| 大气雾 | 有 `Atmosphere` 时 `Fog.color` 保持接近黑色 | `Atmosphere` 下 `Fog.color` 为叠加光，亮色雾会把远处洗白 |
| 地形 | `TerrainLayer.period`：草/土 4~8 m，岩石 10~20 m | `columns - 1` 与 `rows - 1` 须为 `subsectionVertices - 1` 的倍数；层材质用纯 Standard + 裸 GUID 纹理；配静态 `RigidBody` 与纯平移 `Transform` |

可游玩地形之外的远山建议做独立的低模远景网格（数公里外，用顶点色分带），并拉大 `Camera.far`。

### 水体

完整湖泊/河流/海洋/泡沫/浮力请直接看 [`forgeax-engine-water`](../forgeax-engine-water/SKILL.zh-CN.md)。如需轻量自定义水面，可用 `surface: { model: 'single-layer-medium', module }`，按米设置优先吸收红光的吸收率（如 `[0.4, 0.1, 0.06]`）与散射率（约 `[0.003, 0.011, 0.012]`），叠加 8 道以上黄金角分布波浪，并用 `fwidth` 将亚像素波浪转入粗糙度防止闪烁。

### 室内与局部光

- **没有天空就别用默认 `Skylight {}`**：无 `Atmosphere` 时空 `Skylight` 是全白环境光，会让整间屋子发灰。改用 `Skylight: { intensity: 0, ambientIrradiance: [0.05, 0.05, 0.05] }`（按氛围微调），把明暗交给灯具。
- **真实尺寸网格 + Triplanar**：按真实尺寸建墙/柱（`createBoxGeometry(w, h, d)`）配合 `triplanar: { space: 'object', scale: 1 / tileMetres }`，不要靠 `Transform` 非均匀拉伸单位方块。Triplanar 侧面的 V 轴在 X/Z 朝向面上均竖直。
- **有源灯具与阴影**：自发光灯体（`emissiveIntensity: 15–30`）配 `SpotLight`/`PointLight`（坎德拉从低往高调，例如 7 m 挑高舱室约 90 cd、range 16 m）；按需只对关键灯具开 `castShadow`。
- **反射地面（SSR）**：相机加 `ScreenSpaceReflection: { maxDistance, thickness: 0.35, maxRoughness: 0.4 }`，低反照率（`0.02–0.05`）配合粗糙度图（积水 ~0.015，湿石 ~0.17）。粗糙度超过 `maxRoughness` 的表面不会产生 SSR。
- **体积光锥**：最多渲染 11 个 `VolumetricFog`（超过 11 个全不渲染）。每个体积盒紧贴对应光锥，不要包满整间屋子；消光系数从低值起步（60 m 大厅亮聚光灯约 `0.0004–0.0009`，`0.014` 会把房间洗白）。

### 体积云

使用 `VolumetricCloudLayer` 与 `cloud-material`（见 [Render Pipeline：体积云](../forgeax-engine-render-pipeline/SKILL.zh-CN.md#volumetric-clouds)）。积云 WGSL 密度函数可分三段：低频 2D 天气噪声在 `~0.5` 附近切分云团、底部陡升顶部圆润的高度剖面，以及用窄斜坡 3D 噪声侵蚀边缘（消光约 `0.01 / m`）。

## 主角资产

近景主角/核心机械建议用建模内核（`forgeax-engine-modeling`）做出真实倒角、加强筋与法兰：
- 用 `composeSurface` 基于烘焙的曲率、遮蔽、位置和法线驱动磨损与污垢，避免手写逐纹素循环；每张图集一次调用，AO 半分辨率烘焙。
- 项目构建插件运行建模任务前需先调用 `@forgeax/engine/modeling/tools` 的 `initModelingKernel()`。
- 当 cooked 任务的 `build` 调用了辅助模块时，加上 `fingerprint: moduleDigest(import.meta.url)`，确保改动辅助代码能正确失效缓存。
- 先用 `forgeax model render` 单独看资产，再放进真实场景灯光下检查。

## 常见踩坑

| 现象 | 常见原因 | 处理方式 |
|:--|:--|:--|
| `import ... is not a pure generation dependency` | Pack 带实时 `apply` 参数，触发纯生成导入白名单 | 把实时 `apply` 参数移出使用地形/阴影/后处理的 Pack |
| 删掉模板参数后场景几乎全黑 | 初始太阳颜色和强度依赖那些参数 | 直接在 `DirectionalLight` 上写明 `color` 和 `intensity` |
| 帧率看起来卡在 20 FPS | headless 浏览器限帧 | 改在 headed 浏览器实测 |
| Alpha 裁切植物在浅色页面发白 | 纹理 alpha 透出画布导致露出页面底色 | 材质设置 `alphaMode: 'opaque'` |
| 树在远处变成光杆 | 自动减面删掉整张卡片，或 mip 丢失覆盖率 | 手写植被 LOD，并把 `alphaCutoff` 传给 `textureFrom` |
| 室内整体发灰发平 | 无 `Atmosphere` 时默认 `Skylight {}` 是全白环境 | 改用 `Skylight: { intensity: 0, ambientIrradiance }` |
| 垂直墙面在向下 `SpotLight` 下出现细条纹 | 掠射角阴影失真 | 调高 `normalBias`（~0.25）、`depthBias`（~0.0006）、`mapSize: 2048` |
| 磨损/苔藓/云遮罩非全满即全空 | Value-noise fBm 集中在 `0.47` 附近 | 阈值从 `0.5` 起按 `0.03` 微调 |
| 整个室内蒙灰雾 | `VolumetricFog` 体积过宽或消光系数过高 | 每盏主灯单独收紧体积盒，消光保持在 `0.0004–0.001` |

## 画面检查参考（可选）

复查关键帧截图时可参考的维度：
- **轮廓与层次**：近/中/远三层可读，无意外空洞。
- **近景与重复感**：1~2 m 贴图清晰，平铺和重复道具不扎眼。
- **明暗与材质区分**：受光/阴影/补光层次分明，粗糙/光滑/湿润/金属质感清晰。
- **运动稳定性**：镜头移动时无明显闪烁、跳变或卡顿。
