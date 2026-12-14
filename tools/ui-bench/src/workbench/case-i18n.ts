import type {
  AssertionResult,
  AttrToggle,
  BenchCase,
  ProfileAnomaly,
  RadarDefect,
  Severity,
} from '../harness/types.ts';
import { getLocale, tx } from './i18n.ts';

interface CaseTranslation {
  readonly titleZh: string;
  readonly summaryZh: string;
}

const CASE_ZH: Readonly<Record<string, CaseTranslation>> = {
  'S01-virtual-leaderboard': {
    titleZh: 'S01: 10,000 行虚拟滚动全服排行榜',
    summaryZh:
      '测试 360,000px 超长滚动跑道与 40 个复用行节点在高速滚动下的帧耗时稳定性与坐标精度。',
  },
  'S02-mmo-inventory-256': {
    titleZh: 'S02: MMO 256 格大型装备背包与流式图标加载',
    summaryZh:
      '16 列 × 16 行高密度网格背包 + 异步 PNG 装备图标解码、稀有度边框发光与角标叠层压测。',
  },
  'S03-nested-chat-log': {
    titleZh: 'S03: 双层嵌套滚动聊天频道与实时战斗日志',
    summaryZh: '外层频道列表与内层高频追加富文本战斗日志嵌套滚动，检验双层 overflow 裁剪与锚定。',
  },
  'S04-transformed-panel-hit': {
    titleZh: 'S04: 旋转 + 缩放战术面板逆矩阵点击命中探测',
    summaryZh:
      '在叠加 rotate(-6deg) scale(0.92) 仿射变换与内部滚动偏移后，严苛校验 elementFromPoint 命中准确性。',
  },
  'S05-starmap-4500': {
    titleZh: 'S05: 4500×4500 巨型天赋星图 (突破 4096px 纹理图集边界)',
    summaryZh:
      '构建超出常见 GPU 4096px 纹理上限的超大星图画布，验证远端角落 (4280, 4280) 渲染与命中探测。',
  },
  'S06-resize-dpr-safearea': {
    titleZh: 'S06: 横竖屏动态旋转 + DPR 1x→3x→1x 切换与刘海安全区',
    summaryZh: '连续动态变更视口宽高与设备像素比 (1x/2x/3x)，检验滚动钳制、高清重分配与布局恢复。',
  },
  'S07-damage-numbers-500': {
    titleZh: 'S07: 500+ 同屏暴击伤害跳字洪峰 (合成器预算溢出压测)',
    summaryZh: '同屏挂载 512 个带描边阴影与位移变换的飘字节点，压测图层合成器降级与帧率吞吐极限。',
  },
  'S08-combat-hud-60fps': {
    titleZh: 'S08: 60FPS 战斗主界面 HUD (高频血条刷新 vs 静态技能栏缓存)',
    summaryZh: '每帧更新生命/能量/小地图动态指示器，同时检验底部 12 格静态技能栏脏区跳过效率。',
  },
  'S09-backdrop-blur-cards': {
    titleZh: 'S09: 6 层交叠旋转毛玻璃战术卡 (backdrop-filter 模糊压测)',
    summaryZh: '多层半透明旋转卡片叠加背景高斯模糊与发光描边，测试多通道离屏混合开销。',
  },
  'S10-canvas-z-sandwich': {
    titleZh: 'S10: 4 层 <canvas> 与 DOM 徽章交错 Z-Index 三明治叠层',
    summaryZh:
      '验证多个提升层 <canvas> 与普通 DOM 悬浮角标在正负 z-index 交错穿插下的遮挡与点击穿透。',
  },
  'S11-gacha-anim-idle': {
    titleZh: 'S11: 20 连抽卡动画池隐藏态零重绘检测 (display: none 空闲跳过)',
    summaryZh:
      '当包含复杂动画节点的抽卡层切为 display: none 后，验证引擎必须进入 0 重绘空闲跳过状态。',
  },
  'S12-raid-filter-matrix': {
    titleZh: 'S12: 25×4 百人团本血条矩阵 + CSS ColorMatrix 滤镜兼容性探测',
    summaryZh:
      '100 名团员跨 512px 分块边界排布，并精准捕获 CPU 渲染器对 hue-rotate ColorMatrix 的不支持缺陷。',
  },
  'S13-settings-center': {
    titleZh: 'S13: 完整游戏设置中心 (表单约束校验、下拉框、滑块与一键重置)',
    summaryZh:
      '综合交互压测：非法输入触发 :invalid、下拉与滑块联动修改，最后调用 form.reset() 完整还原默认值。',
  },
  'S14-modal-stack-inert': {
    titleZh: 'S14: 4 层模态弹窗堆栈 + inert 背景冻结 + 顶层断线重连遮罩',
    summaryZh: '测试多层全屏弹窗叠加与 inert 属性锁定底层按钮后，顶层重连按钮的独占指针命中。',
  },
  'S15-focus-maze': {
    titleZh: 'S15: 键盘/手柄焦点迷宫漫游与当前聚焦节点动态销毁安全回收',
    summaryZh:
      '连续切换 tabindex 焦点并在节点聚焦瞬间将其从 DOM 移除，检验 activeElement 安全回收不悬空崩溃。',
  },
  'S16-dual-stick-touch': {
    titleZh: 'S16: 手游双虚拟摇杆多指触控 (touch-action + cancel 焦点保持探测)',
    summaryZh:
      '模拟左右双摇杆并发触摸与手势取消，捕获 input.cancel({ preserveFocus: true }) 丢失焦点的边界问题。',
  },
  'S17-i18n-rtl-swap': {
    titleZh: 'S17: 中/英/法/阿 (RTL) 四语种实时热切换 (保留输入草稿与焦点)',
    summaryZh:
      '在用户正在输入招募公告时连续切换四种语言及 dir="rtl" 镜像布局，验证草稿内容与焦点零丢失。',
  },
  'S18-ticket-editor': {
    titleZh: 'S18: 公会公告与客服工单富文本编辑器 (长文本溢出 + 多行输入校验)',
    summaryZh:
      '向单行框与多行 <textarea> 注入大段换行文本，验证滚动条生成与 required 必填校验状态翻转。',
  },
  'S19-moba-scoreboard': {
    titleZh: 'S19: MOBA 5v5 实时对战计分大表 + 行内静音/举报快捷控件',
    summaryZh:
      '10 名英雄装备栏、K/D/A 统计与行内按钮混合表格，检验复杂 table-cell 宽度收敛在 740px 容器内。',
  },
  'S20-shadow-plugin-overlays': {
    titleZh: 'S20: 12 个 Open ShadowRoot 插件浮层隔离 + pointer-events 点击穿透',
    summaryZh:
      '挂载 12 个独立样式隔离的插件 HUD 浮层，验证空白透明区精准点击穿透到底层世界交互按钮。',
  },
  'S21-mecha-clip-mask': {
    titleZh: 'S21: 机甲切角 HUD (clip-path: polygon 多边形裁切区点击命中几何校验)',
    summaryZh:
      '对斜切角面板的中心与被裁掉的左上角空白处分别发射命中探针，精准揭露几何裁切区命中假阳性问题！',
  },
  'S22-variable-font-wall': {
    titleZh: 'S22: 动态字重阶梯动画墙与多级字体回退链压测',
    summaryZh:
      '逐帧在 100–900 字重与多语言回退字体栈之间高频切换，检验 Parley 文本塑形缓存与行高稳定性。',
  },
  'S23-abort-resource-storm': {
    titleZh: 'S23: 100 次并发图片加载与 AbortSignal 急速中断风暴',
    summaryZh:
      '高频切换图片 src 并立即触发 AbortController 中断旧请求，严苛检验异步资源竞态围栏无野指针崩溃。',
  },
  'S24-dom-chaos-monkey': {
    titleZh: 'S24: DOM 混沌猴子压测 (事件回调内重入销毁与 innerHTML 覆写)',
    summaryZh:
      '在 click/focus/invalid/reset 同步回调栈内部直接清空父级 DOM 与重入修改树结构，检验借用安全与零崩溃。',
  },
  'S25-wechat-capsule-safearea': {
    titleZh: 'S25: 微信小游戏胶囊避让与刘海安全区契约',
    summaryZh:
      '通过 ui.setSafeAreaInsets 驱动引擎安全区，严苛校验顶部货币栏避让 87×32px 微信胶囊、底部导航避让 34px Home 指示条。',
  },
  'S26-alpha-3d-backdrop-composite': {
    titleZh: 'S26: 3D 场景叠层 Alpha 预乘混合与 WebGPU Filter 管线',
    summaryZh:
      '在高对比度 3D 游戏天空/地面背景上叠加半透明 HUD、低血量暗角与 hue-rotate 滤镜，实测真实 WebGPU RHI blend + filter 管线。',
  },
  'S27-hud-click-through-contract': {
    titleZh: 'S27: 全屏 HUD 穿透与局部交互拦截契约',
    summaryZh:
      '验证 pointer-events: none 全屏展示层将指针点击精准穿透至 3D 场景根，而技能按钮 (pointer-events: auto) 准确拦截命中。',
  },
  'S28-mobile-ime-keyboard-avoidance': {
    titleZh: 'S28: 移动端世界频道聊天与软键盘 (IME) 弹起避让',
    summaryZh:
      '逐帧模拟 210px 虚拟软键盘抬升，验证聊天输入栏随安全区底距上移且不挤压裁切顶部频道标题栏。',
  },
  'S29-native-drag-session-hotbar': {
    titleZh: 'S29: 引擎原生 ui.input + UiDragSession RPG 技能栏拖拽换位',
    summaryZh:
      '通过引擎真实 ui.input 指针事件驱动 draggable 技能槽完成 dragstart -> dragover -> drop 全链路与 DataTransfer 换位。',
  },
  'S30-rpg-dialogue-worldbars-motion': {
    titleZh: 'S30: RPG 多语言对话气泡、世界血条与减弱动态无障碍',
    summaryZh:
      '同屏检验中/英/阿 (RTL) 对话文本膨胀、Boss 世界血条钳制，以及 ui.setReducedMotion(true) 触发 Stylo 媒体查询。',
  },
  'C1-document-canvas': {
    titleZh: 'C1 标签簇: 文档根骨架与 2D <canvas> 视口槽',
    summaryZh: '集中覆盖 html, head, body, title, meta, link, style, noscript 与 canvas 几何布局。',
  },
  'C2-semantic-block': {
    titleZh: 'C2 标签簇: HTML5 语义化区块地标、h1–h6 六级标题与块容器',
    summaryZh:
      '集中覆盖 header, nav, main, section, article, aside, footer, div, p, pre, hr 与 h1–h6。',
  },
  'C3-inline-text': {
    titleZh: 'C3 标签簇: 19 个行内排版修饰、代码键帽与软断词标签',
    summaryZh:
      '集中覆盖 a, span, strong, b, em, i, u, s, del, ins, mark, small, sub, sup, abbr, code, kbd, br, wbr。',
  },
  'C4-lists-disclosure': {
    titleZh: 'C4 标签簇: 有序/无序/描述列表与原生 <details> 折叠面板',
    summaryZh: '集中覆盖 ul, ol, li, dl, dt, dd, details, summary 的编号、缩进与展开高度变化。',
  },
  'C5-table': {
    titleZh: 'C5 标签簇: 10 个语义化表格全套标签与跨行跨列合并矩阵',
    summaryZh:
      '集中覆盖 table, caption, colgroup, col, thead, tbody, tfoot, tr, th, td 及 colspan/rowspan。',
  },
  'C6-forms-controls': {
    titleZh: 'C6 标签簇: 表单控件与全部 14 种 <input type> 全家福',
    summaryZh:
      '集中覆盖 form, fieldset, label, button, select, optgroup, option, textarea, output, progress 与 14 种 input。',
  },
  'C7-media-shadow': {
    titleZh: 'C7 标签簇: 光栅图像、<figure> 图注、<template> 克隆与 Shadow DOM',
    summaryZh: '集中覆盖 img, figure, figcaption, template 实例化与 Open ShadowRoot 封装渲染。',
  },
  'C8-global-probes': {
    titleZh: 'C8 标签簇: 5 大非便携边界探针 (<dialog>/<svg>/<meter>/<legend>/自定义元素)',
    summaryZh:
      '集中探测 dialog, legend, svg, meter, x-blitz-badge 及 inert / dir / hidden 全局属性边界。',
  },
};

