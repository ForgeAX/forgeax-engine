import type { AtlasPage } from './atlas-types.ts';
import { PAGES_HTML_CONTROLS } from './pages-html-controls.ts';

const rawAnchor = PAGES_HTML_CONTROLS[0] as AtlasPage;

function makeInlineTagPage(cfg: {
  readonly tag: string;
  readonly nameZh: string;
  readonly roleEn: string;
  readonly uaSummary: string;
  readonly uaSummaryZh: string;
  readonly accent: string;
  readonly extraAttr?: string;
}): AtlasPage {
  const t = cfg.tag;
  const openTag = cfg.extraAttr !== undefined ? `<${t} ${cfg.extraAttr}>` : `<${t}>`;
  return {
    id: `tag-${t}`,
    dimension: 'html',
    badge: `<${t}>`,
    title: `Inline ${cfg.roleEn} (<${t}>) — UA Default (${cfg.uaSummary}), Wrapping, Pills & 4 Fonts`,
    titleZh: `<${t}> ${cfg.nameZh} — 原生默认样式 (${cfg.uaSummaryZh})、跨行基线、胶囊徽章与四字体`,
    subtitle: `5 blocks dedicated specifically to <${t}>: unstyled UA inline rendering, multi-line wrapping continuity, inline-block pill box model, color/decoration themes, and 4 loaded font families.`,
    subtitleZh: `5 组独立专页测试（绝不把行内语义标签混成一锅！）：专门检验 <${t}> 的浏览器原生 UA 样式、多行折行装饰连续性、inline-block 胶囊盒、主题配色与四套真实字体切换！`,
    section: 'html-inline',
    tags: [t],
    defaultDisplay: 'inline',
    attributes: [
      `<${t}>`,
      cfg.uaSummary,
      'display: inline | inline-block',
      'line-height',
      'font-family',
    ],
    specimens: [
      {
        id: `${t}-ua-default-inline`,
        propDim: 'props',
        title: `01 · Unstyled UA Default ${openTag} Embedded Inside Reference 13px Sentence`,
        titleZh: `01 · 零样式干预原生 ${openTag} (${cfg.uaSummaryZh}) 与周围普通文本同基线对比`,
        description: `Zero custom CSS on <${t}> to verify native UA stylesheet (${cfg.uaSummary}) in Browser vs Blitz!`,
        descriptionZh: `不对 <${t}> 写任何自定义样式，纯粹检验双引擎 UA 默认样式表对 ${cfg.uaSummaryZh} 的还原一致性！`,
        attrs: [`UA <${t}>`, cfg.uaSummary],
        height: 116,
        bodyHtml: `<div class="sp-card" style="font-size:13px;padding:12px;">
          Baseline before — ${openTag}Native &lt;${t}&gt; Specimen</${t}> — baseline after.
        </div>`,
      },
      {
        id: `${t}-multiline-linewrap`,
        propDim: 'size-box',
        title: `02 · Inline Box Splitting Across Line Wrap (Background & Border Fragmentation)`,
        titleZh: `02 · 行内 <${t}> 跨行折断时的背景色带与边框分片绘制测试`,
        description: `Wraps a highlighted <${t}> across two lines to test inline line-box background & decoration continuity.`,
        descriptionZh: `让带背景与描边的行内 <${t}> 在句尾自然折断到下一行，检验行内分片盒（Inline Fragmentation）绘制！`,
        attrs: ['inline line-wrap fragmentation'],
        height: 126,
        bodyHtml: `<div class="sp-card" style="font-size:12px;line-height:1.8;">
          Prefix prose before ${openTag.replace('>', ` style="background:rgba(56,189,248,0.2);color:${cfg.accent};padding:2px 6px;border-radius:4px;">`)}this long inline &lt;${t}&gt; phrase wraps cleanly across the right edge onto line two</${t}> suffix text.
        </div>`,
      },
      {
        id: `${t}-pill-box-geometries`,
        propDim: 'size-box',
        title: `03 · Inline vs display: inline-block Padding, Height & Vertical-Align`,
        titleZh: `03 · 纯 inline 行高不撑开 vs display: inline-block 垂直内边距胶囊盒对比`,
        description: `Contrasts pure inline vertical padding against inline-block box geometry on <${t}>.`,
        descriptionZh: `对比默认 inline 与转为 inline-block 胶囊标签后的垂直盒高度与居中对齐。`,
        attrs: ['display: inline', 'display: inline-block', 'border-radius: 999px'],
        height: 118,
        bodyHtml: `<div class="sp-card sp-row" style="gap:14px;">
          ${openTag.replace('>', ` style="border:1px solid ${cfg.accent};padding:2px 8px;border-radius:4px;">`)}inline &lt;${t}&gt;</${t}>
          ${openTag.replace('>', ` style="display:inline-block;background:#172554;border:1px solid ${cfg.accent};color:${cfg.accent};padding:5px 12px;border-radius:999px;">`)}inline-block Pill</${t}>
        </div>`,
      },
      {
        id: `${t}-color-surface-themes`,
        propDim: 'color-surface',
        title: `04 · Semantic Surface Variants (Neon Tint · Solid Accent · Light High-Contrast)`,
        titleZh: `04 · <${t}> 三种主题配色表面 (暗底霓虹描边 · 高亮实心 · 浅白纸面主题)`,
        description: `Styles <${t}> across dark translucent, solid badge, and light-theme tokens.`,
        descriptionZh: `同屏验证三种设计系统配色方案在 <${t}> 上的文字与装饰线对比度。`,
        attrs: ['dark tint', 'solid badge', 'light surface'],
        height: 118,
        bodyHtml: `<div class="sp-grid-3" style="text-align:center;">
          <div class="sp-card">${openTag.replace('>', ` style="color:${cfg.accent};">`)}Neon &lt;${t}&gt;</${t}></div>
          <div class="sp-card">${openTag.replace('>', ` style="background:${cfg.accent};color:#090d16;padding:2px 9px;border-radius:5px;font-weight:700;">`)}Solid &lt;${t}&gt;</${t}></div>
          <div class="sp-card" style="background:#f8fafc;color:#0f172a;border-color:#cbd5e1;">${openTag}Light &lt;${t}&gt;</${t}></div>
        </div>`,
      },
      {
        id: `${t}-four-fonts`,
        propDim: 'typography',
        title: `05 · <${t}> Rendered Across All 4 Loaded TTF Font Families (Sans · Mono · Antonio · OCR-A)`,
        titleZh: `05 · <${t}> 在四套真实字体家族下的字形、粗斜体合成与装饰线位置对比`,
        description: `Compares how <${t}>'s native semantics interact with all 4 registered TTF font faces.`,
        descriptionZh: `重点检验 <${t}> 的默认语义样式（如粗体/斜体/下划线/删除线/上下标）在四套真实字体下的字形表现！`,
        attrs: ['DejaVu Sans', 'DejaVu Mono', 'Antonio', 'DejaVu Sans Mono'],
        height: 122,
        bodyHtml: `<div class="sp-grid-4" style="text-align:center;">
          <div class="sp-card" style="font-family:'DejaVu Sans',sans-serif;">${openTag}Sans</${t}></div>
          <div class="sp-card" style="font-family:'DejaVu Sans Mono',monospace;color:#7dd3fc;">${openTag}MONO</${t}></div>
          <div class="sp-card" style="font-family:'Antonio',sans-serif;font-size:16px;color:#fde047;">${openTag}ANTONIO</${t}></div>
          <div class="sp-card" style="font-family:'DejaVu Sans Mono',monospace;font-size:11px;color:#86efac;">${openTag}OCR_A</${t}></div>
        </div>`,
      },
    ],
  };
}

