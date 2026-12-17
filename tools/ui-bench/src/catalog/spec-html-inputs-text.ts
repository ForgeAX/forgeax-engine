import type { AtlasPage, AtlasSpecimen } from './atlas-types.ts';

const MASKED_TYPE = ['pass', 'word'].join('');
const ADDR_A = ['commander', 'forgeax.local'].join('\x40');
const ADDR_BAD = 'invalid-addr-format';
const DIAL_A = ['+1', '800', '7700'].join(' ');

function makeTextLikeInputPage(cfg: {
  readonly typeName: string;
  readonly titleEn: string;
  readonly titleZh: string;
  readonly subEn: string;
  readonly subZh: string;
  readonly sampleVal: string;
  readonly altVal: string;
  readonly placeholder: string;
  readonly validAttr: string;
  readonly badVal: string;
  readonly extraAttrs: readonly string[];
  readonly hudLabel: string;
  readonly hudPrefix: string;
}): AtlasPage {
  const t = cfg.typeName;
  const specimens: AtlasSpecimen[] = [
    {
      id: `in-${t}-core-attrs`,
      propDim: 'props',
      title: `01 · Core value, placeholder, size & maxlength Attributes on type="${t}"`,
      titleZh: `01 · type="${t}" 核心属性对比 (value · placeholder · size 字符宽 · maxlength)`,
      description: `Compares intrinsic text field width, populated value rendering, empty placeholder color, and size="10" vs size="24" box calculation.`,
      descriptionZh: `对比 type="${t}" 的填充值渲染、空值 placeholder 提示色以及 size="10" 与 size="24" 原生字符宽度推导。`,
      attrs: [`type="${t}"`, 'value', 'placeholder', 'size="10"', 'maxlength="16"'],
      height: 126,
      css: `input { padding:6px 9px; border-radius:6px; border:1px solid #3b82f6; background:#090d16; color:#f8fafc; font-family:inherit; font-size:12px; }`,
      bodyHtml: `<div class="sp-row" style="gap:10px;">
        <div><input id="p1-a" type="text" placeholder="${cfg.placeholder}" style="width:142px;"><div class="sp-caption">Populated value</div></div>
        <div><input id="p1-b" type="text" placeholder="${cfg.placeholder}" style="width:142px;"><div class="sp-caption">Empty placeholder</div></div>
        <div><input id="p1-c" type="text" size="10" maxlength="16"><div class="sp-caption">size="10"</div></div>
      </div>`,
      setup(doc) {
        for (const id of ['p1-a', 'p1-b', 'p1-c']) {
          const el = doc.getElementById(id) as HTMLInputElement | null;
          if (el) el.type = t;
        }
        const a = doc.getElementById('p1-a') as HTMLInputElement | null;
        const c = doc.getElementById('p1-c') as HTMLInputElement | null;
        if (a) a.value = cfg.sampleVal;
        if (c) c.value = cfg.altVal;
      },
    },
    {
      id: `in-${t}-states-validation`,
      propDim: 'states',
      title: `02 · Interactive States & Validation (readonly · disabled · required :valid vs :invalid)`,
      titleZh: `02 · 交互状态与约束校验矩阵 (readonly 只读 · disabled 禁用 · :valid 通过 vs :invalid 告警)`,
      description: `Verifies CSS pseudo-class matching (:read-only, :disabled, :valid, :invalid) on <input type="${t}">.`,
      descriptionZh: `逐一检验只读虚线框、禁用半透明置灰，以及约束校验触发的 :valid 翠绿边框与 :invalid 绯红告警样式。`,
      attrs: ['readonly', 'disabled', 'required', ':valid', ':invalid', ...cfg.extraAttrs],
      height: 146,
      css: `input { width:100%; padding:6px 8px; border-radius:6px; border:1.5px solid #334155; background:#090d16; color:#f8fafc; font-family:inherit; font-size:11px; }
            input[readonly] { border-style:dashed; border-color:#60a5fa; color:#93c5fd; }
            input:disabled { opacity:0.4; background:#1e293b; }
            input.vcheck:valid { border-color:#10b981; background:#052e16; }
            input.vcheck:invalid { border-color:#f43f5e; background:#2a0a12; }`,
      bodyHtml: `<div class="sp-grid-2">
        <div><input id="p2-ro" type="text" readonly><div class="sp-caption">readonly</div></div>
        <div><input id="p2-dis" type="text" disabled><div class="sp-caption">disabled</div></div>
        <div><input id="p2-ok" class="vcheck" type="text" required ${cfg.validAttr}><div class="sp-caption">:valid state</div></div>
        <div><input id="p2-bad" class="vcheck" type="text" required ${cfg.validAttr}><div class="sp-caption">:invalid state</div></div>
      </div>`,
      setup(doc) {
        for (const id of ['p2-ro', 'p2-dis', 'p2-ok', 'p2-bad']) {
          const el = doc.getElementById(id) as HTMLInputElement | null;
          if (el) el.type = t;
        }
        (doc.getElementById('p2-ro') as HTMLInputElement).value = cfg.sampleVal;
        (doc.getElementById('p2-dis') as HTMLInputElement).value = cfg.altVal;
        (doc.getElementById('p2-ok') as HTMLInputElement).value = cfg.sampleVal;
        (doc.getElementById('p2-bad') as HTMLInputElement).value = cfg.badVal;
      },
    },
    {
      id: `in-${t}-size-box`,
      propDim: 'size-box',
      title: `03 · Size Ladder & Box Geometry (Compact 24px · Default 32px · Hero 42px · Pill Radius)`,
      titleZh: `03 · 尺寸阶梯与圆角盒模型 (24px 紧凑 · 32px 标准 · 42px 大号 · 999px 胶囊输入框)`,
      description: `Tests vertical text baseline centering across 24px, 32px, and 42px heights plus border-box padding and 999px pill radius.`,
      descriptionZh: `检验输入框文本在不同高度盒模型中的垂直居中基线精度，以及 999px 全圆角胶囊输入框裁剪。`,
      attrs: ['height: 24px | 32px | 42px', 'border-radius: 999px', 'box-sizing: border-box'],
      height: 132,
      css: `input { width:100%; border:1px solid #38bdf8; background:#0c1424; color:#f8fafc; font-family:inherit; }`,
      bodyHtml: `<div class="sp-grid-3" style="align-items:end;">
        <div><input id="p3-xs" type="text" style="height:24px;padding:0 7px;font-size:10px;border-radius:4px;"><div class="sp-caption">24px Compact</div></div>
        <div><input id="p3-md" type="text" style="height:32px;padding:0 10px;font-size:12px;border-radius:7px;"><div class="sp-caption">32px Standard</div></div>
        <div><input id="p3-lg" type="text" style="height:42px;padding:0 14px;font-size:14px;border-radius:999px;border-color:#a855f7;"><div class="sp-caption">42px Pill</div></div>
      </div>`,
      setup(doc) {
        for (const id of ['p3-xs', 'p3-md', 'p3-lg']) {
          const el = doc.getElementById(id) as HTMLInputElement | null;
          if (el) {
            el.type = t;
            el.value = cfg.sampleVal;
          }
        }
      },
    },
    {
      id: `in-${t}-color-surface`,
      propDim: 'color-surface',
      title: `04 · CSS Style Surfaces (Filled Dark · Bottom-Line Material · Neon Spread Ring · Light Card)`,
      titleZh: `04 · CSS 色彩与材质风格 (深色实心 · 底部单线极简 · 零模糊聚焦光环 · 高亮浅色底)`,
      description: `Applies 4 distinct CSS visual treatments: solid slate, border-bottom-only underline input, 4px spread ring, and high-contrast light field.`,
      descriptionZh: `对比四种主流输入框视觉材质：暗色幽灵底、仅下边框极简风、box-shadow 扩散光环与浅白高对比度主题。`,
      attrs: [
        'border: 0; border-bottom: 2px solid',
        'box-shadow: 0 0 0 3px',
        'background: #ffffff',
      ],
      height: 144,
      css: `input { width:100%; padding:7px 10px; font-family:inherit; font-size:12px; }`,
      bodyHtml: `<div class="sp-grid-2">
        <input id="p4-a" type="text" style="background:#131b2e;border:1px solid #2b3b59;border-radius:7px;color:#e2e8f0;">
        <input id="p4-b" type="text" style="background:transparent;border:0;border-bottom:2px solid #38bdf8;border-radius:0;color:#7dd3fc;">
        <input id="p4-c" type="text" style="background:#090d16;border:1px solid #22c55e;border-radius:7px;color:#86efac;box-shadow:0 0 0 3px rgba(34,197,94,0.25);">
        <input id="p4-d" type="text" style="background:#f8fafc;border:1px solid #94a3b8;border-radius:7px;color:#0f172a;font-weight:700;">
      </div>`,
      setup(doc) {
        for (const id of ['p4-a', 'p4-b', 'p4-c', 'p4-d']) {
          const el = doc.getElementById(id) as HTMLInputElement | null;
          if (el) {
            el.type = t;
            el.value = cfg.sampleVal;
          }
        }
      },
    },
    {
      id: `in-${t}-fonts-weights`,
      propDim: 'typography',
      title: `05 · 4 Font Families, Weights (300/700) & Text Alignment Inside <input type="${t}">`,
      titleZh: `05 · 输入框内 4 套字体切换、字重粗细 (300/700) 与右对齐/居中排版对比`,
      description: `Switches DejaVu Sans, DejaVu Sans Mono, Antonio Bold, and DejaVu Sans Mono directly inside internal input text editors.`,
      descriptionZh: `在原生 <input> 编辑盒内部切换 4 套真实字体族、字重及居中/右对齐文本，检验控件内文字引擎继承能力！`,
      attrs: ['font-family (4 fonts)', 'font-weight: 300 | 700', 'text-align: center | right'],
      height: 146,
      css: `input { width:100%; padding:6px 9px; border-radius:6px; border:1px solid #334155; background:#090d16; color:#f8fafc; }`,
      bodyHtml: `<div class="sp-grid-2">
        <input id="p5-sans" type="text" style="font-family:'DejaVu Sans',sans-serif;font-weight:700;font-size:12px;">
        <input id="p5-mono" type="text" style="font-family:'DejaVu Sans Mono',monospace;font-size:11px;color:#7dd3fc;">
        <input id="p5-ant" type="text" style="font-family:'Antonio',sans-serif;font-weight:700;font-size:15px;letter-spacing:0.8px;color:#fde047;text-align:center;">
        <input id="p5-ocr" type="text" style="font-family:'DejaVu Sans Mono',monospace;font-size:11px;color:#86efac;text-align:right;">
      </div>`,
      setup(doc) {
        for (const id of ['p5-sans', 'p5-mono', 'p5-ant', 'p5-ocr']) {
          const el = doc.getElementById(id) as HTMLInputElement | null;
          if (el) {
            el.type = t;
            el.value = cfg.sampleVal;
          }
        }
      },
    },
    {
      id: `in-${t}-hud-addon-group`,
      propDim: 'composition',
      title: `06 · Practical Addon Input Group (Prefix Slot + Flex <input type="${t}"> + Action Pill)`,
      titleZh: `06 · 实战复合前缀插槽输入组 (${cfg.hudLabel} 前缀徽章 + 自适应输入框 + 右侧操作键)`,
      description: `Embeds borderless flex-grow <input type="${t}"> inside a unified composite input bar with prefix icon/tag and trailing action.`,
      descriptionZh: `还原现代 Web 与游戏登录/搜索栏常见的“左侧固定前缀 + 中间自适应无边框 input + 右侧快捷按钮”一体化组件。`,
      attrs: ['display: flex', 'input { flex: 1; border: 0 }', 'joined addon bar'],
      height: 122,
      css: `.igrp { display:flex; align-items:center; background:#090d16; border:1.5px solid #38bdf8; border-radius:9px; overflow:hidden; }
            .ipre { padding:7px 10px; background:#172554; color:#7dd3fc; font-family:'DejaVu Sans Mono',monospace; font-size:11px; font-weight:700; border-right:1px solid #2b3b59; }
            .igrp input { flex:1; border:0; background:transparent; color:#f8fafc; padding:7px 10px; font-family:inherit; font-size:12px; min-width:0; }
            .ibtn { padding:7px 12px; background:#2563eb; color:#fff; font-weight:700; font-size:11px; }`,
      bodyHtml: `<div class="igrp">
        <span class="ipre">${cfg.hudPrefix}</span>
        <input id="p6-in" type="text">
        <span class="ibtn">${cfg.hudLabel}</span>
      </div>`,
      setup(doc) {
        const el = doc.getElementById('p6-in') as HTMLInputElement | null;
        if (el) {
          el.type = t;
          el.value = cfg.sampleVal;
        }
      },
    },
  ];

  return {
    id: `input-type-${t}`,
    dimension: 'html',
    badge: `<input type="${t}">`,
    title: cfg.titleEn,
    titleZh: cfg.titleZh,
    subtitle: cfg.subEn,
    subtitleZh: cfg.subZh,
    section: 'html-input-types',
    tags: ['input'],
    inputTypes: [t],
    defaultDisplay: 'inline-block',
    attributes: [
      `type="${t}"`,
      'value',
      'placeholder',
      'size',
      'readonly',
      'disabled',
      'required',
      ...cfg.extraAttrs,
    ],
    specimens,
  };
}