const TOGGLE_ZH: Readonly<Record<string, string>> = {
  's01-full-dom': '挂载完整 300 行 DOM (对比 40 节点虚拟窗口)',
  's12-no-colormatrix': '仅保留阴影 (绕过 hue-rotate CPU ColorMatrix 崩溃)',
  'c1-light-theme': '动态注入浅色 <style> 样式表',
  'c1-alt-canvas': '切换备用 Canvas 视口尺寸',
  'c2-rtl': '切换 dir="rtl" 从右向左镜像',
  'c2-hide-aside': '对 <aside> 侧栏启用 hidden 隐藏',
  'c2-elevated': '开启大圆角与多层悬浮阴影',
  'c3-narrow': '收窄容器至 220px (触发 <wbr> 软断词)',
  'c3-nowrap': '强制 white-space: nowrap 不换行',
  'c4-open-details': '展开 <details open> 折叠面板',
  'c4-ol-reversed': '切换 <ol reversed start="9"> 倒序编号',
  'c4-ol-roman': '切换大写罗马数字编号 (upper-roman)',
  'c5-separate': '切换 border-collapse: separate 分离边框',
  'c5-toggle-colspan': '切换表尾 colspan="3" 跨列合并',
  'c6-disabled': '对 <fieldset> 启用整组级联 disabled',
  'c6-readonly': '对文本框/文本域启用 readonly 只读',
  'c6-indeterminate': '激活复选框 indeterminate 半选态',
  'c6-invalid': '清空必填项触发 :invalid 校验告警',
  'c6-reset': '调用 form.reset() 恢复初始表单值',
  'c7-contain': '切换图片 object-fit: contain 完整包含',
  'c7-clone-more': '从 <template> 额外动态克隆 3 枚徽章',
  'c8-open-dialog': '激活 <dialog open> 弹出模态框',
  'c8-inert': '启用 inert 属性冻结交互分区',
  'c8-meter-low': '压低 <meter> 数值至危险红区阈值',
};

