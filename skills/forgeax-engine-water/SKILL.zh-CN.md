**语言**：[English](SKILL.md) · **简体中文**

> 本文供人阅读；工具入口为英文 `SKILL.md`。

# ForgeAX 水体创作指南

## 能力全景与入口路由

ForgeAX 的水体能力由 `@forgeax/engine/water`（核心资产/状态/查询/浮力/模拟协议）、`@forgeax/engine/scene`（场景实例与探针组件）、`@forgeax/engine/render`（WaterInfo、WaterMesh、Single-Layer Water、水下后处理与流体渲染特征）及 `@forgeax/engine/water/caustics` 协同提供。

不要用普通半透明几何体冒充真实水体；按需求从下表选择对应的引擎能力与入口：

| 场景需求 | 选用的引擎能力 | 核心入口 / API |
|:--|:--|:--|
| 快速起一个可运行的单水体（湖泊） | `WaterZone` + `WaterBody`（`lake`）+ `WaveSet` + `EngineContent.water.materials` | `buildWaterPackOutputs`、`waterMaterialFamilySlots`（随包附带 Lake Starter） |
| 自然多倍频海浪与多水体流域（湖 + 弯河 + 海）、反射/折射/水下 | `SIMPLE_GERSTNER_WAVE_GENERATOR_ID` + `buildWaterMaterialFamily` + 多 `WaterBody` + `underwaterSettings` | `@forgeax/engine/water`、`@forgeax/engine/scene` |
| GPU WaterMesh 加速、与 CPU WaterMesh 对比或降级 | `WaterZone.gpuMesh` + `createWaterCapabilityReport` + `assets.replace` | `@forgeax/engine/water`、`@forgeax/engine/render` |
| 水面高度/法线/流速查询、漂浮船只/浮体物理 | `WaterSystem.queryBody`、`WaterPontoonSet`（同步 & 异步 Worker 浮力） | `WATER_SYSTEM_RESOURCE`、`WATER_BUOYANCY_RESOURCE` |
| 石头/木桩/船体与水交互的接触泡沫、局部涟漪与浅水尾迹 | `WaterContactProbeSet`、`createWaterFluidFeature`、`WaterFluidSimulation` | `@forgeax/engine/scene`、`@forgeax/engine/render` |
| 高级浅水模拟、River Bake 烘焙流速、World Ocean FFT 谱浪与入水/航行波 | `water-advanced` Recipe、`prepareWaterRiverBake`、`mode-projected-gravity/1` | `createAdvancedSimulation`、`requestOceanPatch` |
| 水底焦散（Caustics） | Gerstner / 自定义高度场焦散发射与接收 | `@forgeax/engine/water/caustics` |
| 自定义 Shader/特效精确跟随 Gerstner 波面 | 共享 Gerstner 几何绑定与 WGSL 采样 | `waterGerstnerSurfaceSource`、`waterGerstnerSurfaceBindings`、`sampleWaterGerstnerSurface` |
| 只需要一块纯外观水材质网格（无需模拟/查询/水下） | Stock `single-layer-medium` 材质 | [`forgeax-engine-material`](../forgeax-engine-material/SKILL.zh-CN.md) |

跨边界协同：
- 渲染管线组合（HDR、TAA/MSAA、Deferred 准入、RenderGraph 生命周期）见 [`forgeax-engine-render-pipeline`](../forgeax-engine-render-pipeline/SKILL.zh-CN.md)。
- 复杂视觉缺陷（反射/折射全黑、深度或分辨率错位、多 Pass 归因）优先使用 [`forgeax-engine-rhi-debug`](../forgeax-engine-rhi-debug/SKILL.md) 抓真实帧取证，不要仅靠截图猜 Shader。

## 核心概念与最小接入闭环

### 坐标与 Pack 资产约定

- 所有 `.pack.ts`（`schemaVersion: '2.0.0'`）与 `.pack.json`（`3.0.0`）水体源数据统一采用 **米制（meters）、XZ 水平面、+Y 向上**，无隐式单位换算。
- 水体源资产通过 `buildWaterPackOutputs(sources, { packageId, bodyWorldTransformsM? })` 校验、Cook 并产出运行时载荷（含水体网格、WaterInfo 网格与膨胀网格等衍生产物）。

### 四类核心对象

