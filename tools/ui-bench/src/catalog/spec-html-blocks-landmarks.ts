import type { AtlasPage } from './atlas-types.ts';

function makeHeadingPage(
  level: 1 | 2 | 3 | 4 | 5 | 6,
  uaEm: string,
  uaMarginEm: string,
  roleZh: string,
  accent: string,
): AtlasPage {
  const tag = `h${level}`;
  return {
    id: `tag-${tag}`,
    dimension: 'html',
    badge: `<${tag}>`,
    title: `Heading Level ${level} (<${tag}>) — UA ${uaEm} Scale, Margin Collapse, Fonts & Section Headers`,
    titleZh: `<${tag}> ${roleZh} — 原生默认 ${uaEm} 字号与 ${uaMarginEm} 外边距、四字体字重与卡片眉题`,
    subtitle: `5 blocks dedicated specifically to <${tag}>: unstyled UA ${uaEm} font-size & bold weight, vertical margin collapsing, clamp() fluid sizing, gradient/accent rules, and 4 loaded font families.`,
    subtitleZh: `5 组独立专页测试（绝不把 h1–h6 混在一页敷衍！）：专门检验 <${tag}> 原生默认 ${uaEm} 字号比例、上下外边距折叠、流体字号、主题装饰条与四套真实字体切换！`,
    section: 'html-headings-blocks',
    tags: [tag],
    defaultDisplay: 'block',
    attributes: [
      `UA font-size: ${uaEm}`,
      `UA margin: ${uaMarginEm} 0`,
      'font-weight',
      'line-height',
      'letter-spacing',
    ],
    specimens: [
      {
        id: `${tag}-ua-intrinsic-metrics`,
        propDim: 'props',
        title: `01 · Unstyled UA Default <${tag}> (${uaEm} Bold) Compared Against Base 12px Body Copy`,
        titleZh: `01 · 零样式原生 <${tag}> (默认 ${uaEm} 粗体 + ${uaMarginEm} 上下外边距) 与 12px 正文对比`,
        description: `Zero CSS overrides on <${tag}> to measure exact UA stylesheet font-size (${uaEm}) and block margins.`,
        descriptionZh: `不对 <${tag}> 施加任何字号或边距覆盖，精确检验引擎 UA 默认样式表的 ${uaEm} 倍率与粗体合成。`,
        attrs: [`UA ${uaEm}`, 'font-weight: bold'],
        height: 132,
        bodyHtml: `<div class="sp-card" style="overflow:hidden;">
          <${tag}>Unstyled Native &lt;${tag}&gt; (${uaEm})</${tag}>
          <div style="color:#94a3b8;">Reference 12px body baseline immediately below &lt;${tag}&gt; UA bottom margin.</div>
        </div>`,
      },
      {
        id: `${tag}-margin-reset-and-leading`,
        propDim: 'size-box',
        title: `02 · margin: 0 Reset, Multi-Line Tight Leading (1.15) & Single-Line Ellipsis on <${tag}>`,
        titleZh: `02 · <${tag}> 外边距清零、多行紧凑行高 (line-height: 1.15) 与超长标题省略号截断`,
        description: `Compares tight multi-line wrapping against single-line text-overflow: ellipsis on <${tag}>.`,
        descriptionZh: `左侧检验双行长标题的紧凑行高，右侧检验单行超长 <${tag}> 触发 "..." 省略号截断。`,
        attrs: ['margin: 0', 'line-height: 1.15', 'text-overflow: ellipsis'],
        height: 126,
        css: `${tag} { margin:0; color:#f8fafc; }`,
        bodyHtml: `<div class="sp-grid-2">
          <div class="sp-card"><${tag} style="line-height:1.18;font-size:15px;">Two-Line Compact Leading Inside &lt;${tag}&gt; Card</${tag}></div>
          <div class="sp-card"><${tag} style="font-size:15px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:${accent};">Overflowing Long &lt;${tag}&gt; Heading Truncated Cleanly With Ellipsis</${tag}></div>
        </div>`,
      },
      {
        id: `${tag}-accent-surfaces`,
        propDim: 'color-surface',
        title: `03 · Decorative Heading Treatments (Left Bar · Bottom Gradient Rule · Stroked Glow)`,
        titleZh: `03 · <${tag}> 三种视觉装饰风格 (左侧高亮竖条 · 底部分割线 · 霓虹文字阴影)`,
        description: `Applies modern UI section heading accents directly to <${tag}> elements.`,
        descriptionZh: `对比现代产品与游戏面板常用的三种标题视觉增强手法。`,
        attrs: ['border-left', 'border-bottom', 'text-shadow'],
        height: 124,
        css: `${tag} { margin:0; font-size:14px; }`,
        bodyHtml: `<div class="sp-grid-3" style="align-items:center;">
          <div class="sp-card"><${tag} style="border-left:3px solid ${accent};padding-left:8px;">Left Accent</${tag}></div>
          <div class="sp-card"><${tag} style="border-bottom:2px solid ${accent};padding-bottom:4px;">Bottom Rule</${tag}></div>
          <div class="sp-card"><${tag} style="color:${accent};text-shadow:0 0 10px ${accent};">Neon Glow</${tag}></div>
        </div>`,
      },
      {
        id: `${tag}-four-fonts-weights`,
        propDim: 'typography',
        title: `04 · 4 Font Families & Weight Contrast (300 Light vs 700 Bold) on <${tag}>`,
        titleZh: `04 · <${tag}> 四套真实字体切换与细体 (300) / 粗体 (700) 字重对比`,
        description: `Switches DejaVu Sans, Mono, Antonio 300/700, and OCR-A on <${tag}>.`,
        descriptionZh: `在 <${tag}> 上直观对比四套真实 TTF 字体以及 Antonio 300 细体与 700 粗体的气质差异。`,
        attrs: ['DejaVu Sans', 'DejaVu Mono', 'Antonio 300/700', 'DejaVu Sans Mono'],
        height: 128,
        css: `${tag} { margin:0; }`,
        bodyHtml: `<div class="sp-grid-4">
          <div class="sp-card"><${tag} style="font-family:'DejaVu Sans',sans-serif;font-size:14px;font-weight:700;">Sans 700</${tag}></div>
          <div class="sp-card"><${tag} style="font-family:'DejaVu Sans Mono',monospace;font-size:12px;color:#7dd3fc;">MONO_H${level}</${tag}></div>
          <div class="sp-card"><${tag} style="font-family:'Antonio',sans-serif;font-size:18px;font-weight:${level <= 3 ? 700 : 300};color:#fde047;">ANTONIO ${level <= 3 ? 700 : 300}</${tag}></div>
          <div class="sp-card"><${tag} style="font-family:'DejaVu Sans Mono',monospace;font-size:11.5px;color:#86efac;">SEC_0${level}</${tag}></div>
        </div>`,
      },
      {
        id: `${tag}-flex-header-slot`,
        propDim: 'composition',
        title: `05 · Flex Section Header (<${tag}> With Inline Counter Pill & Right Action Slot)`,
        titleZh: `05 · 实战模块标题栏 (<${tag}> 设为 Flex 两端对齐承载标题与状态胶囊)`,
        description: `Uses display: flex; justify-content: space-between directly on <${tag}>.`,
        descriptionZh: `将 <${tag}> 本身作为 Flex 容器，左侧显示标题文字，右侧对齐数量角标。`,
        attrs: [`${tag} { display: flex; justify-content: space-between }`],
        height: 116,
        bodyHtml: `<div class="sp-card">
          <${tag} style="margin:0;font-size:14px;display:flex;justify-content:space-between;align-items:center;">
            <span>Section H${level} Header</span>
            <span class="sp-pill" style="font-weight:600;">Level ${level} · Active</span>
          </${tag}>
        </div>`,
      },
    ],
  };
}