const ASSERTION_ZH: Readonly<Record<string, string>> = {
  's01-runway-scrollheight': '虚拟滚动视口完整保留 360,000px 总滚动高度',
  's01-window-recycled': '可视窗口严格维持 40 个复用行 DOM 节点挂载',
  's02-256-slots-mounted': '全部 256 个背包格子完整挂载并按 16 列网格排布',
  's03-nested-scroll-overflow': '外层聊天窗与内层战斗日志均正确建立纵向滚动溢出范围',
  's04-rotated-center-hit': '旋转缩放并滚动后的战术按钮中心点点击精准命中该按钮',
  's05-4500-dimensions': '巨型星图 scrollWidth 与 scrollHeight 均达到 4500px',
  's05-far-corner-hit': '平移至远端角落 (4280, 4280) 节点后依然可被指针精准命中',
  's06-final-restore': '经历 DPR 1x→3x→2x→1x 连续切换后视口平稳恢复至 640px 宽度',
  's06-scroll-clamped': '窗口尺寸剧烈缩放后滚动偏移量依然严格钳制在合法边界内',
  's07-512-mounted': '同屏全部 512 个伤害飘字节点完整挂载渲染且零崩溃',
  's08-dock-pinned': '底部 12 格静态技能快捷栏稳固锚定在 HUD 底边不漂移',
  's09-glass-count': '全部 6 张交叠旋转毛玻璃卡片完整挂载并完成透明混合',
  's10-top-z-hit': '顶层 z-index=8 DOM 角标在点击命中测试中胜过下方 z-index=7 画布',
  's11-hidden-anim-idle': '隐藏 display:none 动画池后引擎立即停止冗余重绘 (返回空闲帧)',
  's12-100-units-tile-cross': '100 个团本血条单元干净跨越 512px 光栅分块边界无撕裂',
  's13-form-reset-restores': 'form.reset() 在经历非法修改后精准恢复文本与数值默认值',
  's14-top-modal-hit': '第 4 层最顶层断线重连按钮正常响应指针点击命中',
  's14-bg-occluded': '被 inert 与 4 层模态遮罩覆盖的底层背景按钮严格阻断点击穿透',
  's15-removed-focus-reconciled': '动态移除当前聚焦节点后 activeElement 被安全清理不悬空',
  's16-preserve-focus-on-cancel':
    '触控手势取消 cancel({ preserveFocus: true }) 时保持当前输入框焦点不丢失',
  's17-draft-and-focus-preserved': '经历四语种与 RTL 镜像热切换后输入框草稿文字与焦点完整保留',
  's18-textarea-typing-valid': '多行 <textarea> 连续输入文本后自动满足 required 必填合规校验',
  's19-10-rows-stable': '10 行 MOBA 5v5 计分大表严格收敛在 740px 容器宽度内不撑破',
  's20-click-through-world':
    'pointer-events: none 的 ShadowRoot 插件浮层允许点击精准穿透至世界按钮',
  's20-12-shadows-attached': '全部 12 个插件宿主成功挂载隔离的 Open ShadowRoot',
  's21-center-hit': '多边形切角面板几何中心点正常注册指针命中',
  's21-clipped-corner-miss':
    '已被 clip-path 裁掉的左上角透明斜切区绝不应误命中面板 (检测几何裁切命中精度)',
  's22-font-wall-height': '多字重动态阶梯墙与字体回退链文本均排版出非零有效行高',
  's23-storm-survived': '文档在 100 次急速 AbortSignal 中断与图片地址高频抖动风暴下零崩溃存活',
  's24-chaos-survived':
    '在 click/focus/blur/invalid/reset 事件回调内重入覆写 innerHTML 依然安全存活',
  's25-capsule-clear': '顶部货币栏完整避让微信小游戏 87×32px 胶囊与刘海安全区',
  's25-home-indicator-clear': '底部主导航栏完整避让 iOS 34px Home 指示条安全区',
  's26-composite-geometry': '3D 场景叠层半透明 HUD 与 ColorMatrix 滤镜技能球保持精准布局尺寸',
  's27-passthrough': '全屏纯展示 HUD (pointer-events: none) 精准将点击穿透至 3D 场景根',
  's27-intercept': '交互式技能按钮 (pointer-events: auto) 准确拦截指针点击命中',
  's28-ime-lift': '世界频道聊天输入栏在 210px 虚拟软键盘抬升时干净避让不遮挡',
  's28-header-pinned': '顶部频道标题栏在软键盘弹起后保持锚定且不被挤压裁切',
  's29-native-drag-drop':
    '引擎原生 UiDragSession 完整执行 dragstart → dragover → drop 技能换位至 3 号槽',
  's30-reduced-motion':
    'ui.setReducedMotion(true) 成功驱动 Stylo 激活 @media (prefers-reduced-motion: reduce)',
  's30-dialogue-fit': '多语言 RPG 对话框在 340px 视口高度内完整排布不溢出',
  'c1-canvas-layout': '<canvas> 视口槽准确维持 240×120 几何盒尺寸',
  'c1-document-nodes': '头部元数据节点 (<title>, <style>) 在 DOM 树中保持完整可查询',
  'c2-heading-scale': '<h1> 原生计算行高与字号严格大于 <h6>',
  'c2-grid-columns': '<main> 与 <aside> 在双列 Grid 布局中准确并排分布',
  'c3-wrap-reflow': '收窄容器宽度后自动触发行内折行并撑高段落总高度',
  'c4-details-toggle-height': '为 <details> 添加 open 属性后容器包围盒高度显著展开',
  'c5-rowspan-height': '跨行合并单元格 (rowspan) 的几何高度覆盖多行总和',
  'c5-colspan-width': '跨列合并单元格 (colspan) 的几何宽度覆盖多列总和',
  'c6-hidden-zero-box': '<input type="hidden"> 严格生成 0×0 零几何占位盒',
  'c6-constraint-validity': '带 required 的必填输入框在空值时准确报告 invalid 非法状态',
  'c7-template-cloned': '<template> 惰性模板内容成功克隆并挂载至活动 DOM',
  'c7-shadow-root': 'Open ShadowRoot 成功附加并渲染内部样式隔离的子节点',
  'c8-svg-box': '内联 <svg> 矢量节点准确生成 52×52 布局盒',
  'c8-custom-element-box': '自定义元素 <x-blitz-badge> 正常参与布局并生成有效宽高',
  'c8-legend-box': '<fieldset> 内部的 <legend> 标题生成非零有效布局盒',
};

