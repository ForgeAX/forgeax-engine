import type { AtlasPage } from './atlas-types.ts';
import { PAGES_HTML_MEDIA } from './pages-html-media.ts';

const WIDE_IMG = 'https://blitz-bench.local/wide-emblem.png';
const SQUARE_IMG = 'https://blitz-bench.local/item-gem.png';

const rawImg = PAGES_HTML_MEDIA[0] as AtlasPage;
const rawSvg = PAGES_HTML_MEDIA[1] as AtlasPage;
const rawCanvas = PAGES_HTML_MEDIA[2] as AtlasPage;

export const SPEC_HTML_MEDIA: readonly AtlasPage[] = [
  {
    ...rawImg,
    section: 'html-media-vector',
    defaultDisplay: 'inline',
  },
  {
    ...rawSvg,
    section: 'html-media-vector',
    defaultDisplay: 'inline',
  },
  {
    ...rawCanvas,
    section: 'html-media-vector',
    defaultDisplay: 'inline',
    specimens: [
      ...rawCanvas.specimens,
      {
        id: 'canvas-inline-typography-hud',
        propDim: 'typography',
        title: '05 · Multi-Font Telemetry Overlay Bar Above Widescreen <canvas> Slot',
        titleZh: '05 · 宽屏 <canvas> 渲染槽与四套字体 HUD 帧率遥测条叠加',
        description:
          'Combines Antonio display header and OCR-A frame telemetry pinned over a <canvas> slot.',
        descriptionZh: '在 <canvas> 视口上方叠加 Antonio 窄体标题与 OCR-A 等宽帧耗时读数。',
        attrs: ['position: absolute overlay', 'Antonio + OCR-A'],
        height: 122,
        bodyHtml: `<div style="position:relative;border-radius:8px;overflow:hidden;border:1px solid #38bdf8;">
          <canvas width="440" height="72" style="width:100%;height:72px;background:linear-gradient(135deg,#090d16,#172554);display:block;"></canvas>
          <div style="position:absolute;inset:8px 12px auto;display:flex;justify-content:space-between;align-items:baseline;">
            <span style="font-family:'Antonio',sans-serif;font-size:17px;font-weight:700;color:#f8fafc;">WEBGPU PASS #02</span>
            <span style="font-family:'DejaVu Sans Mono',monospace;font-size:11px;color:#4ade80;">0.42 MS · 2X</span>
          </div>
        </div>`,
      },
    ],
  },
  {
    id: 'tag-figure',
    dimension: 'html',
    badge: '<figure>',
    title: 'Figure Media Container (<figure>) — UA Margins, Sizing, Card Surfaces & Grid Galleries',
    titleZh: '<figure> 独立媒体容器 — 默认 40px 缩进重置、比例盒模型、卡片材质与双图对比容器',
    subtitle:
      '5 blocks dedicated specifically to <figure>: UA default 1em 40px margin vs reset, intrinsic fit-content sizing, dark/light/neon surfaces, overflow-clipped hero cards, and A/B media grids.',
    subtitleZh:
      '5 组独立专页测试（与 <figcaption> 完全拆分）：重点检验 <figure> 原生 40px 左右默认外边距与重置、fit-content 紧缩盒、卡片材质、圆角裁切与双图对比布局！',
    section: 'html-media-vector',
    tags: ['figure', 'img'],
    defaultDisplay: 'block',
    attributes: [
      'UA margin: 1em 40px',
      'margin: 0',
      'width: fit-content',
      'overflow: hidden',
      'display: grid',
    ],
    specimens: [
      {
        id: 'figure-ua-margin-vs-reset',
        propDim: 'props',
        title: '01 · UA Default <figure> Margin (1em 40px Indent) vs Explicit margin: 0 Reset',
        titleZh: '01 · 浏览器 UA 原生 <figure> 默认 40px 左右外边距缩进 vs margin: 0 重置对比',
        description:
          'Exposes the classic HTML UA stylesheet rule figure { margin: 1em 40px } in Browser vs Blitz!',
        descriptionZh:
          '经典 HTML 规范测试：不写 margin 时浏览器 UA 默认对 <figure> 施加左右 40px 缩进，直观检验双引擎 UA 样式表一致性！',
        attrs: ['UA default margin', 'style="margin: 0"'],
        height: 136,
        css: `.host { border:1px dashed #334155; border-radius:7px; background:#090d16; overflow:hidden; }
              figure { background:#172554; border:1px solid #38bdf8; padding:5px 8px; font-size:11px; font-weight:700; }`,
        bodyHtml: `<div class="sp-grid-2">
          <div class="host"><figure>UA Default Margin</figure></div>
          <div class="host"><figure style="margin:0;">margin: 0 Reset</figure></div>
        </div>`,
      },
      {
        id: 'figure-sizing-modes',
        propDim: 'size-box',
        title: '02 · Block Full-Width <figure> vs width: fit-content Tight Media Wrapper',
        titleZh: '02 · 默认 100% 块级满宽 <figure> vs width: fit-content 紧贴图片宽度自适应',
        description: 'Compares full-width block figure against shrink-wrapped fit-content figure.',
        descriptionZh:
          '对比默认撑满整行宽度的 <figure> 与随内部图片尺寸自动收缩包裹的 fit-content 盒模型。',
        attrs: ['display: block', 'width: fit-content'],
        height: 132,
        css: `figure { margin:0; padding:6px; border:1px solid #38bdf8; border-radius:8px; background:#131b2e; }`,
        bodyHtml: `<div style="display:flex;flex-direction:column;gap:6px;">
          <figure style="width:fit-content;display:flex;align-items:center;gap:8px;">
            <img src="${SQUARE_IMG}" width="32" height="32" style="border-radius:5px;" alt="gem">
            <span>fit-content tight figure</span>
          </figure>
          <figure>100% Full-Width Block &lt;figure&gt;</figure>
        </div>`,
      },
      {
        id: 'figure-surfaces',
        propDim: 'color-surface',
        title: '03 · Polaroid Light Frame · Neon Glass Card · Gold Mythic Showcase <figure>',
        titleZh: '03 · 三种媒体展台材质 (拍立得白框 · 暗黑霓虹框 · 传说金色渐变框)',
        description: 'Applies 3 distinct visual framing styles to <figure> media containers.',
        descriptionZh:
          '测试 <figure> 作为拍立得白边相框、暗色发光卡片与金色稀有道具展台的视觉表现。',
        attrs: ['background: #f8fafc', 'box-shadow', 'linear-gradient border'],
        height: 132,
        css: `figure { margin:0; padding:6px; border-radius:8px; text-align:center; font-size:10px; font-weight:700; }
              figure img { width:100%; height:46px; object-fit:cover; border-radius:4px; display:block; margin-bottom:4px; }`,
        bodyHtml: `<div class="sp-grid-3">
          <figure style="background:#f8fafc;color:#0f172a;border:1px solid #cbd5e1;"><img src="${WIDE_IMG}" alt="p">Polaroid Light</figure>
          <figure style="background:#131b2e;border:1px solid #38bdf8;box-shadow:0 0 12px rgba(56,189,248,0.28);"><img src="${WIDE_IMG}" alt="n">Neon Frame</figure>
          <figure style="background:#422006;border:1.5px solid #facc15;color:#fef08a;"><img src="${WIDE_IMG}" alt="g">Mythic Frame</figure>
        </div>`,
      },
      {
        id: 'figure-horizontal-media-object',
        propDim: 'typography',
        title: '04 · Horizontal Flex <figure> with Multi-Font Loot Tooltip Metadata',
        titleZh: '04 · 横向 Flex 图文混排 <figure> 与多字体装备属性面板',
        description:
          'Uses <figure style="display:flex"> with Antonio title, Sans lore, and OCR-A item power.',
        descriptionZh:
          '将 <figure> 设为横向 Flex 容器，左侧放置 56x56 图标，右侧混排三套真实字体。',
        attrs: ['figure { display: flex }', 'Antonio + Sans + OCR-A'],
        height: 124,
        bodyHtml: `<figure style="margin:0;display:flex;align-items:center;gap:12px;padding:9px 12px;background:#131b2e;border:1px solid #a855f7;border-radius:10px;">
          <img src="${SQUARE_IMG}" width="54" height="54" style="border-radius:8px;border:1px solid #c084fc;display:block;" alt="core">
          <div style="flex:1;">
            <div style="display:flex;justify-content:space-between;align-items:baseline;">
              <span style="font-family:'Antonio',sans-serif;font-size:18px;font-weight:700;color:#f3e8ff;">ASTRAL CHRONO CORE</span>
              <span style="font-family:'DejaVu Sans Mono',monospace;font-size:11px;color:#fde047;">ILVL 620</span>
            </div>
            <div style="font-size:11px;color:#cbd5e1;margin-top:2px;">Reduces ability cooldowns by 18% inside raid zones.</div>
          </div>
        </figure>`,
      },
      {
        id: 'figure-dual-ab-gallery',
        propDim: 'composition',
        title: '05 · Multi-Image A/B Shader Comparison <figure> Grid',
        titleZh: '05 · 单 <figure> 内嵌双图并排 A/B 渲染画质对比容器',
        description:
          'Groups two side-by-side comparison viewports inside a single semantic <figure>.',
        descriptionZh: '在单个 <figure> 内用双列网格并排承载开关光追前后的两张对比图。',
        attrs: ['2-column media grid inside <figure>'],
        height: 128,
        css: `figure { margin:0; padding:8px; background:#131b2e; border:1px solid #334155; border-radius:8px; }
              .ab { display:grid; grid-template-columns:1fr 1fr; gap:8px; }
              .ab img { width:100%; height:54px; object-fit:cover; border-radius:5px; display:block; }`,
        bodyHtml: `<figure>
          <div class="ab">
            <img src="${WIDE_IMG}" style="opacity:0.55;" alt="off">
            <img src="${WIDE_IMG}" style="border:1px solid #38bdf8;" alt="on">
          </div>
          <div class="sp-caption" style="margin-top:5px;">Left: RT Reflections Off · Right: RT Reflections Ultra</div>
        </figure>`,
      },
    ],
  },
  {
    id: 'tag-figcaption',
    dimension: 'html',
    badge: '<figcaption>',
    title:
      'Figure Caption (<figcaption>) — Top vs Bottom Placement, Glass Overlays, Numbering & Fonts',
    titleZh: '<figcaption> 媒体图注标签 — 顶置/底置位置、半透明悬浮字幕条、多字体排版与角标',
    subtitle:
      '5 blocks dedicated specifically to <figcaption>: bottom vs first-child top placement, absolute translucent overlay banner, border/background callouts, 4 font styles, and metadata split bar.',
    subtitleZh:
      '5 组独立专页测试：专注检验 <figcaption> 的底置与顶置顺序、图片底部绝对定位半透遮罩条、引用色块表面、四套字体图注排版及左右双栏元数据条！',
    section: 'html-media-vector',
    tags: ['figcaption', 'figure', 'img'],
    defaultDisplay: 'block',
    attributes: [
      'first-child vs last-child',
      'position: absolute',
      'text-align',
      'font-style: italic',
    ],
    specimens: [
      {
        id: 'figcaption-top-vs-bottom',
        propDim: 'props',
        title: '01 · Bottom <figcaption> (Last Child) vs Top Header <figcaption> (First Child)',
        titleZh: '01 · 经典底置图注 (末子节点) vs 顶置眉题图注 (首子节点) 对比',
        description: 'HTML5 permits <figcaption> as either the first or last child of <figure>.',
        descriptionZh:
          '验证 HTML5 规范允许的两种合法位置：置于媒体下方作说明，或置于媒体上方作图表眉题。',
        attrs: ['figure > figcaption:last-child', 'figure > figcaption:first-child'],
        height: 136,
        css: `figure { margin:0; padding:7px; background:#131b2e; border:1px solid #2b3b59; border-radius:8px; }
              figure img { width:100%; height:46px; object-fit:cover; border-radius:4px; display:block; }
              figcaption { font-size:11px; color:#7dd3fc; font-weight:700; }`,
        bodyHtml: `<div class="sp-grid-2">
          <figure>
            <img src="${WIDE_IMG}" alt="b">
            <figcaption style="margin-top:5px;">Fig 1. Bottom Caption</figcaption>
          </figure>
          <figure>
            <figcaption style="margin-bottom:5px;color:#fde047;">TABLE 2. TOP CAPTION</figcaption>
            <img src="${WIDE_IMG}" alt="t">
          </figure>
        </div>`,
      },
      {
        id: 'figcaption-absolute-overlay',
        propDim: 'size-box',
        title: '02 · Overlaid Translucent <figcaption> Banner Clipped Inside Rounded <figure>',
        titleZh: '02 · 绝对定位半透明悬浮 <figcaption> 字幕条与父级圆角裁切',
        description: 'Pins <figcaption> to inset: auto 0 0 0 over a full-bleed hero image.',
        descriptionZh:
          '将 <figcaption> 绝对定位于圆角图片底部，测试 rgba 半透明黑底遮罩与圆角边缘裁切贴合度。',
        attrs: ['position: absolute; left:0; right:0; bottom:0', 'overflow: hidden'],
        height: 126,
        css: `figure { margin:0; position:relative; height:84px; border-radius:10px; overflow:hidden; border:1px solid #38bdf8; }
              figure img { width:100%; height:100%; object-fit:cover; display:block; }
              figcaption { position:absolute; left:0; right:0; bottom:0; padding:6px 12px; background:rgba(7,10,18,0.82); color:#f8fafc; font-size:11px; display:flex; justify-content:space-between; }`,
        bodyHtml: `<figure>
          <img src="${WIDE_IMG}" alt="hero">
          <figcaption><strong>Season IX Championship Arena</strong><span style="color:#4ade80;">LIVE</span></figcaption>
        </figure>`,
      },
      {
        id: 'figcaption-callout-surfaces',
        propDim: 'color-surface',
        title: '03 · Attached Footer Bar · Left-Border Editorial Note · Pill Floating <figcaption>',
        titleZh: '03 · 零缝隙底栏式 · 左侧竖线学术引注式 · 悬浮胶囊角标式 <figcaption>',
        description: 'Tests 3 distinct visual surface treatments directly on <figcaption>.',
        descriptionZh:
          '对比三种常见图注视觉风格：与图片底边无缝拼接的深色底栏、左描边引注与居中胶囊标签。',
        attrs: ['border-left: 3px solid', 'border-radius: 0 0 8px 8px'],
        height: 124,
        bodyHtml: `<div class="sp-grid-3">
          <figure style="margin:0;border-radius:8px;overflow:hidden;border:1px solid #3b82f6;">
            <div style="height:34px;background:#172554;"></div>
            <figcaption style="padding:5px 8px;background:#090d16;font-size:10px;">Flush Footer Bar</figcaption>
          </figure>
          <figure style="margin:0;padding:6px;background:#131b2e;border-radius:8px;">
            <figcaption style="border-left:3px solid #22c55e;padding-left:7px;font-size:10px;color:#cbd5e1;">Editorial left rule caption</figcaption>
          </figure>
          <figure style="margin:0;padding:6px;background:#131b2e;border-radius:8px;text-align:center;">
            <figcaption style="display:inline-block;padding:3px 10px;border-radius:999px;background:#3b0764;border:1px solid #c084fc;font-size:10px;color:#f3e8ff;">Pill Caption</figcaption>
          </figure>
        </div>`,
      },
      {
        id: 'figcaption-four-fonts',
        propDim: 'typography',
        title: '04 · 4 Font Families, Italic Editorial Style & Alignment on <figcaption>',
        titleZh: '04 · <figcaption> 四套字体切换、斜体图注与左/中/右对齐对比',
        description:
          'Tests italic serif-like captions, monospace camera EXIF data, and Antonio poster captions.',
        descriptionZh:
          '同屏验证斜体文学图注、等宽相机快门参数、Antonio 海报标题与 OCR 坐标编号四种图注排版。',
        attrs: ['font-style: italic', 'DejaVu Sans Mono', 'Antonio', 'DejaVu Sans Mono'],
        height: 126,
        css: `figure { margin:0; padding:7px 8px; background:#131b2e; border:1px solid #26334d; border-radius:7px; }`,
        bodyHtml: `<div class="sp-grid-4">
          <figure><figcaption style="font-style:italic;color:#cbd5e1;">Fig. Italic prose</figcaption></figure>
          <figure><figcaption style="font-family:'DejaVu Sans Mono',monospace;font-size:10px;color:#7dd3fc;">f/1.8 1/500s</figcaption></figure>
          <figure><figcaption style="font-family:'Antonio',sans-serif;font-size:15px;font-weight:700;color:#fde047;text-align:center;">MAP 04</figcaption></figure>
          <figure><figcaption style="font-family:'DejaVu Sans Mono',monospace;font-size:10px;color:#86efac;text-align:right;">CAM_09</figcaption></figure>
        </div>`,
      },
      {
        id: 'figcaption-rich-metadata-bar',
        propDim: 'composition',
        title: '05 · Multi-Element Flex <figcaption> (Author + License Pill + Resolution Counter)',
        titleZh: '05 · 复合多列元数据 <figcaption> (标题 + 授权协议胶囊 + 分辨率角标)',
        description: 'Embeds flex layout and badge spans inside <figcaption>.',
        descriptionZh: '在 <figcaption> 内通过 Flex 两端对齐排布资源名称、许可证胶囊与分辨率参数。',
        attrs: ['figcaption { display: flex; justify-content: space-between }'],
        height: 124,
        bodyHtml: `<figure style="margin:0;padding:8px;background:#131b2e;border:1px solid #38bdf8;border-radius:9px;">
          <img src="${WIDE_IMG}" style="width:100%;height:44px;object-fit:cover;border-radius:5px;display:block;" alt="tex">
          <figcaption style="margin-top:6px;display:flex;justify-content:space-between;align-items:center;">
            <span><strong>Albedo_4K.png</strong> · Environment Art</span>
            <span class="sp-row" style="gap:5px;"><span class="sp-pill">BC7</span><span class="sp-pill" style="color:#86efac;">4096×4096</span></span>
          </figcaption>
        </figure>`,
      },
    ],
  },
  {
    id: 'tag-template',
    dimension: 'html',
    badge: '<template>',
    title:
      'Inert DOM Template (<template>) — Zero Render Footprint, content.cloneNode() & Shadow Host',
    titleZh:
      '<template> 惰性模板标签 — 原地零渲染证明、Flex/Grid 零占位、cloneNode 实例化与多主题卡片',
    subtitle:
      '5 blocks dedicated specifically to <template>: inert unrendered children proof, Flex/Grid gap immunity, JS template.content.cloneNode(true) stamping, multi-theme card stamping, and Shadow DOM host.',
    subtitleZh:
      '5 组独立专页测试：严苛验证 <template> 内部节点原地绝不渲染、不干扰 Flex/Grid 间距，以及通过 content.cloneNode(true) 批量实例化游戏道具卡与 Shadow DOM 模板！',
    section: 'html-media-vector',
    tags: ['template', 'div'],
    defaultDisplay: 'none',
    attributes: ['display: none', 'template.content', 'cloneNode(true)', 'inert parser fragment'],
    specimens: [
      {
        id: 'template-inert-unrendered-proof',
        propDim: 'props',
        title: '01 · Inert Fragment Proof — Loud Red Box Inside <template> Must Never Paint Inline',
        titleZh: '01 · 惰性片段零渲染证明 — <template> 内置巨型红框警告元素绝不应在文档流中绘制',
        description:
          'Places a bright crimson 200x60 banner inside <template> between two pills to verify 100% invisibility.',
        descriptionZh:
          '在两枚蓝色胶囊之间放置内含醒目大红框的 <template>，验证浏览器与 Blitz 均将其作为惰性 DocumentFragment 完全不渲染！',
        attrs: ['<template> inert content', 'display: none'],
        height: 114,
        bodyHtml: `<div class="sp-card sp-row">
          <span class="sp-pill">Visible Before</span>
          <template>
            <div style="width:220px;height:60px;background:#e11d48;color:#fff;font-size:18px;font-weight:900;">BUG IF VISIBLE!</div>
          </template>
          <span class="sp-pill">Visible After (Template stayed inert)</span>
        </div>`,
      },
      {
        id: 'template-flex-grid-immunity',
        propDim: 'size-box',
        title:
          '02 · Flex Gap & CSS Grid Track Immunity — Interleaved <template> Consumes Zero Slots',
        titleZh: '02 · Flex 间距与 3 列 Grid 网格免疫 — 穿插多个 <template> 绝不占用网格槽位',
        description:
          'Interleaves <template> nodes between 3 grid cards to prove 3-column alignment stays intact.',
        descriptionZh:
          '在 3 列网格卡片之间穿插两个 <template> 定义节点，验证可见卡片依然紧密排在同一行。',
        attrs: ['grid-template-columns: repeat(3, 1fr)', 'zero box generation'],
        height: 118,
        bodyHtml: `<div style="display:grid;grid-template-columns:repeat(3,1fr);gap:8px;">
          <div class="sp-card">Slot 01</div>
          <template><div>Blueprint A</div></template>
          <div class="sp-card">Slot 02</div>
          <template><div>Blueprint B</div></template>
          <div class="sp-card">Slot 03</div>
        </div>`,
      },
      {
        id: 'template-clonenode-stamping',
        propDim: 'states',
        title: '03 · Runtime Instantiation via tpl.content.cloneNode(true) (3 Stamped Loot Cards)',
        titleZh: '03 · 运行时通过 template.content.cloneNode(true) 批量克隆生成 3 张道具卡',
        description:
          'Clones a <template> DocumentFragment 3 times in setup(doc) and populates per-item titles and values.',
        descriptionZh:
          '检验引擎 DOM API：读取 <template>.content 并调用 cloneNode(true) 动态实例化三张装备卡片！',
        attrs: ['tpl.content.cloneNode(true)'],
        height: 128,
        bodyHtml: `<div>
          <template id="loot-tpl">
            <div class="sp-card" style="border-color:#38bdf8;">
              <div class="lt-name" style="font-weight:700;color:#f8fafc;"></div>
              <div class="lt-stat sp-caption"></div>
            </div>
          </template>
          <div id="loot-mount" class="sp-grid-3"></div>
        </div>`,
        setup(doc) {
          const tpl = doc.getElementById('loot-tpl') as HTMLTemplateElement | null;
          const mount = doc.getElementById('loot-mount');
          if (!tpl || !mount) return;
          const items = [
            ['Arc Blade', '+140 ATK'],
            ['Aegis Core', '+320 DEF'],
            ['Phase Boots', '+18% SPD'],
          ] as const;
          for (const [name, stat] of items) {
            const frag = tpl.content ? tpl.content.cloneNode(true) : tpl.cloneNode(true);
            const root = (frag as ParentNode).querySelector?.('.sp-card') ?? (frag as HTMLElement);
            const n = root.querySelector?.('.lt-name');
            const s = root.querySelector?.('.lt-stat');
            if (n) n.textContent = name;
            if (s) s.textContent = stat;
            mount.appendChild(root);
          }
        },
      },
      {
        id: 'template-themed-variants',
        propDim: 'color-surface',
        title: '04 · Single <template> Blueprint Stamped With 3 Semantic Rarity Color Overrides',
        titleZh: '04 · 同一份 <template> 结构克隆后注入绿/紫/金三套稀有度材质主题',
        description:
          'Stamps one shared HTML template with dynamic CSS variables --accent per instance.',
        descriptionZh:
          '一份 <template> 配合 CSS 自定义变量 --tone，克隆出三张不同发光主题色的勋章卡片。',
        attrs: ['CSS var(--tone) on cloned template'],
        height: 124,
        css: `.tchip { padding:8px 10px; border-radius:8px; border:1.5px solid var(--tone, #38bdf8); background:#131b2e; color:var(--tone, #38bdf8); font-weight:700; text-align:center; }`,
        bodyHtml: `<div>
          <template id="tone-tpl"><div class="tchip">Tier Badge</div></template>
          <div id="tone-host" class="sp-grid-3"></div>
        </div>`,
        setup(doc) {
          const tpl = doc.getElementById('tone-tpl') as HTMLTemplateElement | null;
          const host = doc.getElementById('tone-host');
          if (!tpl || !host) return;
          for (const [label, hex] of [
            ['UNCOMMON', '#4ade80'],
            ['EPIC', '#c084fc'],
            ['LEGENDARY', '#facc15'],
          ] as const) {
            const frag = tpl.content ? tpl.content.cloneNode(true) : tpl.cloneNode(true);
            const el = ((frag as ParentNode).querySelector?.('.tchip') ?? frag) as HTMLElement;
            el.textContent = label;
            el.style.setProperty('--tone', hex);
            host.appendChild(el);
          }
        },
      },
      {
        id: 'template-typography-hud-rows',
        propDim: 'typography',
        title: '05 · Stamped Multi-Font Killfeed Rows From <template> (Antonio + Sans + OCR-A)',
        titleZh: '05 · 从 <template> 批量克隆多字体游戏击杀播报条 (Antonio + Sans + OCR-A)',
        description: 'Clones multi-font HUD feed entries from a reusable <template>.',
        descriptionZh:
          '模拟高频刷新的竞技游戏右上角播报列表：从 <template> 实例化包含三套字体的战报条目。',
        attrs: ['killfeed template stamping'],
        height: 132,
        bodyHtml: `<div>
          <template id="kf-tpl">
            <div class="sp-card" style="display:flex;justify-content:space-between;align-items:center;padding:5px 10px;">
              <span class="kf-who" style="font-family:'Antonio',sans-serif;font-size:15px;font-weight:700;color:#7dd3fc;"></span>
              <span class="kf-act" style="font-size:11px;color:#cbd5e1;"></span>
              <span class="kf-time" style="font-family:'DejaVu Sans Mono',monospace;font-size:10px;color:#4ade80;"></span>
            </div>
          </template>
          <div id="kf-host" style="display:flex;flex-direction:column;gap:5px;"></div>
        </div>`,
        setup(doc) {
          const tpl = doc.getElementById('kf-tpl') as HTMLTemplateElement | null;
          const host = doc.getElementById('kf-host');
          if (!tpl || !host) return;
          for (const [who, act, time] of [
            ['VALKYRIE_09', 'captured Orbital Relay B', '00:42'],
            ['TITAN_PRIME', 'activated Shield Matrix', '00:45'],
          ] as const) {
            const frag = tpl.content ? tpl.content.cloneNode(true) : tpl.cloneNode(true);
            const el = ((frag as ParentNode).querySelector?.('.sp-card') ?? frag) as HTMLElement;
            const w = el.querySelector('.kf-who');
            const a = el.querySelector('.kf-act');
            const t = el.querySelector('.kf-time');
            if (w) w.textContent = who;
            if (a) a.textContent = act;
            if (t) t.textContent = time;
            host.appendChild(el);
          }
        },
      },
    ],
  },
];
