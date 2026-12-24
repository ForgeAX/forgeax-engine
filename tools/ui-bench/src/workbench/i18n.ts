export type Locale = 'zh' | 'en';

const STORAGE_KEY = 'blitz-studio-locale';

function detectSystemLocale(): Locale {
  if (typeof navigator !== 'undefined') {
    const lang = (navigator.language || navigator.languages?.[0] || 'en').toLowerCase();
    if (lang.startsWith('zh')) return 'zh';
  }
  return 'en';
}

let currentLocale: Locale = (() => {
  try {
    const saved = typeof localStorage !== 'undefined' ? localStorage.getItem(STORAGE_KEY) : null;
    if (saved === 'zh' || saved === 'en') return saved;
  } catch {
    // Ignore storage restriction.
  }
  return detectSystemLocale();
})();

const listeners = new Set<(locale: Locale) => void>();

export function getLocale(): Locale {
  return currentLocale;
}

export function setLocale(next: Locale): void {
  if (currentLocale === next) return;
  currentLocale = next;
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(STORAGE_KEY, next);
  } catch {
    // Ignore storage restriction.
  }
  for (const fn of listeners) fn(next);
}

export function onLocaleChange(fn: (locale: Locale) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function tx(en: string, zh?: string): string {
  if (currentLocale === 'zh' && zh !== undefined && zh.length > 0) {
    return zh;
  }
  return en;
}

export const UI_STRINGS = {
  brandVersion: {
    en: 'WebGPU RHI',
    zh: 'WebGPU 实机光栅',
  },
  brandSub: {
    en: 'ForgeAX Engine UI Rendering Benchmark & Cross-Platform Differential Lab',
    zh: 'ForgeAX 引擎 UI 渲染基准与跨端差分实验室',
  },
  wsAtlas: {
    en: 'HTML & CSS Differential Atlas',
    zh: 'HTML 单标签与 CSS 差分图鉴',
  },
  wsMatrix: {
    en: 'Compatibility Matrix',
    zh: '能力支持矩阵',
  },
  wsDevices: {
    en: 'Device & Safe-Area Lab',
    zh: '跨端设备与安全区',
  },
  wsSandbox: {
    en: 'Live HTML/CSS Diff Lab',
    zh: '实时 HTML/Style 沙盒',
  },
  wsStress: {
    en: 'Game UI Stress Lab',
    zh: '游戏 UI 极限压测',
  },
  wsRadar: {
    en: 'Defect Radar & Audit',
    zh: '引擎缺陷雷达与审计',
  },
  pipelineWebGpu: {
    en: 'WebGPU RHI',
    zh: 'WebGPU 实机',
  },
  pipelineCpu: {
    en: 'CPU Ref',
    zh: 'CPU 参考',
  },
  themeAuto: {
    en: 'Auto',
    zh: '跟随系统',
  },
  themeLight: {
    en: 'Light',
    zh: '浅色',
  },
  themeDark: {
    en: 'Dark',
    zh: '深色',
  },
  dpr2x: {
    en: '2x Retina',
    zh: '2x 高清视网膜',
  },
  dpr1x: {
    en: '1x Native',
    zh: '1x 标准像素',
  },
  dpr3x: {
    en: '3x Ultra',
    zh: '3x 超采样',
  },
  runSweep: {
    en: 'Run Full Sweep',
    zh: '全量扫描校准',
  },
  exportJson: {
    en: 'Export JSON',
    zh: '导出报告',
  },
  atlasSearchPlaceholder: {
    en: 'Filter single tag (<img>, <td>, <input type="range">) or CSS (font-weight, oklch, drag)...',
    zh: '搜索任意单标签 (<img>, <td>, <input type="range">) 或 CSS 属性 (font-weight, oklch, drag)...',
  },
  sideBySide: {
    en: '1:1 Side-by-Side',
    zh: '1:1 并排对比',
  },
  curtain: {
    en: 'Curtain Wipe',
    zh: '卷帘拖拽对比',
  },
  heatmap: {
    en: 'Pixel Heatmap',
    zh: '像素差异热力图',
  },
  noiseDiff: {
    en: 'Pixel Noise Map',
    zh: '像素差异噪点图',
  },
  htmlNative: {
    en: 'Browser Standard HTML (Ground Truth)',
    zh: '浏览器标准 HTML 渲染 (真值基线)',
  },
  groundTruth: {
    en: 'Ground Truth',
    zh: '标准真值',
  },
  blitzRaster: {
    en: 'ForgeAX Engine UI (WebGPU RHI / CPU Ref)',
    zh: 'ForgeAX 引擎 UI 实时光栅',
  },
  retinaBuffer: {
    en: 'Retina Buffer',
    zh: '高分屏帧缓冲',
  },
  liveBuffer: {
    en: 'Live Buffer',
    zh: '实时光栅缓冲',
  },
  pixelDiffPane: {
    en: 'Pixel Diff Heatmap & 8×8 Divergence Hotspots',
    zh: '像素级差异热力图与 8×8 偏差热点框',
  },
  noiseDiffPane: {
    en: 'Pixel Consistency Noise Map (0-Tolerance RGBA Diff)',
    zh: '逐像素一致性噪点图（0 容差 RGBA 色差标注）',
  },
  hotspotMeta: {
    en: '8×8 Hotspot & Probe Analysis',
    zh: '8×8 热点与探针定位',
  },
  dragCurtain: {
    en: 'Drag Curtain (Left: Browser HTML · Right: ForgeAX Engine UI)',
    zh: '拖动分割线重叠比对 (左: 浏览器标准 · 右: ForgeAX 引擎 UI)',
  },
  grabHandleHint: {
    en: 'Grab Handle to Drag Curtain!',
    zh: '按住画布手柄直接左右拖动！',
  },
  mutTitle: {
    en: 'Cross-Cutting CSS Stress Injector',
    zh: '全局 CSS 样式交叉施压器',
  },
  mutFont: {
    en: 'Font Family',
    zh: '字体切换',
  },
  mutWeight: {
    en: 'Weight',
    zh: '字重粗细',
  },
  mutScale: {
    en: 'Font Scale',
    zh: '字号缩放',
  },
  mutTheme: {
    en: 'Canvas Bg',
    zh: '画布底色',
  },
  mutDir: {
    en: 'Dir',
    zh: '排版方向',
  },
  mutXray: {
    en: 'Box X-Ray',
    zh: '盒模型透视',
  },
  mutReset: {
    en: 'Reset Overrides',
    zh: '重置注入',
  },
  quickTagIndex: {
    en: '83 Single-Tag & 14 Input-Type Direct Matrix (Zero Merged Tags — Click Any Tag to Inspect)',
    zh: '83 个独立 HTML 单标签 + 14 种 Input Type 直达矩阵（零合并项 · 点击任意标签直达专属差分矩阵）',
  },
  filterAllDims: {
    en: 'All Axes',
    zh: '全部测试维度',
  },
  filterDiffOnly: {
    en: 'Divergences (<96% Match)',
    zh: '仅看引擎差异项 (<96%)',
  },
  sandboxTitle: {
    en: 'Interactive Same-HTML + CSS Dual-Engine Differential Sandbox',
    zh: '交互式同源 HTML + CSS 双引擎像素级实时差分沙盒',
  },
  sandboxSub: {
    en: 'Author any HTML tags, attributes, colors, 4 loaded font families, 100–900 font-weights, or Flex/Grid rules and inspect Browser vs ForgeAX Engine UI pixel parity live.',
    zh: '自由编写任意 HTML 标签、原生属性、颜色空间、4 套真实字体切换、100–900 字重或 Flex/Grid 布局，实时比对浏览器与 ForgeAX 引擎 UI 像素级差异。',
  },
  sandboxRenderBtn: {
    en: 'Execute Dual-Engine Diff',
    zh: '立即执行双端渲染比对',
  },
  stressSearchPlaceholder: {
    en: 'Search S01–S30, C1–C8, safe-area, drag, blur...',
    zh: '搜索 S01–S30 压测场景、C1–C8 标签簇、安全区、拖拽、毛玻璃...',
  },
  stressFilterAll: {
    en: 'All (38)',
    zh: '全部 (38)',
  },
  stressFilterScenario: {
    en: 'Game UI (30)',
    zh: '游戏压测 (30)',
  },
  stressFilterCatalog: {
    en: 'Clusters (8)',
    zh: '标签簇 (8)',
  },
  stressRerunBtn: {
    en: 'Re-Run Diff',
    zh: '重新执行比对',
  },
  stressFramesBtn: {
    en: '▶ Run Stress Frames',
    zh: '▶ 运行多帧极限压测',
  },
  stressViewSplit: {
    en: 'Side-by-Side',
    zh: '1:1 并排对比',
  },
  stressViewCurtain: {
    en: 'Curtain Drag',
    zh: '卷帘拖拽对比',
  },
  stressViewOnion: {
    en: 'Onion Skin',
    zh: '洋葱皮半透叠层',
  },
  stressViewPixel: {
    en: 'Pixel Heatmap',
    zh: '像素差异热力图',
  },
  stressViewNoise: {
    en: 'Pixel Noise Map',
    zh: '像素差异噪点图',
  },
  stressViewGeom: {
    en: 'Wireframe Diff',
    zh: '几何线框偏差',
  },
  stressViewHit: {
    en: 'Hit-Test Matrix',
    zh: '点击命中矩阵',
  },
  stressLoupeDefault: {
    en: 'Hover ForgeAX UI or Overlay canvas to inspect exact pixel (x, y) RGBA & #HEX',
    zh: '将鼠标悬停在 ForgeAX UI 或热力图画布上，实时读取精确像素坐标 (x, y) RGBA 与 #HEX 色值',
  },
  stressViewSource: {
    en: 'View Same-HTML Source',
    zh: '查看同源 HTML 源码',
  },
  stressHideSource: {
    en: 'Hide Same-HTML Source',
    zh: '收起同源 HTML 源码',
  },
  stressBentoPacing: {
    en: 'Frame Pacing & 60fps Budget (16.67ms)',
    zh: '多帧耗时曲线与 60fps 帧预算监控 (16.67ms)',
  },
  stressBentoHotspots: {
    en: 'Pixel Mismatch Hotspots (8×8 Grid)',
    zh: '像素级差异热点分区定位 (8×8 网格)',
  },
  stressBentoOracle: {
    en: 'Assertions, Geometry & Hit-Test Oracle',
    zh: '场景断言、DOM 几何偏差与点击命中校验',
  },
  radarHeading: {
    en: 'Engine Defect Radar',
    zh: '引擎真实缺陷雷达',
  },
  radarAuditHeading: {
    en: '83-Element Authoring Profile Audit',
    zh: '83 全量 HTML 标签规范与边界覆盖审计',
  },
  sevAll: {
    en: 'All',
    zh: '全部',
  },
  sevCritical: {
    en: 'Critical',
    zh: '致命',
  },
  sevHigh: {
    en: 'High',
    zh: '高危',
  },
  sevMedium: {
    en: 'Medium',
    zh: '中度',
  },
} as const;

export function uiText(key: keyof typeof UI_STRINGS): string {
  const entry = UI_STRINGS[key];
  return currentLocale === 'zh' ? entry.zh : entry.en;
}
