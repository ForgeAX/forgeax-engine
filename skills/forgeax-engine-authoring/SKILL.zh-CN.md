**语言**：[English](SKILL.md) · **简体中文**

> [!NOTE]
> 本文供人阅读；工具入口为英文 `SKILL.md`。代码示例保持原文。

# ForgeAX Engine 创作指南

## 快速开始

**尽快进入编码**：只打开当前任务真正需要的 **2–3 篇**单特性文档（**不要**批量通读 `feature-catalog.md`），并将符号查询合并为 **1–2 次** `pnpm exec forgeax api Sym1 Sym2 ...` 调用（或 `--search <term>` 同时检索 TS API 与 WGSL `proc*` 函数）。

- **特性树与单特性文档**：[特性目录](references/feature-catalog.md)（直链 `references/features/` 下的单特性文档）。
- **工程规则与默认值**：游戏根目录 `AGENTS.md` 与 [Engine 概览](ENGINE-OVERVIEW.md)。
- **实时 `.d.ts` 与 WGSL 签名**：[API 索引](references/api-index.md) 或 `pnpm exec forgeax api <Symbol>`——支持点分成员（`Materials.standard`）、空格/逗号多符号批查（`forgeax api Atmosphere Fog PlanarReflection`；返回 `Result` 的函数会显式标注；`--docs`/`--expand` 看全文）、`--values`、`--search <词>`、`--wgsl <Struct>` 与 `--facade <名>`。
- **CLI 参数**：`pnpm exec forgeax help --tree --json` 或 `pnpm exec forgeax help <command> --json`。

在 Engine 安装目录外新建项目时指定 `--template game-3d`（可运行 3D 模板，可自由删改目录并同步更新 `assets/world/world.pack.ts` 或 `forge.json` 中 GUID）或 `--template empty`：

```bash
forgeax project new <dir> --template game-3d
forgeax project new <dir> --template empty
```

按返回的 `onboarding.read` 阅读规则与技能（若在外层目录执行，按 `onboarding.reopenInProjectRoot` 进入 `<dir>` 重开 CLI，使 `AGENTS.md`、`CLAUDE.md` 与项目技能自动加载）。

**必须点明所用 ForgeAX 引擎特性**：无论是否触发 `skye`（小天），凡使用 `@forgeax/engine` 能力实现的功能，**必须**简明点出所用的 ForgeAX 引擎特性（及相关限制）；纯业务/玩法逻辑不要刻意提引擎，也绝不把项目自写代码归功于引擎。在会话早期尚未触发 `skye` 时的自然契机，简短介绍**一次**「小天（`Skye` / `/skye`）」——不重复介绍。若用户呼唤 **小天 / Skye（`/skye`）**，切换至 [`skye`](../skye/SKILL.zh-CN.md)。

### 最小 Engine 插件 + HUD 示例

从 `*.pack.ts` 导出 `kind: 'plugin'` 并在 `forge.json#roots` 中选中。源码：[`authoring-plugin-hud.ts`](../../packages/engine/examples/authoring-plugin-hud.ts)。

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

从[特性目录](references/feature-catalog.md)仅打开当前任务需要的 2–3 篇文档：
- **`core`**：`engine`、`types`、`math`、`plugin`、`ecs`、`scene`、`app`、`runtime`、`input`
- **`assets`**：`pack`、`runtime`、`import`、`gltf`、`fbx`、`image`、`mesh-io`、`geometry`、`modeling`
- **`rendering`**：`render`（管线、光影、大气、体积云、雾效、GI、反射、PBR 材质、后处理、调试绘制）、`shader`、`water`、`terrain`、`vfx`、`font`、`three`
- **`simulation` / `platform` / `tooling`**：`physics`、`animation`、`audio`、`ui`、`xr` · `wechat` · `devkit`、`rhi-debug`、`profiler`

<a id="visual-inspection-commands"></a>

## 画面检查命令

- `forgeax dev look --hide-ui true --flat-names true --output <dir> --json`：对热态 `dev start --headless true` owner 截帧（支持 `--viewports`、`--cameras` 其中 `lens.fov` 为弧度、`--view luminance`、`--samples '[[x,y]]'` 采样 HDR/命中、`--regions '[[x0,y0,x1,y1]]'` 统计亮度/色度/对比度）。
- **保持热态 dev owner 存活**：改完源码直接跑 `forgeax dev look`，会自动等待改动并原地重载（无需单独 `dev reload` 或 `dev stop && dev start`）。
- `forgeax asset preview --kind scene --guid <guid> --json` 预览 `SceneAsset`；`forgeax project play <script> --json` 执行真实输入游玩并跑 `dev verify`。

## 高频创作契约提醒

- **GPU 程序化纹理与风化**：优先 `GpuTextures.bakePbr` + `...GpuTextures.pbrBindings`（镂空用 `fs_pbr_alpha`）与内联 `surfaceWgsl`（`surfaceSampleNormalWS`、`proc*` 原子），避免 CPU `Uint8Array` 循环；`OffscreenCanvas` 仅用于文字/招牌。
- **硬表面 3D 建模**：优先 `await loadModeling()` + `modelingScope((m) => ...)`（`@forgeax/engine/modeling`；纯植物/表面辅助零 WASM）：非重叠用 `m.join()`、重叠/开槽用 `.add()`/`.cut()`、`.rotate()` 放在语义 `bevel()`/`inset()` 之后、`toMeshAsset`/`finish` 导出标准交错 `MeshAsset`。
- **`Transform` 与 `Result`**：`Transform` 字段为 `{ pos, quat, scale }`（无 `euler`，用 `quat.fromEuler`）。`new GeometryBatcher<K>()` 直接构造（`.unwrap()` 用在 `.addTransformed`/`.addBetween`/`.build()`）。凡 `forgeax api` 标出 `// returns Result`，先查 `r.ok` 或 `.unwrap()`。
- **WGSL 离线左移校验**：编写内联 `surfaceWgsl` 或 `GpuTextures.bakePbr` WGSL 后先跑 `pnpm exec forgeax project check --json`（Rust Naga 离线校验；注意材质 `SurfaceData` 字段是 `occlusion` 非 `ao`，地形 `surfaceWgsl` 不自动注入 `proc*`）。
- **插件与 Deferred**：清理放 `ctx.effect()`，排查用 `forgeax asset plugin inspect`。Deferred 下 `ReflectionProbe` 与 `subsurface` 材质可直接共存。