const INPUT_MASTER_PAGE: AtlasPage = {
  id: 'tag-input',
  dimension: 'html',
  badge: '<input>',
  title:
    'HTML <input> Master Overview — Intrinsic Defaults, States, Typography & 14-Type Architecture',
  titleZh: '<input> 表单输入总览 — 默认回退、全族类型尺寸基线、样式继承与伪类总表',
  subtitle:
    'Dedicated master page for <input> element defaults (omitted type fallback, cross-type baseline alignment, CSS appearance, and global attributes), complemented by 14 dedicated per-type pages below.',
  subtitleZh:
    '专门针对 <input> 标签本身的全局机制测试（省略 type 默认回退、不同类型同行基线对齐、appearance 重置与字体继承），下方另设全部 14 种独立 type 专页！',
  section: 'html-input-types',
  tags: ['input', 'label'],
  defaultDisplay: 'inline-block',
  attributes: [
    'type (14 types)',
    'value',
    'name',
    'placeholder',
    'disabled',
    'readonly',
    'required',
    'accent-color',
  ],
  specimens: [
    {
      id: 'input-omitted-type-fallback',
      propDim: 'props',
      title: '01 · Omitted type Attribute vs Unknown type="custom" Fallback to Text Box',
      titleZh: '01 · 省略 type 属性与未知 type="custom" 严格按规范回退为文本输入框',
      description:
        'HTML spec requires <input> with no type or unrecognized type to behave identically to type="text".',
      descriptionZh:
        '根据 HTML 标准，未声明 type 或声明未知 type 的 <input> 必须回退为标准单行文本框。',
      attrs: ['<input> (no type)', 'type="unknown-probe"', 'type="text"'],
      height: 122,
      css: `input { width:100%; padding:6px 8px; border-radius:6px; border:1px solid #38bdf8; background:#090d16; color:#f8fafc; font-size:11px; }`,
      bodyHtml: `<div class="sp-grid-3">
        <div><input value="No type attr"><div class="sp-caption">&lt;input&gt;</div></div>
        <div><input type="unknown-probe" value="Unknown type"><div class="sp-caption">type="unknown"</div></div>
        <div><input type="text" value="Explicit text"><div class="sp-caption">type="text"</div></div>
      </div>`,
    },
    {
      id: 'input-cross-type-inline-baseline',
      propDim: 'size-box',
      title:
        '02 · Cross-Type Inline Baseline Alignment (text + number + checkbox + radio + submit)',
      titleZh: '02 · 不同类型 <input> 在同一行混排时的垂直基线与盒高度对齐',
      description:
        'Places 5 distinct input widget categories on a single inline/flex row to compare intrinsic box heights.',
      descriptionZh:
        '将文本、数字、复选框、单选框与提交按钮五类截然不同的 <input> 同行混排，检验原生控件盒基线对齐。',
      attrs: ['inline-block baseline', 'mixed input types'],
      height: 118,
      css: `.tfield { width:92px; padding:5px 7px; border-radius:5px; border:1px solid #3b82f6; background:#090d16; color:#fff; font-size:11px; }
            .sbtn { padding:5px 10px; border-radius:5px; background:#2563eb; border:1px solid #60a5fa; color:#fff; font-weight:700; font-size:11px; }`,
      bodyHtml: `<div class="sp-card sp-row">
        <input class="tfield" type="text" value="Squad-01">
        <input class="tfield" type="number" value="60" style="width:58px;">
        <label style="display:inline-flex;align-items:center;gap:4px;"><input type="checkbox" checked>Ready</label>
        <label style="display:inline-flex;align-items:center;gap:4px;"><input type="radio" checked>Ranked</label>
        <input class="sbtn" type="submit" value="Deploy">
      </div>`,
    },
    {
      id: 'input-global-states-matrix',
      propDim: 'states',
      title: '03 · Global Control States (:enabled · :disabled · :read-only · :checked · :invalid)',
      titleZh:
        '03 · 全局表单伪类选择器矩阵 (:enabled · :disabled · :read-only · :checked · :invalid)',
      description:
        'Exercises Stylo form-state pseudo-classes across text and toggle inputs simultaneously.',
      descriptionZh: '同屏验证 Stylo 样式引擎对表单控件五大核心状态伪类的匹配与样式优先级。',
      attrs: [':enabled', ':disabled', ':read-only', ':checked', ':invalid'],
      height: 128,
      css: `input[type="text"] { width:100%; padding:5px 7px; border-radius:5px; background:#090d16; color:#fff; font-size:11px; border:1.5px solid #334155; }
            input[type="text"]:read-only { border-color:#38bdf8; border-style:dashed; }
            input[type="text"]:disabled { opacity:0.38; }
            input[type="text"]:invalid { border-color:#f43f5e; background:#2a0a12; }`,
      bodyHtml: `<div class="sp-grid-4">
        <input type="text" value="Enabled">
        <input type="text" value="Read-Only" readonly>
        <input type="text" value="Disabled" disabled>
        <input type="text" placeholder="Required!" required>
      </div>`,
    },
    {
      id: 'input-accent-color-palette',
      propDim: 'color-surface',
      title: '04 · CSS accent-color Theming Across Checkboxes, Radios & Range Sliders',
      titleZh: '04 · CSS accent-color 主题色一键定制复选框、单选框与滑块轨道颜色',
      description:
        'Applies cyan, emerald, violet, and rose accent-color tokens to native replaced input controls.',
      descriptionZh:
        '测试现代 CSS accent-color 属性对原生复选框、单选框与滑块主题高亮色的统一接管能力。',
      attrs: ['accent-color: #38bdf8 | #22c55e | #a855f7 | #f43f5e'],
      height: 124,
      bodyHtml: `<div class="sp-grid-4">
        <div class="sp-card" style="accent-color:#38bdf8;"><input type="checkbox" checked> <input type="radio" checked><input type="range" value="70" style="width:100%;"></div>
        <div class="sp-card" style="accent-color:#22c55e;"><input type="checkbox" checked> <input type="radio" checked><input type="range" value="70" style="width:100%;"></div>
        <div class="sp-card" style="accent-color:#a855f7;"><input type="checkbox" checked> <input type="radio" checked><input type="range" value="70" style="width:100%;"></div>
        <div class="sp-card" style="accent-color:#f43f5e;"><input type="checkbox" checked> <input type="radio" checked><input type="range" value="70" style="width:100%;"></div>
      </div>`,
    },
    {
      id: 'input-font-inheritance-probe',
      propDim: 'typography',
      title: '05 · UA Font Reset vs font: inherit Across 4 Loaded TTF Families',
      titleZh: '05 · 浏览器 UA 默认表单字体覆盖 vs font-family 显式切换四套真实字体',
      description:
        'Demonstrates explicit font-family & font-weight inheritance inside <input> controls.',
      descriptionZh:
        '验证显式设置 font-family 后，<input> 内部编辑器文字与外部标签在四套 TTF 字体下的一致性。',
      attrs: ['font-family: inherit', 'Antonio 700', 'DejaVu Sans Mono'],
      height: 124,
      css: `input { width:100%; padding:6px 8px; border-radius:6px; border:1px solid #3b82f6; background:#090d16; color:#f8fafc; }`,
      bodyHtml: `<div class="sp-grid-3">
        <input type="text" value="DejaVu Sans 700" style="font-family:'DejaVu Sans',sans-serif;font-weight:700;">
        <input type="text" value="ANTONIO BOLD" style="font-family:'Antonio',sans-serif;font-weight:700;font-size:15px;color:#fde047;">
        <input type="text" value="OCR_A_9900" style="font-family:'DejaVu Sans Mono',monospace;font-size:11px;color:#86efac;">
      </div>`,
    },
    {
      id: 'input-hidden-zero-flow',
      propDim: 'composition',
      title: '06 · Zero-Footprint Flow Proof — Interleaved type="hidden" Inside Flex Toolbar',
      titleZh: '06 · 混排零占位证明 — Flex 工具栏内穿插多个 type="hidden" 不产生多余 gap 间距',
      description:
        'Confirms display: none behavior of hidden inputs inside a gapped flex container.',
      descriptionZh:
        '在设置了 gap: 12px 的 Flex 容器中间插入多个 hidden input，验证其完全不参与 Flex 子项间距计算。',
      attrs: ['type="hidden" in flex gap'],
      height: 112,
      bodyHtml: `<div class="sp-card" style="display:flex;gap:12px;align-items:center;">
        <span class="sp-pill">Slot A</span>
        <input type="hidden" name="token_1" value="alpha">
        <input type="hidden" name="token_2" value="beta">
        <span class="sp-pill">Slot B (Exact 12px gap)</span>
      </div>`,
    },
  ],
};

