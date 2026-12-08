**语言**：[English](SKILL.md) · **简体中文**

> [!NOTE]
> 本文供人阅读；工具入口为英文 `SKILL.md`。

# forgeax-engine-ui

ForgeAX UI 的完整设计与使用指南：涵盖 UI 资产管线、挂载与隔离模型、跨端可移植 HTML/CSS 边界、3D 输入穿透与焦点协作、跨线程（Frontend ↔ Engine）状态通信、伴随资源与字体、离线多语言、运行时检查、确定性预览及排障清单。适用于开发 HUD、主菜单、大厅/流程状态界面、设置面板、模态弹窗或排查 UI 渲染与交互异常。

> **核心定位**：UI = **静态结构与样式资产（`UiAsset`）** + **游戏侧行为岛（Behavior Island）**。
> 同一份标准 HTML/CSS/TS 代码，在浏览器/Tauri 直接跑原生 DOM；在微信小游戏及桌面/移动原生宿主中由引擎的 **Blitz**（Stylo + Taffy + Parley + Vello）提供标准 DOM 门面与 GPU 合成。**游戏代码只需面向标准 DOM 与 `@forgeax/engine/ui` 编写，无需直接依赖 `@forgeax/engine/ui-blitz`。**

---

## 1. 架构全景与跨端模型

```mermaid
flowchart LR
  source["*.ui.html + *.ui.css<br/>+ .meta.json / 图片 / 字体 / i18n"] --> pack["UI Importer / Pack<br/>(一个公开 GUID + 流式伴随资源)"]
  pack --> reg["AssetRegistry<br/>uiAssetContribution"]
  reg --> mount["mountUi(asset, { root: host.uiRoot, layer })<br/>host + open ShadowRoot + AbortSignal"]
  mount --> island["游戏侧行为岛<br/>原生 DOM / template / 框架岛"]
  island <-->|"host.presentationPort ?? host.port<br/>MessagePort (快照 / 意图)"| engine["Engine Realm (ECS / State)<br/>host.port"]
  mount --> dom["Browser / Tauri: 原生 DOM"]
  mount --> blitz["WeChat / Native: Blitz DOM<br/>sparse-strips / vello_gpu 合成"]
```

### 运行宿主与游戏侧的透明性

| 运行目标 | DOM 与排版实现 | 渲染合成方式 | 游戏侧代码差异 |
| :--- | :--- | :--- | :--- |
| **Browser / Tauri** | 浏览器原生 DOM（open ShadowRoot） | 浏览器合成器叠加在 3D Canvas 之上 | 无；如需浏览器专属 CSS 可显式声明 `browserExtensions` |
| **微信小游戏** | Blitz WASM（文档局部标准 DOM 门面） | Vello `sparse-strips` → 引擎 RHI 光栅合成 | 无（遵循 Portable Profile 即可） |
| **macOS / Windows / Android / iOS 原生** | Blitz 原生 N-API（`NativeUiDocument` + `NativeCanvas2D`） | `vello_gpu` 零拷贝直通 `RenderKernel`（`<canvas>` 支持独立图层提升） | 无（遵循 Portable Profile 即可） |

---

## 2. 哪些是引擎硬契约，哪些完全由你自由发挥

为避免被某一种写法束缚，开发前先分清“不可违背的引擎边界”和“可自由选择的组织方式”：

