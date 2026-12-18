import { UI_AUTHORING_PROFILE } from '@forgeax/engine-ui/authoring';
import type { BenchCase } from '../harness/types.ts';
import { type SupportStatus, type WptFeatureFlag, wrapSpecimenHtml } from './atlas-types.ts';
import { ENGINE_CAPABILITY_AUDIT } from './engine-capability-audit.generated.ts';

export type MatrixCategory =
  | 'html-tag'
  | 'form-input'
  | 'css-layout'
  | 'css-visual'
  | 'css-rule'
  | 'css-interaction';

export type LimitationCause =
  | 'native'
  | 'engine-unimplemented'
  | 'host-adapter-missing'
  | 'authoring-policy'
  | 'profile-gap';

export interface CompatibilityProbe {
  readonly width?: number;
  readonly height: number;
  readonly css: string;
  readonly bodyHtml: string;
  readonly setup?: (doc: Document) => void;
}

export interface CompatibilityItem {
  readonly id: string;
  readonly name: string;
  readonly category: MatrixCategory;
  readonly status: SupportStatus;
  readonly cause: LimitationCause;
  readonly wptFlags?: readonly WptFeatureFlag[];
  readonly sourceEvidence?: string;
  readonly summary: string;
  readonly summaryZh: string;
  readonly details?: string;
  readonly detailsZh?: string;
  readonly workaround?: string;
  readonly workaroundZh?: string;
  readonly atlasPageId?: string;
  readonly probe?: CompatibilityProbe;
}

export const WPT_FLAG_LABELS: Readonly<
  Record<WptFeatureFlag, { readonly en: string; readonly zh: string }>
> = {
  subgrid: { en: 'WPT(S) subgrid', zh: 'WPT(S) subgrid 未实现' },
  masonry: { en: 'WPT(M) masonry', zh: 'WPT(M) masonry 瀑布流未实现' },
  'writing-mode': { en: 'WPT(W) writing-mode', zh: 'WPT(W) 竖排书写模式' },
  direction: { en: 'WPT(D) direction', zh: 'WPT(D) RTL 方向' },
  float: { en: 'WPT(F) float', zh: 'WPT(F) 浮动布局' },
  'intrinsic-size': { en: 'WPT(I) intrinsic-size', zh: 'WPT(I) 内在尺寸关键字' },
  calc: { en: 'WPT(C) calc()', zh: 'WPT(C) calc 表达式' },
  sticky: { en: 'position: sticky', zh: 'position: sticky 未实现' },
  contents: { en: 'display: contents', zh: 'display: contents 未实现' },
  'outline-style': { en: 'outline-style variants', zh: 'outline 仅支持实线' },
  'backdrop-filter': { en: 'backdrop-filter', zh: '毛玻璃背景滤镜' },
  'clip-path-adv': { en: 'clip-path round/evenodd', zh: 'clip-path 扩展关键字未实现' },
  'host-picker': { en: 'Native Host Picker', zh: '缺少宿主原生选择器' },
  'authoring-policy': { en: 'Authoring Policy', zh: '准入规范限制' },
};

