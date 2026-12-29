**语言**：[English](SKILL.md) · **简体中文**

> [!NOTE]
> 本文供人阅读；工具入口为英文 `SKILL.md`。代码示例保持原文。

# ForgeAX Engine 创作指南

## 快速开始

**尽快进入编码**：只打开当前任务真正需要的 **2–3 篇**单特性文档（**不要**批量通读 `feature-catalog.md` 中的所有文档），并将符号查询合并为 **1–2 次** `pnpm exec forgeax api "Sym1,Sym2,..."` 调用（或使用 `pnpm exec forgeax api --search <term>`，可同时检索 TS API 与 WGSL `proc*` 函数）。

- **特性树与单特性文档（首选入口）**：[特性目录](references/feature-catalog.md)（层次化能力总览，直链 `references/features/` 下的独立特性文档）。
- **工程规则与命令**：游戏根目录 `AGENTS.md`。
- **能力与默认行为**：[Engine 概览](ENGINE-OVERVIEW.md)。
- **导入路径与签名**：[API 索引](references/api-index.md)，或直接通过 `pnpm exec forgeax api <Symbol>` 按需查询精确的公共 TypeScript/WGSL 声明——支持点分成员（`Materials.standard`、`mat4.lookAt`）、逗号批量查询（`forgeax api "Atmosphere,Fog,PlanarReflection"`——把所需符号合并为 1–2 次批量查询；默认自动去重关联类型并精简 JSDoc 注释，需完整注释时加 `--docs`）、常量/参数表运行时值检查（`--values`）、TS 符号/成员/模块增强与 WGSL `proc*` 函数统一搜索（`--search <词>`）、WGSL 表面契约查询（`--wgsl SurfaceInput`）与 `--facade <名>`，无需手翻 `node_modules`。
- **CLI 参数**：`pnpm exec forgeax help --tree --json` 或 `pnpm exec forgeax help <command> --json`。

在 Engine 安装目录外新建项目时需指定模板（`game-3d` 提供可运行的 3D 示例，`empty` 为空白起点；省略 `--template` 会返回 `engine-template-required`）：

```bash
forgeax project new <dir> --template game-3d
forgeax project new <dir> --template empty
```

> [!NOTE]
> `game-3d` 自带示例场景、物理、角色、材质和 UI Pack。可按游戏目标自由保留、修改、替换或删除任意示例目录（删除目录时同步移除 `assets/world/world.pack.ts` 或 `forge.json` 里对应的 GUID 引用即可）。

`forgeax project new` 会在 `onboarding.read` 中返回生成项目的 `AGENTS.md` 与本技能路径。若在外层目录执行 `project new`，返回的 `onboarding.reopenInProjectRoot` 会提示 `cd <dir>` 并在游戏根目录重开 AI 编程工具，使 `AGENTS.md`、`CLAUDE.md` 与项目技能自动加载。

**必须点明所用 ForgeAX 引擎特性**：无论是否触发了 `skye`（小天），只要一次实现或改动用到了 `@forgeax/engine` 能力（如渲染、光影、阴影、反射、雾效、体积云、水体、建模、VFX、物理、音频、UI、RHI 诊断、打包等），**必须**简明明确地点出具体用了哪些 ForgeAX 引擎特性来实现（以及与当前任务相关的关键限制），让用户清楚感知到引擎发挥了什么作用；纯玩法/引擎之外的业务逻辑不要刻意提引擎，也绝不把项目自写代码说成引擎原生能力。在会话早期的自然契机（如刚建好项目或首次讨论引擎/画面且尚未触发 `skye` 时），简短向用户介绍**一次**「小天（`Skye` / `/skye`）」，告知用户随时可以直接呼唤 ForgeAX 引擎代表把关与答疑；介绍过一次就不再重复。若用户显式呼唤 **小天 / Skye（`/skye`）**，请切换至 [`skye`](../skye/SKILL.zh-CN.md)。

### 最小 Engine 插件 + HUD 示例

Engine root 构建场景并持有游戏状态，frontend root 持有 DOM。二者通过 `gameHost.port` 通信，`project play` 可读取注册的 projection。每个插件从 `*.pack.ts` 导出为 `kind: 'plugin'` 输出，并在 `forge.json#roots` 中选中。源码：[`authoring-plugin-hud.ts`](../../packages/engine/examples/authoring-plugin-hud.ts)。

