import type { BlitzUi } from '@forgeax/engine-ui-blitz';
import type { BenchCase } from '../harness/types.ts';

export type AtlasDimension = 'html' | 'css';

export type PropDimensionId =
  | 'props'
  | 'states'
  | 'size-box'
  | 'color-surface'
  | 'typography'
  | 'composition';

export interface PropDimensionMeta {
  readonly id: PropDimensionId;
  readonly label: string;
  readonly labelZh: string;
  readonly accent: string;
}

export const PROP_DIMENSIONS: readonly PropDimensionMeta[] = [
  { id: 'props', label: 'Props & Variants', labelZh: '核心 Props 枚举', accent: 'cyan' },
  { id: 'states', label: 'States & Pseudo', labelZh: '状态与伪类矩阵', accent: 'amber' },
  { id: 'size-box', label: 'Size & Box Model', labelZh: '尺寸阶梯与盒模型', accent: 'violet' },
  { id: 'color-surface', label: 'Color & Surface', labelZh: '色彩与材质主题', accent: 'emerald' },
  { id: 'typography', label: 'Font & Weight', labelZh: '字体切换与字重', accent: 'rose' },
  { id: 'composition', label: 'Slots & Real UI', labelZh: '插槽与实战组合', accent: 'blue' },
];

export type WptFeatureFlag =
  | 'subgrid'
  | 'masonry'
  | 'writing-mode'
  | 'direction'
  | 'float'
  | 'intrinsic-size'
  | 'calc'
  | 'sticky'
  | 'contents'
  | 'outline-style'
  | 'backdrop-filter'
  | 'clip-path-adv'
  | 'host-picker'
  | 'authoring-policy';

export type SupportStatus = 'supported' | 'partial' | 'unsupported';

export type AtlasSectionId =
  | 'css-typography-color'
  | 'css-box-surface'
  | 'css-layout-effects'
  | 'css-wpt-boundary'
  | 'html-input-types'
  | 'html-form-controls'
  | 'html-media-vector'
  | 'html-table'
  | 'html-lists-disclosure'
  | 'html-headings-blocks'
  | 'html-landmarks'
  | 'html-inline'
  | 'html-document-custom';

export interface AtlasSectionMeta {
  readonly id: AtlasSectionId;
  readonly dimension: AtlasDimension;
  readonly label: string;
  readonly labelZh: string;
}

export const ATLAS_SECTIONS: readonly AtlasSectionMeta[] = [
  {
    id: 'css-typography-color',
    dimension: 'css',
    label: 'CSS Style · Color, Font & Typography',
    labelZh: 'CSS 样式 · 颜色体系、字体切换与字重排版',
  },
  {
    id: 'css-box-surface',
    dimension: 'css',
    label: 'CSS Style · Backgrounds, Borders & Box',
    labelZh: 'CSS 样式 · 背景渐变、边框阴影与盒模型',
  },
  {
    id: 'css-layout-effects',
    dimension: 'css',
    label: 'CSS Style · Flex, Grid, Transform & Pseudo',
    labelZh: 'CSS 样式 · Flex / Grid 布局、几何变换与伪类',
  },
  {
    id: 'css-wpt-boundary',
    dimension: 'css',
    label: 'WPT Standard Boundary & Regressions',
    labelZh: 'WPT 标准边界与引擎回归',
  },
  {
    id: 'html-input-types',
    dimension: 'html',
    label: 'HTML <input> · Master & All 14 Types',
    labelZh: 'HTML <input> · 总览与 14 种独立 Type 专页',
  },
  {
    id: 'html-form-controls',
    dimension: 'html',
    label: 'HTML Form & Interactive Controls (12 Tags)',
    labelZh: 'HTML 表单与交互控件 (12 个独立单标签)',
  },
  {
    id: 'html-media-vector',
    dimension: 'html',
    label: 'HTML Media, Vector & Template (6 Tags)',
    labelZh: 'HTML 图像、矢量画布与模板 (6 个独立单标签)',
  },
  {
    id: 'html-table',
    dimension: 'html',
    label: 'HTML Table Architecture (10 Tags)',
    labelZh: 'HTML 表格全套组件 (10 个独立单标签)',
  },
  {
    id: 'html-lists-disclosure',
    dimension: 'html',
    label: 'HTML Lists, Details & Dialog (9 Tags)',
    labelZh: 'HTML 列表、折叠与模态弹窗 (9 个独立单标签)',
  },
  {
    id: 'html-headings-blocks',
    dimension: 'html',
    label: 'HTML Headings (h1–h6) & Blocks (10 Tags)',
    labelZh: 'HTML 六级标题与块级容器 (10 个独立单标签)',
  },
  {
    id: 'html-landmarks',
    dimension: 'html',
    label: 'HTML Sectioning Landmarks (7 Tags)',
    labelZh: 'HTML 语义化区块地标 (7 个独立单标签)',
  },
  {
    id: 'html-inline',
    dimension: 'html',
    label: 'HTML Inline Text & Phrasing (19 Tags)',
    labelZh: 'HTML 行内文本与语义修饰 (19 个独立单标签)',
  },
  {
    id: 'html-document-custom',
    dimension: 'html',
    label: 'HTML Document & Custom Probes (9 Tags)',
    labelZh: 'HTML 文档骨架与自定义元素 (9 个独立单标签)',
  },
];

