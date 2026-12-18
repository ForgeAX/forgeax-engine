**语言**：[English](SKILL.md) · **简体中文**

> 本文供人阅读；工具入口为英文 `SKILL.md`。

# ForgeAX 水体创作指南

## 快速接入必检项

水体是按需启用的 App 附加模块（统一采用 **米制 `meters`、`XZ` 水平面、`+Y` 向上**）。未启用时不加载水体解码器，也不调度水体 Pass。接入只需三项：

1. **在 `forge.json` 挂载引擎内置内容库**：
   - `"assetLibraries": ["@forgeax/engine/content"]`（提供 `WaterContent.materials` 与 `WaterContent.textures`）。
   - `roots.engine` 与 `roots.build` 须由 `packageId` + 小写 kebab-case 键（`'plugin/engine'`、`'plugin/build'`）派生；可用 `pnpm exec forgeax asset plugin inspect --json` 核对。
2. **启用水体附加模块**：
   - DevKit Pack 项目：在 build 根插件提供 `ctx.provide('devkitAppOptions', { water: true })`。
   - 编程式浏览器 App：`createApp(canvas, { water: appWater })`（`appWater` 来自 `@forgeax/engine/water/app`）。
3. **在 `definePack.sceneComponents` 注册组件**：包含 `Transform`、`WaterZoneInstance`、`WaterBodyInstance`（`@forgeax/engine/scene`）以及场景用到的灯光、相机、网格组件。

| 需求 | 主入口 API | Facade |
|:--|:--|:--|
| 内置水体材质与贴图 | `WaterContent.materials`（`ocean`、`ocean-surf`、`lake`、`river`、`far`、`water-info`、`underwater`、`*-lod`）、`WaterContent.textures`、`WaterContent.sampler` | `@forgeax/engine/water/content` |
| 自定义光学/泡沫材质族 | `buildWaterMaterialFamily(pkgId, prefix, values, options)` + `waterMaterialFamilySlots(familyOrGuids, type)` | `@forgeax/engine/water` |
| 烘焙 Zone / WaveSet / Body | `buildWaterPackOutputs({ ... }, { packageId })` 与 `WaterZoneInput` / `WaterWaveSetInput` / `WaterBodyInput` | `@forgeax/engine/water` |
| 干船坞/隧道/船舱挖空 | `WaterExclusionVolume`、`WaterExclusionMode` | `@forgeax/engine/scene` |
| 浮力与水面/流速查询 | `WaterPontoonSet`、`WATER_SYSTEM_RESOURCE`、`WATER_BUOYANCY_RESOURCE` | `@forgeax/engine/scene`、`@forgeax/engine/water` |
| 接触尾流与浅水流体 | `WaterContactProbeSet`、`WaterFluidSimulation` | `@forgeax/engine/scene`、`@forgeax/engine/water` |
| 海洋 FFT、河道烘焙、焦散 | `WATER_OCEAN_FFT_RESOURCE`、`encodeWaterRiverBakeTexture`、`createWaterGerstnerCausticsFeature` | `@forgeax/engine/water/render`、`@forgeax/engine/water/caustics` |
| 运行时诊断 | `inspectWaterScene`、`inspectWaterRenderCapabilities` | `@forgeax/engine/water/scene`、`@forgeax/engine/water/render` |
| 纯装饰性水体/液体摆件 | `Materials.surface` / 内置 `single-layer-medium` | [`forgeax-engine-material`](../forgeax-engine-material/SKILL.zh-CN.md) |

## 内置资产与对齐 UE 的精简创作契约

`WaterContent`（`@forgeax/engine/water/content`）随 `@forgeax/engine/content` 提供开箱即用的内置水体材质与 GPU 生成贴图（`normal`、`foam`、`foam-normal`、`surf-foam`、`river-diffuse`、`river-normal`、`noise`、`volume-noise`、`impulse-noise`）。

### 路径 1：零自定义材质起步（直接使用内置 `WaterContent`）