| 关注点 | 引擎硬契约（必须遵守） | 自由发挥空间（不写死实现） |
| :--- | :--- | :--- |
| **挂载点与隔离** | 必须挂载到 `GameHost.uiRoot`（通过 `mountUi`）；引擎创建绝对定位 `host` + **open ShadowRoot** + `AbortSignal`；**禁止**静默回退挂到 `document.body` | 可以是一个多面板总资产，也可以按功能/层级（`layer`）拆成多个独立 `UiAsset`（如 HUD `layer: 40`、暂停菜单 `layer: 60`、Toast `layer: 80`）各自独立挂载与销毁 |
| **资产与逻辑分离** | 资产 HTML 中**禁止** `<script>` 与内联事件属性（如 `onclick="..."`）；动态逻辑全部写在 TS 行为岛 | 可以用纯原生 DOM、`<template data-ui-template>` 克隆、自定义状态渲染函数，也可以在资产暴露的容器节点（如 `[data-framework-island]`）中挂载 React/Vue/Preact/Svelte（在 `ui.signal` abort 时 `unmount`） |
| **事件组织** | `mountUi` 内置可选 `onAction(name, event)`，自动委托匹配 `[data-ui-action]` 的点击 | 可以走 `onAction` + `data-ui-action` 统一派发，也可以直接在 `shadowRoot` 上用标准 `addEventListener` 绑定各类事件（click / input / change / keydown / pointer*） |
| **状态归属** | 展示层在 `roots.frontend`，玩法 ECS 在 `roots.engine`；跨线程通信经 `MessagePort` 传结构化纯数据 | 纯 UI 局部状态（展开折叠、筛选、Tab 切换、输入草稿、前端动效）可留在前端岛直接响应；需要改变 3D 世界或游戏流程的状态再通过 `port` 交给引擎侧权威更新 |
| **样式能力范围** | 导入与挂载均走 `UI_AUTHORING_PROFILE` 静态校验；不支持的特性返回结构化 `diagnostics` | 跨端项目使用 Portable CSS；明确只跑浏览器时通过 `browserExtensions` 显式放开浏览器 CSS，不做隐式降级 |

---

## 3. 公共入口与核心 API 速查

游戏代码统一从 `@forgeax/engine/ui` 及其子路径导入（**不要**直接导入物理包 `@forgeax/engine-ui`）：

| 导入路径 | 导出符号 | 用途 |
| :--- | :--- | :--- |
| `@forgeax/engine/ui` | `mountUi(asset, options)` | 校验并挂载 `UiAsset` 到 `options.root`，返回 `UiResult<UiInstance>` |
| `@forgeax/engine/ui` | `uiAssetContribution` | `AssetRegistry` 的 UI 解码器贡献（支持多插件独立租用、引用计数安全释放） |
| `@forgeax/engine/ui` | `createUiLoader()` | 从已验证的 Pack envelope 或无伴随资源的 payload 加载 `UiAsset` |
| `@forgeax/engine/ui` | `inspectUi(root, request?, reader?)` | 同步、有界地观察真实 DOM/Blitz 树（跨 open ShadowRoot，含布局盒/样式/命中/控件状态） |
| `@forgeax/engine/ui` | `UI_BROWSER_EXTENSIONS` | 封闭的浏览器扩展白名单（`'backdrop-filter'`, `'css'`） |
| `@forgeax/engine/ui/authoring` | `validateUiAuthoring`（async） / `parseHtmlAuthoring` / `parseCssAuthoring` / `UI_AUTHORING_PROFILE` | 无需 DOM 即可静态校验 HTML/CSS、分类（`native` / `normalizable` / `runtime-bound`）并获取源码定位诊断 |
| `@forgeax/engine/ui/localization` | `createUiLocalization` / `bindUiLocalization` / `refreshUiLocalization` | 按需接入离线 `i18next` 实例，绑定 `UiInstance.signal` 自动清理 |
| `@forgeax/engine/ui/preview` | `createUiPreviewSession` / `captureUiPreview` / `createDomPartScenario` | 浏览器专用确定性预览与截图证据采集 |

### 关键类型结构

```ts
// UiAsset：资产载荷
interface UiAsset {
  readonly guid: string;
  readonly html: string;
  readonly css: string;
  readonly browserExtensions?: readonly ('backdrop-filter' | 'css')[];
  readonly sourcePath?: string; // 相对作者目录的路径，非宿主物理路径
  readonly resources?: Readonly<Record<string, UiResource>>; // 伴随图片/字体（bytes 或流式 url）
  readonly localization?: UiLocalization;
  readonly actions?: Readonly<Record<string, string>>;
}

// MountOptions & UiInstance
interface MountOptions {
  readonly root: HTMLElement;
  readonly layer: number; // 非负整数，对应 host.style.zIndex
  readonly onAction?: (name: string, event: Event) => void;
}

interface UiInstance {
  readonly host: HTMLElement;       // 含 host.shadowRoot (mode: 'open')
  readonly signal: AbortSignal;     // dispose() 时触发 abort，适合绑定监听与定时器清理
  resourceUrl(reference: string): UiResult<string>; // 解析已声明伴随资源的安全 URL
  dispose(): void;                  // 幂等清理
}
```