export interface LiveStyleMutation {
  readonly fontFamily:
    | 'default'
    | 'DejaVu Sans'
    | 'DejaVu Sans Mono'
    | 'Antonio';
  readonly fontWeight: 'default' | '300' | '400' | '700' | '900';
  readonly fontScale: 'default' | 'compact' | 'large';
  readonly theme: 'default' | 'light' | 'cyber';
  readonly dir: 'default' | 'rtl';
  readonly xray: boolean;
}

export const DEFAULT_STYLE_MUTATION: LiveStyleMutation = {
  fontFamily: 'default',
  fontWeight: 'default',
  fontScale: 'default',
  theme: 'default',
  dir: 'default',
  xray: false,
};

export function isDefaultMutation(m: LiveStyleMutation): boolean {
  return (
    m.fontFamily === 'default' &&
    m.fontWeight === 'default' &&
    m.fontScale === 'default' &&
    m.theme === 'default' &&
    m.dir === 'default' &&
    !m.xray
  );
}

export interface AtlasSpecimen {
  readonly id: string;
  readonly propDim?: PropDimensionId;
  readonly title: string;
  readonly titleZh: string;
  readonly description: string;
  readonly descriptionZh: string;
  readonly attrs: readonly string[];
  readonly wptFlags?: readonly WptFeatureFlag[];
  readonly expectedStatus?: SupportStatus;
  readonly width?: number;
  readonly height: number;
  readonly css?: string;
  readonly bodyHtml: string;
  readonly setup?: (doc: Document, ui?: BlitzUi) => void | Promise<void>;
}

export interface AtlasPage {
  readonly id: string;
  readonly dimension: AtlasDimension;
  readonly badge: string;
  readonly title: string;
  readonly titleZh: string;
  readonly subtitle: string;
  readonly subtitleZh: string;
  readonly section: AtlasSectionId;
  readonly tags: readonly string[];
  readonly inputTypes?: readonly string[];
  readonly defaultDisplay?: string;
  readonly attributes: readonly string[];
  readonly specimens: readonly AtlasSpecimen[];
}

export function resolveSpecimenPropDim(specimen: AtlasSpecimen, index: number): PropDimensionMeta {
  if (specimen.propDim !== undefined) {
    const found = PROP_DIMENSIONS.find((d) => d.id === specimen.propDim);
    if (found !== undefined) return found;
  }
  const hay = `${specimen.id} ${specimen.title} ${specimen.attrs.join(' ')}`.toLowerCase();
  if (
    /(disabled|readonly|invalid|valid|checked|indeterminate|placeholder|empty|404|open)/.test(hay)
  ) {
    return PROP_DIMENSIONS[1] as PropDimensionMeta;
  }
  if (
    /(font-family|font-weight|antonio|mono|ocr|italic|letter-spacing|line-height|typography)/.test(
      hay,
    )
  ) {
    return PROP_DIMENSIONS[4] as PropDimensionMeta;
  }
  if (/(color|gradient|opacity|shadow|surface|accent|theme|oklch|rgb|hsl|filter)/.test(hay)) {
    return PROP_DIMENSIONS[3] as PropDimensionMeta;
  }
  if (/(size|scale|width|height|radius|border|padding|margin|box-sizing|aspect-ratio)/.test(hay)) {
    return PROP_DIMENSIONS[2] as PropDimensionMeta;
  }
  if (index >= 4 || /(hud|practical|card|group|toolbar|composer|grid|flex|bento|slot)/.test(hay)) {
    return PROP_DIMENSIONS[5] as PropDimensionMeta;
  }
  return PROP_DIMENSIONS[0] as PropDimensionMeta;
}