1. **`WaterZone`（水体作用域）**
   - 统管覆盖范围内的近景 WaterMesh 四叉树、WaterInfo 捕获图与远海网格。
   - 关键字段：
     - `extentM: { spanXM, spanZM }`、`tileSizeM`、`tessellationFactor`、`lodScale`：决定近景动态几何波浪的覆盖面积与网格密度（四叉树节点受 `MAX_WATER_MESH_TREE_NODES = 131_071` 约束）。
     - `waterInfo: { resolution, format, blurRadius, localTessellation }`：捕获地形深度、水深、水面高程与流速；开启 `localTessellation` 时以相机对齐 `tileSizeM` 的滑动窗口捕获。
     - `farExtentM`、`farMaterialGuid`、`farMeshBoundary`（默认固定 Zone 边界，显式 `'view-window'` 可跟随 Ocean 局部窗口）：将视野延伸至地平线的平坦远海环。
     - `gpuMesh`（可选）：省略时使用 CPU 四叉树；设置后切换至 GPU 光栅化 + 剔除 + Indirect Draw 路径。
   - 每个 Zone 资产 GUID 在同一场景中只能有一个存活的 `WaterZoneInstance`。

2. **`WaterBody`（水体实体：`lake` | `river` | `ocean` | `custom`）**
   - **`lake`（湖泊）**：闭合样条（`closed: true`）界定的内陆静水/微浪区域，支持 Gerstner 波、水下、查询与浮力。其可见静态网格按 Pack 坐标轴对齐烘焙，场景平移有效，旋转/缩放需重新 Cook。
   - **`river`（河流）**：开放样条（`closed: false`）驱动的流动水体，每个控制点自带四条独立元数据曲线——`widthM`（默认 `20.48 m`）、`depthM`（默认 `1.5 m`）、`velocityMPerSec`（默认 `1.28 m/s`）、`audioIntensity`（默认 `1`），生成带流向编码的几何与 WaterInfo 流速图。
   - **`ocean`（海洋）**：覆盖大范围海域的水体，支持通过岛屿/排除多边形扣出陆地，并可配合 `farExtentM` 形成无尽海平面。注意 `centerOnWaterZone` **默认为 `true`**——绑定 Zone 且保持默认时，需同时在 Ocean 源数据中提供 `savedZoneLocationWorldXZ` 并在 `buildWaterPackOutputs` 选项中传入 `bodyWorldTransformsM[sourceKey]`（或显式设 `centerOnWaterZone: false` 使用局部原点）。
   - **`custom`（自定义水体）**：默认不参与共享 WaterInfo/WaterMesh；可通过 `customMeshOverrideGuid` 并显式开启 `affectsWaterInfo` / `affectsWaterMesh` 接入任意自定义网格形状。
   - 样条插值推荐使用 `interpolationVersion: 'water-spline/2'`（点模式支持 `linear` / `curve` / `curve-clamped` / `curve-custom-tangent`，由归一化四元数 `rotationQuat` 统一表达朝向并将 `rollAngle` 置 `0`；选用 `curve-custom-tangent` 时还需同时提供 `arriveRotationQuat` 与 `leaveRotationQuat`）。
   - 多水体叠放顺序由 `overlapPriority` 决定。

3. **`WaveSet`（波浪资产与内置波谱生成器）**
   - `waveSource` 支持两种模式：
     - **`kind: 'generated'`（推荐用于自然海面/风浪）**：使用引擎内置的确定性多倍频 Gerstner 波谱生成器 `SIMPLE_GERSTNER_WAVE_GENERATOR_ID`（`'forgeax.gerstner.simple'`）与 `SIMPLE_GERSTNER_WAVE_GENERATOR_VERSION`（`'1'`，均从 `@forgeax/engine/water` 导出），可自动按风向、方向扩散角和衰减指数生成 12~32 条跨波长波谱，避免手写少数大波出现单调交叉条纹。
     - **`kind: 'predefined'`**：手写显式波数组（适合精确控制特定方向涌浪或极简平缓湖波）。
   - **Gerstner 物理约束**：全部波的 **`steepness` 总和必须严格 `< 1.0`**（写实海面通常落在 `0.45 ~ 0.78`）；一旦 `sum(steepness) >= 1.0`，波峰会发生水平自交挤压，呈现生硬的橡胶棱脊并让白帽压缩呈笔直网格线。
   - 修改波浪振幅时，同步更新 `WaveSet.maxWaveHeightM` 与所有引用它的 `WaterBody.maxWaveHeightM`，波幅尺度应与场景真实米制比例相协调。

4. **场景组件与运行时 ECS 资源**
   - 场景组件（`@forgeax/engine/scene`）：`WaterZoneInstance`、`WaterBodyInstance`。
   - 运行时 ECS 资源令牌（`@forgeax/engine/water`）：`WATER_SYSTEM_RESOURCE`、`WATER_BUOYANCY_RESOURCE`、`WATER_VISUAL_CONTACTS_RESOURCE`。Runtime 会安装这些标准令牌，游戏逻辑直接读取即可。

### 最小组装步骤

