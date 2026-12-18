**语言**：[English](SKILL.md) · **简体中文**

> 本文供人阅读；工具入口为英文 `SKILL.md`。

# forgeax-engine-render-pipeline

## 快速契约

渲染组件从 `@forgeax/engine/render` 导入，`Transform` 从 `@forgeax/engine/scene` 导入。1 世界单位 = 1 米（`+Y` 向上）；数值颜色元组为线性 RGB（sRGB 十六进制通过 `@forgeax/engine/math` 的 `color.linearRgb(0xRRGGBB)` 转换；Pack 参数默认值保持线性 `[r, g, b]` 字面量）。

| 实体 | 组件与默认值 | 边界与语义 |
|:--|:--|:--|
| 相机 | `Transform` + `Camera { fov }`（垂直弧度，严格在 `(0, Math.PI)` 内；角度转弧度用 `deg * Math.PI / 180`；`near` 0.1、`far` 2000） | 每个 World 仅一个主 `Camera`，多相机触发 `render-system-multi-camera`（多视角请用 `CameraView`） |
| 太阳光 | `DirectionalLight { direction, intensity, castShadow }`（`direction` 必填，`intensity` 单位 lux 默认 `1`，`castShadow` 默认 `false`） | 首个开启 `castShadow`（否则首个）的平行光负责 CSM 与太阳通道；`Atmosphere` 依赖一盏主平行光 |
| 局部光 | `Transform` + `PointLight` / `SpotLight`（`intensity` 单位 candela，`I / d^2`，`decay` 默认 `2`，`range` 默认 `Infinity`；聚光含 `direction`、`innerConeDeg`/`outerConeDeg`） | `StandardProfile.lightCount`（1..1024，默认 1024）共享分簇光照路径 |
| 环境光 / IBL | `Skylight { color, intensity, equirect?, groundColor? }` | 辐射亮度单位（对齐 UE `SkyLight`）；配合 `Atmosphere` 时实时捕获物理天空，无 `Atmosphere`/`equirect` 时按纯色 `color * intensity` 均匀照射 |
| 物理大气 | `Atmosphere { rayleighScattering?, mieScattering?, mieAbsorption?, mieAnisotropy?, mieScaleHeight?, multipleScattering?, aerialPerspectiveDistanceScale?, backgroundOnly? }` | 物理天空、大气透视与实时 `Skylight` 捕获（需单采样 HDR 相机） |
| 雾效 | `Fog { mode, color, density, start, end, heightFalloff, maxOpacity, skyOpacity, sunScatter }` | `FogModeValue.linear` / `exp` / `exp2`；同时作用于不透明、透明与 Single-Layer Water |
| 网格 | `Transform` + `MeshFilter { assetHandle }` + `MeshRenderer { materials: [handle] }` + 可选 `Instances` / `ShadowParticipation` | 句柄来自 `assets.load(guid, kind)` |

- **渲染路径**：`StandardProfile.renderPath` 默认 `'forward'`（`'auto'` 在满足存储缓冲、6 MRT 与延迟附件预算时选择 `'deferred'`）；在 DevKit 托管应用中通过启动期 `devkitAppOptions.configuration` 配置 `settings.rendering.renderPath`。
- **硬件 GI**：`StandardProfile.gi: { mode: 'lumen-hwrt' }` 仅原生 Rust wgpu + `EXPERIMENTAL_RAY_QUERY` + TLAS 可用；浏览器 WebGPU/WebGL2/Dawn 自动回落至 `effectiveMode: 'off'`（见 `renderer.inspect().gi`）。
- **所有权**：`RenderPipeline.build` 只声明类型化图拓扑；编译、热替换、执行、回收与每帧单次 `queue.submit()` 归 `Renderer` 独占。

<a id="volumetric-clouds"></a>
## 体积云

体积云需要单采样 HDR `Camera`、`Atmosphere`、`DirectionalLight` 与每个 World 一个 `VolumetricCloudLayer`。

### 引擎内置云资产（零手写 WGSL）

在 `forge.json` 挂载 `"assetLibraries": ["@forgeax/engine/content"]`，从 `@forgeax/engine/content` 引用 `EngineContent.clouds`：
- **内置母材质**：`EngineContent.clouds.material`（对齐 UE `M_SimpleVolumetricCloud` 的 3D Perlin-Worley 基础造型 + 3D Worley 细节侵蚀 + 高度/密度自遮蔽 AO）。
- **内置预设实例**（`cloud-material-instance`）：`EngineContent.clouds.cumulus`、`EngineContent.clouds.stratocumulus`、`EngineContent.clouds.overcast`、`EngineContent.clouds.wispy`。
- **基于内置母材质自定义参数**：在 Pack 中调用 `Materials.volume.cloudInstance({ material: EngineContent.clouds.material, parameters: SIMPLE_VOLUMETRIC_CLOUD_PARAMETERS, overrides })`：
  - `extinctionPerMeter`（`m^-1`，`[0, 0.2]`，默认 `0.006`）
  - `coverage`（`[0, 1]`，默认 `0.5`）
  - `weatherScaleMeters`（`m`，`[1000, 200000]`，默认 `18000`）
  - `shapeScaleMeters`（`m`，`[200, 40000]`，默认 `2400`）
  - `detailScaleMeters`（`m`，`[50, 10000]`，默认 `520`）
  - `erosionStrength`（`[0, 1]`，默认 `0.38`）
  - `anvilBias`（`[0, 1]`，默认 `0.15`）
  - `albedo`（线性 RGB `vec3`，默认 `[0.95, 0.95, 0.96]`）
  - `ambientOcclusion`（`[0, 1]`，默认 `0.5`）
  - `detail`（静态开关 `boolean`，默认 `true`）

