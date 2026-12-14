import type { AtlasPage } from './atlas-types.ts';

function makeActionInputPage(
  typeName: 'button' | 'submit' | 'reset',
  labelZh: string,
  roleEn: string,
  primaryText: string,
  accentHex: string,
): AtlasPage {
  return {
    id: `input-type-${typeName}`,
    dimension: 'html',
    badge: `<input type="${typeName}">`,
    title: `Action Input (<input type="${typeName}">) — Value Label, Sizes, Surfaces, Fonts & Toolbars`,
    titleZh: `<input type="${typeName}"> ${labelZh} — value 文案、四档尺寸、五种材质、四套字体与表单组合`,
    subtitle: `6 blocks isolating <input type="${typeName}"> value rendering, disabled state, XS–LG sizing, gradients/3D bevels, 4 font families, and form action bars.`,
    subtitleZh: `6 组逐项对比：完整测试 <input type="${typeName}"> 的默认与显式 value、禁用态、四档尺寸阶梯、5 种色彩材质、4 套字体切换及表单底部操作栏。`,
    section: 'html-input-types',
    tags: ['input'],
    inputTypes: [typeName],
    defaultDisplay: 'inline-block',
    attributes: [
      `type="${typeName}"`,
      'value',
      'disabled',
      'border-radius',
      'box-shadow',
      'font-family',
    ],
    specimens: [
      {
        id: `in-${typeName}-value-defaults`,
        propDim: 'props',
        title: `01 · Explicit value="..." vs Omitted value Default Label & Long Text Expansion`,
        titleZh: `01 · 显式 value 文案 vs 省略 value 原生默认标签 (${roleEn}) 与长文案自动撑宽`,
        description: `Compares omitted value attribute UA fallback label against short and wide explicit value labels.`,
        descriptionZh: `对比不传 value 时引擎自动生成的默认按钮文字（如 Submit / Reset）与自定义短/长文案的盒宽度计算。`,
        attrs: [`<input type="${typeName}">`, `value="${primaryText}"`],
        height: 118,
        css: `input { padding:7px 13px; border-radius:7px; border:1px solid ${accentHex}; background:#131b2e; color:#f8fafc; font-family:inherit; font-weight:700; font-size:12px; }`,
        bodyHtml: `<div class="sp-row">
          <div><input type="${typeName}"><div class="sp-caption">Omitted value</div></div>
          <div><input type="${typeName}" value="${primaryText}"><div class="sp-caption">Short value</div></div>
          <div><input type="${typeName}" value="${primaryText} — Region US-West"><div class="sp-caption">Auto width growth</div></div>
        </div>`,
      },
      {
        id: `in-${typeName}-states`,
        propDim: 'states',
        title: `02 · Enabled vs disabled Attribute & :disabled Pseudo-Class Override`,
        titleZh: `02 · 启用态 vs disabled 属性禁用态与 :disabled 伪类置灰降级`,
        description: `Verifies input[type="${typeName}"]:disabled selector matching on solid and outline variants.`,
        descriptionZh: `检验 input[type="${typeName}"]:disabled 伪类在实心与描边按钮上的透明度、背景及边框降级表现。`,
        attrs: ['disabled', ':disabled', ':enabled'],
        height: 116,
        css: `input { padding:7px 14px; border-radius:7px; font-weight:700; font-size:12px; background:${accentHex}; color:#090d16; border:1px solid #fff; }
              input:disabled { opacity:0.36; background:#1e293b; color:#94a3b8; border-color:#334155; }`,
        bodyHtml: `<div class="sp-row">
          <input type="${typeName}" value="${primaryText} (Active)">
          <input type="${typeName}" value="${primaryText} (Disabled)" disabled>
          <input type="${typeName}" value="Locked (12s)" disabled>
        </div>`,
      },
      {
        id: `in-${typeName}-sizes`,
        propDim: 'size-box',
        title: `03 · 4-Step Size Ladder (XS 24px · SM 30px · MD 36px · LG 44px Pill)`,
        titleZh: `03 · 四档高度与圆角阶梯 (XS 24px · SM 30px · MD 36px · LG 44px 胶囊形)`,
        description: `Checks internal text centering inside replaced button inputs across 4 explicit heights.`,
        descriptionZh: `测试 <input type="${typeName}"> 在显式指定 height 从 24px 到 44px 时内部文本的水平与垂直居中精度。`,
        attrs: ['height: 24px | 30px | 36px | 44px', 'border-radius: 999px'],
        height: 122,
        css: `input { background:#2563eb; color:#fff; border:1px solid #60a5fa; font-weight:700; }`,
        bodyHtml: `<div class="sp-row" style="align-items:center;">
          <input type="${typeName}" value="XS 24" style="height:24px;padding:0 9px;font-size:10px;border-radius:4px;">
          <input type="${typeName}" value="SM 30" style="height:30px;padding:0 12px;font-size:11px;border-radius:6px;">
          <input type="${typeName}" value="MD 36" style="height:36px;padding:0 15px;font-size:13px;border-radius:8px;">
          <input type="${typeName}" value="LG 44 Pill" style="height:44px;padding:0 20px;font-size:14px;border-radius:999px;background:#7c3aed;border-color:#c084fc;">
        </div>`,
      },
      {
        id: `in-${typeName}-surfaces`,
        propDim: 'color-surface',
        title: `04 · 5 Visual Surfaces (Gradient · Outline · Translucent Ghost · Danger · 3D Bevel)`,
        titleZh: `04 · 5 种色彩材质表面 (线性渐变 · 线框描边 · 半透幽灵 · 危险警示 · 3D 底部斜角)`,
        description: `Tests CSS linear-gradient, transparent backgrounds, glow shadows, and thick bottom bevel borders.`,
        descriptionZh: `对比渐变发光主按钮、透明描边、幽灵底、高危红以及底部 3px 立体阴影按钮在 <input> 上的绘制效果。`,
        attrs: ['linear-gradient', 'background: transparent', 'border-bottom: 3px solid'],
        height: 118,
        css: `input { padding:7px 12px; border-radius:8px; font-weight:700; font-size:12px; }`,
        bodyHtml: `<div class="sp-row">
          <input type="${typeName}" value="Gradient" style="background:linear-gradient(135deg,#06b6d4,#3b82f6);color:#fff;border:1px solid #7dd3fc;">
          <input type="${typeName}" value="Outline" style="background:transparent;color:#e2e8f0;border:1.5px solid #475569;">
          <input type="${typeName}" value="Ghost" style="background:rgba(56,189,248,0.12);color:#38bdf8;border:1px solid transparent;">
          <input type="${typeName}" value="Danger" style="background:#be123c;color:#fff;border:1px solid #fb7185;">
          <input type="${typeName}" value="3D Gold" style="background:#facc15;color:#0f172a;border:0;border-bottom:3px solid #a16207;">
        </div>`,
      },
      {
        id: `in-${typeName}-typography`,
        propDim: 'typography',
        title: `05 · 4 Font Families & Weights (DejaVu Sans · DejaVu Mono · Antonio 700 · OCR-A)`,
        titleZh: `05 · 4 套真实字体切换与字距对比 (Sans · 等宽 Mono · Antonio 窄体粗字 · OCR-A)`,
        description: `Applies all 4 registered TTF font families and wide letter-spacing to <input type="${typeName}">.`,
        descriptionZh: `验证 <input type="${typeName}"> 切换四套真实字体族与大写字距（letter-spacing）时的自适应按钮盒宽度。`,
        attrs: ['DejaVu Sans', 'DejaVu Sans Mono', 'Antonio 700', 'DejaVu Sans Mono'],
        height: 118,
        css: `input { padding:7px 12px; border-radius:7px; background:#172554; border:1px solid #3b82f6; color:#f8fafc; }`,
        bodyHtml: `<div class="sp-row">
          <input type="${typeName}" value="Sans 700" style="font-family:'DejaVu Sans',sans-serif;font-weight:700;">
          <input type="${typeName}" value="CMD_EXEC" style="font-family:'DejaVu Sans Mono',monospace;font-size:11px;color:#7dd3fc;">
          <input type="${typeName}" value="LAUNCH MISSION" style="font-family:'Antonio',sans-serif;font-weight:700;font-size:15px;letter-spacing:1px;background:#3b0764;border-color:#c084fc;">
          <input type="${typeName}" value="ACK_01" style="font-family:'DejaVu Sans Mono',monospace;font-size:11px;background:#052e16;border-color:#22c55e;color:#86efac;">
        </div>`,
      },
      {
        id: `in-${typeName}-form-footer`,
        propDim: 'composition',
        title: `06 · Practical Dialog Footer & Full-Width Block CTA (<input type="${typeName}">)`,
        titleZh: `06 · 实战设置弹窗底部对齐按钮组与 100% 满宽行动栏`,
        description: `Tests flex space-between dialog footer pairing and width: 100% block expansion.`,
        descriptionZh: `检验在弹性布局底部操作栏与 100% 占满列宽场景下 <input type="${typeName}"> 的对齐表现。`,
        attrs: ['width: 100%', 'justify-content: flex-end'],
        height: 122,
        bodyHtml: `<div class="sp-grid-2" style="align-items:center;">
          <div class="sp-card" style="display:flex;justify-content:flex-end;gap:8px;">
            <input type="reset" value="Defaults" style="padding:6px 10px;border-radius:6px;background:#1e293b;border:1px solid #475569;color:#cbd5e1;font-size:11px;">
            <input type="${typeName}" value="${primaryText}" style="padding:6px 12px;border-radius:6px;background:#2563eb;border:1px solid #60a5fa;color:#fff;font-weight:700;font-size:11px;">
          </div>
          <input type="${typeName}" value="Full-Width ${primaryText}" style="width:100%;padding:9px;border-radius:8px;background:#059669;border:1px solid #34d399;color:#fff;font-weight:700;">
        </div>`,
      },
    ],
  };
}