const CURATED_LIMITATIONS: readonly CompatibilityItem[] = [
  // =========================================================================
  // 1. HTML TAGS & INTERACTIVE ATTRIBUTES (UNSUPPORTED / PARTIAL)
  // =========================================================================
  {
    id: 'html-dialog',
    name: '<dialog> (showModal / ::backdrop)',
    category: 'html-tag',
    status: 'unsupported',
    cause: 'engine-unimplemented',
    summary:
      'HTML5 top-layer modal <dialog>, showModal(), and ::backdrop are not implemented in engine UI.',
    summaryZh: 'HTML5 顶层模态 <dialog>、showModal() 顶层提升及 ::backdrop 遮罩层暂未实现。',
    details:
      'Browser promotes showModal() to the Top Layer above overflow:hidden ancestors; engine renders it as an ordinary box.',
    detailsZh:
      '浏览器调用 showModal() 后会提升至 Top-Layer 并突破父级 overflow: hidden 裁剪；引擎侧当前未实现该机制。',
    workaround:
      'Use a root-level fixed overlay <div style="position:fixed;inset:0"> with backdrop-filter + centered modal card.',
    workaroundZh:
      '使用根节点 position: fixed; inset: 0 遮罩层（可叠加 backdrop-filter 毛玻璃）+ 居中卡片 div。',
    probe: {
      height: 146,
      css: `.dg-page { position:relative; height:122px; overflow:hidden; background:#0f172a; border:1px solid #334155; border-radius:8px; padding:10px 12px; display:flex; align-items:center; justify-content:space-between; }
.dg-bg-txt { font-size:11px; color:#94a3b8; }
.dg-btn { padding:5px 10px; border-radius:6px; border:1px solid #475569; background:#1e293b; color:#edf5ff; font-size:11px; cursor:pointer; }
#demo-dlg { border:1.5px solid #72e5e0; border-radius:10px; background:#142438; color:#edf5ff; padding:10px 14px; width:260px; box-shadow:0 12px 28px rgba(0,0,0,0.55); }
#demo-dlg::backdrop { background:rgba(2,6,23,0.72); }
.dg-hd { font-weight:700; font-size:12px; color:#72e5e0; margin-bottom:4px; }
.dg-body { font-size:11px; color:#cbd5e1; margin-bottom:8px; }
.dg-ft { display:flex; justify-content:flex-end; }`,
      bodyHtml: `<div class="dg-page">
  <span class="dg-bg-txt">底层页面（overflow: hidden 容器）</span>
  <button id="dlg-open-btn" class="dg-btn" type="button">打开 &lt;dialog&gt;</button>
  <dialog id="demo-dlg">
    <div class="dg-hd">原生 &lt;dialog&gt; 顶层模态弹窗</div>
    <div class="dg-body">通过 showModal() 弹出，自带 ::backdrop 遮罩并突破父级 overflow 裁剪。</div>
    <div class="dg-ft"><button id="dlg-close-btn" class="dg-btn" type="button">关闭弹窗</button></div>
  </dialog>
</div>`,
      setup(doc) {
        const dlg = doc.getElementById('demo-dlg') as
          | (HTMLElement & { showModal?: () => void; close?: () => void; open?: boolean })
          | null;
        const openBtn = doc.getElementById('dlg-open-btn');
        const closeBtn = doc.getElementById('dlg-close-btn');
        if (dlg && typeof dlg.showModal === 'function') {
          if (!dlg.open) dlg.showModal();
          openBtn?.addEventListener('click', () => {
            if (!dlg.open) dlg.showModal?.();
          });
          closeBtn?.addEventListener('click', () => dlg.close?.());
        }
      },
    },
  },
  {
    id: 'html-popover',
    name: 'popover / :popover-open',
    category: 'html-tag',
    status: 'unsupported',
    cause: 'engine-unimplemented',
    summary:
      'HTML Popover API (popover="auto/manual", popovertarget, :popover-open) is not implemented.',
    summaryZh: 'HTML 原生 Popover API（popover 属性、popovertarget、:popover-open）暂未实现。',
    workaround: 'Toggle an absolute/fixed positioned overlay element via click/outside-click JS.',
    workaroundZh: '使用绝对定位或 fixed 浮层容器，由业务脚本控制显隐与点击外部关闭。',
  },
  {
    id: 'html-iframe-embed',
    name: '<iframe> / <embed> / <object>',
    category: 'html-tag',
    status: 'unsupported',
    cause: 'authoring-policy',
    summary:
      'Nested browsing contexts (<iframe>) and external plugin elements (<embed>/<object>) are unsupported.',
    summaryZh: '不支持嵌套文档上下文 <iframe> 以及外部插件容器 <embed> / <object>。',
    workaround: 'Compose sub-views via <template> or engine UI component slots (data-ui-slot).',
    workaroundZh: '改用 <template> 或引擎组件插槽（data-ui-slot）组合子视图。',
    probe: {
      height: 108,
      css: `iframe { width:340px; height:74px; border:1px solid #72e5e0; border-radius:6px; background:#142438; }`,
      bodyHtml: `<iframe srcdoc="<body style='margin:0;padding:12px;background:#142438;color:#72e5e0;font:12px sans-serif'>Nested iframe document</body>"></iframe>`,
    },
  },
  {
    id: 'html-meter-datalist',
    name: '<meter> / <datalist>',
    category: 'html-tag',
    status: 'unsupported',
    cause: 'engine-unimplemented',
    summary:
      'Semantic gauge <meter> and native input suggestion popup <datalist> are not implemented.',
    summaryZh: '语义化仪表 <meter> 与原生输入联想弹窗 <datalist> 尚未实现。',
    workaround: 'Use <progress> or flex bar divs for gauges; build a custom dropdown list.',
    workaroundZh: '仪表进度条改用 <progress> 或自定义 div；输入联想用普通下拉列表实现。',
    probe: {
      height: 110,
      css: `.mt-row { display:flex; gap:12px; align-items:center; } meter { width:160px; height:18px; }`,
      bodyHtml: `<div class="mt-row"><meter value="0.72" min="0" max="1" low="0.3" high="0.7" optimum="0.9">72%</meter><span style="color:#94a3b8;font-size:11px">&lt;meter value="0.72"&gt;</span></div>`,
    },
  },
  {
    id: 'html-contenteditable',
    name: 'contenteditable (富文本编辑)',
    category: 'css-interaction',
    status: 'unsupported',
    cause: 'engine-unimplemented',
    summary: 'Rich-text contenteditable DOM editing regions are not implemented.',
    summaryZh: 'DOM 富文本编辑属性 contenteditable 暂未实现。',
    workaround: 'Use native <input> or <textarea> for editable text.',
    workaroundZh: '文本输入请使用原生 <input> 或 <textarea>。',
  },
  {
    id: 'html-dnd-api',
    name: 'HTML5 Drag & Drop (Cross-Window / OS File Drop)',
    category: 'css-interaction',
    status: 'partial',
    cause: 'host-adapter-missing',
    sourceEvidence:
      'packages/ui-blitz/src/drag.ts & packages/ui-blitz/src/input.ts (in-DOM draggable="true", dragstart/drag/dragenter/dragleave/dragover/drop/dragend, UiDataTransfer, setDragImage & default ghost feedback implemented)',
    summary:
      'In-document HTML5 DnD (draggable="true", dragstart/dragover/drop, DataTransfer, setDragImage & translucent drag feedback) is natively supported by @forgeax/engine-ui-blitz; only cross-window / OS desktop file drops are outside the canvas UI DOM.',
    summaryZh:
      '@forgeax/engine-ui-blitz 宿主层已原生支持文档内 HTML5 DnD（draggable="true"、dragstart/dragover/drop 全事件流、DataTransfer、setDragImage 与默认半透明拖影）；仅跨窗口/操作系统桌面文件拖入不在画布 UI DOM 范围内。',
    workaround:
      'Use draggable="true" + dragstart/dragover/drop or Pointer Events for in-UI drag; wire host file-picker/drop hooks for OS files.',
    workaroundZh:
      'UI 内拖拽可直接使用 draggable="true" + dragstart/dragover/drop 或 Pointer Events；外部文件拖入由宿主窗口回调接入。',
    atlasPageId: 'css-html-drag-drop',
  },
  {
    id: 'html-canvas-slot',
    name: '<canvas> (2D / WebGL DOM Context)',
    category: 'html-tag',
    status: 'partial',
    cause: 'authoring-policy',
    summary:
      '<canvas> is admitted only as a host presentation slot; DOM CanvasRenderingContext2D is not provided inside Blitz.',
    summaryZh:
      '<canvas> 仅作为引擎宿主渲染占位槽，Blitz DOM 内部不提供浏览器 CanvasRenderingContext2D 绘图上下文。',
    workaround:
      'Render dynamic 2D/3D graphics via ForgeAX Engine render targets, or use inline <svg> / CSS.',
    workaroundZh: '动态 2D/3D 画面走引擎渲染目标；矢量图标与图表可直接用内联 <svg> 或 CSS。',
    atlasPageId: 'tag-canvas',
  },
  {
    id: 'html-legend-gap',
    name: '<legend> (Profile 漏录)',
    category: 'html-tag',
    status: 'partial',
    cause: 'profile-gap',
    sourceEvidence: 'packages/ui/src/authoring/profile.ts',
    summary:
      '<fieldset> is admitted in UI_AUTHORING_PROFILE, but its companion <legend> was omitted from nativeElements.',
    summaryZh:
      '<fieldset> 已在准入清单中，但配套标题标签 <legend> 漏录于 nativeElements，严格校验会误报。',
    workaround:
      'Add <legend> to UI_AUTHORING_PROFILE.html.nativeElements, or use a styled header div.',
    workaroundZh: '建议在 profile.ts 补录 legend，或暂时用普通标题 div 替代。',
    atlasPageId: 'tag-fieldset',
  },

  // =========================================================================
  // 2. FORM INPUT TYPES
  // =========================================================================
  {
    id: 'input-native-pickers',
    name: '<input type="date / time / datetime-local / month / week / color / file">',
    category: 'form-input',
    status: 'unsupported',
    cause: 'host-adapter-missing',
    wptFlags: ['host-picker'],
    summary:
      'OS-native date, time, color, and file pickers have no host adapter in headless engine UI.',
    summaryZh: '日期、时间、取色器与文件选择器缺少跨端宿主原生弹窗适配器，当前不可用。',
    details:
      'UI_AUTHORING_PROFILE.html.inputTypes only admits 14 text/number/range/checkable/button types.',
    detailsZh:
      '仅支持 14 种文本/数值/滑块/单复选/按钮类型，不含 date / time / color / file 等系统级选择器。',
    workaround:
      'Build custom popover UI with <select> / <input type="number"> / color swatch buttons.',
    workaroundZh: '用 <select>、<input type="number"> 或自定义色板/日历组件替代。',
    probe: {
      height: 116,
      css: `.pk-row { display:flex; gap:10px; align-items:center; flex-wrap:wrap; }`,
      bodyHtml: `<div class="pk-row"><input type="date" value="2026-12-09"><input type="color" value="#72e5e0"><input type="file"></div>`,
    },
  },

  // =========================================================================
  // 3. CSS LAYOUT & SCROLLING
  // =========================================================================
  {
    id: 'css-position-sticky',
    name: 'position: sticky',
    category: 'css-layout',
    status: 'unsupported',
    cause: 'engine-unimplemented',
    wptFlags: ['sticky'],
    sourceEvidence: 'blitz-dom/src/resolved_style.rs (parsed only, not laid out)',
    summary:
      'Parsed by Stylo, but sticky scroll pinning is not implemented in Taffy / scroll layout.',
    summaryZh: 'Stylo 可解析语法，但布局与滚动管线尚未实现吸顶定位（滚动后标题会随内容滚走）。',
    workaround:
      'Split header out of scroll container using flex-direction: column (fixed header + overflow-y: auto body).',
    workaroundZh:
      '用外层 flex 纵向布局把吸顶头拆到滚动容器外（顶部固定 + 下方 overflow-y: auto）。',
    probe: {
      height: 126,
      css: `.stk-box { height:96px; overflow-y:auto; background:#0f172a; border:1px solid #334155; border-radius:8px; }
.stk-hd { position:sticky; top:0; padding:6px 10px; background:#0f766e; color:#fff; font-weight:700; font-size:11px; z-index:2; }
.stk-row { padding:6px 10px; border-bottom:1px solid #1e293b; color:#cbd5e1; font-size:11px; }`,
      bodyHtml: `<div id="stk-scroll" class="stk-box"><div class="stk-hd">Sticky Header (已向下滚动 48px)</div><div class="stk-row">Scroll Row 1</div><div class="stk-row">Scroll Row 2</div><div class="stk-row">Scroll Row 3</div><div class="stk-row">Scroll Row 4</div><div class="stk-row">Scroll Row 5</div></div>`,
      setup(doc) {
        const scroller = doc.getElementById('stk-scroll');
        if (scroller && 'scrollTop' in scroller) {
          (scroller as HTMLElement).scrollTop = 48;
        }
      },
    },
  },
  {
    id: 'css-display-contents',
    name: 'display: contents / ruby',
    category: 'css-layout',
    status: 'unsupported',
    cause: 'engine-unimplemented',
    wptFlags: ['contents'],
    summary: 'display: contents and East-Asian ruby layout values are not implemented.',
    summaryZh: 'display: contents 透传包装层与 ruby 注音布局尚未实现。',
    workaround: 'Flatten wrapper nodes so children participate directly in parent Flex/Grid.',
    workaroundZh: '拍平多余包装层级，直接将子元素作为 Flex/Grid 直接子项。',
    probe: {
      height: 112,
      css: `.cnt-grid { display:grid; grid-template-columns:repeat(3,1fr); gap:8px; }
.cnt-wrap { display:contents; }
.cnt-cell { padding:10px; background:#142438; border:1px solid #72e5e0; border-radius:6px; text-align:center; font-size:11px; }`,
      bodyHtml: `<div class="cnt-grid"><div class="cnt-cell">A</div><div class="cnt-wrap"><div class="cnt-cell">B (in contents)</div><div class="cnt-cell">C (in contents)</div></div></div>`,
    },
  },
  {
    id: 'css-grid-subgrid-masonry',
    name: 'grid: subgrid / masonry',
    category: 'css-layout',
    status: 'unsupported',
    cause: 'engine-unimplemented',
    wptFlags: ['subgrid', 'masonry'],
    sourceEvidence: 'stylo_taffy/src/convert.rs:779 (TODO: Implement subgrid and masonry)',
    summary: 'Subgrid track sharing and masonry/grid-lanes are marked TODO in stylo_taffy.',
    summaryZh: 'CSS Subgrid 父子轨道共享与 Masonry 瀑布流在 stylo_taffy 中仍为 TODO 未实现状态。',
    workaround:
      'Share CSS custom properties (e.g. --col-w) across nested grids, or use multi-column flex stacks.',
    workaroundZh: '用共享 CSS 变量同步内外网格列宽；瀑布流改用多列 Flex 纵向容器分配卡片。',
    atlasPageId: 'wpt-flexbox-grid',
    probe: {
      height: 120,
      css: `.sg-p { display:grid; grid-template-columns:96px 1fr; gap:6px; background:#0f172a; padding:8px; border-radius:8px; }
.sg-c { grid-column:1 / -1; display:grid; grid-template-columns:subgrid; background:#1e293b; padding:5px 6px; border-radius:5px; font-size:11px; }`,
      bodyHtml: `<div class="sg-p"><div class="sg-c"><span style="color:#72e5e0">Key 1</span><span>Track 2 content</span></div><div class="sg-c"><span style="color:#72e5e0">Longer Key</span><span>Should align vertically</span></div></div>`,
    },
  },
  {
    id: 'css-multicol',
    name: 'columns / column-count / column-width (多列分栏)',
    category: 'css-layout',
    status: 'unsupported',
    cause: 'engine-unimplemented',
    summary:
      'CSS Multi-column Layout (column-count, column-width, column-rule) is not implemented.',
    summaryZh: 'CSS 多列报刊分栏布局（column-count / column-width / column-rule）未实现。',
    workaround: 'Use display: grid; grid-template-columns: repeat(N, 1fr) for explicit columns.',
    workaroundZh: '改用 CSS Grid 显式分列（grid-template-columns: repeat(2, 1fr)）。',
    probe: {
      height: 118,
      css: `.mc-box { column-count:2; column-gap:16px; column-rule:1px solid #334155; background:#0f172a; border:1px solid #334155; border-radius:8px; padding:10px 12px; font-size:11px; line-height:1.5; color:#cbd5e1; }`,
      bodyHtml: `<div class="mc-box">Multi-column CSS automatically flows continuous paragraphs across balanced vertical newspaper columns with a divider rule between them.</div>`,
    },
  },
  {
    id: 'css-scroll-snap',
    name: 'scroll-snap-type / scroll-snap-align',
    category: 'css-layout',
    status: 'unsupported',
    cause: 'engine-unimplemented',
    summary:
      'CSS Scroll Snap (scroll-snap-type, scroll-snap-align, scroll-padding) is not implemented.',
    summaryZh: 'CSS 滚动吸附（scroll-snap-type / scroll-snap-align / scroll-padding）未实现。',
    workaround: 'Snap scrollTop/scrollLeft programmatically on scroll-end or wheel/drag release.',
    workaroundZh: '在滚动/拖拽结束事件中通过脚本对 scrollTop / scrollLeft 做吸附动画。',
  },
  {
    id: 'css-overscroll-behavior',
    name: 'overscroll-behavior',
    category: 'css-layout',
    status: 'unsupported',
    cause: 'engine-unimplemented',
    summary: 'overscroll-behavior (contain / none) scroll-chaining control is not implemented.',
    summaryZh: 'overscroll-behavior（阻止滚动穿透与边缘回弹）未在滚动管线中实现。',
    workaround: 'Handle wheel/touch boundaries in JS when nested scrollers must not chain.',
    workaroundZh: '嵌套滚动防穿透时在滚动事件中按边界拦截冒泡。',
  },
  {
    id: 'css-anchor-positioning',
    name: 'anchor-name / position-anchor / anchor()',
    category: 'css-layout',
    status: 'unsupported',
    cause: 'engine-unimplemented',
    summary: 'CSS Anchor Positioning for automatic tooltip/popover placement is not implemented.',
    summaryZh: 'CSS 锚点定位（anchor-name / position-anchor / anchor()）暂未实现。',
    workaround:
      'Compute anchor bounds via getBoundingClientRect() and position the popup manually.',
    workaroundZh: '通过 getBoundingClientRect() 计算目标元素坐标后定位浮层。',
  },
  {
    id: 'css-contain-size',
    name: 'contain: size / inline-size / strict',
    category: 'css-layout',
    status: 'partial',
    cause: 'engine-unimplemented',
    summary:
      'layout/paint containment works, while size / inline-size / strict keywords are unsupported.',
    summaryZh: 'layout / paint 隔离可用，但 size / inline-size / strict 尺寸隔离关键字未实现。',
    workaround: 'Specify explicit width/height on fixed-size containers instead of contain: size.',
    workaroundZh: '对固定尺寸容器直接声明显式 width / height。',
  },
  {
    id: 'css-writing-mode-vertical',
    name: 'writing-mode: vertical-rl / vertical-lr',
    category: 'css-layout',
    status: 'partial',
    cause: 'engine-unimplemented',
    wptFlags: ['writing-mode'],
    summary: 'Horizontal writing modes work; vertical-rl/lr has known WPT layout alignment gaps.',
    summaryZh: '水平排版正常，竖排 writing-mode（vertical-rl / vertical-lr）存在排版缺失。',
    workaround: 'Keep horizontal text flow or rotate short labels with transform: rotate(90deg).',
    workaroundZh: '短竖排标签可用 transform: rotate(90deg) 或逐字纵向排列替代。',
    atlasPageId: 'wpt-sizing-calc',
  },

  // =========================================================================
  // 4. CSS 3D & VISUAL EFFECTS
  // =========================================================================
  {
    id: 'css-3d-transforms',
    name: '3D Transform (perspective / preserve-3d / backface-visibility)',
    category: 'css-visual',
    status: 'unsupported',
    cause: 'engine-unimplemented',
    sourceEvidence:
      'stylo_taffy checks perspective only for stacking context; 2D affine paint only',
    summary:
      '2D transforms (translate/rotate/scale/skew/matrix) work, but true 3D perspective projection, transform-style: preserve-3d, and backface-visibility are unsupported.',
    summaryZh:
      '2D 变换（平移/旋转/缩放/斜切）完整支持，但真 3D 透视投影（perspective / rotateY / preserve-3d / backface-visibility）未在 2D 光栅管线实现。',
    workaround:
      'Simulate card flips with scaleX() + swap content at 0, or render real 3D UI in the engine 3D scene.',
    workaroundZh: '卡牌翻转可用 scaleX(1 -> 0 -> 1) 模拟，真 3D 透视界面交给引擎 3D 渲染管线。',
    probe: {
      height: 124,
      css: `.p3-stage { display:flex; align-items:center; justify-content:center; height:98px; perspective:260px; background:#0f172a; border:1px solid #334155; border-radius:8px; }
.p3-card { width:160px; padding:12px; border-radius:8px; background:linear-gradient(135deg,#0f766e,#1d4ed8); color:#fff; font-weight:700; font-size:11px; text-align:center; transform:rotateY(38deg) rotateX(12deg); }`,
      bodyHtml: `<div class="p3-stage"><div class="p3-card">perspective(260px) rotateY(38deg)</div></div>`,
    },
  },
  {
    id: 'css-border-image',
    name: 'border-image (九宫格边框图)',
    category: 'css-visual',
    status: 'unsupported',
    cause: 'engine-unimplemented',
    summary: 'CSS border-image (9-slice image/gradient borders) is not implemented in blitz-paint.',
    summaryZh: 'CSS border-image（九宫格切图/渐变边框）未在 blitz-paint 中实现。',
    workaround: 'Use layered background-image gradients, box-shadow, or a 3x3 CSS Grid frame.',
    workaroundZh: '用多层渐变背景、box-shadow 或 3x3 CSS Grid 切片容器实现九宫格边框。',
    probe: {
      height: 112,
      css: `.bi-box { padding:12px 18px; border:8px solid transparent; border-image:linear-gradient(135deg,#72e5e0,#3b82f6,#f59e0b) 1; background:#0f172a; color:#edf5ff; font-size:11px; font-weight:600; text-align:center; }`,
      bodyHtml: `<div class="bi-box">border-image: linear-gradient(...) 1</div>`,
    },
  },
  {
    id: 'css-background-blend-mode',
    name: 'background-blend-mode',
    category: 'css-visual',
    status: 'unsupported',
    cause: 'engine-unimplemented',
    summary:
      'Element-level mix-blend-mode works, but per-layer background-blend-mode is not implemented.',
    summaryZh: '元素级 mix-blend-mode 已支持，但多背景图层混合 background-blend-mode 未实现。',
    workaround: 'Split layers into stacked child elements and apply mix-blend-mode instead.',
    workaroundZh: '将多背景拆为叠放子元素并改用 mix-blend-mode 实现混合。',
    probe: {
      height: 112,
      css: `.bbm-box { height:84px; border-radius:8px; display:flex; align-items:center; justify-content:center; color:#fff; font-weight:700; font-size:11px; background-image:linear-gradient(90deg,#ef4444,#3b82f6),linear-gradient(0deg,#10b981,#f59e0b); background-blend-mode:multiply; }`,
      bodyHtml: `<div class="bbm-box">background-blend-mode: multiply</div>`,
    },
  },
  {
    id: 'css-counters',
    name: 'counter-reset / counter-increment / counter()',
    category: 'css-visual',
    status: 'unsupported',
    cause: 'engine-unimplemented',
    summary: 'CSS Counters for auto-numbered ::before/::after labels are not implemented.',
    summaryZh: 'CSS 计数器（counter-reset / counter-increment / counter() 自动编号）未实现。',
    workaround: 'Use native <ol> lists or render explicit index numbers from data/JS.',
    workaroundZh: '使用原生 <ol> 有序列表，或由业务模板直接输出序号。',
    probe: {
      height: 110,
      css: `.ct-list { counter-reset:step; display:flex; gap:8px; }
.ct-item { counter-increment:step; padding:7px 10px; border-radius:6px; background:#142438; border:1px solid #334155; font-size:11px; color:#edf5ff; }
.ct-item::before { content:"#" counter(step) " "; color:#72e5e0; font-weight:700; }`,
      bodyHtml: `<div class="ct-list"><div class="ct-item">准备</div><div class="ct-item">出击</div><div class="ct-item">结算</div></div>`,
    },
  },
  {
    id: 'css-shape-outside',
    name: 'shape-outside',
    category: 'css-visual',
    status: 'unsupported',
    cause: 'engine-unimplemented',
    summary: 'Non-rectangular float text wrapping via shape-outside is not implemented.',
    summaryZh: '基于几何轮廓的不规则图文环绕（shape-outside）未实现。',
    workaround: 'Use standard rectangular layouts (Flex/Grid) around circular avatars.',
    workaroundZh: '使用常规 Flex / Grid 布局排布圆形头像与文字。',
  },
  {
    id: 'css-outline-styles',
    name: 'outline-style (dashed / dotted / double / auto)',
    category: 'css-visual',
    status: 'partial',
    cause: 'engine-unimplemented',
    wptFlags: ['outline-style'],
    summary:
      'Only solid outline-style is natively rendered; dashed/dotted/double/ridge/groove/auto are unsupported.',
    summaryZh: 'outline-style 仅支持 solid 实线；dashed / dotted / double / groove / auto 未实现。',
    workaround: 'Use border-style: dashed / dotted or box-shadow for decorative rings.',
    workaroundZh: '虚线/点线框请改用 border-style: dashed / dotted 或 box-shadow 替代。',
    probe: {
      height: 110,
      css: `.ol-row { display:flex; gap:14px; align-items:center; padding:8px; }
.ol-b { padding:8px 12px; background:#142438; border-radius:6px; font-size:11px; }`,
      bodyHtml: `<div class="ol-row"><div class="ol-b" style="outline:2px solid #72e5e0">solid (支持)</div><div class="ol-b" style="outline:2px dashed #f59e0b">dashed (未支持)</div><div class="ol-b" style="outline:3px double #9ec8ff">double (未支持)</div></div>`,
    },
  },
  {
    id: 'css-clip-path-keywords',
    name: 'clip-path (round / evenodd / margin-box)',
    category: 'css-visual',
    status: 'partial',
    cause: 'engine-unimplemented',
    wptFlags: ['clip-path-adv'],
    summary:
      'Basic polygon()/inset() clip-path works, but round, evenodd, and margin-box keywords are unsupported.',
    summaryZh:
      '基础 polygon() / inset() 裁剪可用，但 round、evenodd、margin-box 扩展关键字未实现。',
    workaround: 'Use border-radius + overflow: hidden for rounded clipping.',
    workaroundZh: '圆角裁剪直接用 border-radius + overflow: hidden。',
    atlasPageId: 'wpt-stacking-clip',
  },
  {
    id: 'css-mask-luminance',
    name: 'mask-mode: luminance',
    category: 'css-visual',
    status: 'partial',
    cause: 'engine-unimplemented',
    summary: 'Alpha mask-image works natively; luminance mask-mode is unsupported.',
    summaryZh: 'Alpha 通道遮罩（mask-image / mask-mode: alpha）已支持，luminance 亮度遮罩未实现。',
    workaround: 'Export masks with alpha transparency instead of grayscale luminance.',
    workaroundZh: '遮罩贴图/渐变改用带透明通道的 alpha 遮罩。',
  },
  {
    id: 'css-text-wrap-balance',
    name: 'text-wrap: balance / pretty / stable',
    category: 'css-visual',
    status: 'partial',
    cause: 'engine-unimplemented',
    summary: 'Standard wrap/nowrap works; balance, pretty, and stable keywords are unsupported.',
    summaryZh: '常规换行/不换行可用，但 balance、pretty、stable 智能均衡断行关键字未实现。',
    workaround: 'Control heading line length with explicit max-width or ch units.',
    workaroundZh: '通过设置 max-width 控制标题行宽。',
  },
  {
    id: 'css-text-overflow-ellipsis',
    name: 'text-overflow: ellipsis',
    category: 'css-visual',
    status: 'unsupported',
    cause: 'engine-unimplemented',
    sourceEvidence:
      'third_party/blitz/vendor/stylo/properties/longhands.toml:2751 (Stylo parses text-overflow, 0 references in blitz-dom/blitz-paint; upstream DioxusLabs/blitz#893/#1015 unmerged; Parley lacks native ellipsis)',
    summary:
      'Upstream Blitz and Parley do not implement text-overflow: ellipsis truncation. Stylo parses the property, but blitz-dom/blitz-paint only apply overflow: hidden hard clipping without rendering "…"; excluded from ForgeaX Portable Profile.',
    summaryZh:
      'Blitz 官方上游与底层 Parley 均尚未实现 text-overflow: ellipsis（Stylo 已解析该属性，但 blitz-dom/blitz-paint 零引用），当前仅按 overflow: hidden 执行硬裁切、不绘制省略号，因此 ForgeaX Portable 子集已将其列为不支持项。',
    workaround:
      'Truncate single-line labels in TS/layout logic or use overflow: hidden + white-space: nowrap hard clipping.',
    workaroundZh:
      '在 TS 业务/文本层做定长截断，或直接使用 overflow: hidden + white-space: nowrap 硬裁切。',
    atlasPageId: 'css-whitespace-wrap',
  },

  // =========================================================================
  // 5. CSS RULES & SELECTORS
  // =========================================================================
  {
    id: 'css-container-queries',
    name: '@container (Container Queries)',
    category: 'css-rule',
    status: 'unsupported',
    cause: 'engine-unimplemented',
    summary:
      'Only @font-face, @keyframes, @media, @supports, and @import are supported; @container queries are not.',
    summaryZh:
      '暂不支持 @container 容器查询（当前仅支持 @font-face / @keyframes / @media / @supports / @import）。',
    workaround: 'Use @media viewport queries or flex-wrap / grid auto-fit responsive patterns.',
    workaroundZh: '改用 @media 视口查询，或 Flex wrap / Grid auto-fit 实现自适应。',
  },
  {
    id: 'css-at-layer-property-scope',
    name: '@layer / @property / @scope / @starting-style',
    category: 'css-rule',
    status: 'unsupported',
    cause: 'engine-unimplemented',
    summary:
      'Modern CSS at-rules (@layer cascade layers, @property typed custom props, @scope, @starting-style) are not admitted/implemented.',
    summaryZh:
      '现代 CSS 规则 @layer 级联层、@property 类型化变量动画、@scope、@starting-style 暂不支持。',
    workaround:
      'Manage cascade via clear class prefixes and animate standard properties via @keyframes.',
    workaroundZh: '通过组件 class 前缀控制层叠优先级，入场动画改用 @keyframes。',
  },
  {
    id: 'css-focus-within',
    name: ':focus-within',
    category: 'css-rule',
    status: 'unsupported',
    cause: 'authoring-policy',
    wptFlags: ['authoring-policy'],
    summary: 'Explicitly rejected by ForgeAX portable source admission (noted in FORGEAX.md).',
    summaryZh: 'FORGEAX.md 明确限制 :focus-within（当前仅支持 :focus 与 :focus-visible）。',
    workaround:
      'Style the focused input via :focus-visible, or toggle a class on the wrapper via focus/blur events.',
    workaroundZh: '直接给输入控件写 :focus-visible，或通过 focus/blur 事件在父容器切换 class。',
  },

  // =========================================================================
  // 6. CSS INTERACTION
  // =========================================================================
  {
    id: 'css-resize',
    name: 'resize (both / horizontal / vertical)',
    category: 'css-interaction',
    status: 'unsupported',
    cause: 'engine-unimplemented',
    summary: 'User-draggable CSS resize handle on <textarea> or overflow boxes is not implemented.',
    summaryZh: 'CSS resize 拖拽缩放手柄（如拖拽放大 <textarea>）未实现。',
    workaround: 'Use fixed sizing or attach a custom corner drag handle with Pointer Events.',
    workaroundZh: '使用固定尺寸，或通过 Pointer Events 自绘右下角拖拽柄。',
  },
  {
    id: 'css-touch-action-pan',
    name: 'touch-action (pan-left / pan-right / pan-up / pan-down / pinch-zoom)',
    category: 'css-interaction',
    status: 'partial',
    cause: 'engine-unimplemented',
    summary:
      'Basic touch-action (auto/none/pan-x/pan-y) works; directional pan-* and pinch-zoom are unsupported.',
    summaryZh:
      '基础 auto / none / pan-x / pan-y 可用，单向 pan-left/right/up/down 与 pinch-zoom 关键字未实现。',
    workaround: 'Use pan-x, pan-y, or none and filter direction in pointer handlers.',
    workaroundZh: '改用 pan-x / pan-y / none，细粒度方向在手势回调中判断。',
  },
];