<!-- verified-example: packages/engine/examples/authoring-plugin-hud.ts -->
```ts
import type {} from '@forgeax/engine/app';
import type {} from '@forgeax/engine/assets-runtime';
import { defineSystem, Update } from '@forgeax/engine/ecs';
import { createBoxGeometry } from '@forgeax/engine/geometry';
import type { Plugin } from '@forgeax/engine/plugin';
import { Materials, MeshFilter, MeshRenderer } from '@forgeax/engine/render';
import { Transform } from '@forgeax/engine/scene';

// Engine root: builds the scene, pushes HUD state and exposes a read projection.
export const game: Plugin.Object<Record<string, never>> = {
  name: 'my-game/engine',
  inject: ['world', 'assets', 'gameHost'],
  apply(ctx) {
    const { world, assets, gameHost: host } = ctx;
    ctx.effect(function* () {
      host?.setPointerLockAllowed?.(false); // cursor-aimed game: no mouse-look lock
      const mesh = assets!.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap();
      yield () => assets!.release(mesh).unwrap();
      const material = assets!
        .create(Materials.standard({ baseColor: [0.8, 0.3, 0.2, 1] }))
        .unwrap();
      yield () => assets!.release(material).unwrap();
      const box = world
        .spawn(
          { component: Transform, data: { pos: [0, 0.5, 0] } },
          { component: MeshFilter, data: { assetHandle: mesh } },
          { component: MeshRenderer, data: { materials: [material] } },
        )
        .unwrap();
      yield () => world.despawn(box).unwrap();
      let score = 0;
      const updateHud = defineSystem({
        name: 'my-game/hud',
        queries: [],
        fn: () => host?.port?.postMessage({ channel: 'hud', state: { score: ++score } }),
      });
      world.addSystem(Update, updateHud).unwrap();
      yield () => world.removeSystem(Update, updateHud).unwrap();
      const unregister = host?.gameProjection?.registerRead({
        id: 'my-game.state',
        title: 'Score',
        read: () => ({ score }),
      });
      if (unregister) yield unregister;
    });
  },
};

// Frontend root: owns the DOM and listens on the same channel.
export const hud: Plugin.Object<Record<string, never>> = {
  name: 'my-game/hud',
  inject: ['gameHost'],
  apply(ctx) {
    const host = ctx.gameHost!;
    ctx.effect(function* () {
      const port = host.presentationPort ?? host.port;
      const label = host.uiRoot?.appendChild(document.createElement('div'));
      const receive = (event: MessageEvent<{ channel?: string; state?: { score?: number } }>) => {
        if (event.data?.channel === 'hud' && label)
          label.textContent = `Score ${event.data.state?.score ?? 0}`;
      };
      port?.addEventListener('message', receive);
      port?.start();
      yield () => {
        port?.removeEventListener('message', receive);
        label?.remove();
      };
    });
  },
};
```

## 特性树导航（按需查阅）

引擎能力只有在 `forge.json`、插件、组件、资产或相机配置中显式使用时才会启用。先看[特性目录](references/feature-catalog.md)，只打开当前任务需要的 2–3 篇单特性文档即可，不要在写代码前批量通读无关文档：

| 领域 | 特性树分支 |
|:--|:--|
| 帧循环、ECS、场景层级/路径、数学、输入、拾取 | `core`（`core.engine`、`core.types`、`core.math`、`core.plugin`、`core.ecs`、`core.scene`、`core.app`、`core.runtime`、`core.input`） |
| Scriptable Pack、AssetRegistry、glTF/FBX/图像/网格导入、几何体、NavMesh、建模 | `assets`（`assets.pack`、`assets.runtime`、`assets.import`、`assets.gltf`、`assets.fbx`、`assets.image`、`assets.mesh-io`、`assets.geometry`、`assets.modeling`） |
| 标准管线、光影、大气、体积云（预设、可编程 Volume 材质和逐视图渲染）、雾效、GI、反射、PBR 材质、后处理、调试绘制、WGSL 着色器、水体、地形、VFX、3D 文字 | `rendering`（`rendering.render`、`rendering.shader`、`rendering.water`、`rendering.terrain`、`rendering.vfx`、`rendering.font`、`rendering.three`） |
| 物理、骨骼动画、空间音频、可移植 UI/HUD、OpenXR/WebXR | `simulation`（`simulation.physics`、`simulation.animation`、`simulation.audio`、`simulation.ui`、`simulation.xr`） |
| 微信小游戏目标 | `platform`（`platform.wechat`） |
| DevKit CLI、实时取帧/求值/游玩、RHI GPU 截帧与回放、CPU 性能剖析 | `tooling`（`tooling.devkit`、`tooling.rhi-debug`、`tooling.profiler`） |

完整特性列表与每篇特性文档直链见[特性目录](references/feature-catalog.md)。

