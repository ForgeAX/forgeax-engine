import type { AtlasPage } from './atlas-types.ts';

export const SPEC_CSS_LAYOUT: readonly AtlasPage[] = [
  {
    id: 'css-borders-radius-outline',
    dimension: 'css',
    badge: 'border & radius',
    title: 'CSS Border Styles, Asymmetric Radius, CSS Triangles & Outline',
    titleZh: 'CSS 边框与轮廓 — 8 种边框线型、纯 CSS 三角形、非对称椭圆圆角与 Outline',
    subtitle:
      'Enumerates all 8 border-styles, per-side border colors/triangles, elliptical & per-corner radii, and outline/outline-offset.',
    subtitleZh:
      '完整枚举全部 8 种 border-style、四边异色与纯 CSS 边框三角形、单角/椭圆圆角以及 outline 外轮廓偏移（含不支持关键字探测）。',
    section: 'css-box-surface',
    tags: ['div'],
    attributes: ['border-style', 'border-color', 'border-radius', 'outline', 'outline-offset'],
    specimens: [
      {
        id: 'eight-border-styles',
        title:
          '01 · All 8 CSS border-style Keywords (solid · dashed · dotted · double · groove · ridge · inset · outset)',
        titleZh:
          '01 · 全部 8 种 CSS 边框线型对比 (实线 · 虚线 · 点线 · 双线 · 凹槽 · 脊线 · 内嵌 · 外凸)',
        description:
          'Tests Vello/Blitz stroke & 3D bevel painting across all 8 standard CSS border styles.',
        descriptionZh:
          '在同一画布中逐个对比 CSS 标准定义的 8 种边框线型在浏览器与 Blitz 光栅器中的绘制形态。',
        attrs: ['solid', 'dashed', 'dotted', 'double', 'groove', 'ridge', 'inset', 'outset'],
        height: 148,
        css: `.bs { padding:6px 8px; background:#131b2e; border-width:4px; border-color:#38bdf8; border-radius:4px; text-align:center; font-size:11px; font-weight:700; }`,
        bodyHtml: `<div class="sp-grid-4">
          <div class="bs" style="border-style:solid;">solid</div>
          <div class="bs" style="border-style:dashed;">dashed</div>
          <div class="bs" style="border-style:dotted;">dotted</div>
          <div class="bs" style="border-style:double;border-width:5px;">double</div>
          <div class="bs" style="border-style:groove;border-color:#818cf8;">groove</div>
          <div class="bs" style="border-style:ridge;border-color:#818cf8;">ridge</div>
          <div class="bs" style="border-style:inset;border-color:#34d399;">inset</div>
          <div class="bs" style="border-style:outset;border-color:#34d399;">outset</div>
        </div>`,
      },
      {
        id: 'per-side-borders-triangles',
        title: '02 · Per-Side Widths/Colors & Pure-CSS Transparent-Border Triangles',
        titleZh: '02 · 四边独立颜色/宽度与经典纯 CSS 透明边框三角形 (Tooltip 箭头)',
        description:
          'Verifies diagonal miter joins on 4-color borders and 0x0 CSS arrow triangles.',
        descriptionZh:
          '检验四边不同颜色时的 45 度斜接缝（Miter Join），以及经典的 0x0 宽高透明边框三角形技巧！',
        attrs: ['border-color: 4 colors', '0x0 transparent border triangle'],
        height: 122,
        bodyHtml: `<div class="sp-row" style="justify-content:space-around;">
          <div style="width:110px;height:54px;background:#131b2e;border-style:solid;border-width:8px;border-color:#38bdf8 #facc15 #f43f5e #22c55e;display:flex;align-items:center;justify-content:center;font-size:10px;font-weight:700;">4-Color Miter</div>
          <div style="width:0;height:0;border-left:24px solid transparent;border-right:24px solid transparent;border-bottom:44px solid #38bdf8;"></div>
          <div style="width:0;height:0;border-top:22px solid transparent;border-bottom:22px solid transparent;border-left:40px solid #a855f7;"></div>
          <div style="padding:10px 14px;background:#131b2e;border-left:4px solid #22c55e;border-bottom:2px solid #334155;">Callout Bar</div>
        </div>`,
      },
      {
        id: 'radius-geometry-overflow',
        title: '03 · border-radius Geometry (Leaf · Tab · Elliptical · Pill + Inner Overflow Clip)',
        titleZh: '03 · 复杂圆角几何 (对角叶片 · 顶部标签页 · 双半径椭圆角 · 胶囊子元素裁切)',
        description:
          'Tests 4-corner radii, slash elliptical radii (50px / 18px), and child clipping.',
        descriptionZh:
          '测试四角独立圆角、斜杠水平/垂直双半径椭圆角，以及圆角容器对内部直角色块的 overflow: hidden 裁切。',
        attrs: ['24px 4px 24px 4px', '14px 14px 0 0', '45px / 18px', 'overflow: hidden'],
        height: 124,
        css: `.rb { height:56px; background:#172554; border:2px solid #60a5fa; display:flex; align-items:center; justify-content:center; font-size:10px; font-weight:700; }`,
        bodyHtml: `<div class="sp-grid-4">
          <div class="rb" style="border-radius:24px 4px 24px 4px;">Leaf 24/4</div>
          <div class="rb" style="border-radius:16px 16px 0 0;border-color:#34d399;">Top Tab</div>
          <div class="rb" style="border-radius:45px / 18px;border-color:#c084fc;">Elliptical</div>
          <div class="rb" style="border-radius:999px;overflow:hidden;padding:0;"><div style="width:50%;height:100%;background:#2563eb;"></div><div style="width:50%;height:100%;background:#059669;"></div></div>
        </div>`,
      },
      {
        id: 'outline-and-offset',
        title:
          '04 · outline & outline-offset (Solid Focus Ring vs Dashed Unsupported Keyword Probe)',
        titleZh: '04 · outline 外轮廓与 outline-offset 偏移间距 (实线焦点环 vs 虚线边界探测)',
        description:
          'Proves outline does not affect box layout size and probes solid vs dashed outline.',
        descriptionZh:
          '验证 outline 不占用布局空间及 outline-offset 外扩距离，同时探测 UI_AUTHORING_PROFILE 标注的虚线轮廓差异。',
        attrs: ['outline: 2px solid', 'outline-offset: 4px', 'outline: 2px dashed (probe)'],
        height: 118,
        bodyHtml: `<div class="sp-grid-3" style="padding:8px 4px;">
          <div class="sp-card" style="outline:2px solid #38bdf8;text-align:center;">solid 0px offset</div>
          <div class="sp-card" style="outline:2px solid #22c55e;outline-offset:4px;text-align:center;">offset: 4px</div>
          <div class="sp-card" style="outline:2px dashed #f59e0b;outline-offset:3px;text-align:center;">dashed probe</div>
        </div>`,
      },
    ],
  },
  {
    id: 'css-box-shadow',
    dimension: 'css',
    badge: 'box-shadow',
    title: 'CSS Box-Shadow — Elevation, Spread Rings, Multi-Glow & Inset',
    titleZh: 'CSS 盒阴影 (box-shadow) — 悬浮层级、零模糊扩散环、多层霓虹与内凹阴影',
    subtitle:
      'Tests blur radius, spread radius rings, negative spread shadows, multi-shadow neon layers, and inset inner shadows.',
    subtitleZh:
      '逐项对比不同模糊半径悬浮阴影、0px 模糊扩散边框环、多层叠加霓虹辉光以及 inset 凹陷槽阴影效果。',
    section: 'css-box-surface',
    tags: ['div'],
    attributes: ['box-shadow', 'spread-radius', 'inset', 'multi-layer shadow'],
    specimens: [
      {
        id: 'outer-elevation-spread',
        title: '01 · Outer Drop Shadow · Hard Retro Offset · 0-Blur Spread Ring',
        titleZh: '01 · 柔和悬浮外投影 · 硬边复古像素投影 · 零模糊 Spread 聚焦环',
        description:
          'Compares Gaussian shadow blur against crisp 0-blur offset and 0 0 0 4px spread rings.',
        descriptionZh:
          '对比高斯模糊投影、无模糊硬边偏移块阴影以及现代 UI 最常用的 0 0 0 4px 零模糊扩展环。',
        attrs: ['0 10px 20px rgba(...)', '5px 5px 0 #38bdf8', '0 0 0 4px rgba(...)'],
        height: 124,
        css: `.sb { height:54px; background:#131b2e; border:1px solid #334155; border-radius:8px; display:flex; align-items:center; justify-content:center; font-weight:700; font-size:11px; }`,
        bodyHtml: `<div class="sp-grid-3" style="padding:8px 4px;">
          <div class="sb" style="box-shadow:0 10px 22px rgba(0,0,0,0.85);">Soft Elevation</div>
          <div class="sb" style="border-color:#f8fafc;box-shadow:5px 5px 0px #38bdf8;">Hard 5px Offset</div>
          <div class="sb" style="border-color:#22c55e;box-shadow:0 0 0 4px rgba(34,197,94,0.32);">4px Spread Ring</div>
        </div>`,
      },
      {
        id: 'inset-and-multilayer',
        title: '02 · inset Inner Recess Shadow & Combined Outer + Inset Neon Bevel',
        titleZh: '02 · inset 内凹槽阴影与“外发光 + 内高光”复合游戏面板立体阴影',
        description:
          'Tests inset keyword clipping inside rounded corners and comma-separated shadow stacks.',
        descriptionZh:
          '测试圆角矩形内部的 inset 内阴影裁切，以及同时声明内外多层阴影时的复合渲染精度。',
        attrs: ['inset 0 3px 10px', 'outer + inset stacked'],
        height: 124,
        css: `.sb { height:56px; border-radius:10px; display:flex; align-items:center; justify-content:center; font-weight:700; font-size:11px; }`,
        bodyHtml: `<div class="sp-grid-2" style="padding:6px 4px;">
          <div class="sb" style="background:#090d16;border:1px solid #28354f;box-shadow:inset 0 4px 12px rgba(0,0,0,0.95), inset 0 0 12px rgba(56,189,248,0.25);">Recessed Inset Slot</div>
          <div class="sb" style="background:#1e1b4b;border:1px solid #818cf8;box-shadow:0 0 16px rgba(99,102,241,0.55), inset 0 2px 0 rgba(255,255,255,0.28);">Outer Glow + Top Specular</div>
        </div>`,
      },
    ],
  },
  {
    id: 'css-sizing-boxmodel',
    dimension: 'css',
    badge: 'width, box-sizing & calc',
    title: 'CSS Sizing, Box-Sizing, Min/Max Constraints, Aspect-Ratio & Math',
    titleZh: 'CSS 尺寸与盒模型 — border-box vs content-box、最小最大约束与 calc/clamp',
    subtitle:
      'Tests content-box vs border-box math, min/max clamping, aspect-ratio boxes, CSS variables, and calc()/min()/max()/clamp().',
    subtitleZh:
      '精确检验 content-box 与 border-box 实际占位宽度差异、min/max 边界钳制、宽高比推导及 CSS 变量与数学函数。',
    section: 'css-box-surface',
    tags: ['div'],
    attributes: [
      'box-sizing',
      'min-width',
      'max-width',
      'aspect-ratio',
      'var(--x)',
      'calc()',
      'clamp()',
    ],
    specimens: [
      {
        id: 'content-vs-border-box',
        title:
          '01 · box-sizing: border-box (160px total) vs content-box (160px + 24px pad + 8px border = 192px)',
        titleZh:
          '01 · box-sizing 宽度对比：border-box (总宽 160px) vs content-box (实际撑大至 192px)',
        description:
          'Both divs declare width: 160px; padding: 12px; border: 4px solid — revealing exact 32px difference.',
        descriptionZh:
          '两个色块声明完全相同的 width:160px; padding:12px; border:4px，直观展示 32px 盒模型计算差异。',
        attrs: ['box-sizing: border-box', 'box-sizing: content-box'],
        height: 132,
        bodyHtml: `<div style="display:flex;flex-direction:column;gap:8px;align-items:flex-start;">
          <div style="box-sizing:border-box;width:180px;padding:6px 14px;border:4px solid #38bdf8;background:#172554;font-weight:700;font-size:11px;">border-box (180px exact)</div>
          <div style="box-sizing:content-box;width:180px;padding:6px 14px;border:4px solid #f59e0b;background:#422006;font-weight:700;font-size:11px;">content-box (216px outer)</div>
        </div>`,
      },
      {
        id: 'minmax-calc-vars',
        title: '02 · CSS Custom Properties (--bar) + calc(), min(), max() & aspect-ratio',
        titleZh: '02 · CSS 自定义变量 (--bar) 与 calc() / min() / max() 动态宽度及 aspect-ratio',
        description: 'Computes widths dynamically from CSS variables and math expressions.',
        descriptionZh:
          '测试作用域 CSS 变量继承与 calc(100% - 80px)、min()、aspect-ratio 组合尺寸推导。',
        attrs: ['--unit: 40px', 'calc(100% - 90px)', 'aspect-ratio: 2/1'],
        height: 132,
        css: `.math-host { --unit: 44px; --accent: #22c55e; display:flex; align-items:center; gap:10px; }`,
        bodyHtml: `<div class="math-host">
          <div style="width:calc(var(--unit) * 2);aspect-ratio:2/1;background:#052e16;border:1.5px solid var(--accent);border-radius:6px;display:flex;align-items:center;justify-content:center;font-weight:700;font-size:11px;">88x44 2:1</div>
          <div style="width:calc(100% - 110px);padding:10px;background:#131b2e;border:1.5px solid #38bdf8;border-radius:6px;font-weight:700;font-size:11px;">calc(100% - 110px)</div>
        </div>`,
      },
    ],
  },
  {
    id: 'css-margin-padding-logical',
    dimension: 'css',
    badge: 'margin, padding & logical',
    title: 'CSS Margin Collapsing, Negative Overlap & Logical Properties',
    titleZh: 'CSS 内外边距 — 外边距折叠、负边距头像叠压与 RTL 逻辑属性',
    subtitle:
      'Tests vertical margin collapse, negative margin avatar stacks, margin: 0 auto centering, and inline/block logical properties.',
    subtitleZh:
      '测试相邻块级元素垂直外边距折叠（Margin Collapse）、负外边距小队头像重叠以及支持 RTL 翻转的逻辑边距属性。',
    section: 'css-box-surface',
    tags: ['div', 'span'],
    attributes: [
      'margin collapse',
      'margin-left: -12px',
      'margin: 0 auto',
      'padding-inline-start',
      'border-inline-start',
    ],
    specimens: [
      {
        id: 'negative-margin-and-auto',
        title: '01 · Negative Margin Overlapping Avatar Stack & margin: 0 auto Centering',
        titleZh: '01 · 负外边距 (margin-left: -12px) 小队头像叠压环与 margin: 0 auto 水平居中',
        description:
          'Overlaps circular badges via negative left margin and centers a fixed-width block via auto margins.',
        descriptionZh:
          '验证游戏组队栏常用的负边距圆环头像层叠效果，以及块级元素 margin: 0 auto 居中。',
        attrs: ['margin-left: -12px', 'margin: 0 auto'],
        height: 120,
        css: `.av { width:38px; height:38px; border-radius:999px; border:2.5px solid #0b101b; display:inline-flex; align-items:center; justify-content:center; font-weight:700; font-size:11px; }`,
        bodyHtml: `<div class="sp-grid-2" style="align-items:center;">
          <div style="display:flex;align-items:center;padding-left:4px;">
            <span class="av" style="background:#2563eb;">P1</span>
            <span class="av" style="background:#7c3aed;margin-left:-12px;">P2</span>
            <span class="av" style="background:#059669;margin-left:-12px;">P3</span>
            <span class="av" style="background:#d97706;margin-left:-12px;">+4</span>
          </div>
          <div style="background:#131b2e;padding:6px;border-radius:7px;border:1px dashed #334155;">
            <div style="width:110px;margin:0 auto;background:#1d4ed8;border-radius:5px;padding:4px;text-align:center;font-weight:700;font-size:11px;">0 auto</div>
          </div>
        </div>`,
      },
      {
        id: 'logical-inline-rtl',
        title:
          '02 · Logical Properties (padding-inline-start & border-inline-start) Under LTR vs RTL',
        titleZh:
          '02 · CSS 逻辑属性 (padding-inline-start / border-inline-start) 在 LTR 与 RTL 下的自动镜像',
        description:
          'Same CSS class flips its accent border and indent from left (LTR) to right (RTL) automatically.',
        descriptionZh:
          '完全相同的 CSS 类名在 dir="ltr" 与 dir="rtl" 下自动将左侧高亮条与内缩翻转至右侧！',
        attrs: ['padding-inline-start: 14px', 'border-inline-start: 4px solid #38bdf8'],
        height: 120,
        css: `.lcard { background:#131b2e; padding-block:8px; padding-inline-start:14px; padding-inline-end:8px; border-inline-start:4px solid #38bdf8; border-radius:5px; font-weight:600; }`,
        bodyHtml: `<div class="sp-grid-2">
          <div class="lcard" dir="ltr">dir="ltr" (Start = Left)</div>
          <div class="lcard" dir="rtl" style="border-inline-start-color:#f472b6;">dir="rtl" (Start = Right)</div>
        </div>`,
      },
    ],
  },
  {
    id: 'css-position-zindex-overflow',
    dimension: 'css',
    badge: 'position & overflow',
    title: 'CSS Positioning, z-index Stacking, Overflow Clipping & Visibility/Float',
    titleZh: 'CSS 定位、z-index 层叠上下文、溢出裁剪与 Visibility / Float 环绕',
    subtitle:
      'Tests relative/absolute corner pinning, inset centering, z-index ordering, overflow hidden/clip, visibility: hidden, and float.',
    subtitleZh:
      '覆盖相对/绝对四角锚定、inset 居中、正负 z-index 层叠顺序、overflow 裁剪、visibility 占位隐藏及 float 图文环绕。',
    section: 'css-layout-effects',
    tags: ['div', 'span'],
    attributes: [
      'position: absolute',
      'inset: 0',
      'z-index',
      'overflow: hidden',
      'overflow: auto',
      'overflow: scroll',
      'visibility: hidden',
      'float: left',
    ],
    specimens: [
      {
        id: 'absolute-inset-zindex',
        title: '01 · position: relative + absolute Corner Badges, inset Centering & z-index Order',
        titleZh: '01 · 相对/绝对四角角标锚定、inset:0 居中与 z-index 三层叠压顺序',
        description:
          'Pins HUD badges to corners and stacks z-index: 30 > 20 > 10 overlapping cards.',
        descriptionZh:
          '测试游戏道具槽常用的四角等级/数量绝对定位角标，以及三个重叠图层的 z-index 前后遮挡关系。',
        attrs: ['position: relative|absolute', 'top/right/bottom/left', 'z-index: 10|20|30'],
        height: 132,
        css: `.stage { position:relative; height:82px; background:#131b2e; border:1px solid #334155; border-radius:8px; }
              .pin { position:absolute; padding:2px 7px; border-radius:4px; font-size:10px; font-weight:700; }`,
        bodyHtml: `<div class="sp-grid-2">
          <div class="stage">
            <span class="pin" style="top:6px;left:6px;background:#2563eb;">TL</span>
            <span class="pin" style="top:-6px;right:-6px;background:#e11d48;border-radius:999px;">99+</span>
            <span class="pin" style="inset:0;margin:auto;width:88px;height:24px;background:#059669;text-align:center;">inset:0</span>
          </div>
          <div class="stage">
            <div style="position:absolute;left:14px;top:10px;width:90px;height:44px;background:#1e3a8a;border:1px solid #60a5fa;border-radius:6px;z-index:10;padding:4px;font-size:10px;">z:10</div>
            <div style="position:absolute;left:52px;top:22px;width:90px;height:44px;background:#701a75;border:1px solid #f472b6;border-radius:6px;z-index:30;padding:4px;font-size:10px;font-weight:700;">z:30 Top</div>
            <div style="position:absolute;left:94px;top:12px;width:90px;height:44px;background:#065f46;border:1px solid #34d399;border-radius:6px;z-index:20;padding:4px;font-size:10px;">z:20</div>
          </div>
        </div>`,
      },
      {
        id: 'overflow-visibility-float',
        title:
          '02 · overflow: visible vs hidden · visibility: hidden (Keeps Space) · float: left Wrap',
        titleZh: '02 · overflow 溢出可见与裁剪 · visibility: hidden 保留占位 · float 左浮动环绕',
        description:
          'Contrasts overflow clipping, space-preserving visibility: hidden, and floated drop-cap layout.',
        descriptionZh:
          '同屏检验超出边界的子色块裁剪、visibility: hidden 隐藏但保留盒占位，以及 float: left 文字环绕。',
        attrs: ['overflow: visible|hidden', 'visibility: hidden', 'float: left'],
        height: 132,
        bodyHtml: `<div class="sp-grid-3">
          <div class="sp-card" style="overflow:hidden;position:relative;height:78px;">
            <strong>overflow:hidden</strong>
            <div style="position:absolute;right:-18px;bottom:-14px;width:64px;height:44px;background:#2563eb;border-radius:8px;"></div>
          </div>
          <div class="sp-card" style="height:78px;">
            <span class="sp-pill">A</span>
            <span class="sp-pill" style="visibility:hidden;">HIDDEN</span>
            <span class="sp-pill">C (gap kept)</span>
          </div>
          <div class="sp-card" style="height:78px;font-size:10px;line-height:1.35;">
            <span style="float:left;width:26px;height:26px;background:#a855f7;border-radius:5px;margin:0 6px 2px 0;text-align:center;line-height:26px;font-weight:700;font-size:13px;">F</span>
            Floated emblem wraps multi-line body copy cleanly around its box.
          </div>
        </div>`,
      },
      {
        id: 'overflow-scroll-auto-bars',
        title:
          '03 · overflow: auto & overflow: scroll — Vertical / Horizontal Scrollbars & Live Wheel Scroll',
        titleZh:
          '03 · overflow: auto / scroll 滚动条与可交互滚轮滚动 (纵向列表 · 双向轨道 · 横向条)',
        description:
          'Compares overflow-y: auto, overflow: scroll (both axes), and overflow-x: auto horizontal strips with live wheel scrolling.',
        descriptionZh:
          '同屏对比纵向自动滚动条（overflow-y: auto）、双向强制滚动条（overflow: scroll）及横向滚动容器，支持直接在画布内滚轮滚动。',
        attrs: ['overflow-y: auto', 'overflow: scroll', 'overflow-x: auto'],
        height: 146,
        css: `.sc-grid { display:grid; grid-template-columns:repeat(3, minmax(0, 1fr)); gap:8px; }
              .sc-col { min-width:0; }
              .sc-box { background:#131b2e; border:1px solid #334155; border-radius:7px; padding:5px 7px; height:86px; font-size:10px; overscroll-behavior:contain; }
              .sc-row { padding:3px 5px; border-bottom:1px solid rgba(148,163,184,0.16); color:#cbd5e1; white-space:nowrap; }
              .sc-strip { display:flex; flex-wrap:nowrap; gap:5px; width:max-content; padding-top:16px; }
              .sc-pill { flex:0 0 auto; padding:4px 8px; border-radius:5px; background:#1e293b; border:1px solid #38bdf8; color:#e0f2fe; font-weight:600; }`,
        bodyHtml: `<div class="sc-grid">
          <div class="sc-col">
            <div class="sc-box" style="overflow-y:auto;">
              <div class="sc-row">#01 Quest: Starfall</div>
              <div class="sc-row">#02 Quest: Iron Gate</div>
              <div class="sc-row">#03 Quest: Deep Core</div>
              <div class="sc-row">#04 Quest: Void Rift</div>
              <div class="sc-row">#05 Quest: Solar Arc</div>
              <div class="sc-row">#06 Quest: Apex Raid</div>
            </div>
            <div class="sp-caption">overflow-y: auto</div>
          </div>
          <div class="sc-col">
            <div class="sc-box" style="overflow:scroll;">
              <div style="width:220px;">
                <div class="sc-row">Wide X+Y Telemetry Row 01</div>
                <div class="sc-row">Wide X+Y Telemetry Row 02</div>
                <div class="sc-row">Wide X+Y Telemetry Row 03</div>
                <div class="sc-row">Wide X+Y Telemetry Row 04</div>
                <div class="sc-row">Wide X+Y Telemetry Row 05</div>
              </div>
            </div>
            <div class="sp-caption">overflow: scroll</div>
          </div>
          <div class="sc-col">
            <div class="sc-box" style="overflow-x:auto;overflow-y:hidden;">
              <div class="sc-strip">
                <span class="sc-pill">Tank</span><span class="sc-pill">Healer</span><span class="sc-pill">Ranger</span><span class="sc-pill">Mage</span><span class="sc-pill">Rogue</span>
              </div>
            </div>
            <div class="sp-caption">overflow-x: auto</div>
          </div>
        </div>`,
      },
    ],
  },
  {
    id: 'css-flexbox',
    dimension: 'css',
    badge: 'display: flex',
    title: 'CSS Flexbox Complete Matrix — Directions, Justify, Align, Wrap & Grow/Order',
    titleZh: 'CSS Flexbox 弹性布局全矩阵 — 方向、6 种主轴分布、5 种对齐、换行与权重排序',
    subtitle:
      'Exhaustively compares flex-direction, all 6 justify-content modes, align-items (incl. baseline), flex-wrap, flex-grow/shrink, and order.',
    subtitleZh:
      '逐项穷举主轴反转、6 种 justify-content 空间分配、含 baseline 在内的交叉轴对齐、换行间距以及 flex 伸缩比与 order 重排。',
    section: 'css-layout-effects',
    tags: ['div', 'span'],
    attributes: [
      'flex-direction',
      'justify-content',
      'align-items: baseline',
      'flex-wrap',
      'flex-grow',
      'order',
    ],
    specimens: [
      {
        id: 'flex-justify-all-6',
        title:
          '01 · All 6 justify-content Modes (start · center · end · space-between · around · evenly)',
        titleZh: '01 · 全部 6 种 justify-content 主轴空间分布模式对比',
        description:
          'Places 3 fixed 28px pills inside identical flex tracks across all 6 distribution modes.',
        descriptionZh:
          '在六个等宽轨道内放入三枚固定色块，直观对比 space-between、space-around 与 space-evenly 的留白数学差异。',
        attrs: [
          'flex-start',
          'center',
          'flex-end',
          'space-between',
          'space-around',
          'space-evenly',
        ],
        height: 158,
        css: `.ft { display:flex; background:#131b2e; border:1px solid #28354f; border-radius:6px; padding:4px 6px; }
              .fd { width:26px; height:16px; background:#38bdf8; border-radius:4px; font-size:9px; color:#090d16; font-weight:700; text-align:center; line-height:16px; }`,
        bodyHtml: `<div class="sp-grid-2">
          <div><div class="ft" style="justify-content:flex-start;gap:4px;"><span class="fd">1</span><span class="fd">2</span><span class="fd">3</span></div><div class="sp-caption">flex-start</div></div>
          <div><div class="ft" style="justify-content:center;gap:4px;"><span class="fd">1</span><span class="fd">2</span><span class="fd">3</span></div><div class="sp-caption">center</div></div>
          <div><div class="ft" style="justify-content:space-between;"><span class="fd">1</span><span class="fd">2</span><span class="fd">3</span></div><div class="sp-caption">space-between</div></div>
          <div><div class="ft" style="justify-content:space-around;"><span class="fd">1</span><span class="fd">2</span><span class="fd">3</span></div><div class="sp-caption">space-around</div></div>
          <div><div class="ft" style="justify-content:space-evenly;"><span class="fd">1</span><span class="fd">2</span><span class="fd">3</span></div><div class="sp-caption">space-evenly</div></div>
          <div><div class="ft" style="flex-direction:row-reverse;gap:4px;"><span class="fd" style="background:#f472b6;">1</span><span class="fd">2</span><span class="fd">3</span></div><div class="sp-caption">row-reverse</div></div>
        </div>`,
      },
      {
        id: 'flex-align-baseline-stretch',
        title: '02 · align-items — stretch · center · flex-end · baseline',
        titleZh:
          '02 · 交叉轴对齐 (stretch 拉伸填满 · center 垂直居中 · flex-end 底对齐 · baseline 文字基线)',
        description: 'Tests cross-axis alignment including mixed-font-size baseline alignment.',
        descriptionZh:
          '对比无固定高度子项的 stretch 自动拉伸，以及字号悬殊元素在 align-items: baseline 下的文字底线对齐。',
        attrs: ['align-items: stretch', 'align-items: center', 'align-items: baseline'],
        height: 128,
        css: `.fa { display:flex; gap:6px; height:64px; background:#131b2e; border:1px solid #28354f; border-radius:6px; padding:6px; }
              .fb { background:#2563eb; border-radius:4px; padding:3px 7px; font-weight:700; }`,
        bodyHtml: `<div class="sp-grid-3">
          <div><div class="fa" style="align-items:stretch;"><span class="fb">A</span><span class="fb" style="background:#7c3aed;">B</span></div><div class="sp-caption">stretch</div></div>
          <div><div class="fa" style="align-items:center;"><span class="fb" style="height:24px;">A</span><span class="fb" style="height:38px;background:#059669;">B</span></div><div class="sp-caption">center</div></div>
          <div><div class="fa" style="align-items:baseline;"><span class="fb" style="font-size:20px;">20px</span><span class="fb" style="font-size:10px;background:#d97706;">10px</span></div><div class="sp-caption">baseline</div></div>
        </div>`,
      },
      {
        id: 'flex-grow-order-wrap',
        title: '03 · flex-grow Ratios (1 : 2 : 1), order Reordering & flex-wrap Multi-Row',
        titleZh: '03 · flex-grow 弹性分配比例 (1:2:1)、order 视觉重排与 flex-wrap 自动折行',
        description: 'Verifies proportional free-space growth and CSS order: -1 visual promotion.',
        descriptionZh:
          '验证剩余空间按 1:2:1 比例分配，以及 DOM 排在末尾的元素通过 order: -1 排到视觉首位。',
        attrs: ['flex: 1', 'flex: 2', 'order: -1', 'flex-wrap: wrap'],
        height: 132,
        css: `.fg { background:#1e293b; border:1px solid #38bdf8; border-radius:5px; padding:5px 8px; text-align:center; font-weight:700; font-size:11px; }`,
        bodyHtml: `<div style="display:flex;gap:8px;">
          <div class="fg" style="flex:1;">flex: 1</div>
          <div class="fg" style="flex:2;border-color:#a855f7;background:#2e1065;">flex: 2 (Double Growth)</div>
          <div class="fg" style="flex:1;">flex: 1</div>
        </div>
        <div style="display:flex;gap:8px;">
          <div class="fg">DOM 1st (order:0)</div>
          <div class="fg">DOM 2nd (order:0)</div>
          <div class="fg" style="order:-1;border-color:#22c55e;background:#052e16;">DOM 3rd -> order: -1 (First!)</div>
        </div>`,
      },
    ],
  },
  {
    id: 'css-grid',
    dimension: 'css',
    badge: 'display: grid',
    title: 'CSS Grid Complete Matrix — Tracks, Template-Areas, Spanning & Layering',
    titleZh: 'CSS Grid 网格布局全矩阵 — 轨道函数、命名区域、跨行跨列 Bento 与同格叠层',
    subtitle:
      'Tests repeat/minmax/fr tracks, grid-template-areas, row/column spanning, dense packing, and same-cell HUD overlays.',
    subtitleZh:
      '涵盖 fr/minmax 响应式轨道、直观的 ASCII 命名区域（grid-template-areas）、跨行跨列 Bento 磁贴及无需绝对定位的同格叠层。',
    section: 'css-layout-effects',
    tags: ['div'],
    attributes: [
      'grid-template-columns',
      'minmax()',
      'grid-template-areas',
      'grid-column: span 2',
      'grid-area: 1/1',
    ],
    specimens: [
      {
        id: 'grid-areas-bento',
        title: '01 · Named grid-template-areas & Multi-Cell Bento Spanning (row/col span 2)',
        titleZh: '01 · grid-template-areas 命名仪表盘区域与跨行跨列 Bento 磁贴',
        description: 'Lays out a named header/nav/main grid alongside a 2D spanned bento mosaic.',
        descriptionZh:
          '左侧验证经典的 head/side/main 命名区域映射，右侧验证跨 2 列与跨 2 行的 Bento 卡片拼图。',
        attrs: ['grid-template-areas', 'grid-column: span 2', 'grid-row: span 2'],
        height: 146,
        css: `.ga { display:grid; grid-template-columns:64px 1fr; grid-template-rows:26px 1fr; grid-template-areas:"hd hd" "nv mn"; gap:5px; height:96px; }
              .gc { background:#172554; border:1px solid #3b82f6; border-radius:5px; padding:4px 7px; font-size:10px; font-weight:700; }`,
        bodyHtml: `<div class="sp-grid-2">
          <div class="ga">
            <div class="gc" style="grid-area:hd;background:#1e1b4b;border-color:#818cf8;">area: hd</div>
            <div class="gc" style="grid-area:nv;">nv</div>
            <div class="gc" style="grid-area:mn;background:#052e16;border-color:#22c55e;">area: mn</div>
          </div>
          <div style="display:grid;grid-template-columns:repeat(3,1fr);grid-auto-rows:45px;gap:5px;">
            <div class="gc" style="grid-row:span 2;background:#3b0764;border-color:#c084fc;">row span 2</div>
            <div class="gc" style="grid-column:span 2;">col span 2</div>
            <div class="gc">1x1</div>
            <div class="gc" style="border-color:#facc15;">1x1</div>
          </div>
        </div>`,
      },
      {
        id: 'grid-same-cell-overlay',
        title: '02 · Same-Cell Overlapping Grid Layers (grid-area: 1 / 1) & dense Auto-Flow',
        titleZh: '02 · 同格多层叠加 (grid-area: 1 / 1 无绝对定位叠层) 与 dense 紧凑回填',
        description:
          'Stacks background bar and centered text label in grid-area: 1/1 without position: absolute.',
        descriptionZh:
          '现代 CSS 技巧：让背景进度色块与前景居中文本共享 grid-area: 1 / 1 实现无绝对定位的完美居中叠层！',
        attrs: ['grid-area: 1 / 1', 'place-self: center', 'grid-auto-flow: dense'],
        height: 120,
        bodyHtml: `<div class="sp-grid-2" style="align-items:center;">
          <div style="display:grid;height:48px;background:#090d16;border:1px solid #38bdf8;border-radius:8px;overflow:hidden;">
            <div style="grid-area:1/1;width:68%;background:linear-gradient(90deg,#0284c7,#22d3ee);"></div>
            <div style="grid-area:1/1;place-self:center;font-weight:700;font-size:12px;text-shadow:0 1px 3px #000;">EXP 6,800 / 10,000 (grid 1/1)</div>
          </div>
          <div style="display:grid;grid-template-columns:repeat(3,1fr);grid-auto-flow:dense;gap:5px;">
            <div class="sp-card" style="grid-column:2 / span 2;border-color:#f472b6;text-align:center;">col 2..3</div>
            <div class="sp-card" style="border-color:#4ade80;text-align:center;">dense -> 1</div>
          </div>
        </div>`,
      },
    ],
  },
  {
    id: 'css-transforms-filters-pseudo',
    dimension: 'css',
    badge: 'transform, filter & pseudo',
    title: 'CSS 2D Transforms, Clip-Path, Blend Modes & Pseudo-Selectors',
    titleZh: 'CSS 几何变换、异形裁切、混合模式与 ::before / ::after / :has 选择器',
    subtitle:
      'Covers rotate/scale/skew/translate, transform-origin, clip-path shapes, mix-blend-mode, ::before/::after, :nth-child, and :has().',
    subtitleZh:
      '全面对比旋转/缩放/斜切/位移及原点枢轴、多边形/圆形裁切、图层混合模式以及伪元素生成内容与 :nth-child / :has() 选择器。',
    section: 'css-layout-effects',
    tags: ['div', 'span'],
    attributes: [
      'transform',
      'transform-origin',
      'clip-path',
      'mix-blend-mode',
      '::before',
      '::after',
      ':nth-child',
      ':has()',
    ],
    specimens: [
      {
        id: 'transforms-and-origins',
        title:
          '01 · 2D Transforms — rotate(-8deg) · scale(0.85, 1.15) · skewX(-14deg) · standalone rotate',
        titleZh:
          '01 · 2D 几何变换 — 旋转 rotate · 非等比缩放 scale · 平行四边形斜切 skewX (竞技游戏徽章)',
        description:
          'Tests affine matrix transforms including skewed esports parallelogram badges.',
        descriptionZh:
          '验证旋转、缩放以及竞技游戏 UI 极高频使用的 skewX(-14deg) 平行四边形速度感标签。',
        attrs: ['rotate(-8deg)', 'scale(1.12)', 'skewX(-16deg)', 'transform-origin'],
        height: 126,
        css: `.tb { padding:9px 12px; background:#172554; border:1.5px solid #38bdf8; border-radius:7px; text-align:center; font-weight:700; font-size:11px; }`,
        bodyHtml: `<div class="sp-grid-4" style="padding:12px 4px;align-items:center;">
          <div class="tb" style="transform:rotate(-7deg);">rotate(-7d)</div>
          <div class="tb" style="transform:scale(0.88);border-color:#a855f7;">scale(0.88)</div>
          <div class="tb" style="transform:skewX(-16deg);background:#052e16;border-color:#22c55e;">skewX(-16d)</div>
          <div class="tb" style="rotate:6deg;border-color:#facc15;">rotate prop</div>
        </div>`,
      },
      {
        id: 'blend-and-clippath',
        title: '02 · mix-blend-mode: screen Overlapping Circles & clip-path Shapes',
        titleZh: '02 · mix-blend-mode 滤色交叠三原色光斑与 clip-path 多边形/圆形裁切',
        description: 'Tests RGB screen additive blending and polygon/circle clip-path masks.',
        descriptionZh:
          '左侧验证红绿蓝三色圆在 mix-blend-mode: screen 下的光学加色混合，右侧验证箭头与菱形多边形裁切。',
        attrs: ['mix-blend-mode: screen', 'clip-path: polygon(...)'],
        height: 126,
        bodyHtml: `<div class="sp-grid-3" style="align-items:center;">
          <div style="position:relative;height:68px;background:#05070e;border-radius:8px;isolation:isolate;">
            <div style="position:absolute;left:28px;top:10px;width:44px;height:44px;border-radius:999px;background:#ef4444;mix-blend-mode:screen;"></div>
            <div style="position:absolute;left:50px;top:10px;width:44px;height:44px;border-radius:999px;background:#22c55e;mix-blend-mode:screen;"></div>
            <div style="position:absolute;left:39px;top:22px;width:44px;height:44px;border-radius:999px;background:#3b82f6;mix-blend-mode:screen;"></div>
          </div>
          <div style="height:56px;background:linear-gradient(90deg,#2563eb,#06b6d4);clip-path:polygon(0 0,82% 0,100% 50%,82% 100%,0 100%,12% 50%);display:flex;align-items:center;justify-content:center;font-weight:700;">Chevron Clip</div>
          <div style="height:56px;background:linear-gradient(135deg,#9333ea,#ec4899);clip-path:polygon(50% 0%,100% 50%,50% 100%,0% 50%);display:flex;align-items:center;justify-content:center;font-weight:700;font-size:11px;">Diamond</div>
        </div>`,
      },
      {
        id: 'pseudo-elements-and-has',
        title: '03 · ::before / ::after Generated Content, :nth-child(odd) & Relational :has()',
        titleZh:
          '03 · ::before / ::after 伪元素生成内容、:nth-child 奇偶斑马纹与 :has() 父级反向选择',
        description:
          'Generates decorative badges via ::before/::after and highlights parent cards containing .alert via :has(.alert).',
        descriptionZh:
          '测试伪元素 content 自动注入前后缀勋章、奇偶交替配色以及现代 CSS :has() 根据子元素反向高亮父容器！',
        attrs: ['::before', '::after', ':nth-child(even)', ':has(.crit)'],
        height: 132,
        css: `.q::before { content:"[VIP] "; color:#facc15; font-weight:700; }
              .q::after { content:" ->"; color:#38bdf8; }
              .zb span { padding:3px 7px; border-radius:4px; background:#131b2e; font-size:11px; }
              .zb span:nth-child(even) { background:#1d4ed8; color:#fff; }
              .pbox { padding:7px 10px; border-radius:7px; border:1.5px solid #334155; background:#131b2e; }
              .pbox:has(.crit) { border-color:#f43f5e; background:#2a0a12; }`,
        bodyHtml: `<div class="sp-grid-2">
          <div class="sp-card">
            <div class="q">Generated Pseudo</div>
            <div class="zb sp-row" style="gap:4px;margin-top:6px;"><span>1</span><span>2</span><span>3</span><span>4</span><span>5</span></div>
          </div>
          <div style="display:flex;flex-direction:column;gap:6px;">
            <div class="pbox">Normal Card (no .crit child)</div>
            <div class="pbox">Parent matched :has(<span class="crit" style="color:#fda4af;font-weight:700;">.crit</span>)</div>
          </div>
        </div>`,
      },
    ],
  },
];