---

## 4. 四种常见组织方式（按需选用）

### 方式 A：配对源文件资产（推荐常态，适合多数 HUD / 菜单 / 面板）

在同一目录放置配对的三个文件，由 DevKit/Pack 管线自动导入并追踪伴随资源：

1. `assets/ui/hud.ui.html`（不含 `<html>`/`<body>`/`<script>`，直接写内容片段）
2. `assets/ui/hud.ui.css`（可用 `:host` 定位整层，无需关心内部包装层高度）
3. `assets/ui/hud.ui.html.meta.json`：

```json
{
  "schemaVersion": "1.0.0",
  "kind": "external-asset-package",
  "importer": "ui",
  "source": "hud.ui.html",
  "importSettings": {
    "browserExtensions": [],
    "resources": ["images/badge-active.png"],
    "localization": "hud.ui.i18n.json"
  },
  "subAssets": [
    {
      "guid": "019fb7ce-3600-7000-8000-000000000010",
      "sourceIndex": 0,
      "sourceKey": "ui/hud",
      "kind": "ui"
    }
  ]
}
```
> `importSettings` 中的 `browserExtensions`、`resources`、`localization` 均为可选项，不需要时留 `{}` 即可。

在前端插件（`ui.pack.ts`）中租用解码器、加载并挂载：

```ts
import type { AssetRegistry } from '@forgeax/engine/assets-runtime';
import type { Plugin } from '@forgeax/engine/plugin';
import { mountUi, uiAssetContribution } from '@forgeax/engine/ui';
import type {} from '@forgeax/engine/app';

export const hudPlugin: Plugin.Object<{ readonly asset: string }> = {
  name: 'game/hud',
  inject: ['assets', 'gameHost'],
  async apply(ctx, config) {
    const assets = ctx.get('assets') as unknown as AssetRegistry;
    const host = ctx.gameHost!;
    if (!host.uiRoot) throw new Error('UI plugin requires GameHost.uiRoot in frontend realm');

    await ctx.effect(async function* () {
      // 同一 AssetRegistry 内安装一次 uiAssetContribution 即可供多个 UiAsset 共享；多插件独立租用时互不影响，按引用计数释放
      const lease = assets.installDecoder(uiAssetContribution.kind, uiAssetContribution.decoder);
      yield () => lease.dispose();

      const loaded = await assets.load(config.asset, uiAssetContribution.kind);
      if (!loaded.ok) throw loaded.error;
      const content = assets.read(loaded.value).unwrap();
      assets.release(loaded.value).unwrap();

      const mounted = mountUi(content, {
        root: host.uiRoot!,
        layer: 50,
        onAction: (action, event) => handleAction(action, event),
      });
      if (!mounted.ok) throw mounted.error;
      const ui = mounted.value;
      yield () => ui.dispose();

      // 在 ui.host.shadowRoot 中初始化动态行为，用 { signal: ui.signal } 自动清理监听
      const root = ui.host.shadowRoot!;
      bindBehavior(root, ui, host);
    });
  },
};
```

### 方式 B：Prepared `.pack.json` 或极简程序化 `UiAsset`

- 对极小且无外部图片/字体的手写面板，可直接维护一份 Prepared `*.pack.json`（不经过 Importer / DDC）。
- 在测试或原型验证中，也可以直接把符合 `UiAsset` 结构（`guid`、`html`、`css`）的对象传给 `mountUi`——依然会自动经过 `UI_AUTHORING_PROFILE` 校验与 ShadowRoot 隔离。