1. 在 `.pack.ts` 中定义 `WaterWaveSetSource`、`WaterZoneAsset`、`WaterBodySource`（可先用 `waterMaterialFamilySlots({ guids: EngineContent.water.materials }, bodyKind)` 挂接引擎内置材质族），调用 `buildWaterPackOutputs` 导出。
2. 在场景中放置不透明水底/地形（底面低于最低波谷）、`DirectionalLight` + `Skylight`、`Camera`、`WaterZoneInstance` 和 `WaterBodyInstance`。
3. 若自定义了材质族，**首帧前通过 AssetRegistry 预加载所有会用到的水材质分支**（各水体主材质、transition、`-lod`、`far`、`water-info`、`underwater`），避免进入河口或潜入水下时出现首次加载缺失。

## 材质体系、光学表现、泡沫与水下

### 内置材质族 vs 自定义派生材质族

- **直接使用内置族**：`EngineContent.water.materials` 已内置完整 17 个 `WATER_MATERIAL_FAMILY_KEYS` 槽位。
- **自定义派生材质族**：调用 `buildWaterMaterialFamily(packageId, prefix, rootValues)` 生成独立的父子材质族，再针对具体分支覆写参数与 `staticSwitches`。
  - **纹理参数格式**：纹理槽位（如 `waterNormalTexture`、`waterFlowNormalTexture`、`waterFoamTexture`、`waterFoamNormalTexture`、`waterVolumeNoiseTexture`）需传入 `{ texture: guid, sampler: samplerGuid }` 对象（如使用 `EngineContent.water.textures.*` 与 `EngineContent.water.sampler`），而非裸 GUID 字符串。
  - **共享 `FoamRT` 映射一致性**：同一视野内多个消费共享接触泡沫 RT 的水材质分支，应保持一致的 `simulationLocationM` 与 `waveCaptureSizeM`，避免出现 `FoamRT` 的 `mapping-conflict`。

### Single-Layer Water 光学维度与多水体光学连续性

光学参数采用反米（`perM`）或无量纲系数：
- **水体色深与清澈度**：`absorptionPerM`、`scatteringPerM`、`waterAlbedo`、`phaseG`。
- **表面反射与微法线**：`roughness`、`fresnelRoughness`、`specular`、`normalStrength`、`normalTilingM`、`normalSpeed`、`distantNormalTilingM`/`distantNormalStrength`（开阔海面通常保留适度粗糙度与高频细节法线，避免塑料镜面感）。
- **折射**：`refractionPixelNormalStrength`、`refractionDistanceM`、`refractionDepthBias`（由 `waterRefraction`、`waterReflections`、`waterSsr` 控制）。
- **河流流动感与 `flowmapSpeed` 尺度**：`riverNormalTilingM`、`flowmapSpeed`、`flowmapDepthBiasM`、`flowmapDepthDensityPerM`、`flowmapDetectionVelocityMPerSec`、`maximumFlowVelocityMPerSec`（默认 `10.24`）。注意着色器计算流向位移时会乘以 **`100.0`**（`flow = flowMPerSec * 100.0 * depthResponse.x * flowmapSpeed`），因此 `flowmapSpeed` 正常量级为 **`0.002 ~ 0.006`**（引擎默认 `0.002`）；误设成 `0.1+` 会把河流法线拉伸数十倍导致河面糊成灰白平滑块。

> [!IMPORTANT]
> **多水体相连时的光学连续性原则（消除开阔水面上的硬矩形色差带）**：
> `WaterMesh` 对不同水体及其过渡带（`lake` / `river-to-lake` / `river` / `river-to-ocean` / `ocean`）按几何足迹**硬切换材质槽，没有跨材质的像素级 Alpha 羽化**。在同一水域直接相接时：
> 1. **共享统一的基础体积光学权威**：在 `root` 统一管理 `absorptionPerM`、`scatteringPerM`、`waterAlbedo`、`roughness`、`fresnelRoughness` 与基础法线参数，优先依靠**真实水深变化与水底地形颜色**自然形成浅滩清透到深水蔚蓝的渐变，不要给直接相接的水体硬填差异悬殊的吸收/散射系数。
> 2. **河流起止端点平滑归零流速（防止 `flowWeight` 矩形跳变）**：开启 `waterRiver && waterFlowmap` 后，着色器会按 `flowWeight = clamp(length(flow * depthResponse) / flowmapDetectionVelocityMPerSec, 0, 1)` 将法线替换为 `mix(tangentNormal, flattenedRiverNormal, flowWeight)`。若河流伸入湖/海的起止控制点直接带着高流速，端帽处 `flowWeight` 会从 `0` 瞬间跳变到 `1`，在湖面切出突兀的灰白矩形。应将**交界端点控制点的 `velocityMPerSec` 设为 `0`**（进入窄河道后再平滑提速），并把起止端收束在缩窄的湖口/河口通道处。

### 泡沫三通道架构与着色器数学关系