export const SPEC_HTML_INPUTS_CHOICE: readonly AtlasPage[] = [
  {
    id: 'input-type-range',
    dimension: 'html',
    badge: '<input type="range">',
    title:
      'Range Slider (<input type="range">) — Track Stops, Step Snapping, Accents & Audio Mixer',
    titleZh: '<input type="range"> 滑动条控件 — 0–100% 档位位置、步长吸附、多色轨道与混音台实战',
    subtitle:
      '6 blocks covering 0%/25%/50%/75%/100% thumb positions, step snapping, disabled state, width/height geometry, accent-color palettes, and game audio mixer rows.',
    subtitleZh:
      '6 组逐项对比：涵盖 0% 到 100% 五档滑块球几何位置、粗细步长吸附、禁用态、窄/宽尺寸、多色 accent-color 定制及游戏四路音量混音面板。',
    section: 'html-input-types',
    tags: ['input'],
    inputTypes: ['range'],
    defaultDisplay: 'inline-block',
    attributes: ['type="range"', 'min', 'max', 'step', 'value', 'disabled', 'accent-color'],
    specimens: [
      {
        id: 'range-5-position-stops',
        propDim: 'props',
        title: '01 · 5-Point Thumb Position Calibration (0% · 25% · 50% · 75% · 100%)',
        titleZh: '01 · 滑块圆球五档比例坐标校准 (0% 起点 · 25% · 50% 中点 · 75% · 100% 终点)',
        description: 'Verifies exact thumb center X-coordinate progression from min=0 to max=100.',
        descriptionZh:
          '逐档检验滑块手柄在 0、25、50、75、100 五个刻度点上的轨道填充比例与圆球边缘对齐精度。',
        attrs: ['value="0"', 'value="25"', 'value="50"', 'value="75"', 'value="100"'],
        height: 132,
        css: `input[type="range"] { width:100%; }`,
        bodyHtml: `<div class="sp-grid-5">
          <div><input type="range" min="0" max="100" value="0"><div class="sp-caption">0%</div></div>
          <div><input type="range" min="0" max="100" value="25"><div class="sp-caption">25%</div></div>
          <div><input type="range" min="0" max="100" value="50"><div class="sp-caption">50%</div></div>
          <div><input type="range" min="0" max="100" value="75"><div class="sp-caption">75%</div></div>
          <div><input type="range" min="0" max="100" value="100"><div class="sp-caption">100%</div></div>
        </div>`,
      },
      {
        id: 'range-step-and-negative-domain',
        propDim: 'props',
        title: '02 · Negative Domain (-50..+50) & Coarse Discrete Step Quantization (step="25")',
        titleZh: '02 · 正负对称区间 (min="-50" max="50") 与离散步长吸附 (step="25")',
        description:
          'Tests zero-centered balance slider (value="0" -> 50% center) and quantized step snapping.',
        descriptionZh:
          '验证以 0 为中心点的左右声道平衡滑块（min=-50, max=50, value=0 居正中）与大步长离散刻度。',
        attrs: ['min="-50" max="50" value="0"', 'step="25"', 'min="0.5" max="2.5" step="0.25"'],
        height: 126,
        css: `input[type="range"] { width:100%; }`,
        bodyHtml: `<div class="sp-grid-3">
          <div class="sp-card"><input type="range" min="-50" max="50" value="0"><div class="sp-caption">-50..+50 (val=0)</div></div>
          <div class="sp-card"><input type="range" min="0" max="100" step="25" value="75"><div class="sp-caption">step="25" (75)</div></div>
          <div class="sp-card"><input type="range" min="50" max="200" step="10" value="120"><div class="sp-caption">FOV 50..200 (120)</div></div>
        </div>`,
      },
      {
        id: 'range-disabled-states',
        propDim: 'states',
        title: '03 · Active Enabled Slider vs disabled Locked Slider State',
        titleZh: '03 · 正常可调滑块 vs disabled 锁定置灰状态对比',
        description: 'Compares active track/thumb contrast against disabled slider rendering.',
        descriptionZh:
          '对比正常启用滑块与添加 disabled 属性（以及 CSS :disabled 降透明度）后的锁定视觉效果。',
        attrs: ['enabled', 'disabled', 'input:disabled'],
        height: 118,
        css: `input[type="range"] { width:100%; } input:disabled { opacity:0.38; }`,
        bodyHtml: `<div class="sp-grid-2">
          <div class="sp-card"><input type="range" min="0" max="100" value="68"><div class="sp-caption">Active Slider (68%)</div></div>
          <div class="sp-card"><input type="range" min="0" max="100" value="68" disabled><div class="sp-caption">Disabled Slider (Locked)</div></div>
        </div>`,
      },
      {
        id: 'range-sizing-widths',
        propDim: 'size-box',
        title: '04 · Width & Container Geometry (72px Mini · 160px Medium · flex: 1 Full Stretch)',
        titleZh: '04 · 滑块宽度与弹性伸缩盒模型 (72px 迷你 · 160px 中号 · flex:1 撑满剩余空间)',
        description: 'Tests explicit narrow widths vs flex-grow: 1 adaptive track expansion.',
        descriptionZh:
          '验证固定 72px 窄轨道与在 Flex 行内使用 flex: 1 自动占满可用宽度的布局精度。',
        attrs: ['width: 72px', 'width: 160px', 'flex: 1'],
        height: 122,
        bodyHtml: `<div class="sp-card" style="display:flex;flex-direction:column;gap:8px;">
          <div class="sp-row"><span class="sp-caption" style="width:68px;">72px Mini</span><input type="range" value="40" style="width:72px;"></div>
          <div class="sp-row"><span class="sp-caption" style="width:68px;">flex: 1</span><input type="range" value="82" style="flex:1;"></div>
        </div>`,
      },
      {
        id: 'range-accent-colors',
        propDim: 'color-surface',
        title:
          '05 · Multi-Palette accent-color Track & Thumb Theming (Cyan · Emerald · Violet · Gold)',
        titleZh: '05 · CSS accent-color 四色主题定制 (冰蓝 · 翠绿 · 霓虹紫 · 琥珀金)',
        description:
          'Applies 4 distinct CSS accent-color values to customize filled track and thumb color.',
        descriptionZh:
          '同屏对比四种 CSS accent-color 主题色在 <input type="range"> 已填充轨道与滑块球上的着色表现。',
        attrs: ['accent-color: #38bdf8', '#22c55e', '#a855f7', '#facc15'],
        height: 128,
        css: `input[type="range"] { width:100%; }`,
        bodyHtml: `<div class="sp-grid-4">
          <div class="sp-card"><input type="range" value="72" style="accent-color:#38bdf8;"><div class="sp-caption">#38bdf8 Cyan</div></div>
          <div class="sp-card"><input type="range" value="72" style="accent-color:#22c55e;"><div class="sp-caption">#22c55e Green</div></div>
          <div class="sp-card"><input type="range" value="72" style="accent-color:#a855f7;"><div class="sp-caption">#a855f7 Violet</div></div>
          <div class="sp-card"><input type="range" value="72" style="accent-color:#facc15;"><div class="sp-caption">#facc15 Gold</div></div>
        </div>`,
      },
      {
        id: 'range-audio-mixer-hud',
        propDim: 'composition',
        title: '06 · Practical 3-Channel Game Audio Mixer (Label + Slider + Monospace dB Readout)',
        titleZh: '06 · 实战游戏三路音频混音面板 (Antonio 通道名 + 滑块 + OCR 等宽百分比读数)',
        description:
          'Aligns multi-font labels, colored range sliders, and tabular percentage badges in a 3-column grid.',
        descriptionZh:
          '使用 CSS Grid 精确对齐通道标题、彩色滑块与等宽数值读数，检验实战设置页排版。',
        attrs: ['grid-template-columns: 76px 1fr 48px', 'multi-font HUD'],
        height: 138,
        css: `.mix { display:grid; grid-template-columns:76px 1fr 48px; align-items:center; gap:6px 10px; }
              .mname { font-family:'Antonio',sans-serif; font-size:14px; font-weight:700; letter-spacing:0.6px; }
              .mval { font-family:'DejaVu Sans Mono',monospace; font-size:11px; text-align:right; color:#7dd3fc; }`,
        bodyHtml: `<div class="sp-card mix">
          <span class="mname">MASTER</span><input type="range" value="90" style="width:100%;accent-color:#38bdf8;"><span class="mval">90%</span>
          <span class="mname">COMBAT SFX</span><input type="range" value="75" style="width:100%;accent-color:#22c55e;"><span class="mval">75%</span>
          <span class="mname">VOICE COMMS</span><input type="range" value="60" style="width:100%;accent-color:#a855f7;"><span class="mval">60%</span>
        </div>`,
      },
    ],
  },
  {
    id: 'input-type-checkbox',
    dimension: 'html',
    badge: '<input type="checkbox">',
    title:
      'Checkbox Control (<input type="checkbox">) — Checked, Indeterminate, Sizes, Accents & Cards',
    titleZh:
      '<input type="checkbox"> 复选框 — 勾选/未勾/半选 (indeterminate)、尺寸缩放、主题色与卡片开关',
    subtitle:
      '6 blocks covering unchecked/checked/indeterminate, disabled permutations, 14px–24px sizing, accent-color palettes, :checked sibling styling, and multi-font option rows.',
    subtitleZh:
      '6 组逐项对比：完整覆盖未勾选、已勾选、JS indeterminate 半选横杠态、禁用组合、14px–24px 尺寸阶梯、accent-color 四色、:has(:checked) 高亮卡片及多字体标签对齐。',
    section: 'html-input-types',
    tags: ['input', 'label'],
    inputTypes: ['checkbox'],
    defaultDisplay: 'inline-block',
    attributes: [
      'type="checkbox"',
      'checked',
      'indeterminate',
      'disabled',
      'accent-color',
      ':checked',
    ],
    specimens: [
      {
        id: 'chk-tri-state',
        propDim: 'props',
        title: '01 · Tri-State Checkboxes — Unchecked · checked Attribute · JS indeterminate Dash',
        titleZh: '01 · 三态复选框完整对比 (未勾选 · checked 对勾态 · indeterminate 半选横杠态)',
        description:
          'Tests all 3 visual states of a native checkbox including el.indeterminate = true.',
        descriptionZh:
          '同屏对比复选框全部三种原生视觉形态：空框、对勾勾选以及父级部分选中常用的 indeterminate 横杠态！',
        attrs: ['unchecked', 'checked', 'el.indeterminate = true'],
        height: 118,
        css: `.cl { display:inline-flex; align-items:center; gap:7px; padding:7px 11px; background:#131b2e; border:1px solid #2b3b59; border-radius:8px; font-weight:600; }`,
        bodyHtml: `<div class="sp-row">
          <label class="cl"><input type="checkbox"> Unchecked</label>
          <label class="cl"><input type="checkbox" checked> Checked</label>
          <label class="cl"><input id="chk-indet" type="checkbox"> Indeterminate</label>
        </div>`,
        setup(doc) {
          const el = doc.getElementById('chk-indet') as HTMLInputElement | null;
          if (el) el.indeterminate = true;
        },
      },
      {
        id: 'chk-disabled-matrix',
        propDim: 'states',
        title: '02 · 2×2 Enabled/Disabled × Checked/Unchecked State Permutation Matrix',
        titleZh: '02 · 2×2 状态正交矩阵 (启用未选 · 启用已选 · 禁用未选 · 禁用已选)',
        description: 'Verifies checkmark contrast when disabled is combined with checked.',
        descriptionZh:
          '正交枚举启用/禁用与选中/未选的全部四种组合，重点检查 disabled + checked 时的对勾可见度。',
        attrs: ['disabled', 'checked + disabled', ':checked'],
        height: 120,
        css: `.cl { display:flex; align-items:center; gap:6px; padding:6px 8px; background:#131b2e; border:1px solid #26334d; border-radius:6px; font-size:11px; }`,
        bodyHtml: `<div class="sp-grid-4">
          <label class="cl"><input type="checkbox"> Enabled Off</label>
          <label class="cl"><input type="checkbox" checked> Enabled On</label>
          <label class="cl" style="opacity:0.65;"><input type="checkbox" disabled> Disabled Off</label>
          <label class="cl" style="opacity:0.65;"><input type="checkbox" checked disabled> Disabled On</label>
        </div>`,
      },
      {
        id: 'chk-size-ladder',
        propDim: 'size-box',
        title: '03 · Explicit Box Sizing Scale (13px Small · 17px Default · 22px Large · 28px XL)',
        titleZh: '03 · 显式宽高缩放阶梯 (13px 小号 · 17px 标准 · 22px 大号 · 28px 触控特大号)',
        description:
          'Scales width and height directly on <input type="checkbox"> to verify vector checkmark scaling.',
        descriptionZh:
          '直接修改 <input type="checkbox"> 的 CSS width/height，测试内部对勾矢量图形是否清晰等比放大。',
        attrs: ['width/height: 13px | 17px | 22px | 28px'],
        height: 120,
        bodyHtml: `<div class="sp-card sp-row" style="gap:20px;">
          <label style="display:inline-flex;align-items:center;gap:6px;"><input type="checkbox" checked style="width:13px;height:13px;"> 13px</label>
          <label style="display:inline-flex;align-items:center;gap:6px;"><input type="checkbox" checked style="width:17px;height:17px;"> 17px</label>
          <label style="display:inline-flex;align-items:center;gap:6px;"><input type="checkbox" checked style="width:22px;height:22px;"> 22px</label>
          <label style="display:inline-flex;align-items:center;gap:6px;"><input type="checkbox" checked style="width:28px;height:28px;"> 28px XL</label>
        </div>`,
      },
      {
        id: 'chk-accent-themes',
        propDim: 'color-surface',
        title: '04 · Semantic accent-color Swatches & :has(input:checked) Highlighted Cards',
        titleZh: '04 · 多色 accent-color 定制与 :has(:checked) 选中卡片联动高亮',
        description:
          'Combines custom accent-color checkboxes with CSS :has(input:checked) border/surface promotion.',
        descriptionZh: '配合 CSS :has(input:checked) 实现勾选后整张选项卡片自动亮起彩色发光边框。',
        attrs: ['accent-color', 'label:has(input:checked)'],
        height: 124,
        css: `.ck { display:flex; align-items:center; gap:7px; padding:8px 10px; border-radius:8px; border:1.5px solid #28354f; background:#131b2e; font-weight:700; font-size:11px; }
              .ck:has(input:checked) { border-color:#38bdf8; background:#172554; }`,
        bodyHtml: `<div class="sp-grid-4">
          <label class="ck"><input type="checkbox" checked style="accent-color:#38bdf8;"> HDR10</label>
          <label class="ck"><input type="checkbox" checked style="accent-color:#22c55e;"> V-Sync</label>
          <label class="ck"><input type="checkbox" style="accent-color:#a855f7;"> Motion Blur</label>
          <label class="ck"><input type="checkbox" checked style="accent-color:#f43f5e;"> Telemetry</label>
        </div>`,
      },
      {
        id: 'chk-fonts-multiline',
        propDim: 'typography',
        title: '05 · Multi-Font Label Pairing & Top-Aligned Multi-Line Legal/Mod Consent',
        titleZh: '05 · 四套字体标签混排与多行说明文本顶对齐 (align-items: flex-start)',
        description:
          'Tests baseline/top alignment when checkboxes pair with Antonio headings and multi-line descriptions.',
        descriptionZh:
          '对比单行多字体对齐，以及右侧配有多行小字副标题时复选框与首行文字的顶部对齐（margin-top 微调）。',
        attrs: ['align-items: flex-start', 'Antonio + Sans + Mono'],
        height: 128,
        bodyHtml: `<div class="sp-grid-2">
          <label class="sp-card" style="display:flex;align-items:flex-start;gap:8px;">
            <input type="checkbox" checked style="margin-top:3px;accent-color:#38bdf8;">
            <div><div style="font-family:'Antonio',sans-serif;font-size:15px;font-weight:700;">RAY-TRACED SHADOWS</div><div class="sp-caption">Requires 8GB VRAM · DX12 / Vulkan</div></div>
          </label>
          <label class="sp-card" style="display:flex;align-items:flex-start;gap:8px;">
            <input type="checkbox" checked style="margin-top:3px;accent-color:#22c55e;">
            <div><div style="font-family:'DejaVu Sans Mono',monospace;font-size:11px;color:#86efac;">ENABLE_ASYNC_COMPUTE</div><div class="sp-caption">Parallel command queue dispatch</div></div>
          </label>
        </div>`,
      },
      {
        id: 'chk-nested-filter-tree',
        propDim: 'composition',
        title: '06 · Practical Indeterminate Parent + Indented Child Filter Tree',
        titleZh: '06 · 实战树形筛选器 (半选父节点 + 缩进子节点勾选层级)',
        description:
          'Renders a realistic inventory filter tree with an indeterminate parent group and mixed child checkboxes.',
        descriptionZh: '还原游戏背包与商城筛选器常见的“父级半选横杠 + 子级缩进部分勾选”层级列表。',
        attrs: ['indeterminate tree', 'padding-left: 20px'],
        height: 132,
        bodyHtml: `<div class="sp-card" style="display:flex;flex-direction:column;gap:5px;">
          <label style="display:flex;align-items:center;gap:6px;font-weight:700;color:#7dd3fc;"><input id="tree-parent" type="checkbox"> Weapon Attachments (2 / 3)</label>
          <div style="display:flex;gap:16px;padding-left:20px;font-size:11px;">
            <label style="display:inline-flex;align-items:center;gap:5px;"><input type="checkbox" checked> Optics</label>
            <label style="display:inline-flex;align-items:center;gap:5px;"><input type="checkbox" checked> Barrel</label>
            <label style="display:inline-flex;align-items:center;gap:5px;"><input type="checkbox"> Underbarrel</label>
          </div>
        </div>`,
        setup(doc) {
          const el = doc.getElementById('tree-parent') as HTMLInputElement | null;
          if (el) el.indeterminate = true;
        },
      },
    ],
  },
  {
    id: 'input-type-radio',
    dimension: 'html',
    badge: '<input type="radio">',
    title:
      'Radio Group Control (<input type="radio">) — Mutual Exclusion, States, Sizes & Tier Cards',
    titleZh: '<input type="radio"> 单选按钮 — 同名互斥组、状态矩阵、尺寸圆点、主题色与档位选择卡',
    subtitle:
      '6 blocks testing name-scoped mutual exclusion, enabled/disabled dot states, 14px–26px scaling, accent-color rings, 4-font labels, and matchmaking mode cards.',
    subtitleZh:
      '6 组逐项对比：检验同 name 互斥单选组、启用/禁用圆点态、14px–26px 尺寸缩放、accent-color 四色圆环、四字体混排及竞技匹配模式选择卡。',
    section: 'html-input-types',
    tags: ['input', 'label'],
    inputTypes: ['radio'],
    defaultDisplay: 'inline-block',
    attributes: [
      'type="radio"',
      'name',
      'value',
      'checked',
      'disabled',
      'accent-color',
      ':checked',
    ],
    specimens: [
      {
        id: 'radio-mutual-exclusion-groups',
        propDim: 'props',
        title: '01 · Independent name="..." Radio Groups (Group A vs Group B Active Dot)',
        titleZh: '01 · 独立 name 分组互斥单选 (画质档位组 name="q" vs 帧率组 name="fps")',
        description:
          'Verifies two independent radio groups each maintaining their own single checked option.',
        descriptionZh:
          '在同一视图内声明两组不同 name 的单选按钮组，验证各自仅亮起一枚实心圆点且互不干扰。',
        attrs: ['name="quality"', 'name="fps_cap"', 'checked'],
        height: 122,
        css: `.rg { display:flex; gap:10px; align-items:center; }`,
        bodyHtml: `<div class="sp-grid-2">
          <div class="sp-card rg">
            <label><input type="radio" name="rg-q" value="med"> Med</label>
            <label><input type="radio" name="rg-q" value="high" checked> High</label>
            <label><input type="radio" name="rg-q" value="ultra"> Ultra</label>
          </div>
          <div class="sp-card rg">
            <label><input type="radio" name="rg-f" value="60"> 60Hz</label>
            <label><input type="radio" name="rg-f" value="120"> 120Hz</label>
            <label><input type="radio" name="rg-f" value="240" checked> 240Hz</label>
          </div>
        </div>`,
      },
      {
        id: 'radio-states-matrix',
        propDim: 'states',
        title: '02 · 2×2 State Matrix (Unselected · Checked · Disabled Empty · Disabled Checked)',
        titleZh: '02 · 2×2 单选状态矩阵 (启用未选 · 启用选中 · 禁用空心 · 禁用选中圆点)',
        description: 'Tests inner radio disc rendering across enabled and disabled states.',
        descriptionZh: '对比正常激活蓝点与 disabled + checked 禁用态下内部实心圆点的灰度对比度。',
        attrs: ['checked', 'disabled', 'checked + disabled'],
        height: 120,
        css: `.rl { display:flex; align-items:center; gap:6px; padding:6px 8px; background:#131b2e; border:1px solid #26334d; border-radius:6px; font-size:11px; }`,
        bodyHtml: `<div class="sp-grid-4">
          <label class="rl"><input type="radio" name="rs-1"> Unselected</label>
          <label class="rl"><input type="radio" name="rs-1" checked> Selected</label>
          <label class="rl" style="opacity:0.65;"><input type="radio" name="rs-2" disabled> Dis. Off</label>
          <label class="rl" style="opacity:0.65;"><input type="radio" name="rs-2" checked disabled> Dis. On</label>
        </div>`,
      },
      {
        id: 'radio-size-scale',
        propDim: 'size-box',
        title: '03 · Circular Geometry Scaling (13px · 17px · 22px · 26px Radio Rings)',
        titleZh: '03 · 单选圆环几何缩放精度 (13px · 17px · 22px · 26px 同心圆抗锯齿)',
        description: 'Verifies concentric outer ring and inner dot centering at 4 explicit sizes.',
        descriptionZh:
          '重点检验放大至 26px 时，单选框外圆环与内实心圆点是否保持严格同心且边缘无锯齿偏移。',
        attrs: ['width/height: 13px | 17px | 22px | 26px'],
        height: 120,
        bodyHtml: `<div class="sp-card sp-row" style="gap:20px;">
          <label style="display:inline-flex;align-items:center;gap:6px;"><input type="radio" name="sz-a" checked style="width:13px;height:13px;"> 13px</label>
          <label style="display:inline-flex;align-items:center;gap:6px;"><input type="radio" name="sz-b" checked style="width:17px;height:17px;"> 17px</label>
          <label style="display:inline-flex;align-items:center;gap:6px;"><input type="radio" name="sz-c" checked style="width:22px;height:22px;"> 22px</label>
          <label style="display:inline-flex;align-items:center;gap:6px;"><input type="radio" name="sz-d" checked style="width:26px;height:26px;"> 26px</label>
        </div>`,
      },
      {
        id: 'radio-accent-colors',
        propDim: 'color-surface',
        title: '04 · Multi-Color accent-color Rings (Cyan · Emerald · Violet · Amber)',
        titleZh: '04 · 四色 accent-color 圆环主题定制 (冰蓝 · 翠绿 · 紫罗兰 · 琥珀金)',
        description: 'Applies distinct accent-color tokens across 4 checked radio controls.',
        descriptionZh: '验证 CSS accent-color 对单选按钮外环与中心圆点的同步染色能力。',
        attrs: ['accent-color: #38bdf8 | #22c55e | #a855f7 | #facc15'],
        height: 118,
        bodyHtml: `<div class="sp-grid-4">
          <label class="sp-card"><input type="radio" name="ac-1" checked style="accent-color:#38bdf8;"> Cyan</label>
          <label class="sp-card"><input type="radio" name="ac-2" checked style="accent-color:#22c55e;"> Green</label>
          <label class="sp-card"><input type="radio" name="ac-3" checked style="accent-color:#a855f7;"> Violet</label>
          <label class="sp-card"><input type="radio" name="ac-4" checked style="accent-color:#facc15;"> Gold</label>
        </div>`,
      },
      {
        id: 'radio-fonts-pairing',
        propDim: 'typography',
        title: '05 · 4 Font Families Paired with Inline Radio Controls',
        titleZh: '05 · 四套字体与单选按钮同行混排基线对齐 (Sans · Mono · Antonio · OCR-A)',
        description:
          'Compares vertical centering of radio circles next to 4 distinct font metrics.',
        descriptionZh: '对比单选圆点与四种不同字高/字宽的真实 TTF 字体并排时的垂直对齐表现。',
        attrs: ['4 font families + radio'],
        height: 122,
        bodyHtml: `<div class="sp-grid-4">
          <label class="sp-card" style="font-family:'DejaVu Sans',sans-serif;font-weight:700;"><input type="radio" name="rf-1" checked> Sans</label>
          <label class="sp-card" style="font-family:'DejaVu Sans Mono',monospace;font-size:11px;color:#7dd3fc;"><input type="radio" name="rf-2" checked> MONO</label>
          <label class="sp-card" style="font-family:'Antonio',sans-serif;font-size:16px;font-weight:700;color:#fde047;"><input type="radio" name="rf-3" checked> ANTONIO</label>
          <label class="sp-card" style="font-family:'DejaVu Sans Mono',monospace;font-size:11px;color:#86efac;"><input type="radio" name="rf-4" checked> OCR_A</label>
        </div>`,
      },
      {
        id: 'radio-matchmaking-cards',
        propDim: 'composition',
        title: '06 · Practical Matchmaking Tier Selection Cards (:has(input:checked) Glow Card)',
        titleZh: '06 · 实战游戏匹配模式选择卡 (配合 :has(:checked) 高亮激活整卡)',
        description:
          'Builds rich 3-column game queue selection cards driven by native radio inputs.',
        descriptionZh:
          '还原游戏大厅经典的休闲/排位/锦标赛三选一卡片，利用 :has(input:checked) 自动点亮当前选中队列。',
        attrs: ['label:has(input:checked)', 'card radio selector'],
        height: 134,
        css: `.mcard { display:block; padding:8px 10px; border-radius:9px; border:1.5px solid #28354f; background:#131b2e; }
              .mcard:has(input:checked) { border-color:#38bdf8; background:#172554; box-shadow:0 0 12px rgba(56,189,248,0.22); }`,
        bodyHtml: `<div class="sp-grid-3">
          <label class="mcard"><div style="font-weight:700;"><input type="radio" name="qmode"> Casual</div><div class="sp-caption">Quick drop-in</div></label>
          <label class="mcard"><div style="font-weight:700;color:#7dd3fc;"><input type="radio" name="qmode" checked style="accent-color:#38bdf8;"> Ranked 5v5</div><div class="sp-caption">ELO + Season Rewards</div></label>
          <label class="mcard"><div style="font-weight:700;"><input type="radio" name="qmode"> Custom</div><div class="sp-caption">Private lobby</div></label>
        </div>`,
      },
    ],
  },
  makeActionInputPage('button', '普通动作输入按钮', 'Push Button', 'Ping Beacon', '#38bdf8'),
  makeActionInputPage('submit', '表单提交输入按钮', 'Form Submit', 'Apply Settings', '#22c55e'),
  makeActionInputPage('reset', '表单重置输入按钮', 'Form Reset', 'Restore Defaults', '#f59e0b'),
  {
    id: 'input-type-hidden',
    dimension: 'html',
    badge: '<input type="hidden">',
    title:
      'Hidden Payload Input (<input type="hidden">) — Zero Box Proof, Flex/Grid Gap Immunity & CSS Selectors',
    titleZh:
      '<input type="hidden"> 隐藏域控件 — 零几何盒模型证明、Flex/Grid 零间距干扰与兄弟选择器测试',
    subtitle:
      '6 blocks rigorously verifying that <input type="hidden"> generates zero layout box, adds zero gap in Flex/Grid, resists CSS display overrides or exposes them, and participates in DOM sibling selectors.',
    subtitleZh:
      '6 组严苛验证：证明 <input type="hidden"> 绝不产生可见盒尺寸、在 Flex/Grid gap 中零间距干扰、不破坏 :first-child/:nth-of-type 预期且可通过属性选择器驱动相邻 UI。',
    section: 'html-input-types',
    tags: ['input'],
    inputTypes: ['hidden'],
    defaultDisplay: 'none',
    attributes: ['type="hidden"', 'name', 'value', 'display: none', 'input[type="hidden"] + *'],
    specimens: [
      {
        id: 'hidden-zero-box-inline',
        propDim: 'props',
        title:
          '01 · Inline Text Continuity — Hidden Inputs Between Adjacent Words Produce Zero Gap',
        titleZh: '01 · 行内零宽度证明 — 紧贴字符之间插入多个 type="hidden" 绝不产生任何像素缝隙',
        description:
          'Inserts 3 hidden inputs directly inside "FORGE" + "AX" to verify seamless kerning.',
        descriptionZh:
          '在紧邻的两个彩色行内色块与文字之间插入 3 个隐藏域，验证左右两侧零像素偏移无缝贴合。',
        attrs: ['type="hidden"', 'name', 'value'],
        height: 114,
        bodyHtml: `<div class="sp-card" style="font-size:15px;font-weight:700;">
          <span style="background:#2563eb;padding:4px 8px;border-radius:6px 0 0 6px;">FORGE</span><input type="hidden" name="h1" value="1"><input type="hidden" name="h2" value="2"><span style="background:#059669;padding:4px 8px;border-radius:0 6px 6px 0;">ENGINE</span>
          <span class="sp-caption" style="margin-left:10px;">Zero seam between spans</span>
        </div>`,
      },
      {
        id: 'hidden-flex-gap-immunity',
        propDim: 'size-box',
        title: '02 · Flex Container with gap: 20px — Hidden Inputs Must Not Double the Gap',
        titleZh: '02 · Flex 布局 gap: 20px 零干扰证明 — 穿插隐藏域绝不产生双倍 40px 空白间距',
        description:
          'Compares a reference 2-item flex row against an identical row containing 2 interleaved hidden inputs.',
        descriptionZh:
          '上下两行均设 gap: 20px，下行中间穿插 2 个 type="hidden"，验证上下两行的第二枚色块右边缘 100% 垂直对齐！',
        attrs: ['display: flex; gap: 20px', 'zero flex item generation'],
        height: 132,
        css: `.frow { display:flex; gap:20px; background:#131b2e; padding:7px 10px; border-radius:7px; border:1px solid #28354f; }
              .chip { width:110px; padding:4px 0; text-align:center; background:#1d4ed8; border-radius:5px; font-weight:700; font-size:11px; }`,
        bodyHtml: `<div style="display:flex;flex-direction:column;gap:6px;">
          <div class="frow"><span class="chip">Ref A</span><span class="chip">Ref B (20px)</span></div>
          <div class="frow"><span class="chip">With Hidden</span><input type="hidden" value="x"><input type="hidden" value="y"><span class="chip" style="background:#059669;">Aligned B!</span></div>
        </div>`,
      },
      {
        id: 'hidden-grid-cell-immunity',
        propDim: 'size-box',
        title: '03 · CSS Grid Auto-Placement Immunity — Hidden Inputs Do Not Consume Grid Cells',
        titleZh: '03 · CSS Grid 网格自动排布免疫 — 隐藏域绝不占用 3 列网格中的任何单元格槽位',
        description:
          'Places hidden inputs between 3 visible cards inside grid-template-columns: repeat(3, 1fr).',
        descriptionZh:
          '在 3 列网格的可见卡片之间穿插隐藏域，验证 3 张卡片依然排在同一行而非被挤到下一行。',
        attrs: ['grid-template-columns: repeat(3, 1fr)'],
        height: 118,
        bodyHtml: `<div style="display:grid;grid-template-columns:repeat(3,1fr);gap:8px;">
          <div class="sp-card">Cell 01</div>
          <input type="hidden" name="slot_meta" value="a">
          <div class="sp-card">Cell 02</div>
          <input type="hidden" name="slot_crc" value="b">
          <div class="sp-card">Cell 03</div>
        </div>`,
      },
      {
        id: 'hidden-attribute-selector-sibling',
        propDim: 'states',
        title: '04 · State-Driven Sibling Styling via input[type="hidden"][value="vip"] + .badge',
        titleZh: '04 · 隐藏域值驱动相邻节点样式 (input[type="hidden"][value="mythic"] + .card)',
        description:
          'Uses hidden payload value selectors to theme adjacent visible HUD badges purely in CSS.',
        descriptionZh:
          '高级无 JS 技巧：通过匹配隐藏域的 [value="mythic"] + 相邻兄弟选择器，自动切换后续可见徽章的稀有度配色！',
        attrs: ['input[type="hidden"][value="..."] + .tag'],
        height: 120,
        css: `.rtag { padding:8px 12px; border-radius:8px; border:1.5px solid #475569; background:#131b2e; font-weight:700; }
              input[type="hidden"][value="common"] + .rtag { border-color:#94a3b8; color:#cbd5e1; }
              input[type="hidden"][value="epic"] + .rtag { border-color:#a855f7; background:#2e1065; color:#e9d5ff; }
              input[type="hidden"][value="mythic"] + .rtag { border-color:#facc15; background:#422006; color:#fef08a; }`,
        bodyHtml: `<div class="sp-grid-3">
          <div><input type="hidden" value="common"><div class="rtag">Common Tier</div></div>
          <div><input type="hidden" value="epic"><div class="rtag">Epic Tier</div></div>
          <div><input type="hidden" value="mythic"><div class="rtag">Mythic Tier</div></div>
        </div>`,
      },
      {
        id: 'hidden-has-parent-state',
        propDim: 'color-surface',
        title:
          '05 · Parent Container Theme Switching via :has(input[type="hidden"][value="alert"])',
        titleZh: '05 · 父容器反向状态着色 (:has(input[type="hidden"][value="danger"]))',
        description: 'Themes an entire card via :has() inspecting an embedded hidden state input.',
        descriptionZh:
          '利用现代 CSS :has() 检测卡片内部隐藏域状态值，自动切换整张面板的正常态与红色警报态。',
        attrs: ['.panel:has(input[type="hidden"][value="alert"])'],
        height: 118,
        css: `.pcard { padding:10px 12px; border-radius:8px; border:1.5px solid #22c55e; background:#052e16; color:#86efac; font-weight:700; }
              .pcard:has(input[type="hidden"][value="alert"]) { border-color:#f43f5e; background:#2a0a12; color:#fda4af; }`,
        bodyHtml: `<div class="sp-grid-2">
          <div class="pcard"><input type="hidden" value="ok">Reactor Status: Nominal</div>
          <div class="pcard"><input type="hidden" value="alert">Reactor Status: Core Overheat!</div>
        </div>`,
      },
      {
        id: 'hidden-css-display-override-probe',
        propDim: 'composition',
        title: '06 · UA !important Probe — Attempting display: block; width: 80px on type="hidden"',
        titleZh:
          '06 · 引擎 UA 样式表优先级探针 — 强制写 style="display:block" 时隐藏域是否仍保持隐藏',
        description:
          'Probes whether UA stylesheet enforces input[type="hidden"] { display: none !important }.',
        descriptionZh:
          '边界探针：故意对 type="hidden" 施加 display:block 与红框背景，检验浏览器与 Blitz 的 UA !important 隐藏保护规则！',
        attrs: ['UA display: none !important probe'],
        height: 118,
        bodyHtml: `<div class="sp-card sp-row">
          <span class="sp-pill">Before Probe</span>
          <input type="hidden" value="SHOULD_STAY_HIDDEN" style="display:block;width:120px;height:30px;background:#e11d48;border:2px solid #fff;">
          <span class="sp-pill">After Probe (No red box should appear)</span>
        </div>`,
      },
    ],
  },
];