### 方式 C：动态列表与弹窗（`<template data-ui-template>`）

稳定模板留在 `.ui.html`，运行期在 TS 里克隆并绑定 `ui.signal`：

```ts
const tpl = root.querySelector<HTMLTemplateElement>('template[data-ui-template="item-row"]');
const list = root.querySelector<HTMLElement>('[data-ui-part="inventory-list"]');
if (tpl && list) {
  const fragment = tpl.content.cloneNode(true) as DocumentFragment;
  // 填充文本用 textContent，不用 innerHTML
  list.append(fragment);
}
```

### 方式 D：接入 React / Vue / Preact 等前端框架岛

资产中留一个挂载槽位（推荐标记 `data-framework-island`），游戏代码自行拥有框架根与销毁生命周期，不依赖引擎内置任何框架适配层：

```ts
const island = ui.host.shadowRoot?.querySelector<HTMLElement>('[data-framework-island]');
if (island) {
  const appRoot = createRoot(island);
  appRoot.render(<InventoryPanel signal={ui.signal} />);
  ui.signal.addEventListener('abort', () => appRoot.unmount(), { once: true });
}
```
> 若框架内部使用 Portal，请将 Portal 目标指向该 ShadowRoot 内部容器，避免逃逸到 `document.body` 丢失样式隔离与销毁归属。

---

## 5. 可移植 HTML / CSS 能力边界与 `browserExtensions`

`UI_AUTHORING_PROFILE` 是浏览器与 Blitz 共用的唯一能力表。**不确定某个属性/选择器是否被允许时，优先运行 `forgeax project check --detail --json` 读取 `value.uiAuthoringProfile`，或用 `validateUiAuthoring` 预检。**

### 5.1 钩子白名单与已支持的跨端能力

- **保留钩子属性（封闭白名单，强校验）**：`data-ui-*` 前缀由引擎严格校验，**只允许** `data-ui-part`、`data-ui-action`、`data-ui-template`、`data-ui-slot`、`data-ui-setting`（以及 `data-framework-island`），且值必须非空：
  - 自造未列出的 `data-ui-*` 属性（如 `data-ui-panel`、`data-ui-state`）会直接报 `invalid-ui-hook` 错误；需要自定义数据属性时使用非 `data-ui-*` 命名（如 `data-panel`、`data-status`）或普通 class。
  - 同一 `UiAsset` 内，`data-ui-part` 的值必须唯一；`<template>` 元素必须带非空的 `data-ui-template`。
- **CSS 自定义属性前缀**：包级样式推荐 `--fx-*`，引擎保留 `--forgeax-*`。
- **布局与尺寸**：Block、Flex、Grid、Table、`aspect-ratio`、逻辑属性（`inline-size`/`inset-*`/`margin-block`/`padding-inline`）、`overflow` 滚动、绝对与固定定位。宿主内部内容容器与 `host` 拥有一致的确定高度，**`height: 100%` 可直接相对视口解析**。
- **视觉与动效**：背景/渐变、圆角边框、`box-shadow`、`text-shadow`、`opacity`、`mix-blend-mode`、平面 2D `transform`（`translate`/`rotate`/`scale`）、`@keyframes` + `animation`、`transition`、单滤镜（blur / color-matrix / 显式颜色 `drop-shadow`）、alpha `mask` 与简单内联 `clip-path`。
- **响应式与伪类**：`@media`（`width`/`height`/`aspect-ratio`/`orientation`/`resolution`/`prefers-reduced-motion`）、`@supports`、常见结构伪类及交互伪类（`:hover`/`:active`/`:focus`/`:focus-visible`/`:disabled`/`:checked`/`:valid`/`:invalid`/`:is()`/`:where()`/`:not()`/`:has()`、`::before`/`::after`/`::placeholder`）。
- **表单控件**：`text`/`search`/`email`/`url`/`tel`/`password`/`number`/`range`/`checkbox`/`radio`/`button`/`submit`/`reset`/`hidden`、`textarea`、单选 `select`、原生表单约束校验（`checkValidity`/`reportValidity`）与 `form.reset()`。

