**语言**：[English](SKILL.md) · **简体中文**

> [!NOTE]
> 本文供人阅读；工具入口为英文 `SKILL.md`。

# forgeax-engine-material

## 快速开始：创作、烘焙与加载

在 Pack 中用 `Materials.*`（`@forgeax/engine/render`）声明 `MaterialAsset`，运行时通过 `await assets.load(materialGuid, 'material')` 加载并绑定到 `MeshRenderer.materials`，在插件 `ctx.effect` 清理阶段释放调用方句柄。参考示例见 [`material-assets.ts`](../../packages/engine/examples/material-assets.ts)。

`@forgeax/engine/content` 提供的内置材质：
- 默认棋盘格 Standard 材质：`EngineContent.materials.default`。
- 内置体积云母材质与预设：`EngineContent.clouds`（见 [`forgeax-engine-render-pipeline`](../forgeax-engine-render-pipeline/SKILL.zh-CN.md#volumetric-clouds)）。
- 内置水体材质族与预设：`WaterContent.materials`（`@forgeax/engine/water/content`，见 [`forgeax-engine-water`](../forgeax-engine-water/SKILL.zh-CN.md)）。

## 材质域工厂

| 消费者 | 工厂（`@forgeax/engine/render`） | 说明 |
|:--|:--|:--|
| PBR 网格 | `Materials.standard({ ... })` / `Materials.surface({ shadingModel, ... })` | 数值元组为线性 RGB（sRGB 十六进制用 `Materials.srgb` 或 `color.linearRgb`） |
| 非 PBR 表面 | `Materials.unlit` / `matcap` / `normal` / `lambert` | 无光或风格化表面 |
| 贴花 | `Materials.decal({ baseColor, baseColorTexture, normalTexture, roughnessTexture, ... })` | 由 `ProjectedDecal` 消费 |
| 体积云 | `Materials.volume.cloud({ model, parameters })` 与 `Materials.volume.cloudInstance({ material, parameters, overrides })` | 由 `VolumetricCloudLayer` 消费 |
| 全屏后处理 | `Materials.postProcess({ module, reads: ['color', 'depth'] })` | 按顺序挂入 `Camera.postEffects` |
| 光照函数 | `Materials.lightFunction({ module, parameters, values })` | 调制直接光分布 |

## Standard PBR 槽位与贴图坐标

- 贴图值结构：`{ texture: guid, sampler: guid, coordinates?: { set: 0 | 1, transform: { offset: [u, v], scale: [su, sv], rotation: rad } } }`。
- 色彩空间：`baseColorTexture` 与 `emissiveTexture` 使用 `'srgb'`；`normalTexture`、`metallicRoughnessTexture`（G = 粗糙度，B = 金属度）、`occlusionTexture`（R）与各类遮罩使用 `'linear'`。
- 透明与混合：`alphaMode: 'opaque' | 'mask' | 'blend'`、`alphaCutoff`、`doubleSided`、`blendMode`（`'normal'` / `'additive'` / `'premultiplied'`）。
- `Points` 支持顶点色（`RGB`/`RGBA`）及点尺寸/形状；`Lines` 不支持顶点色。

## 着色模型与物理扩展

通过 `Materials.surface({ shadingModel, ... })` 选择原生着色模型：
- `default-lit`：标准金属/粗糙度 PBR。
- `unlit`：不受光照影响的自发光/漫反射输出。
- `clear-coat`：清漆层（`clearcoat`、`clearcoatRoughness`）。
- `two-sided-foliage`：双面植被背光透射（`diffuseTransmission`）。
- `cloth`：织物绒毛（`clothWeight`、`sheenColor`、`sheenRoughness`）。
- `subsurface`：不透明蜡/玉次表面背光（`subsurfaceColor`、`subsurfaceOpacity`）。
- `thin-translucent`：单层有色玻璃（`transmittanceColor`、`surfaceCoverage`、`coatingOpacity`）。
- `hair`：发片模型（`alphaCutoff`、`roughness`、`backlit`）。
- `eye`：角膜折射（`baseColorTexture`、`irisRegion`、`irisDepth`）。
- Standard 物理开关：`clearcoat`、`sheen`、`anisotropy`、`iridescence`、`transmission`、`diffuseTransmission` 通过 `staticSwitches: { <feature>: true }` 开启。
- **自定义 WGSL 表面模块**：通过 `surfaceModule` 传入；可选 `deform_vertex` 同时运行于颜色与阴影 Pass；可选 `finish_surface` 为前向专属钩子，不透明自定义材质须配 `forwardOnly: true`。

## 光照、阴影与可见性边界

- **光照单位**：`DirectionalLight.intensity` 为 lux；`PointLight` / `SpotLight` 为 candela（`I / d^2` 与范围衰减窗口 `clamp(1 - (d / range)^4, 0, 1)^2`）；`color` 为线性 RGB；相机 `exposure` 仅在色调映射输出阶段生效。
- **阴影偏移**：平行光/聚光灯 `depthBias` 为归一化深度偏移（默认 `0.00001`），非米制。
- **可见性**：可见性归渲染/场景组件（`RenderVisibility` / `ShadowParticipation`），不属于材质字段。
- **Three.js 兼容层说明**：`@forgeax/engine/three` 不支持自定义 `Material.onBeforeCompile`（返回 `three-migration-required`），自定义着色请使用原生 `MaterialAsset` / WGSL 模块。

## 排查清单

1. **贴图不显示/全白**：确认贴图与采样器已解析为有效 GUID，且 `colorSpace` 与贴图格式一致（`rgba8unorm-srgb` vs `rgba8unorm`）。
2. **表面全黑**：确认场景存在 `DirectionalLight` 与/或 `Skylight`（或 `Atmosphere`），检查线性 `baseColor` 与 `metallic`。
3. **无阴影**：确认 `DirectionalLight.castShadow: true`、`ShadowParticipation.cast !== false` 及自定义材质包含 `ShadowCaster` Pass。
4. **烘焙/渲染异常**：先查看 `.code`/`.detail`/`.hint` 或 `forgeax asset inspect <guid> --json` 回到源头修复；着色结果不明时用 [`forgeax-engine-rhi-debug`](../forgeax-engine-rhi-debug/SKILL.zh-CN.md) 抓帧分析。
