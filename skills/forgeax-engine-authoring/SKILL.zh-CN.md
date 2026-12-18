**语言**：[English](SKILL.md) · **简体中文**

> [!NOTE]
> 本文供人阅读；工具入口为英文 `SKILL.md`。代码示例保持原文。

# ForgeAX Engine 创作指南

## 快速开始

- **工程规则与命令**：游戏根目录 `AGENTS.md`。
- **能力与默认行为**：[Engine 概览](ENGINE-OVERVIEW.md)。
- **导入路径与签名**：[API 索引](references/api-index.md)（按需查阅，比翻 `node_modules` 更快）。
- **CLI 参数**：`pnpm exec forgeax help --tree --json` 或 `pnpm exec forgeax help <command> --json`。

在 Engine 安装目录外新建项目时需指定模板（`game-3d` 提供可运行的 3D 示例，`empty` 为空白起点；省略 `--template` 会返回 `engine-template-required`）：

```bash
forgeax project new <dir> --template game-3d
forgeax project new <dir> --template empty
```

> [!NOTE]
> `game-3d` 自带示例场景、物理、角色、材质和 UI Pack。可按游戏目标自由保留、修改、替换或删除任意示例目录（删除目录时同步移除 `assets/world/world.pack.ts` 或 `forge.json` 里对应的 GUID 引用即可）。

`forgeax project new` 会在 `onboarding.read` 中返回生成项目的 `AGENTS.md` 与本技能路径。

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

## 专题技能路由（按需打开）

引擎能力只有在 `forge.json`、插件、组件、资产或相机配置中显式使用时才会启用。按需打开对应技能即可：

| 需求 | 技能 |
|:--|:--|
| 帧循环、执行层级、输入、插件装配 | `forgeax-engine-app`、`forgeax-engine-ecs` |
| 场景、资源导入（glTF/FBX/纹理/音频/字体）、Pack、GUID 加载 | `forgeax-engine-assets` |
| `.pack.ts` 中的程序化或可编辑硬表面网格建模 | `forgeax-engine-modeling` |
| PBR 材质、纹理、自定义 WGSL 着色器 | `forgeax-engine-material`、`forgeax-engine-shader` |
| 光照、阴影、天空、雾、抗锯齿、后处理、体积云 | [`forgeax-engine-render-pipeline`](../forgeax-engine-render-pipeline/SKILL.zh-CN.md) |
| 自定义体积云纹理组制作 | [`forgeax-engine-cloud-authoring`](../forgeax-engine-cloud-authoring/SKILL.zh-CN.md) |
| 湖、河、海、波浪、泡沫、浮力、水下 | [`forgeax-engine-water`](../forgeax-engine-water/SKILL.zh-CN.md) |
| 粒子、轨迹、条带、光束、GPU VFX | `forgeax-engine-vfx` |
| 刚体、碰撞体、射线检测、角色运动 | `forgeax-engine-physics` |
| 寻路、NavMesh、避障 | `forgeax-engine-navigation` |
| HUD、菜单、弹窗、可移植 HTML/CSS UI | `forgeax-engine-ui` |
| BGM、SFX、3D 空间音频、音频总线 | `forgeax-engine-audio` |
| 即时模式调试图形 | `forgeax-engine-debug-draw` |
| 黑帧、错误绑定、GPU Pass 检查 | `forgeax-engine-rhi-debug` |
| CLI 命令、实时开发、预览、游玩脚本、打包 | [`forgeax-engine-cli`](../forgeax-engine-cli/SKILL.zh-CN.md) |

如需查看引擎能力全名清单，可按需查阅[能力目录](references/feature-catalog.md)。

<a id="visual-inspection-commands"></a>

## 画面检查命令

- `forgeax dev look --hide-ui true --json`：针对已运行的 `dev start --headless true` owner 截取场景 PNG（支持 `--viewports WxH,...`、`--cameras '[{position,target,lens?}]'` 其中 `lens.fov` 为弧度、`--view luminance` 与 `--samples '[[x,y]]'`）。
- `forgeax asset preview --kind scene --guid <guid> --json`：不运行游戏逻辑，直接通过创作相机渲染 `SceneAsset`。
- `forgeax project play <script> --json`：在全新运行时执行真实输入游玩脚本并应用 `dev verify` 验收门禁。

## PluginAsset 创作

小型原生行为可直接从 `*.pack.ts` 导出，复杂实现拆分到普通 TypeScript 模块即可。持久定义放在 Pack 中，由 `forge.json#roots` 按 GUID 选中。排查插件定义可用 `forgeax asset plugin inspect`，场景与 DOM 清理统一放在 `ctx.effect()` 中。