### 5.2 跨端 Portable 子集明确排除的高频踩坑项

以下写法在未声明 `browserExtensions` 时会被 Importer 和 `mountUi` **直接拦截报错**：

| 类别 | 明确不支持 / 会被拒绝的写法 | 替代建议 |
| :--- | :--- | :--- |
| **HTML 结构** | `<script>`、内联 `on*` 事件、白名单外的 `data-ui-*` 属性、重复的 `data-ui-part`、未命名的 `<template>`、closed ShadowRoot、`<slot>`、Custom Elements、`input[type=file\|date\|color]`、`select[multiple]` 或 `size > 1` | 逻辑移入 TS 行为岛；自定义属性避开 `data-ui-*` 前缀；`<template>` 加 `data-ui-template="<name>"`；用标准按钮/列表组件替代多选 listbox 与原生选择器 |
| **布局与滚动** | `position: sticky`、`display: contents`、`grid: subgrid / masonry`、`contain: size / inline-size / strict` | 用 Flex / Grid + 内部独立滚动容器（`overflow-y: auto`）实现固定顶栏/底栏 |
| **边框与文本** | `outline-offset`、非 `solid`/`none`/`hidden` 的 `outline-style`（如 `dashed`/`dotted`）、`text-overflow: ellipsis`、`text-wrap: balance/pretty`、`vertical-align: center` | 焦点框用 `outline: 2px solid ...` 或 `box-shadow`；省略与截断在布局或文本层控制 |
| **选择器与特效** | `:focus-within`、3D `perspective`/非平面 3D 变换、多滤镜链、`backdrop-filter`、`mask-mode: luminance`、`clip-path` 中的 `margin-box`/`round`/`evenodd` | 需要毛玻璃时用半透明底色，或在纯浏览器项目中显式声明 `browserExtensions` |
| **触控手势** | `touch-action: pan-left / pan-right / pan-up / pan-down / pinch-zoom` | 使用 `auto`、`none`、`pan-x`、`pan-y`、`pan-x pan-y`、`manipulation` |
| **URL 与字体** | 远程 `http(s)://` URL、根路径 `/...`、越界路径 `../...`、`@import`（UiAsset 拒绝）、依赖机器系统字体 | 图片与字体放在同源相对目录内随包打包；跨端字体通过 `@font-face src: url(...)` 声明 |

### 5.3 何时使用 `browserExtensions`

仅当项目**明确只面向浏览器运行**且确实需要浏览器专属 CSS 时，在 `.ui.html.meta.json#importSettings.browserExtensions`（或 Prepared Pack payload）中声明：

- `["backdrop-filter"]`：保持其余 Portable 校验不变，只放开 `backdrop-filter`（如 HUD 毛玻璃）。
- `["css"]`：按浏览器 CSS 语义放开属性/伪类/媒体特性限制（仍检查基础语法、禁止 `<script>`、校验伴随资源与作用域）；若毛玻璃是**必需**而非可选，写成 `["css", "backdrop-filter"]`。

> 在 Blitz 等非浏览器宿主中挂载带 `browserExtensions` 的资产，会在任何 DOM 变更前返回 `invalid-environment`（`ui-browser-extension-unavailable`），定位清晰，不会静默坏掉。

---

## 6. 输入穿透、焦点与 3D 场景协作

### 6.1 默认“展示穿透、控件截获”规则

`mountUi` 自动向 ShadowRoot 注入一条**零优先级**（`:where(...)`）基础规则，作者 CSS 随时可以覆盖：

- 挂载层 host、内容容器及纯展示节点（文字、背景板、准星、HUD 装饰）默认 `pointer-events: none`——点击直接落到 3D Canvas。
- 以下元素默认 `pointer-events: auto`：
  - `button`、`a[href]`、`input`、`select`、`textarea`、`label`、`summary`、`[tabindex]`、`[data-ui-action]`、`[contenteditable]`
  - `dialog`、`[role="dialog"]`、`[role="alertdialog"]`、`[aria-modal="true"]`
  - ARIA widget roles（`button`/`link`/`checkbox`/`radio`/`switch`/`slider`/`spinbutton`/`tab`/`menuitem`/`option`/`listbox`/`combobox`/`textbox`/`scrollbar`）