export const SPECIMEN_BASE_CSS = `
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    width: 100%;
    height: 100%;
    background: #0b101b;
    color: #eef2ff;
    font-family: "DejaVu Sans", sans-serif;
    font-size: 12px;
    line-height: 1.42;
    overflow: hidden;
  }
  button, input, select { font-family: "DejaVu Sans", sans-serif; }
  textarea { font-family: "DejaVu Sans Mono", monospace; }
  .sp-root {
    padding: 11px 14px;
    display: flex;
    flex-direction: column;
    gap: 8px;
    width: 100%;
    height: 100%;
  }
  .sp-row {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
  }
  .sp-grid-2 { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
  .sp-grid-3 { display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 8px; }
  .sp-grid-4 { display: grid; grid-template-columns: repeat(4, 1fr); gap: 8px; }
  .sp-grid-5 { display: grid; grid-template-columns: repeat(5, 1fr); gap: 6px; }
  .sp-card {
    background: #131b2e;
    border: 1px solid #26334d;
    border-radius: 8px;
    padding: 7px 10px;
  }
  .sp-caption {
    font-size: 10px;
    color: #94a3b8;
    margin-top: 3px;
  }
  .sp-pill {
    display: inline-block;
    padding: 2px 7px;
    border-radius: 999px;
    background: #1e293b;
    border: 1px solid #334155;
    color: #7dd3fc;
    font-size: 10px;
  }
`;

export function buildMutationCss(mutation?: LiveStyleMutation): string {
  if (mutation === undefined || isDefaultMutation(mutation)) return '';
  const rules: string[] = [];
  if (mutation.fontFamily !== 'default') {
    rules.push(
      `html, body, body * { font-family: "${mutation.fontFamily}", "DejaVu Sans", sans-serif !important; }`,
    );
  }
  if (mutation.fontWeight !== 'default') {
    rules.push(`html, body, body * { font-weight: ${mutation.fontWeight} !important; }`);
  }
  if (mutation.fontScale === 'compact') {
    rules.push('html, body { font-size: 10.5px !important; }');
  } else if (mutation.fontScale === 'large') {
    rules.push('html, body { font-size: 14px !important; }');
  }
  if (mutation.theme === 'light') {
    rules.push(
      'html, body { background: #f8fafc !important; color: #0f172a !important; }',
      '.sp-card { background: #ffffff !important; border-color: #cbd5e1 !important; color: #0f172a !important; }',
      '.sp-caption { color: #475569 !important; }',
      '.sp-pill { background: #e0f2fe !important; border-color: #38bdf8 !important; color: #0369a1 !important; }',
    );
  } else if (mutation.theme === 'cyber') {
    rules.push(
      'html, body { background: #12061f !important; color: #fae8ff !important; }',
      '.sp-card { background: #1f0b36 !important; border-color: #d946ef !important; }',
      '.sp-caption { color: #f0abfc !important; }',
      '.sp-pill { background: #3b0764 !important; border-color: #22d3ee !important; color: #67e8f9 !important; }',
    );
  }
  if (mutation.xray) {
    rules.push('body * { outline: 1px dashed rgba(56, 189, 248, 0.62) !important; }');
  }
  return rules.join('\n');
}

export function wrapSpecimenHtml(
  title: string,
  extraCss: string,
  bodyHtml: string,
  mutation?: LiveStyleMutation,
): string {
  const dirAttr = mutation?.dir === 'rtl' ? ' dir="rtl"' : '';
  const mutCss = buildMutationCss(mutation);
  return `<!doctype html>
<html lang="en"${dirAttr}>
<head>
  <meta charset="utf-8">
  <title>${title}</title>
  <style>${SPECIMEN_BASE_CSS}\n${extraCss}\n${mutCss}</style>
</head>
<body>
  <div class="sp-root">${bodyHtml}</div>
</body>
</html>`;
}

export function formatConciseSnippet(specimen: AtlasSpecimen): string {
  const cleanBody = specimen.bodyHtml.replace(/\n\s{6,}/g, '\n  ').trim();
  if (specimen.css !== undefined && specimen.css.trim().length > 0) {
    const cleanCss = specimen.css.replace(/\n\s{6,}/g, '\n').trim();
    return `/* CSS */\n${cleanCss}\n\n<!-- HTML -->\n${cleanBody}`;
  }
  return cleanBody;
}

export function toSpecimenBenchCase(
  page: AtlasPage,
  specimen: AtlasSpecimen,
  mutation?: LiveStyleMutation,
): BenchCase {
  const baseCase: BenchCase = {
    id: `${page.id}__${specimen.id}`,
    title: `${page.badge} · ${specimen.title}`,
    summary: specimen.description,
    category: 'catalog',
    group: 'C1',
    tags: page.tags,
    attributes: specimen.attrs,
    width: specimen.width ?? 470,
    height: specimen.height,
    html: wrapSpecimenHtml(specimen.title, specimen.css ?? '', specimen.bodyHtml, mutation),
  };
  if (specimen.setup !== undefined) {
    return { ...baseCase, setup: specimen.setup };
  }
  return baseCase;
}
