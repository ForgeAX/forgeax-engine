import type { AtlasPage } from './atlas-types.ts';

function makeTableSectionPage(
  tag: 'thead' | 'tbody' | 'tfoot',
  nameZh: string,
  roleEn: string,
  accent: string,
): AtlasPage {
  return {
    id: `tag-${tag}`,
    dimension: 'html',
    badge: `<${tag}>`,
    title: `Table ${roleEn} (<${tag}>) — Row Grouping, Borders, Sticky/Zebra & Fonts`,
    titleZh: `<${tag}> ${nameZh} — 语义行分组、源顺序重排、边框折叠、斑马纹与四字体排版`,
    subtitle: `5 blocks dedicated specifically to <${tag}>: semantic table ordering, multi-row grouping, border-collapse interactions, themed surface fills, and 4-font numeric alignment.`,
    subtitleZh: `5 组独立专页测试：专门检验 <${tag}> 的表格分区自动排序、多行分组边框、主题底色、伪类选择及四套字体数据排版！`,
    section: 'html-table',
    tags: [tag, 'table', 'tr', 'th', 'td'],
    defaultDisplay: `table-${tag === 'thead' ? 'header' : tag === 'tfoot' ? 'footer' : 'row'}-group`,
    attributes: [`<${tag}>`, 'border-collapse', 'background', 'vertical-align', ':nth-child'],
    specimens: [
      {
        id: `${tag}-ordering-semantics`,
        propDim: 'props',
        title: `01 · Table Section Ordering — <${tag}> Structural Placement Inside <table>`,
        titleZh: `01 · <${tag}> 在表格中的结构位置与 DOM 源顺序自动归位验证`,
        description: `Even if <tfoot> appears before <tbody> in HTML source, table layout places thead top, tbody middle, tfoot bottom.`,
        descriptionZh: `即使 HTML 源码中将 <tfoot> 写在 <tbody> 之前，标准表格布局也会严格按 thead -> tbody -> tfoot 垂直排列！`,
        attrs: ['table-header-group', 'table-row-group', 'table-footer-group'],
        height: 138,
        css: `table { width:100%; border-collapse:collapse; font-size:11px; }
              th, td { border:1px solid #334155; padding:5px 8px; text-align:left; }
              ${tag} { background:#172554; color:${accent}; font-weight:700; }`,
        bodyHtml: `<table>
          <thead><tr><th>Squad</th><th>Score</th></tr></thead>
          <tfoot><tr><td>Total Summary (tfoot)</td><td>2,450</td></tr></tfoot>
          <tbody><tr><td>Alpha Wing (tbody)</td><td>1,250</td></tr><tr><td>Bravo Wing (tbody)</td><td>1,200</td></tr></tbody>
        </table>`,
      },
      {
        id: `${tag}-multi-row-states`,
        propDim: 'states',
        title: `02 · Multi-Row <${tag}> With :first-child / :nth-child(even) Zebra Striping`,
        titleZh: `02 · 多行 <${tag}> 内部 :first-child 与 :nth-child(even) 奇偶斑马纹状态`,
        description: `Tests structural pseudo-classes scoped strictly to rows inside <${tag}>.`,
        descriptionZh: `检验结构伪类 ${tag} tr:nth-child(even) 在分区内部独立计数着色的准确性。`,
        attrs: [`${tag} tr:nth-child(even)`, `${tag} tr:first-child`],
        height: 136,
        css: `table { width:100%; border-collapse:collapse; font-size:11px; }
              td, th { padding:5px 8px; border:1px solid #28354f; }
              ${tag} tr:nth-child(odd) { background:#131b2e; }
              ${tag} tr:nth-child(even) { background:#1e293b; color:${accent}; }`,
        bodyHtml: `<table>
          <${tag}>
            <tr><td>${tag.toUpperCase()} Row #1 (odd)</td><td>100%</td></tr>
            <tr><td>${tag.toUpperCase()} Row #2 (even highlight)</td><td>98.4%</td></tr>
            <tr><td>${tag.toUpperCase()} Row #3 (odd)</td><td>99.1%</td></tr>
          </${tag}>
        </table>`,
      },
      {
        id: `${tag}-border-spacing-box`,
        propDim: 'size-box',
        title: `03 · Section Divider Borders (border-collapse vs Separate border-spacing: 6px)`,
        titleZh: `03 · <${tag}> 分区粗分割边框 (border-collapse 合并 vs border-spacing 独立间距)`,
        description: `Compares section-level top/bottom thick divider rules under collapsed vs separated table models.`,
        descriptionZh: `对比合并边框模式下 <${tag}> 的 2px 分区分割线与分离单元格间距模式的几何差异。`,
        attrs: ['border-collapse: collapse', 'border-spacing: 5px'],
        height: 132,
        css: `table { width:100%; font-size:10.5px; }
              td, th { padding:5px 7px; background:#131b2e; border:1px solid #334155; }`,
        bodyHtml: `<div class="sp-grid-2">
          <table style="border-collapse:collapse;"><${tag} style="border-top:2px solid ${accent};border-bottom:2px solid ${accent};"><tr><td>Collapsed</td><td>2px bar</td></tr></${tag}></table>
          <table style="border-collapse:separate;border-spacing:5px;"><${tag}><tr><td style="border-color:${accent};">Separate</td><td>5px gap</td></tr></${tag}></table>
        </div>`,
      },
      {
        id: `${tag}-color-surfaces`,
        propDim: 'color-surface',
        title: `04 · Gradient Header/Footer Band & High-Contrast Light Table <${tag}>`,
        titleZh: `04 · <${tag}> 渐变背景横幅与高对比度浅白表格主题对比`,
        description: `Applies row/group background fills and contrasting light-paper table surfaces.`,
        descriptionZh: `对比深色霓虹渐变横幅与纯白纸面高对比度主题在 <${tag}> 上的背景绘制范围。`,
        attrs: ['linear-gradient row', 'light theme table'],
        height: 126,
        bodyHtml: `<div class="sp-grid-2">
          <table style="width:100%;border-collapse:collapse;font-size:11px;">
            <${tag} style="background:linear-gradient(90deg,#1d4ed8,#7c3aed);color:#fff;font-weight:700;"><tr><td style="padding:7px;">Gradient</td><td style="padding:7px;">Band</td></tr></${tag}>
          </table>
          <table style="width:100%;border-collapse:collapse;font-size:11px;background:#f8fafc;color:#0f172a;">
            <${tag} style="background:#e2e8f0;font-weight:700;"><tr><td style="padding:7px;border:1px solid #cbd5e1;">Light</td><td style="padding:7px;border:1px solid #cbd5e1;">Surface</td></tr></${tag}>
          </table>
        </div>`,
      },
      {
        id: `${tag}-four-fonts`,
        propDim: 'typography',
        title: `05 · 4 Font Families & Numeric Right Alignment Inside <${tag}>`,
        titleZh: `05 · <${tag}> 内四套真实字体切换与财务/战绩数字右对齐`,
        description: `Renders Sans, DejaVu Mono, Antonio Bold, and OCR-A columns inside <${tag}>.`,
        descriptionZh: `在 <${tag}> 单元格中同排对比四套真实 TTF 字体的行高撑开与基线对齐。`,
        attrs: ['4 font families in table group'],
        height: 120,
        css: `table { width:100%; border-collapse:collapse; } td { border:1px solid #334155; padding:6px 8px; background:#131b2e; }`,
        bodyHtml: `<table><${tag}><tr>
          <td style="font-family:'DejaVu Sans',sans-serif;font-weight:700;">Sans</td>
          <td style="font-family:'DejaVu Sans Mono',monospace;color:#7dd3fc;">0x4F2A</td>
          <td style="font-family:'Antonio',sans-serif;font-size:15px;font-weight:700;color:#fde047;">SEASON IX</td>
          <td style="font-family:'DejaVu Sans Mono',monospace;font-size:11px;color:#86efac;text-align:right;">99.8%</td>
        </tr></${tag}></table>`,
      },
    ],
  };
}