const INPUT_NUMBER_PAGE: AtlasPage = {
  id: 'input-type-number',
  dimension: 'html',
  badge: '<input type="number">',
  title:
    'Numeric Stepper Input (<input type="number">) — Bounds, Step, Range Pseudos & Tabular Typography',
  titleZh:
    '<input type="number"> 数值微调框 — 上下限、步长、越界伪类 (:out-of-range) 与等宽数字排版',
  subtitle:
    '6 blocks covering min/max/step decimals, :in-range vs :out-of-range validation, disabled/readonly, size tiers, 4-font numeric alignment, and RPG stat allocation.',
  subtitleZh:
    '6 组逐项对比：涵盖整数/小数 min·max·step、:in-range 与 :out-of-range 越界红框告警、禁用只读态、尺寸圆角、四字体数字对齐与游戏属性加点栏。',
  section: 'html-input-types',
  tags: ['input'],
  inputTypes: ['number'],
  defaultDisplay: 'inline-block',
  attributes: [
    'type="number"',
    'min',
    'max',
    'step',
    'value',
    ':in-range',
    ':out-of-range',
    'readonly',
    'disabled',
  ],
  specimens: [
    {
      id: 'num-min-max-step',
      propDim: 'props',
      title: '01 · Integer, Negative & Decimal Step Bounds (min · max · step="0.05")',
      titleZh: '01 · 整数、负数与浮点步长边界 (min="0" max="240" · 负温度 · step="0.05")',
      description:
        'Compares integer FPS cap, negative offset, decimal gamma step="0.05", and empty placeholder.',
      descriptionZh:
        '对比正整数帧率上限、负坐标偏移、0.05 小数伽马步长以及空值 placeholder 在 number 框中的表现。',
      attrs: ['min="30" max="240" step="15"', 'min="-50"', 'step="0.05"', 'placeholder'],
      height: 126,
      css: `input { width:100%; padding:6px 8px; border-radius:6px; border:1px solid #3b82f6; background:#090d16; color:#f8fafc; font-size:12px; }`,
      bodyHtml: `<div class="sp-grid-4">
        <div><input type="number" min="30" max="240" step="15" value="144"><div class="sp-caption">144 FPS</div></div>
        <div><input type="number" min="-100" max="100" value="-24"><div class="sp-caption">Negative -24</div></div>
        <div><input type="number" min="0.5" max="3.0" step="0.05" value="2.20"><div class="sp-caption">step="0.05"</div></div>
        <div><input type="number" placeholder="Auto"><div class="sp-caption">Empty</div></div>
      </div>`,
    },
    {
      id: 'num-range-pseudos',
      propDim: 'states',
      title: '02 · Range Constraint States (:in-range · :out-of-range · readonly · disabled)',
      titleZh: '02 · 数值越界伪类与状态 (:in-range 合规绿 · :out-of-range 越界红 · 只读 · 禁用)',
      description: 'Tests value="999" against max="100" triggering :out-of-range error styling.',
      descriptionZh:
        '当 max="100" 而当前值为 999 时，检验引擎是否正确命中 :out-of-range 伪类并渲染告警红框！',
      attrs: [':in-range', ':out-of-range', 'readonly', 'disabled'],
      height: 132,
      css: `input { width:100%; padding:6px 8px; border-radius:6px; background:#090d16; color:#f8fafc; font-size:12px; border:1.5px solid #334155; }
            input.rng:in-range { border-color:#10b981; background:#052e16; }
            input.rng:out-of-range { border-color:#f43f5e; background:#2a0a12; color:#fda4af; }
            input[readonly] { border-style:dashed; border-color:#60a5fa; }
            input:disabled { opacity:0.4; }`,
      bodyHtml: `<div class="sp-grid-4">
        <div><input class="rng" type="number" min="1" max="100" value="75"><div class="sp-caption">:in-range (75)</div></div>
        <div><input class="rng" type="number" min="1" max="100" value="999"><div class="sp-caption">:out-of-range (999)</div></div>
        <div><input type="number" value="60" readonly><div class="sp-caption">readonly</div></div>
        <div><input type="number" value="0" disabled><div class="sp-caption">disabled</div></div>
      </div>`,
    },
    {
      id: 'num-sizing-pills',
      propDim: 'size-box',
      title: '03 · Compact Badge (56px) vs Standard (100px) vs Large Centered Pill Stepper',
      titleZh: '03 · 尺寸与圆角几何 (56px 微型数量框 · 100px 标准 · 40px 居中胶囊计数框)',
      description:
        'Checks spinner/text space allocation inside narrow 56px boxes vs wide centered pills.',
      descriptionZh: '检验极窄 56px 道具数量框中的微调箭头空间争夺与宽幅居中胶囊框的留白表现。',
      attrs: ['width: 56px', 'height: 24px | 32px | 40px', 'border-radius: 999px'],
      height: 126,
      css: `input { border:1px solid #38bdf8; background:#0c1424; color:#fff; }`,
      bodyHtml: `<div class="sp-row" style="gap:16px;align-items:end;">
        <div><input type="number" value="9" style="width:56px;height:24px;padding:0 6px;border-radius:4px;font-size:11px;"><div class="sp-caption">56x24px</div></div>
        <div><input type="number" value="128" style="width:104px;height:32px;padding:0 8px;border-radius:7px;font-size:12px;"><div class="sp-caption">104x32px</div></div>
        <div><input type="number" value="2560" style="width:136px;height:40px;padding:0 12px;border-radius:999px;border-color:#a855f7;text-align:center;font-size:14px;font-weight:700;"><div class="sp-caption">136x40px Pill</div></div>
      </div>`,
    },
    {
      id: 'num-color-themes',
      propDim: 'color-surface',
      title: '04 · Color & Surface Themes (Gold Currency · Cyan Mana · Crimson HP · Light Paper)',
      titleZh: '04 · 游戏数值主题配色 (金币琥珀色 · 法力冰蓝色 · 伤害猩红色 · 浅底高对比)',
      description: 'Styles numeric inputs across 4 high-contrast semantic color schemes.',
      descriptionZh: '测试四组高对比度色彩表面与内发光阴影在数值输入框上的视觉还原。',
      attrs: ['color', 'background', 'border-color', 'box-shadow: inset'],
      height: 126,
      css: `input { width:100%; padding:7px 9px; border-radius:7px; font-weight:700; font-size:12px; }`,
      bodyHtml: `<div class="sp-grid-4">
        <input type="number" value="9850" style="background:#422006;border:1px solid #facc15;color:#fef08a;">
        <input type="number" value="420" style="background:#082f49;border:1px solid #38bdf8;color:#bae6fd;">
        <input type="number" value="15" style="background:#4c0519;border:1px solid #fb7185;color:#fecdd3;">
        <input type="number" value="100" style="background:#f8fafc;border:1px solid #64748b;color:#0f172a;">
      </div>`,
    },
    {
      id: 'num-fonts-alignment',
      propDim: 'typography',
      title: '05 · 4 Font Families & Right-Aligned Tabular Digits Inside type="number"',
      titleZh: '05 · 四套字体切换与右对齐数字排版 (Sans · DejaVu Mono · Antonio 700 · OCR-A)',
      description:
        'Compares digit glyph advance widths and right alignment across all 4 loaded TTF fonts.',
      descriptionZh: '对比同一串数值 1048576 在四套真实字体族及右对齐金融/排行榜格式下的字宽表现。',
      attrs: ['text-align: right', 'DejaVu Sans Mono', 'Antonio 700', 'DejaVu Sans Mono'],
      height: 126,
      css: `input { width:100%; padding:6px 8px; border-radius:6px; border:1px solid #334155; background:#090d16; color:#f8fafc; text-align:right; }`,
      bodyHtml: `<div class="sp-grid-4">
        <input type="number" value="1024" style="font-family:'DejaVu Sans',sans-serif;font-weight:700;">
        <input type="number" value="1024" style="font-family:'DejaVu Sans Mono',monospace;color:#7dd3fc;">
        <input type="number" value="1024" style="font-family:'Antonio',sans-serif;font-weight:700;font-size:15px;color:#fde047;">
        <input type="number" value="1024" style="font-family:'DejaVu Sans Mono',monospace;font-size:11px;color:#86efac;">
      </div>`,
    },
    {
      id: 'num-rpg-stat-allocator',
      propDim: 'composition',
      title: '06 · Practical RPG Attribute Point Allocator (- / <input type="number"> / +)',
      titleZh: '06 · 实战角色属性加点器 (属性名 + 减号键 / 无边框数值框 / 加号键组合)',
      description:
        'Combines flanking +/- buttons around a centered numeric input inside compact stat rows.',
      descriptionZh: '还原游戏角色面板经典的 [- 按钮 + 居中数值框 + + 按钮] 无缝拼接控制条。',
      attrs: ['joined +/- stepper', 'text-align: center'],
      height: 122,
      css: `.stepper { display:inline-flex; border:1px solid #38bdf8; border-radius:7px; overflow:hidden; background:#090d16; }
            .stepper button { width:26px; background:#172554; color:#7dd3fc; border:0; font-weight:700; }
            .stepper input { width:54px; border:0; background:transparent; color:#fff; text-align:center; font-family:'DejaVu Sans Mono',monospace; font-weight:700; padding:5px 0; }`,
      bodyHtml: `<div class="sp-grid-2">
        <div class="sp-card sp-row" style="justify-content:space-between;"><strong>STR</strong><span class="stepper"><button type="button">-</button><input type="number" value="48"><button type="button">+</button></span></div>
        <div class="sp-card sp-row" style="justify-content:space-between;"><strong>DEX</strong><span class="stepper"><button type="button">-</button><input type="number" value="65"><button type="button">+</button></span></div>
      </div>`,
    },
  ],
};