const ANOMALY_ZH: Readonly<Record<string, { readonly title: string; readonly detail: string }>> = {
  'profile-missing-legend': {
    title: 'UI_AUTHORING_PROFILE.html.nativeElements 遗漏了标准 <legend> 标签',
    detail:
      '虽然允许使用 <fieldset> 分组框，但配套的标题标签 <legend> 未列入白名单，导致开启 portableOnly 严格校验时误报拒绝。',
  },
  'profile-inert-misplaced': {
    title: '全局布尔属性 inert 被误放入了 html.inputTypes 输入类型数组',
    detail:
      'inert 是 HTML 全局交互冻结属性而非 <input type="inert"> 类型，属于规范画像配置分类错位。',
  },
  'profile-missing-dir-lang': {
    title: 'UI_AUTHORING_PROFILE.html.globalAttributes 未收录 dir 与 lang 国际化属性',
    detail:
      '双向排版 (dir="rtl" / "ltr") 与多语言伪类 (:lang) 依赖的全局属性在便携白名单中被遗漏。',
  },
};

export function localizeGroupBadge(group: string): string {
  const isZh = getLocale() === 'zh';
  const map: Readonly<Record<string, readonly [string, string]>> = {
    ZA: ['Zone A', 'A 战区'],
    ZB: ['Zone B', 'B 战区'],
    ZC: ['Zone C', 'C 战区'],
    ZD: ['Zone D', 'D 战区'],
    ZE: ['Zone E', 'E 战区'],
  };
  const pair = map[group];
  if (pair !== undefined) return isZh ? pair[1] : pair[0];
  if (/^C\d+$/.test(group)) return isZh ? `${group} 标签簇` : `Cluster ${group}`;
  return group;
}