### 6.2 交互与隔离要点

1. **自定义交互区必须显式加 `pointer-events: auto`**：
   - 自己用 `<div>` / `<span>` 做的可点击卡片、自定义 Tab、滚动列表、虚拟摇杆/触控区，务必在 CSS 中写 `pointer-events: auto`。
   - 直接拖拽/摇杆区域务必加 `touch-action: none`，防止移动端手势被默认滚动吞掉；单轴滚动容器用 `touch-action: pan-y` 或 `pan-x`。
2. **模态层与非活动面板隔离**：
   - 隐藏面板或打开全屏模态层时，用 `hidden` + `inert` + `aria-hidden="true"` 隔离非活动内容（避免隐藏节点仍拦截点击或参与 Tab 聚焦）；需要屏蔽背后 3D 点击时，给遮罩层设 `pointer-events: auto` 或使用 `dialog` / `aria-modal="true"`。
3. **Pointer Lock 与控制模式联动**：
   - 引擎侧通过 `host.setPointerLockAllowed?.(false)` 禁止在菜单/纯 UI 界面锁定鼠标；前端可通过 `host.controlMode`（`'pointer' | 'pointer-locked' | 'touch'`）动态切换键鼠提示、准星或触控按钮显隐。
   - 输入归属由 `@forgeax/engine/input` 基于 `event.composedPath()` 自动仲裁，切换焦点或失焦时自动清理按住状态，不要在 UI 里重复拦截全局 `window` 鼠标事件去“抢夺”3D 输入。

---

## 7. 跨线程（Frontend ↔ Engine）通信契约

浏览器项目在隔离头（COOP/COEP）下默认跑 **Worker 模式**（`roots.engine` 在 Worker，`roots.frontend` 在主线程），在非隔离头下自动退回 **本地单线程模式**。遵循以下契约即可**零改动同时兼容两种模式**：

```ts
// ========== 前端 UI 侧（roots.frontend） ==========
const port = host.presentationPort ?? host.port; // 关键：兼容 Worker(port) 与本地(presentationPort)
if (port) {
  port.addEventListener('message', onSnapshot, { signal: ui.signal });
  port.start(); // 必须调用 start()！
  port.postMessage({ channel: 'game/hud', kind: 'sync' });
}

// ========== 引擎玩法侧（roots.engine） ==========
const enginePort = host.port;
if (enginePort) {
  enginePort.addEventListener('message', onIntent);
  enginePort.start();
  // 在 ctx.effect 清理阶段 removeEventListener
}
```

### 跨层通信契约要点

1. **前端必须用 `host.presentationPort ?? host.port`**：本地单线程模式下 `host.port` 是引擎端（`port2`），`host.presentationPort` 才是前端（`port1`）；如果前端误用了 `host.port`，消息不会投递到引擎侧。
2. **异步激活顺序不保证先后**：`roots.frontend` 与 `roots.engine` 独立异步激活，不可假设引擎首次推送一定晚于 UI 注册监听；需要初始同步时应支持由前端主动请求快照，且与重型 3D 资产无关的流程/状态插件应独立挂载，避免被场景加载阻塞。
3. **只传可结构化克隆的纯数据（POD）**：`MessagePort` 传输快照与意图指令，不传 ECS World、Entity 代理或 DOM 节点；建议带 `channel` 字段隔离不同模块。
4. **配合 `gameProjection.registerRead` 暴露可验收状态**：需要 `forgeax project play` 或外部工具读取引擎状态时，在引擎侧注册轻量只读投影。

---

## 8. 伴随资源、离线多语言、实时检查与确定性预览

### 8.1 私有伴随资源与字体