<a id="visual-inspection-commands"></a>

## 画面检查命令

- `forgeax dev look --hide-ui true --flat-names true --output <dir> --json`：针对已运行的 `dev start --headless true` owner 直接输出场景 PNG 到 `<dir>`（支持 `--viewports WxH,...`、`--cameras '[{name?,position,target,up?,lens?}]'` 其中 `lens.fov` 为弧度、`--view luminance` 与 `--samples '[[x,y]]'`；注意参数名为短横线 `--flat-names`，不是 `--flatNames`）。
- **保持热态 dev owner 存活**：改完源码后直接运行 `forgeax dev look`，它会自动等待磁盘改动并原地重载（**不要**分两轮先跑 `dev reload` 再跑 `dev look`）。若 `dev start` 或 `dev look` 报启动错误，修完源码后直接跑 `forgeax dev reload` 或 `forgeax dev look` 恢复即可，**无需** `dev stop && dev start` 冷重启。
- `--regions '[[x0,y0,x1,y1]]'` 对每张最终 PNG 返回矩形内的线性 RGB 均值、亮度均值与分位数、对比度、OKLab 色度均值和四邻域亮度残差。坐标原点为左上角，不含右、下边界。`--samples` 单独返回色调映射前的 HDR 像素与场景命中信息。
- `forgeax asset preview --kind scene --guid <guid> --json`：不运行游戏逻辑，直接通过创作相机渲染 `SceneAsset`。
- `forgeax project play <script> --json`：在全新运行时执行真实输入游玩脚本并应用 `dev verify` 验收门禁。

## 高频创作契约提醒

- 制作程序化材质时优先走 GPU 路径，避免用 CPU `Uint8Array` 循环手算像素：四方连续 PBR 纹理与镂空叶片（砖石、木板、瓦片、金属、织物、`fs_pbr_alpha` 镂空卡——透明区保持叶色 RGB 防黑边）用 `GpuTextures.bakePbr(assets, ...)` 搭配 `...GpuTextures.pbrBindings(set, { sampler, scale })`（`@forgeax/engine/render`，全 GPU 烘焙高度/SlopeBlur/法线/AO/曲率与 Toksvig 共生 Mip，并自动填入 `roughness: 1, metallic: 1` 与 4 个纹理槽）；世界空间风化/青苔/水渍/大尺度变化用 `surfaceWgsl` 内置 `surfaceSampleNormalWS(input, nRgb, strength)` 与 `proc*` WGSL 原子（`procFbm3`、`procMacroVariation`、`procWorldWetness`、`procUpwardLayerMask`）；`OffscreenCanvas` 仅用于非四方连续的文字/招牌/图标。
- 制作程序化硬表面 3D 资产时，优先使用无状态可组合的 `Solid` API（从 `@forgeax/engine/modeling` 调用 `await loadModeling()`——仅加载精简核心 WASM，`0 B` `modeling_kernel.wasm`——配合 `modelingScope((m) => ...)`；旧版 `model()`/`sel.*`/`loadModelingFull()` 位于 `@forgeax/engine/modeling/edit`，通过独立的 `solidCachedExports` 槽位共存），而非手写顶点数组：非重叠多部件拼装用 `m.join()`，重叠或开槽才用 `.add()`/`.cut()`，在语义 `bevel()`/`inset()` 之后再调用 `.rotate()`，并通过 `toMeshAsset`/`finish` 导出权威的 `attributeStorage: 'interleaved'` `MeshAsset`（步长 12 floats）。
- `Transform` schema 字段严格为 `{ pos, quat, scale }`（无 `euler` 字段——请用 `quat.fromEuler` 或数学工具转换；数学函数参数需要 `@forgeax/engine/math` 的 branded `Quat`，`Transform.quat` 支持 `[x, y, z, w]` 元组）。
- `new GeometryBatcher<K>()` 直接构造即可（构造函数不返回 `Result`，勿对其调用 `.unwrap()`；仅 `.addTransformed(...)` / `.addBetween(...)` / `.build()` 返回 `Result`）。
- Deferred 管线下，`ReflectionProbe` 与次表面材质（`Materials.surface({ shadingModel: 'subsurface' })` 及 Deferred 次表面扩散）可在同一场景中直接共存。

## PluginAsset 创作

小型原生行为可直接从 `*.pack.ts` 导出，复杂实现拆分到普通 TypeScript 模块即可。持久定义放在 Pack 中，由 `forge.json#roots` 按 GUID 选中。排查插件定义可用 `forgeax asset plugin inspect`，场景与 DOM 清理统一放在 `ctx.effect()` 中。
