**语言**：[English](SKILL.md) · **简体中文**

> [!NOTE]
> 本文供人阅读；工具入口为英文 `SKILL.md`。

# forgeax-engine-assets

## 资产权威与 GUID 标识

Pack 源码（`*.pack.ts` / `*.pack.json`）及外部源文件与 `.meta.json` 是作者权威；Import 与原生 Cooker 生成校验产物，DDC 是可丢弃缓存，Catalog 是运行时投影。

- 确定性 GUID 由 `AssetGuid.format(AssetGuid.derive(packageId, sourceKey))`（`@forgeax/engine/pack/source`）派生。
- `sourceKey` 的每一段都须使用**小写 kebab-case**（如 `'mesh/stone-bridge'`、`'material/wet-stone'`、`'plugin/engine'`）。
- 运行时通过 `assets.load(guid, kind)` 按 GUID 加载，并在插件 `ctx.effect` 清理阶段调用 `assets.release(handle)`。
- 游玩期动态生成的网格/贴图/材质用 `assets.create(...)` 创建并在 `ctx.effect` 释放；禁止每帧分配新句柄。

## 引擎内置内容库（Engine Content）

引擎内置资产位于 `@forgeax/engine/content`（`packages/engine/content/assets/`），在 `forge.json` 中挂载：

```json
{
  "assetLibraries": ["@forgeax/engine/content"]
}
```

从 `@forgeax/engine/content`（基础库，零水体依赖）或 `@forgeax/engine/water/content`（水体可选域）导入稳定 GUID：

| 目录 | 导出 | 内置资产 |
|:--|:--|:--|
| 基础网格 | `EngineContent.meshes` | `cube`、`sphere`、`cylinder`、`cone`、`torus`、`capsule`、`plane`、`quad`、`nine-slice-quad`、`triangle`（单位 `[-0.5, 0.5]` 尺寸） |
| 默认材质与棋盘格 | `EngineContent.materials.default`、`EngineContent.textures.checker`、`EngineContent.samplers.checker` | 带 mip 的棋盘格 Standard 材质、贴图与 16x 各向异性重复采样器 |
| 入门音效 | `EngineContent.sounds` | `jump`、`land`、`step-1`、`step-2`、`step-3`、`pickup`、`confirm`、`cancel`、`hit`、`error`（`kind: 'audio'`） |
| 体积云 | `EngineContent.clouds` | `material`（对齐 UE `M_SimpleVolumetricCloud` 的内置 3D 程序化云母材质）与 4 套预设实例 `cumulus`、`stratocumulus`、`overcast`、`wispy`，以及参数契约 `SIMPLE_VOLUMETRIC_CLOUD_PARAMETERS` |
| 水体（可选） | `WaterContent`（`@forgeax/engine/water/content`） | `materials`（`ocean`、`ocean-surf`、`lake`、`river`、`far`、`water-info`、`underwater`、`*-lod`）、GPU 生成 `textures`（`normal`、`foam`、`foam-normal`、`surf-foam`、`river-diffuse`、`river-normal`、`noise`、`volume-noise`、`impulse-noise`）与 `sampler` |

内置库源码只读；如需魔改源码请拷贝到项目资产根目录。错误码：`project-asset-library-unresolved`（依赖/绑定缺失）、`project-asset-library-invalid`（清单 `assetRoot` 无效）。

## ScriptablePack 创作路由

ScriptablePack（`*.pack.ts`）导出 `definePack({ schemaVersion: '2.0.0', packageId, name, plugins?, sceneComponents?, build })`：
- 导出 `engine` / `build` 根插件时设 `plugins: true`，并在 `forge.json#roots` 绑定对应派生 GUID。
- 在 `sceneComponents` 中注册 `SceneAsset` 序列化用到的全部 ECS 组件。
- 程序化贴图：`albedo`/`emissive` 用 `colorSpace: 'srgb'`，`normal`/`metallicRoughness`/`occlusion` 用 `'linear'`，并开启 `mips: true`。
- 无字节 GPU 生成贴图：使用 `gpuTextureOutputs`（`@forgeax/engine/pack/source`）。
- 用 `pnpm exec forgeax asset verify --json` 与 `asset list --json` 校验资产闭包。

<a id="view-pack-parameters"></a>
## View Pack 参数

在 `definePack` 中声明可编辑的 `parameters`（标量、布尔、向量、颜色、枚举）与确定性字面量默认值，供 ForgeAX View 实时调节并在 `build({ values })` 中接收校验后的参数值。

<a id="volumetric-cloud-assets"></a>
## 体积云资产

可直接将 `EngineContent.clouds` 挂载到 `VolumetricCloudLayer`（无需手写 WGSL），或基于 `EngineContent.clouds.material` 创建参数覆盖实例：
- 直接使用内置预设：`{ material: EngineContent.clouds.material, materialInstance: EngineContent.clouds.cumulus }`（亦可选 `stratocumulus`、`overcast`、`wispy`）。
- 覆盖内置云材质参数：`Materials.volume.cloudInstance({ material: EngineContent.clouds.material, parameters: SIMPLE_VOLUMETRIC_CLOUD_PARAMETERS, overrides: { coverage: 0.6, extinctionPerMeter: 0.005 } })`。
- 自定义 WGSL 云程序：`Materials.volume.cloud({ model: { kind: 'program', source: 'cloud.wgsl' }, parameters })`，`cloud.wgsl` 放在同级目录。

组件字段与边界见 [渲染管线：体积云](../forgeax-engine-render-pipeline/SKILL.zh-CN.md#volumetric-clouds)；四贴图采样云程序见 [云贴图创作](../forgeax-engine-cloud-authoring/SKILL.zh-CN.md)。

## 灯光与材质资产

- `MaterialAsset`：`Materials.standard` / `surface` / `unlit` / `decal` / `postProcess` / `lightFunction` -> 烘焙产物 -> `assets.load(guid, 'material')` -> `MeshRenderer.materials`。
- `SpotLight` / `PointLight` / `RectAreaLight` 的 `iesProfile` 为构建期烘焙的 `IesProfileAsset`（无运行时解析器）；`cookie` / `sourceTexture` 为普通 2D `TextureAsset`。
- 故障恢复：查看错误 `.code`/`.detail`/`.hint` 或 `asset inspect <guid> --json`，回到生产者源修复并重烘焙，避免应用侧兜底。