Single-Layer Water 提供三条可按水体分支独立配置的泡沫通道：
1. **岸线深度泡沫**：`sceneDepthFoamAmount`、`sceneDepthFoamWidthM` —— 由水面到下方不透明场景的深度差 `clearanceM` 驱动。
2. **障碍物/流体接触泡沫**：`contactFoamAmount` —— 消费 `WaterContactProbeSet` 与 `WaterFluidSimulation` 写入的共享 `FoamRT`。
3. **波峰压缩泡沫**：`surfaceCrestFoamAmount`、`surfaceCrestFoamCompressionMinimum`、`surfaceCrestFoamCompressionRange` —— 由 Gerstner 水平压缩度 `physicalWave.compression` 驱动。

> [!IMPORTANT]
> **必须掌握的 5 条引擎泡沫默认事实与公式**：
> 1. **开关门控**：着色器将三条泡沫通道统一门控在 `WATER_OCEAN_FOAM == true && WATER_USE_FOAM == true`；而 `buildWaterMaterialFamily` 仅对 `ocean` 与 `river-to-ocean` 默认开启 `waterOceanFoam: true`，`lake`、`river`、`river-to-lake` 默认为 `false`。需要湖/河显示岸线或接触泡沫时需显式开启两者。
> 2. **`foamDepthMinimumM ≪ sceneDepthFoamWidthM`（反向相乘关系）**：岸线泡沫从 `0` 到 `sceneDepthFoamWidthM` 递减，最终还需乘以近岸边缘淡入 `depthFade = clamp(clearanceM / foamDepthMinimumM, 0, 1)`。默认 `foamDepthMinimumM` 为 `0.64 m`，若接近或大于 `sceneDepthFoamWidthM`，两条曲线会互相抵消导致岸线泡沫极淡。应将其保持在厘米级（如 `0.04 ~ 0.08 m`）。
> 3. **HDR 自发光语义与默认色**：`foamEmissiveColor` 默认为调试绿 `[0.28744, 1, 0.18782]`，启用泡沫时必须覆写；它是 **HDR 线性自发光附加项**（不是泡沫反照率），主体受光来自 `foamScatteringPerM`、哑光 `foamRoughness` 与天光/日光，切勿拉到接近 `1.0` 以免泡沫发光发飘。
> 4. **高度阈值公式与贴图孔隙率强耦合**：核心公式为 `foamPhase = pow(source, foamPower) * foamBoost`，`alpha = clamp(staticFoam + foamHeightBias - 1 + 2 * foamPhase, 0, 1)`（再经 `foamContrast` 拉伸）。**`EngineContent.water.textures.foam` 是高密度云雾贴图（约 85% 像素在 `0.6 ~ 1.0`，几乎无暗孔）**，直接套用高孔隙贴图的宽松阈值（如 `foamHeightBias: -0.18`、`foamPower: 0.45`、`CompressionMinimum: 0.04`）会把整片海面与浅滩糊成实心白漆。务必按贴图二选一配对：轻盈碎沫用高孔隙率多孔高度图 + 法线图（路径 A）；直接用内置贴图则须收紧阈值（路径 B）。
> 5. **三条通道独立调参（不要用全局泡沫参数压单一通道）**：三条泡沫通道共用同一套最终成型参数（`foamHeightBias`、`foamContrast`、`foamPower`、`foamBoost`、`foamAmount`）。应先按所选贴图定好共用质感，再各自独立调通道：若海浪白帽偏浓、连成贯穿波脊的长白带，只需**抬高 `surfaceCrestFoamCompressionMinimum`（截断平缓波脊，只留最陡浪尖）或降低 `surfaceCrestFoamAmount`**，切忌拉低全局 `foamHeightBias`（否则会把岸线和接触泡沫一起压淡）；岸线宽窄只调 `sceneDepthFoamWidthM`/`sceneDepthFoamAmount`，石头/木桩接触泡沫只调 `contactFoamAmount` 与 `contactFoam.strengthPerMps`。

### 自然海面与适度泡沫参考起点

以下代码给出 16 波多倍频微风海面与两套泡沫贴图配对起点，可按项目画风与场景尺度自由调整：

