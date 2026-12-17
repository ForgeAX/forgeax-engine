import type { AtlasPage } from './atlas-types.ts';

const WIDE_IMG = 'https://blitz-bench.local/wide-emblem.png';
const SQUARE_IMG = 'https://blitz-bench.local/item-gem.png';
const BROKEN_IMG = 'https://blitz-bench.local/fail-404.png';

export const PAGES_HTML_MEDIA: readonly AtlasPage[] = [
  {
    id: 'tag-img',
    dimension: 'html',
    badge: '<img>',
    title: 'Image & Raster Media — Sizing, Object-Fit/Position, Filters & Clipping',
    titleZh: '<img> 图像与光栅媒体 — 尺寸、填充裁切、偏移定位、滤镜与回退全解',
    subtitle:
      '8 blocks covering intrinsic/explicit sizing, all 5 object-fit modes, object-position, border-radius, opacity, CSS filters, aspect-ratio/clip-path, and 404 alt fallback.',
    subtitleZh:
      '8 组逐项对比：完整覆盖原始与显式宽高、5 种 object-fit 模式、object-position 锚点偏移、圆角与异形裁切、多级透明度、CSS 滤镜、宽高比与 404 文本回退。',
    section: 'html-media-vector',
    tags: ['img'],
    attributes: [
      'src',
      'alt',
      'width',
      'height',
      'object-fit',
      'object-position',
      'border-radius',
      'opacity',
      'filter',
      'aspect-ratio',
    ],
    specimens: [
      {
        id: 'img-src-dimensions',
        title: '01 · src Decoding — Intrinsic Size vs HTML width/height vs CSS Stretch',
        titleZh: '01 · src 解码尺寸 — 原始分辨率 vs HTML 属性宽高 vs CSS 强制拉伸',
        description:
          'Compares natural 96x54 PNG layout against width/height attributes and non-uniform CSS box dimensions.',
        descriptionZh:
          '对比 96x54 原始图像尺寸、HTML width/height 属性锁定正方形以及 CSS 非等比拉伸效果。',
        attrs: ['src', 'width="54" height="54"', 'style="width:140px;height:46px"'],
        height: 128,
        css: `.tbox { display:flex; flex-direction:column; align-items:flex-start; gap:4px; }
              img { border:1px solid #38bdf8; display:block; background:#090d16; }`,
        bodyHtml: `<div class="sp-row" style="align-items:flex-end;gap:18px;">
          <div class="tbox"><img src="${WIDE_IMG}" alt="Intrinsic"><span class="sp-caption">Intrinsic (96x54)</span></div>
          <div class="tbox"><img src="${SQUARE_IMG}" width="54" height="54" alt="54x54"><span class="sp-caption">width=54 height=54</span></div>
          <div class="tbox"><img src="${WIDE_IMG}" style="width:140px;height:46px;" alt="Stretched"><span class="sp-caption">CSS 140x46px</span></div>
        </div>`,
      },
      {
        id: 'img-object-fit-5',
        title: '02 · object-fit All 5 Modes (fill · contain · cover · none · scale-down)',
        titleZh: '02 · object-fit 全部 5 种填充模式 (fill · contain · cover · none · scale-down)',
        description:
          'Places a 96x54 landscape emblem with 4-corner color markers inside 74x58 frames across every object-fit keyword.',
        descriptionZh:
          '将带四角彩色标记的 96x54 横版徽章放入 74x58 视口，逐一验证拉伸、留黑、裁切、原大与缩小适配。',
        attrs: ['fill', 'contain', 'cover', 'none', 'scale-down'],
        height: 132,
        css: `.ff { width:74px; height:58px; border:1px solid #6366f1; border-radius:6px; overflow:hidden; background:#05070e; }
              .ff img { width:100%; height:100%; display:block; }`,
        bodyHtml: `<div class="sp-grid-5">
          <div><div class="ff"><img src="${WIDE_IMG}" style="object-fit:fill;" alt="fill"></div><div class="sp-caption">fill</div></div>
          <div><div class="ff"><img src="${WIDE_IMG}" style="object-fit:contain;" alt="contain"></div><div class="sp-caption">contain</div></div>
          <div><div class="ff"><img src="${WIDE_IMG}" style="object-fit:cover;" alt="cover"></div><div class="sp-caption">cover</div></div>
          <div><div class="ff"><img src="${WIDE_IMG}" style="object-fit:none;" alt="none"></div><div class="sp-caption">none</div></div>
          <div><div class="ff"><img src="${SQUARE_IMG}" style="object-fit:scale-down;" alt="scale-down"></div><div class="sp-caption">scale-down</div></div>
        </div>`,
      },
      {
        id: 'img-object-position',
        title: '03 · object-position Anchor Offsets (top-left · center · bottom-right · px)',
        titleZh: '03 · object-position 裁切锚点偏移 (左上 · 居中 · 右下 · 像素偏移)',
        description:
          'Combines object-fit: cover/none with object-position to verify red top-left vs green bottom-right corner visibility.',
        descriptionZh:
          '配合红（左上）绿（右下）角标图像，直观检验 object-position 在百分比与像素偏移下保留的画面区域。',
        attrs: ['object-position: 0% 0%', '50% 50%', '100% 100%', '14px 10px'],
        height: 132,
        css: `.pf { width:84px; height:56px; border:1px solid #38bdf8; border-radius:6px; overflow:hidden; background:#05070e; }
              .pf img { width:100%; height:100%; object-fit:none; display:block; }`,
        bodyHtml: `<div class="sp-grid-4">
          <div><div class="pf"><img src="${WIDE_IMG}" style="object-position:0% 0%;" alt="tl"></div><div class="sp-caption">0% 0% (Red TL)</div></div>
          <div><div class="pf"><img src="${WIDE_IMG}" style="object-position:50% 50%;" alt="c"></div><div class="sp-caption">50% 50%</div></div>
          <div><div class="pf"><img src="${WIDE_IMG}" style="object-position:100% 100%;" alt="br"></div><div class="sp-caption">100% 100% (Green BR)</div></div>
          <div><div class="pf"><img src="${WIDE_IMG}" style="object-position:14px 10px;" alt="px"></div><div class="sp-caption">+14px +10px</div></div>
        </div>`,
      },
      {
        id: 'img-radius-shapes',
        title:
          '04 · border-radius Corner Clipping (Sharp · Rounded · Circle · Asymmetric · Elliptical)',
        titleZh: '04 · border-radius 图像圆角裁切 (直角 · 圆角 · 正圆头像 · 非对称 · 椭圆角)',
        description:
          'Tests direct raster clipping on <img> elements with thick borders and elliptical radii.',
        descriptionZh: '直接对 <img> 施加不同圆角与描边，测试四个角的光栅像素裁切抗锯齿质量。',
        attrs: ['border-radius: 0', '14px', '999px', '22px 4px', '50% / 25%'],
        height: 126,
        css: `.ri { width:62px; height:62px; object-fit:cover; border:2px solid #22d3ee; display:block; }`,
        bodyHtml: `<div class="sp-grid-5">
          <div><img class="ri" src="${WIDE_IMG}" style="border-radius:0;" alt="0"><div class="sp-caption">0px</div></div>
          <div><img class="ri" src="${WIDE_IMG}" style="border-radius:14px;" alt="14"><div class="sp-caption">14px</div></div>
          <div><img class="ri" src="${SQUARE_IMG}" style="border-radius:999px;border-color:#a855f7;" alt="999"><div class="sp-caption">circle</div></div>
          <div><img class="ri" src="${WIDE_IMG}" style="border-radius:22px 4px;border-color:#34d399;" alt="asym"><div class="sp-caption">22px 4px</div></div>
          <div><img class="ri" src="${WIDE_IMG}" style="border-radius:50% / 22%;border-color:#f59e0b;" alt="ellip"><div class="sp-caption">50% / 22%</div></div>
        </div>`,
      },
      {
        id: 'img-opacity-ladder',
        title: '05 · 5-Step Opacity Alpha Blending Over Striped Backdrop',
        titleZh: '05 · 5 级透明度叠加合成 (opacity 1.0 -> 0.15) 与底纹透出效果',
        description:
          'Layers images at 1.0, 0.75, 0.5, 0.3, and 0.15 opacity over a high-contrast gradient surface.',
        descriptionZh: '在渐变底板上以 5 个透明度梯度叠加图像，精确对比 Alpha 预乘与混合亮度曲线。',
        attrs: ['opacity: 1', '0.75', '0.5', '0.3', '0.15'],
        height: 124,
        css: `.stage { background:linear-gradient(90deg,#1e1b4b,#0f766e,#7c2d12); padding:8px; border-radius:8px; }
              .oi { width:68px; height:46px; border-radius:5px; display:block; }`,
        bodyHtml: `<div class="stage"><div class="sp-grid-5">
          <div><img class="oi" src="${WIDE_IMG}" style="opacity:1;" alt="1"><div class="sp-caption">1.00</div></div>
          <div><img class="oi" src="${WIDE_IMG}" style="opacity:0.75;" alt="75"><div class="sp-caption">0.75</div></div>
          <div><img class="oi" src="${WIDE_IMG}" style="opacity:0.5;" alt="50"><div class="sp-caption">0.50</div></div>
          <div><img class="oi" src="${WIDE_IMG}" style="opacity:0.3;" alt="30"><div class="sp-caption">0.30</div></div>
          <div><img class="oi" src="${WIDE_IMG}" style="opacity:0.15;" alt="15"><div class="sp-caption">0.15</div></div>
        </div></div>`,
      },
      {
        id: 'img-css-filters',
        title: '06 · CSS Gaussian filter: blur() Ladder & Neon Box-Shadow Elevation on <img>',
        titleZh: '06 · 图像 CSS 高斯模糊阶梯 (filter: blur 1.2px / 3.5px) 与发光阴影合成',
        description:
          'Compares unblurred raster <img> against progressive Gaussian blur radii and neon box-shadow.',
        descriptionZh:
          '对比原始锐利图像、轻度景深 blur(1.2px)、重度毛玻璃 blur(3.5px) 以及霓虹发光阴影效果。',
        attrs: ['filter: none', 'filter: blur(1.2px)', 'filter: blur(3.5px)', 'box-shadow'],
        height: 126,
        css: `.fi { width:82px; height:50px; border-radius:6px; display:block; }`,
        bodyHtml: `<div class="sp-grid-4">
          <div><img class="fi" src="${WIDE_IMG}" alt="raw"><div class="sp-caption">filter: none</div></div>
          <div><img class="fi" src="${WIDE_IMG}" style="filter:blur(1.2px);" alt="b1"><div class="sp-caption">blur(1.2px)</div></div>
          <div><img class="fi" src="${WIDE_IMG}" style="filter:blur(3.5px);" alt="b3"><div class="sp-caption">blur(3.5px)</div></div>
          <div><img class="fi" src="${SQUARE_IMG}" style="width:50px;box-shadow:0 0 12px #38bdf8;border:1px solid #7dd3fc;" alt="glow"><div class="sp-caption">neon glow</div></div>
        </div>`,
      },
      {
        id: 'img-aspect-clip-path',
        title: '07 · aspect-ratio Containers & Hexagonal clip-path Game Portraits',
        titleZh: '07 · aspect-ratio 比例容器与多边形 clip-path 异形英雄头像框',
        description:
          'Tests automatic height derivation via aspect-ratio and polygon chamfer clipping.',
        descriptionZh:
          '验证仅设宽度靠 aspect-ratio 自动推导高度，以及游戏 UI 常用的六边形/切角 polygon 裁切。',
        attrs: ['aspect-ratio: 16/9', 'aspect-ratio: 1/1', 'clip-path: polygon(...)'],
        height: 128,
        css: `.ar16 { width:112px; aspect-ratio:16/9; object-fit:cover; border:1px solid #38bdf8; border-radius:6px; display:block; }
              .hex { width:64px; height:64px; object-fit:cover; display:block; clip-path:polygon(25% 5%, 75% 5%, 98% 50%, 75% 95%, 25% 95%, 2% 50%); }`,
        bodyHtml: `<div class="sp-row" style="gap:20px;">
          <div><img class="ar16" src="${WIDE_IMG}" alt="16:9"><div class="sp-caption">aspect-ratio: 16/9</div></div>
          <div><img class="hex" src="${SQUARE_IMG}" alt="hex"><div class="sp-caption">Hexagon clip-path</div></div>
          <div><img class="ar16" src="${WIDE_IMG}" style="clip-path:polygon(12px 0,100% 0,100% calc(100% - 12px),calc(100% - 12px) 100%,0 100%,0 12px);border:0;" alt="chamfer"><div class="sp-caption">Sci-Fi chamfer</div></div>
        </div>`,
      },
      {
        id: 'img-valign-broken-alt',
        title: '08 · Inline vertical-align (baseline · middle · top) & Failed Load alt Fallback',
        titleZh: '08 · 行内图文 vertical-align 对齐基线与 404 加载失败 alt 文本回退',
        description:
          'Contrasts inline image vertical alignment modes and missing-resource alt text fallback.',
        descriptionZh:
          '对比行内小图标在 baseline / middle / top 下的基线位置，以及图片 404 时浏览器与 Blitz 的 alt 回退差异。',
        attrs: ['vertical-align: baseline|middle|top', 'alt="Missing Crest"'],
        height: 122,
        css: `.bbox { width:132px; height:48px; border:1px dashed #f43f5e; border-radius:6px; padding:5px; color:#fda4af; font-size:11px; overflow:hidden; }`,
        bodyHtml: `<div class="sp-row" style="justify-content:space-between;">
          <div class="sp-card" style="font-size:13px;">
            Base <img src="${SQUARE_IMG}" width="20" height="20" style="vertical-align:baseline;" alt="b">
            Mid <img src="${SQUARE_IMG}" width="20" height="20" style="vertical-align:middle;" alt="m">
            Top <img src="${SQUARE_IMG}" width="20" height="20" style="vertical-align:top;" alt="t">
          </div>
          <div>
            <div class="bbox"><img id="img-404-probe" alt="Fallback Crest" width="120" height="36"></div>
            <div class="sp-caption">404 broken src + alt</div>
          </div>
        </div>`,
        setup(doc) {
          doc.getElementById('img-404-probe')?.setAttribute('src', BROKEN_IMG);
        },
      },
    ],
  },
  {
    id: 'tag-svg',
    dimension: 'html',
    badge: '<svg>',
    title: 'Inline Vector SVG — ViewBox, Shapes, Paths, Gradients & Strokes',
    titleZh: '<svg> 矢量图形 — 视口缩放、几何图元、贝塞尔路径、渐变与描边全矩阵',
    subtitle:
      '6 blocks covering viewBox/preserveAspectRatio, basic shapes, cubic bezier paths, linear/radial gradients, stroke caps/dashes, and currentColor inheritance.',
    subtitleZh:
      '6 组逐项对比：涵盖 viewBox 纵横比适配、基础几何图形、复杂贝塞尔路径、线性/径向渐变、虚线端点以及 currentColor 颜色继承。',
    section: 'html-media-vector',
    tags: ['svg'],
    attributes: [
      'viewBox',
      'preserveAspectRatio',
      'fill',
      'stroke',
      'stroke-width',
      'stroke-dasharray',
      'stroke-linecap',
    ],
    specimens: [
      {
        id: 'svg-viewbox-aspect',
        title: '01 · viewBox Scaling & preserveAspectRatio (meet · slice · none)',
        titleZh: '01 · viewBox 坐标映射与 preserveAspectRatio (meet · slice · none)',
        description:
          'Maps a 40x40 square vector coordinate space into wide 110x52 viewports across 3 aspect modes.',
        descriptionZh:
          '将 40x40 正方形矢量坐标系投影到 110x52 宽矩形视口，验证等比完整包含、等比裁切与非等比拉伸。',
        attrs: ['preserveAspectRatio="xMidYMid meet"', '"xMidYMid slice"', '"none"'],
        height: 128,
        css: `svg { background:#080c16; border:1px solid #334155; border-radius:6px; display:block; }`,
        bodyHtml: `<div class="sp-grid-3">
          <div><svg width="110" height="52" viewBox="0 0 40 40" preserveAspectRatio="xMidYMid meet"><circle cx="20" cy="20" r="16" fill="#2563eb" stroke="#38bdf8" stroke-width="3"></circle></svg><div class="sp-caption">meet (fit)</div></div>
          <div><svg width="110" height="52" viewBox="0 0 40 40" preserveAspectRatio="xMidYMid slice"><circle cx="20" cy="20" r="16" fill="#7c3aed" stroke="#c084fc" stroke-width="3"></circle></svg><div class="sp-caption">slice (crop)</div></div>
          <div><svg width="110" height="52" viewBox="0 0 40 40" preserveAspectRatio="none"><circle cx="20" cy="20" r="16" fill="#059669" stroke="#6ee7b7" stroke-width="3"></circle></svg><div class="sp-caption">none (stretch)</div></div>
        </div>`,
      },
      {
        id: 'svg-basic-shapes',
        title: '02 · Geometric Primitives (rect · circle · ellipse · line · polyline · polygon)',
        titleZh: '02 · 6 类基础几何图元 (圆角矩形 · 圆 · 椭圆 · 线段 · 折线 · 多边形)',
        description:
          'Exercises every standard SVG geometric shape primitive in a single calibrated strip.',
        descriptionZh:
          '在同一标尺下逐个验证 rect(rx)、circle、ellipse、line、polyline 波形与五角星 polygon。',
        attrs: ['<rect rx>', '<circle>', '<ellipse>', '<polyline>', '<polygon>'],
        height: 124,
        bodyHtml: `<div class="sp-card">
          <svg width="416" height="62" viewBox="0 0 416 62">
            <rect x="6" y="10" width="54" height="42" rx="9" fill="#1d4ed8" stroke="#60a5fa" stroke-width="2"></rect>
            <circle cx="104" cy="31" r="20" fill="#0891b2" stroke="#67e8f9" stroke-width="2"></circle>
            <ellipse cx="176" cy="31" rx="30" ry="17" fill="#7c3aed" stroke="#ddd6fe" stroke-width="2"></ellipse>
            <polyline points="224,46 242,16 260,38 278,12 296,42" fill="none" stroke="#4ade80" stroke-width="3"></polyline>
            <polygon points="356,8 364,24 382,26 368,38 372,54 356,45 340,54 344,38 330,26 348,24" fill="#facc15"></polygon>
          </svg>
          <div class="sp-caption">rect(rx) | circle | ellipse | polyline | star polygon</div>
        </div>`,
      },
      {
        id: 'svg-bezier-paths',
        title: '03 · Complex Cubic Bezier <path>, Subpaths & Even-Odd Hollow Rings',
        titleZh: '03 · 复杂三次贝塞尔曲线 <path> 与 fill-rule="evenodd" 镂空环',
        description:
          'Tests C/S/Q/A path commands and fill-rule="evenodd" vs "nonzero" winding fills.',
        descriptionZh: '测试三次贝塞尔平滑曲线命令与 fill-rule="evenodd" 内外环相减镂空填充算法。',
        attrs: ['<path d="M... C... Z">', 'fill-rule="evenodd"'],
        height: 124,
        bodyHtml: `<div class="sp-grid-3">
          <div class="sp-card" style="text-align:center;">
            <svg width="100" height="54" viewBox="0 0 100 54"><path d="M10 42 C 26 6, 74 6, 90 42 Q 50 54, 10 42 Z" fill="#ec4899" stroke="#fbcfe8" stroke-width="2"></path></svg>
            <div class="sp-caption">Cubic + Quad path</div>
          </div>
          <div class="sp-card" style="text-align:center;">
            <svg width="100" height="54" viewBox="0 0 100 54"><path fill-rule="evenodd" d="M50 4 A23 23 0 1 0 50 50 A23 23 0 1 0 50 4 Z M50 15 A12 12 0 1 0 50 39 A12 12 0 1 0 50 15 Z" fill="#38bdf8"></path></svg>
            <div class="sp-caption">evenodd donut</div>
          </div>
          <div class="sp-card" style="text-align:center;">
            <svg width="100" height="54" viewBox="0 0 24 24" fill="none" stroke="#facc15" stroke-width="2"><path d="M12 2L2 7l10 5 10-5-10-5zM2 17l10 5 10-5M2 12l10 5 10-5"></path></svg>
            <div class="sp-caption">Multi-subpath icon</div>
          </div>
        </div>`,
      },
      {
        id: 'svg-gradients',
        title: '04 · SVG <linearGradient> & <radialGradient> Multi-Stop Fills',
        titleZh: '04 · SVG <linearGradient> 线性渐变与 <radialGradient> 径向能量球填充',
        description:
          'Renders multi-stop linear and radial SVG paint servers with translucent stops.',
        descriptionZh: '验证 <defs> 中声明的多色标线性渐变与高光径向渐变在矢量图形上的着色插值。',
        attrs: ['<linearGradient>', '<radialGradient>', 'stop-opacity'],
        height: 124,
        bodyHtml: `<div class="sp-grid-2">
          <div class="sp-card" style="text-align:center;">
            <svg width="180" height="52" viewBox="0 0 180 52">
              <defs><linearGradient id="lg-a" x1="0" y1="0" x2="1" y2="0"><stop offset="0%" stop-color="#06b6d4"></stop><stop offset="50%" stop-color="#6366f1"></stop><stop offset="100%" stop-color="#ec4899"></stop></linearGradient></defs>
              <rect x="4" y="6" width="172" height="40" rx="10" fill="url(#lg-a)"></rect>
            </svg>
            <div class="sp-caption">3-stop linearGradient</div>
          </div>
          <div class="sp-card" style="text-align:center;">
            <svg width="180" height="52" viewBox="0 0 180 52">
              <defs><radialGradient id="rg-a" cx="38%" cy="35%" r="60%"><stop offset="0%" stop-color="#fef08a"></stop><stop offset="55%" stop-color="#f97316"></stop><stop offset="100%" stop-color="#7c2d12"></stop></radialGradient></defs>
              <circle cx="90" cy="26" r="22" fill="url(#rg-a)"></circle>
            </svg>
            <div class="sp-caption">Off-center radialGradient</div>
          </div>
        </div>`,
      },
      {
        id: 'svg-stroke-caps-dashes',
        title: '05 · Stroke Width, Dasharray Cooldown Rings, Linecap & Linejoin',
        titleZh: '05 · 描边粗细、stroke-dasharray 技能冷却环、端点 (linecap) 与拐角 (linejoin)',
        description:
          'Compares butt/round/square linecaps, miter/round/bevel joins, and dashed progress arcs.',
        descriptionZh:
          '精细对比 butt/round/square 三种线端形态、虚线圆弧技能冷却条与折角连接方式。',
        attrs: ['stroke-linecap="round|square"', 'stroke-linejoin="round"', 'stroke-dasharray'],
        height: 126,
        bodyHtml: `<div class="sp-grid-2">
          <div class="sp-card">
            <svg width="180" height="54" viewBox="0 0 180 54">
              <line x1="16" y1="12" x2="164" y2="12" stroke="#38bdf8" stroke-width="8" stroke-linecap="butt"></line>
              <line x1="16" y1="28" x2="164" y2="28" stroke="#a855f7" stroke-width="8" stroke-linecap="round"></line>
              <line x1="16" y1="44" x2="164" y2="44" stroke="#22c55e" stroke-width="8" stroke-linecap="square" stroke-dasharray="18 12"></line>
            </svg>
            <div class="sp-caption">butt | round | square + dash</div>
          </div>
          <div class="sp-card" style="text-align:center;">
            <svg width="120" height="54" viewBox="0 0 60 54">
              <circle cx="30" cy="27" r="20" fill="none" stroke="#1e293b" stroke-width="6"></circle>
              <circle cx="30" cy="27" r="20" fill="none" stroke="#22d3ee" stroke-width="6" stroke-dasharray="92 36" stroke-linecap="round"></circle>
            </svg>
            <div class="sp-caption">HUD cooldown ring</div>
          </div>
        </div>`,
      },
      {
        id: 'svg-currentcolor-icons',
        title: '06 · stroke="currentColor" Inheritance Inside Themed UI Pills',
        titleZh: '06 · stroke="currentColor" 动态跟随父元素文字颜色继承',
        description:
          'Verifies that inline SVG icons automatically inherit CSS color from parent badges.',
        descriptionZh:
          '验证内联 SVG 图标通过 currentColor 自动继承蓝、绿、琥珀、玫红四种父级文本颜色。',
        attrs: ['stroke="currentColor"', 'color inheritance'],
        height: 108,
        css: `.ic { display:inline-flex; align-items:center; gap:6px; padding:6px 10px; border-radius:8px; border:1px solid currentColor; font-weight:700; font-size:11px; }`,
        bodyHtml: `<div class="sp-row">
          <span class="ic" style="color:#38bdf8;background:rgba(56,189,248,0.1);"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><path d="M13 2L3 14h9l-1 8 10-12h-9l1-8z"></path></svg>Cyan</span>
          <span class="ic" style="color:#4ade80;background:rgba(74,222,128,0.1);"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><path d="M20 6L9 17l-5-5"></path></svg>Emerald</span>
          <span class="ic" style="color:#fbbf24;background:rgba(251,191,36,0.1);"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><circle cx="12" cy="12" r="9"></circle></svg>Amber</span>
          <span class="ic" style="color:#fb7185;background:rgba(251,113,133,0.1);"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><path d="M18 6L6 18M6 6l12 12"></path></svg>Coral</span>
        </div>`,
      },
    ],
  },
  {
    id: 'tag-canvas',
    dimension: 'html',
    badge: '<canvas>',
    title: 'Presentation Slot & 2D Canvas — Geometry, Framing & HUD Overlays',
    titleZh: '<canvas> 画布容器 — 尺寸映射、圆角边框裁剪与 HUD 叠层合成',
    subtitle:
      '4 blocks verifying <canvas> intrinsic width/height vs CSS dimensions, border-radius framing, and DOM HUD overlays.',
    subtitleZh:
      '4 组逐项对比：验证 <canvas> 属性宽高与 CSS 缩放盒模型、圆角描边阴影以及与上层 DOM 标记的混合叠层。',
    section: 'html-media-vector',
    tags: ['canvas'],
    attributes: ['width', 'height', 'border-radius', 'position: relative'],
    specimens: [
      {
        id: 'canvas-intrinsic-vs-css',
        title: '01 · Intrinsic width/height Attributes vs CSS Scaled Box',
        titleZh: '01 · HTML width/height 属性默认盒尺寸 vs CSS 百分比/像素缩放',
        description:
          'Checks layout box reservation for <canvas width="120" height="54"> vs CSS-resized canvas.',
        descriptionZh:
          '对比由 HTML 属性直接决定的 120x54 画布占位盒与经 CSS 放大至 190x54 的布局表现。',
        attrs: ['width="120" height="54"', 'style="width:190px;height:54px"'],
        height: 122,
        css: `canvas { border:1.5px solid #38bdf8; background:#070d19; display:block; border-radius:6px; }`,
        bodyHtml: `<div class="sp-row" style="gap:18px;">
          <div><canvas id="cv-a" width="120" height="54"></canvas><div class="sp-caption">120x54 attr</div></div>
          <div><canvas id="cv-b" width="120" height="54" style="width:210px;height:54px;border-color:#a855f7;"></canvas><div class="sp-caption">CSS 210x54px</div></div>
        </div>`,
        setup(doc) {
          for (const id of ['cv-a', 'cv-b']) {
            const c = doc.getElementById(id) as HTMLCanvasElement | null;
            const ctx = c?.getContext?.('2d');
            if (ctx) {
              ctx.fillStyle = '#0c192c';
              ctx.fillRect(0, 0, 120, 54);
              ctx.strokeStyle = '#38bdf8';
              ctx.lineWidth = 2;
              ctx.strokeRect(8, 8, 104, 38);
            }
          }
        },
      },
      {
        id: 'canvas- circular-minimap',
        title: '02 · Circular Radar Minimap (<canvas> + DOM Cardinal Markers)',
        titleZh: '02 · 游戏圆形雷达小地图 (<canvas> 底图 + DOM 东南西北方位标叠层)',
        description:
          'Layers absolute DOM cardinal badges and player indicator on top of a circular <canvas>.',
        descriptionZh:
          '在正圆 border-radius: 999px 画布上方精确叠加 N/E 方位文字与中心玩家坐标点。',
        attrs: ['border-radius: 999px', 'position: absolute', 'z-index'],
        height: 130,
        css: `.radar { position:relative; width:84px; height:84px; }
              .radar canvas { width:84px; height:84px; border-radius:999px; border:2px solid #22c55e; background:#052e16; display:block; }
              .mk { position:absolute; font-size:9px; font-weight:700; color:#86efac; }`,
        bodyHtml: `<div class="sp-row" style="gap:20px;">
          <div class="radar">
            <canvas width="84" height="84"></canvas>
            <span class="mk" style="top:4px;left:38px;">N</span>
            <span class="mk" style="top:36px;right:6px;">E</span>
            <span style="position:absolute;top:38px;left:38px;width:8px;height:8px;border-radius:999px;background:#facc15;"></span>
          </div>
          <div class="sp-card" style="flex:1;">
            <strong>Sector 07 Minimap</strong>
            <div class="sp-caption">Circular &lt;canvas&gt; presentation slot + DOM markers</div>
          </div>
        </div>`,
      },
      {
        id: 'canvas-aspect-grid',
        title: '03 · Multi-Viewport Split-Screen <canvas> Grid (2x2 Surveillance Wall)',
        titleZh: '03 · 多视口网格排列 (2x2 战术监控画布矩阵)',
        description: 'Verifies CSS Grid track sizing when <canvas> elements use width: 100%.',
        descriptionZh: '检验多个 <canvas> 在 CSS Grid 网格中使用 width: 100% 时的自适应列宽计算。',
        attrs: ['display: grid', 'canvas { width: 100% }'],
        height: 132,
        css: `.cgrid { display:grid; grid-template-columns:repeat(4, 1fr); gap:8px; }
              .cgrid canvas { width:100%; height:54px; background:#0c1424; border:1px solid #3b82f6; border-radius:6px; display:block; }`,
        bodyHtml: `<div class="cgrid">
          <div><canvas width="90" height="54"></canvas><div class="sp-caption">CAM-01</div></div>
          <div><canvas width="90" height="54"></canvas><div class="sp-caption">CAM-02</div></div>
          <div><canvas width="90" height="54"></canvas><div class="sp-caption">CAM-03</div></div>
          <div><canvas width="90" height="54"></canvas><div class="sp-caption">CAM-04</div></div>
        </div>`,
      },
      {
        id: 'canvas-shadow-border',
        title: '04 · Elevated <canvas> Viewport with Glow Shadow & Status Strip',
        titleZh: '04 · 带霓虹外发光阴影 (box-shadow) 与底部状态条的画布卡片',
        description:
          'Tests box-shadow, thick border, and zero-gap bottom status bar attached to <canvas>.',
        descriptionZh:
          '验证 <canvas> 作为独立块级元素时的外发光 box-shadow 以及与底部标题栏的零缝隙拼接。',
        attrs: ['display: block', 'box-shadow', 'border-radius: 8px 8px 0 0'],
        height: 126,
        css: `.vframe { width:260px; border:1px solid #6366f1; border-radius:8px; overflow:hidden; box-shadow:0 0 16px rgba(99,102,241,0.28); }
              .vframe canvas { width:100%; height:54px; background:#0f172a; display:block; }
              .vbar { padding:4px 10px; background:#1e1b4b; font-size:10px; display:flex; justify-content:space-between; }`,
        bodyHtml: `<div class="vframe">
          <canvas width="260" height="54"></canvas>
          <div class="vbar"><span>RHI Viewport #1</span><span style="color:#4ade80;">120 FPS</span></div>
        </div>`,
      },
    ],
  },
  {
    id: 'tag-figure',
    dimension: 'html',
    badge: '<figure> <figcaption>',
    title: 'Figure & Figcaption — Media Cards, Overlaid Captions & Galleries',
    titleZh: '<figure> 与 <figcaption> — 媒体图注卡片、悬浮字幕与双图对比容器',
    subtitle:
      '4 blocks testing UA margin resets, top vs bottom captions, glass overlay captions, and dual-asset figures.',
    subtitleZh:
      '4 组逐项对比：测试默认外边距重置、上下图注位置、半透明悬浮字幕条以及双图并排对比画廊。',
    section: 'html-media-vector',
    tags: ['figure', 'figcaption', 'img'],
    attributes: ['<figure>', '<figcaption>', 'margin: 0', 'position: absolute'],
    specimens: [
      {
        id: 'figure-standard-bottom',
        title: '01 · Standard Media <figure> with Bottom <figcaption>',
        titleZh: '01 · 标准上图下文 <figure> 媒体卡片',
        description: 'Verifies block stacking of <img> and <figcaption> inside a bordered card.',
        descriptionZh: '检验 <figure> 内图片与底部 <figcaption> 说明文字的块级堆叠与内边距计算。',
        attrs: ['<figure>', '<figcaption>'],
        height: 138,
        css: `figure { margin:0; width:220px; background:#131b2e; border:1px solid #2b3954; border-radius:8px; padding:7px; }
              figcaption { margin-top:5px; font-size:11px; color:#cbd5e1; }`,
        bodyHtml: `<figure>
          <img src="${WIDE_IMG}" style="width:100%;height:56px;object-fit:cover;border-radius:5px;display:block;" alt="Arena">
          <figcaption><strong>Fig 1.</strong> Orbital Dockyard Sector</figcaption>
        </figure>`,
      },
      {
        id: 'figure-top-and-horizontal',
        title: '02 · Top-Captioned Figure & Horizontal Media Object Figure',
        titleZh: '02 · 顶置标题 <figcaption> 与横向图文混排 <figure>',
        description: 'Places <figcaption> before media or beside media using display: flex.',
        descriptionZh: '对比 <figcaption> 置于媒体上方以及使用 Flex 横向图文排版的两种常见模式。',
        attrs: ['figcaption first-child', 'figure { display: flex }'],
        height: 132,
        css: `figure { margin:0; background:#131b2e; border:1px solid #2b3954; border-radius:8px; padding:8px; }`,
        bodyHtml: `<div class="sp-grid-2">
          <figure>
            <figcaption style="font-weight:700;color:#7dd3fc;margin-bottom:5px;font-size:11px;">TOP CAPTION</figcaption>
            <img src="${WIDE_IMG}" style="width:100%;height:46px;object-fit:cover;border-radius:4px;display:block;" alt="top">
          </figure>
          <figure style="display:flex;align-items:center;gap:10px;">
            <img src="${SQUARE_IMG}" width="52" height="52" style="border-radius:8px;display:block;" alt="side">
            <figcaption style="font-size:11px;"><strong>Relic Core</strong><br><span style="color:#94a3b8;">+18% Energy</span></figcaption>
          </figure>
        </div>`,
      },
      {
        id: 'figure-overlay-caption',
        title: '03 · Overlaid Translucent <figcaption> Banner Over Hero Image',
        titleZh: '03 · 图像底部半透明遮罩悬浮 <figcaption> 字幕条',
        description:
          'Tests position: absolute bottom: 0 <figcaption> clipped inside rounded <figure>.',
        descriptionZh:
          '在 overflow: hidden 圆角 <figure> 底部绝对定位半透明字幕条，测试层叠与圆角裁切。',
        attrs: ['overflow: hidden', 'figcaption { position: absolute; inset: auto 0 0 0 }'],
        height: 128,
        css: `figure { margin:0; position:relative; width:240px; height:84px; border-radius:10px; overflow:hidden; border:1px solid #38bdf8; }
              figure img { width:100%; height:100%; object-fit:cover; display:block; }
              figcaption { position:absolute; left:0; right:0; bottom:0; padding:5px 10px; background:rgba(7,10,18,0.82); color:#f8fafc; font-size:11px; }`,
        bodyHtml: `<figure>
          <img src="${WIDE_IMG}" alt="Hero">
          <figcaption><strong>Season IX Finale</strong> | Live Event</figcaption>
        </figure>`,
      },
      {
        id: 'figure-dual-comparison',
        title: '04 · Multi-Image A/B Comparison <figure> with Shared <figcaption>',
        titleZh: '04 · 双图并排 A/B 对比 <figure> 与共享底部图注',
        description: 'Groups two side-by-side images inside one semantic <figure> container.',
        descriptionZh: '在单个 <figure> 内通过双列网格排布两张对比图并共享同一条语义图注。',
        attrs: ['grid-template-columns: 1fr 1fr', 'shared <figcaption>'],
        height: 132,
        css: `figure { margin:0; background:#131b2e; border:1px solid #334155; border-radius:8px; padding:8px; }
              .ab { display:grid; grid-template-columns:1fr 1fr; gap:8px; }
              .ab img { width:100%; height:48px; object-fit:cover; border-radius:5px; display:block; }`,
        bodyHtml: `<figure>
          <div class="ab"><img src="${WIDE_IMG}" alt="A"><img src="${WIDE_IMG}" style="opacity:0.45;" alt="B"></div>
          <figcaption class="sp-caption" style="margin-top:6px;">Left: SDR Default (100%) | Right: Dimmed Preview (45%)</figcaption>
        </figure>`,
      },
    ],
  },
];