export const SPEC_HTML_TABLE: readonly AtlasPage[] = [
  {
    id: 'tag-table',
    dimension: 'html',
    badge: '<table>',
    title:
      'Table Root (<table>) — table-layout: auto vs fixed, Border Collapse, Spacing & Leaderboards',
    titleZh: '<table> 表格根容器 — auto/fixed 列宽算法、边框合并/分离、圆角裁剪与排行榜实战',
    subtitle:
      '6 blocks isolating table-layout: auto vs fixed, border-collapse vs border-spacing, empty-cells, rounded card clipping, 4-font typography, and esports scoreboard.',
    subtitleZh:
      '6 组独立专页测试：逐项对比 auto 与 fixed 列宽算法、border-collapse 合并与分离间距、空单元格显隐、圆角外框裁切、四套字体及电竞计分板！',
    section: 'html-table',
    tags: ['table', 'tr', 'th', 'td'],
    defaultDisplay: 'table',
    attributes: [
      'table-layout: auto|fixed',
      'border-collapse',
      'border-spacing',
      'empty-cells',
      'width',
    ],
    specimens: [
      {
        id: 'table-layout-auto-vs-fixed',
        propDim: 'props',
        title:
          '01 · table-layout: auto (Content-Driven Widths) vs table-layout: fixed (Equal 50/50 Split)',
        titleZh:
          '01 · 列宽算法对比：table-layout: auto (按内容长短分配) vs fixed (严格均分 50%/50%)',
        description:
          'Feeds identical uneven cell text into auto vs fixed tables to expose column width distribution.',
        descriptionZh:
          '输入完全相同的悬殊长短文本，直观对比 auto 按内容撑宽与 fixed 严格按首行均分 50/50 列宽！',
        attrs: ['table-layout: auto', 'table-layout: fixed'],
        height: 132,
        css: `table { width:100%; border-collapse:collapse; font-size:10.5px; }
              td { border:1px solid #38bdf8; padding:6px; background:#131b2e; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }`,
        bodyHtml: `<div class="sp-grid-2">
          <div><table style="table-layout:auto;"><tr><td>ID</td><td>Long Content Pushes Auto Column Wide</td></tr></table><div class="sp-caption">table-layout: auto</div></div>
          <div><table style="table-layout:fixed;"><tr><td>ID (50%)</td><td>Fixed 50% Truncates cleanly...</td></tr></table><div class="sp-caption">table-layout: fixed</div></div>
        </div>`,
      },
      {
        id: 'table-collapse-vs-separate',
        propDim: 'size-box',
        title: '02 · border-collapse: collapse vs separate + Asymmetric border-spacing: 10px 4px',
        titleZh:
          '02 · 边框模型对比：collapse 单线合并 vs separate + 非对称间距 (水平 10px 垂直 4px)',
        description:
          'Compares shared 1px collapsed grid lines against separated cards with 10px/4px spacing.',
        descriptionZh:
          '对比经典单像素合并网格线与 border-collapse: separate 下水平 10px、垂直 4px 的独立矩阵块。',
        attrs: [
          'border-collapse: collapse',
          'border-collapse: separate',
          'border-spacing: 10px 4px',
        ],
        height: 136,
        css: `table { width:100%; font-size:11px; } td { padding:5px 8px; background:#131b2e; border:1.5px solid #3b82f6; }`,
        bodyHtml: `<div class="sp-grid-2">
          <table style="border-collapse:collapse;"><tr><td>A1</td><td>B1</td></tr><tr><td>A2</td><td>B2</td></tr></table>
          <table style="border-collapse:separate;border-spacing:10px 4px;"><tr><td style="border-radius:5px;">A1</td><td style="border-radius:5px;">B1</td></tr><tr><td style="border-radius:5px;">A2</td><td style="border-radius:5px;">B2</td></tr></table>
        </div>`,
      },
      {
        id: 'table-empty-cells-probe',
        propDim: 'states',
        title: '03 · empty-cells: show vs empty-cells: hide Under Separate Border Model',
        titleZh: '03 · 空单元格渲染策略 (empty-cells: show 保留边框背景 vs hide 隐藏空槽)',
        description:
          'Tests whether empty <td></td> slots paint borders/backgrounds when empty-cells: hide is set.',
        descriptionZh:
          '在分离边框表格中留出空 <td></td>，检验 empty-cells: show 与 hide 对空槽边框的显隐控制。',
        attrs: ['empty-cells: show', 'empty-cells: hide'],
        height: 128,
        css: `table { width:100%; border-collapse:separate; border-spacing:5px; font-size:11px; }
              td { padding:6px; background:#172554; border:1.5px solid #38bdf8; }`,
        bodyHtml: `<div class="sp-grid-2">
          <table style="empty-cells:show;"><tr><td>Show</td><td></td></tr></table>
          <table style="empty-cells:hide;"><tr><td>Hide -></td><td></td></tr></table>
        </div>`,
      },
      {
        id: 'table-rounded-surface-themes',
        propDim: 'color-surface',
        title: '04 · Rounded Card-Wrapped Table vs High-Contrast Light Data Grid',
        titleZh: '04 · 现代圆角外框裁切暗黑数据表 vs 浅白高对比度报表主题',
        description:
          'Tests overflow: hidden rounded wrapper clipping around collapsed and light tables.',
        descriptionZh: '对比现代设计系统常用的圆角外框暗色表格与纯白高对比度商务报表主题。',
        attrs: ['border-radius + overflow: hidden', 'light data grid'],
        height: 132,
        bodyHtml: `<div class="sp-grid-2">
          <div style="border-radius:9px;overflow:hidden;border:1px solid #38bdf8;">
            <table style="width:100%;border-collapse:collapse;font-size:11px;">
              <tr style="background:#172554;color:#7dd3fc;font-weight:700;"><td style="padding:6px 8px;">Node</td><td style="padding:6px 8px;">Ping</td></tr>
              <tr style="background:#131b2e;"><td style="padding:6px 8px;">Tokyo</td><td style="padding:6px 8px;color:#4ade80;">18ms</td></tr>
            </table>
          </div>
          <div style="border-radius:9px;overflow:hidden;border:1px solid #94a3b8;">
            <table style="width:100%;border-collapse:collapse;font-size:11px;background:#f8fafc;color:#0f172a;">
              <tr style="background:#e2e8f0;font-weight:700;"><td style="padding:6px 8px;">Asset</td><td style="padding:6px 8px;">Size</td></tr>
              <tr><td style="padding:6px 8px;">ui.wasm</td><td style="padding:6px 8px;">4.2MB</td></tr>
            </table>
          </div>
        </div>`,
      },
      {
        id: 'table-inline-table-and-fonts',
        propDim: 'typography',
        title: '05 · display: inline-table Side-by-Side Flow & 4 Loaded Font Families',
        titleZh: '05 · display: inline-table 行内表格并排流与四套字体混排',
        description:
          'Places two inline-tables on a single text baseline using Antonio, Mono, Sans, and OCR-A.',
        descriptionZh:
          '检验 display: inline-table 让两个迷你表格如同文字一般同行排列，并混排四套真实字体。',
        attrs: ['display: inline-table', '4 font families'],
        height: 120,
        css: `table { display:inline-table; border-collapse:collapse; vertical-align:middle; margin-right:10px; }
              td { border:1px solid #38bdf8; padding:5px 9px; background:#131b2e; }`,
        bodyHtml: `<div class="sp-card">
          <table><tr><td style="font-family:'Antonio',sans-serif;font-size:16px;font-weight:700;color:#fde047;">TEAM A</td><td style="font-family:'DejaVu Sans Mono',monospace;color:#4ade80;">16</td></tr></table>
          <span>vs</span>
          <table style="margin-left:10px;"><tr><td style="font-family:'DejaVu Sans',sans-serif;font-weight:700;">Team B</td><td style="font-family:'DejaVu Sans Mono',monospace;color:#7dd3fc;">14</td></tr></table>
        </div>`,
      },
      {
        id: 'table-esports-scoreboard',
        propDim: 'composition',
        title: '06 · Practical 5-Column Esports Match Scoreboard (K / D / A / Rating)',
        titleZh: '06 · 实战五列电竞战绩计分板 (选手名 + K/D/A + 胶囊评分徽章)',
        description:
          'Full practical leaderboard combining header styling, zebra rows, right-aligned stats, and pill badges.',
        descriptionZh: '综合表头着色、奇偶行区分、等宽数值右对齐与 MVP 胶囊徽章构建完整战绩表。',
        attrs: ['5-column leaderboard'],
        height: 146,
        css: `table { width:100%; border-collapse:collapse; font-size:11px; }
              th { background:#172554; color:#7dd3fc; padding:5px 8px; text-align:left; border-bottom:2px solid #38bdf8; }
              td { padding:5px 8px; border-bottom:1px solid #26334d; background:#131b2e; }
              .num { text-align:right; font-family:'DejaVu Sans Mono',monospace; }`,
        bodyHtml: `<table>
          <thead><tr><th>Pilot</th><th class="num">K</th><th class="num">D</th><th class="num">A</th><th class="num">Rating</th></tr></thead>
          <tbody>
            <tr><td><strong>Valkyrie_09</strong> <span class="sp-pill">MVP</span></td><td class="num">24</td><td class="num">3</td><td class="num">11</td><td class="num" style="color:#4ade80;">1.84</td></tr>
            <tr><td>Phantom_X</td><td class="num">17</td><td class="num">8</td><td class="num">9</td><td class="num" style="color:#93c5fd;">1.31</td></tr>
          </tbody>
        </table>`,
      },
    ],
  },
  {
    id: 'tag-caption',
    dimension: 'html',
    badge: '<caption>',
    title:
      'Table Caption (<caption>) — Top vs Bottom caption-side, Styling & Blitz Divergence Probe',
    titleZh:
      '<caption> 表格标题标签 — 顶置/底置 (caption-side)、边框徽章、四字体与 Blitz 缺失差异探针',
    subtitle:
      '5 blocks dedicated specifically to <caption>: directly exposes Blitz engine <caption> rendering divergence across top/bottom caption-side, box sizing, surfaces, and typography!',
    subtitleZh:
      '5 组独立专页测试（直接命中并可视化 Blitz 引擎忽略 <caption> 的真实渲染缺陷！）：覆盖 caption-side: top/bottom、盒模型内边距、配色横幅与四套字体标题！',
    section: 'html-table',
    tags: ['caption', 'table', 'tr', 'td'],
    defaultDisplay: 'table-caption',
    attributes: [
      'caption-side: top',
      'caption-side: bottom',
      'text-align',
      'background',
      'padding',
    ],
    specimens: [
      {
        id: 'caption-top-vs-bottom',
        propDim: 'props',
        title: '01 · caption-side: top (Default) vs caption-side: bottom Engine Divergence Probe',
        titleZh: '01 · caption-side: top (默认顶置) vs bottom (底置表注) 双引擎像素差异直击',
        description:
          'Directly reveals whether the table layout engine renders top and bottom <caption> boxes!',
        descriptionZh:
          '高价值引擎探针：浏览器在表格上方/下方精确渲染 <caption>，可直观对比 Blitz 当前对 table-caption 的支持差异！',
        attrs: ['caption-side: top', 'caption-side: bottom'],
        height: 142,
        css: `table { width:100%; border-collapse:collapse; font-size:11px; }
              caption { padding:5px 8px; background:#1e3a8a; color:#fef08a; font-weight:700; border:1px solid #60a5fa; }
              td { padding:6px 8px; border:1px solid #334155; background:#131b2e; }`,
        bodyHtml: `<div class="sp-grid-2">
          <table><caption style="caption-side:top;">TOP CAPTION</caption><tr><td>Row A</td><td>100</td></tr></table>
          <table><caption style="caption-side:bottom;background:#3b0764;border-color:#c084fc;">BOTTOM CAPTION</caption><tr><td>Row B</td><td>200</td></tr></table>
        </div>`,
      },
      {
        id: 'caption-text-alignment',
        propDim: 'size-box',
        title: '02 · Caption Text Alignment (Center Default vs Left Editorial vs Right Index)',
        titleZh: '02 · <caption> 水平对齐与宽度匹配 (默认居中 vs 左对齐眉题 vs 右对齐编号)',
        description:
          'Tests caption box width matching parent table width across 3 text-align modes.',
        descriptionZh: '验证 <caption> 盒宽度严格对齐下方表格总宽，并对比左、中、右三种标题对齐。',
        attrs: ['text-align: left | center | right'],
        height: 134,
        css: `table { width:100%; border-collapse:collapse; font-size:10.5px; }
              caption { padding:4px 6px; color:#7dd3fc; font-weight:700; background:#172554; margin-bottom:3px; border-radius:4px; }
              td { border:1px solid #334155; padding:5px; background:#131b2e; }`,
        bodyHtml: `<div class="sp-grid-3">
          <table><caption style="text-align:left;">Left Title</caption><tr><td>C1</td></tr></table>
          <table><caption style="text-align:center;">Centered</caption><tr><td>C2</td></tr></table>
          <table><caption style="text-align:right;">Tbl #03</caption><tr><td>C3</td></tr></table>
        </div>`,
      },
      {
        id: 'caption-banner-surfaces',
        propDim: 'color-surface',
        title: '03 · Flush Rounded Top Header Banner <caption> Attached to Data Grid',
        titleZh: '03 · 圆角渐变卡片顶栏式 <caption> 与表格主体无缝衔接',
        description:
          'Styles <caption> with top rounded corners (8px 8px 0 0) flush above table headers.',
        descriptionZh: '将 <caption> 塑造成上圆角渐变标题横幅，与下方数据网格零缝隙拼接。',
        attrs: ['border-radius: 8px 8px 0 0', 'linear-gradient'],
        height: 132,
        bodyHtml: `<table style="width:100%;border-collapse:collapse;font-size:11px;">
          <caption style="padding:7px 12px;background:linear-gradient(90deg,#2563eb,#06b6d4);color:#fff;font-weight:700;border-radius:8px 8px 0 0;text-align:left;">
            Season IX Telemetry Summary (Flush Banner Caption)
          </caption>
          <tr><td style="padding:6px 12px;border:1px solid #334155;background:#131b2e;">Frame Budget</td><td style="padding:6px 12px;border:1px solid #334155;background:#131b2e;color:#4ade80;">16.67 ms</td></tr>
        </table>`,
      },
      {
        id: 'caption-four-fonts',
        propDim: 'typography',
        title: '04 · Multi-Font Table Captions (Antonio Display + OCR-A Subtitle)',
        titleZh: '04 · 多字体混排 <caption> (Antonio 窄体主标题 + OCR-A 编号副标)',
        description: 'Tests custom font families and font weights inside <caption>.',
        descriptionZh: '在 <caption> 内混排 Antonio 大标题与 OCR-A 报表编号。',
        attrs: ['Antonio 700 + DejaVu Sans Mono'],
        height: 128,
        bodyHtml: `<table style="width:100%;border-collapse:collapse;">
          <caption style="padding:5px 10px;background:#131b2e;border:1px solid #38bdf8;border-bottom:0;text-align:left;">
            <span style="font-family:'Antonio',sans-serif;font-size:17px;font-weight:700;color:#fde047;">SERVER CLUSTER MATRIX</span>
            <span style="font-family:'DejaVu Sans Mono',monospace;font-size:10px;color:#7dd3fc;margin-left:10px;">REV_2026.12</span>
          </caption>
          <tr><td style="padding:6px 10px;border:1px solid #38bdf8;background:#090d16;">US-West</td><td style="padding:6px 10px;border:1px solid #38bdf8;background:#090d16;">Online</td></tr>
        </table>`,
      },
      {
        id: 'caption-rich-flex-toolbar',
        propDim: 'composition',
        title: '05 · Rich <caption> Containing Title + Status Pill Badges',
        titleZh: '05 · 内嵌胶囊状态徽章与统计计数的复合 <caption>',
        description: 'Embeds inline badge pills inside <caption>.',
        descriptionZh: '在 <caption> 内嵌状态徽章与统计数字，检验复杂子节点渲染。',
        attrs: ['nested <span> pills in <caption>'],
        height: 128,
        bodyHtml: `<table style="width:100%;border-collapse:collapse;font-size:11px;">
          <caption style="padding:6px 10px;background:#172554;color:#f8fafc;text-align:left;border:1px solid #3b82f6;border-bottom:0;">
            <strong>Active Raids</strong> <span class="sp-pill" style="margin-left:8px;">12 Live</span>
          </caption>
          <tr><td style="padding:6px 10px;border:1px solid #334155;background:#131b2e;"> Citadel Gate</td><td style="padding:6px 10px;border:1px solid #334155;background:#131b2e;">8/8 Players</td></tr>
        </table>`,
      },
    ],
  },
  {
    id: 'tag-colgroup',
    dimension: 'html',
    badge: '<colgroup>',
    title: 'Table Column Group (<colgroup>) — span="N", Column Backgrounds, Widths & Borders',
    titleZh: '<colgroup> 表格列组标签 — span 跨列分组、整列批量底色、列宽分配与分区边框',
    subtitle:
      '5 blocks dedicated specifically to <colgroup>: <colgroup span="2"> without child <col>, grouped column background fills, width budgets, collapsed group borders, and comparison matrices.',
    subtitleZh:
      '5 组独立专页测试：专门检验 <colgroup span="2"> 无子标签批量列组、整组列背景色投影、宽度预算与列组分割粗边框！',
    section: 'html-table',
    tags: ['colgroup', 'col', 'table', 'tr', 'td'],
    defaultDisplay: 'table-column-group',
    attributes: ['span', 'background', 'width', 'border'],
    specimens: [
      {
        id: 'colgroup-span-attribute',
        propDim: 'props',
        title: '01 · Standalone <colgroup span="2"> Styling Multiple Columns Without Child <col>',
        titleZh: '01 · 仅用 <colgroup span="2"> (不含子 <col>) 一次性为两列批量注入背景与宽度',
        description:
          'HTML allows <colgroup span="2" style="background:..."> directly when no child <col> exists.',
        descriptionZh:
          '检验 HTML 规范特性：不含子 <col> 时，<colgroup span="2"> 直接控制连续两列的背景与默认列宽！',
        attrs: ['<colgroup span="2">', 'column-group background'],
        height: 132,
        css: `table { width:100%; border-collapse:collapse; font-size:11px; }
              td { border:1px solid #334155; padding:6px 8px; }`,
        bodyHtml: `<table>
          <colgroup span="1" style="background:#172554;width:90px;"></colgroup>
          <colgroup span="2" style="background:#052e16;"></colgroup>
          <tr><td>Metric</td><td>CPU Pass</td><td>GPU Pass</td></tr>
          <tr><td>Frame P50</td><td>1.42 ms</td><td>0.88 ms</td></tr>
        </table>`,
      },
      {
        id: 'colgroup-collapsed-borders',
        propDim: 'size-box',
        title: '02 · Column-Group Vertical Divider Borders Under border-collapse: collapse',
        titleZh: '02 · border-collapse: collapse 模式下 <colgroup> 组间垂直粗分割线',
        description:
          'Draws thick vertical boundaries around logical column groups via border on <colgroup>.',
        descriptionZh: '在合并边框模式下直接给 <colgroup> 设置 2px 彩色边框，框出逻辑指标组边界。',
        attrs: ['colgroup { border: 2px solid #38bdf8 }'],
        height: 132,
        css: `table { width:100%; border-collapse:collapse; font-size:11px; }
              td { border:1px solid #28354f; padding:6px 8px; }`,
        bodyHtml: `<table>
          <colgroup style="border:2px solid #38bdf8;background:#131b2e;"><col></colgroup>
          <colgroup span="2" style="border:2px solid #a855f7;background:#1f1137;"></colgroup>
          <tr><td>Build</td><td>Size</td><td>Gzip</td></tr>
          <tr><td>v2.4.0</td><td>412 KB</td><td>128 KB</td></tr>
        </table>`,
      },
      {
        id: 'colgroup-visibility-collapse',
        propDim: 'states',
        title: '03 · visibility: collapse on <colgroup> Dynamic Column Hiding Probe',
        titleZh: '03 · <colgroup style="visibility: collapse"> 整组列动态折叠隐藏探针',
        description:
          'CSS Tables spec defines visibility: collapse on colgroup/col to hide entire columns cleanly.',
        descriptionZh:
          '高阶 CSS 表格探针：对中间列组施加 visibility: collapse，检验浏览器与 Blitz 是否支持整列无痕隐藏！',
        attrs: ['visibility: collapse'],
        height: 126,
        css: `table { width:100%; border-collapse:collapse; font-size:11px; }
              td { border:1px solid #38bdf8; padding:6px 8px; background:#131b2e; }`,
        bodyHtml: `<table>
          <colgroup><col></colgroup>
          <colgroup style="visibility:collapse;"><col></colgroup>
          <colgroup><col></colgroup>
          <tr><td>Col 1 Visible</td><td>Col 2 Collapsed!</td><td>Col 3 Visible</td></tr>
        </table>`,
      },
      {
        id: 'colgroup-tier-comparison-themes',
        propDim: 'color-surface',
        title: '04 · Pricing / Edition Feature Matrix Highlighting Recommended <colgroup>',
        titleZh: '04 · 版本特性对比表通过 <colgroup> 整列高亮推荐旗舰版',
        description:
          'Highlights an entire vertical edition column from header to footer via <colgroup>.',
        descriptionZh:
          '无需在每个 <td> 重复写类名，仅通过一个 <colgroup> 从表头到表尾纵向点亮旗舰版整列底色。',
        attrs: ['highlighted edition <colgroup>'],
        height: 136,
        css: `table { width:100%; border-collapse:collapse; font-size:11px; text-align:center; }
              th, td { border:1px solid #334155; padding:5px 8px; }`,
        bodyHtml: `<table>
          <colgroup style="background:#0f172a;text-align:left;"></colgroup>
          <colgroup style="background:#131b2e;"></colgroup>
          <colgroup style="background:#1e1b4b;border:2px solid #818cf8;"></colgroup>
          <tr><th>Feature</th><th>Indie</th><th style="color:#c084fc;">Studio Pro ★</th></tr>
          <tr><td>WASM SIMD</td><td>Yes</td><td>Yes + Threads</td></tr>
          <tr><td>GPU Cache</td><td>64 MB</td><td>512 MB</td></tr>
        </table>`,
      },
      {
        id: 'colgroup-width-ratios',
        propDim: 'composition',
        title: '05 · Multi-<colgroup> Fixed + Percentage Column Budget (80px + 60% + 40%)',
        titleZh: '05 · 多 <colgroup> 混合固定像素与百分比列宽预算',
        description: 'Combines fixed 80px ID colgroup with proportional percentage data colgroups.',
        descriptionZh: '组合左侧固定 80px 索引列组与右侧按比例伸缩的数据列组。',
        attrs: ['width: 80px', 'width: 55%', 'width: 45%'],
        height: 124,
        css: `table { width:100%; table-layout:fixed; border-collapse:collapse; font-size:11px; }
              td { border:1px solid #334155; padding:6px 8px; }`,
        bodyHtml: `<table>
          <colgroup style="width:80px;background:#172554;"></colgroup>
          <colgroup><col style="width:60%;background:#131b2e;"><col style="width:40%;background:#052e16;"></colgroup>
          <tr><td>#01</td><td>60% Primary Track</td><td>40% Metric</td></tr>
        </table>`,
      },
    ],
  },
  {
    id: 'tag-col',
    dimension: 'html',
    badge: '<col>',
    title: 'Table Column (<col>) — Per-Column Width, Background Layering & CSS Property Limits',
    titleZh: '<col> 表格单列定义标签 — 逐列精确控宽、列背景层级与规范支持属性边界',
    subtitle:
      '5 blocks dedicated specifically to <col>: per-column px/% widths, <col span="2">, cell-over-col background painting order, CSS 2.1 allowed-property probe (color ignored on <col>!), and HUD tables.',
    subtitleZh:
      '5 组独立专页测试：检验 <col> 逐列像素/百分比控宽、span 属性、td 背景覆盖 col 背景的绘制顺序，以及 CSS 规范限制（<col> 不继承文字 color）一致性探针！',
    section: 'html-table',
    tags: ['col', 'colgroup', 'table', 'tr', 'td'],
    defaultDisplay: 'table-column',
    attributes: ['span', 'width', 'background', 'border', 'CSS 2.1 col property limit'],
    specimens: [
      {
        id: 'col-exact-widths',
        propDim: 'size-box',
        title: '01 · Per-Column Width Allocation (<col style="width:60px"> · 220px · auto)',
        titleZh: '01 · 逐列精确宽度控制 (60px 序号列 · 220px 主名称列 · 自适应余量列)',
        description:
          'Controls column widths cleanly from a single <colgroup><col> header without touching <td>.',
        descriptionZh:
          '无需污染任何 <td> 样式，完全通过顶部三个 <col> 标签精确锁定整张表格的列宽比例。',
        attrs: ['<col style="width:60px">', '<col style="width:220px">'],
        height: 124,
        css: `table { width:100%; table-layout:fixed; border-collapse:collapse; font-size:11px; }
              td { border:1px solid #38bdf8; padding:6px 8px; background:#131b2e; }`,
        bodyHtml: `<table>
          <colgroup><col style="width:60px;"><col style="width:220px;"><col></colgroup>
          <tr><td>01</td><td>220px Fixed Column</td><td>Auto Remainder</td></tr>
        </table>`,
      },
      {
        id: 'col-span-and-backgrounds',
        propDim: 'color-surface',
        title:
          '02 · Per-Column Tints & <col span="2"> Background Painting Behind Transparent Cells',
        titleZh: '02 · 逐列专属底色与 <col span="2"> 跨双列底层背景着色',
        description: 'Paints distinct column backgrounds behind transparent <td> cells.',
        descriptionZh: '在透明 <td> 下方通过三个 <col> 绘制冰蓝、暗紫与翠绿垂直色带。',
        attrs: ['<col span="2">', 'column background painting'],
        height: 128,
        css: `table { width:100%; border-collapse:collapse; font-size:11px; }
              td { border:1px solid #334155; padding:6px 8px; }`,
        bodyHtml: `<table>
          <colgroup>
            <col style="background:#172554;">
            <col span="2" style="background:#2e1065;">
            <col style="background:#052e16;">
          </colgroup>
          <tr><td>Col 1</td><td>Span A</td><td>Span B</td><td>Col 4</td></tr>
          <tr><td>Row 2</td><td>Violet</td><td>Violet</td><td>Emerald</td></tr>
        </table>`,
      },
      {
        id: 'col-paint-layer-precedence',
        propDim: 'states',
        title:
          '03 · CSS Table 6-Layer Background Precedence (td > tr > tbody > col > colgroup > table)',
        titleZh: '03 · CSS 表格背景六层覆盖优先级验证 (td 覆盖 tr · tr 覆盖 col)',
        description:
          'Verifies standard W3C table background stacking order where cell/row opaque backgrounds paint over <col>.',
        descriptionZh:
          '验证 W3C 表格六层绘制顺序：<col> 提供列底色，特定 <tr> 或 <td> 声明背景时精准覆盖其上方。',
        attrs: ['W3C table paint order'],
        height: 132,
        css: `table { width:100%; border-collapse:collapse; font-size:11px; }
              td { border:1px solid #334155; padding:6px 8px; }`,
        bodyHtml: `<table>
          <colgroup><col style="background:#1e3a8a;"><col style="background:#064e3b;"></colgroup>
          <tr><td>Col Blue Shows</td><td>Col Green Shows</td></tr>
          <tr style="background:#701a75;"><td>tr Magenta Overrides Col</td><td style="background:#b45309;">td Amber Wins Top!</td></tr>
        </table>`,
      },
      {
        id: 'col-css21-spec-limit-probe',
        propDim: 'props',
        title:
          '04 · W3C CSS 2.1 §17.3 Conformance Probe — Text color & font-weight Ignored on <col>',
        titleZh: '04 · W3C 规范边界探针 — <col> 上设置 color 与 font-weight 按标准不向单元格继承',
        description:
          'Per CSS 2.1 §17.3, only border, background, width, and visibility apply to <col> — text color must NOT inherit from <col>!',
        descriptionZh:
          '专业级引擎合规探针：按 W3C 标准，<col> 仅接受背景/边框/宽度/可见性，写在 <col> 上的文字 color 绝不应污染单元格文字！',
        attrs: ['CSS 2.1 §17.3 <col> rule'],
        height: 122,
        css: `table { width:100%; border-collapse:collapse; font-size:11px; } td { border:1px solid #334155; padding:6px 8px; }`,
        bodyHtml: `<table>
          <colgroup><col style="background:#172554;color:#ff0055;font-weight:900;"><col style="background:#131b2e;"></colgroup>
          <tr><td>Bg applies; #ff0055 text ignored per spec</td><td>Control Column</td></tr>
        </table>`,
      },
      {
        id: 'col-bordered-comparison-strips',
        propDim: 'composition',
        title: '05 · Vertical Column Accent Borders Highlighting Active Benchmark Target Column',
        titleZh: '05 · 利用 <col> 边框在多引擎对比表中纵向框出当前目标引擎列',
        description: 'Frames column #2 with a bright cyan 2px column border.',
        descriptionZh: '通过第二个 <col> 的 2px 高亮边框纵向框选整列基准测试数据。',
        attrs: ['col { border: 2px solid #38bdf8 }'],
        height: 128,
        css: `table { width:100%; border-collapse:collapse; font-size:11px; } td { border:1px solid #28354f; padding:6px 8px; }`,
        bodyHtml: `<table>
          <colgroup><col style="background:#0f172a;"><col style="background:#172554;border:2px solid #38bdf8;"><col style="background:#0f172a;"></colgroup>
          <tr><td>Metric</td><td><strong>Blitz WASM</strong></td><td>Fallback</td></tr>
          <tr><td>Raster</td><td>2.1 ms</td><td>6.8 ms</td></tr>
        </table>`,
      },
    ],
  },
  makeTableSectionPage('thead', '表头行分组标签', 'Header Group', '#7dd3fc'),
  makeTableSectionPage('tbody', '表体数据行分组标签', 'Body Group', '#86efac'),
  makeTableSectionPage('tfoot', '表尾汇总行分组标签', 'Footer Group', '#fde047'),
  {
    id: 'tag-tr',
    dimension: 'html',
    badge: '<tr>',
    title:
      'Table Row (<tr>) — Collapsed Row Borders, Zebra Striping, Heights & Status Highlighting',
    titleZh: '<tr> 表格行标签 — 整行底色与边框、奇偶斑马纹、行高撑开、状态高亮与多字体对齐',
    subtitle:
      '5 blocks dedicated specifically to <tr>: collapsed row borders, :nth-child zebra/selected states, explicit row height & vertical alignment, status row themes, and 4-font baseline across cells.',
    subtitleZh:
      '5 组独立专页测试：专门检验 <tr> 整行合并边框、:nth-child 斑马纹与激活行、显式 height 行高、绿/黄/红状态行着色及同行四字体对齐！',
    section: 'html-table',
    tags: ['tr', 'table', 'td'],
    defaultDisplay: 'table-row',
    attributes: ['border-bottom', 'background', 'height', 'tr:nth-child(even)', 'data-selected'],
    specimens: [
      {
        id: 'tr-collapsed-row-borders',
        propDim: 'props',
        title: '01 · Horizontal Row Dividers Applied Directly on <tr> (border-collapse: collapse)',
        titleZh: '01 · 在合并边框表格中直接为 <tr> 施加底部分割线 (无竖线现代列表表)',
        description:
          'Modern clean table design: zero cell vertical borders, only 1px horizontal dividers on <tr>.',
        descriptionZh:
          '现代 Web 最常用的清爽表格写法：去除单元格竖线，直接在 <tr> 上绘制水平分割底线。',
        attrs: ['tr { border-bottom: 1px solid }'],
        height: 132,
        css: `table { width:100%; border-collapse:collapse; font-size:11px; }
              tr { border-bottom:1px solid #334155; background:#131b2e; }
              tr:first-child { border-top:2px solid #38bdf8; }
              td { padding:6px 10px; }`,
        bodyHtml: `<table>
          <tr><td>Row 01 · Clean Horizontal Rule</td><td style="text-align:right;color:#7dd3fc;">Ready</td></tr>
          <tr><td>Row 02 · Border on &lt;tr&gt; element</td><td style="text-align:right;color:#4ade80;">Active</td></tr>
        </table>`,
      },
      {
        id: 'tr-zebra-and-selected-state',
        propDim: 'states',
        title: '02 · Zebra Striping (:nth-child) & Active Selected Row ([aria-selected="true"])',
        titleZh: '02 · 奇偶交替斑马纹与 aria-selected="true" 当前选中高亮行',
        description:
          'Tests row-level state highlighting and left accent indicator via first-cell border.',
        descriptionZh: '对比偶数斑马行与选中高亮行（含首格左侧 3px 指示条）的状态反馈。',
        attrs: ['tr:nth-child(even)', 'tr[aria-selected="true"]'],
        height: 136,
        css: `table { width:100%; border-collapse:collapse; font-size:11px; }
              td { padding:5px 9px; }
              tr { background:#0f172a; }
              tr:nth-child(even) { background:#131b2e; }
              tr[aria-selected="true"] { background:#172554; color:#7dd3fc; font-weight:700; }
              tr[aria-selected="true"] td:first-child { border-left:3px solid #38bdf8; }`,
        bodyHtml: `<table>
          <tr><td>Slot 01 · Idle</td><td>64 MB</td></tr>
          <tr aria-selected="true"><td>Slot 02 · Selected Active Row</td><td>128 MB</td></tr>
          <tr><td>Slot 03 · Idle</td><td>32 MB</td></tr>
        </table>`,
      },
      {
        id: 'tr-explicit-heights',
        propDim: 'size-box',
        title: '03 · Compact (24px) vs Standard (36px) vs Tall Hero (52px) <tr> Heights',
        titleZh: '03 · <tr> 显式行高阶梯 (24px 紧凑 · 36px 标准 · 52px 宽敞行与垂直居中)',
        description: 'Verifies explicit height property respected directly on table-row elements.',
        descriptionZh:
          '验证直接对 <tr> 设置 height: 24px / 36px / 52px 时的行盒扩张与单元格默认垂直居中。',
        attrs: ['tr { height: 24px | 36px | 52px }'],
        height: 146,
        css: `table { width:100%; border-collapse:collapse; font-size:11px; } td { border:1px solid #334155; padding:0 10px; background:#131b2e; }`,
        bodyHtml: `<table>
          <tr style="height:22px;"><td>22px Compact Row</td><td>Dense log</td></tr>
          <tr style="height:34px;"><td>34px Standard Row</td><td>Default UI</td></tr>
          <tr style="height:48px;background:#172554;"><td><strong>48px Tall Hero Row</strong></td><td>Auto vertical middle</td></tr>
        </table>`,
      },
      {
        id: 'tr-semantic-alert-surfaces',
        propDim: 'color-surface',
        title: '04 · Semantic Log Severity Rows (Success Emerald · Warning Amber · Error Crimson)',
        titleZh: '04 · 监控日志行语义色板 (成功绿底 · 警告琥珀底 · 致命错误红底)',
        description: 'Colors entire table rows to represent build/telemetry severity states.',
        descriptionZh: '测试整行背景色与文字色继承在服务器状态监控表中的表现。',
        attrs: ['semantic row tints'],
        height: 132,
        css: `table { width:100%; border-collapse:collapse; font-size:11px; font-weight:700; } td { padding:6px 10px; border:1px solid rgba(255,255,255,0.12); }`,
        bodyHtml: `<table>
          <tr style="background:#052e16;color:#86efac;"><td>[PASS]</td><td>WASM Raster Check</td><td>0.0% Loss</td></tr>
          <tr style="background:#422006;color:#fde047;"><td>[WARN]</td><td>High Frame Jitter</td><td>15.9 ms</td></tr>
          <tr style="background:#4c0519;color:#fda4af;"><td>[FAIL]</td><td>Colspan Border Probe</td><td>Diverged</td></tr>
        </table>`,
      },
      {
        id: 'tr-mixed-fonts-row',
        propDim: 'typography',
        title: '05 · Single <tr> Aligning 4 Distinct Font Families & Sizes Across Sibling Cells',
        titleZh: '05 · 同一行 <tr> 内跨越四套不同字体与字号的垂直居中基线',
        description:
          'Tests row height auto-expansion when one cell uses 20px Antonio and siblings use 11px Mono/OCR.',
        descriptionZh:
          '当同一行首格使用 20px Antonio 大字而其余格使用 11px 等宽小字时，检验整行高度推导与垂直居中。',
        attrs: ['cross-cell font baseline/middle'],
        height: 118,
        css: `table { width:100%; border-collapse:collapse; } td { border:1px solid #38bdf8; padding:6px 10px; background:#131b2e; }`,
        bodyHtml: `<table><tr>
          <td style="font-family:'Antonio',sans-serif;font-size:20px;font-weight:700;color:#fde047;">RANK #1</td>
          <td style="font-family:'DejaVu Sans',sans-serif;">Valkyrie Prime</td>
          <td style="font-family:'DejaVu Sans Mono',monospace;font-size:11px;color:#7dd3fc;">ELO 2840</td>
          <td style="font-family:'DejaVu Sans Mono',monospace;font-size:11px;color:#4ade80;text-align:right;">WIN 74%</td>
        </tr></table>`,
      },
    ],
  },
  {
    id: 'tag-th',
    dimension: 'html',
    badge: '<th>',
    title:
      'Table Header Cell (<th>) — UA Bold/Center Defaults, scope, colspan Group Headers & Sort Pills',
    titleZh: '<th> 表头单元格 — 原生粗体居中默认样式、scope 行列头、跨列复合表头与排序指示器',
    subtitle:
      '5 blocks dedicated specifically to <th>: UA bold + centered default vs <td>, scope="col|row", multi-tier colspan/rowspan header matrix, dark/light surfaces, and sortable header typography.',
    subtitleZh:
      '5 组独立专页测试：重点检验 <th> 原生默认 font-weight: bold + text-align: center 与 <td> 的对比、scope="row" 左表头、双层跨列复合表头、配色与四字体！',
    section: 'html-table',
    tags: ['th', 'table', 'tr', 'td'],
    defaultDisplay: 'table-cell',
    attributes: ['scope="col|row|colgroup"', 'colspan', 'rowspan', 'aria-sort', 'UA bold + center'],
    specimens: [
      {
        id: 'th-ua-bold-center-default',
        propDim: 'props',
        title: '01 · UA Default <th> (Auto Bold + Centered) vs Unstyled <td> (Normal + Left)',
        titleZh: '01 · 不写任何对齐/字重 CSS 时：<th> 原生默认粗体居中 vs <td> 默认常规左对齐',
        description:
          'Zero text-align or font-weight CSS — pure test of UA stylesheet rules for <th> vs <td>!',
        descriptionZh:
          '零对齐与字重 CSS 干预：纯粹检验引擎 UA 默认样式表是否赋予 <th> 自动加粗与水平居中！',
        attrs: ['UA th { font-weight: bold; text-align: center }'],
        height: 126,
        css: `table { width:100%; border-collapse:collapse; font-size:12px; }
              th, td { border:1px solid #38bdf8; padding:7px 10px; background:#131b2e; }`,
        bodyHtml: `<table>
          <tr><th>Unstyled &lt;th&gt; (Bold + Center)</th><th>Unstyled &lt;th&gt; #2</th></tr>
          <tr><td>Unstyled &lt;td&gt; (400 + Left)</td><td>Unstyled &lt;td&gt; #2</td></tr>
        </table>`,
      },
      {
        id: 'th-scope-col-and-row',
        propDim: 'props',
        title: '02 · Column Headers (scope="col") Combined With Left Row Headers (scope="row")',
        titleZh: '02 · 顶部列头 (scope="col") 与左侧纵向行头 (scope="row") 二维交叉矩阵',
        description:
          'Styles th[scope="col"] and th[scope="row"] distinctly in a 2D benchmark matrix.',
        descriptionZh:
          '通过属性选择器区分顶部横向表头 th[scope="col"] 与左侧纵向指标行头 th[scope="row"]。',
        attrs: ['th[scope="col"]', 'th[scope="row"]'],
        height: 136,
        css: `table { width:100%; border-collapse:collapse; font-size:11px; }
              th, td { border:1px solid #334155; padding:5px 8px; }
              th[scope="col"] { background:#172554; color:#7dd3fc; }
              th[scope="row"] { background:#1e1b4b; color:#c4b5fd; text-align:left; width:110px; }
              td { background:#131b2e; text-align:center; }`,
        bodyHtml: `<table>
          <tr><th scope="col">Axis</th><th scope="col">1080p</th><th scope="col">4K UHD</th></tr>
          <tr><th scope="row">CPU Layout</th><td>0.6 ms</td><td>0.6 ms</td></tr>
          <tr><th scope="row">GPU Raster</th><td>0.9 ms</td><td>2.1 ms</td></tr>
        </table>`,
      },
      {
        id: 'th-multi-tier-colspan-rowspan',
        propDim: 'size-box',
        title:
          '03 · Two-Tier Compound Header (<th rowspan="2"> + <th colspan="2">) Divergence Probe',
        titleZh: '03 · 双层跨行跨列复合表头 (<th rowspan="2"> + <th colspan="2">) 合并边框探针',
        description:
          'Tests complex enterprise/telemetry 2-row table headers combining rowspan and colspan.',
        descriptionZh:
          '检验复杂数据大屏最常用的双层分组表头（左侧跨 2 行、右侧跨 2 列表头）网格线合并精度！',
        attrs: ['<th rowspan="2">', '<th colspan="2">'],
        height: 142,
        css: `table { width:100%; border-collapse:collapse; font-size:11px; }
              th, td { border:1.5px solid #38bdf8; padding:5px 8px; text-align:center; background:#131b2e; }
              th { background:#172554; color:#f8fafc; }`,
        bodyHtml: `<table>
          <thead>
            <tr><th rowspan="2">Engine</th><th colspan="2">Frame Time (ms)</th></tr>
            <tr><th>P50</th><th>P95</th></tr>
          </thead>
          <tbody><tr><td>Blitz WASM</td><td>1.8</td><td>2.9</td></tr></tbody>
        </table>`,
      },
      {
        id: 'th-sort-state-surfaces',
        propDim: 'states',
        title:
          '04 · Interactive Sort States (th[aria-sort="descending"] · Accent Underline · Light Header)',
        titleZh: '04 · 可排序表头激活态 (aria-sort="descending" 高亮底色与排序箭头指示)',
        description: 'Highlights active sorted column header via aria-sort attribute styling.',
        descriptionZh:
          '测试数据表当前激活排序列 th[aria-sort="descending"] 的底部高亮条与箭头排版。',
        attrs: ['aria-sort="descending"', 'aria-sort="none"'],
        height: 124,
        css: `table { width:100%; border-collapse:collapse; font-size:11px; }
              th { padding:7px 10px; background:#131b2e; border:1px solid #28354f; color:#94a3b8; text-align:left; }
              th[aria-sort="descending"] { background:#172554; color:#38bdf8; border-bottom:2px solid #38bdf8; }
              td { padding:6px 10px; border:1px solid #28354f; }`,
        bodyHtml: `<table>
          <tr><th aria-sort="none">Module ↕</th><th aria-sort="descending">FPS ↓ (Sorted)</th><th aria-sort="none">Memory ↕</th></tr>
          <tr><td>ui-blitz</td><td>144</td><td>18 MB</td></tr>
        </table>`,
      },
      {
        id: 'th-uppercase-tracking-fonts',
        propDim: 'typography',
        title: '05 · Uppercase Tracked Micro-Headers & 4 Font Families in <th>',
        titleZh: '05 · 现代全大写宽字距微表头与四套真实字体表头对比',
        description:
          'Compares 10px uppercase tracked Sans, Mono, Antonio 700, and OCR-A inside <th>.',
        descriptionZh:
          '同排对比现代仪表盘流行的 10px 全大写宽字距表头与 Antonio / OCR-A 竞技风表头。',
        attrs: ['letter-spacing: 0.1em', '4 font families'],
        height: 120,
        css: `table { width:100%; border-collapse:collapse; } th { border:1px solid #334155; padding:7px 8px; background:#172554; }`,
        bodyHtml: `<table><tr>
          <th style="font-size:10px;letter-spacing:0.12em;text-transform:uppercase;color:#93c5fd;">TRACKED SANS</th>
          <th style="font-family:'DejaVu Sans Mono',monospace;font-size:11px;color:#7dd3fc;">MONO_COL</th>
          <th style="font-family:'Antonio',sans-serif;font-size:16px;color:#fde047;">ANTONIO</th>
          <th style="font-family:'DejaVu Sans Mono',monospace;font-size:11px;color:#86efac;">OCR_04</th>
        </tr></table>`,
      },
    ],
  },
  {
    id: 'tag-td',
    dimension: 'html',
    badge: '<td>',
    title:
      'Table Data Cell (<td>) — colspan/rowspan Border Probe, vertical-align, Truncation & Rich Slots',
    titleZh: '<td> 数据单元格 — colspan/rowspan 跨格穿线缺陷直击、垂直对齐、省略号与富组件插槽',
    subtitle:
      '6 blocks dedicated specifically to <td>: directly isolates Blitz <td colspan="2"> border defect, 2D rowspan+colspan mosaic, vertical-align (top/middle/bottom/baseline), nowrap ellipsis, cell surfaces, and rich HUD cells!',
    subtitleZh:
      '6 组独立专页测试（精准复现并监控 Blitz 在 <td colspan="2"> 中间画出未合并竖线的真实缺陷！）：覆盖跨列/跨行网格、4 种垂直对齐、省略号截断、热力图色块与进度条复合单元格！',
    section: 'html-table',
    tags: ['td', 'table', 'tr'],
    defaultDisplay: 'table-cell',
    attributes: ['colspan', 'rowspan', 'vertical-align', 'text-overflow: ellipsis', 'padding'],
    specimens: [
      {
        id: 'td-colspan-border-probe',
        propDim: 'props',
        title: '01 · <td colspan="2"> & <td colspan="3"> Merged Cell Interior Border Defect Probe',
        titleZh:
          '01 · <td colspan="2" / "3"> 跨列合并单元格内部边框消除探针 (直击 Blitz 跨列穿线差异)',
        description:
          'Exposes whether collapsed column borders terminate cleanly or draw an unmerged line through colspan cells!',
        descriptionZh:
          '高价值缺陷复现块：浏览器会将跨列单元格内部完全打通无竖线，可在此直接观察 Blitz 是否在跨列格正中残留竖向分割线！',
        attrs: ['<td colspan="2">', '<td colspan="3">', 'border-collapse: collapse'],
        height: 142,
        css: `table { width:100%; border-collapse:collapse; font-size:11px; text-align:center; }
              td { border:1.5px solid #38bdf8; padding:6px 8px; background:#131b2e; }`,
        bodyHtml: `<table>
          <tr><td>Col 1</td><td>Col 2</td><td>Col 3</td></tr>
          <tr><td colspan="2" style="background:#172554;font-weight:700;color:#fde047;">colspan="2" Merged Span</td><td>Col 3</td></tr>
          <tr><td colspan="3" style="background:#052e16;font-weight:700;color:#86efac;">colspan="3" Full-Row Merged Banner</td></tr>
        </table>`,
      },
      {
        id: 'td-rowspan-2d-mosaic',
        propDim: 'props',
        title: '02 · <td rowspan="2"> & <td rowspan="3"> Vertical Cell Spanning Matrix',
        titleZh: '02 · <td rowspan="2" / "3"> 纵向跨行合并单元格高度与居中验证',
        description:
          'Tests vertical span height accumulation and centered content placement across 3 rows.',
        descriptionZh: '检验纵向跨 3 行的 <td> 单元格高度累加以及跨行文本的垂直居中位置。',
        attrs: ['<td rowspan="3">', '<td rowspan="2">'],
        height: 142,
        css: `table { width:100%; border-collapse:collapse; font-size:11px; }
              td { border:1.5px solid #a855f7; padding:5px 8px; background:#131b2e; }`,
        bodyHtml: `<table>
          <tr><td rowspan="3" style="background:#2e1065;font-weight:700;color:#f3e8ff;width:110px;text-align:center;">rowspan="3"</td><td>Pass 01 · Shadow Map</td><td>0.4 ms</td></tr>
          <tr><td rowspan="2" style="background:#172554;color:#7dd3fc;">rowspan="2" G-Buffer</td><td>0.7 ms</td></tr>
          <tr><td>0.5 ms</td></tr>
        </table>`,
      },
      {
        id: 'td-vertical-align-modes',
        propDim: 'size-box',
        title: '03 · Cell vertical-align — top · middle (UA Default) · bottom · baseline',
        titleZh:
          '03 · 高单元格内 vertical-align 四种垂直对齐对比 (顶对齐 · 默认居中 · 底对齐 · 基线)',
        description:
          'Inside a tall 68px row, compares top, middle, bottom, and baseline cell content alignment.',
        descriptionZh:
          '在 68px 高行内并排放置四个 <td>，直观对比 top、middle、bottom 与 baseline 的文字垂直锚点。',
        attrs: ['vertical-align: top | middle | bottom | baseline'],
        height: 128,
        css: `table { width:100%; border-collapse:collapse; font-size:11px; }
              tr { height:68px; }
              td { border:1px solid #38bdf8; padding:6px 8px; background:#131b2e; width:25%; }`,
        bodyHtml: `<table><tr>
          <td style="vertical-align:top;color:#7dd3fc;">top</td>
          <td style="vertical-align:middle;color:#4ade80;">middle (UA)</td>
          <td style="vertical-align:bottom;color:#fde047;">bottom</td>
          <td style="vertical-align:baseline;font-size:16px;color:#f472b6;">baseline 16px</td>
        </tr></table>`,
      },
      {
        id: 'td-ellipsis-truncation',
        propDim: 'size-box',
        title:
          '04 · Fixed-Layout Cell Truncation (max-width: 0 + nowrap + overflow: hidden + ellipsis)',
        titleZh: '04 · 表格单元格单行超长文本省略号截断 (table-layout: fixed + ellipsis)',
        description: 'Classic Web data-table pattern for truncating long paths inside <td> cells.',
        descriptionZh:
          '专业 Web 表格高频方案：配合 table-layout: fixed 在 <td> 内实现无损宽度的单行 "..." 省略号截断。',
        attrs: ['white-space: nowrap', 'overflow: hidden', 'text-overflow: ellipsis'],
        height: 120,
        css: `table { width:100%; table-layout:fixed; border-collapse:collapse; font-size:11px; }
              td { border:1px solid #334155; padding:7px 9px; background:#131b2e; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }`,
        bodyHtml: `<table><tr>
          <td style="width:170px;color:#7dd3fc;">/packages/engine-ui-blitz/pkg/ui_blitz_bg.wasm</td>
          <td>Cleanly truncated inside fixed 170px &lt;td&gt; cell</td>
        </tr></table>`,
      },
      {
        id: 'td-heatmap-cell-surfaces',
        propDim: 'color-surface',
        title: '05 · Telemetry Heatmap Data Cells & Tabular Multi-Font Right Alignment',
        titleZh: '05 · 性能热力图渐变色阶单元格与四套字体数值对齐',
        description:
          'Colors individual <td> cells as a latency heatmap matrix with OCR-A and Mono readouts.',
        descriptionZh: '将 <td> 渲染为帧耗时热力矩阵色块，并混排四套真实字体族。',
        attrs: ['heatmap cell backgrounds', '4 font families'],
        height: 126,
        css: `table { width:100%; border-collapse:separate; border-spacing:4px; text-align:center; }
              td { padding:7px 6px; border-radius:5px; font-weight:700; }`,
        bodyHtml: `<table><tr>
          <td style="background:#052e16;color:#4ade80;font-family:'DejaVu Sans',sans-serif;">1.2ms</td>
          <td style="background:#065f46;color:#a7f3d0;font-family:'DejaVu Sans Mono',monospace;">2.8ms</td>
          <td style="background:#78350f;color:#fde047;font-family:'Antonio',sans-serif;font-size:15px;">9.4MS</td>
          <td style="background:#881337;color:#fda4af;font-family:'DejaVu Sans Mono',monospace;font-size:11px;">18.6MS</td>
        </tr></table>`,
      },
      {
        id: 'td-rich-composite-widgets',
        propDim: 'composition',
        title:
          '06 · Composite Widget Cells (<td> Hosting Flex Avatar + Progress Bar + Action Button)',
        titleZh: '06 · 富交互复合单元格 (<td> 内嵌 Flex 徽章、进度条与操作按钮)',
        description:
          'Tests nested Flex containers, <progress>, and <button> elements inside <td> table cells.',
        descriptionZh:
          '检验在 <td> 内部嵌套 Flex 横排容器、<progress> 进度条与操作按钮时的盒尺寸协同。',
        attrs: ['flex inside <td>', '<progress> + <button> in cell'],
        height: 126,
        css: `table { width:100%; border-collapse:collapse; font-size:11px; }
              td { border:1px solid #334155; padding:6px 9px; background:#131b2e; vertical-align:middle; }`,
        bodyHtml: `<table><tr>
          <td><div style="display:flex;align-items:center;gap:6px;"><span class="sp-pill">P1</span><strong>Shader Cache</strong></div></td>
          <td style="width:150px;"><progress value="82" max="100" style="width:100%;height:11px;accent-color:#38bdf8;display:block;"></progress></td>
          <td style="width:76px;text-align:right;"><button type="button" style="padding:4px 9px;border-radius:5px;background:#2563eb;border:0;color:#fff;font-size:10px;font-weight:700;">Purge</button></td>
        </tr></table>`,
      },
    ],
  },
];
