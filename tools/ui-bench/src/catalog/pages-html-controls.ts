import type { AtlasPage } from './atlas-types.ts';

export const PAGES_HTML_CONTROLS: readonly AtlasPage[] = [
  {
    id: 'tag-a',
    dimension: 'html',
    badge: '<a>',
    title: 'Hyperlinks (<a>) — Decorations, Offsets, Pill CTAs & Block Cards',
    titleZh: '<a> 超链接 — 下划线样式/偏移、胶囊行动按钮与整卡链接全矩阵',
    subtitle:
      '5 blocks testing href link colors, underline style/thickness/offset, pill CTA links, inline icon links, and block card links.',
    subtitleZh:
      '5 组逐项对比：测试 href 默认与自定义色、波浪/双线/偏移下划线、胶囊按钮链接、行内图文链接与块级卡片链接。',
    section: 'html-inline',
    tags: ['a'],
    attributes: ['href', 'text-decoration', 'text-underline-offset', 'text-decoration-thickness'],
    specimens: [
      {
        id: 'a-underline-variants',
        title: '01 · Link Underline Styles (solid · wavy · dashed · double · custom color)',
        titleZh: '01 · 链接下划线形态 (实线 · 波浪线 · 虚线 · 双线 · 独立下划线颜色)',
        description:
          'Compares text-decoration-style, text-decoration-color, and underline thickness on <a href>.',
        descriptionZh:
          '对比 <a href> 上的实线、波浪线、虚线、双下划线以及文字与下划线分离配色效果。',
        attrs: ['text-decoration-style', 'text-decoration-color', 'text-underline-offset'],
        height: 118,
        css: `a { color:#e2e8f0; font-weight:600; font-size:13px; text-underline-offset:4px; }`,
        bodyHtml: `<div class="sp-row" style="gap:16px;padding-top:6px;">
          <a href="#1" style="color:#38bdf8;text-decoration:underline solid #38bdf8 2px;">Solid 2px</a>
          <a href="#2" style="text-decoration:underline wavy #f43f5e;">Wavy Error</a>
          <a href="#3" style="text-decoration:underline dashed #facc15;">Dashed Tip</a>
          <a href="#4" style="text-decoration:underline double #4ade80;">Double Win</a>
        </div>`,
      },
      {
        id: 'a-inline-prose',
        title: '02 · Inline Hyperlinks Embedded Inside Wrapping Prose Paragraphs',
        titleZh: '02 · 多行段落正文内嵌超链接与换行折行装饰延续',
        description:
          'Verifies baseline continuity and underline wrapping when an <a> spans across a line break.',
        descriptionZh: '检验正文段落内的超链接在跨行折行时的基线对齐与下划线连续绘制。',
        attrs: ['display: inline', 'line-wrap underline'],
        height: 118,
        css: `p { margin:0; color:#cbd5e1; line-height:1.65; } a { color:#60a5fa; text-decoration:underline; }`,
        bodyHtml: `<div class="sp-card"><p>
          Read the <a href="#rhi">Render Hardware Interface Guide</a> or inspect the
          <a href="#blitz">Blitz Multi-Pass Compositor Architecture Specification</a> for frame budgets.
        </p></div>`,
      },
      {
        id: 'a-cta-pills',
        title: '03 · Styled CTA Button Links (Primary Gradient · Outline · Ghost Pill)',
        titleZh: '03 · 按钮化行动号召链接 (渐变主按钮 · 描边 · 胶囊导航)',
        description:
          'Tests display: inline-flex, text-decoration: none, padding, and border-radius on <a>.',
        descriptionZh: '测试去除默认下划线后，作为 inline-flex 按钮使用的超链接盒模型与居中精度。',
        attrs: ['text-decoration: none', 'display: inline-flex'],
        height: 112,
        css: `.al { display:inline-flex; align-items:center; gap:6px; padding:7px 14px; border-radius:8px; text-decoration:none; font-weight:600; font-size:12px; }`,
        bodyHtml: `<div class="sp-row">
          <a class="al" href="#play" style="background:linear-gradient(135deg,#4f46e5,#06b6d4);color:#fff;">Launch Arena</a>
          <a class="al" href="#notes" style="border:1px solid #475569;color:#e2e8f0;">Patch Notes</a>
          <a class="al" href="#rank" style="background:#052e16;border:1px solid #22c55e;color:#86efac;border-radius:999px;">Leaderboard -></a>
        </div>`,
      },
      {
        id: 'a-icon-external',
        title: '04 · Icon + Label Navigation Breadcrumb Links',
        titleZh: '04 · 带 SVG 图标的面包屑导航链接链',
        description: 'Aligns inline SVG icons and text labels inside horizontal navigation links.',
        descriptionZh: '在面包屑路径中对齐内联 SVG 图标、斜杠分隔符与当前激活页链接颜色。',
        attrs: ['aria-current="page"', 'inline-flex'],
        height: 106,
        css: `.bc { display:flex; align-items:center; gap:8px; font-size:12px; }
              .bc a { color:#94a3b8; text-decoration:none; display:inline-flex; align-items:center; gap:5px; }
              .bc a[aria-current="page"] { color:#38bdf8; font-weight:700; }`,
        bodyHtml: `<div class="sp-card bc">
          <a href="#home"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M3 10l9-7 9 7v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"></path></svg>Lobby</a>
          <span style="color:#475569;">/</span>
          <a href="#armory">Armory</a>
          <span style="color:#475569;">/</span>
          <a href="#plasma" aria-current="page">Plasma Rifle Mk.V</a>
        </div>`,
      },
      {
        id: 'a-block-card',
        title: '05 · Block-Level Interactive Card Link (display: block)',
        titleZh: '05 · 整卡可点击块级超链接 (display: block 嵌套标题与描述)',
        description:
          'Wraps multi-line title, badge, and caption inside a single display: block <a> element.',
        descriptionZh:
          '将整张任务信息卡片包裹在 display: block 的 <a> 标签内，检验内部 Flex 布局与文字继承。',
        attrs: ['a { display: block }'],
        height: 120,
        css: `.card-a { display:block; text-decoration:none; color:inherit; background:#131b2e; border:1px solid #3b82f6; border-radius:10px; padding:10px 14px; }`,
        bodyHtml: `<a class="card-a" href="#quest-09">
          <div style="display:flex;justify-content:space-between;align-items:center;">
            <strong style="color:#f8fafc;font-size:13px;">Operation Starfall</strong>
            <span class="sp-pill">Mythic Quest</span>
          </div>
          <div class="sp-caption" style="margin-top:4px;"> Whole card wrapped in &lt;a href="#quest-09"&gt; with text-decoration: none</div>
        </a>`,
      },
    ],
  },
  {
    id: 'tag-button',
    dimension: 'html',
    badge: '<button>',
    title: 'Button Controls (<button>) — Sizes, Surfaces, Typography & Groups',
    titleZh: '<button> 按钮控件 — 四级尺寸、五种材质表面、字体切换与组合按钮组',
    subtitle:
      '6 blocks covering button types, XS-to-LG sizing, solid/outline/ghost/gradient/bevel surfaces, disabled states, flex badges, and segmented button groups.',
    subtitleZh:
      '6 组逐项对比：涵盖按钮类型、XS-LG 四档尺寸阶梯、5 种游戏/现代材质表面、禁用态、多字体按钮及无缝按钮组。',
    section: 'html-form-controls',
    tags: ['button'],
    attributes: ['type="button"', 'type="submit"', 'type="reset"', 'disabled', 'box-shadow'],
    specimens: [
      {
        id: 'btn-size-ladder',
        title: '01 · 4-Step Button Size Scale (XS 24px · SM 30px · MD 36px · LG 44px)',
        titleZh: '01 · 按钮四档尺寸阶梯 (XS 24px · SM 30px · MD 36px · LG 44px)',
        description:
          'Compares vertical text centering and horizontal padding balance across 4 button heights.',
        descriptionZh: '检验从 24px 微型工具按钮到 44px 主行动大按钮的内边距与文字垂直居中精度。',
        attrs: ['height: 24px | 30px | 36px | 44px'],
        height: 118,
        css: `button { background:#2563eb; color:#fff; border:1px solid #60a5fa; border-radius:7px; font-family:inherit; font-weight:600; }`,
        bodyHtml: `<div class="sp-row" style="align-items:center;">
          <button type="button" style="height:24px;padding:0 8px;font-size:10px;">XS 24px</button>
          <button type="button" style="height:30px;padding:0 11px;font-size:11px;">SM 30px</button>
          <button type="button" style="height:36px;padding:0 14px;font-size:13px;">MD 36px</button>
          <button type="button" style="height:44px;padding:0 18px;font-size:15px;border-radius:10px;">LG 44px Hero</button>
        </div>`,
      },
      {
        id: 'btn-surfaces',
        title: '02 · 5 Visual Surfaces (Gradient · Outline · Ghost · Danger · Tactical Bevel)',
        titleZh: '02 · 5 种视觉材质表面 (渐变发光 · 描边 · 幽灵透明 · 危险红 · 游戏立体斜角)',
        description:
          'Tests gradients, transparent backgrounds, inset top highlights, and bottom 3D bevel borders.',
        descriptionZh: '对比渐变色、透明描边、幽灵按钮以及带底部厚度阴影的 3D 游戏立体按钮。',
        attrs: ['linear-gradient', 'border-bottom-width: 3px', 'box-shadow'],
        height: 116,
        css: `button { padding:7px 12px; border-radius:8px; font-family:inherit; font-size:12px; font-weight:600; }`,
        bodyHtml: `<div class="sp-row">
          <button type="button" style="background:linear-gradient(135deg,#6366f1,#2563eb);color:#fff;border:1px solid #818cf8;">Primary</button>
          <button type="submit" style="background:transparent;color:#e2e8f0;border:1px solid #475569;">Outline</button>
          <button type="button" style="background:rgba(255,255,255,0.05);color:#93c5fd;border:1px solid transparent;">Ghost</button>
          <button type="reset" style="background:#be123c;color:#fff;border:1px solid #fb7185;">Danger</button>
          <button type="button" style="background:#eab308;color:#0f172a;border:0;border-bottom:3px solid #a16207;">3D Gold</button>
        </div>`,
      },
      {
        id: 'btn-fonts-weights',
        title: '03 · Button Font Switching & Letter-Spacing (Sans · Mono · Antonio · OCR-A)',
        titleZh: '03 · 按钮字体家族切换与字距 (Sans · 等宽 Mono · Antonio 窄体 · OCR-A)',
        description: 'Tests 4 distinct font families and uppercase tracking inside <button> boxes.',
        descriptionZh:
          '在 <button> 内部切换 4 套不同字体家族与大写字间距，对比按钮自动宽度撑开表现。',
        attrs: ['font-family', 'letter-spacing: 0.08em', 'text-transform: uppercase'],
        height: 116,
        css: `button { padding:7px 12px; border-radius:7px; background:#172554; border:1px solid #3b82f6; color:#f8fafc; }`,
        bodyHtml: `<div class="sp-row">
          <button type="button" style="font-family:'DejaVu Sans',sans-serif;font-weight:700;">DejaVu Bold</button>
          <button type="button" style="font-family:'DejaVu Sans Mono',monospace;font-size:11px;color:#7dd3fc;">EXEC_01</button>
          <button type="button" style="font-family:'Antonio',sans-serif;font-weight:700;font-size:15px;letter-spacing:1px;background:#3b0764;border-color:#c084fc;">DEPLOY MECH</button>
          <button type="button" style="font-family:'DejaVu Sans Mono',monospace;font-size:11px;background:#052e16;border-color:#22c55e;color:#86efac;">READY</button>
        </div>`,
      },
      {
        id: 'btn-disabled-states',
        title: '04 · Enabled vs disabled Attribute & :disabled Pseudo-Class Styling',
        titleZh: '04 · 启用态 vs disabled 属性禁用态与 :disabled 伪类降级样式',
        description:
          'Verifies button[disabled] and button:disabled selector matching across solid and outline buttons.',
        descriptionZh: '验证 :disabled 伪类在实心按钮与描边按钮上的半透明置灰及边框颜色覆盖。',
        attrs: ['disabled', 'button:disabled'],
        height: 112,
        css: `button { padding:7px 13px; border-radius:7px; font-family:inherit; font-size:12px; font-weight:600; background:#2563eb; color:#fff; border:1px solid #60a5fa; }
              button:disabled { opacity:0.38; background:#1e293b; border-color:#334155; color:#94a3b8; }`,
        bodyHtml: `<div class="sp-row">
          <button type="button">Active Ready</button>
          <button type="button" disabled>Disabled Action</button>
          <button type="submit" disabled>Cooldown (14s)</button>
        </div>`,
      },
      {
        id: 'btn-rich-flex-children',
        title: '05 · Multi-Child Flex Buttons (SVG Icon + Two-Line Title/Sub + Counter Pill)',
        titleZh: '05 · 复杂多子节点 Flex 按钮 (SVG 图标 + 双行主副标题 + 角标计数)',
        description:
          'Tests nested block/flex children inside <button> rather than single text nodes.',
        descriptionZh:
          '在 <button> 内嵌套 SVG 图标、双行左对齐文本块以及右侧胶囊计数器，检验复杂按钮排版。',
        attrs: ['display: inline-flex', 'nested <div> + <svg>'],
        height: 122,
        css: `.rbtn { display:inline-flex; align-items:center; gap:10px; padding:8px 14px; border-radius:10px; background:#131b2e; border:1px solid #38bdf8; color:#f8fafc; text-align:left; }
              .cnt { padding:2px 8px; border-radius:999px; background:#2563eb; font-size:11px; font-weight:700; }`,
        bodyHtml: `<div class="sp-row">
          <button type="button" class="rbtn">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#38bdf8" stroke-width="2.2"><polygon points="12 2 15 9 22 9 16 14 18 21 12 17 6 21 8 14 2 9 9 9"></polygon></svg>
            <div><div style="font-weight:700;font-size:12px;">Ranked Queue</div><div style="font-size:10px;color:#94a3b8;">Est. wait 00:18</div></div>
            <span class="cnt">5v5</span>
          </button>
        </div>`,
      },
      {
        id: 'btn-joined-group',
        title: '06 · Joined Toolbar Button Group & Full-Width Block CTA',
        titleZh: '06 · 无缝拼接工具栏按钮组与 100% 满宽块级按钮',
        description:
          'Tests negative/collapsed borders on adjacent buttons and width: 100% block button.',
        descriptionZh: '测试首尾圆角拼接的工具栏按钮组与占满整列宽度的块级确认按钮。',
        attrs: ['border-radius: 7px 0 0 7px', 'width: 100%'],
        height: 120,
        css: `.grp { display:inline-flex; }
              .grp button { padding:7px 12px; background:#131b2e; border:1px solid #334155; color:#e2e8f0; border-radius:0; font-size:11px; font-weight:600; }
              .grp button:first-child { border-radius:7px 0 0 7px; background:#2563eb; border-color:#3b82f6; color:#fff; }
              .grp button:last-child { border-radius:0 7px 7px 0; }`,
        bodyHtml: `<div class="sp-grid-2" style="align-items:center;">
          <div class="grp"><button type="button">1D</button><button type="button">7D</button><button type="button">30D</button><button type="button">ALL</button></div>
          <button type="button" style="width:100%;padding:8px;border-radius:8px;background:#059669;border:1px solid #34d399;color:#fff;font-weight:700;">Full-Width Confirm</button>
        </div>`,
      },
    ],
  },
  {
    id: 'tag-select',
    dimension: 'html',
    badge: '<select> <option>',
    title: 'Dropdown Select, Optgroup & Multi-Row Listbox (<select>)',
    titleZh: '<select> 下拉框、分组 <optgroup> 与多行列表框全矩阵',
    subtitle:
      '5 blocks testing collapsed selects, <optgroup>, disabled options, size="4" listboxes, multiple selection, and custom themes.',
    subtitleZh:
      '5 组逐项对比：测试单行收起下拉框、<optgroup> 分组与禁用项、size="4" 展开列表框、multiple 多选及自定义深色/霓虹主题。',
    section: 'html-form-controls',
    tags: ['select', 'optgroup', 'option'],
    attributes: ['selected', 'disabled', 'size="4"', 'multiple', 'label'],
    specimens: [
      {
        id: 'select-single-selected',
        title: '01 · Collapsed Single <select> — Default First Option vs Explicit selected',
        titleZh: '01 · 单行收起 <select> — 默认首项 vs 显式 selected 选中项',
        description:
          'Compares intrinsic dropdown box height, arrow indicator space, and selected option label.',
        descriptionZh: '对比默认选中第一项与通过 selected 属性指定中间项时的下拉框尺寸及文本截断。',
        attrs: ['<select>', '<option selected>'],
        height: 120,
        css: `select { width:100%; padding:6px 9px; border-radius:6px; border:1px solid #3b82f6; background:#090d16; color:#f8fafc; font-family:inherit; font-size:12px; }`,
        bodyHtml: `<div class="sp-grid-2">
          <div><select><option>DirectX 12</option><option>Vulkan 1.3</option><option>Metal 3</option></select><div class="sp-caption">Default 1st option</div></div>
          <div><select><option>Low</option><option>Medium</option><option selected>Ultra Nightmare</option></select><div class="sp-caption">Explicit selected</div></div>
        </div>`,
      },
      {
        id: 'select-optgroup-disabled',
        title: '02 · <optgroup label> Hierarchy, <option disabled> & <select disabled>',
        titleZh: '02 · <optgroup> 区域分组、禁用选项与整框 disabled 禁用态',
        description: 'Tests grouped server selector and dimmed disabled <select>.',
        descriptionZh: '测试包含 <optgroup> 分组与维护中禁用节点的服务区选择器，以及整框禁用表现。',
        attrs: ['<optgroup label>', '<option disabled>', '<select disabled>'],
        height: 122,
        css: `select { width:100%; padding:6px 9px; border-radius:6px; border:1px solid #334155; background:#090d16; color:#f8fafc; font-family:inherit; font-size:12px; }
              select:disabled { opacity:0.42; background:#1e293b; }`,
        bodyHtml: `<div class="sp-grid-2">
          <div>
            <select>
              <optgroup label="Americas"><option selected>US-West (14ms)</option><option>US-East (58ms)</option></optgroup>
              <optgroup label="APAC"><option disabled>Tokyo (Full)</option></optgroup>
            </select>
            <div class="sp-caption">Active with optgroup</div>
          </div>
          <div><select disabled><option selected>Locked Tournament Realm</option></select><div class="sp-caption">select[disabled]</div></div>
        </div>`,
      },
      {
        id: 'select-listbox-size',
        title: '03 · Expanded Listbox (<select size="4">) with Visible Option Rows',
        titleZh: '03 · 展开式多行列表框 (<select size="4">)',
        description:
          'Renders 4 visible option rows directly inline without requiring a popup menu.',
        descriptionZh: '测试设置 size="4" 后由下拉框切换为原地展开的 4 行可见列表框布局。',
        attrs: ['size="4"', '<optgroup> in listbox'],
        height: 148,
        css: `select { width:100%; padding:4px; border-radius:7px; border:1px solid #38bdf8; background:#090d16; color:#f8fafc; font-family:inherit; font-size:11px; }`,
        bodyHtml: `<div class="sp-grid-2">
          <select size="4">
            <option>01 - Assault Vanguard</option>
            <option selected>02 - Stealth Recon</option>
            <option>03 - Combat Medic</option>
            <option>04 - Heavy Engineer</option>
          </select>
          <select size="4">
            <optgroup label="Primary Weapons">
              <option selected>Pulse Carbine</option>
              <option>Rail Sniper</option>
            </optgroup>
          </select>
        </div>`,
      },
      {
        id: 'select-multiple',
        title: '04 · Multi-Selection Listbox (<select multiple size="4">)',
        titleZh: '04 · 多选列表框 (<select multiple size="4"> 同时选中多项)',
        description: 'Highlights multiple simultaneously selected <option selected> items.',
        descriptionZh: '验证同时为多个 <option> 标记 selected 时在多选列表框中的高亮渲染一致性。',
        attrs: ['multiple', 'multiple selected options'],
        height: 142,
        css: `select { width:100%; padding:4px; border-radius:7px; border:1px solid #a855f7; background:#090d16; color:#f8fafc; font-family:inherit; font-size:11px; }`,
        bodyHtml: `<select multiple size="4">
          <option selected>Tag: Co-Op Campaign (Selected)</option>
          <option>Tag: Ranked Arena</option>
          <option selected>Tag: Cross-Platform (Selected)</option>
          <option>Tag: Mod Workshop</option>
        </select>`,
      },
      {
        id: 'select-typography-surfaces',
        title: '05 · Styled Select Surfaces (Pill · Monospace · Compact HUD Toolbar)',
        titleZh: '05 · 自定义外观与字体下拉框 (胶囊形 · 等宽字体 · 紧凑工具栏)',
        description:
          'Tests border-radius: 999px, custom font families, and colored borders on <select>.',
        descriptionZh: '验证 <select> 应用 999px 胶囊圆角、等宽字体及高对比配色时的渲染效果。',
        attrs: ['border-radius: 999px', 'font-family: monospace'],
        height: 118,
        bodyHtml: `<div class="sp-grid-3">
          <select style="padding:6px 12px;border-radius:999px;background:#172554;border:1px solid #60a5fa;color:#fff;font-weight:600;"><option selected>Pill Select</option></select>
          <select style="padding:6px 8px;border-radius:6px;background:#052e16;border:1px solid #22c55e;color:#86efac;font-family:'DejaVu Sans Mono',monospace;font-size:11px;"><option selected>MSAA_4X</option></select>
          <select style="padding:6px 8px;border-radius:6px;background:#2e1065;border:1px solid #c084fc;color:#f3e8ff;font-family:'Antonio',sans-serif;font-size:14px;"><option selected>SEASON 09</option></select>
        </div>`,
      },
    ],
  },
  {
    id: 'tag-textarea',
    dimension: 'html',
    badge: '<textarea>',
    title: 'Multi-Line Textarea — Wrapping, Rows/Cols, States & Code Editors',
    titleZh: '<textarea> 多行文本域 — 自动换行、行列尺寸、禁用只读与代码编辑器',
    subtitle:
      '5 blocks testing rows/cols sizing, soft wrap vs nowrap, placeholder/readonly/disabled, monospace code editing, and flex chat boxes.',
    subtitleZh:
      '5 组逐项对比：测试 rows/cols 尺寸、软换行与禁止换行、占位符/只读/禁用态、等宽代码编辑框及聊天输入栏。',
    section: 'html-form-controls',
    tags: ['textarea'],
    attributes: ['rows', 'cols', 'placeholder', 'readonly', 'disabled', 'white-space'],
    specimens: [
      {
        id: 'ta-rows-wrapping',
        title: '01 · Multi-Line Soft Wrapping vs Explicit Newlines',
        titleZh: '01 · 多行长文本自动折行 vs 显式换行符保留',
        description:
          'Compares automatic word-wrap at container edge against explicit \\n line breaks.',
        descriptionZh: '对比长句子到达右边界时的自动折行位置与显式换行符的多行行高表现。',
        attrs: ['rows="3"', 'soft wrap', 'explicit newline'],
        height: 134,
        css: `textarea { width:100%; padding:7px 9px; border-radius:7px; border:1px solid #3b82f6; background:#090d16; color:#f8fafc; font-family:inherit; font-size:11px; line-height:1.45; resize:none; }`,
        bodyHtml: `<div class="sp-grid-2">
          <textarea rows="3">Long tactical dispatch that automatically wraps across multiple lines inside the fixed width textarea viewport.</textarea>
          <textarea rows="3">Line 01: Orbital Beacon Ready\nLine 02: Drop Pod Armed\nLine 03: All Green</textarea>
        </div>`,
      },
      {
        id: 'ta-states',
        title: '02 · Empty Placeholder vs readonly vs disabled <textarea>',
        titleZh: '02 · 空值 placeholder 占位符 vs readonly 只读 vs disabled 禁用',
        description:
          'Tests visual state differentiation across empty hint, readonly log, and disabled textarea.',
        descriptionZh: '同屏验证空文本域的占位提示文字、只读日志框与禁用半透明框的样式区分。',
        attrs: ['placeholder', 'readonly', 'disabled'],
        height: 130,
        css: `textarea { width:100%; padding:6px 8px; border-radius:6px; border:1px solid #334155; background:#090d16; color:#e2e8f0; font-family:inherit; font-size:11px; resize:none; }
              textarea[readonly] { border-style:dashed; color:#93c5fd; }
              textarea[disabled] { opacity:0.42; background:#1e293b; }`,
        bodyHtml: `<div class="sp-grid-3">
          <textarea rows="3" placeholder="Describe reproduction steps..."></textarea>
          <textarea rows="3" readonly>[SYS] Locked crash dump header</textarea>
          <textarea rows="3" disabled>Archived ticket (closed)</textarea>
        </div>`,
      },
      {
        id: 'ta-monospace-shader',
        title: '03 · Monospace WGSL Shader Code Editor <textarea>',
        titleZh: '03 · 等宽字体 WGSL 着色器代码编辑框 (DejaVu Sans Mono)',
        description: 'Renders indented shader source inside <textarea> using DejaVu Sans Mono.',
        descriptionZh: '在 <textarea> 中应用 DejaVu Sans Mono 等宽字体渲染缩进对齐的着色器代码。',
        attrs: ['font-family: DejaVu Sans Mono', 'white-space: pre'],
        height: 136,
        css: `textarea { width:100%; padding:8px 10px; border-radius:8px; border:1px solid #22c55e; background:#040810; color:#86efac; font-family:'DejaVu Sans Mono',monospace; font-size:11px; line-height:1.45; resize:none; }`,
        bodyHtml: `<textarea rows="4">@vertex fn vs_main(@builtin(vertex_index) idx: u32) -> @builtin(position) vec4<f32> {\n  return vec4<f32>(0.0, 0.0, 0.0, 1.0);\n}</textarea>`,
      },
      {
        id: 'ta-validation-required',
        title: '04 · Required <textarea> Validation (:invalid Empty vs :valid Populated)',
        titleZh: '04 · 必填文本域校验反馈 (:invalid 空值红框 vs :valid 绿框)',
        description: 'Applies :valid and :invalid border colors to required <textarea> controls.',
        descriptionZh:
          '测试 required 属性在 <textarea> 上触发 :invalid 红框告警与 :valid 绿框通过的效果。',
        attrs: ['required', ':valid', ':invalid'],
        height: 124,
        css: `textarea { width:100%; padding:6px 8px; border-radius:6px; background:#090d16; color:#f8fafc; font-family:inherit; font-size:11px; border:2px solid #334155; resize:none; }
              textarea:valid { border-color:#10b981; }
              textarea:invalid { border-color:#f43f5e; background:#2a0a12; }`,
        bodyHtml: `<div class="sp-grid-2">
          <textarea rows="2" required>Feedback provided (:valid)</textarea>
          <textarea rows="2" placeholder="Required feedback missing..." required></textarea>
        </div>`,
      },
      {
        id: 'ta-chat-composer',
        title: '05 · Squad Chat Composer Card (Flex <textarea> + Action Footer)',
        titleZh: '05 · 游戏小队聊天输入面板 (无边框 <textarea> + 底部发送工具条)',
        description:
          'Embeds borderless <textarea> inside a unified rounded card with channel pill and send button.',
        descriptionZh:
          '模拟现代聊天框：外层卡片承载圆角边框，内部嵌套无边框 <textarea> 与底部快捷发送条。',
        attrs: ['border: 0', 'unified composer card'],
        height: 138,
        css: `.comp { background:#090d16; border:1px solid #38bdf8; border-radius:10px; overflow:hidden; }
              .comp textarea { width:100%; border:0; background:transparent; color:#f8fafc; padding:8px 10px; font-family:inherit; font-size:12px; resize:none; }
              .cbar { padding:5px 10px; background:#131b2e; border-top:1px solid #26334d; display:flex; justify-content:space-between; align-items:center; }`,
        bodyHtml: `<div class="comp">
          <textarea rows="2">Need backup at Dragon Pit in 15s!</textarea>
          <div class="cbar"><span class="sp-pill">[Squad Channel]</span><span class="sp-pill" style="background:#2563eb;color:#fff;">Enter to Send</span></div>
        </div>`,
      },
    ],
  },
  {
    id: 'tag-form-fieldset',
    dimension: 'html',
    badge: '<form> <fieldset> <legend>',
    title: 'Form, Fieldset, Legend, Label & Output — Grouping & Disabled Cascade',
    titleZh: '<form> <fieldset> <legend> — 边框嵌入标题、级联禁用与表单输出',
    subtitle:
      '5 blocks testing <fieldset>+<legend> border notch, pill legends, fieldset[disabled] cascade, <label> bindings, and 2-column forms.',
    subtitleZh:
      '5 组逐项对比：测试 <fieldset>+<legend> 经典的穿线嵌入标题、胶囊标题、整组级联禁用、<label> 关联与双列设置表单。',
    section: 'html-form-controls',
    tags: ['form', 'fieldset', 'legend', 'label', 'output'],
    attributes: ['<fieldset>', '<legend>', 'fieldset[disabled]', 'for', '<output>'],
    specimens: [
      {
        id: 'fieldset-legend-notch',
        title: '01 · Classic <fieldset> Border Notch & Styled Pill <legend>',
        titleZh: '01 · 经典 <fieldset> 边框穿线缺口标题与带背景胶囊 <legend>',
        description: 'Compares how Browser and Blitz cut the top fieldset border around <legend>.',
        descriptionZh:
          '重点检验 Blitz 与浏览器在 <fieldset> 顶边框为 <legend> 留出穿线缺口及垂直跨线对齐上的细节差异。',
        attrs: ['<fieldset>', '<legend>'],
        height: 132,
        css: `fieldset { border:1.5px solid #3b82f6; border-radius:8px; padding:8px 12px; margin:0; background:#0f172a; }
              legend { padding:0 7px; color:#7dd3fc; font-weight:700; font-size:11px; }
              .pill-leg { background:#2563eb; color:#fff; padding:2px 10px; border-radius:999px; }`,
        bodyHtml: `<div class="sp-grid-2">
          <fieldset><legend>Graphics Profile</legend><div>Shadow Quality: Ultra</div></fieldset>
          <fieldset style="border-color:#a855f7;"><legend class="pill-leg">Pill Legend</legend><div>DLSS Mode: Quality</div></fieldset>
        </div>`,
      },
      {
        id: 'fieldset-disabled-cascade',
        title: '02 · <fieldset disabled> Cascading Disable Across Descendant Controls',
        titleZh: '02 · <fieldset disabled> 向所有后代控件自动级联禁用',
        description:
          'Disables inner <input>, <select>, and <button> simultaneously via parent fieldset[disabled].',
        descriptionZh:
          '仅在父级 <fieldset> 设置 disabled，验证内部输入框、下拉框与按钮是否同步进入禁用态。',
        attrs: ['<fieldset disabled>', ':disabled cascade'],
        height: 136,
        css: `fieldset { border:1px solid #334155; border-radius:8px; padding:8px 10px; margin:0; }
              fieldset[disabled] { opacity:0.48; }
              legend { padding:0 6px; font-size:11px; font-weight:700; color:#94a3b8; }
              input, button { padding:5px 8px; border-radius:5px; border:1px solid #475569; background:#090d16; color:#f8fafc; font-size:11px; }`,
        bodyHtml: `<div class="sp-grid-2">
          <fieldset><legend>Unlocked</legend><div class="sp-row"><input type="text" value="Active" style="width:90px;"><button type="button">Edit</button></div></fieldset>
          <fieldset disabled><legend>fieldset[disabled]</legend><div class="sp-row"><input type="text" value="Locked" style="width:90px;"><button type="button">Edit</button></div></fieldset>
        </div>`,
      },
      {
        id: 'label-explicit-implicit',
        title: '03 · <label for="..."> Stacked Field Labels vs Inline Wrapped Labels',
        titleZh: '03 · <label for> 上下堆叠表单标签与行内包裹式标签',
        description: 'Tests display: block uppercase eyebrow labels with required asterisk badges.',
        descriptionZh: '对比块级顶置大写字段标签（含红色必填星号）与行内水平对齐标签。',
        attrs: ['<label for>', 'display: block vs inline-flex'],
        height: 132,
        css: `.fl { display:block; font-size:10px; font-weight:700; text-transform:uppercase; letter-spacing:0.06em; color:#94a3b8; margin-bottom:4px; }
              .in { width:100%; padding:6px 8px; border-radius:6px; border:1px solid #334155; background:#090d16; color:#f8fafc; font-size:12px; }`,
        bodyHtml: `<div class="sp-grid-2">
          <div><label class="fl" for="lb-1">Clan Tag <span style="color:#f43f5e;">*</span></label><input class="in" id="lb-1" type="text" value="[FX]"></div>
          <div><label class="fl" for="lb-2">Server Port</label><input class="in" id="lb-2" type="number" value="7777"></div>
        </div>`,
      },
      {
        id: 'output-calculation-bar',
        title: '04 · <form> + Semantic <output> Live Stat Calculator Readout',
        titleZh: '04 · <form> 与语义化 <output> 属性计算汇总面板',
        description:
          'Renders semantic <output for="..."> badges summarizing computed DPS and EHP values.',
        descriptionZh: '在装备属性计算表单中使用 <output> 高亮展示合成后的总攻击力与有效生命值。',
        attrs: ['<form>', '<output name for>'],
        height: 120,
        css: `output { display:inline-block; padding:4px 10px; border-radius:6px; background:#052e16; border:1px solid #22c55e; color:#86efac; font-family:'DejaVu Sans Mono',monospace; font-weight:700; }`,
        bodyHtml: `<form class="sp-card sp-row" style="justify-content:space-between;">
          <div>Base 420 x Crit 1.85x</div>
          <div>Effective DPS: <output name="dps">777.0 / sec</output></div>
        </form>`,
      },
      {
        id: 'form-2col-grid',
        title: '05 · Practical 2-Column Game Keybind & Graphics <form>',
        titleZh: '05 · 实战双列对齐游戏显示设置 <form>',
        description: 'Combines form, fieldset, legend, label, select, checkbox, and submit button.',
        descriptionZh:
          '综合运用 form、fieldset、legend、label、select 与操作栏还原完整双列设置表单。',
        attrs: ['2-column form grid'],
        height: 152,
        css: `fieldset { border:1px solid #2b3b59; border-radius:8px; padding:8px 12px; margin:0; }
              legend { padding:0 6px; color:#38bdf8; font-weight:700; font-size:11px; }
              select, input[type="text"] { width:100%; padding:5px 7px; border-radius:5px; border:1px solid #334155; background:#090d16; color:#fff; font-size:11px; }`,
        bodyHtml: `<form><fieldset><legend>Display &amp; HUD</legend>
          <div class="sp-grid-2">
            <div><div class="sp-caption">Resolution</div><select><option selected>2560 x 1440</option></select></div>
            <div><div class="sp-caption">Profile Name</div><input type="text" value="Tournament"></div>
          </div>
        </fieldset></form>`,
      },
    ],
  },
  {
    id: 'tag-progress-meter',
    dimension: 'html',
    badge: '<progress> <meter>',
    title: 'Progress Bars & Threshold Meters (<progress> & <meter>)',
    titleZh: '<progress> 进度条与 <meter> 多阈值仪表 — 全档位及游戏血条对比',
    subtitle:
      '6 blocks covering progress 0-100%, indeterminate state, accent-color, meter optimal/warning/danger thresholds, and RPG HUD bars.',
    subtitleZh:
      '6 组逐项对比：涵盖 0-100% 确定进度、未定态 indeterminate、accent-color 定制、<meter> 绿/黄/红三段阈值自动变色及游戏生命护盾条。',
    section: 'html-form-controls',
    tags: ['progress', 'meter'],
    attributes: ['value', 'max', 'min', 'low', 'high', 'optimum', 'accent-color'],
    specimens: [
      {
        id: 'progress-4-stops',
        title: '01 · <progress> 4-Stop Fill Ladder (0% · 25% · 65% · 100%)',
        titleZh: '01 · <progress> 四档进度填充阶梯 (0% · 25% · 65% · 100%)',
        description: 'Compares track background and filled bar geometry from empty 0 to full 100.',
        descriptionZh:
          '对比空槽 0%、1/4、65% 与满槽 100% 时原生 <progress> 轨道和填充条的圆角与比例。',
        attrs: ['value="0"', 'value="25"', 'value="65"', 'value="100"'],
        height: 124,
        css: `progress { width:100%; height:14px; }`,
        bodyHtml: `<div class="sp-grid-4">
          <div><progress value="0" max="100"></progress><div class="sp-caption">0 / 100</div></div>
          <div><progress value="25" max="100"></progress><div class="sp-caption">25 / 100</div></div>
          <div><progress value="65" max="100"></progress><div class="sp-caption">65 / 100</div></div>
          <div><progress value="100" max="100"></progress><div class="sp-caption">100 / 100</div></div>
        </div>`,
      },
      {
        id: 'progress-indeterminate-accents',
        title: '02 · Indeterminate <progress> (No value) & Custom accent-color Bars',
        titleZh: '02 · 未定态 <progress> (无 value 属性) 与多色 accent-color 定制',
        description:
          'Tests indeterminate progress (omitted value attribute) alongside custom accent colors.',
        descriptionZh:
          '检验省略 value 属性时的未定态进度条外观，以及 CSS accent-color 对进度填充色的控制。',
        attrs: ['<progress> (indeterminate)', 'accent-color'],
        height: 124,
        css: `progress { width:100%; height:14px; }`,
        bodyHtml: `<div class="sp-grid-4">
          <div><progress></progress><div class="sp-caption">Indeterminate</div></div>
          <div><progress value="75" max="100" style="accent-color:#22c55e;"></progress><div class="sp-caption">Emerald</div></div>
          <div><progress value="75" max="100" style="accent-color:#a855f7;"></progress><div class="sp-caption">Violet</div></div>
          <div><progress value="75" max="100" style="accent-color:#f43f5e;"></progress><div class="sp-caption">Crimson</div></div>
        </div>`,
      },
      {
        id: 'meter-3-thresholds',
        title: '03 · <meter> Semantic Threshold Coloring (Optimal · Suboptimal · Critical)',
        titleZh: '03 · <meter> 三段语义阈值自动变色 (最佳绿 · 警告黄 · 危险红)',
        description:
          'With low="30" high="75" optimum="90": 88 is optimal (green), 50 is suboptimal (yellow), 15 is critical (red).',
        descriptionZh:
          '在 low="30" high="75" optimum="90" 规则下，验证 88（绿）、50（黄）、15（红）三档原生自动变色逻辑！',
        attrs: ['low="30" high="75" optimum="90"', 'value=88 | 50 | 15'],
        height: 130,
        css: `meter { width:100%; height:16px; }`,
        bodyHtml: `<div class="sp-grid-3">
          <div class="sp-card"><meter min="0" max="100" low="30" high="75" optimum="90" value="88"></meter><div class="sp-caption">88 (Optimal Green)</div></div>
          <div class="sp-card"><meter min="0" max="100" low="30" high="75" optimum="90" value="50"></meter><div class="sp-caption">50 (Suboptimal Yellow)</div></div>
          <div class="sp-card"><meter min="0" max="100" low="30" high="75" optimum="90" value="15"></meter><div class="sp-caption">15 (Critical Red)</div></div>
        </div>`,
      },
      {
        id: 'meter-inverted-optimum',
        title: '04 · Inverted <meter> (Lower Is Better, e.g., Ping Latency optimum="10")',
        titleZh: '04 · 反向阈值 <meter> (数值越低越优：如网络延迟 optimum="10")',
        description:
          'Flips optimum="10" below low="40" so 18ms renders green while 160ms renders danger.',
        descriptionZh:
          '将最佳值设为低端 optimum="10"（如网络 Ping 值），检验 18ms 绿色优与 160ms 红色高延迟的反向判定。',
        attrs: ['optimum="10" low="40" high="120"'],
        height: 126,
        css: `meter { width:100%; height:16px; }`,
        bodyHtml: `<div class="sp-grid-3">
          <div class="sp-card"><meter min="0" max="200" low="40" high="120" optimum="10" value="18"></meter><div class="sp-caption">18ms Ping (Good)</div></div>
          <div class="sp-card"><meter min="0" max="200" low="40" high="120" optimum="10" value="75"></meter><div class="sp-caption">75ms Ping (Warn)</div></div>
          <div class="sp-card"><meter min="0" max="200" low="40" high="120" optimum="10" value="165"></meter><div class="sp-caption">165ms Ping (Lag)</div></div>
        </div>`,
      },
      {
        id: 'progress-size-thickness',
        title: '05 · Thin Hairline (4px) vs Standard (12px) vs Thick Banner (24px) Gauges',
        titleZh: '05 · 极细发丝进度条 (4px) vs 标准 (12px) vs 宽幅能量槽 (24px)',
        description:
          'Tests height scaling of <progress> and <meter> across extreme thickness ratios.',
        descriptionZh: '对比 4px 顶部加载细条、12px 常规条与 24px 宽幅技能蓄力槽的高度自适应表现。',
        attrs: ['height: 4px | 12px | 24px'],
        height: 134,
        bodyHtml: `<div style="display:flex;flex-direction:column;gap:8px;">
          <div><progress value="82" max="100" style="width:100%;height:4px;display:block;"></progress><div class="sp-caption">4px hairline</div></div>
          <div><progress value="64" max="100" style="width:100%;height:12px;display:block;"></progress><div class="sp-caption">12px standard</div></div>
          <div><meter min="0" max="100" low="25" high="75" optimum="90" value="85" style="width:100%;height:22px;display:block;"></meter><div class="sp-caption">22px thick meter</div></div>
        </div>`,
      },
      {
        id: 'hud-boss-status-card',
        title: '06 · Practical Boss Encounter HUD (Patch Download + Shield & HP Meters)',
        titleZh: '06 · 实战 Boss 血条与护盾状态面板 (<progress> + <meter> 组合)',
        description:
          'Combines <progress> and <meter> with monospace numeric counters inside a game HUD frame.',
        descriptionZh:
          '组合 <progress> 护盾条与低血量告警 <meter> 构建完整的 Boss 战斗状态监控卡。',
        attrs: ['HUD composition'],
        height: 136,
        css: `.hud { display:grid; grid-template-columns:64px 1fr 70px; align-items:center; gap:6px 10px; }`,
        bodyHtml: `<div class="sp-card hud">
          <strong>SHIELD</strong><progress value="78" max="100" style="width:100%;height:12px;accent-color:#38bdf8;"></progress><span style="text-align:right;font-family:'DejaVu Sans Mono',monospace;font-size:11px;">7,800</span>
          <strong>ARMOR</strong><meter min="0" max="100" low="30" high="75" optimum="95" value="22" style="width:100%;height:14px;"></meter><span style="text-align:right;font-family:'DejaVu Sans Mono',monospace;font-size:11px;color:#fda4af;">22% LOW</span>
        </div>`,
      },
    ],
  },
];