```ts
// 1) 自然多倍频海浪（16 波，sum(steepness) < 1.0）
const oceanWaves: WaterWaveSetSource = {
  kind: 'water-wave-set',
  waveSource: {
    kind: 'generated',
    seed: 1337,
    generatorId: SIMPLE_GERSTNER_WAVE_GENERATOR_ID,
    generatorVersion: SIMPLE_GERSTNER_WAVE_GENERATOR_VERSION,
    generatorConfig: {
      count: 16,
      randomness: 0.8,
      wavelengthMinM: 1.3,
      wavelengthMaxM: 19,
      wavelengthFalloff: 2,
      amplitudeMinM: 0.006, // 微缩/体素场景可整体按比例缩放
      amplitudeMaxM: 0.16,
      amplitudeFalloff: 2.5,
      windAngleDegrees: 35,
      directionAngularSpreadDegrees: 65,
      largeWaveSteepness: 0.0625,
      smallWaveSteepness: 0.03,
      steepnessFalloff: 1,
    },
  },
  depthMaskM: 0, // 同基准水面多水体拼接时保持 0，防河口波幅台阶
  maxWaveHeightM: 1.2, // 与 WaterBody.maxWaveHeightM 保持同步
  timeSource: 'scene-clock',
};

// 2) 共享基础光学（放在 root 上保证相连水域无色差硬边）
const oceanOpticalBase = {
  absorptionPerM: [0.26, 0.085, 0.045],
  scatteringPerM: [0.005, 0.016, 0.028],
  waterAlbedo: [0.85, 0.9, 0.93],
  roughness: 0.12,
  fresnelRoughness: 0.2,
  specular: 0.23,
  normalTilingM: 3.3,
  normalStrength: 0.22,
  distantNormalStrength: 0.25,
  refractionPixelNormalStrength: 1.04,
};

// 3A) 路径 A（推荐）：配高孔隙率多孔细胞泡沫高度图 + 配套法线图
const porousFoamPreset = {
  foamAmount: 0.95,
  foamRoughness: 0.72,
  foamEmissiveColor: [0.16, 0.17, 0.18],
  foamScatteringPerM: [0.35, 0.38, 0.42],
  foamPower: 0.55,
  foamBoost: 0.55,
  foamHeightBias: -0.22,
  foamContrast: 0.55,
  foamDepthMinimumM: 0.06,
  foamTextureBlendMinimum: 2,
  surfaceCrestFoamAmount: 0.5, // 内陆静湖/河可设为 0
  surfaceCrestFoamCompressionMinimum: 0.12, // 若白帽连成长条带，继续抬高此门槛
  surfaceCrestFoamCompressionRange: 0.16,
  sceneDepthFoamAmount: 0.85,
  sceneDepthFoamWidthM: 0.85,
};

// 3B) 路径 B：直接使用内置高密度 EngineContent.water.textures.foam
const stockTextureFoamPreset = {
  foamAmount: 0.65,
  foamRoughness: 0.72,
  foamEmissiveColor: [0.14, 0.15, 0.16],
  foamScatteringPerM: [0.32, 0.35, 0.38],
  foamPower: 0.95,
  foamBoost: 0.52,
  foamHeightBias: -0.48,
  foamContrast: 0.65,
  foamDepthMinimumM: 0.06,
  foamTextureBlendMinimum: 2,
  surfaceCrestFoamAmount: 0.42,
  surfaceCrestFoamCompressionMinimum: 0.15,
  surfaceCrestFoamCompressionRange: 0.2,
  sceneDepthFoamAmount: 0.65,
  sceneDepthFoamWidthM: 0.55,
};
```

### 水下渲染

- 在支持潜入的 `WaterBody` 上启用 `underwaterSettings` 并预加载 `underwater` 材质分支（`underwaterAbsorptionPerM`、`underwaterFogPerM`、`underwaterAmbientColor`、`underwaterScatterColor`、`underwaterBand*` 以及水底全反射临界角 `criticalAngleDot`、`refractionBottomAmount`）。
- 保持相机 `Camera.postProcessing` 为 `true`（关闭会将水下浸没重置为 `-0.01 m`），且相机 `near` 足够小（如 `<= 0.1 m`）防裁剪水线带。
- 视觉水下意图、浸没相交状态与音频浸没事件在引擎内部解耦。

## 地形衔接与多水体无缝拓扑

### 岸线与地形 Containment

- **让不透明地形裁剪水岸线，不要让水网格边缘与岸线齐平**：Gerstner WPO 会水平/垂直位移顶点，齐平边缘会拉开岸边黑缝并破坏岸线泡沫。应将湖泊边界、河道宽度/端帽与海洋岛屿挖空孔埋入高于 `baseHeightM + maxWaveHeightM` 的干地之下；湿侧河床与海底低于 `baseHeightM - maxWaveHeightM`，切勿在海岸外侧填平海底。
- **曲线河道沿 Hermite 采样刻蚀**：使用与 `WaterBody` 相同的样条切线细分采样刻蚀河床，不要按直线弦刻蚀。

### 多水体交界机理与两种正统接法

拼接 `lake`、`river`、`ocean` 需知晓 4 条底层规则：
1. **独立 `river` 无 Gerstner 波浪**：波浪上传跳过 `type === 'river'`；河流只在重叠 `lake` 或 `ocean` 形成 transition tile 时继承目标波浪。
2. **默认流速波浪遮罩**：`waveVelocityMaskThresholdMPerSec` 默认 `1.0 m/s`，按 `1 - clamp(speed / threshold, 0, 1)` 衰减过渡波浪，河速 `>= 1.0 m/s` 时交界处波浪归零。
3. **CPU WaterMesh 单 tile 双交集切分（`differenceD`）**：同一 CPU tile 内若河流同时碰到 `lake` 与 `ocean`，仅选优先级高的一侧，剩余 `differenceD(river, target)` 退化为无波河段，导致切到 CPU WaterMesh 后河口裂开。
4. **`transitionContinuity` 适用边界**：仅支持 **CPU WaterMesh** 且仅支持 **River 末端 → Ocean**，与 `zone.gpuMesh` 互斥。