- `.ui.html` / `.ui.css` 中的相对路径图片（PNG/JPEG/WebP/SVG）和字体（WOFF/WOFF2/TTF/OTF）会被 Importer 自动收集为同一 UI Pack 的流式伴随资源（`delivery: 'stream'`），不会阻塞 UI 根激活。
- 动态切换未直接写在静态模板中的图片时，在 `.ui.html.meta.json#importSettings.resources` 中声明路径，运行时用 `instance.resourceUrl('images/selected.png')` 获取 URL：
  ```ts
  const icon = ui.resourceUrl('images/selected.png');
  if (icon.ok) img.setAttribute('src', icon.value);
  ```
- `@font-face` 规则会由 `mountUi` 自动提取到文档级 `<style>`（浏览器不会在 ShadowRoot 内注册字体），并在 `ui.dispose()` 时一并移除。

### 8.2 离线本地化（`@forgeax/engine/ui/localization`）

按需引入，不增加核心 UI 挂载体积，完全离线、无网络请求、无全局单例：

```ts
import { bindUiLocalization, createUiLocalization } from '@forgeax/engine/ui/localization';

const localized = await createUiLocalization(asset, {
  lng: 'zh-CN',
  onMissingKey: (langs, ns, key) => console.warn('missing i18n key', { langs, ns, key }),
});
if (!localized.ok) throw localized.error;
const i18n = localized.value;

bindUiLocalization(ui, i18n, (t) => {
  titleEl.textContent = t('hud.title', { score }); // 仅写 textContent / 属性，切勿写 innerHTML
  ui.host.lang = i18n.resolvedLanguage ?? i18n.language;
  ui.host.dir = i18n.dir();
});
// 切换语言：await i18n.changeLanguage('en');
// 资源热更新后：await refreshUiLocalization(i18n, nextAsset);
```

- 翻译 JSON 格式：`{ fallbackLng, defaultNS, resources }`（原生 i18next JSON v4，上限 1 MiB，嵌套不超过 16 层），由 `.ui.html.meta.json#importSettings.localization` 指定相对路径随 UI Pack 打包。
- 需要 TS key 类型提示时，在游戏项目内直接基于该 JSON 文件做 `declare module 'i18next'` 的 `CustomTypeOptions`。

### 8.3 运行时树检查（`inspectUi`）

同时支持浏览器与 Blitz（原生调用方传入 `BlitzUi` 作为 `reader`），DevKit 页面上直接暴露为 `__forgeaxGameInspection.ui(request)`：

```ts
import { inspectUi } from '@forgeax/engine/ui';

const snap = inspectUi(host.uiRoot, {
  selector: 'button, [data-ui-part]',
  styles: ['display', 'pointer-events', 'opacity', 'overflow-y'],
  point: { x: 120, y: 80 }, // 可选：逻辑视口坐标命中测试
  limit: 256,               // 1–512，默认 256
});
// snap.value -> { nodes: [{ path, tag, attributes, text, source, rect, scroll, style, control }], focused, hit, truncated }
```
> `path` 中的 `/shadow` 表示进入 open ShadowRoot；`path` 仅用于本次观察快照，不可缓存为跨变更句柄。

### 8.4 浏览器确定性预览截图（`@forgeax/engine/ui/preview`）

用于独立 UI 资产预览与回归基线，只有当视口、DPR、字体、资源、场景就绪、时钟冻结且零控制台/页面/请求错误全部满足时，才产出 `{ png, evidence }`：

```ts
import { captureUiPreview, createDomPartScenario, createUiPreviewSession } from '@forgeax/engine/ui/preview';

const session = createUiPreviewSession({
  guid,
  readAsset: (id) => source.read(id),
  root: previewRoot,
  rect: { width: 1280, height: 720 },
  scenario: createDomPartScenario({ requiredParts: ['root', 'score'] }),
});
const opened = await session.open();
if (!opened.ok) throw opened.error;
const captured = await captureUiPreview(session, browserAdapter);
```

---

## 9. 错误码与快速排障表