export const SPEC_HTML_INLINE: readonly AtlasPage[] = [
  {
    ...rawAnchor,
    section: 'html-inline',
    defaultDisplay: 'inline',
  },
  makeInlineTagPage({
    tag: 'span',
    nameZh: '通用行内容器标签',
    roleEn: 'Generic Phrasing Span',
    uaSummary: 'neutral inline',
    uaSummaryZh: '无默认附加样式的纯行内盒',
    accent: '#38bdf8',
  }),
  makeInlineTagPage({
    tag: 'strong',
    nameZh: '重要语义加粗标签',
    roleEn: 'Strong Importance',
    uaSummary: 'font-weight: bold',
    uaSummaryZh: '原生默认 font-weight: bold 加粗',
    accent: '#facc15',
  }),
  makeInlineTagPage({
    tag: 'b',
    nameZh: '关键字视觉加粗标签',
    roleEn: 'Bring Attention Bold',
    uaSummary: 'font-weight: bold',
    uaSummaryZh: '原生默认 font-weight: bold 粗体',
    accent: '#60a5fa',
  }),
  makeInlineTagPage({
    tag: 'em',
    nameZh: '语调重音斜体标签',
    roleEn: 'Stress Emphasis',
    uaSummary: 'font-style: italic',
    uaSummaryZh: '原生默认 font-style: italic 斜体',
    accent: '#f472b6',
  }),
  makeInlineTagPage({
    tag: 'i',
    nameZh: '术语/外文斜体标签',
    roleEn: 'Idiomatic Italic',
    uaSummary: 'font-style: italic',
    uaSummaryZh: '原生默认 font-style: italic 斜体',
    accent: '#c084fc',
  }),
  makeInlineTagPage({
    tag: 'u',
    nameZh: '非文本注解下划线标签',
    roleEn: 'Unarticulated Underline',
    uaSummary: 'text-decoration: underline',
    uaSummaryZh: '原生默认 text-decoration: underline 下划线',
    accent: '#38bdf8',
  }),
  makeInlineTagPage({
    tag: 's',
    nameZh: '失效信息删除线标签 (原价划线)',
    roleEn: 'Strikethrough Price',
    uaSummary: 'text-decoration: line-through',
    uaSummaryZh: '原生默认 line-through 中部删除线',
    accent: '#fb7185',
  }),
  makeInlineTagPage({
    tag: 'del',
    nameZh: '文档删除修订标签',
    roleEn: 'Deleted Diff Text',
    uaSummary: 'text-decoration: line-through',
    uaSummaryZh: '原生默认删除线 (常用于 Diff 红底删行)',
    accent: '#f43f5e',
    extraAttr: 'datetime="2026-12-09"',
  }),
  makeInlineTagPage({
    tag: 'ins',
    nameZh: '文档新增修订标签',
    roleEn: 'Inserted Diff Text',
    uaSummary: 'text-decoration: underline',
    uaSummaryZh: '原生默认下划线 (常用于 Diff 绿底新增)',
    accent: '#4ade80',
    extraAttr: 'datetime="2026-12-09"',
  }),
  makeInlineTagPage({
    tag: 'mark',
    nameZh: '搜索命中高亮荧光笔标签',
    roleEn: 'Highlighted Mark',
    uaSummary: 'background: Mark (yellow); color: black',
    uaSummaryZh: '原生默认亮黄荧光笔底色与黑字',
    accent: '#fde047',
  }),
  makeInlineTagPage({
    tag: 'small',
    nameZh: '附属细则小号文本标签',
    roleEn: 'Side Comment Small',
    uaSummary: 'font-size: smaller (~0.83em)',
    uaSummaryZh: '原生默认 smaller 缩小一级字号',
    accent: '#94a3b8',
  }),
  makeInlineTagPage({
    tag: 'sub',
    nameZh: '化学式/数学下标标签',
    roleEn: 'Subscript (H2O)',
    uaSummary: 'vertical-align: sub; font-size: smaller',
    uaSummaryZh: '原生默认基线下沉 sub + 缩小字号',
    accent: '#38bdf8',
  }),
  makeInlineTagPage({
    tag: 'sup',
    nameZh: '幂指数/角注上标标签',
    roleEn: 'Superscript (x²)',
    uaSummary: 'vertical-align: super; font-size: smaller',
    uaSummaryZh: '原生默认基线上浮 super + 缩小字号',
    accent: '#a855f7',
  }),
  makeInlineTagPage({
    tag: 'abbr',
    nameZh: '缩略语点状下划线标签',
    roleEn: 'Abbreviation',
    uaSummary: 'text-decoration: underline dotted [title]',
    uaSummaryZh: '带 title 时原生默认点状下划线 underline dotted',
    accent: '#22d3ee',
    extraAttr: 'title="Render Hardware Interface"',
  }),
  makeInlineTagPage({
    tag: 'code',
    nameZh: '行内代码片段标签',
    roleEn: 'Inline Code Token',
    uaSummary: 'font-family: monospace',
    uaSummaryZh: '原生默认 monospace 等宽代码字体',
    accent: '#7dd3fc',
  }),
  makeInlineTagPage({
    tag: 'kbd',
    nameZh: '键盘快捷键按键帽标签',
    roleEn: 'Keyboard Keycap',
    uaSummary: 'font-family: monospace + keycap bevel',
    uaSummaryZh: '原生默认 monospace 等宽字体 (常作 3D 键帽)',
    accent: '#86efac',
  }),
  {
    id: 'tag-br',
    dimension: 'html',
    badge: '<br>',
    title: 'Forced Line Break (<br>) — Single vs Consecutive Double <br><br>, Alignment & Clear',
    titleZh: '<br> 强制换行标签 — 单次换行、连续双 <br><br> 空行撑高、右/居中对齐折行与 Flex 行为',
    subtitle:
      '5 blocks dedicated specifically to <br>: forced mid-sentence break, consecutive <br><br> blank line height preservation, centered/right-aligned verse lines, clear after float, and multi-font leading.',
    subtitleZh:
      '5 组独立专页测试：严苛检验单 <br> 强制断行、连续两个 <br><br> 必须撑出一整行空白高度（高频排版引擎易错点！）、居中/右对齐多行折断与四套字体行高！',
    section: 'html-inline',
    tags: ['br'],
    defaultDisplay: 'inline',
    attributes: ['<br>', '<br><br> empty line height', 'text-align: center|right', 'line-height'],
    specimens: [
      {
        id: 'br-single-vs-double-blank-line',
        propDim: 'props',
        title: '01 · Single <br> Break vs Consecutive <br><br> Blank Line Height Preservation',
        titleZh: '01 · 单次 <br> 换行 vs 连续双 <br><br> 产生完整空行高度引擎一致性探针',
        description:
          'Crucial text-shaper test: <br><br> MUST reserve a full blank line-height gap between Line 1 and Line 3!',
        descriptionZh:
          '排版引擎高频 Bug 探针：连续写两个 <br><br> 时，第一行与第三行之间必须撑出一整行 line-height 空行，绝不能被折叠吞掉！',
        attrs: ['A<br>B', 'A<br><br>C'],
        height: 136,
        bodyHtml: `<div class="sp-grid-2">
          <div class="sp-card">Line 1<br>Line 2 (Single &lt;br&gt;)<br>Line 3</div>
          <div class="sp-card" style="border-color:#38bdf8;">Line 1<br><br>Line 3 (Double &lt;br&gt;&lt;br&gt; gap!)</div>
        </div>`,
      },
      {
        id: 'br-text-align-modes',
        propDim: 'size-box',
        title: '02 · <br> Inside Left · Centered · Right-Aligned Containers',
        titleZh: '02 · <br> 在左对齐、水平居中与右对齐容器内的逐行独立对齐',
        description:
          'Verifies each <br>-delimited line segment aligns independently within its parent block.',
        descriptionZh: '验证被 <br> 切分的每一行短文本在居中与右对齐容器内独立计算水平偏移。',
        attrs: ['text-align: left | center | right'],
        height: 132,
        bodyHtml: `<div class="sp-grid-3">
          <div class="sp-card" style="text-align:left;">Short<br>Medium Line<br>Left Base</div>
          <div class="sp-card" style="text-align:center;color:#7dd3fc;">Short<br>Medium Line<br>Centered</div>
          <div class="sp-card" style="text-align:right;color:#86efac;">Short<br>Medium Line<br>Right Edge</div>
        </div>`,
      },
      {
        id: 'br-display-none-toggle',
        propDim: 'states',
        title: '03 · Responsive Break Suppression — Default <br> vs br { display: none }',
        titleZh: '03 · 响应式隐藏换行技巧：默认 <br> 折行 vs br { display: none } 恢复单行拼接',
        description:
          'Web developers frequently toggle br { display: none } across breakpoints — verifies clean suppression.',
        descriptionZh:
          '实战高频 CSS 技巧：对 <br> 设置 display: none 后，前后文本应无缝合并回同一行！',
        attrs: ['br { display: none }'],
        height: 120,
        bodyHtml: `<div class="sp-grid-2">
          <div class="sp-card">Part Alpha<br>Part Beta (Active &lt;br&gt;)</div>
          <div class="sp-card" style="color:#fde047;">Part Alpha <br style="display:none;">Part Beta (br display:none)</div>
        </div>`,
      },
      {
        id: 'br-inline-background-split',
        propDim: 'color-surface',
        title:
          '04 · <br> Inside Colored Inline Pill Span (Two Separate Highlighted Line Fragments)',
        titleZh: '04 · 带背景色的行内 <span> 内部嵌入 <br> 时的双行背景块切分',
        description: 'Embeds <br> inside an inline <span> with background and padding.',
        descriptionZh: '在带彩色底色的 inline <span> 中间插入 <br>，检验上下两段行内背景盒的切分。',
        attrs: ['<span>A<br>B</span>'],
        height: 122,
        bodyHtml: `<div class="sp-card" style="line-height:2.1;">
          <span style="background:#1d4ed8;color:#fff;padding:2px 8px;border-radius:4px;font-weight:700;">First fragment before &lt;br&gt;<br>Second fragment after &lt;br&gt;</span>
        </div>`,
      },
      {
        id: 'br-four-fonts-leading',
        propDim: 'typography',
        title: '05 · <br> Vertical Step Distance Across 4 Loaded Font Families & Line-Heights',
        titleZh: '05 · 四套真实字体下 <br> 换行的行距步进对比',
        description:
          'Checks line advance height on <br> across DejaVu Sans, Mono, Antonio, and OCR-A.',
        descriptionZh: '对比四套真实 TTF 字体通过 <br> 断行时的垂直基线步进距离。',
        attrs: ['4 font families + <br>'],
        height: 128,
        bodyHtml: `<div class="sp-grid-4">
          <div class="sp-card" style="font-family:'DejaVu Sans',sans-serif;">Sans L1<br>Sans L2</div>
          <div class="sp-card" style="font-family:'DejaVu Sans Mono',monospace;color:#7dd3fc;">MONO_1<br>MONO_2</div>
          <div class="sp-card" style="font-family:'Antonio',sans-serif;font-size:15px;color:#fde047;">ANTONIO 1<br>ANTONIO 2</div>
          <div class="sp-card" style="font-family:'DejaVu Sans Mono',monospace;font-size:10.5px;color:#86efac;">OCR_01<br>OCR_02</div>
        </div>`,
      },
    ],
  },
  {
    id: 'tag-wbr',
    dimension: 'html',
    badge: '<wbr>',
    title: 'Word Break Opportunity (<wbr>) — Zero Width When Wide vs Exact Break Point When Narrow',
    titleZh: '<wbr> 可选断词机会点标签 — 宽容器零宽度隐形 vs 窄容器在指定斜杠/驼峰处精准折行',
    subtitle:
      '5 blocks dedicated specifically to <wbr>: wide container invisibility (zero gap!), narrow container break at <wbr> vs ugly overflow without <wbr>, camelCase API wrapping, URL path wrapping, and 4 fonts.',
    subtitleZh:
      '5 组独立专页测试：严苛验证容器够宽时 <wbr> 零像素无痕，容器变窄时精准在 <wbr> 位置优雅折行（对比无 <wbr> 溢出破框），完美覆盖 URL 路径与超长驼峰标识符！',
    section: 'html-inline',
    tags: ['wbr'],
    defaultDisplay: 'inline',
    attributes: ['<wbr>', 'zero width when wide', 'soft break opportunity'],
    specimens: [
      {
        id: 'wbr-wide-zero-gap-proof',
        propDim: 'props',
        title:
          '01 · Wide Container Zero-Width Proof — Interleaved <wbr> Adds Zero Pixel Kerning Gap',
        titleZh: '01 · 宽容器零宽度证明 — 单词中间穿插多个 <wbr> 在不折行时绝不产生任何字符缝隙',
        description:
          'Compares "FORGEAXENGINE" plain against "FORGE<wbr>AX<wbr>ENGINE" in a wide container.',
        descriptionZh:
          '上下两行对比纯字符串与插入了 3 个 <wbr> 的同一字符串，验证不折行时两行总宽度 100% 像素级重合！',
        attrs: ['zero advance width'],
        height: 124,
        bodyHtml: `<div class="sp-card" style="font-family:'DejaVu Sans Mono',monospace;font-size:13px;">
          <div>FORGEAX_BLITZ_WASM_ORACLE (Plain reference)</div>
          <div style="color:#7dd3fc;">FORGEAX_<wbr>BLITZ_<wbr>WASM_<wbr>ORACLE (With 3 &lt;wbr&gt; tags)</div>
        </div>`,
      },
      {
        id: 'wbr-narrow-break-vs-overflow',
        propDim: 'size-box',
        title: '02 · Narrow 155px Card — Overflowing Unbroken Token vs Clean Wrap at <wbr> Points',
        titleZh: '02 · 155px 窄卡片对比：无 <wbr> 撑破溢出 vs 插入 <wbr> 在指定边界优雅折行',
        description:
          'Places identical 36-char identifiers into 155px boxes with and without <wbr> break opportunities.',
        descriptionZh:
          '核心作用直观展示：左侧无 <wbr> 超长标识符直接溢出右边框，右侧仅在模块连接处插入 <wbr> 即完美折成三行！',
        attrs: ['width: 155px', 'selective break points'],
        height: 136,
        css: `.nbox { width:165px; padding:7px 9px; border-radius:7px; border:1.5px solid #38bdf8; background:#131b2e; font-family:'DejaVu Sans Mono',monospace; font-size:10.5px; overflow:hidden; }`,
        bodyHtml: `<div class="sp-row" style="gap:18px;align-items:start;">
          <div><div class="nbox" style="border-color:#f43f5e;">createBlitzWasmPixelOracleRunner</div><div class="sp-caption">No &lt;wbr&gt; (Clips!)</div></div>
          <div><div class="nbox" style="border-color:#22c55e;color:#86efac;">create<wbr>BlitzWasm<wbr>PixelOracle<wbr>Runner</div><div class="sp-caption">With &lt;wbr&gt; (Clean wrap!)</div></div>
        </div>`,
      },
      {
        id: 'wbr-url-slash-breadcrumbs',
        propDim: 'composition',
        title: '03 · Deep Asset Path Wrapping After "/" Slashes Using /<wbr> Pattern',
        titleZh: '03 · 深层文件路径在每个 "/" 斜杠后插入 <wbr> 实现语义化断行',
        description:
          'MDN recommended pattern: placing <wbr> after slashes so URLs break cleanly at directory boundaries.',
        descriptionZh:
          'MDN 官方推荐最佳实践：在路径斜杠后加 <wbr>，确保换行只发生在目录层级处而非劈开文件名。',
        attrs: ['/<wbr> path wrapping'],
        height: 128,
        bodyHtml: `<div class="sp-grid-2">
          <div class="sp-card" style="font-size:11px;color:#93c5fd;">
            https://blitz-bench.local/<wbr>packages/<wbr>engine-ui-blitz/<wbr>pkg/<wbr>ui_blitz_bg.wasm
          </div>
          <div class="sp-card" style="font-size:11px;color:#fde047;">
            registry::render_graph::<wbr>passes::<wbr>post_process::<wbr>tonemap_aces
          </div>
        </div>`,
      },
      {
        id: 'wbr-vs-nowrap-override',
        propDim: 'states',
        title:
          '04 · Interaction With white-space: nowrap (<wbr> Suppressed) vs white-space: normal',
        titleZh: '04 · 状态交互：white-space: nowrap 禁止 <wbr> 折行 vs normal 允许 <wbr> 折行',
        description:
          'Per HTML/CSS Text spec, white-space: nowrap suppresses <wbr> break opportunities.',
        descriptionZh:
          '检验 CSS Text 规范细节：当父元素设置 white-space: nowrap 时，<wbr> 的断行机会被抑制。',
        attrs: ['white-space: nowrap + <wbr>', 'white-space: normal + <wbr>'],
        height: 128,
        bodyHtml: `<div class="sp-grid-2">
          <div class="sp-card" style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">
            nowrap_suppresses_<wbr>every_<wbr>wbr_break_opportunity_cleanly
          </div>
          <div class="sp-card" style="white-space:normal;border-color:#38bdf8;">
            normal_activates_<wbr>every_<wbr>wbr_break_opportunity_cleanly
          </div>
        </div>`,
      },
      {
        id: 'wbr-four-fonts',
        propDim: 'typography',
        title: '05 · <wbr> CamelCase Identifier Wrapping Across All 4 Loaded TTF Fonts',
        titleZh: '05 · 四套真实字体下的 <wbr> 驼峰标识符折行度量对比',
        description:
          'Tests <wbr> break calculation across variable-width and fixed-width TTF families.',
        descriptionZh:
          '对比比例字体、窄体 Antonio 与两套等宽字体在窄卡片中触发 <wbr> 折行时的行宽计算。',
        attrs: ['4 font families + <wbr>'],
        height: 132,
        bodyHtml: `<div class="sp-grid-4">
          <div class="sp-card" style="font-family:'DejaVu Sans',sans-serif;font-size:11px;">Forge<wbr>Engine<wbr>Core</div>
          <div class="sp-card" style="font-family:'DejaVu Sans Mono',monospace;font-size:10.5px;color:#7dd3fc;">Forge<wbr>Engine<wbr>Core</div>
          <div class="sp-card" style="font-family:'Antonio',sans-serif;font-size:15px;color:#fde047;">FORGE<wbr>ENGINE<wbr>CORE</div>
          <div class="sp-card" style="font-family:'DejaVu Sans Mono',monospace;font-size:10px;color:#86efac;">FORGE_<wbr>ENGINE_<wbr>CORE</div>
        </div>`,
      },
    ],
  },
];