| 架构模式 | 适用场景 | 关键拓扑与材质做法 |
|:--|:--|:--|
| **同基准水面模式**<br/>（GPU & CPU 双模式无缝） | 海湾、岛屿、河口、体素场景，或需要 **GPU/CPU WaterMesh 热切换**的场景 | ① 共享同一 `WaveSet` 与 `baseHeightM`，且设 **`depthMaskM: 0`**（或远小于交界两侧水深），防止不同水深引发波幅衰减台阶；<br/>② 让河道全程被 `lake` 或 `ocean` 覆盖（起点入湖、终点入海），并将隐藏在干地下的 `lake` 外轮廓与 `ocean` 挖空孔的共享边界**对齐到 `tileSizeM` 的精确整数倍**，根除 CPU `differenceD` 裂缝；<br/>③ 平水河流开 `waterWaves: true`、关 `waterVertexMapping: false` 防 `WaterInfo` 量化台阶；<br/>④ 调大 `waveVelocityMaskThresholdMPerSec` 或关闭冲突 transition 遮罩；若希望河口呈现干净的“河直接汇入海”，让 `river-to-ocean` 复用海洋光学并关闭 `waterFlowmap`/`waterTransitionOcean`。 |
| **跨高程流域模式**<br/>（仅 CPU WaterMesh） | 高山湖 → 坡降河 → `0 m` 海洋 | ① 省略 `zone.gpuMesh`；<br/>② 在 `body/river` 启用 `transitionContinuity: { target: 'ocean', endpoint: 'end', reachM, blendWidthM }`（`reachM > blendWidthM > 0`）；<br/>③ 在 `river-to-ocean` 上关闭冲突的 `waterFlowmap: false, waterTransitionOcean: false`。 |

## 进阶能力：查询、浮力、流体模拟与焦散

- **表面查询**：通过 `WaterSystem.queryBody`（或 `queryWaterBodySnapshot`）在世界 XZ 查询高度、法线、水深、浸没与流速；注意标志位依赖关系（`ComputeDepth`/`ComputeImmersionDepth` 隐含 `ComputeLocation`；`IncludeWaves` 需配合几何标志；`SimpleWaves` 依赖 `IncludeWaves`），河流无 Gerstner 查询波浪，须检查返回 `valid` 集合。已发布的 River Bake 网格通过 `publishBakedQueryGrid` 供查询消费。
- **浮力物理**：为刚体根实体挂载 `WaterPontoonSet`（`configurationVersion: 1`，1~32 个浮筒点，支持相对局部坐标或 Socket 绑定）；启用 `WaterBuoyancy.asyncEnabled` 与根实体 `useAsyncPath` 可切至 Worker 异步求解；订阅 `WaterBuoyancy.splashWakeEvents` 驱动飞溅与尾迹 VFX。
- **接触探针与局部流体**：给涉水石头、木桩、栈桥立柱和船体挂 `WaterContactProbeSet`，并通过 RenderFeature 注册 `createWaterFluidFeature({ contactFoam: { resolution, decayPerSecond, strengthPerMps } })`（DevKit 工程挂在 `devkitAppOptions.renderFeatures`）。动态涟漪与浅水场通过 `WaterFluidSimulation` 绑定 `water-simulation-recipe`（`system: 'fluid-simulation'`，推荐 `configurationVersion: 2`），用 `enqueueImpulse` 注入波纹并可选开启 `waveFoam`。
- **高级浅水、River Bake 与 World Ocean FFT**：通过 `water-advanced` Pack Recipe 接入（`createAdvancedSimulation`、`prepareWaterRiverBake`、`requestOceanPatch`）。World Ocean Patch 支持 `ocean-spectrum-fft/2` 与 `mode-projected-gravity/1`（入水 `entryWaveMultiplier`、航行 `surfaceTransportMultiplier`、`enqueueWaveImpulse`、`configureOceanPatchQueries` 残差浮力及 `configurationVersion: 2` 的 `visualNormalDetailFft`），材质侧经 `renderFeatureTextureSource` 与独立静态开关绑定。
- **焦散与共享 Gerstner 表面**：从 `@forgeax/engine/water/caustics` 引入 `createWaterGerstnerCausticsFeature` 与 `createWaterCausticsReceiverFeature`（追加焦散 Shader 根目录时保留 `...materialShaderSourceRoots()`）。自定义效果同步固定高度 Lake/Ocean 波面时，绑定 `waterGerstnerSurfaceSource` / `waterGerstnerSurfaceBindings` 并在 WGSL 中调用 `forgeax_material::water_waves::sampleWaterGerstnerSurface`。