export function localizeAssertionDetail(detail: string): string {
  if (getLocale() !== 'zh') return detail;
  return detail
    .replace('(clipped zone should miss)', '(已被裁切的斜切空白区不应误命中)')
    .replace(/^re-entrant mutations ok$/, '同步事件回调内重入覆写 DOM 安全通过')
    .replace(/survived\s+(\d+)\s+abort cycles/, '在 $1 轮并发中断风暴下零崩溃存活')
    .replace(/\bscrollHeight=/g, '总滚动高=')
    .replace(/\bmounted=/g, '挂载节点=')
    .replace(/\bcenterHit=/g, '中心命中=')
    .replace(/\bfarHit=/g, '远角命中=')
    .replace(/\btopHit=/g, '顶层命中=')
    .replace(/\bbgHit=/g, '底层拦截=')
    .replace(/\bworldHit=/g, '穿透命中=')
    .replace(/\bshadows=/g, 'Shadow宿主=')
    .replace(/\bnullFrames=/g, '空闲跳过帧=')
    .replace(/\bunits=/g, '团本单元=')
    .replace(/\brows=/g, '计分行=');
}

export function localizeCaseTitle(benchCase: BenchCase): string {
  if (getLocale() !== 'zh') return benchCase.title;
  return CASE_ZH[benchCase.id]?.titleZh ?? benchCase.title;
}