// =========================================================================
// VERIFIED SUPPORTED FEATURES (ENGINE SOURCE + PROFILE + ACTIVE MEDIA PR)
// =========================================================================
const VERIFIED_SUPPORTED_ITEMS: readonly CompatibilityItem[] = [
  {
    id: 'sup-css-backdrop-filter',
    name: 'backdrop-filter (blur / saturate 毛玻璃)',
    category: 'css-visual',
    status: 'supported',
    cause: 'native',
    wptFlags: ['backdrop-filter'],
    sourceEvidence: 'blitz-paint/src/render.rs + layers.rs (profile.ts 漏录)',
    summary:
      'Natively implemented in blitz-paint (including rounded border-box clipping & opacity layering); currently omitted from profile.ts.',
    summaryZh:
      '已在 blitz-paint/src/render.rs 原生实现（支持圆角裁切与透明图层合成），仅旧版 profile.ts 静态清单漏录；可展开实机对照直接验证毛玻璃效果。',
    probe: {
      height: 120,
      css: `.bf-bg { position:relative; height:94px; border-radius:8px; background:linear-gradient(120deg,#0f766e 0%,#1d4ed8 50%,#be123c 100%); display:flex; align-items:center; justify-content:center; }
.bf-glass { padding:10px 18px; border-radius:8px; background:rgba(15,23,42,0.42); border:1px solid rgba(255,255,255,0.35); backdrop-filter:blur(10px); color:#fff; font-weight:700; font-size:11px; }`,
      bodyHtml: `<div class="bf-bg"><div class="bf-glass">backdrop-filter: blur(10px)</div></div>`,
    },
  },
  {
    id: 'sup-html-video-audio',
    name: '<video> / <audio> (媒体解码与音频播放)',
    category: 'html-tag',
    status: 'supported',
    cause: 'native',
    sourceEvidence: 'ForgeAX 引擎宿主媒体与音频管线支持',
    summary:
      'Video decoding and audio playback are supported via the ForgeAX Engine media/audio pipeline.',
    summaryZh:
      '视频解码与音频播放已纳入 ForgeAX 引擎媒体/音频支持管线（旧版 profile.ts 尚未同步更新）。',
  },
  {
    id: 'sup-html-svg',
    name: '<svg> (内联矢量图形)',
    category: 'html-tag',
    status: 'supported',
    cause: 'native',
    sourceEvidence: 'blitz-dom + blitz-paint (profile.ts 漏录)',
    summary:
      'Inline <svg> rasterization is natively supported in blitz-dom and blitz-paint (missing from profile.ts nativeElements).',
    summaryZh:
      '内联 <svg> 矢量图形已在 blitz-dom 与 blitz-paint 原生支持（旧版 profile.ts 漏录）。',
    atlasPageId: 'tag-svg',
  },
  {
    id: 'sup-css-engine-drifts',
    name: 'will-change / color-scheme / scroll-behavior',
    category: 'css-visual',
    status: 'supported',
    cause: 'native',
    sourceEvidence: 'blitz-paint/src/render.rs + form_controls.rs + blitz-dom/src/scrolling.rs',
    summary:
      'Consumed directly by blitz-paint and blitz-dom source code, though missing from UI_AUTHORING_PROFILE.',
    summaryZh:
      '源码扫描确认已在 blitz-paint 与 blitz-dom 中读取消费，但旧版 UI_AUTHORING_PROFILE 尚未同步补录。',
  },
];