function makeLandmarkPage(
  tag: 'header' | 'nav' | 'main' | 'section' | 'article' | 'aside' | 'footer',
  nameZh: string,
  roleEn: string,
  accent: string,
): AtlasPage {
  return {
    id: `tag-${tag}`,
    dimension: 'html',
    badge: `<${tag}>`,
    title: `Semantic ${roleEn} (<${tag}>) — Block Flow, Flex/Grid Shell, ARIA Roles & Surfaces`,
    titleZh: `<${tag}> ${nameZh} — 语义块默认流、Flex/Grid 布局容器、多主题表面与四字体层级`,
    subtitle: `5 blocks dedicated specifically to <${tag}> (never lumped with other landmarks!): block defaults, ARIA/hidden states, responsive sizing/padding, glass/bordered surfaces, and multi-font HUD composition.`,
    subtitleZh: `5 组独立专页测试（绝不把 header/nav/main/section 等合并敷衍！）：专门检验 <${tag}> 的块级默认盒模型、属性状态、尺寸约束、色彩边框材质与多字体界面区块实战！`,
    section: 'html-landmarks',
    tags: [tag],
    defaultDisplay: 'block',
    attributes: [
      `<${tag}>`,
      'aria-label',
      'hidden',
      'display: block|flex|grid',
      'border',
      'padding',
    ],
    specimens: [
      {
        id: `${tag}-block-defaults`,
        propDim: 'props',
        title: `01 · Unstyled Block Flow Default (<${tag}> 100% Width, 0 Margin/Padding)`,
        titleZh: `01 · <${tag}> 原生块级流默认行为 (自动占满 100% 父宽 · 默认零内外边距)`,
        description: `Verifies HTML5 sectioning element UA rule: ${tag} { display: block } with zero intrinsic margins.`,
        descriptionZh: `检验 HTML5 语义标签规范：未加样式时 <${tag}> 默认作为纯正 block 盒占满整行且无额外默认边距。`,
        attrs: [`${tag} { display: block }`, 'aria-label'],
        height: 118,
        bodyHtml: `<div style="border:1px dashed #334155;border-radius:7px;padding:6px;">
          <${tag} aria-label="${roleEn}" style="background:#172554;border:1px solid ${accent};padding:6px 10px;border-radius:5px;font-weight:700;">
            &lt;${tag}&gt; 100% Block Container (${roleEn})
          </${tag}>
        </div>`,
      },
      {
        id: `${tag}-hidden-and-aria-states`,
        propDim: 'states',
        title: `02 · Visibility & State Attributes (<${tag} hidden> · [data-state="active"] · [inert])`,
        titleZh: `02 · 全局显隐与状态属性 (<${tag} hidden> 完全隐藏 vs data-state 高亮态)`,
        description: `Confirms global hidden attribute removes <${tag}> from layout while active state highlights border.`,
        descriptionZh: `验证全局 hidden 属性令 <${tag}> 完全脱离布局零占位，以及自定义状态选择器着色。`,
        attrs: ['hidden', `[data-state="active"]`],
        height: 120,
        css: `${tag} { padding:8px 10px; border-radius:7px; border:1.5px solid #334155; background:#131b2e; }
              ${tag}[data-state="active"] { border-color:${accent}; background:#172554; }`,
        bodyHtml: `<div class="sp-grid-2">
          <${tag} data-state="active"><strong>Active &lt;${tag}&gt;</strong><div class="sp-caption">Visible slot</div></${tag}>
          <div class="sp-card">
            <span>Sibling of hidden &lt;${tag}&gt;</span>
            <${tag} hidden style="background:#e11d48;padding:20px;">MUST NOT RENDER</${tag}>
          </div>
        </div>`,
      },
      {
        id: `${tag}-flex-grid-sizing`,
        propDim: 'size-box',
        title: `03 · <${tag}> as Flex Bar & Constrained max-width Centered Shell`,
        titleZh: `03 · <${tag}> 直接作为 Flex 两端对齐栏与 max-width 居中限宽容器`,
        description: `Tests Taffy flexbox and auto-margin max-width centering directly on <${tag}>.`,
        descriptionZh: `测试在 <${tag}> 上直接启用 Flex 两端分布以及 max-width + margin: 0 auto 居中版心布局。`,
        attrs: ['display: flex', 'max-width: 300px; margin: 0 auto'],
        height: 134,
        bodyHtml: `<div style="display:flex;flex-direction:column;gap:7px;">
          <${tag} style="display:flex;justify-content:space-between;align-items:center;padding:6px 12px;background:#131b2e;border:1px solid ${accent};border-radius:7px;">
            <strong>Flex &lt;${tag}&gt;</strong><span class="sp-pill">Right Slot</span>
          </${tag}>
          <${tag} style="max-width:280px;width:100%;margin:0 auto;padding:5px 10px;background:#1e1b4b;border:1px solid #818cf8;border-radius:6px;text-align:center;font-size:11px;">
            Centered 280px &lt;${tag}&gt;
          </${tag}>
        </div>`,
      },
      {
        id: `${tag}-surface-variants`,
        propDim: 'color-surface',
        title: `04 · Visual Surfaces (Translucent HUD Glass · Accent Border Strip · Light Paper <${tag}>)`,
        titleZh: `04 · <${tag}> 三种材质表面 (半透明磨砂暗底 · 顶/左强调边 · 浅白卡片主题)`,
        description: `Compares dark translucent, accent-bordered, and high-contrast light <${tag}> surfaces.`,
        descriptionZh: `同屏对比暗色半透明 HUD 底板、高饱和强调边与纯白高对比度三种区块主题。`,
        attrs: ['rgba surface', 'border-top: 3px solid', 'light theme'],
        height: 124,
        bodyHtml: `<div class="sp-grid-3">
          <${tag} style="padding:8px;border-radius:8px;background:rgba(19,27,46,0.86);border:1px solid #334155;"><strong>Glass Dark</strong><div class="sp-caption">rgba(0.86)</div></${tag}>
          <${tag} style="padding:8px;border-radius:8px;background:#131b2e;border-top:3px solid ${accent};"><strong>Top Rule</strong><div class="sp-caption">3px bar</div></${tag}>
          <${tag} style="padding:8px;border-radius:8px;background:#f8fafc;border:1px solid #cbd5e1;color:#0f172a;"><strong>Light Surface</strong><div style="font-size:10px;color:#475569;">Paper card</div></${tag}>
        </div>`,
      },
      {
        id: `${tag}-multi-font-hud`,
        propDim: 'typography',
        title: `05 · Practical Multi-Font Game UI ${roleEn} (<${tag}> With Antonio + Sans + OCR-A)`,
        titleZh: `05 · 实战多字体游戏界面 ${nameZh} (Antonio 标题 + Sans 内容 + OCR 状态码)`,
        description: `Builds a realistic ${roleEn.toLowerCase()} component combining 3 loaded TTF font families.`,
        descriptionZh: `使用 <${tag}> 构建真实游戏界面区块，混排三套真实 TTF 字体与状态徽章。`,
        attrs: ['Antonio + Sans + OCR-A'],
        height: 126,
        bodyHtml: `<${tag} class="sp-card" style="border-color:${accent};display:flex;justify-content:space-between;align-items:center;">
          <div>
            <div style="font-family:'Antonio',sans-serif;font-size:17px;font-weight:700;color:#f8fafc;">${tag.toUpperCase()} · FORGE COMMAND</div>
            <div style="font-size:11px;color:#94a3b8;">Semantic &lt;${tag}&gt; landmark verified at 2x Retina</div>
          </div>
          <span style="font-family:'DejaVu Sans Mono',monospace;font-size:11px;color:${accent};">OK_200</span>
        </${tag}>`,
      },
    ],
  };
}