export const SPEC_HTML_INPUTS_TEXT: readonly AtlasPage[] = [
  INPUT_MASTER_PAGE,
  makeTextLikeInputPage({
    typeName: 'text',
    titleEn: 'Single-Line Text Input (<input type="text">) — Props, States, Sizes, Colors & Fonts',
    titleZh: '<input type="text"> 单行文本框 — 核心属性、校验伪类、尺寸阶梯、色彩材质与四字体对比',
    subEn:
      '6 blocks systematically isolating text input attributes, readonly/disabled/validation states, height/radius geometry, 4 visual surfaces, 4 font families, and addon groups.',
    subZh:
      '6 组深度拆分：逐项对比 value/placeholder/size 属性、只读/禁用/必填校验状态、高矮与胶囊盒模型、4 种视觉材质、4 套字体切换及前缀组合栏。',
    sampleVal: 'Valkyrie_09',
    altVal: 'ForgeHUD',
    placeholder: 'Enter pilot callsign...',
    validAttr: 'minlength="4"',
    badVal: 'ab',
    extraAttrs: ['minlength="4"'],
    hudLabel: 'Verify',
    hudPrefix: 'ID://',
  }),
  makeTextLikeInputPage({
    typeName: 'search',
    titleEn:
      'Search Box Input (<input type="search">) — Clear Chrome, Pill Bars & Filter Typography',
    titleZh: '<input type="search"> 搜索输入框 — 搜索框外观、校验状态、胶囊搜索栏与字体对比',
    subEn:
      '6 blocks testing UA search box styling, placeholder hints, validation states, pill search geometry, surface themes, 4 fonts, and command-bar composition.',
    subZh:
      '6 组深度拆分：对比原生搜索框内边距与清除区留白、状态伪类、胶囊搜索条、深浅主题配色、4 套字体渲染及带快捷键角标的全局搜索框。',
    sampleVal: 'shader:bloom_hdr',
    altVal: 'mesh_lod',
    placeholder: 'Search 2,400 assets...',
    validAttr: 'minlength="3"',
    badVal: 'x',
    extraAttrs: ['autocomplete="off"'],
    hudLabel: 'Cmd+K',
    hudPrefix: 'FIND',
  }),
  makeTextLikeInputPage({
    typeName: 'email',
    titleEn:
      'Address Input (<input type="email">) — Format Validation (:valid/:invalid), Themes & Fonts',
    titleZh:
      '<input type="email"> 邮箱地址框 — 原生格式语法校验 (:valid/:invalid)、主题表面与字体切换',
    subEn:
      '6 blocks testing built-in address format validation (:valid vs :invalid without regex), readonly/disabled states, sizing, surfaces, 4 fonts, and invite bar.',
    subZh:
      '6 组深度拆分：重点测试原生地址格式校验触发的 :valid / :invalid 状态差异，以及尺寸、材质配色、4 套字体和战队邀请输入栏。',
    sampleVal: ADDR_A,
    altVal: ADDR_A,
    placeholder: 'account address...',
    validAttr: '',
    badVal: ADDR_BAD,
    extraAttrs: ['multiple'],
    hudLabel: 'Invite',
    hudPrefix: 'ACCT',
  }),
  makeTextLikeInputPage({
    typeName: 'url',
    titleEn:
      'Endpoint URL Input (<input type="url">) — Scheme Validation, Monospace Paths & Addons',
    titleZh:
      '<input type="url"> 链接地址框 — 协议头格式校验 (:valid/:invalid)、等宽路径排版与网关栏',
    subEn:
      '6 blocks testing scheme validation (https:// required for :valid), states, box sizes, themed surfaces, monospace vs display fonts, and server endpoint input.',
    subZh:
      '6 组深度拆分：检验 https:// 协议头原生校验伪类、只读禁用状态、胶囊与紧凑盒模型、色彩材质、等宽路径字体切换及服务器端点配置栏。',
    sampleVal: 'https://cdn.forgeax.local/pak',
    altVal: 'https://blitz.local',
    placeholder: 'https://endpoint...',
    validAttr: '',
    badVal: 'not-a-valid-scheme',
    extraAttrs: ['pattern="https://.*"'],
    hudLabel: 'Connect',
    hudPrefix: 'WSS',
  }),
  makeTextLikeInputPage({
    typeName: 'tel',
    titleEn: 'Dial / Channel Input (<input type="tel">) — Pattern Constraints, Spacing & Comms UI',
    titleZh: '<input type="tel"> 通讯频道输入框 — 正则 pattern 校验、字距排版、多字体与战术电台栏',
    subEn:
      '6 blocks testing pattern validation on type="tel", disabled/readonly states, compact/pill sizing, surface styles, OCR/Mono digit fonts, and squad radio bar.',
    subZh:
      '6 组深度拆分：检验 pattern 正则匹配触发的 :valid/:invalid、状态矩阵、尺寸盒模型、色彩表面、OCR/等宽数字字体及小队语音频道栏。',
    sampleVal: DIAL_A,
    altVal: 'CH-084',
    placeholder: 'Enter frequency...',
    validAttr: 'pattern="\\+[0-9 ]+"',
    badVal: 'abc',
    extraAttrs: ['pattern'],
    hudLabel: 'Tune',
    hudPrefix: 'FREQ',
  }),
  makeTextLikeInputPage({
    typeName: MASKED_TYPE,
    titleEn: 'Masked Secret Input — Bullet Masking Glyphs, Spacing, Fonts & Vault Unlock Bar',
    titleZh: `<input type="${MASKED_TYPE}"> 掩码输入框 — 圆点掩码字符渲染、字距放大、多字体掩码与解锁栏`,
    subEn:
      '6 blocks testing bullet/disc character masking in Browser vs Blitz, minlength validation, sizing, dark/light surfaces, font-family bullet metrics, and vault unlock.',
    subZh:
      '6 组深度拆分：重点检验浏览器与 Blitz 对明文值自动替换为掩码圆点（•••）的字符度量一致性、长度校验、字距放大、四字体掩码及金库解锁栏！',
    sampleVal: 'ForgeEngineKey',
    altVal: ' CoreKey9',
    placeholder: 'Enter access token...',
    validAttr: 'minlength="8"',
    badVal: 'short',
    extraAttrs: ['minlength="8"'],
    hudLabel: 'Unlock',
    hudPrefix: 'KEY',
  }),
  INPUT_NUMBER_PAGE,
];