`buildWaterPackOutputs` 会自动将对齐 UE 默认值的精简输入（`WaterZoneInput`、`WaterWaveSetInput`、`WaterBodyInput`）规范化为严格运行时资产：
- 省略 `WaterBodyInput` 材质槽时，自动填充 `waterMaterialFamilySlots(WaterContent.materials, body.type)`（也可显式传 `waterMaterialFamilySlots(WaterContent.materials, 'ocean')` 或 `WaterContent.materials['ocean-surf']`）。
- `WaterZoneInput` 仅必填 `{ kind: 'water-zone', extentM: { spanXM, spanZM } }`；省略的 `tileSizeM`、`tessellationFactor`（`6`）、`lodScale`（`1`）、`waterInfo`（`256×256 rgba16f`）及 `farMaterialGuid`（配 `farExtentM` 时默认 `WaterContent.materials.far`）均自动补全。
- `WaterWaveSetInput` 只需 `waveSource: { kind: 'generated', seed }` 及局部 `generatorConfig` 覆盖；自动补齐 `SIMPLE_GERSTNER_WAVE_GENERATOR_ID`、默认波谱、`depthMaskM`、`timeSource: 'scene-clock'`，并把 `maxWaveHeightM` 同步到关联水体。
- `WaterBodyInput`：`ocean` 不写 `spline` 即生成连续无洞大洋，写闭合 `spline` 即挖出岛屿内部；`lake`/`river` 样条点只需 `{ positionM: [x, y, z] }`。

### 路径 2：自定义光学与泡沫材质族（`buildWaterMaterialFamily`）

需要覆盖 Single-Layer Water 光学、法线或泡沫参数时使用 `buildWaterMaterialFamily(packageId, prefix, values, options)`：
- `options.stockTextures: true`：未显式提供的贴图槽自动绑定 `WaterContent.textures` + `WaterContent.sampler`。
- `options.staticSwitches`：在根材质覆盖静态开关（如 `waterReflections`、`waterSsr`、`waterRefraction`、`waterWaves`）。
- `options.branchStaticSwitches` 与 `options.branchValues`：直接按分支覆盖（如 `ocean`、`far`、`hlod`、`lake`、`river`、`underwater`），无需手动遍历改写 `outputs`；无效分支键在 Pack 构建期即 fail-fast 报错。

## Single-Layer Water 光学、波浪与泡沫契约

- **单位（`m^-1`）**：`absorptionPerM` 与 `scatteringPerM` 为每米倒数光学系数；穿行距离 `d` 米的透射率为 `exp(-(absorptionPerM + scatteringPerM) * d)`。
- **大气透视与雾效**：Single-Layer Water 前向与延迟表面均会应用大气透视（`apply_transparent_aerial`）与场景 `Fog`（`apply_view_fog`），与地形和远景地平线保持一致。
- **低太阳角与背光波面**：SLW 体积散射与波峰背光次表面散射在所有波浪坡度上连续求值（无 `dot(n, l) <= 0` 硬截断），方向光落至海平面以下时平滑衰减至 0。
- **波谱约束**：`SIMPLE_GERSTNER_WAVE_GENERATOR_DEFAULTS` 保证 `sum(steepness) < 0.75` 以防波峰自交；`maxWaveHeightM` 须覆盖波幅总和。
- **泡沫驱动**：
  - `sceneDepthFoamAmount` + `sceneDepthFoamWidthM`：基于不透明深度快照的岸线/障碍接触泡沫。
  - `surfaceCrestFoamAmount` + `surfaceCrestFoamCompressionMinimum` / `surfaceCrestFoamCompressionRange`：波峰压缩白沫。
  - `waterFoamTexture` / `waterFoamNormalTexture`：泡沫纹理（内置 `WaterContent.textures.foam` / `'surf-foam'` 或自定义贴图）。
- **水下后处理**：相机 Y 低于解析水面高度时自动触发，消费 `underwaterPostProcessMaterialGuid` 与 `underwaterSettings`（`enabled`、`priority`、`blendRadiusM`、`blendWeight`、`maxDepthM`）。

## 扩展能力与排查

- **多水体流域**：`river` 可通过 `riverToLakeTransitionMaterialGuid` / `riverToOceanTransitionMaterialGuid` 与湖/海衔接；重叠处 `overlapPriority` 大者优先。
- **自定义 WGSL 钩子**：通过 `surfaceModule` / `deformationModule` / `branchModules` 注入。
- **3D OBB 挖空**：挂载 `WaterExclusionVolume`（`mode`、`centerM`、`halfExtentsM`、`waterBodies`）。
- **浮力与查询**：挂载 `WaterPontoonSet`；用 `WATER_SYSTEM_RESOURCE` 查询高度、水深与流速。
- **排查与跨技能路由**：运行时状态用 `inspectWaterScene(world)`；Pass 级像素排查见 [`forgeax-engine-rhi-debug`](../forgeax-engine-rhi-debug/SKILL.zh-CN.md)；天空/HDR/SSR 见 [`forgeax-engine-render-pipeline`](../forgeax-engine-render-pipeline/SKILL.zh-CN.md)。