## WaterMesh 运行时、切换与降级

- **CPU vs GPU WaterMesh**：省略 `zone.gpuMesh` 走 CPU 四叉树；设置 `zone.gpuMesh`（`supersampling` 1~8、`msaaSamples` 1/4、`occlusion`: `'disabled' | 'hzb' | 'precise' | 'hzb-precise'`）走 GPU 光栅化、遍历与 Indirect Draw。按 `MAX_WATER_MESH_TREE_NODES = 131_071` 合理搭配 `extentM`、`tileSizeM`、`tessellationFactor` 与 `farExtentM`/`farMeshBoundary`，避免近/远海切线贴脸。
- **能力探测、热切换与优雅降级**：GPU WaterMesh 需 `compute`、`storageBuffer`、`indirectDrawing`、`rgba16float` 可渲染与设备资源上限，引擎不会静默回退，应用层应显式闭环：
  1. 启动期用 `createWaterCapabilityReport` 与能力检查决定默认模式；
  2. 运行时通过 `assets.replace(zoneHandle, updatedZoneAsset)` 切换 `zone.gpuMesh`，禁止原地改写已加载资产；
  3. 监听 `app.onError` 并读取 `water-gpu-mesh` 诊断（本地宿主读 `renderer.inspect().featureDiagnostics`，Worker 宿主走 `execution.inspectRenderer`），失败时立即回退 `gpuMesh: undefined` 并在 UI 明确提示已降级，绝不黑屏或崩溃。
- **时间稳定性与热更新**：水体高频高光与多孔泡沫推荐配兼容 AA（如 `ANTIALIAS_TAA`，Deferred 与 MSAA 约束见 [`forgeax-engine-render-pipeline`](../forgeax-engine-render-pipeline/SKILL.zh-CN.md)）；`dev` 迭代中修改被 `.pack.ts` 引用的外部布局模块后，确认触发 Pack 重新 Cook。

## 验收与排障速查

### 浏览器视觉验收

交付前在真实浏览器确认（控制台 0 Error）：
1. **水面与光学**：水域完整覆盖、波浪自然无塑料棱脊、折射反射符合氛围、相连水体之间无硬矩形色差带。
2. **岸线与交界**：岸边、岛边及每一处湖/河/海交界无黑缝、无穿底、无水皮台阶。
3. **双模式一致（支持切换时）**：GPU 与 CPU WaterMesh 下均逐处检查交界，并确认降级分支正常显示 CPU 水面与明确提示。
4. **泡沫浓度与交互**：海面主体清晰呈现水色与波纹（白帽仅点缀浪峰，不整片发白如雪地）；岸线与障碍物泡沫多孔透水不糊成实心白带；水下/浮出、浮力、流体脉冲与焦散表现正常。

### 常见症状速查

