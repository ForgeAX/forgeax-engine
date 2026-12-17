import type { AtlasPage } from './atlas-types.ts';

export const SPEC_HTML_LISTS: readonly AtlasPage[] = [
  {
    id: 'tag-ul',
    dimension: 'html',
    badge: '<ul>',
    title: 'Unordered List (<ul>) — Marker Types, list-style-position, Nested Depth, Pills & Fonts',
    titleZh: '<ul> 无序列表标签 — 圆点/空心圆/方块标记、inside/outside 缩进、三级嵌套与四字体',
    subtitle:
      '5 blocks dedicated specifically to <ul>: disc/circle/square/none markers, list-style-position inside vs outside, 3-level nested automatic marker cycling, pill nav resets, and 4 fonts.',
    subtitleZh:
      '5 组独立专页测试：逐项对比 disc/circle/square/none 列表符号、outside 与 inside 折行缩进、三级嵌套自动变符号、横向胶囊导航栏重置与四套字体！',
    section: 'html-lists-disclosure',
    tags: ['ul', 'li'],
    defaultDisplay: 'block',
    attributes: [
      'list-style-type: disc|circle|square|none',
      'list-style-position: inside|outside',
      'padding-inline-start',
    ],
    specimens: [
      {
        id: 'ul-marker-types',
        propDim: 'props',
        title: '01 · All 4 Standard Unordered Marker Types (disc · circle · square · none)',
        titleZh:
          '01 · 四种无序列表符号类型对比 (实心圆 disc · 空心圆 circle · 实心方块 square · 无 none)',
        description:
          'Compares UA marker glyphs and horizontal marker-to-text gap across all 4 types.',
        descriptionZh:
          '同屏对比实心圆点、空心圆环、实心小方块与去除符号四种 list-style-type 绘制效果。',
        attrs: ['disc', 'circle', 'square', 'none'],
        height: 136,
        css: `ul { margin:0; padding-left:18px; background:#131b2e; border:1px solid #28354f; border-radius:7px; padding-top:6px; padding-bottom:6px; font-size:11px; }`,
        bodyHtml: `<div class="sp-grid-4">
          <ul style="list-style-type:disc;"><li>disc A</li><li>disc B</li></ul>
          <ul style="list-style-type:circle;color:#7dd3fc;"><li>circle A</li><li>circle B</li></ul>
          <ul style="list-style-type:square;color:#86efac;"><li>square A</li><li>square B</li></ul>
          <ul style="list-style-type:none;padding-left:8px;color:#fde047;"><li>none A</li><li>none B</li></ul>
        </div>`,
      },
      {
        id: 'ul-position-outside-vs-inside',
        propDim: 'size-box',
        title: '02 · list-style-position: outside (Hanging Indent) vs inside (Inline Wrapped)',
        titleZh: '02 · 符号定位模型：outside 悬挂缩进 vs inside 嵌入正文第二行顶格折行',
        description:
          'Wraps 2-line items to expose hanging bullet alignment under outside vs inline bullet under inside.',
        descriptionZh:
          '使用跨两行的列表文字，直观揭示 outside 第二行对齐正文首字，而 inside 第二行回退到圆点正下方！',
        attrs: ['list-style-position: outside', 'list-style-position: inside'],
        height: 136,
        css: `ul { margin:0; padding:6px 10px 6px 20px; background:#131b2e; border:1px solid #38bdf8; border-radius:7px; font-size:11px; }`,
        bodyHtml: `<div class="sp-grid-2">
          <ul style="list-style-position:outside;"><li><strong>outside:</strong> Second wrapped line aligns cleanly with text start.</li></ul>
          <ul style="list-style-position:inside;padding-left:10px;border-color:#a855f7;"><li><strong>inside:</strong> Second wrapped line flows underneath the bullet!</li></ul>
        </div>`,
      },
      {
        id: 'ul-nested-depth-cycling',
        propDim: 'states',
        title:
          '03 · 3-Level Nested <ul> Hierarchy Automatic Marker Cycling (disc -> circle -> square)',
        titleZh: '03 · 三级嵌套 <ul> 原生自动切换符号规律 (一级实心圆 -> 二级空心圆 -> 三级方块)',
        description:
          'Tests UA stylesheet depth selector ul ul / ul ul ul automatic bullet shape progression.',
        descriptionZh:
          '不写任何 list-style CSS，纯粹检验引擎 UA 样式表对三级嵌套 <ul> 自动切换圆点/空心圆/方块的规范还原！',
        attrs: ['ul > li > ul > li > ul'],
        height: 144,
        css: `ul { margin:2px 0; padding-left:18px; font-size:11px; }`,
        bodyHtml: `<div class="sp-card">
          <ul>
            <li>Level 1 Engine Core (UA disc)
              <ul>
                <li style="color:#7dd3fc;">Level 2 UI Blitz Subsystem (UA circle)
                  <ul><li style="color:#86efac;">Level 3 Vello Raster Pass (UA square)</li></ul>
                </li>
              </ul>
            </li>
          </ul>
        </div>`,
      },
      {
        id: 'ul-flex-pill-bar-surface',
        propDim: 'color-surface',
        title: '04 · Reset Horizontal Flex Tab Bar & Card Grid Built From <ul>',
        titleZh: '04 · 去除圆点后的横向 Flex 胶囊标签栏与网格徽章列表',
        description: 'Tests list-style: none; padding: 0; display: flex on <ul> navigation lists.',
        descriptionZh:
          '90% 现代 Web 导航栏的基础写法：重置 <ul> 内外边距与圆点后作为横向 Flex 胶囊菜单。',
        attrs: ['list-style: none', 'display: flex; gap: 8px'],
        height: 116,
        css: `.nav-ul { list-style:none; margin:0; padding:6px; display:flex; gap:8px; background:#131b2e; border:1px solid #334155; border-radius:999px; }
              .nav-ul li { padding:5px 12px; border-radius:999px; font-weight:700; font-size:11px; }`,
        bodyHtml: `<ul class="nav-ul">
          <li style="background:#2563eb;color:#fff;">Inventory</li>
          <li style="color:#93c5fd;">Talents</li>
          <li style="color:#cbd5e1;">Crafting</li>
          <li style="margin-left:auto;background:#052e16;color:#86efac;">Online</li>
        </ul>`,
      },
      {
        id: 'ul-four-fonts',
        propDim: 'typography',
        title: '05 · Bullet Marker Scaling & Vertical Centering Across 4 Font Families',
        titleZh: '05 · 列表圆点随四套字体与字号变化的缩放与基线对齐对比',
        description:
          'Checks bullet size and vertical offset when <ul> uses Sans, Mono, 17px Antonio, and OCR-A.',
        descriptionZh:
          '检验当列表切换四套不同 TTF 字体与字号时，左侧原生圆点符号的大小与高度是否同步跟随！',
        attrs: ['marker font scaling'],
        height: 132,
        css: `ul { margin:0; padding:6px 8px 6px 20px; background:#131b2e; border:1px solid #28354f; border-radius:7px; }`,
        bodyHtml: `<div class="sp-grid-4">
          <ul style="font-family:'DejaVu Sans',sans-serif;font-weight:700;"><li>Sans</li><li>Bold</li></ul>
          <ul style="font-family:'DejaVu Sans Mono',monospace;font-size:11px;color:#7dd3fc;"><li>MONO_1</li><li>MONO_2</li></ul>
          <ul style="font-family:'Antonio',sans-serif;font-size:16px;color:#fde047;"><li>ANTONIO</li><li>DISPLAY</li></ul>
          <ul style="font-family:'DejaVu Sans Mono',monospace;font-size:10.5px;color:#86efac;"><li>OCR_A</li><li>NODE</li></ul>
        </div>`,
      },
    ],
  },
  {
    id: 'tag-ol',
    dimension: 'html',
    badge: '<ol>',
    title:
      'Ordered List (<ol>) — start, reversed, Numbering Systems (decimal/alpha/roman) & Counters',
    titleZh: '<ol> 有序列表标签 — start 起始值、reversed 倒序计数、罗马/字母编号与排行榜实战',
    subtitle:
      '5 blocks dedicated specifically to <ol>: start="10", reversed countdown, decimal-leading-zero / upper-roman / lower-alpha, CSS counter() custom badges, and 4-font rankings.',
    subtitleZh:
      '5 组独立专页测试：专门检验 <ol> 的 start="10" 自定义起点、reversed 倒序递减、前导零/罗马数字/字母编号体系、自定义计数器胶囊及四字体榜单！',
    section: 'html-lists-disclosure',
    tags: ['ol', 'li'],
    defaultDisplay: 'block',
    attributes: [
      'start',
      'reversed',
      'type="1|A|a|I|i"',
      'list-style-type: decimal-leading-zero|upper-roman',
    ],
    specimens: [
      {
        id: 'ol-start-and-reversed',
        propDim: 'props',
        title: '01 · Default 1..3 · Explicit start="10" · Countdown <ol reversed start="5">',
        titleZh: '01 · 默认 1..3 递增 · start="10" 指定起始值 · reversed 倒计时递减编号',
        description:
          'Tests HTML <ol start="10"> offset numbering and <ol reversed> decrementing ordinal counters!',
        descriptionZh:
          '检验引擎对 HTML 原生有序列表计数器属性 start="10"（10, 11, 12）与 reversed（5, 4, 3）的精确实现！',
        attrs: ['<ol>', 'start="10"', 'reversed start="5"'],
        height: 140,
        css: `ol { margin:0; padding:6px 8px 6px 26px; background:#131b2e; border:1px solid #38bdf8; border-radius:7px; font-size:11px; }`,
        bodyHtml: `<div class="sp-grid-3">
          <ol><li>Step One</li><li>Step Two</li><li>Step Three</li></ol>
          <ol start="10" style="border-color:#a855f7;color:#e9d5ff;"><li>Offset 10</li><li>Offset 11</li><li>Offset 12</li></ol>
          <ol reversed start="5" style="border-color:#22c55e;color:#86efac;"><li>T-Minus 5</li><li>T-Minus 4</li><li>T-Minus 3</li></ol>
        </div>`,
      },
      {
        id: 'ol-numbering-types',
        propDim: 'props',
        title:
          '02 · Numbering Systems — decimal-leading-zero (01.) · upper-roman (I.) · upper-alpha (A.) · lower-roman (i.)',
        titleZh:
          '02 · 四大编号进制体系 (前导零 01. · 大写罗马 I/II · 大写字母 A/B · 小写罗马 i/ii)',
        description:
          'Compares 4 CSS/HTML ordinal counter styles across identical 3-item ordered lists.',
        descriptionZh:
          '同屏对比前导零十进制（01. 02.）、大写罗马数字（I. II.）、大写字母（A. B.）与小写罗马编号。',
        attrs: ['decimal-leading-zero', 'upper-roman', 'upper-alpha', 'lower-roman'],
        height: 142,
        css: `ol { margin:0; padding:6px 8px 6px 28px; background:#131b2e; border:1px solid #28354f; border-radius:7px; font-size:11px; }`,
        bodyHtml: `<div class="sp-grid-4">
          <ol style="list-style-type:decimal-leading-zero;color:#7dd3fc;"><li>Boot</li><li>Link</li><li>Draw</li></ol>
          <ol style="list-style-type:upper-roman;color:#fde047;"><li>Act 1</li><li>Act 2</li><li>Act 3</li></ol>
          <ol style="list-style-type:upper-alpha;color:#86efac;"><li>Tier A</li><li>Tier B</li><li>Tier C</li></ol>
          <ol style="list-style-type:lower-roman;color:#f472b6;"><li>Sub i</li><li>Sub ii</li><li>Sub iii</li></ol>
        </div>`,
      },
      {
        id: 'ol-gutter-sizing',
        propDim: 'size-box',
        title:
          '03 · 3-Digit Ordinal Gutter Alignment (start="98" -> 98. / 99. / 100. Decimal Dot Alignment)',
        titleZh: '03 · 跨位数编号小数点右对齐检验 (start="98" 从两位数跨越到三位数 100.)',
        description:
          'Checks whether 98., 99., and 100. align their trailing dots cleanly inside padding-left: 34px.',
        descriptionZh:
          '边界排版测试：当编号从 99. 跨越到三位数 100. 时，检验左侧序号槽是否按小数点右对齐且不裁切百位数！',
        attrs: ['start="98"', 'padding-left: 34px'],
        height: 132,
        css: `ol { margin:0; padding:6px 12px 6px 36px; background:#131b2e; border:1px solid #38bdf8; border-radius:7px; font-size:11.5px; }`,
        bodyHtml: `<ol start="98">
          <li>Rank Ninety-Eight (2-digit marker)</li>
          <li>Rank Ninety-Nine (2-digit marker)</li>
          <li style="color:#fde047;font-weight:700;">Rank One Hundred (3-digit marker alignment!)</li>
        </ol>`,
      },
      {
        id: 'ol-css-counter-badges',
        propDim: 'color-surface',
        title: '04 · Custom CSS counter-reset / counter-increment Pill Step Cards',
        titleZh: '04 · 自定义 CSS 计数器 (counter-increment + ::before) 渐变步骤卡片',
        description:
          'Replaces native markers with custom ::before counter(step) circular gradient badges.',
        descriptionZh:
          '使用 CSS counter-reset 与 li::before content: counter(step) 构建高颜值步骤引导条。',
        attrs: ['counter-reset', 'counter-increment', 'content: counter(step)'],
        height: 124,
        css: `.steps { list-style:none; margin:0; padding:0; counter-reset:st; display:grid; grid-template-columns:repeat(3,1fr); gap:8px; }
              .steps li { counter-increment:st; background:#131b2e; border:1px solid #3b82f6; border-radius:8px; padding:8px; display:flex; align-items:center; gap:7px; font-weight:700; font-size:11px; }
              .steps li::before { content:counter(st); width:22px; height:22px; border-radius:999px; background:linear-gradient(135deg,#2563eb,#06b6d4); color:#fff; display:inline-flex; align-items:center; justify-content:center; font-size:11px; }`,
        bodyHtml: `<ol class="steps"><li>Parse DOM</li><li>Taffy Flex</li><li>Vello Paint</li></ol>`,
      },
      {
        id: 'ol-four-fonts-leaderboard',
        propDim: 'typography',
        title: '05 · Ordered Leaderboard Markers Across 4 Loaded Font Families',
        titleZh: '05 · 四套真实字体下的有序列表序号字形对比 (Sans · Mono · Antonio · OCR-A)',
        description:
          'Verifies that ordinal marker digits inherit the list font-family across all 4 TTF faces.',
        descriptionZh:
          '验证 <ol> 左侧生成的 "1. 2." 序号字符是否同步继承列表的四套真实 TTF 字体族。',
        attrs: ['4 font families ordinal markers'],
        height: 132,
        css: `ol { margin:0; padding:6px 8px 6px 24px; background:#131b2e; border:1px solid #28354f; border-radius:7px; }`,
        bodyHtml: `<div class="sp-grid-4">
          <ol style="font-family:'DejaVu Sans',sans-serif;font-weight:700;"><li>Gold</li><li>Silver</li></ol>
          <ol style="font-family:'DejaVu Sans Mono',monospace;font-size:11px;color:#7dd3fc;"><li>0x01</li><li>0x02</li></ol>
          <ol style="font-family:'Antonio',sans-serif;font-size:16px;color:#fde047;"><li>APEX</li><li>NOVA</li></ol>
          <ol style="font-family:'DejaVu Sans Mono',monospace;font-size:10.5px;color:#86efac;"><li>N_01</li><li>N_02</li></ol>
        </div>`,
      },
    ],
  },
  {
    id: 'tag-li',
    dimension: 'html',
    badge: '<li>',
    title:
      'List Item (<li>) — Explicit value="N" Jump, ::marker Pseudo-Element, Flex Items & Cards',
    titleZh: '<li> 列表项标签 — value="99" 跳号重置、::marker 伪元素独立染色、Flex 覆写与富卡片',
    subtitle:
      '5 blocks dedicated specifically to <li>: <li value="42"> mid-list counter jump, ::marker color/font styling, display: flex suppressing list-item marker, zebra/active states, and rich quest rows.',
    subtitleZh:
      '5 组独立专页测试：深入检验 <li value="50"> 中途跳号并带动后续递增、::marker 符号独立改色、display: flex 消除默认圆点的 CSS 机制及任务条目实战！',
    section: 'html-lists-disclosure',
    tags: ['li', 'ol', 'ul'],
    defaultDisplay: 'list-item',
    attributes: ['value="N" (in <ol>)', 'li::marker', 'display: list-item vs flex', ':nth-child'],
    specimens: [
      {
        id: 'li-value-counter-jump',
        propDim: 'props',
        title:
          '01 · Mid-List <li value="50"> Ordinal Jump & Subsequent Auto-Increment (1 -> 50 -> 51 -> 100)',
        titleZh: '01 · <li value="50"> 列表项中途跳号与后续项自动接续递增 (1 -> 50 -> 51 -> 100)',
        description:
          'HTML <li value="50"> resets the ordered list counter for that item and subsequent siblings!',
        descriptionZh:
          '专业 HTML 属性检验：在 <ol> 第二项设置 value="50"，验证第三项自动变为 51，第四项 value="100" 再次跳号！',
        attrs: ['<li value="50">', '<li value="100">'],
        height: 142,
        css: `ol { margin:0; padding:6px 12px 6px 36px; background:#131b2e; border:1px solid #38bdf8; border-radius:8px; font-size:11.5px; }`,
        bodyHtml: `<ol>
          <li>Default First Item (#1)</li>
          <li value="50" style="color:#7dd3fc;font-weight:700;">Explicit &lt;li value="50"&gt; Jump!</li>
          <li>Auto-Incremented Sibling (#51)</li>
          <li value="100" style="color:#fde047;font-weight:700;">Explicit &lt;li value="100"&gt; Milestone!</li>
        </ol>`,
      },
      {
        id: 'li-marker-pseudo-element',
        propDim: 'color-surface',
        title:
          '02 · CSS li::marker Pseudo-Element (Independent Marker Color & Custom String Content)',
        titleZh: '02 · CSS li::marker 伪元素 — 让符号与正文分离配色或自定义符号文本',
        description:
          'Styles li::marker with distinct neon colors and custom string prefix while keeping body text white.',
        descriptionZh:
          '测试现代 CSS li::marker 伪元素：保持正文纯白，仅将列表符号染成冰蓝/翠绿或替换为自定义前缀符号！',
        attrs: ['li::marker { color }', 'li::marker { content: "▸ " }'],
        height: 132,
        css: `ul, ol { margin:0; padding:6px 10px 6px 26px; background:#131b2e; border:1px solid #28354f; border-radius:7px; color:#f8fafc; font-size:11.5px; }
              .m-color li::marker { color:#38bdf8; font-weight:700; }
              .m-custom li::marker { content:"★ "; color:#facc15; }`,
        bodyHtml: `<div class="sp-grid-2">
          <ol class="m-color"><li>Cyan ::marker digit</li><li>White item text</li></ol>
          <ul class="m-custom"><li>Custom "★ " marker</li><li>Pure CSS ::marker</li></ul>
        </div>`,
      },
      {
        id: 'li-display-list-item-vs-flex',
        propDim: 'size-box',
        title:
          '03 · display: list-item (Generates Marker) vs li { display: flex } (Suppresses Marker Box)',
        titleZh:
          '03 · CSS 规范细节：display: list-item 保留圆点 vs li { display: flex } 自动消除圆点',
        description:
          'Per CSS Display spec, changing <li> from display: list-item to display: flex suppresses marker generation.',
        descriptionZh:
          '前端高频面试与引擎一致性考点：一旦将 li 的 display 从默认 list-item 改为 flex，原生圆点盒必须自动消失！',
        attrs: ['display: list-item', 'li { display: flex }'],
        height: 128,
        css: `ul { margin:0; padding:6px 10px 6px 22px; background:#131b2e; border:1px solid #334155; border-radius:7px; font-size:11px; }`,
        bodyHtml: `<div class="sp-grid-2">
          <ul><li style="display:list-item;">display: list-item (has dot)</li></ul>
          <ul><li style="display:flex;justify-content:space-between;color:#86efac;"><span>display: flex</span><span>(dot gone!)</span></li></ul>
        </div>`,
      },
      {
        id: 'li-states-checklist',
        propDim: 'states',
        title: '04 · Completed / Active / Locked Quest List Items',
        titleZh: '04 · 任务条目三态样式 (已完成划线置灰 · 进行中高亮边框 · 未解锁暗态)',
        description:
          'Styles individual <li> quest objectives across completed, active, and locked states.',
        descriptionZh: '对比游戏任务追踪栏中已完成删除线、当前激活发光与锁定暗态三种 <li> 状态。',
        attrs: ['text-decoration: line-through', 'active highlight'],
        height: 134,
        css: `ul { list-style:none; margin:0; padding:0; display:flex; flex-direction:column; gap:5px; }
              li { padding:6px 10px; border-radius:7px; border:1px solid #28354f; background:#131b2e; font-size:11px; display:flex; justify-content:space-between; }`,
        bodyHtml: `<ul>
          <li style="opacity:0.55;text-decoration:line-through;"><span>[✓] Activate Orbital Relay</span><span>1/1</span></li>
          <li style="border-color:#38bdf8;background:#172554;font-weight:700;"><span>[●] Defeat Void Sentinel</span><span style="color:#fde047;">2/3</span></li>
          <li style="opacity:0.4;"><span>[🔒] Extract Relic Core</span><span>Locked</span></li>
        </ul>`,
      },
      {
        id: 'li-four-fonts-rich-row',
        propDim: 'typography',
        title: '05 · Multi-Font Activity Feed <li> Rows (Antonio Tag + Sans Event + OCR Timestamp)',
        titleZh: '05 · 多字体混排动态事件流 <li> (Antonio 勋章 + Sans 描述 + OCR 时间戳)',
        description: 'Combines 3 loaded font families inside flex-aligned <li> rows.',
        descriptionZh: '在单个 <li> 活动日志条目内混排窄体大字标签、正文与等宽时间戳。',
        attrs: ['Antonio + Sans + OCR-A in <li>'],
        height: 122,
        bodyHtml: `<ul style="list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:6px;">
          <li class="sp-card" style="display:flex;align-items:center;gap:10px;">
            <span style="font-family:'Antonio',sans-serif;font-size:15px;font-weight:700;color:#fde047;background:#422006;padding:1px 7px;border-radius:4px;">DROP</span>
            <span style="flex:1;">Valkyrie looted <strong>Astral Edge</strong></span>
            <span style="font-family:'DejaVu Sans Mono',monospace;font-size:10px;color:#7dd3fc;">18:42:09</span>
          </li>
        </ul>`,
      },
    ],
  },
  {
    id: 'tag-dl',
    dimension: 'html',
    badge: '<dl>',
    title:
      'Description List (<dl>) — Stacked vs 2-Column CSS Grid Key-Value Inspector & Card Grids',
    titleZh: '<dl> 描述列表容器 — 默认堆叠流、双列属性面板网格、分组包装 <div> 与卡片矩阵',
    subtitle:
      '5 blocks dedicated specifically to <dl>: UA block stacking, 2-column CSS Grid inspector layout, HTML5-valid <dl> > <div> pair wrappers, themed stat surfaces, and 4-font HUD specs.',
    subtitleZh:
      '5 组独立专页测试：检验 <dl> 原生上下堆叠、经典的 grid-template-columns: 120px 1fr 键值属性面板、HTML5 允许的 <div> 键值包裹器及四字体规格卡！',
    section: 'html-lists-disclosure',
    tags: ['dl', 'dt', 'dd'],
    defaultDisplay: 'block',
    attributes: ['display: block | grid | flex', 'dl > div wrapper', 'UA margin'],
    specimens: [
      {
        id: 'dl-ua-default-stack',
        propDim: 'props',
        title: '01 · UA Default <dl> Stacking (Left <dt> + 40px Indented <dd> Margin)',
        titleZh: '01 · 原生默认 <dl> 块级堆叠与 <dd> 默认 40px 左外边距缩进对比',
        description:
          'Renders an unstyled <dl> to verify native <dt> + 40px-indented <dd> UA layout.',
        descriptionZh:
          '不重置 <dd> 边距，直接检验引擎 UA 样式表对描述列表中术语顶格、定义缩进 40px 的默认排版。',
        attrs: ['UA dl/dt/dd defaults'],
        height: 132,
        bodyHtml: `<div class="sp-card"><dl style="margin:0;">
          <dt style="font-weight:700;color:#7dd3fc;">Stylo Engine</dt>
          <dd>Parallel Servo CSS selector matching and cascade computation.</dd>
        </dl></div>`,
      },
      {
        id: 'dl-two-column-grid-inspector',
        propDim: 'size-box',
        title:
          '02 · 2-Column Property Inspector (<dl style="display:grid; grid-template-columns:120px 1fr">)',
        titleZh: '02 · 专业双列键值属性检查器 (<dl> 直接设为 120px + 1fr 网格)',
        description:
          'Classic semantic Web pattern turning <dl> directly into an aligned 2-column metadata grid.',
        descriptionZh:
          '专业 Web 最优雅的语义化键值表写法：直接对 <dl> 设双列 Grid，重置 dd { margin: 0 } 实现完美对齐！',
        attrs: ['grid-template-columns: 120px 1fr', 'dd { margin: 0 }'],
        height: 134,
        css: `dl { margin:0; display:grid; grid-template-columns:120px 1fr; gap:6px 12px; background:#131b2e; border:1px solid #38bdf8; border-radius:8px; padding:8px 12px; font-size:11px; }
              dt { color:#94a3b8; font-weight:700; }
              dd { margin:0; color:#f8fafc; font-family:'DejaVu Sans Mono',monospace; }`,
        bodyHtml: `<dl>
          <dt>RHI Backend</dt><dd>WebGPU / Metal 3</dd>
          <dt>Pixel Ratio</dt><dd>2.0x Retina Buffer</dd>
          <dt>Font Shaper</dt><dd>Parley Multi-Face</dd>
        </dl>`,
      },
      {
        id: 'dl-div-wrapped-kpi-cards',
        propDim: 'props',
        title: '03 · HTML5 <dl> With <div> Pair Wrappers Forming 3-Column KPI Metric Cards',
        titleZh: '03 · HTML5 标准允许的 <dl> 内嵌 <div> 键值对包装器构建三列 KPI 指标卡',
        description:
          'HTML5 permits wrapping each <dt>+<dd> pair inside a <div> child of <dl> for card styling.',
        descriptionZh:
          '验证 HTML5 新增规范：<dl> 允许使用 <div> 包裹每对 <dt>+<dd>，从而直接排成三列独立统计卡！',
        attrs: ['dl > div > dt + dd'],
        height: 124,
        css: `dl { margin:0; display:grid; grid-template-columns:repeat(3,1fr); gap:8px; }
              dl > div { background:#131b2e; border:1px solid #2b3b59; border-radius:8px; padding:8px 10px; }
              dt { font-size:10px; color:#94a3b8; text-transform:uppercase; }
              dd { margin:3px 0 0; font-size:16px; font-weight:700; color:#38bdf8; }`,
        bodyHtml: `<dl>
          <div><dt>Draw Calls</dt><dd>142</dd></div>
          <div><dt>Triangles</dt><dd>1.84M</dd></div>
          <div><dt>VRAM Used</dt><dd style="color:#4ade80;">312 MB</dd></div>
        </dl>`,
      },
      {
        id: 'dl-zebra-surfaces',
        propDim: 'color-surface',
        title: '04 · Striped Specification Sheet & Light Documentation <dl> Surface',
        titleZh: '04 · 条纹分隔规格表与浅白技术文档主题 <dl>',
        description:
          'Compares dark bordered key-value strips against a light documentation surface.',
        descriptionZh: '对比暗色分割线属性单与纯白技术规格卡两种 <dl> 主题。',
        attrs: ['dark vs light <dl>'],
        height: 128,
        bodyHtml: `<div class="sp-grid-2">
          <dl style="margin:0;padding:8px 10px;border-radius:8px;background:#172554;border:1px solid #3b82f6;">
            <dt style="font-size:10px;color:#93c5fd;">DARK SPEC</dt><dd style="margin:2px 0 0;font-weight:700;">Vulkan 1.3</dd>
          </dl>
          <dl style="margin:0;padding:8px 10px;border-radius:8px;background:#f8fafc;border:1px solid #cbd5e1;color:#0f172a;">
            <dt style="font-size:10px;color:#475569;">LIGHT SPEC</dt><dd style="margin:2px 0 0;font-weight:700;">Metal 3.1</dd>
          </dl>
        </div>`,
      },
      {
        id: 'dl-four-fonts',
        propDim: 'typography',
        title: '05 · Multi-Font Weapon Tooltip <dl> (Sans Keys + Antonio Title + OCR/Mono Values)',
        titleZh: '05 · 四套字体混排武器属性面板 <dl>',
        description: 'Combines all 4 loaded TTF font families across <dt> terms and <dd> values.',
        descriptionZh: '在同一组 <dl> 中分别使用四种真实 TTF 字体呈现术语名与属性值。',
        attrs: ['4 font families in <dl>'],
        height: 124,
        bodyHtml: `<dl class="sp-card" style="margin:0;display:grid;grid-template-columns:repeat(4,1fr);gap:8px;text-align:center;">
          <div><dt class="sp-caption">Sans</dt><dd style="margin:2px 0 0;font-family:'DejaVu Sans',sans-serif;font-weight:700;">Kinetic</dd></div>
          <div><dt class="sp-caption">Mono</dt><dd style="margin:2px 0 0;font-family:'DejaVu Sans Mono',monospace;color:#7dd3fc;">940 RPM</dd></div>
          <div><dt class="sp-caption">Antonio</dt><dd style="margin:2px 0 0;font-family:'Antonio',sans-serif;font-size:17px;font-weight:700;color:#fde047;">TIER S</dd></div>
          <div><dt class="sp-caption">OCR-A</dt><dd style="margin:2px 0 0;font-family:'DejaVu Sans Mono',monospace;font-size:11px;color:#86efac;">MK_IV</dd></div>
        </dl>`,
      },
    ],
  },
  {
    id: 'tag-dt',
    dimension: 'html',
    badge: '<dt>',
    title: 'Description Term (<dt>) — Consecutive Synonyms, Colon ::after, Pill Keys & Typography',
    titleZh: '<dt> 描述术语名标签 — 连续多术语同义并列、::after 冒号生成、胶囊键名与四字体',
    subtitle:
      '5 blocks dedicated specifically to <dt>: multiple consecutive <dt> terms sharing one <dd>, dt::after colon generation, fixed-width right-aligned keys, pill badges, and 4 fonts.',
    subtitleZh:
      '5 组独立专页测试：专门检验多个连续 <dt> 共享同一个 <dd> 的词典结构、dt::after 自动补冒号、右对齐键名槽、胶囊术语签与四字体！',
    section: 'html-lists-disclosure',
    tags: ['dt', 'dl', 'dd'],
    defaultDisplay: 'block',
    attributes: ['dt + dt + dd', 'dt::after', 'text-transform: uppercase', 'letter-spacing'],
    specimens: [
      {
        id: 'dt-multiple-terms-one-dd',
        propDim: 'props',
        title: '01 · Multiple Consecutive <dt> Terms Sharing a Single <dd> Definition',
        titleZh: '01 · 连续多个同义 <dt> 术语共享同一条 <dd> 释义 (HTML 标准词典范式)',
        description:
          'Tests <dt>Term A</dt><dt>Term B</dt><dd>Shared definition</dd> vertical rhythm.',
        descriptionZh:
          '验证 HTML 规范专门设计的“多个同义 <dt> 紧挨排列、共同指向下方单个 <dd>”排版节奏。',
        attrs: ['dt + dt + dd'],
        height: 132,
        css: `dl { margin:0; } dt { font-weight:700; color:#7dd3fc; display:inline-block; margin-right:8px; background:#172554; padding:2px 8px; border-radius:5px; }
              dd { margin:6px 0 0; color:#cbd5e1; font-size:11px; }`,
        bodyHtml: `<div class="sp-card"><dl>
          <dt>MSAA</dt><dt>SSAA</dt><dt>TAA</dt>
          <dd>Spatial and temporal anti-aliasing passes reducing geometric edge stair-stepping.</dd>
        </dl></div>`,
      },
      {
        id: 'dt-pseudo-after-colon',
        propDim: 'states',
        title: '02 · Generated Colon & Dot-Leader Styling via dt::after { content: ":" }',
        titleZh: '02 · 利用 dt::after 伪元素自动追加冒号与前缀色点指示器',
        description:
          'Generates decorative status dots (::before) and colons (::after) on <dt> labels.',
        descriptionZh: '通过 dt::before 与 dt::after 自动为每个键名注入前置状态圆点与尾部冒号。',
        attrs: ['dt::before', 'dt::after { content: ":" }'],
        height: 122,
        css: `dl { margin:0; display:grid; grid-template-columns:130px 1fr; gap:6px; font-size:11.5px; }
              dt { font-weight:700; color:#e2e8f0; }
              dt::before { content:"● "; color:#38bdf8; }
              dt::after { content:":"; color:#94a3b8; }
              dd { margin:0; color:#86efac; }`,
        bodyHtml: `<div class="sp-card"><dl>
          <dt>Shader Model</dt><dd>SM 6.6Bindless</dd>
          <dt>Frame Pacing</dt><dd>Low-Latency Reflex</dd>
        </dl></div>`,
      },
      {
        id: 'dt-box-sizing-variants',
        propDim: 'size-box',
        title: '03 · Inline Key Tag vs Right-Aligned Fixed Column vs Full-Width Divider <dt>',
        titleZh: '03 · <dt> 三种盒模型形态 (自适应行内签 · 右对齐固定列 · 100% 满宽底线小节头)',
        description: 'Compares 3 distinct box-model roles for <dt> inside UI panels.',
        descriptionZh: '对比 <dt> 作为紧缩徽章、右对齐表单键以及带底边框的整行分节标题三种盒模型。',
        attrs: ['width: fit-content', 'text-align: right', 'border-bottom'],
        height: 132,
        bodyHtml: `<div class="sp-grid-3">
          <dl class="sp-card" style="margin:0;"><dt style="width:fit-content;padding:2px 8px;background:#2563eb;border-radius:4px;font-weight:700;font-size:10px;">FIT TAG</dt><dd style="margin:4px 0 0;font-size:11px;">Value</dd></dl>
          <dl class="sp-card" style="margin:0;"><dt style="text-align:right;color:#7dd3fc;font-weight:700;font-size:11px;">Right Align:</dt><dd style="margin:4px 0 0;text-align:right;font-size:11px;">120Hz</dd></dl>
          <dl class="sp-card" style="margin:0;"><dt style="border-bottom:1px solid #38bdf8;padding-bottom:3px;font-weight:700;font-size:11px;">Full Rule</dt><dd style="margin:4px 0 0;font-size:11px;">Section</dd></dl>
        </div>`,
      },
      {
        id: 'dt-accent-surfaces',
        propDim: 'color-surface',
        title: '04 · Color-Coded Glossary Term Pills (Info · Security · Experimental)',
        titleZh: '04 · 多色语义术语胶囊 <dt> (核心蓝 · 安全绿 · 实验紫)',
        description: 'Themes <dt> glossary headers across 3 semantic color tokens.',
        descriptionZh: '为 API 词典中的不同类别 <dt> 赋予高辨识度的胶囊背景与描边配色。',
        attrs: ['semantic <dt> pills'],
        height: 120,
        bodyHtml: `<div class="sp-grid-3">
          <dl class="sp-card" style="margin:0;"><dt style="color:#38bdf8;font-weight:700;">[CORE] Taffy</dt><dd class="sp-caption" style="margin:3px 0 0;">Flex/Grid engine</dd></dl>
          <dl class="sp-card" style="margin:0;"><dt style="color:#4ade80;font-weight:700;">[SAFE] Sandbox</dt><dd class="sp-caption" style="margin:3px 0 0;">Isolated iframe</dd></dl>
          <dl class="sp-card" style="margin:0;"><dt style="color:#c084fc;font-weight:700;">[EXP] Subgrid</dt><dd class="sp-caption" style="margin:3px 0 0;">Probe target</dd></dl>
        </div>`,
      },
      {
        id: 'dt-four-fonts',
        propDim: 'typography',
        title: '05 · 4 Font Families & Uppercase Tracking on <dt> Term Headers',
        titleZh: '05 · <dt> 四套真实字体切换与全大写字距排版',
        description: 'Compares DejaVu Sans, Mono, Antonio 700, and OCR-A on <dt> term labels.',
        descriptionZh: '对比四套真实 TTF 字体在术语标题 <dt> 上的字重与视觉层级。',
        attrs: ['4 font families on <dt>'],
        height: 122,
        bodyHtml: `<div class="sp-grid-4">
          <dl class="sp-card" style="margin:0;"><dt style="font-family:'DejaVu Sans',sans-serif;font-weight:700;">Sans Term</dt><dd class="sp-caption" style="margin:2px 0 0;">Body</dd></dl>
          <dl class="sp-card" style="margin:0;"><dt style="font-family:'DejaVu Sans Mono',monospace;font-size:11px;color:#7dd3fc;">ENV_VAR</dt><dd class="sp-caption" style="margin:2px 0 0;">Code</dd></dl>
          <dl class="sp-card" style="margin:0;"><dt style="font-family:'Antonio',sans-serif;font-size:16px;font-weight:700;color:#fde047;">ARMOR RATING</dt><dd class="sp-caption" style="margin:2px 0 0;">HUD</dd></dl>
          <dl class="sp-card" style="margin:0;"><dt style="font-family:'DejaVu Sans Mono',monospace;font-size:10.5px;color:#86efac;">PORT_ID</dt><dd class="sp-caption" style="margin:2px 0 0;">Hex</dd></dl>
        </div>`,
      },
    ],
  },
  {
    id: 'tag-dd',
    dimension: 'html',
    badge: '<dd>',
    title: 'Description Details (<dd>) — 40px UA Indent, Multiple Definitions, Flex Pills & Meters',
    titleZh: '<dd> 描述详情值标签 — 默认 40px 左缩进、一词多义并列、胶囊标签组与多字体读数',
    subtitle:
      '5 blocks dedicated specifically to <dd>: UA margin-inline-start: 40px vs 0 reset, multiple <dd> nodes per <dt>, RTL logical indent flip, multi-tag pill groups, and 4-font telemetry values.',
    subtitleZh:
      '5 组独立专页测试：专门检验 <dd> 原生 40px 左外边距与重置、单术语下挂多条 <dd> 释义、RTL 右向自动翻转缩进、内嵌标签云及四字体属性值！',
    section: 'html-lists-disclosure',
    tags: ['dd', 'dl', 'dt'],
    defaultDisplay: 'block',
    attributes: ['UA margin-inline-start: 40px', 'margin: 0', 'dt + dd + dd', 'dir="rtl"'],
    specimens: [
      {
        id: 'dd-ua-indent-vs-reset',
        propDim: 'size-box',
        title: '01 · UA Default margin-inline-start: 40px Indent vs margin-left: 0 Flush Reset',
        titleZh: '01 · <dd> 原生默认 40px 左侧缩进 vs margin: 0 左边缘齐平重置对比',
        description:
          'Directly visualizes the exact 40px UA indent on <dd> compared to a reset <dd>.',
        descriptionZh: '左右直观对比浏览器与 Blitz 对 <dd> 默认 40px 缩进规则的精确像素一致性！',
        attrs: ['UA 40px indent', 'margin: 0'],
        height: 128,
        css: `dl { margin:0; background:#131b2e; border:1px solid #334155; border-radius:7px; padding:7px 10px; }
              dt { font-weight:700; color:#7dd3fc; }
              dd { background:#172554; border:1px solid #38bdf8; border-radius:4px; padding:3px 7px; margin-top:4px; }`,
        bodyHtml: `<div class="sp-grid-2">
          <dl><dt>Default UA &lt;dd&gt;</dt><dd>40px left indent</dd></dl>
          <dl><dt>Reset &lt;dd&gt;</dt><dd style="margin-left:0;">0px flush align</dd></dl>
        </div>`,
      },
      {
        id: 'dd-multiple-definitions',
        propDim: 'props',
        title: '02 · Multiple Consecutive <dd> Values Under One <dt> & RTL Logical Flip',
        titleZh: '02 · 单个 <dt> 下挂多条连续 <dd> 属性值及 dir="rtl" 右起缩进自动镜像',
        description:
          'Tests 1-to-many <dt> -> <dd>+<dd> lists and RTL margin-inline-start mirroring.',
        descriptionZh:
          '左侧验证一个装备词条下挂多条被动效果 <dd>，右侧验证 dir="rtl" 时 40px 缩进自动翻转至右侧！',
        attrs: ['dt + dd + dd', 'dir="rtl"'],
        height: 136,
        css: `dl { margin:0; background:#131b2e; border:1px solid #28354f; border-radius:7px; padding:7px 10px; font-size:11px; }
              dt { font-weight:700; color:#fde047; }`,
        bodyHtml: `<div class="sp-grid-2">
          <dl><dt>Set Bonuses</dt><dd>+15% Attack Speed</dd><dd>+25% Shield Regen</dd></dl>
          <dl dir="rtl"><dt style="color:#f472b6;">RTL Mode</dt><dd>40px indent on right!</dd></dl>
        </div>`,
      },
      {
        id: 'dd-callout-surfaces',
        propDim: 'color-surface',
        title: '03 · Left-Border Quote <dd> · Highlighted Code <dd> · Warning Banner <dd>',
        titleZh: '03 · <dd> 三种视觉材质 (左竖线注释条 · 暗黑代码块 · 琥珀告警框)',
        description: 'Applies rich card/callout surfaces directly to <dd> definition boxes.',
        descriptionZh: '对比三种不同视觉职责的 <dd> 容器材质与色彩继承。',
        attrs: ['border-left: 3px solid', 'background surfaces'],
        height: 128,
        bodyHtml: `<div class="sp-grid-3">
          <dl style="margin:0;"><dt class="sp-caption">Note</dt><dd style="margin:3px 0 0;padding:6px 8px;background:#131b2e;border-left:3px solid #38bdf8;">Callout dd</dd></dl>
          <dl style="margin:0;"><dt class="sp-caption">Flag</dt><dd style="margin:3px 0 0;padding:6px 8px;background:#040810;border:1px solid #22c55e;border-radius:5px;color:#86efac;">--simd=on</dd></dl>
          <dl style="margin:0;"><dt class="sp-caption">Limit</dt><dd style="margin:3px 0 0;padding:6px 8px;background:#422006;border:1px solid #f59e0b;border-radius:5px;color:#fde047;">Max 64MB</dd></dl>
        </div>`,
      },
      {
        id: 'dd-four-fonts',
        propDim: 'typography',
        title: '04 · 4 Loaded Font Families & Big KPI Numbers Inside <dd>',
        titleZh: '04 · <dd> 四套字体切换与大字号遥测数字排版',
        description: 'Renders <dd> values across Sans, Mono, 20px Antonio Bold, and OCR-A.',
        descriptionZh: '在 <dd> 值节点中分别应用四套真实 TTF 字体与大号字重。',
        attrs: ['4 font families on <dd>'],
        height: 122,
        bodyHtml: `<div class="sp-grid-4">
          <dl class="sp-card" style="margin:0;"><dt class="sp-caption">Class</dt><dd style="margin:2px 0 0;font-family:'DejaVu Sans',sans-serif;font-weight:700;">Vanguard</dd></dl>
          <dl class="sp-card" style="margin:0;"><dt class="sp-caption">Hash</dt><dd style="margin:2px 0 0;font-family:'DejaVu Sans Mono',monospace;color:#7dd3fc;">9f8a2c</dd></dl>
          <dl class="sp-card" style="margin:0;"><dt class="sp-caption">Power</dt><dd style="margin:2px 0 0;font-family:'Antonio',sans-serif;font-size:19px;font-weight:700;color:#fde047;">9,420</dd></dl>
          <dl class="sp-card" style="margin:0;"><dt class="sp-caption">Tick</dt><dd style="margin:2px 0 0;font-family:'DejaVu Sans Mono',monospace;font-size:11px;color:#86efac;">128HZ</dd></dl>
        </div>`,
      },
      {
        id: 'dd-flex-pill-cloud',
        propDim: 'composition',
        title: '05 · Composite <dd> Hosting Wrapped Flex Tag Cloud & Progress Meter',
        titleZh: '05 · 复合插槽 <dd> (内嵌自动折行胶囊标签云与迷你进度条)',
        description: 'Uses <dd style="display:flex; flex-wrap:wrap"> to host rich tag chips.',
        descriptionZh: '将 <dd> 设为弹性折行容器，承载多枚属性标签胶囊与进度槽。',
        attrs: ['dd { display: flex; flex-wrap: wrap }'],
        height: 120,
        bodyHtml: `<dl class="sp-card" style="margin:0;display:grid;grid-template-columns:86px 1fr;align-items:center;gap:8px;">
          <dt style="font-weight:700;color:#94a3b8;">Capabilities</dt>
          <dd style="margin:0;display:flex;gap:6px;flex-wrap:wrap;">
            <span class="sp-pill">WebGPU</span><span class="sp-pill">Retina 2x</span><span class="sp-pill" style="color:#86efac;">Zero-Copy</span>
          </dd>
        </dl>`,
      },
    ],
  },
  {
    id: 'tag-details',
    dimension: 'html',
    badge: '<details>',
    title: 'Disclosure Accordion (<details>) — Closed vs open State, Nested Trees & FAQ Cards',
    titleZh: '<details> 折叠手风琴容器 — 收起隐藏子内容 vs open 展开态、嵌套树与卡片材质',
    subtitle:
      '5 blocks dedicated specifically to <details>: closed (hides body!) vs open attribute, details[open] state styling, nested multi-level trees, bordered accordion groups, and 4-font changelogs.',
    subtitleZh:
      '5 组独立专页测试：严苛验证未加 open 时子内容必须 100% 隐藏、添加 open 后完整展开、details[open] 状态变色、双层嵌套目录树与手风琴列表！',
    section: 'html-lists-disclosure',
    tags: ['details', 'summary'],
    defaultDisplay: 'block',
    attributes: ['open', 'details[open]', 'nested <details>', 'name (exclusive group)'],
    specimens: [
      {
        id: 'details-closed-vs-open',
        propDim: 'props',
        title: '01 · Closed <details> (Body Strictly Hidden) vs <details open> (Body Revealed)',
        titleZh: '01 · 收起态 <details> (仅显示 summary 隐藏正文) vs <details open> 展开态核心对比',
        description:
          'Critical disclosure test: closed <details> must hide non-summary children completely!',
        descriptionZh:
          '核心引擎测试：左侧未设 open 时内部段落必须完全隐藏不占高，右侧设 open 时展开显示内部正文！',
        attrs: ['<details> (closed)', '<details open>'],
        height: 136,
        css: `details { background:#131b2e; border:1px solid #38bdf8; border-radius:8px; padding:7px 10px; }
              summary { font-weight:700; color:#7dd3fc; }`,
        bodyHtml: `<div class="sp-grid-2" style="align-items:start;">
          <details>
            <summary>Closed Details</summary>
            <div style="margin-top:6px;color:#fda4af;">HIDDEN WHEN CLOSED!</div>
          </details>
          <details open>
            <summary>Open Details (open)</summary>
            <div style="margin-top:6px;color:#cbd5e1;font-size:11px;">Expanded body content visible below summary.</div>
          </details>
        </div>`,
      },
      {
        id: 'details-open-attribute-styling',
        propDim: 'states',
        title: '02 · State-Driven Styling via details[open] Border, Glow & Divider Rule',
        titleZh: '02 · 利用 details[open] 属性选择器实现展开后自动高亮边框与分割线',
        description:
          'Applies distinct active surface, border glow, and summary divider only when open is present.',
        descriptionZh:
          '测试 details[open] 选择器：收起时为低调灰框，展开时自动亮起翠绿边框与标题下分割线。',
        attrs: ['details[open]', 'details[open] > summary'],
        height: 138,
        css: `details { background:#131b2e; border:1.5px solid #334155; border-radius:8px; padding:7px 10px; }
              details[open] { background:#052e16; border-color:#22c55e; }
              details[open] > summary { color:#86efac; border-bottom:1px solid #14532d; padding-bottom:5px; margin-bottom:5px; }
              summary { font-weight:700; }`,
        bodyHtml: `<div class="sp-grid-2" style="align-items:start;">
          <details><summary>Collapsed Module</summary><div>Hidden</div></details>
          <details open><summary>Active Module [open]</summary><div style="font-size:11px;color:#d1fae5;"> GPU Compute Pipeline Ready</div></details>
        </div>`,
      },
      {
        id: 'details-nested-inspector-tree',
        propDim: 'size-box',
        title: '03 · Nested Scene-Graph Hierarchy (<details open> Containing Child <details>)',
        titleZh: '03 · 游戏编辑器双层嵌套场景节点树 (外层展开包含内层收起/展开子节点)',
        description:
          'Simulates an engine scene hierarchy inspector with indented nested <details> nodes.',
        descriptionZh:
          '还原游戏引擎 Inspector 场景树：根节点展开，内部两个子节点一开一合的缩进盒模型。',
        attrs: ['nested <details>', 'padding-left: 14px'],
        height: 148,
        css: `details { font-size:11px; } summary { font-weight:700; padding:2px 0; }`,
        bodyHtml: `<div class="sp-card">
          <details open>
            <summary style="color:#7dd3fc;">WorldRoot (3 Entities)</summary>
            <div style="padding-left:16px;border-left:1px dashed #334155;margin-left:5px;">
              <details open>
                <summary style="color:#fde047;">PlayerMech_01</summary>
                <div style="padding-left:16px;color:#94a3b8;">MeshRenderer · RigidBody</div>
              </details>
              <details><summary style="color:#cbd5e1;">CollapsedSkybox</summary><div>Hidden</div></details>
            </div>
          </details>
        </div>`,
      },
      {
        id: 'details-joined-accordion-stack',
        propDim: 'color-surface',
        title: '04 · Joined Flush Accordion Card Stack (0px Radius Middle Seams)',
        titleZh: '04 · 无缝拼接手风琴折叠面板组 (首尾圆角 + 中间共享 1px 分割边)',
        description: 'Stacks 3 <details> elements into a unified bordered settings accordion.',
        descriptionZh:
          '将三个 <details> 首尾无缝拼接为一体化手风琴组件，检验边框合并与展开内容底色。',
        attrs: [':first-child / :last-child accordion'],
        height: 146,
        css: `.acc details { background:#131b2e; border:1px solid #334155; padding:6px 10px; }
              .acc details + details { border-top:0; }
              .acc details:first-child { border-radius:8px 8px 0 0; }
              .acc details:last-child { border-radius:0 0 8px 8px; }
              .acc details[open] { background:#172554; }
              .acc summary { font-weight:700; font-size:11.5px; }`,
        bodyHtml: `<div class="acc">
          <details><summary>01 · Display &amp; Monitor</summary><div>Hidden</div></details>
          <details open><summary style="color:#7dd3fc;">02 · Advanced Ray Tracing (Expanded)</summary><div class="sp-caption" style="margin-top:4px;">BVH rebuild: Async Compute · Bounces: 2</div></details>
          <details><summary>03 · Audio &amp; Voice</summary><div>Hidden</div></details>
        </div>`,
      },
      {
        id: 'details-four-fonts-patchnotes',
        propDim: 'typography',
        title:
          '05 · Multi-Font Patch Notes <details open> (Antonio Version + Sans Notes + Mono Hash)',
        titleZh: '05 · 多字体版本更新日志折叠卡 (Antonio 版本号 + Sans 详情 + Mono 构建号)',
        description:
          'Combines 3 loaded TTF font families inside an expanded patch-note disclosure card.',
        descriptionZh: '在展开的更新公告 <details> 中综合测试三套字体的行高与混排对齐。',
        attrs: ['Antonio + Sans + Mono in <details>'],
        height: 134,
        bodyHtml: `<details open class="sp-card" style="border-color:#a855f7;">
          <summary style="font-family:'Antonio',sans-serif;font-size:17px;font-weight:700;color:#f3e8ff;">PATCH V2.8 — SOLARIS UPDATE</summary>
          <div style="margin-top:5px;font-size:11px;color:#cbd5e1;">Added 2x Retina pixel parity harness and 4-font shaper pipeline. <span style="font-family:'DejaVu Sans Mono',monospace;color:#7dd3fc;">[build:9f8a21]</span></div>
        </details>`,
      },
    ],
  },
  {
    id: 'tag-summary',
    dimension: 'html',
    badge: '<summary>',
    title:
      'Disclosure Summary (<summary>) — Triangle Marker, list-style: none Custom Icons, Flex & Fonts',
    titleZh:
      '<summary> 折叠面板摘要头 — 原生三角箭头旋转、隐藏默认箭头自定义 +/- 号、Flex 徽章与四字体',
    subtitle:
      '5 blocks dedicated specifically to <summary>: native disclosure triangle (closed right vs open down), list-style: none custom +/- indicator, flex layout inside summary, pill headers, and 4 fonts.',
    subtitleZh:
      '5 组独立专页测试：专门检验 <summary> 原生折叠小三角（收起向右 vs 展开向下）、list-style: none 自定义右侧 +/- 图标、内嵌 Flex 双端对齐徽章与四套字体！',
    section: 'html-lists-disclosure',
    tags: ['summary', 'details'],
    defaultDisplay: 'list-item',
    attributes: [
      'disclosure-closed | disclosure-open',
      'summary { list-style: none }',
      'summary::marker',
    ],
    specimens: [
      {
        id: 'summary-native-triangle-rotation',
        propDim: 'props',
        title: '01 · Native UA Disclosure Triangle Marker (Closed Right ▸ vs Open Down ▾)',
        titleZh: '01 · 原生默认三角折叠指示符方向对比 (收起向右 ▸ vs 展开向下 ▾)',
        description:
          'Directly compares the native UA disclosure marker glyph in closed vs open <details>.',
        descriptionZh:
          '不隐藏默认符号，直接对比浏览器与 Blitz 对 <summary> 左侧原生小三角在收起与展开两态下的绘制差异！',
        attrs: ['UA disclosure-closed', 'UA disclosure-open'],
        height: 126,
        css: `details { background:#131b2e; border:1px solid #38bdf8; border-radius:7px; padding:7px 10px; }
              summary { font-weight:700; font-size:12px; }`,
        bodyHtml: `<div class="sp-grid-2" style="align-items:start;">
          <details><summary>Native Closed Marker</summary><div>x</div></details>
          <details open><summary style="color:#7dd3fc;">Native Open Marker</summary><div class="sp-caption">Body</div></details>
        </div>`,
      },
      {
        id: 'summary-custom-icon-suppression',
        propDim: 'states',
        title: '02 · Suppressing Default Triangle (list-style: none) + Custom Right [+] / [-] Pill',
        titleZh:
          '02 · 隐藏默认三角 (list-style: none / display: flex) 并自定义右侧 [+] / [-] 指示器',
        description:
          'Uses display: flex on <summary> + ::after content switching on details[open] > summary.',
        descriptionZh:
          '现代组件库标准做法：消除默认左侧小三角，在 <summary> 右侧通过伪元素动态切换 [+] 与 [-]。',
        attrs: ['summary { list-style: none; display: flex }', 'details[open] summary::after'],
        height: 128,
        css: `details { background:#131b2e; border:1px solid #334155; border-radius:8px; padding:7px 10px; }
              summary { list-style:none; display:flex; justify-content:space-between; align-items:center; font-weight:700; }
              summary::after { content:"+"; padding:1px 7px; border-radius:4px; background:#1e293b; color:#7dd3fc; }
              details[open] summary::after { content:"−"; background:#2563eb; color:#fff; }`,
        bodyHtml: `<div class="sp-grid-2" style="align-items:start;">
          <details><summary>Custom Closed</summary><div>x</div></details>
          <details open><summary>Custom Open</summary><div class="sp-caption" style="margin-top:4px;">Clean right [-] indicator</div></details>
        </div>`,
      },
      {
        id: 'summary-padding-and-marker-color',
        propDim: 'color-surface',
        title: '03 · Colored summary::marker & Pill Button-Styled <summary> Headers',
        titleZh: '03 · summary::marker 三角独立染色与胶囊按钮化 <summary>',
        description:
          'Colors the disclosure triangle independently via summary::marker and tests pill headers.',
        descriptionZh:
          '左侧验证通过 summary::marker 单独将小三角染成金色，右侧将 <summary> 塑造成渐变胶囊按钮。',
        attrs: ['summary::marker { color: #facc15 }', 'pill summary'],
        height: 124,
        css: `.mk summary::marker { color:#facc15; }`,
        bodyHtml: `<div class="sp-grid-2" style="align-items:start;">
          <details open class="sp-card mk"><summary style="font-weight:700;">Gold ::marker Triangle</summary><div class="sp-caption">Independent marker tint</div></details>
          <details><summary style="list-style:none;padding:7px 14px;border-radius:999px;background:linear-gradient(90deg,#2563eb,#7c3aed);color:#fff;font-weight:700;text-align:center;">Pill Trigger Summary</summary><div>x</div></details>
        </div>`,
      },
      {
        id: 'summary-four-fonts',
        propDim: 'typography',
        title: '04 · 4 Font Families & Weights on <summary> Disclosure Headers',
        titleZh: '04 · <summary> 四套字体家族与字号切换对比 (Sans · Mono · Antonio · OCR-A)',
        description: 'Compares marker alignment alongside all 4 loaded TTF font families.',
        descriptionZh: '检验 <summary> 切换四套真实 TTF 字体时，折叠箭头与首字基线的对齐精度。',
        attrs: ['4 font families on <summary>'],
        height: 126,
        css: `details { background:#131b2e; border:1px solid #28354f; border-radius:7px; padding:6px 8px; }`,
        bodyHtml: `<div class="sp-grid-4">
          <details><summary style="font-family:'DejaVu Sans',sans-serif;font-weight:700;">Sans</summary></details>
          <details><summary style="font-family:'DejaVu Sans Mono',monospace;font-size:11px;color:#7dd3fc;">MONO</summary></details>
          <details><summary style="font-family:'Antonio',sans-serif;font-size:15px;font-weight:700;color:#fde047;">ANTONIO</summary></details>
          <details><summary style="font-family:'DejaVu Sans Mono',monospace;font-size:10.5px;color:#86efac;">OCR_A</summary></details>
        </div>`,
      },
      {
        id: 'summary-rich-badge-header',
        propDim: 'composition',
        title: '05 · Rich Multi-Slot <summary> (Icon + Section Title + Error Count Badge)',
        titleZh: '05 · 多插槽复合 <summary> (SVG 状态图标 + 模块标题 + 右侧告警计数胶囊)',
        description:
          'Builds a diagnostic collapsible header with SVG icon and right-aligned counter pill.',
        descriptionZh: '还原开发者工具常见的折叠诊断栏头：左侧 SVG 图标 + 标题，右侧计数角标。',
        attrs: ['flex multi-slot <summary>'],
        height: 126,
        bodyHtml: `<details open class="sp-card" style="border-color:#38bdf8;">
          <summary style="list-style:none;display:flex;align-items:center;gap:8px;font-weight:700;">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#38bdf8" stroke-width="2.4"><circle cx="12" cy="12" r="9"></circle><path d="M12 8v4l3 3"></path></svg>
            <span style="flex:1;">Frame Timing Breakdown</span>
            <span class="sp-pill">1.82 ms</span>
          </summary>
          <div class="sp-caption" style="margin-top:6px;">Layout: 0.41ms · Paint: 0.62ms · Raster: 0.79ms</div>
        </details>`,
      },
    ],
  },
  {
    id: 'tag-dialog',
    dimension: 'html',
    badge: '<dialog>',
    title:
      'Modal Dialog (<dialog>) — Closed Hidden vs open Attribute, Centering, Elevations & Game Modals',
    titleZh: '<dialog> 模态对话框标签 — 默认隐藏 vs open 显现、绝对居中定位、阴影材质与游戏确认框',
    subtitle:
      '5 blocks dedicated specifically to <dialog> (also an authoring-profile boundary probe!): closed hidden state vs open visible box, UA centering/border overrides, backdrop card simulation, dark/light themes, and game confirm modal.',
    subtitleZh:
      '5 组独立专页测试（同时覆盖 profile 边界探针）：严苛检验未加 open 时完全隐藏、添加 open 后显现居中盒模型、遮罩层叠、深浅主题与游戏退出确认弹窗！',
    section: 'html-lists-disclosure',
    tags: ['dialog', 'button', 'form'],
    defaultDisplay: 'none (closed) / block (open)',
    attributes: ['open', 'dialog[open]', 'position: absolute', 'margin: auto', 'box-shadow'],
    specimens: [
      {
        id: 'dialog-closed-vs-open',
        propDim: 'props',
        title: '01 · Closed <dialog> (Strictly Hidden) vs <dialog open> (Visible Modal Box) Probe',
        titleZh: '01 · 默认无 open 属性隐藏态 vs <dialog open> 激活显现盒模型双引擎探针',
        description:
          'Crucial probe: closed <dialog> must be display: none; <dialog open> renders as positioned block!',
        descriptionZh:
          '核心一致性探针：未加 open 的 <dialog> 绝不应显示，添加 open 后是否在双引擎中一致呈现弹窗框体！',
        attrs: ['<dialog> (closed)', '<dialog open>'],
        height: 138,
        css: `.stage { position:relative; height:96px; background:#090d16; border:1px dashed #334155; border-radius:8px; }`,
        bodyHtml: `<div class="sp-grid-2">
          <div class="stage">
            <span class="sp-caption" style="padding:8px;display:block;">Closed &lt;dialog&gt; inside (must stay invisible):</span>
            <dialog style="background:#e11d48;color:#fff;padding:10px;">BUG IF VISIBLE</dialog>
          </div>
          <div class="stage">
            <dialog open style="position:absolute;inset:12px 16px auto;margin:0;width:auto;background:#172554;color:#f8fafc;border:1.5px solid #38bdf8;border-radius:8px;padding:8px 12px;">
              <strong>&lt;dialog open&gt;</strong>
              <div class="sp-caption">Visible positioned dialog</div>
            </dialog>
          </div>
        </div>`,
      },
      {
        id: 'dialog-inset-auto-centering',
        propDim: 'size-box',
        title:
          '02 · Viewport Auto-Centering (<dialog open> With inset: 0; margin: auto; width: 260px)',
        titleZh: '02 · 弹窗水平与垂直正中心定位 (inset: 0 + margin: auto + 固定宽高)',
        description: 'Tests standard UA/CSS modal centering inside a dimmed backdrop stage.',
        descriptionZh:
          '在模拟半透明暗化遮罩层中，检验 <dialog open> 通过 inset: 0; margin: auto 实现的绝对正中对齐。',
        attrs: ['inset: 0; margin: auto', 'width: 260px'],
        height: 142,
        bodyHtml: `<div style="position:relative;height:108px;background:rgba(4,7,15,0.92);border:1px solid #28354f;border-radius:10px;">
          <div style="padding:8px 12px;opacity:0.28;">Background HUD dimmed behind modal backdrop...</div>
          <dialog open style="position:absolute;inset:0;margin:auto;width:270px;height:66px;background:#131b2e;color:#f8fafc;border:1.5px solid #6366f1;border-radius:10px;padding:10px 14px;box-shadow:0 12px 28px rgba(0,0,0,0.85);">
            <strong style="color:#a5b4fc;">Centered Modal Dialog</strong>
            <div class="sp-caption">inset: 0 + margin: auto</div>
          </dialog>
        </div>`,
      },
      {
        id: 'dialog-theme-surfaces',
        propDim: 'color-surface',
        title: '03 · Dark Sci-Fi Glow <dialog> vs High-Contrast Light System Alert <dialog>',
        titleZh: '03 · 暗黑霓虹战术弹窗 vs 浅白操作系统级高对比度弹窗材质',
        description: 'Compares dark neon and crisp white dialog surfaces side-by-side.',
        descriptionZh: '同屏对比深色科幻发光对话框与纯白浅色系统提示框两种主题表面。',
        attrs: ['dark glow vs light paper <dialog>'],
        height: 136,
        css: `.slot { position:relative; height:96px; border-radius:8px; background:#090d16; }
              dialog { position:absolute; inset:10px 12px; margin:0; width:auto; border-radius:9px; padding:9px 12px; }`,
        bodyHtml: `<div class="sp-grid-2">
          <div class="slot"><dialog open style="background:#12061f;color:#fae8ff;border:1.5px solid #d946ef;box-shadow:0 0 14px rgba(217,70,239,0.3);"><strong>Cyber Alert</strong><div class="sp-caption" style="color:#f0abfc;">Warp drive ready</div></dialog></div>
          <div class="slot"><dialog open style="background:#f8fafc;color:#0f172a;border:1px solid #cbd5e1;box-shadow:0 8px 20px rgba(0,0,0,0.4);"><strong>System Notice</strong><div style="font-size:10px;color:#475569;margin-top:3px;">Profile synced</div></dialog></div>
        </div>`,
      },
      {
        id: 'dialog-four-fonts',
        propDim: 'typography',
        title: '04 · Multi-Font Boss Warning <dialog open> (Antonio Title + Sans Body + OCR Timer)',
        titleZh: '04 · 多字体混排战术倒计时弹窗 (Antonio 警报大字 + Sans 说明 + OCR 倒计时)',
        description:
          'Combines Antonio display typography and OCR-A countdown inside <dialog open>.',
        descriptionZh: '在 <dialog open> 内混排三套真实 TTF 字体构建比赛就绪倒计时弹窗。',
        attrs: ['Antonio + Sans + OCR-A in <dialog>'],
        height: 134,
        bodyHtml: `<div style="position:relative;height:98px;">
          <dialog open style="position:relative;margin:0;width:100%;background:#131b2e;color:#f8fafc;border:1.5px solid #facc15;border-radius:10px;padding:10px 14px;">
            <div style="display:flex;justify-content:space-between;align-items:baseline;">
              <span style="font-family:'Antonio',sans-serif;font-size:20px;font-weight:700;color:#fde047;">MATCH FOUND — ARENA 07</span>
              <span style="font-family:'DejaVu Sans Mono',monospace;font-size:13px;color:#4ade80;">00:09</span>
            </div>
            <div style="font-size:11px;color:#cbd5e1;margin-top:4px;">10 / 10 Pilots connected. Confirm loadout before launch.</div>
          </dialog>
        </div>`,
      },
      {
        id: 'dialog-confirm-form-method',
        propDim: 'composition',
        title:
          '05 · Practical Confirmation <dialog open> With <form method="dialog"> Footer Buttons',
        titleZh: '05 · 实战确认对话框 (<dialog open> 内嵌 <form method="dialog"> 取消/确认操作栏)',
        description:
          'Standard HTML pattern combining <dialog open> and <form method="dialog"> button bar.',
        descriptionZh:
          '检验标准 HTML 原生弹窗关闭表单 <form method="dialog"> 与双按钮底部对齐布局。',
        attrs: ['<form method="dialog">'],
        height: 142,
        bodyHtml: `<div style="position:relative;height:106px;">
          <dialog open style="position:relative;margin:0;width:100%;background:#0f172a;color:#f8fafc;border:1.5px solid #38bdf8;border-radius:10px;padding:10px 14px;">
            <div style="font-weight:700;font-size:13px;">Overwrite Graphics Preset?</div>
            <div class="sp-caption">Unsaved shader tweaks in Slot #2 will be replaced.</div>
            <form method="dialog" style="margin-top:8px;display:flex;justify-content:flex-end;gap:8px;">
              <button value="cancel" style="padding:5px 11px;border-radius:6px;background:#1e293b;border:1px solid #475569;color:#cbd5e1;font-size:11px;">Cancel</button>
              <button value="confirm" style="padding:5px 12px;border-radius:6px;background:#2563eb;border:1px solid #60a5fa;color:#fff;font-weight:700;font-size:11px;">Confirm Save</button>
            </form>
          </dialog>
        </div>`,
      },
    ],
  },
];
