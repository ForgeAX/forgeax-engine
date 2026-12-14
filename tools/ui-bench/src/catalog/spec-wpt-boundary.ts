import type { AtlasPage } from './atlas-types.ts';

export const SPEC_WPT_BOUNDARY: readonly AtlasPage[] = [
  {
    id: 'wpt-flexbox-grid',
    dimension: 'css',
    badge: 'WPT Flex / Grid',
    title: 'WPT Flexbox & Grid Layout Boundary',
    titleZh: 'WPT Flex / Grid 布局标准边界 — order、收缩溢出、aspect-ratio 与 subgrid',
    subtitle:
      'Curated WPT layout edge cases covering flex paint ordering, min-width:0 shrink, aspect-ratio bounds, and subgrid attribution.',
    subtitleZh:
      '吸收自 Blitz 官方 WPT 套件的经典布局边界：Flex order 绘制顺序、min-width:0 溢出收缩、极端 aspect-ratio 安全边界与 subgrid 归因验证。',
    section: 'css-wpt-boundary',
    tags: ['div', 'span'],
    attributes: ['order', 'min-width:0', 'aspect-ratio', 'minmax()', 'subgrid'],
    specimens: [
      {
        id: 'wpt-flex-order-paint',
        propDim: 'composition',
        expectedStatus: 'supported',
        title: '01 · Flex order & Negative Margin Paint Ordering',
        titleZh: '01 · Flex order 重排与负边距重叠绘制顺序',
        description:
          'WPT css-flexbox paint ordering: visual order follows CSS `order`, later items paint over earlier ones.',
        descriptionZh:
          'WPT css-flexbox 经典绘制顺序校验：视觉顺序遵循 order，负边距重叠时后序节点覆盖前序节点。',
        attrs: ['display:flex', 'order:-1', 'margin-left:-14px'],
        height: 118,
        css: `.wpt-f { display:flex; align-items:center; padding:10px; background:#0f172a; border:1px solid #334155; border-radius:8px; }
.wpt-b { width:72px; height:48px; border-radius:8px; display:flex; align-items:center; justify-content:center; font-weight:700; font-size:11px; border:2px solid #0b101b; }
.wpt-b + .wpt-b { margin-left:-14px; }`,
        bodyHtml: `<div class="wpt-f">
  <div class="wpt-b" style="order:2;background:#0f766e;color:#fff">DOM#1 / ord:2</div>
  <div class="wpt-b" style="order:0;background:#1d4ed8;color:#fff">DOM#2 / ord:0</div>
  <div class="wpt-b" style="order:1;background:#b45309;color:#fff">DOM#3 / ord:1</div>
  <div class="wpt-b" style="order:-1;background:#be123c;color:#fff">DOM#4 / ord:-1</div>
</div>`,
      },
      {
        id: 'wpt-flex-min-width-zero',
        propDim: 'size-box',
        expectedStatus: 'supported',
        title: '02 · Flex Item min-width: 0 vs auto Ellipsis Shrink',
        titleZh: '02 · Flex 子项 min-width: 0 收缩截断边界',
        description:
          'WPT flex-minimum-size: without min-width:0 long text pushes flex container; with min-width:0 it clips cleanly.',
        descriptionZh:
          'WPT 最小尺寸收缩回归：验证 min-width: 0 配合 overflow: hidden + text-overflow: ellipsis 在窄容器下的收缩表现。',
        attrs: ['flex:1', 'min-width:0', 'text-overflow:ellipsis'],
        height: 120,
        css: `.wpt-bar { display:flex; gap:8px; align-items:center; width:360px; padding:8px 10px; background:#131b2e; border:1px solid #334155; border-radius:8px; }
.wpt-grow { flex:1; min-width:0; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; color:#e2e8f0; }
.wpt-tag { flex-shrink:0; padding:2px 8px; border-radius:999px; background:#0f766e; color:#fff; font-size:10px; font-weight:700; }`,
        bodyHtml: `<div class="wpt-bar">
  <span class="wpt-tag">FIXED</span>
  <span class="wpt-grow">ForgeAX-Engine-UI-Benchmark-Long-Unbreakable-Identifier-2026-WPT-Shrink-Check</span>
  <span class="wpt-tag">99ms</span>
</div>`,
      },
      {
        id: 'wpt-aspect-ratio-bounds',
        propDim: 'size-box',
        expectedStatus: 'supported',
        title: '03 · aspect-ratio with min/max Constraints (Zero-Safe)',
        titleZh: '03 · aspect-ratio 结合 min/max 约束边界',
        description:
          'WPT css-sizing/aspect-ratio: verifies ratio transfer under explicit width, explicit height, and max-height clamps.',
        descriptionZh:
          'WPT css-sizing/aspect-ratio 回归：验证定宽推高、定高推宽及 max-height 限幅下的比例传递与安全防溢出。',
        attrs: ['aspect-ratio:16/9', 'aspect-ratio:1/1', 'max-height:52px'],
        height: 126,
        css: `.wpt-ar-row { display:flex; gap:12px; align-items:flex-end; }
.wpt-ar { background:#1e293b; border:1px solid #38bdf8; border-radius:6px; display:flex; align-items:center; justify-content:center; font-size:10px; color:#e2e8f0; }`,
        bodyHtml: `<div class="wpt-ar-row">
  <div class="wpt-ar" style="width:96px;aspect-ratio:16/9">16:9 w=96</div>
  <div class="wpt-ar" style="height:54px;aspect-ratio:1/1">1:1 h=54</div>
  <div class="wpt-ar" style="width:120px;aspect-ratio:4/3;max-height:52px">4:3 max-h=52</div>
  <div class="wpt-ar" style="width:72px;aspect-ratio:2/1">2:1 w=72</div>
</div>`,
      },
      {
        id: 'wpt-grid-subgrid-probe',
        propDim: 'composition',
        wptFlags: ['subgrid'],
        expectedStatus: 'unsupported',
        title: '04 · CSS Subgrid Track Inheritance Probe (Known Unsupported)',
        titleZh: '04 · CSS Grid subgrid 轨道继承探针（已知未实现基线）',
        description:
          'WPT css-grid/subgrid: Browser aligns child tracks to parent columns; ForgeAX UI flags `subgrid` as unsupported.',
        descriptionZh:
          'WPT subgrid 归因探针：浏览器通过 subgrid 让子卡片共享父网格列宽，引擎当前标记为未实现（可用于升级后验收）。',
        attrs: ['grid-template-columns:subgrid', 'grid-column:span 2'],
        height: 132,
        css: `.wpt-sg-parent { display:grid; grid-template-columns:110px 1fr; gap:8px; background:#0f172a; padding:8px; border-radius:8px; border:1px solid #334155; }
.wpt-sg-child { grid-column:1 / -1; display:grid; grid-template-columns:subgrid; background:#1e293b; padding:6px; border-radius:6px; border:1px solid #475569; }
.wpt-sg-k { color:#72e5e0; font-weight:700; font-size:11px; }
.wpt-sg-v { color:#e2e8f0; font-size:11px; }`,
        bodyHtml: `<div class="wpt-sg-parent">
  <div class="wpt-sg-child"><span class="wpt-sg-k">Label A</span><span class="wpt-sg-v">Aligned to parent track 2</span></div>
  <div class="wpt-sg-child"><span class="wpt-sg-k">Longer Key</span><span class="wpt-sg-v">Should align vertically with above</span></div>
</div>`,
      },
    ],
  },
  {
    id: 'wpt-sizing-calc',
    dimension: 'css',
    badge: 'WPT Sizing / Flags',
    title: 'WPT Intrinsic Sizing, calc(), Float & Writing-Mode',
    titleZh: 'WPT 内在尺寸、calc()、浮动与书写模式归因探针',
    subtitle:
      'Directly mirrors Blitz WPT Runner failure-attribution flags (I: intrinsic-size, C: calc, F: float, W: writing-mode).',
    subtitleZh:
      '直接映射 Blitz 官方 WPT Runner 的核心失败归因维度（I 内在尺寸、C calc 表达式、F float 浮动、W writing-mode 竖排）。',
    section: 'css-wpt-boundary',
    tags: ['div', 'span', 'p'],
    attributes: ['fit-content', 'min-content', 'calc()', 'float', 'writing-mode'],
    specimens: [
      {
        id: 'wpt-intrinsic-sizing',
        propDim: 'size-box',
        wptFlags: ['intrinsic-size'],
        expectedStatus: 'partial',
        title: '01 · Intrinsic Keywords: min-content / max-content / fit-content',
        titleZh: '01 · 内在尺寸关键字 (min / max / fit-content)',
        description:
          'WPT Flag (I): compares intrinsic shrink-wrap widths across min-content, max-content, and fit-content.',
        descriptionZh:
          'WPT 归因标签 (I)：对比 min-content、max-content 与 fit-content 在短句与多词文本下的包裹宽度。',
        attrs: ['width:min-content', 'width:max-content', 'width:fit-content'],
        height: 146,
        css: `.wpt-in-box { background:#1e293b; border:1px solid #38bdf8; border-radius:6px; padding:4px 8px; margin-bottom:6px; font-size:11px; color:#f1f5f9; }`,
        bodyHtml: `<div class="wpt-in-box" style="width:min-content">min-content wrap test</div>
<div class="wpt-in-box" style="width:max-content">max-content single line width</div>
<div class="wpt-in-box" style="width:fit-content">fit-content bounded box</div>`,
      },
      {
        id: 'wpt-calc-nested',
        propDim: 'size-box',
        wptFlags: ['calc'],
        expectedStatus: 'supported',
        title: '02 · Mixed-Unit Nested calc() Width & Offset',
        titleZh: '02 · 混合单位嵌套 calc() 宽度与偏移计算',
        description:
          'WPT Flag (C): tests percentage minus pixel calc() inside flex/block containers.',
        descriptionZh:
          'WPT 归因标签 (C)：验证百分比与像素混合的嵌套 calc() 在容器内的精确尺寸解析。',
        attrs: ['width:calc(100% - 84px)', 'width:calc(50% - 6px)'],
        height: 118,
        css: `.wpt-calc-wrap { width:360px; background:#0f172a; padding:8px; border-radius:8px; border:1px solid #334155; }
.wpt-calc-row { display:flex; gap:12px; margin-top:6px; }
.wpt-calc-a { height:26px; background:#0f766e; border-radius:5px; padding:4px 8px; font-size:10px; color:#fff; }`,
        bodyHtml: `<div class="wpt-calc-wrap">
  <div class="wpt-calc-a" style="width:calc(100% - 60px)">calc(100% - 60px)</div>
  <div class="wpt-calc-row">
    <div class="wpt-calc-a" style="width:calc(50% - 6px);background:#1d4ed8">calc(50% - 6px)</div>
    <div class="wpt-calc-a" style="width:calc(50% - 6px);background:#1d4ed8">calc(50% - 6px)</div>
  </div>
</div>`,
      },
      {
        id: 'wpt-writing-mode-probe',
        propDim: 'typography',
        wptFlags: ['writing-mode'],
        expectedStatus: 'unsupported',
        title: '03 · Vertical Writing Mode Probe (WPT Flag W)',
        titleZh: '03 · 竖排书写模式 writing-mode: vertical-rl 探针',
        description:
          'WPT Flag (W): vertical-rl layout & text orientation; currently tracked as an unimplemented WPT layout axis.',
        descriptionZh:
          'WPT 归因标签 (W)：验证竖排文本与块流方向，用于跟踪底层引擎对竖排排版特性的支持进度。',
        attrs: ['writing-mode:vertical-rl'],
        height: 124,
        css: `.wpt-wm-row { display:flex; gap:12px; align-items:stretch; height:96px; }
.wpt-wm-box { writing-mode:vertical-rl; background:#1e293b; border:1px solid #72e5e0; border-radius:6px; padding:8px 6px; color:#f1f5f9; font-size:11px; }`,
        bodyHtml: `<div class="wpt-wm-row">
  <div class="wpt-wm-box">VERTICAL-RL</div>
  <div class="wpt-wm-box">竖排文本测试</div>
  <div class="sp-card" style="flex:1">Horizontal reference box next to vertical-rl items.</div>
</div>`,
      },
    ],
  },
  {
    id: 'wpt-stacking-clip',
    dimension: 'css',
    badge: 'WPT Stacking / Clip',
    title: 'WPT Stacking Context, Fixed Containment & Clip-Path',
    titleZh: 'WPT 层叠上下文、Fixed 包含块与裁剪边界',
    subtitle:
      'Regressions from FORGEAX.md & WPT css-position / css-masking: ancestor transform containment, z-index isolation, and clip-path.',
    subtitleZh:
      '结合 FORGEAX.md 引擎修复记录与 WPT 规范：祖先 transform 对 fixed 的包含块约束、z-index 层叠隔离与 clip-path 裁剪对比。',
    section: 'css-wpt-boundary',
    tags: ['div', 'span'],
    attributes: ['position:fixed', 'transform', 'z-index', 'clip-path', 'isolation'],
    specimens: [
      {
        id: 'wpt-fixed-in-transform',
        propDim: 'composition',
        expectedStatus: 'supported',
        title: '01 · Fixed Descendant Contained by Ancestor Transform',
        titleZh: '01 · 祖先 transform 约束 position: fixed 包含块',
        description:
          'FORGEAX.md regression: a transformed ancestor creates a containing block & stacking context for fixed children.',
        descriptionZh:
          'FORGEAX.md 核心回归：验证带 transform 的祖先节点正确约束内部 position: fixed 子元素，不穿透到根视口。',
        attrs: ['transform:translateZ(0)', 'position:fixed', 'z-index:10'],
        height: 132,
        css: `.wpt-stage { position:relative; display:flex; gap:14px; }
.wpt-host { width:190px; height:92px; background:#131b2e; border:1px solid #38bdf8; border-radius:8px; transform:translateZ(0); padding:8px; }
.wpt-fix { position:fixed; right:8px; bottom:8px; padding:4px 8px; background:#0f766e; color:#fff; border-radius:6px; font-size:10px; font-weight:700; }
.wpt-cover { position:relative; z-index:20; width:140px; height:92px; background:#1e293b; border:1px solid #94a3b8; border-radius:8px; padding:8px; font-size:11px; }`,
        bodyHtml: `<div class="wpt-stage">
  <div class="wpt-host">Transformed Host<div class="wpt-fix">fixed inside</div></div>
  <div class="wpt-cover">Sibling z-index:20 stays above host</div>
</div>`,
      },
      {
        id: 'wpt-clip-path-boundary',
        propDim: 'color-surface',
        wptFlags: ['clip-path-adv'],
        expectedStatus: 'partial',
        title: '02 · clip-path: polygon() vs inset(... round ...)',
        titleZh: '02 · clip-path 支持边界：polygon() vs inset round',
        description:
          'UI_AUTHORING_PROFILE marks `clip-path` round/evenodd keywords as unsupported while polygon/inset work natively.',
        descriptionZh:
          '对比准入支持的 polygon()/inset() 与 profile 标记未实现的 inset(... round ...) 关键字表现。',
        attrs: ['clip-path:polygon()', 'clip-path:inset(6px round 14px)'],
        height: 124,
        css: `.wpt-cp-row { display:flex; gap:14px; }
.wpt-cp { width:120px; height:76px; background:linear-gradient(135deg,#0f766e,#2563eb); color:#fff; font-size:10px; font-weight:700; display:flex; align-items:center; justify-content:center; }`,
        bodyHtml: `<div class="wpt-cp-row">
  <div class="wpt-cp" style="clip-path:polygon(12% 0%,100% 0%,88% 100%,0% 100%)">polygon (支持)</div>
  <div class="wpt-cp" style="clip-path:inset(6px round 16px)">inset round (边界)</div>
</div>`,
      },
    ],
  },
];