| 现象 | 常见原因 | 解决方向 |
|:--|:--|:--|
| **海面塑料棱脊、波脊出现笔直发光白网格** | 手写波数过少且 `sum(steepness) >= 1.0`；`foamEmissiveColor` 在 HDR 下过高（接近 `1.0`）。 | 改用 `SIMPLE_GERSTNER_WAVE_GENERATOR_ID` 多倍频波谱（如 16 波，`sum(steepness) < 1.0`），压低 `foamEmissiveColor` 并校准白帽阈值。 |
| **海面大面积发白如雪地，或浅滩成实心白块** | 将多孔贴图的宽松阈值（`-0.18 / 0.45 / 0.04`）套在了高密度 `EngineContent.water.textures.foam` 上。 | 严格二选一配对：生成高孔隙率多孔泡沫高度图+法线图（路径 A），或使用内置贴图时改用路径 B 收紧阈值。 |
| **湖/河无泡沫，或泡沫发绿** | `lake`/`river`/`river-to-lake` 默认 `waterOceanFoam: false`；`sceneDepthFoamAmount` 默认 `0`；`foamEmissiveColor` 默认调试绿。 | 打开 `waterFoam: true, waterOceanFoam: true`，设置通道权重并覆写 `foamEmissiveColor`。 |
| **岸线泡沫极淡** | `foamDepthMinimumM` 接近或大于 `sceneDepthFoamWidthM`，`depthFade` 与 `depthFoam` 反向相乘互相抵消。 | 将 `foamDepthMinimumM` 降至厘米级（`0.04 ~ 0.08 m`）并远小于 `sceneDepthFoamWidthM`。 |
| **湖↔河或河↔海交界出现明显矩形色差/灰白平光块** | 相邻水体硬设了不同的 `absorptionPerM`/`scatteringPerM`/`roughness`；河流端点流速非零导致 `flowWeight` 从 `0→1` 硬跳变；`flowmapSpeed` 设成 `0.1+` 忽略着色器内部 `×100.0`。 | 在 `root` 统一基础光学系数；河流交界端点 `velocityMPerSec` 归 `0` 再沿河道平滑提速；`flowmapSpeed` 保持 `0.002 ~ 0.006`。 |
| **接触泡沫无响应或报 `mapping-conflict`** | 未挂载 `createWaterFluidFeature`、障碍物缺 `WaterContactProbeSet`，或各分支 `simulationLocationM`/`waveCaptureSizeM` 不一致。 | 挂载 `createWaterFluidFeature`，给所有涉水障碍物加探针并统一捕获映射。 |
| **岸边/岛边露黑缝** | 水体轮廓或海洋岛洞与可见水岸线齐平，被波浪横向拉裂。 | 将水体边界与岛洞向不透明干地内埋，高于 `baseHeightM + maxWaveHeightM`。 |
| **河口有缝/翘水皮，或切 CPU 模式河口裂开** | 独立 `river` 无波浪；`depthMaskM` 过大导致河海波幅衰减不等；流速超阈值；单 CPU tile 跨 `lake` 与 `ocean` 产生 `differenceD` 残片。 | 采用同基准水面模式（`depthMaskM: 0` + 共享 `WaveSet` + `tileSizeM` 整数对齐 + 平水河关 `waterVertexMapping`）或跨高程 CPU 模式（`transitionContinuity`）。 |
| **开启 `gpuMesh` 失败或黑屏** | 设备缺 compute/storage/indirect 能力、与 `transitionContinuity` 共存或未捕获失败回退。 | 启动期探测能力、避免互斥组合，捕获错误后通过 `assets.replace` 回退 CPU 并提示用户。 |

## 开源仓库参考链接（`forgeax/forgeax-engine`）

> [!NOTE]
> 通过 npm 安装的 `@forgeax/engine` 仅包含运行时包与随包附带的 `examples/lake` 最小示例，不包含 `apps/water/` 等 Demo 目录。本 Skill 正文面向独立游戏项目自洽；查阅源码或进阶 Demo 请访问开源仓库：

- 水体包契约与 Lake Starter：[packages/water/README.md](https://github.com/ForgeAX/forgeax-engine/blob/main/packages/water/README.md)、[packages/water/examples/lake](https://github.com/ForgeAX/forgeax-engine/tree/main/packages/water/examples/lake)
- 材质族默认参数与开关：[packages/water/src/material-family.ts](https://github.com/ForgeAX/forgeax-engine/blob/main/packages/water/src/material-family.ts)
- 水体网格、连续性与节点预算：[packages/water/src/water-mesh.ts](https://github.com/ForgeAX/forgeax-engine/blob/main/packages/water/src/water-mesh.ts)、[packages/water/src/water-mesh-budget.ts](https://github.com/ForgeAX/forgeax-engine/blob/main/packages/water/src/water-mesh-budget.ts)
- Render 侧 WaterInfo / GPU WaterMesh / 高级水体 ABI：[packages/render/README.md](https://github.com/ForgeAX/forgeax-engine/blob/main/packages/render/README.md)
- 开源水体参考 Demo：
  - 跨高程流域（湖→河→海 + `transitionContinuity`）：[apps/water/water-mesh](https://github.com/ForgeAX/forgeax-engine/tree/main/apps/water/water-mesh)
  - 反射 / 折射 / 焦散 / 水下：[apps/water/r3-slw-reflection-underwater](https://github.com/ForgeAX/forgeax-engine/tree/main/apps/water/r3-slw-reflection-underwater)
  - 同步浮力与泡沫：[apps/water/r4-buoyancy-foam](https://github.com/ForgeAX/forgeax-engine/tree/main/apps/water/r4-buoyancy-foam)
  - 同水位河口 + GPU WaterMesh + 异步浮力：[apps/water/r5-gpu-mesh-async-pontoons](https://github.com/ForgeAX/forgeax-engine/tree/main/apps/water/r5-gpu-mesh-async-pontoons)
  - 局部动态流体（Ripple / Shallow）：[apps/water/r6-legacy-rt-fluid](https://github.com/ForgeAX/forgeax-engine/tree/main/apps/water/r6-legacy-rt-fluid)
  - 高级浅水 / River Bake / World Ocean FFT：[apps/water/r7-advanced-shallow-bake-fft](https://github.com/ForgeAX/forgeax-engine/tree/main/apps/water/r7-advanced-shallow-bake-fft)
  - 综合海岸验收（16 波海面标定与多孔泡沫纹理）：[apps/water/r8-integration-acceptance](https://github.com/ForgeAX/forgeax-engine/tree/main/apps/water/r8-integration-acceptance)
