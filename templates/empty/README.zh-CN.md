<!-- LANG-SWITCH -->
**语言**：[English](README.md) · **简体中文**

# ForgeAX 空游戏模板

Engine 和创作工具随项目固定的 `@forgeax/engine` 提供。快速参考与常用命令见 [AGENTS.zh-CN.md](AGENTS.zh-CN.md)。请在本游戏根目录启动你的 AI 编程工具以自动加载 `AGENTS.md`、`CLAUDE.md` 与项目技能；需要专业引擎代表把关或诊断项目时，直接喊「小天 / Skye / `/skye`」。

这是 Engine 的最小创作起点：一个资产目录、一份零实体的原生场景包，以及一个可按需扩展的插件组合入口，适合 2D 或从零搭建的各类游戏。
添加功能时，将行为写成 `assets/` 下的原生 Cordis Plugin，并在 `forge.json#roots` 中声明入口即可。

> [!NOTE]
> 默认场景保留资产链，实体数量为 0；无 camera 是合法运行状态，不会报错。引擎正常运行逻辑和 UI，游戏可按需声明相机、渲染实体和其他能力。

```bash
pnpm exec forgeax project check --json
pnpm exec forgeax dev start
pnpm exec forgeax project play scripts/playthrough.mjs --json
pnpm test
pnpm exec forgeax project build --json
pnpm typecheck
pnpm exec forgeax project package --output release/empty-game-web.zip --json
```

## 可选的 View

在游戏根目录运行 `pnpm exec forgeax project view --json`，打开返回的 URL 并确认所选项目。

## 工程边界

| 路径 | 职责 |
|:--|:--|
| `forge.json` | 工程身份、默认场景和持久插件组合的权威配置。 |
| `assets/` | 唯一内容根；放场景、`*.pack.ts`、`*.pack.json`、外部文件与其 `.meta.json`。 |
| `assets/__tests__/` | 与源码就近的 Vitest 测试。 |
| `assets/world/world.scene.pack.json` | 可直接加载的零实体场景资产，作为 2D 或其他类型游戏的内容起点。 |

`pack-index.json`、cooked packages、DDC 和 `dist/` 都由构建流程从源码重建。外部图片、glTF、字体、音频等文件的稳定身份放在同目录 `.meta.json`；程序化内容优先由 `*.pack.ts` 声明 GUID、依赖和输出，复用逻辑放在普通 `lib.ts`。

`forgeax project package --format web-zip` 会在构建后把根 `README.md`（以及存在时的可选 `docs/feedback.md`）原样放入归档；不要在打包文档中写入敏感信息。

默认场景由 `assets/scene-owner.pack.ts` 定义的插件实例化；其配置保存场景 GUID。