function buildProfileSupportedItems(): readonly CompatibilityItem[] {
  const items: CompatibilityItem[] = [...VERIFIED_SUPPORTED_ITEMS];

  items.push({
    id: 'sup-html-native-elements',
    name: `HTML 原生元素 (${UI_AUTHORING_PROFILE.html.nativeElements.length} 个标准标签)`,
    category: 'html-tag',
    status: 'supported',
    cause: 'native',
    summary: `Full native layout & paint support synced from UI_AUTHORING_PROFILE.html.nativeElements.`,
    summaryZh: `与 UI_AUTHORING_PROFILE 同步：div / span / img / table / button / select / details / form 等 ${UI_AUTHORING_PROFILE.html.nativeElements.length} 个标签原生可用。`,
    details: UI_AUTHORING_PROFILE.html.nativeElements.map((t) => `<${t}>`).join(' '),
    detailsZh: UI_AUTHORING_PROFILE.html.nativeElements.map((t) => `<${t}>`).join(' '),
    atlasPageId: 'tag-img',
  });

  const cleanInputTypes = UI_AUTHORING_PROFILE.html.inputTypes.filter((t) => t !== 'inert');
  items.push({
    id: 'sup-html-input-types',
    name: `<input> 原生表单类型 (${cleanInputTypes.length} 种)`,
    category: 'form-input',
    status: 'supported',
    cause: 'native',
    summary:
      'Text, search, email, url, tel, password, number, range, checkbox, radio, button, submit, reset, hidden.',
    summaryZh: `支持 ${cleanInputTypes.join(' / ')} 共 ${cleanInputTypes.length} 种原生输入与交互控件（含光标编辑、约束校验与步进）。`,
    atlasPageId: 'tag-input',
  });

  items.push({
    id: 'sup-css-flex-grid',
    name: 'CSS Flexbox & Grid 完整布局',
    category: 'css-layout',
    status: 'supported',
    cause: 'native',
    summary:
      'Taffy-backed Flexbox, CSS Grid, gap, align/justify/place, aspect-ratio, logical inset/margin/padding.',
    summaryZh:
      '基于 Taffy 完整支持 Flex、Grid 显式/隐式轨道、gap、对齐属性、aspect-ratio 及逻辑盒模型属性。',
    atlasPageId: 'css-flex-grid',
  });

  items.push({
    id: 'sup-css-visual-props',
    name: `CSS 视觉与排版属性 (${UI_AUTHORING_PROFILE.css.nativeProperties.length} 项)`,
    category: 'css-visual',
    status: 'supported',
    cause: 'native',
    summary:
      'Color 4, gradients, border-radius, box-shadow, text-shadow, -webkit-text-stroke, 2D transform, animation, filter, mask, mix-blend-mode.',
    summaryZh: `包含 ${UI_AUTHORING_PROFILE.css.nativeProperties.length} 项原生 CSS 属性：现代色彩、渐变、阴影、字体字重、2D transform、animation、transition、filter、mask、mix-blend-mode。`,
    atlasPageId: 'css-color-opacity',
  });

  items.push({
    id: 'sup-css-selectors-rules',
    name: `CSS 伪类 (${UI_AUTHORING_PROFILE.css.pseudoClasses.length}) / 伪元素 (${UI_AUTHORING_PROFILE.css.pseudoElements.length}) / @规则 (${UI_AUTHORING_PROFILE.css.nativeAtRules.length})`,
    category: 'css-rule',
    status: 'supported',
    cause: 'native',
    summary:
      ':hover, :active, :focus, :focus-visible, :has(), :is(), :where(), ::before/::after/::marker, @media, @keyframes, @font-face.',
    summaryZh: `原生支持 :hover / :focus-visible / :has() / :is() / :nth-child() 等伪类，::before / ::after / ::marker / ::placeholder，以及 @font-face / @keyframes / @media / @supports。`,
    details: `At-rules: ${UI_AUTHORING_PROFILE.css.nativeAtRules.map((r) => `@${r}`).join(', ')}`,
    detailsZh: `支持 @ 规则：${UI_AUTHORING_PROFILE.css.nativeAtRules.map((r) => `@${r}`).join('、')}`,
    atlasPageId: 'css-pseudo-states',
  });

  return items;
}

export const COMPATIBILITY_MATRIX_ITEMS: readonly CompatibilityItem[] = [
  ...CURATED_LIMITATIONS,
  ...buildProfileSupportedItems(),
];

export const UNSUPPORTED_KEYWORD_MAP: Readonly<Record<string, readonly string[]>> =
  UI_AUTHORING_PROFILE.css.unsupportedKeywords;

export { ENGINE_CAPABILITY_AUDIT };

export function toCompatibilityProbeCase(item: CompatibilityItem): BenchCase | null {
  if (item.probe === undefined) return null;
  return {
    id: `compat__${item.id}`,
    title: item.name,
    summary: item.summary,
    category: 'catalog',
    group: 'C1',
    tags: ['div'],
    attributes: [],
    width: item.probe.width ?? 440,
    height: item.probe.height,
    html: wrapSpecimenHtml(item.name, item.probe.css, item.probe.bodyHtml),
    ...(item.probe.setup !== undefined ? { setup: item.probe.setup } : {}),
  };
}