export const SPEC_HTML_BLOCKS_LANDMARKS: readonly AtlasPage[] = [
  {
    id: 'tag-div',
    dimension: 'html',
    badge: '<div>',
    title: 'Generic Flow Container (<div>) — Block/Flex/Grid Switching, Clipping, Surfaces & Cards',
    titleZh: '<div> 通用流式块容器 — display 模式切换、盒模型裁剪、阴影表面、四字体与 Bento 卡片',
    subtitle:
      '5 blocks dedicated specifically to <div>: block/inline-block/flex/grid display modes, overflow & box-sizing, borders/gradients/shadows, 4-font inheritance, and game Bento cards.',
    subtitleZh:
      '5 组独立专页测试：全面检验 <div> 在块级、行内块、Flex、Grid 四种布局角色，以及溢出裁剪、多层阴影渐变、四套字体继承与游戏卡片组合！',
    section: 'html-headings-blocks',
    tags: ['div'],
    defaultDisplay: 'block',
    attributes: [
      'display: block|inline-block|flex|grid',
      'box-sizing',
      'overflow',
      'border-radius',
      'box-shadow',
    ],
    specimens: [
      {
        id: 'div-display-modes',
        propDim: 'props',
        title: '01 · Display Switching on <div> (block · inline-block · flex · grid)',
        titleZh: '01 · <div> 四种核心 display 模式同屏对比 (block · inline-block · flex · grid)',
        description:
          'Switches <div> across block, inline-block, flex, and grid layout formatting contexts.',
        descriptionZh:
          '对比同一个 <div> 标签在默认块级独占整行、inline-block 紧凑排列、Flex 与 Grid 下的格式化上下文。',
        attrs: ['block', 'inline-block', 'flex', 'grid'],
        height: 136,
        bodyHtml: `<div style="display:flex;flex-direction:column;gap:6px;">
          <div style="background:#172554;border:1px solid #38bdf8;padding:4px 8px;border-radius:5px;">display: block (100% row)</div>
          <div>
            <div style="display:inline-block;background:#2e1065;border:1px solid #c084fc;padding:4px 10px;border-radius:5px;">inline-block A</div>
            <div style="display:inline-block;background:#052e16;border:1px solid #4ade80;padding:4px 10px;border-radius:5px;margin-left:6px;">inline-block B</div>
          </div>
          <div style="display:grid;grid-template-columns:1fr 2fr 1fr;gap:6px;">
            <div class="sp-card" style="padding:3px 6px;">1fr</div><div class="sp-card" style="padding:3px 6px;border-color:#38bdf8;">2fr Grid</div><div class="sp-card" style="padding:3px 6px;">1fr</div>
          </div>
        </div>`,
      },
      {
        id: 'div-empty-and-hidden-states',
        propDim: 'states',
        title: '02 · Structural States — div:empty Placeholder vs [hidden] vs pointer-events',
        titleZh: '02 · 结构伪类状态 (div:empty 自动填充空状态提示 vs hidden 零占位隐藏)',
        description: 'Matches div:empty::before to render zero-data placeholders automatically.',
        descriptionZh: '利用现代 UI 常用的 div:empty::before 自动为空容器渲染虚线占位提示。',
        attrs: ['div:empty::before', 'hidden'],
        height: 122,
        css: `.slot { padding:8px 10px; border-radius:7px; border:1.5px solid #38bdf8; background:#131b2e; }
              .slot:empty { border-style:dashed; border-color:#64748b; }
              .slot:empty::before { content:"Empty Inventory Slot (:empty)"; color:#94a3b8; }`,
        bodyHtml: `<div class="sp-grid-2">
          <div class="slot">Populated &lt;div&gt; Item</div>
          <div class="slot"></div>
        </div>`,
      },
      {
        id: 'div-sizing-clipping',
        propDim: 'size-box',
        title: '03 · Nested Rounded Clipping (overflow: hidden) & Aspect-Ratio Box Geometry',
        titleZh: '03 · 圆角 <div> 对子色块的 overflow: hidden 裁切与 aspect-ratio 比例盒',
        description:
          'Tests corner clipping of full-bleed child bars inside a 12px rounded parent <div>.',
        descriptionZh:
          '检验带 12px 圆角与 overflow: hidden 的父 <div> 能否干净裁切内部贴边直角色条。',
        attrs: ['border-radius: 12px', 'overflow: hidden', 'aspect-ratio: 3/1'],
        height: 122,
        bodyHtml: `<div class="sp-grid-2" style="align-items:center;">
          <div style="border-radius:12px;overflow:hidden;border:1.5px solid #38bdf8;background:#131b2e;">
            <div style="background:#2563eb;padding:4px 10px;font-weight:700;">Clipped Top Bar</div>
            <div style="padding:6px 10px;font-size:11px;">Rounded corners clip child corners</div>
          </div>
          <div style="width:150px;aspect-ratio:3/1;background:#052e16;border:1.5px solid #22c55e;border-radius:8px;display:flex;align-items:center;justify-content:center;font-weight:700;">3:1 Aspect Div</div>
        </div>`,
      },
      {
        id: 'div-surfaces-elevation',
        propDim: 'color-surface',
        title: '04 · Multi-Layer Gradient, Inset Well & Neon Box-Shadow Surfaces on <div>',
        titleZh: '04 · <div> 渐变材质、内凹阴影槽与多层外发光卡片表面',
        description: 'Tests complex surface rendering pipelines on standard <div> boxes.',
        descriptionZh: '同屏对比线性渐变色卡、内凹槽阴影与外发光悬浮卡片三种 <div> 视觉材质。',
        attrs: ['linear-gradient', 'box-shadow: inset', 'elevation glow'],
        height: 122,
        bodyHtml: `<div class="sp-grid-3">
          <div style="padding:10px;border-radius:8px;background:linear-gradient(135deg,#1d4ed8,#7c3aed);font-weight:700;">Gradient Div</div>
          <div style="padding:10px;border-radius:8px;background:#070b14;border:1px solid #28354f;box-shadow:inset 0 4px 12px #000;color:#93c5fd;">Inset Well</div>
          <div style="padding:10px;border-radius:8px;background:#131b2e;border:1px solid #38bdf8;box-shadow:0 0 14px rgba(56,189,248,0.35);font-weight:700;">Neon Glow</div>
        </div>`,
      },
      {
        id: 'div-four-fonts-inheritance',
        propDim: 'typography',
        title: '05 · Cascading Font-Family & Font-Weight Inheritance Down Nested <div> Trees',
        titleZh: '05 · 父级 <div> 向多层嵌套子 <div> 传递四套字体与字重的继承链验证',
        description:
          'Sets font-family on parent <div> cards and verifies clean cascade to nested children.',
        descriptionZh: '在四个父级 <div> 上分别声明四套真实 TTF 字体，验证深层子节点继承准确性。',
        attrs: ['4 font cascades'],
        height: 124,
        bodyHtml: `<div class="sp-grid-4">
          <div class="sp-card" style="font-family:'DejaVu Sans',sans-serif;font-weight:700;"><div>Sans 700</div><div class="sp-caption">Inherited</div></div>
          <div class="sp-card" style="font-family:'DejaVu Sans Mono',monospace;color:#7dd3fc;"><div>MONO</div><div class="sp-caption">Inherited</div></div>
          <div class="sp-card" style="font-family:'Antonio',sans-serif;font-size:16px;font-weight:700;color:#fde047;"><div>ANTONIO</div><div class="sp-caption">Inherited</div></div>
          <div class="sp-card" style="font-family:'DejaVu Sans Mono',monospace;font-size:11px;color:#86efac;"><div>OCR_A</div><div class="sp-caption">Inherited</div></div>
        </div>`,
      },
    ],
  },
  {
    id: 'tag-p',
    dimension: 'html',
    badge: '<p>',
    title: 'Paragraph (<p>) — 1em Margin Collapse, Text-Indent, Alignment, Line-Clamp & Fonts',
    titleZh: '<p> 段落标签 — 相邻 1em 外边距折叠、首行缩进、两端对齐、行高与四字体正文',
    subtitle:
      '5 blocks dedicated specifically to <p>: UA 1em vertical margin collapse between sibling paragraphs, text-indent + justify, max-width measure & clamping, callout paragraphs, and 4-font body copy.',
    subtitleZh:
      '5 组独立专页测试：专门检验相邻 <p> 默认 1em 垂直外边距折叠、首行 2em 缩进与两端对齐、阅读行宽与截断、高亮提示段及四套字体正文！',
    section: 'html-headings-blocks',
    tags: ['p'],
    defaultDisplay: 'block',
    attributes: [
      'UA margin: 1em 0',
      'margin collapse',
      'text-indent',
      'text-align: justify',
      'line-height',
    ],
    specimens: [
      {
        id: 'p-ua-margin-collapse',
        propDim: 'props',
        title:
          '01 · Adjacent <p> + <p> Vertical 1em Margin Collapsing (12px Collapse vs 24px Uncollapsed)',
        titleZh: '01 · 相邻两个原生 <p> 垂直 1em 外边距折叠验证 (间距应折叠为 1em 而非叠加为 2em)',
        description:
          'Two unstyled adjacent <p> elements collapse their bottom 1em and top 1em margins into a single 1em gap.',
        descriptionZh:
          '经典 CSS 盒模型检验：上下紧邻的两个原生 <p> 之间外边距必须发生折叠（12px），绝不应相加成双倍间距！',
        attrs: ['p { margin: 1em 0 }', 'vertical margin collapse'],
        height: 132,
        css: `.wrap { border:1px dashed #38bdf8; border-radius:7px; padding:0 10px; background:#131b2e; overflow:hidden; }
              p { background:#172554; border-left:3px solid #38bdf8; padding:3px 8px; }`,
        bodyHtml: `<div class="wrap">
          <p>First unstyled &lt;p&gt; (1em top &amp; bottom UA margin)</p>
          <p>Second adjacent &lt;p&gt; (collapsed 1em gap above)</p>
        </div>`,
      },
      {
        id: 'p-indent-and-justify',
        propDim: 'props',
        title: '02 · Editorial First-Line Indent (text-indent: 2em) & text-align: justify vs right',
        titleZh: '02 · 中文/出版物经典首行缩进两个字符 (text-indent: 2em) 与两端对齐段落',
        description:
          'Tests text-indent: 2em combined with justified multi-line paragraph distribution.',
        descriptionZh:
          '检验长篇叙事与公告最常用的 text-indent: 2em 首行缩进两格与 text-align: justify 两端对齐。',
        attrs: ['text-indent: 2em', 'text-align: justify'],
        height: 132,
        css: `p { margin:0; font-size:11.5px; line-height:1.55; }`,
        bodyHtml: `<div class="sp-grid-2">
          <div class="sp-card"><p style="text-indent:2em;text-align:justify;">First line indents cleanly by 2em while subsequent wrapped lines align flush against both left and right paragraph edges.</p></div>
          <div class="sp-card"><p style="text-align:right;color:#93c5fd;">Right-aligned lore attribution paragraph spanning two clean lines of prose.</p></div>
        </div>`,
      },
      {
        id: 'p-leading-and-ellipsis',
        propDim: 'size-box',
        title: '03 · Line-Height Rhythm (1.2 vs 1.75) & Single-Line Truncated Summary <p>',
        titleZh: '03 · 段落行距节奏对比 (1.2 紧凑 vs 1.75 舒适阅读) 与单行摘要省略号',
        description: 'Compares dense HUD tooltip paragraphs against airy documentation prose.',
        descriptionZh: '对比紧凑提示文本、宽松长文行高以及单行超出省略号截断三种 <p> 尺寸形态。',
        attrs: ['line-height: 1.2 | 1.75', 'text-overflow: ellipsis'],
        height: 136,
        css: `p { margin:0; }`,
        bodyHtml: `<div class="sp-grid-3">
          <div class="sp-card"><p style="line-height:1.18;font-size:11px;"><strong>lh 1.18:</strong> Dense multi-line combat log paragraph.</p></div>
          <div class="sp-card"><p style="line-height:1.75;font-size:11px;color:#7dd3fc;"><strong>lh 1.75:</strong> Airy readable lore copy.</p></div>
          <div class="sp-card"><p style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:#fde047;">Single-line truncated summary paragraph with ellipsis...</p><div class="sp-caption" style="margin-top:6px;">nowrap + ellipsis</div></div>
        </div>`,
      },
      {
        id: 'p-callout-surfaces',
        propDim: 'color-surface',
        title: '04 · Styled Admonition Paragraphs (Info Blue · Tip Emerald · Warning Amber)',
        titleZh: '04 · 语义化提示框段落 <p> (信息蓝 · 技巧绿 · 警告黄)',
        description:
          'Styles standalone <p> elements directly as documentation admonition callouts.',
        descriptionZh: '直接将单个 <p> 渲染为带左侧色条与半透底色的文档提示块。',
        attrs: ['border-left: 4px solid', 'semantic tints'],
        height: 122,
        css: `p { margin:0; padding:8px 10px; border-radius:6px; font-size:11px; }`,
        bodyHtml: `<div class="sp-grid-3">
          <p style="background:#172554;border-left:4px solid #38bdf8;color:#bae6fd;"><strong>Info:</strong> 2x DPR active.</p>
          <p style="background:#052e16;border-left:4px solid #22c55e;color:#bbf7d0;"><strong>Tip:</strong> Batch GPU draws.</p>
          <p style="background:#422006;border-left:4px solid #f59e0b;color:#fef08a;"><strong>Warn:</strong> 16ms budget.</p>
        </div>`,
      },
      {
        id: 'p-four-fonts',
        propDim: 'typography',
        title: '05 · Multi-Line Paragraph Rendering Across All 4 Loaded TTF Font Families',
        titleZh: '05 · <p> 四套真实字体多行段落折行与阅读灰度对比',
        description: 'Renders multi-line paragraphs in DejaVu Sans, Mono, Antonio, and OCR-A.',
        descriptionZh: '对比同一段双行文本在四套真实 TTF 字体下的折行断点与版面密度。',
        attrs: ['4 font families on <p>'],
        height: 132,
        css: `p { margin:0; padding:6px 8px; background:#131b2e; border:1px solid #28354f; border-radius:7px; }`,
        bodyHtml: `<div class="sp-grid-4">
          <p style="font-family:'DejaVu Sans',sans-serif;font-size:11px;">Sans multi-line prose wrap.</p>
          <p style="font-family:'DejaVu Sans Mono',monospace;font-size:10px;color:#7dd3fc;">Mono fixed width prose.</p>
          <p style="font-family:'Antonio',sans-serif;font-size:14px;color:#fde047;">ANTONIO POSTER COPY LINE.</p>
          <p style="font-family:'DejaVu Sans Mono',monospace;font-size:9.5px;color:#86efac;">OCR TERMINAL LOG TEXT.</p>
        </div>`,
      },
    ],
  },
  {
    id: 'tag-pre',
    dimension: 'html',
    badge: '<pre>',
    title:
      'Preformatted Block (<pre>) — Exact Space/Newline Preservation, tab-size, pre-wrap & ASCII Art',
    titleZh: '<pre> 预格式化文本块 — 空格换行严格保留、tab-size 制表位、pre-wrap 折行与终端面板',
    subtitle:
      '5 blocks dedicated specifically to <pre>: exact indentation/ASCII diagram preservation, tab-size: 2 vs 8, white-space: pre vs pre-wrap, dark/light code themes, and syntax-colored blocks.',
    subtitleZh:
      '5 组独立专页测试：专门检验 <pre> 对多空格缩进与 ASCII 架构图的精确保留、tab-size: 2 vs 8 制表符宽度、pre-wrap 防溢出折行及彩色语法高亮块！',
    section: 'html-headings-blocks',
    tags: ['pre', 'code'],
    defaultDisplay: 'block',
    attributes: [
      'white-space: pre (UA)',
      'white-space: pre-wrap',
      'tab-size: 2 | 8',
      'overflow: hidden',
    ],
    specimens: [
      {
        id: 'pre-whitespace-ascii-columns',
        propDim: 'props',
        title: '01 · Exact Space & Newline Preservation (Aligned ASCII Architecture Diagram)',
        titleZh: '01 · 连续空格与换行 100% 原样保留 (ASCII 渲染管线对齐图检验)',
        description:
          'Any whitespace collapse bug immediately misaligns the right vertical borders of an ASCII box!',
        descriptionZh:
          '严苛对齐检验：只要任一空格折叠或等宽字符推进有 1px 偏差，ASCII 方框右侧竖线就会立刻错位！',
        attrs: ['white-space: pre', 'monospace advance'],
        height: 136,
        css: `pre { margin:0; padding:8px 12px; background:#070b14; border:1px solid #38bdf8; border-radius:8px; font-family:'DejaVu Sans Mono',monospace; font-size:11px; line-height:1.35; color:#7dd3fc; }`,
        bodyHtml: `<pre>+---------------+     +---------------+     +---------------+
|  HTML Parser  | --&gt; | Stylo + Taffy | --&gt; | Vello Raster  |
+---------------+     +---------------+     +---------------+</pre>`,
      },
      {
        id: 'pre-tab-size-comparison',
        propDim: 'props',
        title: '02 · CSS tab-size: 2 vs tab-size: 8 on Literal \\t Indented Source Lines',
        titleZh: '02 · 制表符宽度控制对比：tab-size: 2 (紧凑缩进) vs tab-size: 8 (传统宽缩进)',
        description:
          'Feeds identical \\t tab characters into tab-size: 2 vs tab-size: 8 <pre> containers.',
        descriptionZh:
          '输入完全相同的 \\t 制表符缩进代码，对比 tab-size: 2 与 tab-size: 8 的水平缩进跨度。',
        attrs: ['tab-size: 2', 'tab-size: 8'],
        height: 134,
        css: `pre { margin:0; padding:7px 10px; background:#131b2e; border:1px solid #334155; border-radius:7px; font-family:'DejaVu Sans Mono',monospace; font-size:11px; }`,
        bodyHtml: `<div class="sp-grid-2">
          <pre style="tab-size:2;color:#86efac;">fn draw() {\n\tif ready {\n\t\tpaint();\n\t}\n}</pre>
          <pre style="tab-size:8;color:#fde047;">fn draw() {\n\tif ready {\n\t\tpaint();\n\t}\n}</pre>
        </div>`,
      },
      {
        id: 'pre-vs-prewrap-overflow',
        propDim: 'size-box',
        title:
          '03 · Default white-space: pre (Clips Long Line) vs white-space: pre-wrap (Wraps & Keeps Indent)',
        titleZh: '03 · 默认 pre (超长行裁切) vs pre-wrap (既保留前导空格缩进又在右边界自动折行)',
        description:
          'Compares overflow clipping in standard <pre> against wrapping <pre style="white-space:pre-wrap">.',
        descriptionZh:
          '对比默认不换行的 <pre> 与开启 pre-wrap 后既保留行首缩进又能安全折行的盒高度差异。',
        attrs: ['white-space: pre', 'white-space: pre-wrap'],
        height: 134,
        css: `pre { margin:0; padding:7px 9px; background:#131b2e; border:1px solid #3b82f6; border-radius:7px; font-family:'DejaVu Sans Mono',monospace; font-size:10.5px; overflow:hidden; }`,
        bodyHtml: `<div class="sp-grid-2">
          <pre>    pre: keeps indent and clips past the right edge without wrapping</pre>
          <pre style="white-space:pre-wrap;border-color:#22c55e;color:#86efac;">    pre-wrap: keeps 4-space indent AND wraps cleanly inside narrow card!</pre>
        </div>`,
      },
      {
        id: 'pre-theme-surfaces',
        propDim: 'color-surface',
        title: '04 · Midnight IDE Syntax Block vs High-Contrast Light Documentation <pre>',
        titleZh: '04 · 暗夜 IDE 彩色语法高亮块 vs 浅白技术文档代码框主题',
        description:
          'Tests inline syntax-colored <span> tokens inside dark and light <pre> surfaces.',
        descriptionZh:
          '测试 <pre> 内部嵌套彩色语法高亮 <span> 节点在深色与浅色主题下的零缝隙拼接。',
        attrs: ['syntax spans inside <pre>'],
        height: 132,
        css: `pre { margin:0; padding:8px 10px; border-radius:8px; font-family:'DejaVu Sans Mono',monospace; font-size:10.5px; line-height:1.45; }`,
        bodyHtml: `<div class="sp-grid-2">
          <pre style="background:#070b14;border:1px solid #334155;"><span style="color:#c084fc;">const</span> fps = <span style="color:#4ade80;">144</span>;\n<span style="color:#38bdf8;">renderFrame</span>(fps);</pre>
          <pre style="background:#f8fafc;border:1px solid #cbd5e1;color:#0f172a;"><span style="color:#7c3aed;font-weight:700;">const</span> dpr = <span style="color:#059669;">2.0</span>;\n<span style="color:#0284c7;">verifyPixels</span>(dpr);</pre>
        </div>`,
      },
      {
        id: 'pre-font-switching',
        propDim: 'typography',
        title: '05 · <pre> Font Override — DejaVu Sans Mono vs DejaVu Sans Mono Hex Dump',
        titleZh:
          '05 · <pre> 字体家族切换对比 (DejaVu Sans Mono 代码体 vs DejaVu Sans Mono 内存十六进制转储)',
        description:
          'Compares fixed-pitch memory hex dump tables across DejaVu Sans Mono and DejaVu Sans Mono.',
        descriptionZh: '在 <pre> 上切换两套不同风格的真实等宽 TTF 字体渲染十六进制内存转储表。',
        attrs: ['DejaVu Sans Mono', 'DejaVu Sans Mono'],
        height: 128,
        css: `pre { margin:0; padding:8px 10px; border-radius:7px; background:#090d16; border:1px solid #28354f; }`,
        bodyHtml: `<div class="sp-grid-2">
          <pre style="font-family:'DejaVu Sans Mono',monospace;font-size:11px;color:#7dd3fc;">0000: 89 50 4E 47 0D 0A\n0006: 1A 0A 00 00 00 0D</pre>
          <pre style="font-family:'DejaVu Sans Mono',monospace;font-size:10.5px;color:#86efac;border-color:#22c55e;">0000: 89 50 4E 47\n0004: 0D 0A 1A 0A</pre>
        </div>`,
      },
    ],
  },
  {
    id: 'tag-hr',
    dimension: 'html',
    badge: '<hr>',
    title:
      'Thematic Break (<hr>) — UA Inset Rule, Dashed/Dotted/Double, Gradient Glow & Flex Dividers',
    titleZh: '<hr> 主题分割线标签 — 原生凹槽线、虚线/双线、中心渐变发光条与横向文字夹心分割线',
    subtitle:
      '5 blocks dedicated specifically to <hr>: UA default inset border, solid/dashed/dotted/double rules, width & thickness scaling, gradient fade-out glow bars, and flex "OR" section dividers.',
    subtitleZh:
      '5 组独立专页测试：专门检验 <hr> 默认 1px inset 凹槽线、实线/虚线/点线/双线变换、短居中分割线、两端渐隐霓虹光条及 Flex 夹心分隔栏！',
    section: 'html-headings-blocks',
    tags: ['hr'],
    defaultDisplay: 'block',
    attributes: [
      'UA border-style: inset',
      'border-top',
      'height + background: linear-gradient',
      'flex: 1',
    ],
    specimens: [
      {
        id: 'hr-ua-default-vs-border-styles',
        propDim: 'props',
        title: '01 · UA Default <hr> vs Explicit Solid · Dashed · Dotted · Double Rules',
        titleZh:
          '01 · 原生默认 <hr> 与实线 (solid) · 虚线 (dashed) · 点线 (dotted) · 双线 (double) 对比',
        description: 'Compares unstyled UA <hr> against 4 border-top styles.',
        descriptionZh: '同屏对比未加样式的原生 <hr> 与四种常见边框线型的水平分割线绘制精度。',
        attrs: ['UA <hr>', 'dashed', 'dotted', 'double'],
        height: 142,
        bodyHtml: `<div class="sp-card" style="display:flex;flex-direction:column;gap:8px;">
          <hr style="margin:2px 0;">
          <hr style="margin:0;border:0;border-top:2px solid #38bdf8;">
          <hr style="margin:0;border:0;border-top:2px dashed #a855f7;">
          <hr style="margin:0;border:0;border-top:3px dotted #22c55e;">
          <hr style="margin:0;border:0;border-top:4px double #facc15;">
        </div>`,
      },
      {
        id: 'hr-width-and-alignment',
        propDim: 'size-box',
        title: '02 · Partial Width & Alignment (40% Left · 50% Centered auto · 8px Pill Bar)',
        titleZh: '02 · 分割线宽度与对齐几何 (40% 左起短线 · 50% 居中 · 8px 粗胶囊装饰条)',
        description:
          'Tests explicit width percentages, margin: 0 auto centering, and rounded pill thickness on <hr>.',
        descriptionZh:
          '检验 <hr> 设置百分比短宽、居中自动外边距以及加厚为 8px 圆角胶囊装饰块的表现。',
        attrs: ['width: 40%', 'margin: 0 auto', 'height: 8px; border-radius: 999px'],
        height: 132,
        bodyHtml: `<div class="sp-card" style="display:flex;flex-direction:column;gap:12px;padding:12px;">
          <hr style="margin:0;width:40%;border:0;height:3px;background:#38bdf8;">
          <hr style="margin:0 auto;width:55%;border:0;height:3px;background:#c084fc;">
          <hr style="margin:0 0 0 auto;width:30%;border:0;height:8px;border-radius:999px;background:#22c55e;">
        </div>`,
      },
      {
        id: 'hr-gradient-glow-surfaces',
        propDim: 'color-surface',
        title: '03 · Center-Glow Fading Gradient <hr> & Sci-Fi Hazard Divider <hr>',
        titleZh: '03 · 两端透明渐隐中心发光霓虹 <hr> 与斜纹警示分割带',
        description:
          'Modern UI pattern: border: 0; height: 2px; background: linear-gradient(90deg, transparent, #38bdf8, transparent).',
        descriptionZh:
          '现代高颜值 UI 经典分割线：去除边框，利用三段式线性渐变实现中心高亮、两端平滑消隐的光束线！',
        attrs: ['linear-gradient(90deg, transparent, #38bdf8, transparent)', 'box-shadow'],
        height: 126,
        bodyHtml: `<div class="sp-card" style="display:flex;flex-direction:column;gap:14px;padding:14px 12px;">
          <hr style="margin:0;border:0;height:2px;background:linear-gradient(90deg,transparent,#38bdf8,transparent);box-shadow:0 0 8px #38bdf8;">
          <hr style="margin:0;border:0;height:2px;background:linear-gradient(90deg,transparent,#f43f5e,#facc15,transparent);">
          <hr style="margin:0;border:0;height:6px;border-radius:3px;background:repeating-linear-gradient(-45deg,#eab308 0 8px,#1e293b 8px 16px);">
        </div>`,
      },
      {
        id: 'hr-vertical-flex-divider',
        propDim: 'size-box',
        title: '04 · Vertical Toolbar Separator (<hr> Inside Flex Row With align-self: stretch)',
        titleZh: '04 · 横向工具栏中的垂直分割竖线 (<hr> 设为 width: 1px + align-self: stretch)',
        description: 'Uses semantic <hr> vertically between horizontal toolbar items.',
        descriptionZh:
          '在横向 Flex 工具条中使用 width: 1px; height: auto; align-self: stretch 将 <hr> 变为垂直分隔线。',
        attrs: ['width: 1px', 'align-self: stretch'],
        height: 112,
        bodyHtml: `<div class="sp-card" style="display:flex;align-items:center;gap:12px;height:52px;">
          <span class="sp-pill">Scene</span>
          <hr style="margin:0;border:0;width:1.5px;align-self:stretch;background:#38bdf8;">
          <span class="sp-pill">Lighting</span>
          <hr style="margin:0;border:0;width:1.5px;align-self:stretch;background:#a855f7;">
          <span class="sp-pill">Physics</span>
        </div>`,
      },
      {
        id: 'hr-sandwich-section-label',
        propDim: 'composition',
        title:
          '05 · Practical Flanking Flex Divider (<hr flex:1> + Multi-Font Chapter Badge + <hr flex:1>)',
        titleZh: '05 · 实战左右夹心章节分隔条 (两侧自适应 <hr> + 中间 Antonio/OCR 章节徽章)',
        description: 'Flanks a centered chapter title with two flex: 1 <hr> elements.',
        descriptionZh:
          '登录页与游戏战报高频组件：左右两条 flex: 1 <hr> 自动平分剩余宽度，烘托中心标题。',
        attrs: ['hr { flex: 1 }'],
        height: 114,
        bodyHtml: `<div class="sp-card" style="display:flex;align-items:center;gap:10px;padding:14px 12px;">
          <hr style="flex:1;margin:0;border:0;height:1.5px;background:linear-gradient(90deg,transparent,#38bdf8);">
          <span style="font-family:'Antonio',sans-serif;font-size:15px;font-weight:700;letter-spacing:1.2px;color:#fde047;">CHAPTER IV · BOSS WAVE</span>
          <hr style="flex:1;margin:0;border:0;height:1.5px;background:linear-gradient(90deg,#38bdf8,transparent);">
        </div>`,
      },
    ],
  },
  makeHeadingPage(1, '2.00em', '0.67em', '一级主标题标签', '#38bdf8'),
  makeHeadingPage(2, '1.50em', '0.83em', '二级章节标题标签', '#a855f7'),
  makeHeadingPage(3, '1.17em', '1.00em', '三级小节标题标签', '#22c55e'),
  makeHeadingPage(4, '1.00em', '1.33em', '四级子标题标签', '#facc15'),
  makeHeadingPage(5, '0.83em', '1.67em', '五级辅助标题标签', '#fb7185'),
  makeHeadingPage(6, '0.67em', '2.33em', '六级微型眉题标签', '#93c5fd'),
  makeLandmarkPage('header', '页眉与面板顶栏标签', 'Header Banner', '#38bdf8'),
  makeLandmarkPage('nav', '导航菜单区块标签', 'Navigation Region', '#22c55e'),
  makeLandmarkPage('main', '主内容视口标签', 'Main Content Stage', '#6366f1'),
  makeLandmarkPage('section', '通用功能分区标签', 'Thematic Section', '#a855f7'),
  makeLandmarkPage('article', '独立内容卡片标签', 'Self-Contained Article', '#facc15'),
  makeLandmarkPage('aside', '侧边辅助信息栏标签', 'Complementary Aside', '#f472b6'),
  makeLandmarkPage('footer', '页脚与状态底栏标签', 'Footer Status Bar', '#34d399'),
];
