import type { AtlasPage } from './atlas-types.ts';

export const SPEC_HTML_FORMS: readonly AtlasPage[] = [
  {
    id: 'tag-button',
    dimension: 'html',
    badge: '<button>',
    title: 'Button Element (<button>) — Types, Sizes, Surfaces, Fonts & Rich Flex Children',
    titleZh: '<button> 按钮标签 — type 行为、四档尺寸、五种材质、四套字体与多子节点组合',
    subtitle:
      '6 blocks isolating button types, XS–LG sizing, 5 surface styles, disabled states, 4 font families, and rich SVG+badge flex children.',
    subtitleZh:
      '6 组深度差分：逐项对比 button/submit/reset、四档尺寸阶梯、5 种材质表面、禁用态、4 套字体切换及内嵌 SVG 图标与角标的复杂按钮。',
    section: 'html-form-controls',
    tags: ['button'],
    defaultDisplay: 'inline-block',
    attributes: [
      'type="button|submit|reset"',
      'disabled',
      'height',
      'border-radius',
      'box-shadow',
      'font-family',
    ],
    specimens: [
      {
        id: 'btn-types-defaults',
        propDim: 'props',
        title: '01 · Semantic type="button" · type="submit" · type="reset" & Omitted Default',
        titleZh: '01 · 按钮语义类型对比 (type="button" · type="submit" · type="reset" · 省略默认)',
        description:
          'Compares attribute-targeted CSS rules button[type="..."] across all 3 button types.',
        descriptionZh:
          '通过属性选择器 button[type="..."] 检验三种标准按钮类型与省略 type 时的默认框体渲染。',
        attrs: ['type="button"', 'type="submit"', 'type="reset"'],
        height: 116,
        css: `button { padding:7px 12px; border-radius:7px; border:1px solid #334155; background:#131b2e; color:#f8fafc; font-weight:700; font-size:12px; }
              button[type="submit"] { background:#2563eb; border-color:#60a5fa; }
              button[type="reset"] { background:#7f1d1d; border-color:#f87171; }`,
        bodyHtml: `<div class="sp-row">
          <button>Default</button>
          <button type="button">type="button"</button>
          <button type="submit">type="submit"</button>
          <button type="reset">type="reset"</button>
        </div>`,
      },
      {
        id: 'btn-disabled-pseudo',
        propDim: 'states',
        title: '02 · Enabled vs disabled Attribute & :disabled Opacity/Cursor Fallback',
        titleZh: '02 · 启用态 vs disabled 属性禁用态与 :disabled 伪类降级样式',
        description:
          'Verifies button:disabled selector matching across solid, outline, and danger buttons.',
        descriptionZh: '验证 :disabled 伪类在主按钮、描边按钮与高危按钮上的置灰和半透明降级效果。',
        attrs: ['disabled', 'button:disabled'],
        height: 114,
        css: `button { padding:7px 13px; border-radius:7px; font-size:12px; font-weight:700; background:#2563eb; color:#fff; border:1px solid #60a5fa; }
              button:disabled { opacity:0.38; background:#1e293b; border-color:#334155; color:#94a3b8; }`,
        bodyHtml: `<div class="sp-row">
          <button type="button">Active Ready</button>
          <button type="button" disabled>Disabled Action</button>
          <button type="submit" disabled>Cooldown (14s)</button>
        </div>`,
      },
      {
        id: 'btn-size-ladder',
        propDim: 'size-box',
        title: '03 · 4-Step Button Size Scale (XS 24px · SM 30px · MD 36px · LG 44px Pill)',
        titleZh: '03 · 四档高度与胶囊圆角阶梯 (XS 24px · SM 30px · MD 36px · LG 44px)',
        description:
          'Tests vertical text centering and padding balance from micro 24px to 44px hero CTA.',
        descriptionZh: '检验从 24px 微型工具按钮到 44px 胶囊主按钮的内边距与文字垂直居中精度。',
        attrs: ['height: 24px | 30px | 36px | 44px', 'border-radius: 999px'],
        height: 120,
        css: `button { background:#2563eb; color:#fff; border:1px solid #60a5fa; border-radius:7px; font-weight:700; }`,
        bodyHtml: `<div class="sp-row" style="align-items:center;">
          <button type="button" style="height:24px;padding:0 8px;font-size:10px;">XS 24px</button>
          <button type="button" style="height:30px;padding:0 11px;font-size:11px;">SM 30px</button>
          <button type="button" style="height:36px;padding:0 14px;font-size:13px;">MD 36px</button>
          <button type="button" style="height:44px;padding:0 18px;font-size:14px;border-radius:999px;background:#7c3aed;border-color:#c084fc;">LG 44px Pill</button>
        </div>`,
      },
      {
        id: 'btn-surfaces',
        propDim: 'color-surface',
        title:
          '04 · 5 Visual Surfaces (Gradient · Outline · Ghost · Crimson Danger · 3D Gold Bevel)',
        titleZh: '04 · 5 种视觉材质表面 (渐变发光 · 线框 · 幽灵透明 · 危险红 · 3D 底部斜角)',
        description: 'Tests gradients, transparent backgrounds, and thick bottom 3D bevel borders.',
        descriptionZh: '对比渐变色、透明描边、幽灵按钮以及带 3px 底部厚度阴影的立体游戏按钮。',
        attrs: ['linear-gradient', 'border-bottom: 3px solid', 'box-shadow'],
        height: 116,
        css: `button { padding:7px 12px; border-radius:8px; font-size:12px; font-weight:700; }`,
        bodyHtml: `<div class="sp-row">
          <button type="button" style="background:linear-gradient(135deg,#6366f1,#06b6d4);color:#fff;border:1px solid #7dd3fc;">Gradient</button>
          <button type="button" style="background:transparent;color:#e2e8f0;border:1.5px solid #475569;">Outline</button>
          <button type="button" style="background:rgba(56,189,248,0.12);color:#38bdf8;border:1px solid transparent;">Ghost</button>
          <button type="button" style="background:#be123c;color:#fff;border:1px solid #fb7185;">Danger</button>
          <button type="button" style="background:#eab308;color:#0f172a;border:0;border-bottom:3px solid #a16207;">3D Gold</button>
        </div>`,
      },
      {
        id: 'btn-fonts-weights',
        propDim: 'typography',
        title: '05 · 4 Font Families & Weights Inside <button> (Sans · Mono · Antonio 700 · OCR-A)',
        titleZh: '05 · 按钮内 4 套字体家族与字距切换 (Sans · 等宽 Mono · Antonio 窄体 · OCR-A)',
        description: 'Compares button width auto-sizing across 4 distinct loaded TTF families.',
        descriptionZh: '在 <button> 内切换四套真实 TTF 字体族与大写字距，对比按钮盒自适应宽度。',
        attrs: ['font-family (4 fonts)', 'letter-spacing: 1px'],
        height: 118,
        css: `button { padding:7px 12px; border-radius:7px; background:#172554; border:1px solid #3b82f6; color:#f8fafc; }`,
        bodyHtml: `<div class="sp-row">
          <button type="button" style="font-family:'DejaVu Sans',sans-serif;font-weight:700;">DejaVu 700</button>
          <button type="button" style="font-family:'DejaVu Sans Mono',monospace;font-size:11px;color:#7dd3fc;">EXEC_01</button>
          <button type="button" style="font-family:'Antonio',sans-serif;font-weight:700;font-size:15px;letter-spacing:1px;background:#3b0764;border-color:#c084fc;">DEPLOY MECH</button>
          <button type="button" style="font-family:'DejaVu Sans Mono',monospace;font-size:11px;background:#052e16;border-color:#22c55e;color:#86efac;">READY</button>
        </div>`,
      },
      {
        id: 'btn-rich-children-group',
        propDim: 'composition',
        title:
          '06 · Multi-Child Flex Button (SVG + Two-Line Text + Counter) & Joined Toolbar Group',
        titleZh: '06 · 多子节点复合按钮 (SVG 图标 + 双行标题 + 角标) 与无缝拼接按钮组',
        description:
          'Tests nested block/flex children inside <button> alongside a segmented button bar.',
        descriptionZh:
          '左侧验证按钮内嵌 SVG 与双行左对齐文本，右侧验证首尾圆角无缝拼接的工具栏按钮组。',
        attrs: ['display: inline-flex', 'nested <div> + <svg>', ':first-child/:last-child'],
        height: 124,
        css: `.rbtn { display:inline-flex; align-items:center; gap:9px; padding:7px 12px; border-radius:9px; background:#131b2e; border:1px solid #38bdf8; color:#f8fafc; text-align:left; }
              .grp { display:inline-flex; }
              .grp button { padding:7px 10px; background:#131b2e; border:1px solid #334155; color:#e2e8f0; border-radius:0; font-size:11px; font-weight:700; }
              .grp button:first-child { border-radius:7px 0 0 7px; background:#2563eb; border-color:#3b82f6; }
              .grp button:last-child { border-radius:0 7px 7px 0; }`,
        bodyHtml: `<div class="sp-row" style="justify-content:space-between;">
          <button type="button" class="rbtn">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#38bdf8" stroke-width="2.2"><polygon points="12 2 15 9 22 9 16 14 18 21 12 17 6 21 8 14 2 9 9 9"></polygon></svg>
            <div><div style="font-weight:700;font-size:12px;">Ranked Queue</div><div style="font-size:10px;color:#94a3b8;">Est. 00:14</div></div>
            <span class="sp-pill">5v5</span>
          </button>
          <div class="grp"><button type="button">1D</button><button type="button">7D</button><button type="button">30D</button></div>
        </div>`,
      },
    ],
  },
  {
    id: 'tag-form',
    dimension: 'html',
    badge: '<form>',
    title: 'Form Container (<form>) — Validation Pseudos (:valid/:invalid), Layouts & Themes',
    titleZh: '<form> 表单根容器 — 聚合校验伪类 (form:valid / form:invalid)、网格布局与卡片表面',
    subtitle:
      '5 blocks testing <form> block flow, form-level :valid/:invalid cascade, novalidate, inline toolbar forms, and multi-column forms.',
    subtitleZh:
      '5 组深度差分：检验 <form> 块级默认流、整表聚合 :valid / :invalid 伪类状态、行内搜索表单、主题表面与双列设置表单。',
    section: 'html-form-controls',
    tags: ['form', 'input', 'button'],
    defaultDisplay: 'block',
    attributes: ['action', 'method', 'novalidate', 'autocomplete', 'form:valid', 'form:invalid'],
    specimens: [
      {
        id: 'form-block-defaults',
        propDim: 'props',
        title: '01 · Block Flow Defaults & Attribute Targeting (form[method="post"])',
        titleZh: '01 · <form> 默认零边距块级盒模型与 method/action 属性选择器',
        description:
          'Verifies UA margin: 0 block container behavior and attribute-styled form headers.',
        descriptionZh:
          '验证 <form> 默认占满父宽、零外边距以及通过 form[method="post"] 定制边框的表现。',
        attrs: ['action', 'method="get|post"', 'autocomplete="off"'],
        height: 118,
        css: `form { padding:9px 12px; border-radius:8px; border:1px solid #334155; background:#131b2e; }
              form[method="post"] { border-color:#38bdf8; background:#0f172a; }`,
        bodyHtml: `<div class="sp-grid-2">
          <form method="get" action="#q"><strong>GET Query Form</strong><div class="sp-caption">action="#q"</div></form>
          <form method="post" action="#save" autocomplete="off"><strong>POST Mutation Form</strong><div class="sp-caption">method="post"</div></form>
        </div>`,
      },
      {
        id: 'form-aggregate-validity',
        propDim: 'states',
        title: '02 · Aggregate Form Validity Pseudo-Classes (form:valid vs form:invalid)',
        titleZh:
          '02 · 整表聚合校验伪类 (所有子控件合规触发 form:valid vs 任一缺失触发 form:invalid)',
        description:
          'HTML/Stylo marks an entire <form> as :invalid whenever any descendant required control is invalid.',
        descriptionZh:
          '核心引擎测试：只要表单内存在任一未填的 required 子输入框，父级 form:invalid 即刻生效变红！',
        attrs: ['form:valid', 'form:invalid', 'required descendant'],
        height: 132,
        css: `form { padding:8px 10px; border-radius:8px; border:2px solid #334155; background:#131b2e; }
              form:valid { border-color:#10b981; background:#052e16; }
              form:invalid { border-color:#f43f5e; background:#2a0a12; }
              input { width:100%; margin-top:5px; padding:5px 7px; border-radius:5px; border:1px solid #475569; background:#090d16; color:#fff; font-size:11px; }`,
        bodyHtml: `<div class="sp-grid-2">
          <form><strong>form:valid</strong><input type="text" value="All required filled" required></form>
          <form><strong>form:invalid</strong><input type="text" placeholder="Missing required..." required></form>
        </div>`,
      },
      {
        id: 'form-inline-vs-grid-sizing',
        propDim: 'size-box',
        title: '03 · Inline Pill Toolbar <form> (display: inline-flex) vs 2-Column Grid <form>',
        titleZh: '03 · 行内胶囊工具条 <form> 与双列 CSS Grid 表单盒模型',
        description: 'Tests <form> directly functioning as a flex row or CSS grid container.',
        descriptionZh:
          '直接将 <form> 设为 inline-flex 紧凑搜索胶囊或双列 Grid 容器，测试布局引擎兼容性。',
        attrs: ['form { display: inline-flex }', 'form { display: grid }'],
        height: 126,
        bodyHtml: `<div style="display:flex;flex-direction:column;gap:8px;">
          <form style="display:inline-flex;align-items:center;gap:6px;padding:4px 6px 4px 12px;border-radius:999px;background:#131b2e;border:1px solid #38bdf8;align-self:flex-start;">
            <span style="font-size:11px;color:#7dd3fc;">Filter:</span>
            <input type="text" value="Mythic" style="width:84px;border:0;background:transparent;color:#fff;font-size:11px;">
            <button type="submit" style="padding:4px 10px;border-radius:999px;background:#2563eb;border:0;color:#fff;font-size:10px;font-weight:700;">Go</button>
          </form>
          <form style="display:grid;grid-template-columns:1fr 1fr;gap:8px;padding:7px 10px;border-radius:8px;background:#131b2e;border:1px solid #28354f;">
            <div>Col 1 Field</div><div>Col 2 Field</div>
          </form>
        </div>`,
      },
      {
        id: 'form-surface-themes',
        propDim: 'color-surface',
        title: '04 · Elevated Glass Card <form> vs High-Contrast Light Dialog <form>',
        titleZh: '04 · 深色霓虹悬浮卡片 <form> vs 浅白高对比度登录 <form>',
        description:
          'Tests box-shadow, gradient borders, and inherited color contrast across dark and light forms.',
        descriptionZh: '对比暗黑发光面板与纯白浅色主题下 <form> 的色彩继承、边框与外投影质量。',
        attrs: ['box-shadow', 'light vs dark form surface'],
        height: 124,
        bodyHtml: `<div class="sp-grid-2">
          <form style="padding:10px 12px;border-radius:10px;background:#0f172a;border:1px solid #6366f1;box-shadow:0 8px 18px rgba(0,0,0,0.65);">
            <strong style="color:#a5b4fc;">Dark Neon Form</strong><div class="sp-caption">Elevated shadow</div>
          </form>
          <form style="padding:10px 12px;border-radius:10px;background:#f8fafc;border:1px solid #cbd5e1;color:#0f172a;">
            <strong>Light Paper Form</strong><div style="font-size:10px;color:#475569;margin-top:3px;">Crisp dark ink</div>
          </form>
        </div>`,
      },
      {
        id: 'form-typography-hud',
        propDim: 'typography',
        title: '05 · Multi-Font Matchmaking Lobby <form> (Antonio Header + Sans Fields + OCR Ping)',
        titleZh: '05 · 多字体层级大厅配置表单 (Antonio 标题 + Sans 字段 + OCR 延迟读数)',
        description: 'Verifies font-family inheritance down into form labels and controls.',
        descriptionZh: '在完整 <form> 中组合窄体大标题、标准无衬线说明与科幻等宽状态码。',
        attrs: ['font inheritance in <form>'],
        height: 132,
        bodyHtml: `<form class="sp-card" style="border-color:#38bdf8;display:flex;justify-content:space-between;align-items:center;">
          <div>
            <div style="font-family:'Antonio',sans-serif;font-size:18px;font-weight:700;letter-spacing:0.8px;">CUSTOM LOBBY #409</div>
            <div style="font-size:11px;color:#94a3b8;">Map: Orbital Dock · Max 10 Players</div>
          </div>
          <div style="display:flex;align-items:center;gap:8px;">
            <span style="font-family:'DejaVu Sans Mono',monospace;font-size:11px;color:#4ade80;">14MS</span>
            <button type="submit" style="padding:7px 14px;border-radius:7px;background:#2563eb;border:1px solid #60a5fa;color:#fff;font-weight:700;">Start</button>
          </div>
        </form>`,
      },
    ],
  },
  {
    id: 'tag-fieldset',
    dimension: 'html',
    badge: '<fieldset>',
    title: 'Fieldset Group (<fieldset>) — Border Notch, Disabled Cascade, Grid & Surfaces',
    titleZh: '<fieldset> 表单分组框 — 顶边穿线缺口、disabled 后代级联禁用、网格兼容与材质',
    subtitle:
      '5 blocks isolating <fieldset> default groove border vs solid/dashed, fieldset[disabled] cascade, min-width: 0 overflow behavior, surfaces, and inner grids.',
    subtitleZh:
      '5 组深度差分：专门检验 <fieldset> 的顶边框缺口几何、disabled 属性对所有子控件的级联禁用、内外网格排版与主题材质。',
    section: 'html-form-controls',
    tags: ['fieldset', 'legend', 'input'],
    defaultDisplay: 'block',
    attributes: ['disabled', 'name', 'border-style', 'min-inline-size', 'fieldset:disabled'],
    specimens: [
      {
        id: 'fieldset-border-styles',
        propDim: 'props',
        title: '01 · UA Default Groove vs Solid vs Dashed <fieldset> Frame Around <legend>',
        titleZh: '01 · 默认 3D Groove 边框 vs 现代实线 vs 虚线 <fieldset> 穿线框对比',
        description:
          'Compares default UA 2px groove border against custom solid and dashed borders.',
        descriptionZh: '对比未重置边框时的 UA 默认 3D 凹槽框与自定义实线/虚线圆角分组框。',
        attrs: ['UA default groove', 'border: 1.5px solid', 'border: 1.5px dashed'],
        height: 128,
        bodyHtml: `<div class="sp-grid-3">
          <fieldset style="margin:0;padding:6px 8px;"><legend>UA Default</legend>2px groove</fieldset>
          <fieldset style="margin:0;padding:6px 8px;border:1.5px solid #38bdf8;border-radius:8px;background:#131b2e;"><legend style="color:#7dd3fc;padding:0 5px;">Solid</legend>Rounded 8px</fieldset>
          <fieldset style="margin:0;padding:6px 8px;border:1.5px dashed #a855f7;border-radius:8px;"><legend style="color:#d8b4fe;padding:0 5px;">Dashed</legend>Zone group</fieldset>
        </div>`,
      },
      {
        id: 'fieldset-disabled-cascade',
        propDim: 'states',
        title: '02 · <fieldset disabled> Cascade — Disables All Descendant Controls Except Legend',
        titleZh: '02 · <fieldset disabled> 级联禁用 — 一键冻结组内全部输入框与按钮',
        description:
          'Verifies that setting disabled on <fieldset> matches :disabled on all inner form controls.',
        descriptionZh:
          '仅在 <fieldset> 上声明 disabled，检验组内 input 与 button 是否全部自动命中 :disabled 伪类。',
        attrs: ['<fieldset disabled>', 'descendant :disabled'],
        height: 134,
        css: `fieldset { margin:0; padding:8px 10px; border:1px solid #334155; border-radius:8px; background:#131b2e; }
              fieldset:disabled { opacity:0.45; }
              input, button { padding:5px 8px; border-radius:5px; border:1px solid #475569; background:#090d16; color:#fff; font-size:11px; }`,
        bodyHtml: `<div class="sp-grid-2">
          <fieldset><legend style="color:#4ade80;padding:0 5px;">Enabled Group</legend><div class="sp-row"><input type="text" value="Editable" style="width:92px;"><button type="button">Save</button></div></fieldset>
          <fieldset disabled><legend style="color:#fda4af;padding:0 5px;">fieldset[disabled]</legend><div class="sp-row"><input type="text" value="Frozen" style="width:92px;"><button type="button">Save</button></div></fieldset>
        </div>`,
      },
      {
        id: 'fieldset-flex-grid-inner',
        propDim: 'size-box',
        title: '03 · <fieldset style="display: grid / flex"> Direct Layout Container Probe',
        titleZh: '03 · 直接对 <fieldset> 设置 display: grid / flex 的浏览器历史兼容探针',
        description:
          'Historically browsers had special fieldset anonymous box quirks for display: flex/grid — tests Blitz vs Chromium parity!',
        descriptionZh:
          '专业 Web 痛点测试：历史上浏览器对 <fieldset style="display:grid"> 有匿名渲染盒特殊处理，直观对比 Blitz 与 Chromium 表现！',
        attrs: ['fieldset { display: grid }', 'fieldset { display: flex }'],
        height: 132,
        bodyHtml: `<div class="sp-grid-2">
          <fieldset style="margin:0;padding:8px;border:1px solid #38bdf8;border-radius:8px;display:grid;grid-template-columns:1fr 1fr;gap:6px;">
            <legend style="padding:0 6px;color:#7dd3fc;font-weight:700;">Grid Fieldset</legend>
            <div class="sp-card">Cell A</div><div class="sp-card">Cell B</div>
          </fieldset>
          <fieldset style="margin:0;padding:8px;border:1px solid #22c55e;border-radius:8px;display:flex;justify-content:space-between;align-items:center;">
            <legend style="padding:0 6px;color:#86efac;font-weight:700;">Flex Fieldset</legend>
            <span class="sp-pill">Left</span><span class="sp-pill">Right</span>
          </fieldset>
        </div>`,
      },
      {
        id: 'fieldset-surfaces',
        propDim: 'color-surface',
        title: '04 · Borderless Card <fieldset> vs Left-Accent Stripe <fieldset> vs Inset Well',
        titleZh: '04 · 无外框卡片化 <fieldset>、左侧高亮竖条与内凹阴影分组槽',
        description: 'Modern design system alternatives to traditional 4-sided fieldset borders.',
        descriptionZh:
          '展示现代设计系统中去除老式四周边框后的卡片化、左侧色条与内凹阴影 <fieldset> 视觉样式。',
        attrs: ['border: 0', 'border-left: 4px solid', 'box-shadow: inset'],
        height: 126,
        bodyHtml: `<div class="sp-grid-3">
          <fieldset style="margin:0;border:0;background:#172554;border-radius:8px;padding:8px 10px;"><legend style="font-weight:700;color:#93c5fd;">Card Surface</legend>border: 0</fieldset>
          <fieldset style="margin:0;border:0;border-left:4px solid #22c55e;background:#131b2e;padding:8px 10px;"><legend style="font-weight:700;color:#86efac;">Left Stripe</legend>4px accent</fieldset>
          <fieldset style="margin:0;border:1px solid #28354f;background:#070b14;box-shadow:inset 0 3px 10px #000;border-radius:8px;padding:8px 10px;"><legend style="color:#cbd5e1;padding:0 4px;">Inset Well</legend>Recessed</fieldset>
        </div>`,
      },
      {
        id: 'fieldset-nested-typography',
        propDim: 'typography',
        title: '05 · Nested <fieldset> Hierarchy with Multi-Font Legends',
        titleZh: '05 · 双层嵌套 <fieldset> 与多字体分组层级',
        description: 'Nests a sub-fieldset inside an outer graphics settings fieldset.',
        descriptionZh: '测试外层与内层双级 <fieldset> 嵌套时的内边距累加与不同字体标题层次。',
        attrs: ['nested <fieldset>', 'Antonio + Mono'],
        height: 144,
        bodyHtml: `<fieldset style="margin:0;padding:8px 12px;border:1.5px solid #3b82f6;border-radius:9px;background:#0f172a;">
          <legend style="font-family:'Antonio',sans-serif;font-size:15px;font-weight:700;padding:0 6px;color:#7dd3fc;">RENDER PIPELINE</legend>
          <fieldset style="margin:2px 0 0;padding:6px 10px;border:1px dashed #475569;border-radius:6px;">
            <legend style="font-family:'DejaVu Sans Mono',monospace;font-size:10px;padding:0 5px;color:#fde047;">POST_FX_STAGE</legend>
            <div style="font-size:11px;">Bloom + ACES Filmic Tonemapping</div>
          </fieldset>
        </fieldset>`,
      },
    ],
  },
  {
    id: 'tag-legend',
    dimension: 'html',
    badge: '<legend>',
    title: 'Fieldset Caption (<legend>) — Horizontal Alignment, Pill Badges, Fonts & Wrapping',
    titleZh: '<legend> 分组框标题 — 左/中/右跨线对齐、胶囊徽章化、四字体与长标题折行',
    subtitle:
      '5 blocks isolating <legend> horizontal alignment (margin: 0 auto / margin-left: auto), pill backgrounds, multi-font sizing, flex icon legends, and profile audit probe.',
    subtitleZh:
      '5 组深度差分：专门测试 <legend> 在顶边框上的左/中/右水平定位、实心胶囊背景跨线居中、四套字体字号、内嵌图标及长文本折行！',
    section: 'html-form-controls',
    tags: ['legend', 'fieldset'],
    defaultDisplay: 'block',
    attributes: ['margin: 0 auto', 'margin-left: auto', 'padding', 'background', 'border-radius'],
    specimens: [
      {
        id: 'legend-horizontal-positions',
        propDim: 'props',
        title:
          '01 · Left Default vs Centered (margin: 0 auto) vs Right-Aligned (margin-left: auto) <legend>',
        titleZh: '01 · <legend> 在顶边框上的左对齐 · 居中 (margin: 0 auto) · 右对齐定位对比',
        description:
          'Tests CSS auto margins positioning <legend> along the top border notch of <fieldset>.',
        descriptionZh:
          '核心布局测试：利用 margin: 0 auto 与 margin-left: auto 将穿线标题移动到顶边框正中或右侧！',
        attrs: ['default left', 'margin: 0 auto', 'margin-left: auto'],
        height: 132,
        css: `fieldset { margin:0; padding:8px 10px; border:1.5px solid #38bdf8; border-radius:8px; background:#131b2e; }
              legend { padding:0 6px; font-weight:700; color:#7dd3fc; font-size:11px; }`,
        bodyHtml: `<div class="sp-grid-3">
          <fieldset><legend>Left</legend>Start notch</fieldset>
          <fieldset><legend style="margin:0 auto;color:#fde047;">Centered</legend>0 auto</fieldset>
          <fieldset><legend style="margin-left:auto;color:#86efac;">Right</legend>left: auto</fieldset>
        </div>`,
      },
      {
        id: 'legend-pill-badges',
        propDim: 'color-surface',
        title: '02 · Solid Pill, Outlined Chip & Gradient Banner <legend> Straddling Border Line',
        titleZh: '02 · 实心胶囊、描边芯片与渐变铭牌 <legend> 跨顶边框垂直居中对齐',
        description:
          'Verifies vertical straddling of the fieldset top border when <legend> has padding and background.',
        descriptionZh:
          '当 <legend> 带有实心背景和圆角内边距时，检验顶边框线是否精准穿过胶囊垂直中心线。',
        attrs: ['border-radius: 999px', 'background: linear-gradient'],
        height: 132,
        css: `fieldset { margin:0; padding:10px; border:1.5px solid #334155; border-radius:8px; background:#0f172a; }`,
        bodyHtml: `<div class="sp-grid-3">
          <fieldset style="border-color:#3b82f6;"><legend style="background:#2563eb;color:#fff;padding:2px 10px;border-radius:999px;font-weight:700;font-size:10px;">SOLID PILL</legend>Body</fieldset>
          <fieldset style="border-color:#22c55e;"><legend style="background:#052e16;border:1px solid #22c55e;color:#86efac;padding:2px 9px;border-radius:5px;font-weight:700;font-size:10px;">CHIP</legend>Body</fieldset>
          <fieldset style="border-color:#c084fc;"><legend style="background:linear-gradient(90deg,#7c3aed,#ec4899);color:#fff;padding:2px 10px;border-radius:6px;font-weight:700;font-size:10px;">GRADIENT</legend>Body</fieldset>
        </div>`,
      },
      {
        id: 'legend-size-wrapping',
        propDim: 'size-box',
        title: '03 · Large 20px Display <legend> & Long Wrapping Multi-Word <legend> Box',
        titleZh: '03 · 20px 大字号 <legend> 跨线偏移与超长多词自动折行 <legend>',
        description:
          'Tests top-border offset math when legend height grows due to large font size or wrapping.',
        descriptionZh:
          '当 <legend> 字号放大至 20px 或因文字过长折成两行时，检验 <fieldset> 顶边框向下退让的偏移计算。',
        attrs: ['font-size: 20px', 'max-width: 150px wrap'],
        height: 138,
        css: `fieldset { margin:0; padding:8px 10px; border:1.5px solid #38bdf8; border-radius:8px; background:#131b2e; }`,
        bodyHtml: `<div class="sp-grid-2">
          <fieldset><legend style="font-family:'Antonio',sans-serif;font-size:20px;font-weight:700;padding:0 6px;color:#fde047;">20PX TALL LEGEND</legend>Border shifts to mid-height</fieldset>
          <fieldset><legend style="max-width:155px;padding:0 6px;font-weight:700;color:#93c5fd;font-size:11px;">Multi-Line Wrapping Legend Caption Text</legend>2-line legend box</fieldset>
        </div>`,
      },
      {
        id: 'legend-four-fonts',
        propDim: 'typography',
        title: '04 · 4 Loaded Font Families & Letter-Spacing on <legend>',
        titleZh: '04 · <legend> 四套字体切换与宽字距大写排版对比',
        description:
          'Compares DejaVu Sans, DejaVu Mono, Antonio Bold, and OCR-A inside fieldset legends.',
        descriptionZh:
          '对比四套真实 TTF 字体在 <legend> 穿线缺口宽度计算上的精确度（缺口宽度必须紧贴字宽）。',
        attrs: ['4 font families notch width'],
        height: 136,
        css: `fieldset { margin:0; padding:7px 9px; border:1px solid #475569; border-radius:7px; background:#131b2e; font-size:10px; color:#94a3b8; }
              legend { padding:0 5px; color:#f8fafc; }`,
        bodyHtml: `<div class="sp-grid-4">
          <fieldset><legend style="font-family:'DejaVu Sans',sans-serif;font-weight:700;">Sans</legend>Notch</fieldset>
          <fieldset><legend style="font-family:'DejaVu Sans Mono',monospace;color:#7dd3fc;">MONO</legend>Notch</fieldset>
          <fieldset><legend style="font-family:'Antonio',sans-serif;font-weight:700;font-size:15px;color:#fde047;">ANTONIO</legend>Notch</fieldset>
          <fieldset><legend style="font-family:'DejaVu Sans Mono',monospace;color:#86efac;">OCR_A</legend>Notch</fieldset>
        </div>`,
      },
      {
        id: 'legend-icon-badge-slot',
        propDim: 'composition',
        title: '05 · Rich Flex <legend> Containing Inline SVG Icon + Title + Status Pill',
        titleZh: '05 · 内嵌 SVG 图标 + 标题 + 状态胶囊的复合 Flex <legend>',
        description:
          'Places display: inline-flex elements inside <legend> for rich section headers.',
        descriptionZh: '在 <legend> 内使用 inline-flex 排布矢量图标、主标题与状态标签。',
        attrs: ['legend { display: inline-flex }'],
        height: 124,
        bodyHtml: `<fieldset style="margin:0;padding:10px 14px;border:1.5px solid #22c55e;border-radius:9px;background:#052e16;">
          <legend style="display:inline-flex;align-items:center;gap:6px;padding:2px 10px;background:#064e3b;border:1px solid #34d399;border-radius:999px;font-weight:700;color:#ecfdf5;">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="#4ade80" stroke-width="2.5"><path d="M20 6L9 17l-5-5"></path></svg>
            <span>ANTI-CHEAT SHIELD</span>
            <span style="font-size:9px;color:#86efac;">ACTIVE</span>
          </legend>
          <div style="font-size:11px;color:#a7f3d0;">Kernel integrity &amp; packet signing verified.</div>
        </fieldset>`,
      },
    ],
  },
  {
    id: 'tag-label',
    dimension: 'html',
    badge: '<label>',
    title: 'Form Label (<label>) — Explicit for="...", Implicit Wrapping, States & Typography',
    titleZh: '<label> 表单关联标签 — for 显式绑定、包裹式隐式绑定、状态联动与四字体排版',
    subtitle:
      '5 blocks covering explicit for/id vs wrapped implicit labels, :has(:disabled/:invalid) state styling, block vs inline sizing, chip toggles, and 4-font typography.',
    subtitleZh:
      '5 组深度差分：对比 for 属性显式关联与嵌套包裹式标签、:has(:invalid/:disabled) 状态联动变色、顶置/左置网格尺寸、胶囊开关化标签与四字体排版。',
    section: 'html-form-controls',
    tags: ['label', 'input'],
    defaultDisplay: 'inline',
    attributes: [
      'for',
      'display: block | inline-flex',
      'label:has(:checked)',
      'label:has(:invalid)',
    ],
    specimens: [
      {
        id: 'label-explicit-vs-wrapped',
        propDim: 'props',
        title: '01 · Explicit <label for="id"> Sibling vs Implicit Wrapping <label><input></label>',
        titleZh: '01 · 显式 <label for="id"> 独立标签 vs 隐式包裹 <label><input>...</label> 对比',
        description:
          'Compares stacked block label with for="..." against inline-flex wrapped toggle label.',
        descriptionZh:
          '对比上方独立块级 <label for> 与直接将控件包裹在内的行内 <label> 两种标准写法。',
        attrs: ['for="field-id"', 'wrapped <input>'],
        height: 126,
        css: `.in { width:100%; padding:5px 8px; border-radius:6px; border:1px solid #38bdf8; background:#090d16; color:#fff; font-size:11px; }`,
        bodyHtml: `<div class="sp-grid-2" style="align-items:center;">
          <div>
            <label for="lbl-ex" style="display:block;font-weight:700;font-size:11px;color:#7dd3fc;margin-bottom:4px;">Explicit for="lbl-ex"</label>
            <input id="lbl-ex" class="in" type="text" value="Bound by ID">
          </div>
          <label class="sp-card" style="display:flex;align-items:center;gap:8px;font-weight:700;">
            <input type="checkbox" checked style="accent-color:#22c55e;">
            <span>Implicit Wrapped Control</span>
          </label>
        </div>`,
      },
      {
        id: 'label-state-reflection',
        propDim: 'states',
        title: '02 · Dynamic State Reflection via label:has(:checked | :disabled | :invalid)',
        titleZh: '02 · 标签状态自动映射 (选中高亮 · 禁用变暗 · 必填错误标红)',
        description:
          'Uses CSS :has() on <label> to reflect child input states onto the label container.',
        descriptionZh:
          '测试包裹式 <label> 通过 :has(:checked)、:has(:disabled) 与 :has(:invalid) 联动呈现三种控件状态。',
        attrs: ['label:has(:checked)', 'label:has(:disabled)', 'label:has(:invalid)'],
        height: 126,
        css: `.sl { display:block; padding:7px 9px; border-radius:7px; border:1.5px solid #334155; background:#131b2e; font-size:11px; font-weight:700; }
              .sl:has(:checked) { border-color:#22c55e; background:#052e16; color:#86efac; }
              .sl:has(:disabled) { opacity:0.42; }
              .sl:has(:invalid) { border-color:#f43f5e; background:#2a0a12; color:#fda4af; }`,
        bodyHtml: `<div class="sp-grid-3">
          <label class="sl"><input type="checkbox" checked> :checked</label>
          <label class="sl"><input type="checkbox" disabled> :disabled</label>
          <label class="sl">Req <input type="text" required style="width:48px;background:#090d16;border:1px solid #f43f5e;color:#fff;"></label>
        </div>`,
      },
      {
        id: 'label-horizontal-grid-alignment',
        propDim: 'size-box',
        title: '03 · Right-Aligned Fixed-Width Form Column Labels vs Top Eyebrow Labels',
        titleZh: '03 · 右对齐固定列宽水平表单 <label> vs 顶置全大写紧凑字段标签',
        description:
          'Compares classic desktop right-aligned 90px label column against modern stacked eyebrow label.',
        descriptionZh:
          '对比桌面设置页经典的“左列固定宽度右对齐标签”与移动端/卡片常用的“顶置大写小号标签”。',
        attrs: ['width: 84px; text-align: right', 'text-transform: uppercase'],
        height: 130,
        css: `.in { padding:5px 8px; border-radius:5px; border:1px solid #334155; background:#090d16; color:#fff; font-size:11px; width:100%; }`,
        bodyHtml: `<div class="sp-grid-2" style="align-items:center;">
          <div style="display:grid;grid-template-columns:64px 1fr;align-items:center;gap:8px;">
            <label style="text-align:right;font-weight:700;color:#94a3b8;font-size:11px;">Host IP:</label>
            <input class="in" type="text" value="10.0.4.12">
          </div>
          <div>
            <label style="display:block;font-size:9px;font-weight:700;letter-spacing:0.1em;text-transform:uppercase;color:#38bdf8;margin-bottom:3px;">REGION CODE *</label>
            <input class="in" type="text" value="US-WEST-2">
          </div>
        </div>`,
      },
      {
        id: 'label-pill-tag-selectors',
        propDim: 'color-surface',
        title: '04 · Custom Pill Filter Chips Built From Styled <label> Elements',
        titleZh: '04 · 胶囊筛选标签页风格 <label> (带色彩圆点与激活渐变底色)',
        description:
          'Styles <label> elements as tactile pill chips for game inventory rarity filtering.',
        descriptionZh:
          '将 <label> 塑造成商城与背包稀有度过滤胶囊按钮，测试圆角、渐变背景与边框过渡。',
        attrs: ['border-radius: 999px', 'gradient pill label'],
        height: 114,
        css: `.pl { display:inline-flex; align-items:center; gap:6px; padding:6px 12px; border-radius:999px; font-weight:700; font-size:11px; border:1px solid #334155; background:#131b2e; }`,
        bodyHtml: `<div class="sp-row">
          <label class="pl" style="background:linear-gradient(90deg,#1d4ed8,#0284c7);border-color:#7dd3fc;color:#fff;"><input type="checkbox" checked> Rare</label>
          <label class="pl" style="background:#2e1065;border-color:#c084fc;color:#f3e8ff;"><input type="checkbox" checked> Epic</label>
          <label class="pl"><input type="checkbox"> Common</label>
        </div>`,
      },
      {
        id: 'label-four-fonts',
        propDim: 'typography',
        title: '05 · 4 Font Families & Weight Contrast on Field Labels',
        titleZh: '05 · <label> 四套字体切换与主副字重层次 (Sans · Mono · Antonio · OCR-A)',
        description: 'Renders field labels across all 4 registered TTF font families.',
        descriptionZh: '对比四套真实 TTF 字体在表单字段标签上的字高、字距与可读性。',
        attrs: ['DejaVu Sans', 'DejaVu Sans Mono', 'Antonio 700', 'DejaVu Sans Mono'],
        height: 120,
        bodyHtml: `<div class="sp-grid-4">
          <div class="sp-card"><label style="font-family:'DejaVu Sans',sans-serif;font-weight:700;">Sans Label</label></div>
          <div class="sp-card"><label style="font-family:'DejaVu Sans Mono',monospace;font-size:11px;color:#7dd3fc;">MONO_KEY</label></div>
          <div class="sp-card"><label style="font-family:'Antonio',sans-serif;font-size:16px;font-weight:700;color:#fde047;">LOADOUT SLOT</label></div>
          <div class="sp-card"><label style="font-family:'DejaVu Sans Mono',monospace;font-size:11px;color:#86efac;">SYS_PORT</label></div>
        </div>`,
      },
    ],
  },
  {
    id: 'tag-select',
    dimension: 'html',
    badge: '<select>',
    title: 'Select Control (<select>) — Collapsed Dropdown, size="4" Listbox, Multiple & Themes',
    titleZh: '<select> 选择框 — 单行收起下拉、size 多行展开列表框、multiple 多选与四字体',
    subtitle:
      '6 blocks isolating <select> single dropdowns, disabled/required states, size="4" inline listbox, multiple selection, pill/neon surfaces, and 4 font families.',
    subtitleZh:
      '6 组深度差分：专门针对 <select> 容器本身测试收起下拉框、禁用与必填校验态、size="4" 列表框、multiple 多选、胶囊材质与四套字体。',
    section: 'html-form-controls',
    tags: ['select', 'option'],
    defaultDisplay: 'inline-block',
    attributes: ['size', 'multiple', 'disabled', 'required', ':invalid', 'border-radius'],
    specimens: [
      {
        id: 'select-collapsed-single',
        propDim: 'props',
        title: '01 · Collapsed Single <select> — Intrinsic Width vs 100% Block Width',
        titleZh: '01 · 单行收起下拉框 — 内容自适应宽度 vs width: 100% 满宽对比',
        description:
          'Compares intrinsic width derived from longest option text against explicit 100% width.',
        descriptionZh:
          '对比未设宽度时根据最长选项自动推导的原生宽度，与显式 width: 100% 占满栅格的表现。',
        attrs: ['intrinsic width', 'width: 100%'],
        height: 120,
        css: `select { padding:6px 10px; border-radius:6px; border:1px solid #38bdf8; background:#090d16; color:#f8fafc; font-size:12px; }`,
        bodyHtml: `<div class="sp-row" style="justify-content:space-between;">
          <div><select><option selected>Vulkan 1.3 Backend</option><option>DirectX 12 Ultimate</option></select><div class="sp-caption">Intrinsic auto width</div></div>
          <div style="width:200px;"><select style="width:100%;"><option selected>100% Grid Fill</option></select><div class="sp-caption">width: 100%</div></div>
        </div>`,
      },
      {
        id: 'select-states-required',
        propDim: 'states',
        title:
          '02 · Interactive States — Enabled · disabled · required Empty (:invalid) vs Chosen (:valid)',
        titleZh:
          '02 · 状态与校验伪类 (正常 · disabled 禁用 · required 空值 :invalid 红框 vs 已选绿框)',
        description:
          'Tests required <select> with an empty value="" placeholder option triggering :invalid.',
        descriptionZh:
          '当首项为 value="" 空占位且 <select required> 时，检验 :invalid 红框告警与选中有效项后的 :valid 绿框！',
        attrs: ['disabled', 'required', 'select:invalid', 'select:valid'],
        height: 126,
        css: `select { width:100%; padding:6px 8px; border-radius:6px; background:#090d16; color:#f8fafc; font-size:11px; border:1.5px solid #334155; }
              select:disabled { opacity:0.4; background:#1e293b; }
              select.rq:valid { border-color:#10b981; }
              select.rq:invalid { border-color:#f43f5e; background:#2a0a12; }`,
        bodyHtml: `<div class="sp-grid-3">
          <div><select disabled><option selected>Locked Realm</option></select><div class="sp-caption">disabled</div></div>
          <div><select class="rq" required><option value="" selected>Pick server...</option><option value="1">US</option></select><div class="sp-caption">:invalid (value="")</div></div>
          <div><select class="rq" required><option value="">Pick...</option><option value="1" selected>US-West</option></select><div class="sp-caption">:valid</div></div>
        </div>`,
      },
      {
        id: 'select-size-listbox',
        propDim: 'size-box',
        title:
          '03 · Inline Listbox Geometry (<select size="3"> vs <select size="5">) & Compact/Tall Heights',
        titleZh: '03 · 展开式列表框行数几何 (size="3" vs size="5") 与单行高度缩放',
        description:
          'Switches <select> from single dropdown widget into multi-row inline scrollable listbox.',
        descriptionZh: '对比 size="3" 与 size="5" 原地展开多行列表框的盒高度计算。',
        attrs: ['size="3"', 'size="5"'],
        height: 148,
        css: `select { width:100%; padding:4px; border-radius:7px; border:1px solid #38bdf8; background:#090d16; color:#f8fafc; font-size:11px; }`,
        bodyHtml: `<div class="sp-grid-2">
          <select size="3"><option selected>Row 1 (Selected)</option><option>Row 2</option><option>Row 3</option></select>
          <select size="4"><option>Preset A</option><option selected>Preset B (Active)</option><option>Preset C</option><option>Preset D</option></select>
        </div>`,
      },
      {
        id: 'select-multiple-mode',
        propDim: 'props',
        title:
          '04 · Multi-Select Listbox (<select multiple size="4">) Highlighting Multiple Active Rows',
        titleZh: '04 · 多选列表框 (<select multiple>) 同时高亮多个已选条目',
        description: 'Verifies simultaneous selection highlighting across non-contiguous options.',
        descriptionZh:
          '检验 <select multiple> 中第 1 项与第 3 项同时处于 selected 时的并行高亮效果。',
        attrs: ['multiple', 'multiple selected'],
        height: 138,
        css: `select { width:100%; padding:4px; border-radius:7px; border:1px solid #a855f7; background:#090d16; color:#f8fafc; font-size:11px; }`,
        bodyHtml: `<select multiple size="4">
          <option selected>Modifier: Double XP Weekend (Active)</option>
          <option>Modifier: Friendly Fire</option>
          <option selected>Modifier: Low Gravity Arena (Active)</option>
          <option>Modifier: Tournament Fog</option>
        </select>`,
      },
      {
        id: 'select-surfaces',
        propDim: 'color-surface',
        title: '05 · Pill Radius, Dark Neon Glow & Light Theme <select> Surfaces',
        titleZh: '05 · 胶囊圆角、霓虹发光环与浅色高对比度 <select> 材质对比',
        description:
          'Tests custom border-radius: 999px, box-shadow focus ring, and light background on <select>.',
        descriptionZh: '测试 <select> 在 999px 胶囊形、扩散光环与浅白背景下的原生下拉箭头适配度。',
        attrs: ['border-radius: 999px', 'box-shadow', 'light select'],
        height: 118,
        bodyHtml: `<div class="sp-grid-3">
          <select style="padding:6px 12px;border-radius:999px;background:#172554;border:1px solid #60a5fa;color:#fff;font-weight:700;"><option selected>Pill Select</option></select>
          <select style="padding:6px 10px;border-radius:7px;background:#090d16;border:1px solid #22c55e;color:#86efac;box-shadow:0 0 0 3px rgba(34,197,94,0.25);"><option selected>Glow Ring</option></select>
          <select style="padding:6px 10px;border-radius:7px;background:#f8fafc;border:1px solid #64748b;color:#0f172a;font-weight:700;"><option selected>Light Surface</option></select>
        </div>`,
      },
      {
        id: 'select-four-fonts',
        propDim: 'typography',
        title: '06 · 4 Font Families Inside <select> (DejaVu Sans · Mono · Antonio 700 · OCR-A)',
        titleZh: '06 · 下拉框内 4 套字体家族切换对比 (Sans · 等宽 Mono · Antonio · OCR-A)',
        description:
          'Switches font-family directly on <select> controls across all 4 loaded TTF fonts.',
        descriptionZh: '验证 <select> 当前选中值文本对 4 套不同 TTF 字体族与字号的渲染支持。',
        attrs: ['font-family on <select>'],
        height: 118,
        css: `select { width:100%; padding:6px 8px; border-radius:6px; border:1px solid #334155; background:#090d16; color:#f8fafc; }`,
        bodyHtml: `<div class="sp-grid-4">
          <select style="font-family:'DejaVu Sans',sans-serif;font-weight:700;"><option selected>Sans 700</option></select>
          <select style="font-family:'DejaVu Sans Mono',monospace;font-size:11px;color:#7dd3fc;"><option selected>MSAA_4X</option></select>
          <select style="font-family:'Antonio',sans-serif;font-size:15px;font-weight:700;color:#fde047;"><option selected>SEASON 09</option></select>
          <select style="font-family:'DejaVu Sans Mono',monospace;font-size:11px;color:#86efac;"><option selected>DX12_ULT</option></select>
        </div>`,
      },
    ],
  },
  {
    id: 'tag-optgroup',
    dimension: 'html',
    badge: '<optgroup>',
    title: 'Option Group (<optgroup>) — label Headers, Group-Level disabled, Indentation & Styling',
    titleZh: '<optgroup> 选项分组标签 — label 分组头、整组 disabled 禁用、层级缩进与字体样式',
    subtitle:
      '5 blocks dedicated specifically to <optgroup>: group label headers in expanded listboxes, optgroup[disabled] cascade, multi-group hierarchies, color styling, and typography.',
    subtitleZh:
      '5 组独立专页测试：在展开式列表框中直观展示 <optgroup label> 分组头渲染、整组 disabled 级联置灰、多级分区、配色与字体定制！',
    section: 'html-form-controls',
    tags: ['optgroup', 'select', 'option'],
    defaultDisplay: 'block',
    attributes: ['label', 'disabled', 'optgroup[disabled]', 'font-weight', 'color'],
    specimens: [
      {
        id: 'optgroup-visible-headers',
        propDim: 'props',
        title: '01 · Visible <optgroup label="..."> Category Headers Inside Expanded Listbox',
        titleZh: '01 · 展开列表框中 <optgroup label="..."> 粗体分类标题与子项缩进直观对比',
        description:
          'Uses size="5" so <optgroup label> headers and indented child options are directly visible.',
        descriptionZh:
          '通过 size="5" 原地展开列表，无需点击即可直接逐像素对比 <optgroup> 分组标题与子 <option> 的缩进关系！',
        attrs: ['<optgroup label="Americas">', '<optgroup label="Europe">'],
        height: 152,
        css: `select { width:100%; padding:5px; border-radius:7px; border:1px solid #38bdf8; background:#090d16; color:#f8fafc; font-size:11px; }`,
        bodyHtml: `<select size="5">
          <optgroup label="North America Clusters">
            <option selected>us-west-1 · Oregon (12ms)</option>
            <option>us-east-1 · Virginia (54ms)</option>
          </optgroup>
          <optgroup label="Asia Pacific Clusters">
            <option>ap-northeast-1 · Tokyo (98ms)</option>
          </optgroup>
        </select>`,
      },
      {
        id: 'optgroup-disabled-cascade',
        propDim: 'states',
        title: '02 · <optgroup disabled> Cascading Disable to All Child Options in Group',
        titleZh: '02 · <optgroup disabled> 整组禁用级联 — 维护大区下所有子节点同步置灰',
        description:
          'Compares an active <optgroup> against a sibling <optgroup disabled> inside the same select.',
        descriptionZh: '在同一个列表框内对比正常可选分组与标记了 disabled 的整组维护节点置灰表现。',
        attrs: ['<optgroup label="..." disabled>'],
        height: 152,
        css: `select { width:100%; padding:5px; border-radius:7px; border:1px solid #334155; background:#090d16; color:#f8fafc; font-size:11px; }`,
        bodyHtml: `<select size="5">
          <optgroup label="Online Realms (Active)">
            <option selected>Realm 01 - Aether</option>
          </optgroup>
          <optgroup label="Maintenance Realms (optgroup[disabled])" disabled>
            <option>Realm 02 - Offline Patching</option>
            <option>Realm 03 - Offline Migration</option>
          </optgroup>
        </select>`,
      },
      {
        id: 'optgroup-collapsed-selection',
        propDim: 'size-box',
        title: '03 · Collapsed <select> Displaying Selected Option From Deep 2nd <optgroup>',
        titleZh: '03 · 收起态下拉框读取第二组 <optgroup> 内默认选中项的盒尺寸推导',
        description:
          'Verifies collapsed select width includes options nested inside <optgroup> children.',
        descriptionZh:
          '验证当 <option> 嵌套在 <optgroup> 内部而非顶层时，收起态 <select> 是否仍能正确提取选中文本并计算宽度。',
        attrs: ['nested selected option'],
        height: 118,
        css: `select { width:100%; padding:6px 10px; border-radius:6px; border:1px solid #22c55e; background:#090d16; color:#86efac; font-weight:700; }`,
        bodyHtml: `<div class="sp-grid-2">
          <select><optgroup label="Tier 1"><option>Bronze</option></optgroup><optgroup label="Tier 2"><option selected>Grandmaster Division</option></optgroup></select>
          <select><optgroup label="Codec"><option>H.264</option><option selected>AV1 Hardware 10-Bit</option></optgroup></select>
        </div>`,
      },
      {
        id: 'optgroup-color-theming',
        propDim: 'color-surface',
        title: '04 · Custom CSS Color & Background Styling on <optgroup> vs Child <option>',
        titleZh: '04 · 为 <optgroup> 分组头与子 <option> 分别定制背景色和主题文字色',
        description:
          'Tests whether Stylo/Blitz and Chromium apply custom color/background rules to optgroup rows.',
        descriptionZh: '探测浏览器与 Blitz 对 optgroup { color; background } 样式规则的支持差异！',
        attrs: ['optgroup { color: #38bdf8; background: #172554 }'],
        height: 146,
        css: `select { width:100%; padding:4px; border-radius:7px; border:1px solid #6366f1; background:#090d16; color:#e2e8f0; font-size:11px; }
              optgroup { color:#7dd3fc; background:#172554; font-weight:700; }
              option { color:#f8fafc; background:#090d16; }`,
        bodyHtml: `<select size="4">
          <optgroup label="[PRIMARY WEAPONS]">
            <option selected>Plasma Rifle Mk.IV</option>
            <option>Railgun Heavy</option>
          </optgroup>
        </select>`,
      },
      {
        id: 'optgroup-typography',
        propDim: 'typography',
        title: '05 · Monospace & Display Typography Across Grouped Keybind Listboxes',
        titleZh: '05 · 等宽与窄体标题字体在 <optgroup> 分组列表框中的排版表现',
        description: 'Compares DejaVu Sans Mono and Antonio fonts applied to grouped listboxes.',
        descriptionZh: '对比等宽代码字体与窄体标题字体在含 <optgroup> 列表框中的对齐效果。',
        attrs: ['DejaVu Sans Mono', 'Antonio'],
        height: 146,
        bodyHtml: `<div class="sp-grid-2">
          <select size="4" style="width:100%;padding:4px;border-radius:6px;background:#090d16;border:1px solid #38bdf8;color:#7dd3fc;font-family:'DejaVu Sans Mono',monospace;font-size:10px;">
            <optgroup label="SHADER_DEFINES"><option selected>USE_PBR=1</option><option>USE_SSAO=1</option></optgroup>
          </select>
          <select size="4" style="width:100%;padding:4px;border-radius:6px;background:#090d16;border:1px solid #facc15;color:#fef08a;font-family:'Antonio',sans-serif;font-size:14px;">
            <optgroup label="ACT IV BOSSES"><option selected>VALKYRIE PRIME</option><option>VOID TITAN</option></optgroup>
          </select>
        </div>`,
      },
    ],
  },
  {
    id: 'tag-option',
    dimension: 'html',
    badge: '<option>',
    title:
      'Select Option (<option>) — value, label Attribute Override, selected, disabled & Styling',
    titleZh: '<option> 列表选项标签 — value/文本、label 属性覆盖、selected/disabled 与色彩字体探测',
    subtitle:
      '5 blocks dedicated specifically to <option>: text vs label="..." attribute override, selected/disabled states, empty/long option sizing, per-option colors, and tabular alignment.',
    subtitleZh:
      '5 组独立专页测试：深入检验 <option label="..."> 属性对内部文本的覆盖规则、单选/多选激活态、禁用项、逐项稀有度染色与等宽列对齐！',
    section: 'html-form-controls',
    tags: ['option', 'select'],
    defaultDisplay: 'block',
    attributes: ['value', 'selected', 'disabled', 'label', 'option:checked', 'option:disabled'],
    specimens: [
      {
        id: 'option-text-vs-label-attr',
        propDim: 'props',
        title: '01 · Inner Text Content vs <option label="Short"> Attribute Override Probe',
        titleZh: '01 · 标签内部文本 vs <option label="..."> 短标签覆盖属性引擎一致性探针',
        description:
          'HTML spec states <option label="X"> displays "X" instead of inner text — great engine conformance probe!',
        descriptionZh:
          '专业标准探针：HTML 规范定义若声明了 label="短名"，应优先渲染 label 属性值而非标签体内部长文本！',
        attrs: ['<option value="1">Text</option>', '<option label="Override">Inner</option>'],
        height: 142,
        css: `select { width:100%; padding:5px; border-radius:7px; border:1px solid #38bdf8; background:#090d16; color:#f8fafc; font-size:11px; }`,
        bodyHtml: `<div class="sp-grid-2">
          <select size="3">
            <option value="a" selected>Standard Inner Text</option>
            <option value="b" label="Label Attr Override!">Long fallback inner text ignored</option>
          </select>
          <select>
            <option value="x" label="Collapsed Label Attr" selected>Inner text</option>
          </select>
        </div>`,
      },
      {
        id: 'option-checked-disabled-states',
        propDim: 'states',
        title: '02 · <option selected> (:checked) vs Default vs <option disabled> (:disabled)',
        titleZh: '02 · 选项状态三态对比 (默认未选 · selected 高亮激活 · disabled 不可选置灰)',
        description:
          'Displays unselected, selected, and disabled options side-by-side inside an open listbox.',
        descriptionZh:
          '在展开列表框中同屏对比普通选项、selected 高亮底色以及 disabled 灰色禁用选项。',
        attrs: ['selected', 'disabled', 'option:checked', 'option:disabled'],
        height: 142,
        css: `select { width:100%; padding:5px; border-radius:7px; border:1px solid #334155; background:#090d16; color:#f8fafc; font-size:11px; }`,
        bodyHtml: `<select size="4">
          <option>01 · Normal Available Slot</option>
          <option selected>02 · Selected Active Slot (selected)</option>
          <option disabled>03 · Disabled Locked Slot (disabled)</option>
          <option>04 · Secondary Available Slot</option>
        </select>`,
      },
      {
        id: 'option-padding-truncation',
        propDim: 'size-box',
        title: '03 · Option Row Padding & Long Option Text Overflow Clipping Inside Narrow Select',
        titleZh: '03 · 选项行内边距撑高与窄宽度下超长 <option> 文本裁切行为',
        description:
          'Tests custom padding on <option> rows and horizontal clipping inside a fixed 180px listbox.',
        descriptionZh:
          '检验对 <option> 施加自定义上下 padding 以及在 180px 窄框内遇到超长选项文案时的水平裁切。',
        attrs: ['option { padding: 4px 8px }', 'narrow overflow'],
        height: 144,
        css: `select { width:100%; border-radius:7px; border:1px solid #38bdf8; background:#090d16; color:#f8fafc; font-size:11px; }
              option { padding:4px 8px; }`,
        bodyHtml: `<div class="sp-grid-2">
          <select size="3"><option selected>Padded Option A</option><option>Padded Option B</option><option>Padded Option C</option></select>
          <select size="3"><option selected>VeryLongUnbrokenOptionIdentifier_2026_Ultra</option><option>Short</option></select>
        </div>`,
      },
      {
        id: 'option-per-row-rarity-colors',
        propDim: 'color-surface',
        title:
          '04 · Per-Option Rarity Color Coding (Common · Rare Blue · Epic Violet · Legendary Gold)',
        titleZh: '04 · 逐项稀有度专属配色 <option> (普通灰 · 稀有蓝 · 史诗紫 · 传说金)',
        description:
          'Applies distinct inline color and background styles to individual <option> elements.',
        descriptionZh:
          '为每一行 <option> 单独设置不同稀有度文字与底色，对比浏览器与 Blitz 对逐项配色的还原度。',
        attrs: ['per-option style="color; background"'],
        height: 146,
        css: `select { width:100%; padding:4px; border-radius:7px; border:1px solid #475569; background:#090d16; font-weight:700; font-size:11px; }`,
        bodyHtml: `<select size="4">
          <option style="color:#cbd5e1;">[Common] Iron Longsword</option>
          <option style="color:#38bdf8;background:#0c192c;">[Rare] Frostbite Katana</option>
          <option style="color:#d8b4fe;background:#2e1065;">[Epic] Voidwalker Edge</option>
          <option style="color:#fde047;background:#422006;">[Legendary] Sunfire Relic</option>
        </select>`,
      },
      {
        id: 'option-monospace-columns',
        propDim: 'typography',
        title: '05 · Monospace ASCII-Aligned Multi-Column Server Table Inside <option> Rows',
        titleZh: '05 · 利用 DejaVu Sans Mono 等宽字体在 <option> 内实现多列对齐服务器列表',
        description:
          'Uses fixed-pitch monospace spaces inside <option> text to align region, load, and ping columns.',
        descriptionZh:
          '经典开发技巧：在 <option> 纯文本内利用等宽字体排布对齐的“节点名 | 负载 | 延迟”多列列表。',
        attrs: ['DejaVu Sans Mono aligned options'],
        height: 142,
        css: `select { width:100%; padding:5px; border-radius:7px; border:1px solid #22c55e; background:#040810; color:#86efac; font-family:'DejaVu Sans Mono',monospace; font-size:11px; }`,
        bodyHtml: `<select size="3">
          <option selected>US-WEST-01  | LOAD 42% | 014ms</option>
          <option>EU-CENT-02  | LOAD 78% | 112ms</option>
          <option>AP-EAST-04  | LOAD 19% | 086ms</option>
        </select>`,
      },
    ],
  },
  {
    id: 'tag-textarea',
    dimension: 'html',
    badge: '<textarea>',
    title: 'Multi-Line Textarea (<textarea>) — Wrapping, Rows/Cols, States, Themes & Code Editors',
    titleZh: '<textarea> 多行文本域 — 自动折行、rows/cols 尺寸、校验状态、材质与四字体编辑器',
    subtitle:
      '6 blocks covering soft wrap vs explicit newlines, placeholder/readonly/disabled, :valid/:invalid, rows/height geometry, dark/light surfaces, and 4-font shader/chat editors.',
    subtitleZh:
      '6 组深度差分：涵盖软换行与换行符、占位符/只读/禁用、必填 :valid/:invalid 校验、rows 行高尺寸、深浅材质与四套字体代码编辑框。',
    section: 'html-form-controls',
    tags: ['textarea'],
    defaultDisplay: 'inline-block',
    attributes: [
      'rows',
      'cols',
      'wrap="soft|off"',
      'placeholder',
      'readonly',
      'disabled',
      'required',
    ],
    specimens: [
      {
        id: 'ta-wrap-vs-newlines',
        propDim: 'props',
        title: '01 · Soft Line Wrapping vs Explicit \\n Breaks vs wrap="off" Horizontal Clip',
        titleZh: '01 · 自动软折行 vs 显式换行符 vs wrap="off" 禁止折行对比',
        description:
          'Compares automatic boundary word wrapping against explicit line breaks and nowrap mode.',
        descriptionZh:
          '对比长文本触边自动折行、显式多行换行符与 wrap="off" 不换行单行延伸三种模式。',
        attrs: ['rows="3"', 'wrap="soft"', 'wrap="off"'],
        height: 136,
        css: `textarea { width:100%; padding:6px 8px; border-radius:7px; border:1px solid #38bdf8; background:#090d16; color:#f8fafc; font-family:inherit; font-size:11px; line-height:1.42; resize:none; }`,
        bodyHtml: `<div class="sp-grid-3">
          <textarea rows="3">Soft-wrapping tactical dispatch spanning across multiple lines automatically.</textarea>
          <textarea rows="3">Line 1: Ready\nLine 2: Armed\nLine 3: Green</textarea>
          <textarea rows="3" wrap="off" style="white-space:pre;">wrap="off" keeps very long single line unbroken</textarea>
        </div>`,
      },
      {
        id: 'ta-states-validation',
        propDim: 'states',
        title: '02 · Placeholder · readonly · disabled · required :invalid vs :valid',
        titleZh: '02 · 状态与必填校验矩阵 (占位符 · 只读 · 禁用 · 空值 :invalid 红框)',
        description: 'Tests all 4 interactive and constraint validation states on <textarea>.',
        descriptionZh:
          '同屏验证空文本域占位符颜色、只读虚线框、禁用置灰以及 required 空值触发的 :invalid 红框告警。',
        attrs: ['placeholder', 'readonly', 'disabled', 'required :invalid'],
        height: 136,
        css: `textarea { width:100%; padding:6px 7px; border-radius:6px; border:1.5px solid #334155; background:#090d16; color:#e2e8f0; font-family:inherit; font-size:10.5px; resize:none; }
              textarea[readonly] { border-style:dashed; border-color:#60a5fa; color:#93c5fd; }
              textarea:disabled { opacity:0.4; background:#1e293b; }
              textarea.rq:invalid { border-color:#f43f5e; background:#2a0a12; }`,
        bodyHtml: `<div class="sp-grid-4">
          <textarea rows="3" placeholder="Enter repro steps..."></textarea>
          <textarea rows="3" readonly>[RO] Crash header locked</textarea>
          <textarea rows="3" disabled>Closed archive</textarea>
          <textarea class="rq" rows="3" placeholder="Required!" required></textarea>
        </div>`,
      },
      {
        id: 'ta-rows-sizing',
        propDim: 'size-box',
        title: '03 · Rows Attribute Height Derivation (rows="1" · rows="2" · rows="4")',
        titleZh: '03 · rows 属性行数高度推导阶梯 (rows="1" 单行 · rows="2" · rows="4")',
        description:
          'Verifies intrinsic height multiplication from rows="1", rows="2", and rows="4".',
        descriptionZh:
          '对比未写 CSS height、仅靠 HTML rows="1" / "2" / "4" 属性推导出的原生盒高度阶梯。',
        attrs: ['rows="1"', 'rows="2"', 'rows="4"'],
        height: 146,
        css: `textarea { width:100%; padding:5px 8px; border-radius:6px; border:1px solid #3b82f6; background:#090d16; color:#fff; font-size:11px; resize:none; }`,
        bodyHtml: `<div class="sp-grid-3" style="align-items:start;">
          <div><textarea rows="1">rows="1"</textarea><div class="sp-caption">1 row</div></div>
          <div><textarea rows="2">rows="2"\nSecond</textarea><div class="sp-caption">2 rows</div></div>
          <div><textarea rows="4">rows="4"\nL2\nL3\nL4</textarea><div class="sp-caption">4 rows</div></div>
        </div>`,
      },
      {
        id: 'ta-surfaces',
        propDim: 'color-surface',
        title: '04 · Visual Surfaces (Terminal Emerald · Recessed Inset Dark · Light Paper Note)',
        titleZh: '04 · 色彩与材质风格 (黑底荧光绿终端 · 内凹暗槽 · 浅色纸张笔记框)',
        description:
          'Tests dark terminal, inset shadow, and high-contrast light paper styling on <textarea>.',
        descriptionZh: '对比黑客终端绿、内凹阴影暗盒与高对比浅色纸张三种文本域主题。',
        attrs: ['box-shadow: inset', 'light/terminal themes'],
        height: 132,
        css: `textarea { width:100%; padding:7px 9px; border-radius:8px; font-size:11px; resize:none; }`,
        bodyHtml: `<div class="sp-grid-3">
          <textarea rows="3" style="background:#040810;border:1px solid #22c55e;color:#86efac;">&gt; shader compile ok\n&gt; 0 warnings</textarea>
          <textarea rows="3" style="background:#0b101b;border:1px solid #28354f;color:#cbd5e1;box-shadow:inset 0 3px 10px #000;">Recessed note well</textarea>
          <textarea rows="3" style="background:#f8fafc;border:1px solid #94a3b8;color:#0f172a;font-weight:600;">Light paper memo pad</textarea>
        </div>`,
      },
      {
        id: 'ta-four-fonts',
        propDim: 'typography',
        title:
          '05 · 4 Font Families & Line-Heights Inside <textarea> (Sans · Mono WGSL · Antonio · OCR)',
        titleZh: '05 · 文本域内 4 套字体切换与行高对比 (Sans · Mono 着色器代码 · Antonio · OCR-A)',
        description: 'Renders multi-line text across all 4 loaded TTF families inside <textarea>.',
        descriptionZh:
          '在 <textarea> 内分别应用四套真实 TTF 字体族，对比多行代码的字符对齐与行距表现。',
        attrs: ['4 font families in <textarea>'],
        height: 136,
        css: `textarea { width:100%; padding:6px 8px; border-radius:6px; border:1px solid #334155; background:#090d16; color:#f8fafc; resize:none; }`,
        bodyHtml: `<div class="sp-grid-4">
          <textarea rows="3" style="font-family:'DejaVu Sans',sans-serif;font-size:11px;">DejaVu Sans\nProse copy</textarea>
          <textarea rows="3" style="font-family:'DejaVu Sans Mono',monospace;font-size:10.5px;color:#7dd3fc;">fn main() {\n  ret 1;\n}</textarea>
          <textarea rows="3" style="font-family:'Antonio',sans-serif;font-size:14px;color:#fde047;">MISSION BRIEF\nSECTOR 09</textarea>
          <textarea rows="3" style="font-family:'DejaVu Sans Mono',monospace;font-size:10px;color:#86efac;">HEX_DUMP\n0xFF00A2</textarea>
        </div>`,
      },
      {
        id: 'ta-chat-composer',
        propDim: 'composition',
        title:
          '06 · Practical Squad Chat Composer Card (Borderless <textarea> + Channel Action Bar)',
        titleZh: '06 · 实战游戏小队聊天输入面板 (无边框 <textarea> + 底部频道发送栏)',
        description: 'Embeds a borderless <textarea> inside an overflow-clipped composite card.',
        descriptionZh: '外层容器负责圆角高亮边框，内嵌无边框 <textarea> 与底部快捷键状态条。',
        attrs: ['border: 0', 'composite chat card'],
        height: 134,
        css: `.comp { background:#090d16; border:1px solid #38bdf8; border-radius:10px; overflow:hidden; }
              .comp textarea { width:100%; border:0; background:transparent; color:#f8fafc; padding:8px 10px; font-family:inherit; font-size:12px; resize:none; }
              .cbar { padding:5px 10px; background:#131b2e; border-top:1px solid #26334d; display:flex; justify-content:space-between; }`,
        bodyHtml: `<div class="comp">
          <textarea rows="2">Regroup at Baron Pit in 10 seconds!</textarea>
          <div class="cbar"><span class="sp-pill">[Team]</span><span class="sp-pill" style="background:#2563eb;color:#fff;">Enter ↵</span></div>
        </div>`,
      },
    ],
  },
  {
    id: 'tag-output',
    dimension: 'html',
    badge: '<output>',
    title:
      'Computed Output (<output>) — for/name Semantics, Live Mutation, Badges & Telemetry Fonts',
    titleZh: '<output> 计算结果标签 — for/name 关联、动态文本更新、胶囊仪表与四字体读数',
    subtitle:
      '5 blocks dedicated specifically to <output>: inline baseline defaults, dynamic DOM mutation, pill/segmented readout boxes, semantic status colors, and 4-font numeric telemetry.',
    subtitleZh:
      '5 组独立专页测试：检验 <output> 默认 inline 基线对齐、DOM 动态计算赋值、分段数码块盒模型、阈值状态配色与四套字体遥测数字！',
    section: 'html-form-controls',
    tags: ['output', 'form'],
    defaultDisplay: 'inline',
    attributes: ['for', 'name', 'form', 'display: inline | inline-block', 'font-variant-numeric'],
    specimens: [
      {
        id: 'output-inline-semantics',
        propDim: 'props',
        title: '01 · Default Inline Flow & Semantic <output name="..." for="a b"> Bindings',
        titleZh: '01 · <output> 默认行内流式基线与 for="a b" 多源输入关联语义',
        description:
          'Verifies that unstyled <output> flows inline seamlessly within mathematical sentences.',
        descriptionZh:
          '验证未加块级样式的 <output> 默认作为纯正 inline 元素嵌入公式行内，不产生多余换行或边距。',
        attrs: ['display: inline (UA default)', 'for="base mult"', 'name="dps"'],
        height: 114,
        bodyHtml: `<form class="sp-card" style="font-size:13px;">
          Damage Formula: 420 Base × 1.85 Crit = <output name="dps" for="base mult" style="color:#4ade80;font-weight:700;">777.0 DPS</output> (inline flow)
        </form>`,
      },
      {
        id: 'output-live-dom-mutation',
        propDim: 'states',
        title: '02 · Dynamic textContent Computation in setup() & Empty vs Populated States',
        titleZh: '02 · 运行时 JS 动态写入计算值与 :empty 空占位伪类样式切换',
        description:
          'Tests :empty fallback styling vs live computed <output> populated during setup(doc).',
        descriptionZh:
          '对比空 <output:empty> 虚线占位框与在运行时通过 JS 计算写入结果后的高亮激活态。',
        attrs: ['output:empty', 'dynamic textContent'],
        height: 120,
        css: `output { display:inline-block; padding:6px 12px; border-radius:7px; border:1.5px solid #22c55e; background:#052e16; color:#86efac; font-weight:700; }
              output:empty { border-style:dashed; border-color:#475569; background:#131b2e; min-width:90px; min-height:28px; }`,
        bodyHtml: `<div class="sp-row">
          <div><output id="out-calc"></output><div class="sp-caption">Populated via JS</div></div>
          <div><output></output><div class="sp-caption">output:empty</div></div>
        </div>`,
        setup(doc) {
          const el = doc.getElementById('out-calc');
          if (el) el.textContent = `${256 * 14} KB/s`;
        },
      },
      {
        id: 'output-box-geometries',
        propDim: 'size-box',
        title: '03 · Pill Counter · Fixed-Width Right-Aligned Meter Box · Segmented Digit Cells',
        titleZh: '03 · 胶囊计数徽章 · 固定宽度右对齐读数槽 · 分格数码显示盒模型',
        description: 'Shapes <output> into 3 common numeric readout box geometries.',
        descriptionZh:
          '测试 <output> 在胶囊角标、固定 110px 右对齐仪表窗与等宽数码格三种盒模型下的尺寸表现。',
        attrs: ['min-width: 110px', 'text-align: right', 'border-radius: 999px'],
        height: 120,
        bodyHtml: `<div class="sp-row" style="justify-content:space-between;">
          <output style="padding:3px 11px;border-radius:999px;background:#2563eb;color:#fff;font-weight:700;">99+ Hits</output>
          <output style="display:inline-block;width:120px;padding:6px 10px;border-radius:6px;background:#090d16;border:1px solid #38bdf8;text-align:right;font-family:'DejaVu Sans Mono',monospace;">14,280 GP</output>
          <div style="display:inline-flex;gap:3px;">
            <output style="width:24px;height:28px;line-height:28px;text-align:center;background:#1e1b4b;border:1px solid #818cf8;border-radius:4px;font-weight:700;">0</output>
            <output style="width:24px;height:28px;line-height:28px;text-align:center;background:#1e1b4b;border:1px solid #818cf8;border-radius:4px;font-weight:700;">9</output>
          </div>
        </div>`,
      },
      {
        id: 'output-semantic-colors',
        propDim: 'color-surface',
        title:
          '04 · Semantic Telemetry Surfaces (Nominal Emerald · Warning Amber · Critical Crimson)',
        titleZh: '04 · 三级状态遥测配色表面 (正常绿 · 负载琥珀黄 · 过载警报红)',
        description: 'Applies glowing status surfaces and currentColor borders to <output> badges.',
        descriptionZh:
          '对比正常帧率、高延迟告警与显存溢出三种语义色板在 <output> 读数器上的视觉效果。',
        attrs: ['currentColor border', 'box-shadow: inset'],
        height: 118,
        css: `output { display:block; padding:8px 10px; border-radius:8px; border:1px solid currentColor; font-weight:700; text-align:center; }`,
        bodyHtml: `<div class="sp-grid-3">
          <output style="color:#4ade80;background:rgba(34,197,94,0.12);">144.0 FPS</output>
          <output style="color:#facc15;background:rgba(250,204,21,0.12);">118 ms WARN</output>
          <output style="color:#fb7185;background:rgba(244,63,94,0.15);">VRAM 99%</output>
        </div>`,
      },
      {
        id: 'output-four-fonts',
        propDim: 'typography',
        title: '05 · 4 Font Families Rendering High-Precision Numeric Readouts in <output>',
        titleZh: '05 · 4 套真实字体渲染高精度数值读数对比 (Sans · Mono · Antonio 700 · OCR-A)',
        description: 'Compares numeric legibility and box width across all 4 loaded TTF fonts.',
        descriptionZh:
          '在 <output> 标签上直观对比四套真实 TTF 字体渲染高精度统计数字时的字形与宽度。',
        attrs: ['4 font families on <output>'],
        height: 122,
        css: `output { display:block; padding:7px 8px; border-radius:7px; background:#131b2e; border:1px solid #2b3b59; text-align:center; }`,
        bodyHtml: `<div class="sp-grid-4">
          <output style="font-family:'DejaVu Sans',sans-serif;font-weight:700;">98.4%</output>
          <output style="font-family:'DejaVu Sans Mono',monospace;color:#7dd3fc;">0x7FFF</output>
          <output style="font-family:'Antonio',sans-serif;font-size:18px;font-weight:700;color:#fde047;">RANK #01</output>
          <output style="font-family:'DejaVu Sans Mono',monospace;font-size:11px;color:#86efac;">60.0HZ</output>
        </div>`,
      },
    ],
  },
  {
    id: 'tag-progress',
    dimension: 'html',
    badge: '<progress>',
    title:
      'Progress Indicator (<progress>) — Fill Ratios, Indeterminate, Thickness, Accents & Download HUD',
    titleZh:
      '<progress> 进度条标签 — 0–100% 比例、未定态 indeterminate、粗细阶梯、主题色与下载面板',
    subtitle:
      '5 blocks dedicated specifically to <progress> (never merged with <meter>!): 5-stop value/max ratios, indeterminate mode, 4px–24px thickness scale, accent-color palettes, and patch updater HUD.',
    subtitleZh:
      '5 组独立专页测试（绝不与 <meter> 混为一谈！）：专注检验 <progress> 的 5 档填充比例、省略 value 未定态、4px–24px 粗细阶梯、accent-color 四色与补丁下载器！',
    section: 'html-form-controls',
    tags: ['progress'],
    defaultDisplay: 'inline-block',
    attributes: ['value', 'max', 'indeterminate (no value)', 'accent-color', 'width', 'height'],
    specimens: [
      {
        id: 'progress-5-ratios',
        propDim: 'props',
        title:
          '01 · 5-Stop Determinate Fill Ladder (0% · 25% · 50% · 75% · 100%) & Custom max="500"',
        titleZh: '01 · 五档确定进度比例校准 (0% · 25% · 50% · 75% · 100%) 与自定义 max="500"',
        description:
          'Verifies fill bar width accuracy across 0..100 and custom fractional/500 max scales.',
        descriptionZh:
          '逐档校准 <progress> 从空槽 0% 到满槽 100% 以及 max="500" value="375" 时的进度填充几何长度。',
        attrs: ['value="0..100" max="100"', 'value="375" max="500"'],
        height: 126,
        css: `progress { width:100%; height:14px; }`,
        bodyHtml: `<div class="sp-grid-5">
          <div><progress value="0" max="100"></progress><div class="sp-caption">0%</div></div>
          <div><progress value="25" max="100"></progress><div class="sp-caption">25%</div></div>
          <div><progress value="50" max="100"></progress><div class="sp-caption">50%</div></div>
          <div><progress value="375" max="500"></progress><div class="sp-caption">375/500</div></div>
          <div><progress value="100" max="100"></progress><div class="sp-caption">100%</div></div>
        </div>`,
      },
      {
        id: 'progress-indeterminate',
        propDim: 'states',
        title: '02 · Indeterminate <progress> (Omitted value) vs :indeterminate Pseudo-Class Card',
        titleZh: '02 · 未定态 <progress> (省略 value 属性) 与 :indeterminate 伪类识别',
        description: 'Compares omitted-value indeterminate bar against 0% empty determinate bar.',
        descriptionZh:
          '对比无 value 属性的未定态进度条与 value="0" 空进度条的外观区别，并验证 :indeterminate 伪类匹配！',
        attrs: ['<progress> (no value)', 'progress:indeterminate'],
        height: 124,
        css: `progress { width:100%; height:14px; }
              .pwrap { padding:8px; border-radius:7px; border:1.5px solid #334155; background:#131b2e; }
              .pwrap:has(progress:indeterminate) { border-color:#facc15; }`,
        bodyHtml: `<div class="sp-grid-2">
          <div class="pwrap"><progress></progress><div class="sp-caption">Indeterminate (:indeterminate matched)</div></div>
          <div class="pwrap"><progress value="0" max="100"></progress><div class="sp-caption">Determinate value="0"</div></div>
        </div>`,
      },
      {
        id: 'progress-thickness-ladder',
        propDim: 'size-box',
        title: '03 · Bar Thickness Scale (3px Hairline · 8px Slim · 14px Default · 24px Heavy)',
        titleZh: '03 · 进度条高度粗细阶梯 (3px 极细顶栏 · 8px 纤细 · 14px 标准 · 24px 宽幅蓄力槽)',
        description:
          'Tests track pill rounding and fill clipping from 3px hairline up to 24px thick bars.',
        descriptionZh:
          '检验 <progress> 在 3px 极细发丝高度至 24px 粗条高度下的轨道圆角自适应缩放。',
        attrs: ['height: 3px | 8px | 14px | 24px'],
        height: 142,
        css: `progress { width:100%; display:block; }`,
        bodyHtml: `<div style="display:flex;flex-direction:column;gap:8px;">
          <div><progress value="78" max="100" style="height:3px;"></progress><div class="sp-caption">3px hairline</div></div>
          <div><progress value="78" max="100" style="height:8px;"></progress><div class="sp-caption">8px slim</div></div>
          <div><progress value="78" max="100" style="height:22px;"></progress><div class="sp-caption">22px heavy cast bar</div></div>
        </div>`,
      },
      {
        id: 'progress-accent-colors',
        propDim: 'color-surface',
        title: '04 · Multi-Color CSS accent-color Progress Fills (Cyan · Emerald · Violet · Rose)',
        titleZh: '04 · 四色 CSS accent-color 进度填充色定制 (冰蓝 · 翠绿 · 紫罗兰 · 绯红)',
        description: 'Themes native <progress> fill bars using CSS accent-color tokens.',
        descriptionZh: '对比四种 accent-color 在原生 <progress> 填充条上的着色还原度。',
        attrs: ['accent-color: #38bdf8 | #22c55e | #a855f7 | #f43f5e'],
        height: 124,
        css: `progress { width:100%; height:14px; }`,
        bodyHtml: `<div class="sp-grid-4">
          <div class="sp-card"><progress value="72" max="100" style="accent-color:#38bdf8;"></progress><div class="sp-caption">Cyan</div></div>
          <div class="sp-card"><progress value="72" max="100" style="accent-color:#22c55e;"></progress><div class="sp-caption">Emerald</div></div>
          <div class="sp-card"><progress value="72" max="100" style="accent-color:#a855f7;"></progress><div class="sp-caption">Violet</div></div>
          <div class="sp-card"><progress value="72" max="100" style="accent-color:#f43f5e;"></progress><div class="sp-caption">Rose</div></div>
        </div>`,
      },
      {
        id: 'progress-patch-launcher-hud',
        propDim: 'composition',
        title: '05 · Practical Game Launcher Asset Streaming Card (Multi-Font Header + <progress>)',
        titleZh: '05 · 实战游戏启动器资源流式下载卡 (Antonio 标题 + 进度条 + OCR 速率读数)',
        description: 'Combines display/monospace typography with a full-width progress bar.',
        descriptionZh: '还原游戏更新启动器常见的标题、下载速率与满宽 <progress> 组合卡片。',
        attrs: ['launcher HUD card'],
        height: 128,
        bodyHtml: `<div class="sp-card" style="border-color:#38bdf8;">
          <div style="display:flex;justify-content:space-between;align-items:baseline;margin-bottom:6px;">
            <span style="font-family:'Antonio',sans-serif;font-size:17px;font-weight:700;">STREAMING SHADER PAK 04</span>
            <span style="font-family:'DejaVu Sans Mono',monospace;font-size:11px;color:#38bdf8;">84.2% · 310 MB/S</span>
          </div>
          <progress value="84.2" max="100" style="width:100%;height:12px;accent-color:#38bdf8;display:block;"></progress>
        </div>`,
      },
    ],
  },
  {
    id: 'tag-meter',
    dimension: 'html',
    badge: '<meter>',
    title:
      'Scalar Gauge Meter (<meter>) — Optimal/Suboptimal/Critical Thresholds, Inverted Optimum & HUD',
    titleZh: '<meter> 多阈值标量仪表 — 最佳绿/警告黄/危险红三段自动变色、反向阈值与血量装甲面板',
    subtitle:
      '5 blocks dedicated specifically to <meter>: 3-zone low/high/optimum automatic coloring, inverted lower-is-better latency meters, custom min..max domains, thickness sizing, and RPG HUD.',
    subtitleZh:
      '5 组独立专页测试：专门检验 <meter> 独有的 low / high / optimum 三段自动绿黄红变色算法、越低越优反向延迟表、负区间域、尺寸阶梯与战斗护甲仪表！',
    section: 'html-form-controls',
    tags: ['meter'],
    defaultDisplay: 'inline-block',
    attributes: ['value', 'min', 'max', 'low', 'high', 'optimum'],
    specimens: [
      {
        id: 'meter-three-zone-coloring',
        propDim: 'props',
        title:
          '01 · 3-Zone Automatic Threshold Coloring (optimum=90: 88 Green · 50 Yellow · 14 Red)',
        titleZh: '01 · 三段语义阈值原生自动变色 (optimum=90 时：88 最佳绿 · 50 警告黄 · 14 危险红)',
        description:
          'With min=0 max=100 low=30 high=75 optimum=90, tests automatic green/yellow/red gauge fills!',
        descriptionZh:
          '核心特性检验：无需写一行颜色 CSS，仅凭 low="30" high="75" optimum="90" 检验绿/黄/红三档原生自动变色！',
        attrs: ['low="30" high="75" optimum="90"', 'value=88 | 50 | 14'],
        height: 128,
        css: `meter { width:100%; height:16px; }`,
        bodyHtml: `<div class="sp-grid-3">
          <div class="sp-card"><meter min="0" max="100" low="30" high="75" optimum="90" value="88"></meter><div class="sp-caption">88 (Optimal Green)</div></div>
          <div class="sp-card"><meter min="0" max="100" low="30" high="75" optimum="90" value="50"></meter><div class="sp-caption">50 (Suboptimal Yellow)</div></div>
          <div class="sp-card"><meter min="0" max="100" low="30" high="75" optimum="90" value="14"></meter><div class="sp-caption">14 (Even-Less Red)</div></div>
        </div>`,
      },
      {
        id: 'meter-inverted-optimum-low',
        propDim: 'states',
        title: '02 · Inverted Thresholds Where Lower Is Better (optimum="10" Ping Latency Gauge)',
        titleZh: '02 · 反向最优区间 (数值越低越绿：如网络延迟 optimum="10" · 165ms 变红告警)',
        description:
          'Places optimum=10 below low=45 so small values render optimal green and high values render critical red.',
        descriptionZh:
          '将最佳点设为低端 optimum="10"，检验引擎是否具备完整的双端距离判定逻辑（16ms 为绿，170ms 为红）！',
        attrs: ['optimum="10" low="45" high="120"'],
        height: 128,
        css: `meter { width:100%; height:16px; }`,
        bodyHtml: `<div class="sp-grid-3">
          <div class="sp-card"><meter min="0" max="200" low="45" high="120" optimum="10" value="16"></meter><div class="sp-caption">16ms (Optimal Low)</div></div>
          <div class="sp-card"><meter min="0" max="200" low="45" high="120" optimum="10" value="82"></meter><div class="sp-caption">82ms (Warning)</div></div>
          <div class="sp-card"><meter min="0" max="200" low="45" high="120" optimum="10" value="170"></meter><div class="sp-caption">170ms (Critical High)</div></div>
        </div>`,
      },
      {
        id: 'meter-midpoint-and-negative-domain',
        propDim: 'props',
        title:
          '03 · Midpoint Optimum (optimum="0" in -100..+100 Core Temp) & Fractional 0..1 Domain',
        titleZh:
          '03 · 居中最佳点 (min="-100" max="100" optimum="0" 反应堆温控) 与 0..1 默认归一化域',
        description:
          'Tests signed negative-to-positive range where center 0 is optimal and both extremes are suboptimal.',
        descriptionZh:
          '测试以 0 度为最佳点的正负对称温度区间，以及不写 min/max 时的 0.0–1.0 浮点默认域。',
        attrs: ['min="-100" max="100" optimum="0"', 'value="0.72" (default 0..1)'],
        height: 128,
        css: `meter { width:100%; height:16px; }`,
        bodyHtml: `<div class="sp-grid-3">
          <div class="sp-card"><meter min="-100" max="100" low="-40" high="40" optimum="0" value="5"></meter><div class="sp-caption">Temp +5° (Center Optimal)</div></div>
          <div class="sp-card"><meter min="-100" max="100" low="-40" high="40" optimum="0" value="78"></meter><div class="sp-caption">Temp +78° (Overheat)</div></div>
          <div class="sp-card"><meter value="0.74"></meter><div class="sp-caption">0.74 in default [0..1]</div></div>
        </div>`,
      },
      {
        id: 'meter-sizing-ladder',
        propDim: 'size-box',
        title:
          '04 · Gauge Height & Width Geometry (6px Micro · 14px Standard · 26px Heavy Armor Bar)',
        titleZh: '04 · 仪表条粗细尺寸与宽度缩放 (6px 微型槽 · 14px 标准 · 26px 重装护甲槽)',
        description: 'Scales <meter> height from 6px to 26px across compact and full-width slots.',
        descriptionZh: '检验 <meter> 在极细 6px 与宽幅 26px 高度下的圆角端头与填充条绘制质量。',
        attrs: ['height: 6px | 14px | 26px'],
        height: 138,
        bodyHtml: `<div style="display:flex;flex-direction:column;gap:8px;">
          <div><meter min="0" max="100" low="30" high="70" optimum="90" value="85" style="width:100%;height:6px;display:block;"></meter><div class="sp-caption">6px slim meter</div></div>
          <div><meter min="0" max="100" low="30" high="70" optimum="90" value="52" style="width:100%;height:14px;display:block;"></meter><div class="sp-caption">14px standard meter</div></div>
          <div><meter min="0" max="100" low="30" high="70" optimum="90" value="18" style="width:100%;height:24px;display:block;"></meter><div class="sp-caption">24px critical heavy bar</div></div>
        </div>`,
      },
      {
        id: 'meter-mech-telemetry-hud',
        propDim: 'composition',
        title:
          '05 · Practical Mech Telemetry Grid (4 Font Labels + Multi-Zone Hull/Heat/Reactor Meters)',
        titleZh: '05 · 实战机甲状态监控面板 (多字体标签 + 装甲/热量/能量三路阈值 <meter>)',
        description:
          'Combines normal and inverted <meter> bars inside a compact 3-column tactical HUD.',
        descriptionZh: '在同一张机甲监控卡中组合“越高越优的装甲条”与“越低越优的核心热量条”。',
        attrs: ['3-column HUD grid', 'mixed optimum directions'],
        height: 138,
        css: `.mhud { display:grid; grid-template-columns:68px 1fr 66px; align-items:center; gap:6px 10px; }
              .mlbl { font-family:'Antonio',sans-serif; font-size:14px; font-weight:700; }
              .mnum { font-family:'DejaVu Sans Mono',monospace; font-size:11px; text-align:right; }`,
        bodyHtml: `<div class="sp-card mhud">
          <span class="mlbl">HULL HP</span><meter min="0" max="100" low="30" high="70" optimum="95" value="92" style="width:100%;height:13px;"></meter><span class="mnum" style="color:#4ade80;">92% OK</span>
          <span class="mlbl">CORE HEAT</span><meter min="0" max="100" low="40" high="80" optimum="10" value="88" style="width:100%;height:13px;"></meter><span class="mnum" style="color:#fb7185;">88% HOT</span>
          <span class="mlbl">CAPACITOR</span><meter min="0" max="100" low="25" high="70" optimum="95" value="48" style="width:100%;height:13px;"></meter><span class="mnum" style="color:#facc15;">48% MID</span>
        </div>`,
      },
    ],
  },
];
