import type { AtlasPage } from './atlas-types.ts';

const WIDE_IMG = 'https://blitz-bench.local/wide-emblem.png';
const TILE_IMG = 'https://blitz-bench.local/item-gem.png';

export const SPEC_CSS_VISUAL: readonly AtlasPage[] = [
  {
    id: 'css-color-opacity',
    dimension: 'css',
    badge: 'color & opacity',
    title: 'CSS Color Spaces, Alpha Channels & currentColor',
    titleZh: 'CSS 颜色体系 — Hex / RGB / HSL / OKLCH / color-mix 与透明度',
    subtitle:
      'Compares named colors, 8-digit alpha hex, modern rgb/hsl slash syntax, perceptual oklch/color-mix, currentColor cascade, and opacity.',
    subtitleZh:
      '全面对比命名色、8 位透明 Hex、现代空格斜杠 rgb/hsl、感知均匀色域 oklch / color-mix、currentColor 级联继承以及 opacity 叠层。',
    section: 'css-typography-color',
    tags: ['div', 'span'],
    attributes: [
      '#rrggbbaa',
      'rgb(r g b / a)',
      'hsl()',
      'oklch()',
      'color-mix()',
      'currentColor',
      'opacity',
    ],
    specimens: [
      {
        id: 'hex-named-alpha',
        title: '01 · Named Colors, #RGB, #RRGGBB & 8-Digit Alpha #RRGGBBAA',
        titleZh: '01 · 命名色、3位/6位 Hex 与 8位带透明度 #RRGGBBAA',
        description:
          'Verifies hex parser support including 4-digit #RGBA and 8-digit #RRGGBBAA alpha channels.',
        descriptionZh: '验证命名颜色、简写 Hex 以及带 Alpha 透明通道的 8 位十六进制颜色解析精度。',
        attrs: ['crimson', '#38f', '#10b981', '#38bdf866', '#f43f5e99'],
        height: 118,
        css: `.sw { height:46px; border-radius:7px; display:flex; align-items:center; justify-content:center; font-weight:700; font-size:11px; border:1px solid rgba(255,255,255,0.16); }`,
        bodyHtml: `<div class="sp-grid-5">
          <div><div class="sw" style="background:crimson;">crimson</div><div class="sp-caption">Named</div></div>
          <div><div class="sw" style="background:#38f;">#38f</div><div class="sp-caption">#RGB</div></div>
          <div><div class="sw" style="background:#10b981;">#10b981</div><div class="sp-caption">#RRGGBB</div></div>
          <div><div class="sw" style="background:#38bdf866;">#38bdf866</div><div class="sp-caption">40% HexA</div></div>
          <div><div class="sw" style="background:#f43f5e99;">#f43f5e99</div><div class="sp-caption">60% HexA</div></div>
        </div>`,
      },
      {
        id: 'rgb-hsl-syntax',
        title: '02 · Legacy Comma rgba()/hsla() vs Modern CSS Color 4 Space/Slash Syntax',
        titleZh: '02 · 传统逗号 rgba()/hsla() vs 现代 CSS Color 4 空格斜杠语法',
        description:
          'Compares rgba(56,189,248,0.5) against rgb(56 189 248 / 50%) and hsl(270 90% 65% / 75%).',
        descriptionZh: '对比传统逗号分隔与现代 CSS Color Level 4 空格加斜杠百分比透明语法。',
        attrs: [
          'rgba(56,189,248,0.6)',
          'rgb(56 189 248 / 60%)',
          'hsl(150 80% 45%)',
          'hwb(45 10% 5%)',
        ],
        height: 120,
        css: `.sw { height:48px; border-radius:7px; padding:6px; font-weight:700; font-size:10px; }`,
        bodyHtml: `<div class="sp-grid-4">
          <div class="sw" style="background:rgba(59,130,246,0.75);">rgba(59,130,246,.75)</div>
          <div class="sw" style="background:rgb(59 130 246 / 75%);">rgb(59 130 246 / 75%)</div>
          <div class="sw" style="background:hsl(152 76% 40% / 85%);">hsl(152 76% 40%)</div>
          <div class="sw" style="background:hwb(38 8% 6%);color:#0f172a;">hwb(38 8% 6%)</div>
        </div>`,
      },
      {
        id: 'oklch-oklab-colormix',
        title: '03 · Perceptual Color Spaces — oklch(), oklab() & color-mix(in srgb, ...)',
        titleZh: '03 · 现代感知均匀色域 — oklch()、oklab() 与 color-mix() 动态混色',
        description: 'Tests Stylo CSS Color 4/5 perceptual color parsing and runtime color mixing.',
        descriptionZh:
          '测试新一代 Web 感知色域 oklch / oklab 以及 color-mix 实时双色混合在引擎中的支持度。',
        attrs: [
          'oklch(0.72 0.16 240)',
          'oklab(0.75 -0.12 0.08)',
          'color-mix(in srgb, #3b82f6 60%, #ec4899)',
        ],
        height: 122,
        css: `.sw { height:50px; border-radius:8px; padding:6px 8px; font-weight:700; font-size:10px; border:1px solid rgba(255,255,255,0.18); }`,
        bodyHtml: `<div class="sp-grid-4">
          <div class="sw" style="background:oklch(0.68 0.17 245);">oklch(0.68 0.17 245)</div>
          <div class="sw" style="background:oklch(0.74 0.19 148);color:#052e16;">oklch(0.74 0.19 148)</div>
          <div class="sw" style="background:oklab(0.68 0.18 -0.08);">oklab(0.68 0.18 -.08)</div>
          <div class="sw" style="background:color-mix(in srgb, #38bdf8 50%, #f43f5e);">color-mix 50/50</div>
        </div>`,
      },
      {
        id: 'currentcolor-cascade',
        title: '04 · currentColor Cascade Into Border, Box-Shadow, Outline & Text-Decoration',
        titleZh: '04 · currentColor 关键字向边框、阴影与下划线的自动继承',
        description:
          'Sets only CSS color on each card while border, shadow, and child rule derive from currentColor.',
        descriptionZh:
          '仅修改父容器 color 属性，检验 border-color、box-shadow 与子分割线通过 currentColor 的联动变色。',
        attrs: ['border: 1.5px solid currentColor', 'box-shadow: 0 0 10px currentColor'],
        height: 118,
        css: `.cc { padding:8px 10px; border-radius:8px; border:1.5px solid currentColor; box-shadow:inset 0 0 10px currentColor; font-weight:700; }
              .cc-bar { height:3px; background:currentColor; margin-top:6px; border-radius:2px; }`,
        bodyHtml: `<div class="sp-grid-4">
          <div class="cc" style="color:#38bdf8;">Cyan<div class="cc-bar"></div></div>
          <div class="cc" style="color:#4ade80;">Emerald<div class="cc-bar"></div></div>
          <div class="cc" style="color:#facc15;">Gold<div class="cc-bar"></div></div>
          <div class="cc" style="color:#f472b6;">Pink<div class="cc-bar"></div></div>
        </div>`,
      },
      {
        id: 'opacity-vs-rgba-alpha',
        title: '05 · Element opacity (Dims Children) vs Background rgba() (Preserves Crisp Text)',
        titleZh: '05 · 元素级 opacity (连同文字变淡) vs 背景 rgba() (背景半透但文字保持锐利)',
        description:
          'Contrasts group compositing opacity: 0.35 against background-only alpha rgba(..., 0.35).',
        descriptionZh:
          '直观对比整组合成透明度 opacity: 0.35（子文字同步发虚）与仅背景半透明 rgba() 的渲染区别。',
        attrs: ['opacity: 0.35', 'background: rgba(37, 99, 235, 0.35)'],
        height: 118,
        css: `.bg-strip { background:repeating-linear-gradient(45deg,#1e293b 0 10px,#0f172a 10px 20px); padding:10px; border-radius:8px; }
              .box { padding:10px; border-radius:7px; border:2px solid #60a5fa; font-weight:700; color:#ffffff; }`,
        bodyHtml: `<div class="bg-strip sp-grid-2">
          <div class="box" style="background:#2563eb;opacity:0.35;">opacity: 0.35 (Text dimmed)</div>
          <div class="box" style="background:rgba(37,99,235,0.35);">rgba(0.35) (Text 100% crisp)</div>
        </div>`,
      },
    ],
  },
  {
    id: 'css-font-family',
    dimension: 'css',
    badge: 'font-family',
    title: 'CSS Font Family Switching, @font-face & Fallback Stacks',
    titleZh: 'CSS 字体切换 — 4 套真实字体家族对比、回退栈与同行混排',
    subtitle:
      'Compares 4 distinct loaded TTF families (DejaVu Sans, DejaVu Sans Mono, Antonio, DejaVu Sans Mono) side-by-side.',
    subtitleZh:
      '基于真实加载的 4 大 TTF 字体家族（人文无衬线、代码等宽、窄体大标题、科幻战术体）逐项对比字形、字宽、基线与混排表现。',
    section: 'css-typography-color',
    tags: ['div', 'span'],
    attributes: [
      'font-family',
      '@font-face',
      'DejaVu Sans',
      'DejaVu Sans Mono',
      'Antonio',
      'DejaVu Sans Mono',
    ],
    specimens: [
      {
        id: 'four-loaded-families',
        title: '01 · 4 Loaded Font Families Side-by-Side at Identical 16px Size',
        titleZh: '01 · 4 套真实字体在相同 16px 字号下的字形、字宽与视觉气质对比',
        description:
          'Renders the exact same pangram and digits across all 4 registered font families.',
        descriptionZh:
          '以完全相同的 16px 字号渲染同一串英文字母与数字，直观对比四套字体的字面率与宽度差异。',
        attrs: ['DejaVu Sans', 'DejaVu Sans Mono', 'Antonio', 'DejaVu Sans Mono'],
        height: 168,
        css: `.frow { padding:5px 10px; background:#131b2e; border:1px solid #28354f; border-radius:6px; font-size:15px; display:flex; justify-content:space-between; align-items:baseline; }
              .ftag { font-family:'DejaVu Sans Mono',monospace; font-size:10px; color:#7dd3fc; }`,
        bodyHtml: `<div style="display:flex;flex-direction:column;gap:6px;">
          <div class="frow" style="font-family:'DejaVu Sans',sans-serif;"><span>ForgeAX Engine 0123456789</span><span class="ftag">DejaVu Sans</span></div>
          <div class="frow" style="font-family:'DejaVu Sans Mono',monospace;color:#93c5fd;"><span>ForgeAX Engine 0123456789</span><span class="ftag">DejaVu Mono</span></div>
          <div class="frow" style="font-family:'Antonio',sans-serif;font-size:17px;color:#fde047;"><span>ForgeAX Engine 0123456789</span><span class="ftag">Antonio</span></div>
          <div class="frow" style="font-family:'DejaVu Sans Mono',monospace;font-size:13px;color:#86efac;"><span>ForgeAX Engine 0123456789</span><span class="ftag">OCR A Ext</span></div>
        </div>`,
      },
      {
        id: 'proportional-vs-monospace-columns',
        title: '02 · Proportional vs Monospace Character Width Alignment (iiii vs WWWW & Digits)',
        titleZh: '02 · 比例字体 vs 等宽字体字符对齐精度测试 (iiii vs WWWW 与排行榜数字)',
        description:
          'Proves narrow/wide glyph advance width differences in proportional Sans vs fixed-pitch Mono.',
        descriptionZh:
          '通过极窄字符 iiii 与极宽字符 WWWW 上下对齐，对比比例字体与等宽字体的字宽推进（Advance Width）。',
        attrs: ['proportional advance', 'monospace fixed-pitch'],
        height: 138,
        bodyHtml: `<div class="sp-grid-2">
          <div class="sp-card" style="font-family:'DejaVu Sans',sans-serif;font-size:13px;">
            <div>[iiiiiiiiii] <- 10x i</div>
            <div>[WWWWWWWWWW] <- 10x W</div>
            <div class="sp-caption">DejaVu Sans (Proportional)</div>
          </div>
          <div class="sp-card" style="font-family:'DejaVu Sans Mono',monospace;font-size:13px;color:#7dd3fc;">
            <div>[iiiiiiiiii]</div>
            <div>[WWWWWWWWWW]</div>
            <div class="sp-caption">DejaVu Sans Mono (Exact align)</div>
          </div>
        </div>`,
      },
      {
        id: 'font-fallback-chain',
        title: '03 · CSS Font Fallback Chain ("MissingFont-XYZ", "DejaVu Sans Mono", sans-serif)',
        titleZh: '03 · 字体回退链解析 ("不存在的首选字体", "DejaVu Sans Mono", sans-serif)',
        description:
          'Verifies graceful fallback to the second/third declared family when the primary family is absent.',
        descriptionZh:
          '当首选字体不存在时，检验引擎是否严格按逗号顺序平稳回退到第二顺位字体而非系统乱码。',
        attrs: ['font-family fallback list'],
        height: 124,
        bodyHtml: `<div class="sp-grid-2">
          <div class="sp-card" style="font-family:'NonExistentFont','DejaVu Sans Mono',monospace;font-size:13px;color:#4ade80;">
            FALLBACK -> OCR-A<div class="sp-caption">'NonExistent', 'DejaVu Sans Mono'</div>
          </div>
          <div class="sp-card" style="font-family:'MissingDisplay','Antonio',sans-serif;font-size:17px;color:#facc15;">
            FALLBACK -> ANTONIO<div class="sp-caption">'MissingDisplay', 'Antonio'</div>
          </div>
        </div>`,
      },
      {
        id: 'mixed-inline-baselines',
        title: '04 · Mixed Font Families & Sizes Sharing a Single Inline Baseline',
        titleZh: '04 · 同一行内混合排布 4 种不同字体与字号时的共享基线对齐',
        description:
          'Checks ascent/descent baseline alignment when 4 font families mix inside one sentence.',
        descriptionZh:
          '在同一句行内文本中交替穿插 4 种不同字体和字号，严苛检验 Ascent/Descent 基线对齐精度。',
        attrs: ['inline baseline alignment'],
        height: 118,
        bodyHtml: `<div class="sp-card" style="padding:14px 12px;">
          <span style="font-family:'Antonio',sans-serif;font-size:22px;font-weight:700;color:#facc15;">LV.60</span>
          <span style="font-family:'DejaVu Sans',sans-serif;font-size:13px;"> Commander executed </span>
          <span style="font-family:'DejaVu Sans Mono',monospace;font-size:12px;background:#1e293b;padding:2px 6px;border-radius:4px;color:#7dd3fc;">warpJump(9)</span>
          <span style="font-family:'DejaVu Sans Mono',monospace;font-size:12px;color:#4ade80;"> [OK]</span>
        </div>`,
      },
      {
        id: 'hud-typography-hierarchy',
        title:
          '05 · Practical Multi-Font Game HUD Card (Display Title + Sans Copy + OCR Telemetry)',
        titleZh: '05 · 游戏 UI 多字体层级实战卡片 (Antonio 标题 + Sans 正文 + OCR 战术参数)',
        description:
          'Demonstrates how professional game UIs combine display, body, and technical fonts.',
        descriptionZh:
          '演示成熟游戏界面如何利用窄体大标题、清晰无衬线正文与科幻等宽遥测数字建立视觉层次。',
        attrs: ['3-font hierarchy'],
        height: 138,
        bodyHtml: `<div class="sp-card" style="border-color:#38bdf8;">
          <div style="display:flex;justify-content:space-between;align-items:baseline;">
            <span style="font-family:'Antonio',sans-serif;font-size:20px;font-weight:700;letter-spacing:1px;color:#f8fafc;">ORBITAL STRIKE CANNON</span>
            <span style="font-family:'DejaVu Sans Mono',monospace;font-size:12px;color:#38bdf8;">CD: 04.2S</span>
          </div>
          <div style="font-family:'DejaVu Sans',sans-serif;font-size:11px;color:#94a3b8;margin-top:4px;">Deals piercing thermal damage across a 14m radius target zone.</div>
        </div>`,
      },
    ],
  },
  {
    id: 'css-font-weight-style',
    dimension: 'css',
    badge: 'font-weight & style',
    title: 'CSS Font Weights (100–900), Multi-Weight Faces vs Synthetic Bold & Italic',
    titleZh: 'CSS 字重粗细 (100–900) 与斜体 — 真多字重字库 vs 单字库合成粗体对比',
    subtitle:
      'Contrasts true multi-file weights (Antonio 300/400/700) against single-face 100–900 weight stepping and italic/oblique synthesis.',
    subtitleZh:
      '深度对比拥有独立字重文件的 Antonio (300 细 / 400 常 / 700 粗) 与单字库 DejaVu Sans 在 100–900 九级字重及斜体合成下的差异！',
    section: 'css-typography-color',
    tags: ['div', 'span'],
    attributes: ['font-weight: 100..900', 'lighter', 'bolder', 'font-style: normal|italic|oblique'],
    specimens: [
      {
        id: 'true-multiweight-antonio',
        title:
          '01 · True Multi-Weight Font Family — Antonio Light (300) · Regular (400) · Bold (700)',
        titleZh: '01 · 真实多字重字库切换 — Antonio 300 细体 · 400 常规 · 700 粗体',
        description:
          'Matches font-weight: 300, 400, and 700 against three separate loaded Antonio TTF faces.',
        descriptionZh:
          '检验引擎字体匹配器能否根据 font-weight: 300 / 400 / 700 精准命中三个独立的 Antonio TTF 字重文件。',
        attrs: ['font-weight: 300', 'font-weight: 400', 'font-weight: 700'],
        height: 132,
        css: `.aw { font-family:'Antonio',sans-serif; font-size:21px; letter-spacing:0.5px; }`,
        bodyHtml: `<div class="sp-grid-3">
          <div class="sp-card"><div class="aw" style="font-weight:300;color:#cbd5e1;">WEIGHT 300 LIGHT</div><div class="sp-caption">Antonio-Light.ttf</div></div>
          <div class="sp-card"><div class="aw" style="font-weight:400;color:#f8fafc;">WEIGHT 400 REG</div><div class="sp-caption">Antonio-Regular.ttf</div></div>
          <div class="sp-card"><div class="aw" style="font-weight:700;color:#38bdf8;">WEIGHT 700 BOLD</div><div class="sp-caption">Antonio-Bold.ttf</div></div>
        </div>`,
      },
      {
        id: 'nine-step-synthetic-ladder',
        title:
          '02 · 9-Step 100–900 Weight Ladder on Single-Face DejaVu Sans (Synthetic Bold Probe)',
        titleZh: '02 · 单字库 100–900 九级字重阶梯探测 (揭露浏览器合成粗体 vs Blitz 字重阈值)',
        description:
          'Exposes whether single-file fonts synthesize faux-bold strokes at weight >= 600.',
        descriptionZh:
          '当仅加载单个 Regular 字库时，测试 100 到 900 九个字重级别，直观对比合成粗体（Faux Bold）描边表现！',
        attrs: ['100', '200', '300', '400', '500', '600', '700', '800', '900'],
        height: 156,
        css: `.wgrid { display:grid; grid-template-columns:repeat(3, 1fr); gap:6px; font-size:13px; }
              .wc { background:#131b2e; border:1px solid #26334d; border-radius:6px; padding:5px 8px; }`,
        bodyHtml: `<div class="wgrid">
          <div class="wc" style="font-weight:100;">100 Thin</div>
          <div class="wc" style="font-weight:200;">200 ExtraLight</div>
          <div class="wc" style="font-weight:300;">300 Light</div>
          <div class="wc" style="font-weight:400;">400 Normal</div>
          <div class="wc" style="font-weight:500;">500 Medium</div>
          <div class="wc" style="font-weight:600;color:#7dd3fc;">600 SemiBold</div>
          <div class="wc" style="font-weight:700;color:#7dd3fc;">700 Bold</div>
          <div class="wc" style="font-weight:800;color:#facc15;">800 ExtraBold</div>
          <div class="wc" style="font-weight:900;color:#facc15;">900 Black</div>
        </div>`,
      },
      {
        id: 'italic-oblique-synthesis',
        title: '03 · font-style — normal · italic · oblique 14deg (Synthetic Slant Probe)',
        titleZh: '03 · 字体倾斜样式 — normal 正体 · italic 斜体 · oblique 14deg 倾斜合成',
        description:
          'Tests faux-italic shear transformation when no dedicated italic TTF face is loaded.',
        descriptionZh:
          '在无独立 Italic 字库文件时，测试引擎对 font-style: italic 与 oblique 倾斜矩阵合成的还原度。',
        attrs: ['font-style: normal', 'font-style: italic', 'font-style: oblique 14deg'],
        height: 122,
        bodyHtml: `<div class="sp-grid-3" style="font-size:14px;">
          <div class="sp-card" style="font-style:normal;">Normal Upright<div class="sp-caption">normal</div></div>
          <div class="sp-card" style="font-style:italic;color:#7dd3fc;">Italic Slanted<div class="sp-caption">italic</div></div>
          <div class="sp-card" style="font-style:oblique 14deg;color:#f472b6;">Oblique 14deg<div class="sp-caption">oblique 14deg</div></div>
        </div>`,
      },
      {
        id: 'relative-bolder-lighter',
        title: '04 · Relative Keywords (bolder / lighter) & Shorthand font Property',
        titleZh: '04 · 相对字重关键字 (bolder / lighter) 与 CSS font 复合简写属性',
        description:
          'Tests inherited weight stepping and shorthand font: italic 700 15px/1.4 "Antonio".',
        descriptionZh:
          '验证嵌套节点的 bolder / lighter 相对字重计算，以及 CSS font 一行复合简写语法解析。',
        attrs: ['font-weight: bolder', 'font-weight: lighter', 'font: 700 16px/1.3 "Antonio"'],
        height: 122,
        bodyHtml: `<div class="sp-grid-2">
          <div class="sp-card" style="font-family:'Antonio',sans-serif;font-weight:400;font-size:16px;">
            Base 400 -> <span style="font-weight:lighter;color:#94a3b8;">Lighter</span> -> <span style="font-weight:bolder;color:#38bdf8;">Bolder</span>
          </div>
          <div class="sp-card" style="font: 700 17px/1.35 'Antonio', sans-serif; color:#fde047;">
            Shorthand: font: 700 17px/1.35 Antonio
          </div>
        </div>`,
      },
    ],
  },
  {
    id: 'css-font-size-metrics',
    dimension: 'css',
    badge: 'font-size & spacing',
    title: 'CSS Font Sizing Units, Line-Height, Letter-Spacing & Word-Spacing',
    titleZh: 'CSS 字号单位 (px/em/rem/clamp)、行高阶梯与字词间距全矩阵',
    subtitle:
      'Enumerates px/em/rem/%/clamp() font sizes, tight-to-loose line-height, negative/wide letter-spacing, and word-spacing.',
    subtitleZh:
      '完整枚举 px/em/rem/clamp 动态字号单位、紧凑到宽松的 line-height 行高、负字距与宽字距（letter-spacing）及词间距。',
    section: 'css-typography-color',
    tags: ['div', 'p'],
    attributes: ['font-size', 'clamp()', 'line-height', 'letter-spacing', 'word-spacing'],
    specimens: [
      {
        id: 'fontsize-units-clamp',
        title: '01 · Font-Size Units — 10px · 14px · 1.4em · 1.5rem · clamp(14px, 4vw, 22px)',
        titleZh: '01 · 字号单位全对比 — 10px · 14px · 1.4em · 1.5rem · clamp() 流体字号',
        description:
          'Compares absolute px, parent-relative em, root-relative rem, and responsive clamp().',
        descriptionZh:
          '同屏验证绝对像素、相对父级 em、相对根节点 rem 以及响应式流体字号 clamp() 的计算结果。',
        attrs: ['10px', '14px', '1.4em', '1.5rem', 'clamp()'],
        height: 126,
        bodyHtml: `<div class="sp-card sp-row" style="align-items:baseline;justify-content:space-between;">
          <span style="font-size:10px;color:#94a3b8;">10px Micro</span>
          <span style="font-size:13px;">13px Base</span>
          <span style="font-size:1.35em;color:#7dd3fc;">1.35em</span>
          <span style="font-size:1.5rem;font-weight:700;color:#facc15;">1.5rem</span>
          <span style="font-size:clamp(14px, 4vw, 22px);font-weight:700;color:#4ade80;">clamp()</span>
        </div>`,
      },
      {
        id: 'line-height-leading',
        title: '02 · Line-Height Leading Scale (0.95 Tight · 1.35 Normal · 1.9 Spacious)',
        titleZh: '02 · line-height 行高对比 (0.95 紧凑压行 · 1.35 标准 · 1.9 宽松阅读)',
        description:
          'Verifies line-box height calculation and half-leading distribution across multi-line blocks.',
        descriptionZh:
          '对比三段多行文本在 0.95 紧凑行高、1.35 标准行高与 1.9 宽松行高下的行盒间距分布。',
        attrs: ['line-height: 0.95', 'line-height: 1.35', 'line-height: 1.9'],
        height: 144,
        bodyHtml: `<div class="sp-grid-3">
          <div class="sp-card" style="line-height:0.95;"><strong>lh: 0.95</strong><br>Tight multi-line display leading box.</div>
          <div class="sp-card" style="line-height:1.35;border-color:#38bdf8;"><strong>lh: 1.35</strong><br>Balanced UI body leading rhythm.</div>
          <div class="sp-card" style="line-height:1.9;"><strong>lh: 1.90</strong><br>Spacious editorial line height.</div>
        </div>`,
      },
      {
        id: 'letter-word-spacing',
        title: '03 · letter-spacing (-0.05em · 0 · +0.15em · +0.35em) & word-spacing',
        titleZh: '03 · 字符间距 letter-spacing (负紧缩到宽字距) 与词间距 word-spacing',
        description:
          'Tests negative tracking compression, wide cinematic tracking, and expanded word spacing.',
        descriptionZh: '检验负字距紧凑标题、电影级宽字距大写铭牌以及 word-spacing 词间留白扩展。',
        attrs: ['letter-spacing: -0.8px', 'letter-spacing: 4px', 'word-spacing: 12px'],
        height: 152,
        bodyHtml: `<div style="display:flex;flex-direction:column;gap:6px;">
          <div class="sp-card" style="letter-spacing:-0.8px;font-size:14px;font-weight:700;">Tight Negative Tracking (-0.8px)</div>
          <div class="sp-card" style="letter-spacing:4px;font-size:12px;color:#7dd3fc;">CINEMATIC TRACKING (+4PX)</div>
          <div class="sp-card" style="word-spacing:14px;font-size:12px;color:#86efac;">Wide Word Spacing Between Tokens (+14px)</div>
        </div>`,
      },
    ],
  },
  {
    id: 'css-text-decoration-fx',
    dimension: 'css',
    badge: 'text-decoration & shadow',
    title: 'CSS Text Align, Transform, Decoration, Shadow & Stroke',
    titleZh: 'CSS 文本对齐、大小写、装饰线、发光阴影与描边 (-webkit-text-stroke)',
    subtitle:
      'Covers text-align (incl. justify), text-transform, wavy/double underlines, multi-layer text-shadow, and stroked game damage titles.',
    subtitleZh:
      '涵盖四向文本对齐（含两端对齐 justify）、大小写转换、波浪/双下划线、多层霓虹文字阴影以及游戏伤害飘字常用的文字外描边！',
    section: 'css-typography-color',
    tags: ['div', 'p', 'span'],
    attributes: [
      'text-align',
      'text-transform',
      'text-decoration',
      'text-shadow',
      '-webkit-text-stroke',
    ],
    specimens: [
      {
        id: 'text-align-indent',
        title: '01 · text-align (left · center · right · justify) & text-indent',
        titleZh: '01 · 文本对齐方式 (左 · 居中 · 右 · justify 两端对齐) 与首行缩进',
        description:
          'Compares horizontal inline alignment modes and 20px first-line paragraph indentation.',
        descriptionZh: '对比左对齐、居中、右对齐及带 18px 首行缩进（text-indent）的两端对齐段落。',
        attrs: ['left', 'center', 'right', 'justify', 'text-indent: 18px'],
        height: 138,
        bodyHtml: `<div class="sp-grid-2">
          <div class="sp-card">
            <div style="text-align:left;color:#93c5fd;">Left Aligned</div>
            <div style="text-align:center;color:#fde047;">Center Aligned</div>
            <div style="text-align:right;color:#86efac;">Right Aligned</div>
          </div>
          <div class="sp-card" style="text-align:justify;text-indent:18px;font-size:11px;">
            Indented justified paragraph distributes inter-word space evenly to align both left and right edges cleanly.
          </div>
        </div>`,
      },
      {
        id: 'text-transform-variants',
        title: '02 · text-transform — uppercase · lowercase · capitalize',
        titleZh: '02 · text-transform 自动大小写转换 (全大写 · 全小写 · 首字母大写)',
        description: 'Transforms mixed-case input strings purely via CSS text-transform.',
        descriptionZh:
          '输入相同的混合大小写源码字符串，检验 CSS 全大写、全小写与每个单词首字母大写转换。',
        attrs: ['uppercase', 'lowercase', 'capitalize'],
        height: 118,
        bodyHtml: `<div class="sp-grid-3">
          <div class="sp-card" style="text-transform:uppercase;color:#38bdf8;font-weight:700;">forge engine ui</div>
          <div class="sp-card" style="text-transform:lowercase;color:#cbd5e1;">FORGE ENGINE UI</div>
          <div class="sp-card" style="text-transform:capitalize;color:#4ade80;font-weight:700;">forge engine ui</div>
        </div>`,
      },
      {
        id: 'text-decoration-matrix',
        title: '03 · text-decoration — underline · overline · line-through · wavy · offset',
        titleZh: '03 · 文本装饰线全集 (下划线 · 上划线 · 删除线 · 波浪线 · 粗细与偏移)',
        description:
          'Tests multi-line decorations, wavy red spellcheck style, thickness, and underline-offset.',
        descriptionZh: '对比加粗偏移下划线、红色波浪拼写纠错线、上划线以及删除线的绘制位置与色彩。',
        attrs: ['underline', 'overline', 'line-through', 'wavy', 'text-underline-offset'],
        height: 120,
        bodyHtml: `<div class="sp-card sp-row" style="justify-content:space-between;padding:14px 12px;font-size:13px;">
          <span style="text-decoration:underline solid #38bdf8 3px;text-underline-offset:5px;">Offset 5px</span>
          <span style="text-decoration:underline wavy #f43f5e 2px;">Wavy Lint</span>
          <span style="text-decoration:overline #facc15 2px;">Overline</span>
          <span style="text-decoration:line-through #94a3b8 2px;">2,400 GP</span>
        </div>`,
      },
      {
        id: 'text-shadow-stroke',
        title: '04 · Multi-Layer text-shadow Neon Glow & -webkit-text-stroke Combat Titles',
        titleZh: '04 · 多层发光 text-shadow 与游戏战斗大字描边 (-webkit-text-stroke)',
        description:
          'Tests soft drop shadow, dual-layer cyan neon glow, and crisp black/cyan text strokes.',
        descriptionZh:
          '重点测试游戏 UI 必备的文字投影、多层霓虹辉光以及 -webkit-text-stroke 空心与实心外描边！',
        attrs: ['text-shadow', '-webkit-text-stroke: 1.5px', 'paint-order: stroke fill'],
        height: 128,
        bodyHtml: `<div class="sp-grid-3" style="text-align:center;">
          <div class="sp-card"><span style="font-family:'Antonio',sans-serif;font-size:22px;font-weight:700;color:#fff;text-shadow:0 3px 6px rgba(0,0,0,0.9);">DROP SHADOW</span></div>
          <div class="sp-card"><span style="font-family:'Antonio',sans-serif;font-size:22px;font-weight:700;color:#e0f2fe;text-shadow:0 0 8px #38bdf8, 0 0 18px #0284c7;">NEON GLOW</span></div>
          <div class="sp-card"><span style="font-family:'Antonio',sans-serif;font-size:24px;font-weight:700;color:#facc15;-webkit-text-stroke:1.5px #dc2626;paint-order:stroke fill;">CRIT 9999!</span></div>
        </div>`,
      },
    ],
  },
  {
    id: 'css-whitespace-wrap',
    dimension: 'css',
    badge: 'white-space & wrap',
    title: 'CSS White-Space, Word-Break, Overflow-Wrap & Ellipsis',
    titleZh: 'CSS 空白处理、强制断词换行 (word-break) 与单行省略号截断',
    subtitle:
      'Compares normal, nowrap, pre, pre-wrap, word-break: break-all, overflow-wrap: anywhere, and text-overflow: ellipsis.',
    subtitleZh:
      '逐一对比空白折叠、强制不换行、pre 保留缩进、超长无空格 Token 强制断行以及 text-overflow: ellipsis 省略号。',
    section: 'css-typography-color',
    tags: ['div'],
    attributes: [
      'white-space',
      'word-break: break-all',
      'overflow-wrap: anywhere',
      'text-overflow: ellipsis',
    ],
    specimens: [
      {
        id: 'whitespace-modes',
        title: '01 · white-space — normal · nowrap · pre · pre-wrap',
        titleZh: '01 · white-space 四种模式对比 (normal · nowrap · pre · pre-wrap)',
        description: 'Feeds identical multi-space + newline text into all 4 white-space modes.',
        descriptionZh:
          '向固定宽度容器输入相同的含连续空格与换行字符串，对比四种空白折叠与折行行为。',
        attrs: ['normal', 'nowrap', 'pre', 'pre-wrap'],
        height: 146,
        css: `.wb { background:#131b2e; border:1px solid #2b3b59; border-radius:6px; padding:6px 8px; font-size:10px; overflow:hidden; height:54px; }`,
        bodyHtml: `<div class="sp-grid-2">
          <div class="wb" style="white-space:normal;"><strong>normal:</strong> A   B\nWraps and collapses spaces.</div>
          <div class="wb" style="white-space:nowrap;border-color:#f59e0b;"><strong>nowrap:</strong> Never wraps even past right container border edge!</div>
          <div class="wb" style="white-space:pre;color:#7dd3fc;"><strong>pre:</strong>    keeps   spaces\nand explicit breaks</div>
          <div class="wb" style="white-space:pre-wrap;color:#86efac;"><strong>pre-wrap:</strong>   keeps   spaces AND wraps long lines cleanly</div>
        </div>`,
      },
      {
        id: 'wordbreak-overflowwrap',
        title:
          '02 · Long Unbroken Hash/URL — overflow: hidden vs word-break: break-all vs anywhere',
        titleZh: '02 · 超长无空格哈希/路径断词 — 默认溢出裁剪 vs break-all 逐字符折行',
        description: 'Tests 60-character unbroken asset paths inside narrow 130px cards.',
        descriptionZh:
          '在窄容器内放入超长无空格资源哈希串，检验 word-break: break-all 与 overflow-wrap: anywhere 断行能力。',
        attrs: ['word-break: break-all', 'overflow-wrap: anywhere'],
        height: 132,
        css: `.nb { background:#131b2e; border:1px solid #334155; border-radius:6px; padding:6px 8px; font-size:10px; overflow:hidden; }`,
        bodyHtml: `<div class="sp-grid-3">
          <div class="nb"><strong>nowrap clip:</strong><br><span style="white-space:nowrap;">0x9F8A7B6C5D4E3F2A1B0C9D8E</span></div>
          <div class="nb" style="word-break:break-all;border-color:#38bdf8;"><strong>break-all:</strong><br>0x9F8A7B6C5D4E3F2A1B0C9D8E</div>
          <div class="nb" style="overflow-wrap:anywhere;border-color:#22c55e;"><strong>anywhere:</strong><br>pkg/engine_ui_blitz_wasm_core_v2</div>
        </div>`,
      },
      {
        id: 'text-overflow-ellipsis',
        expectedStatus: 'unsupported',
        title:
          '03 · Single-Line Truncation (white-space: nowrap + overflow: hidden + ellipsis — Upstream Gap)',
        titleZh: '03 · 单行文本超长省略号截断 (text-overflow: ellipsis · 上游未实现基线)',
        description:
          'Upstream Blitz & Parley do not implement text-overflow: ellipsis (Stylo parses it, blitz-dom/blitz-paint only apply overflow: hidden hard clip without "…"). Marked as expected unsupported baseline.',
        descriptionZh:
          'Blitz 官方上游与 Parley 尚未实现 text-overflow: ellipsis（Stylo 已解析但引擎层零引用，当前仅按 overflow: hidden 硬裁切、不绘制省略号），标记为已知未实现基线。',
        attrs: ['text-overflow: ellipsis', 'overflow: hidden', 'white-space: nowrap'],
        height: 116,
        css: `.el { width:180px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; background:#131b2e; border:1px solid #6366f1; border-radius:6px; padding:7px 10px; font-weight:600; }`,
        bodyHtml: `<div class="sp-row" style="justify-content:space-between;">
          <div><div class="el">Grandmaster_Valkyrie_Of_The_Northern_Star_99</div><div class="sp-caption">180px ellipsis box</div></div>
          <div><div class="el" style="width:220px;border-color:#22c55e;">Legendary Astral Blade of Eternal Dawn +15</div><div class="sp-caption">220px ellipsis box</div></div>
        </div>`,
      },
    ],
  },
  {
    id: 'css-backgrounds-gradients',
    dimension: 'css',
    badge: 'background & gradient',
    title: 'CSS Backgrounds, Gradients (Linear / Radial / Conic / Repeating) & Tiling',
    titleZh: 'CSS 背景与渐变全集 — 线性、径向、锥形、重复条纹与多图层背景图',
    subtitle:
      'Tests linear/radial/conic/repeating gradients, multi-stop hard stripes, background-image url() sizing/tiling, and background-clip.',
    subtitleZh:
      '全面测试多角度线性渐变、偏心高光径向渐变、conic 锥形色环、斜纹警示带以及背景图 cover/contain/repeat 平铺与裁切。',
    section: 'css-box-surface',
    tags: ['div'],
    attributes: [
      'linear-gradient',
      'radial-gradient',
      'conic-gradient',
      'repeating-linear-gradient',
      'background-size',
      'background-repeat',
    ],
    specimens: [
      {
        id: 'linear-gradients',
        title: '01 · linear-gradient — 0deg · 90deg · 135deg Multi-Stop & Hard Color Stripes',
        titleZh: '01 · linear-gradient 线性渐变 — 垂直/水平/135度对角多色标与硬切色阶',
        description: 'Compares smooth multi-stop interpolation and sharp hard-stop progress bands.',
        descriptionZh:
          '对比不同角度的多色平滑插值线性渐变，以及利用同位置双色标实现的锐利硬边分段条。',
        attrs: ['linear-gradient(90deg,...)', '135deg', 'hard stops 50% 50%'],
        height: 122,
        css: `.gb { height:56px; border-radius:8px; border:1px solid rgba(255,255,255,0.16); padding:6px 8px; font-size:10px; font-weight:700; }`,
        bodyHtml: `<div class="sp-grid-4">
          <div class="gb" style="background:linear-gradient(180deg,#2563eb,#090d16);">180deg</div>
          <div class="gb" style="background:linear-gradient(90deg,#06b6d4,#8b5cf6,#ec4899);">90deg 3-stop</div>
          <div class="gb" style="background:linear-gradient(135deg,#10b981 0%,#0ea5e9 55%,#1e1b4b 100%);">135deg</div>
          <div class="gb" style="background:linear-gradient(90deg,#22c55e 0% 60%,#334155 60% 100%);">Hard 60/40</div>
        </div>`,
      },
      {
        id: 'radial-conic-repeating',
        title: '02 · radial-gradient Spotlight · conic-gradient Ring · repeating Hazard Stripes',
        titleZh: '02 · radial-gradient 偏心光斑 · conic-gradient 锥形扫描 · 重复斜纹警示带',
        description:
          'Tests radial circle/ellipse spotlights, conic sweep gradients, and repeating-linear-gradient.',
        descriptionZh: '检验径向高光球、锥形角度渐变以及游戏危险区域常用的黄黑 45 度重复斜纹背景。',
        attrs: [
          'radial-gradient(circle at 30% 30%,...)',
          'conic-gradient(...)',
          'repeating-linear-gradient',
        ],
        height: 126,
        css: `.gb { height:60px; border-radius:8px; border:1px solid rgba(255,255,255,0.16); padding:6px 8px; font-size:10px; font-weight:700; }`,
        bodyHtml: `<div class="sp-grid-3">
          <div class="gb" style="background:radial-gradient(circle at 28% 30%,#38bdf8,#1e1b4b 75%);">radial spotlight</div>
          <div class="gb" style="background:conic-gradient(from 0deg,#38bdf8,#a855f7,#f43f5e,#facc15,#38bdf8);">conic-gradient</div>
          <div class="gb" style="background:repeating-linear-gradient(-45deg,#eab308 0 10px,#1c1917 10px 20px);color:#fff;text-shadow:0 1px 3px #000;">repeating hazard</div>
        </div>`,
      },
      {
        id: 'bg-image-size-repeat',
        title:
          '03 · background-image: url() — cover · contain · repeat Tiling · positioned no-repeat',
        titleZh: '03 · 背景图片尺寸与平铺 — cover 铺满 · contain 完整 · 24px 网格平铺 · 右下定点',
        description:
          'Tests raster background-image sizing, repeating tiles, and bottom-right offset positioning.',
        descriptionZh:
          '测试 CSS url() 背景图在 cover、contain、固定 24px 重复平铺与右下角不重复定点下的采样与裁剪。',
        attrs: ['background-size: cover|contain|24px', 'background-repeat: repeat|no-repeat'],
        height: 132,
        css: `.bi { height:64px; border-radius:8px; border:1px solid #3b82f6; background-color:#070a12; padding:5px 7px; font-size:10px; font-weight:700; text-shadow:0 1px 3px #000; }`,
        bodyHtml: `<div class="sp-grid-4">
          <div class="bi" style="background-image:url('${WIDE_IMG}');background-size:cover;">cover</div>
          <div class="bi" style="background-image:url('${WIDE_IMG}');background-size:contain;background-repeat:no-repeat;background-position:center;">contain</div>
          <div class="bi" style="background-image:url('${TILE_IMG}');background-size:22px 22px;background-repeat:repeat;">repeat 22px</div>
          <div class="bi" style="background-image:url('${TILE_IMG}');background-size:28px 28px;background-repeat:no-repeat;background-position:right 6px bottom 6px;">bottom-right</div>
        </div>`,
      },
      {
        id: 'bg-multilayer-clip',
        title:
          '04 · Multi-Layer Stacked Backgrounds & background-clip (border / padding / content)',
        titleZh: '04 · 多重背景图层叠加与 background-clip 背景绘制边界裁切',
        description:
          'Overlays a gradient vignette over a tiled image, and compares padding-box vs content-box clip.',
        descriptionZh:
          '测试“上层半透渐变 + 下层平铺纹理”的多背景合成，以及 content-box 背景内缩留白裁切。',
        attrs: ['multiple backgrounds', 'background-clip: content-box'],
        height: 126,
        bodyHtml: `<div class="sp-grid-2">
          <div style="height:66px;border-radius:8px;border:1px solid #38bdf8;padding:8px;font-weight:700;background-image:linear-gradient(90deg,rgba(7,10,18,0.92),rgba(7,10,18,0.2)),url('${WIDE_IMG}');background-size:cover;">
            Vignette Gradient + Image
          </div>
          <div style="height:66px;border-radius:8px;border:3px dashed #facc15;padding:10px;background:#2563eb;background-clip:content-box;font-weight:700;">
            background-clip: content-box
          </div>
        </div>`,
      },
    ],
  },
];