所有 `UiResult` 失败均返回封闭的 `UiError`（`code` / `expected` / `hint` / `detail`），**按 `code` 分支处理，不要用正则解析 `message`**：

| 常见症状 / 错误码 | 最可能原因 | 排查与修复方向 |
| :--- | :--- | :--- |
| `invalid-asset` / `source-validation-failed` | HTML/CSS 使用了 `UI_AUTHORING_PROFILE` 外的特性、`<script>`、内联事件或非法路径 | 读取 `error.detail.diagnostics` 中的 `sourcePath`、`sourceRange`、`rule`、`hint` 逐条修复；浏览器专属样式显式配 `browserExtensions` |
| `invalid-environment`（`ui-browser-extension-unavailable`） | 声明了 `browserExtensions` 的资产被挂载到了 Blitz 等不支持的宿主 | 移除浏览器专属写法改回 Portable，或按目标平台分资产 |
| `ui-resource-invalid` | `resourceUrl()` 引用了未声明、拼写错误或越界路径，或实例已 `dispose()` | 在 `.meta.json#importSettings.resources` 声明该相对路径，并在调用前检查 `!ui.signal.aborted` |
| **界面能显示但点击无响应** | ① 前端错用 `host.port`（未用 `host.presentationPort ?? host.port`）或漏调 `port.start()`；② 非标准控件缺 `pointer-events: auto`；③ 节点或其祖先处于 `inert` / `disabled`；④ 上层节点遮挡命中 | 用 `__forgeaxGameInspection.ui({ point })` 查真实 `hit` 命中节点、`style['pointer-events']` 与 `control.disabled`；核对两端 `port` 绑定 |
| **点击 HUD 导致 3D 画面也响应（或反之）** | 面板遮罩漏设 `pointer-events: auto`（穿透到 Canvas），或外层容器误设了全屏 `pointer-events: auto`（挡住 3D） | 仅对交互元素与模态遮罩设 `pointer-events: auto`，保持透明外框 `pointer-events: none` |
| **小视口下按钮被裁切或底栏遮挡** | 绝对定位区域未给小高度/小宽度留滚动或紧凑断点 | 用 `forgeax project play <script> --viewports 1280x600,1280x720 --require-ui` 实测各按钮可见矩形并给内容区加 `overflow-y: auto` |
| **原生/微信端文字变方块或缺字** | 未随包发布覆盖对应字符集的字体，误以为有系统字体回退 | 通过 `@font-face src: url(...)` 打包所需字重的 WOFF2/TTF 伴随字体 |
| `capture-not-ready` / `preview-scenario-missing-part` | 预览截图门禁未全满足，或资产缺少声明的 `data-ui-part` | 读 `error.detail.unmet` / `error.detail.part` 补齐后 `session.retry()` |

---

## 10. 交付前自检清单

1. **无 DOM 静态预检**：`forgeax project check --json` 默认仅汇报工程与 `uiAuthoringProfile`，不会直接逐个解析 `.ui.html/.ui.css`；在单测中直接调用异步 `validateUiAuthoring` 可在启动浏览器前秒级暴露全部 HTML/CSS/钩子诊断：
   ```ts
   import { validateUiAuthoring } from '@forgeax/engine/ui/authoring';

   const res = await validateUiAuthoring({ sourcePath: 'hud.ui.html', html, css });
   if (!res.ok) throw res.error; // 检查 res.error.detail.diagnostics
   ```
2. **真实交互验证**：运行 `forgeax project play <script> --require-ui --json`（可叠加 `--viewports`），验证真实点击触发界面变化、隐藏面板不可点且不可聚焦、按钮未被遮挡、零 console/page 错误——不要仅凭 DOM 中存在某段文字就判定界面可用。
3. **生命周期干净**：验证停止/重载/热更新后 `ui.dispose()` 正确卸载 host、停止定时器、移除事件监听与字体样式表，不留幽灵节点。
4. **3D 协同正常**：确认非交互 HUD 区域点击仍可穿透到 3D 场景，模态弹窗开启时点击不会误触 3D，Pointer Lock 状态切换符合预期。