export function localizeCaseSummary(benchCase: BenchCase): string {
  if (getLocale() !== 'zh') return benchCase.summary;
  return CASE_ZH[benchCase.id]?.summaryZh ?? benchCase.summary;
}

export function localizeToggleLabel(toggle: AttrToggle): string {
  if (getLocale() !== 'zh') return toggle.label;
  return TOGGLE_ZH[toggle.id] ?? toggle.label;
}

export function localizeAssertionLabel(assertion: AssertionResult): string {
  if (getLocale() !== 'zh') return assertion.label;
  return ASSERTION_ZH[assertion.id] ?? assertion.label;
}

export function localizeAnomaly(anomaly: ProfileAnomaly): {
  readonly title: string;
  readonly detail: string;
} {
  if (getLocale() !== 'zh') return { title: anomaly.title, detail: anomaly.detail };
  return ANOMALY_ZH[anomaly.id] ?? { title: anomaly.title, detail: anomaly.detail };
}

export function localizeSeverityBadge(sev: Severity): string {
  if (getLocale() !== 'zh') return sev.toUpperCase();
  if (sev === 'critical') return '致命';
  if (sev === 'high') return '高危';
  if (sev === 'medium') return '中度';
  return '提示';
}

export function localizeDefectSummary(defect: RadarDefect): {
  readonly summary: string;
  readonly detail: string;
} {
  if (getLocale() !== 'zh') return { summary: defect.summary, detail: defect.detail };

  const anom = ANOMALY_ZH[defect.id];
  if (anom !== undefined) return { summary: anom.title, detail: anom.detail };

  const assertZh = ASSERTION_ZH[defect.id];
  if (assertZh !== undefined) {
    return {
      summary: `场景断言未通过：${assertZh}`,
      detail: localizeAssertionDetail(defect.detail),
    };
  }

  let s = defect.summary;
  if (s === 'Runtime error during Blitz execution') {
    s = 'ForgeAX UI 引擎执行期抛出运行时异常';
  } else if (s.includes('portableCheck admission diagnostic')) {
    s = s.replace(
      /(\d+)\s+portableCheck admission diagnostic\(s\)/,
      '触发 $1 项 portableCheck 便携规范准入告警',
    );
  } else if (s.includes('geometry mismatch(es)')) {
    s = s.replace(
      /(\d+)\s+geometry mismatch\(es\)\s+\(max\s+([^)]+)\)/,
      '检测到 $1 处 DOM 几何盒尺寸/位置偏差 (最大偏差 $2)',
    );
  } else if (s.includes('hit-test mismatches')) {
    s = s.replace(
      /(\d+)\/(\d+)\s+hit-test mismatches\s+\(([^)]+)\)/,
      '点击命中探测存在 $1/$2 处目标不一致 (偏差率 $3)',
    );
  } else if (s === 'paintGpu() failed') {
    s = 'GPU 渲染管线 paintGpu() 执行失败';
  } else if (s === 'Blitz rendered a blank or single-color frame') {
    s = 'ForgeAX UI 输出了空白或纯单色异常帧';
  } else if (s.startsWith('Browser vs Blitz pixel diff')) {
    s = s.replace(
      /Browser vs Blitz pixel diff\s+([0-9.]+)%\s+\(PSNR\s+([0-9.]+)\s+dB\)/,
      '浏览器与 ForgeAX UI 像素差异率 $1% (信噪比 PSNR $2 dB)',
    );
  } else if (s.startsWith('Blitz self-parity drift')) {
    s = s.replace(
      /Blitz self-parity drift\s+([0-9.]+)%\s+\(PSNR\s+([0-9.]+)\s+dB\)/,
      'ForgeAX UI 动态合成与全新重绘自洽漂移 $1% (PSNR $2 dB)',
    );
  } else if (s.includes('exceeds 16.67ms (60fps budget)')) {
    s = s.replace(
      /Frame P95\s+([0-9.]+)ms exceeds 16\.67ms \(60fps budget\)/,
      '帧耗时 P95 ($1ms) 超出 16.67ms (60fps 帧预算线)',
    );
  }

  const d = defect.detail
    .replace(/^Worst:/, '最大偏差节点:')
    .replace(/^Sample @/, '采样坐标 @')
    .replace(/^Worst tile @/, '最大差异区块 @');

  return { summary: tx(defect.summary, s), detail: d };
}