### 自定义 WGSL 云程序与 `VolumetricCloudLayer` 校验边界

如需完全自定义 WGSL，用 `Materials.volume.cloud({ model: { kind: 'program', source: 'cloud.wgsl' }, parameters })`，同级 `cloud.wgsl` 导出 `fn evaluateCloudMedium(context: CloudMediumContext, params: CloudParameters) -> CloudMediumSample`。以下结构体由引擎预声明（禁止重复声明）：
- `CloudMediumContext`：`{ positionMeters: vec3<f32>, heightFraction: f32, sampleDxMeters: vec3<f32>, sampleDyMeters: vec3<f32>, cameraRelativeMeters: vec3<f32>, windOffsetMeters: vec3<f32> }`
- `CloudMediumSample`：`{ extinctionPerMeter: f32, albedo: vec3<f32>, emissivePerMeter: vec3<f32>, materialAO: f32 }`

四贴图采样云程序见 [云贴图创作](../forgeax-engine-cloud-authoring/SKILL.zh-CN.md)。

对齐 UE 的 `VolumetricCloudLayer` 核心字段与提取校验边界（越界即报错并给出 `detail.field`）：
- 几何与风移：`material`、`materialInstance`、`enabled`、`bottomMeters`（`> 0`，默认 `5000`）、`thicknessMeters`（`> 0`，默认 `10000`）、`windOffsetMeters`、`viewSampleCountScale`（`> 0`，默认 `1`）、`stopTransmittance`（`(0, 1]`，默认 `0.005`）。
- 光照与散射：
  - `phaseG`、`phaseG2`：有限且严格在 `(-1, 1)` 内（默认 `0.15`、`-0.2`）
  - `phaseBlend`、`msContribution`、`msOcclusion`、`msEccentricity`：有限且在 `[0, 1]` 内
  - `multiScatteringOctaves`：整数 `[0, 2]`（默认 `2`）
  - `atmosphereTransmittanceMode`：`0` 或 `1`；`enableDistantSkyLightSampling`：`boolean`
- 阴影：`selfShadow`、`shadowSamples`（`[1, 64]`）、`shadowDistanceMeters`（`>= 0`）、`shadowMode`（`0` 二次光线步进、`1` Beer 阴影图）、`castCloudShadows`、`shadowExtentMeters`、`shadowResolution`、`shadowStrength`、`surfaceShadowStrength`、`atmosphereShadowStrength`。

## 水体

湖泊、河流、海洋、Single-Layer Water 光学、内置 `WaterContent`、泡沫、水下视角、浮力、挖空与焦散见 [ForgeAX 水体指南](../forgeax-engine-water/SKILL.zh-CN.md)。

<a id="directional-shadow-entry"></a>
## 平行光阴影入口

在 `DirectionalLight` 上开启 `castShadow: true`，选择 `shadowFilter: DirectionalShadowFilterValue.<mode>`（`pcf` / `pcssLow` / `pcssMedium` / `pcssHigh`）、`cascadeCount`（`1..4`）、`shadowDistance`（米）、`mapSize`、`contactShadowLength`、`sourceAngle`（度）及 `perPixelAtmosphereTransmittance`。
- 平行光与聚光灯的 `depthBias` 为归一化深度偏移（默认 `0.00001`），非米制偏移。
- 单个实体的投射/接收开关通过 `ShadowParticipation { cast, receive }` 控制。

<a id="camera-and-built-in-pipelines"></a>
## 相机与内置后处理管线

在相机实体配置：
- **色调映射与曝光**：`tonemap`（`TONEMAP_NONE`、`TONEMAP_ACES_FILMIC`、`TONEMAP_AGX`）、`exposure`（线性乘数）。
- **抗锯齿**：`antialias`（`ANTIALIAS_NONE` / `_FXAA` / `_SMAA` / `_MSAA` / `_MSAA_FXAA` / `_TAA` / `_TSR`）。注意：`Atmosphere` 与 `VolumetricCloudLayer` 要求单采样 HDR 相机（`FXAA`/`SMAA`/`TAA`/`TSR`）。
- **泛光（Bloom）**：`bloom: BLOOM_ENABLED`、`bloomQuality`、`bloomThreshold`、`bloomIntensity`、`bloomRadius`、`bloomSmoothWidth`；用 `forgeax dev look --view luminance` 检查阈值前后亮度分布。
- **环境光遮蔽与反射**：`AmbientOcclusion`、`ScreenSpaceReflection`、`PlanarReflection`、`ReflectionProbe`。
- **镜头特效与自定义后处理**：`DepthOfField`、`LensFlare`、`LightShafts`、`BarrelDistortion`，以及通过 `Camera.postEffects` 挂载的 `Materials.postProcess` 句柄。

## 进阶渲染特性与排查

- **局部体积雾**：`VolumetricFog` + `VolumetricFogVolume`。
- **OIT / 地形 / 布料与肌肉**：地形见 `@forgeax/engine/terrain`；布料/肌肉通过 `projectConfiguration.renderFeatures` 注册 `createClothFeature()` / `createFleshFeature()`。
- **离屏渲染目标**：使用 `Renderer.draw({ source, camera, targetWrite })`；6 面 HDR 立方体环境通过 `prepareRenderTargetEnvironment` + `RenderTargetEnvironment` 接入。
- **渲染排错**：使用 [`forgeax-engine-rhi-debug`](../forgeax-engine-rhi-debug/SKILL.zh-CN.md) 抓取并回放真实 GPU 帧。
