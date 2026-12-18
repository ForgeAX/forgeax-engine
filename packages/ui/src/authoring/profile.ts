export type UiAuthoringCategory = UiAuthoringProfile['precedence'][number];

export interface UiAuthoringProfile {
  readonly version: '1';
  readonly html: {
    readonly nativeElements: readonly string[];
    readonly documentElements: readonly string[];
    readonly inputTypes: readonly string[];
    readonly hooks: readonly string[];
    readonly globalAttributes: readonly string[];
    readonly urlAttributes: readonly string[];
  };
  readonly css: {
    readonly nativeAtRules: readonly string[];
    readonly nativeProperties: readonly string[];
    readonly fontFaceDescriptors: readonly string[];
    readonly pseudoClasses: readonly string[];
    readonly pseudoElements: readonly string[];
    readonly mediaFeatures: readonly string[];
    readonly unsupportedKeywords: Readonly<Record<string, readonly string[]>>;
    readonly normalizableSelectors: readonly string[];
    readonly packageVariablePrefix: string;
    readonly engineVariablePrefix: string;
  };
  readonly precedence: readonly ['runtime-bound', 'normalizable', 'native'];
}

const words = (text: string): readonly string[] => text.trim().split(/\s+/);
const outlineUnsupported = words('auto inset groove outset ridge dotted dashed double');
const gridUnsupported = words('subgrid masonry');
const maskUnsupported = ['luminance'] as const;

export const UI_AUTHORING_PROFILE: UiAuthoringProfile = {
  version: '1',
  html: {
    nativeElements: words(`
      a abbr article aside b button br caption code col colgroup dd details div dl dt em fieldset
      figcaption figure footer form h1 h2 h3 h4 h5 h6 header hr img input i kbd label legend li main nav
      ol option optgroup output p pre progress section select small span strong sub summary sup
      table tbody td template textarea tfoot th thead tr ul u s del ins mark wbr
    `),
    // Host shell nodes and stylesheet carriers. Canvas is the host's presentation
    // slot; this profile does not provide a DOM canvas drawing context.
    documentElements: words('html head body meta link title style canvas noscript'),
    // blitz-dom input editing + ui-blitz DOM activation/number validity. Native
    // pickers (file/date/color) have no host adapter in this implementation.
    inputTypes: words(
      'text search email url tel password number range checkbox radio button submit reset hidden',
    ),
    hooks: words(
      'data-ui-part data-ui-action data-ui-template data-ui-slot data-ui-setting data-framework-island',
    ),
    globalAttributes: words(
      'class id role title hidden inert tabindex aria-label aria-labelledby aria-live aria-hidden',
    ),
    urlAttributes: ['href', 'src'],
  },
  css: {
    nativeAtRules: words('font-face keyframes media supports import'),
    // This is implementation support, not the much larger Stylo parser grammar.
    // Owners: blitz-dom/{layout,stylo_to_parley,stylo_to_kurbo}, stylo_taffy,
    // blitz-paint/{render,text}, and ui-blitz's native input/animation lifecycle.
    nativeProperties: words(`
      all display position top right bottom left inset inset-block inset-block-start
      inset-block-end inset-inline inset-inline-start inset-inline-end z-index box-sizing
      width height min-width min-height max-width max-height inline-size block-size
      min-inline-size min-block-size max-inline-size max-block-size
      margin margin-top margin-right margin-bottom margin-left margin-block margin-block-start
      margin-block-end margin-inline margin-inline-start margin-inline-end
      padding padding-top padding-right padding-bottom padding-left padding-block
      padding-block-start padding-block-end padding-inline padding-inline-start padding-inline-end
      aspect-ratio overflow overflow-x overflow-y contain visibility float clear
      flex flex-basis flex-grow flex-shrink flex-direction flex-wrap flex-flow order
      align-items align-self align-content justify-items justify-self justify-content
      place-items place-self place-content gap row-gap column-gap
      grid grid-template grid-template-columns grid-template-rows grid-template-areas
      grid-auto-columns grid-auto-rows grid-auto-flow grid-row grid-row-start grid-row-end
      grid-column grid-column-start grid-column-end grid-area
      table-layout border-collapse border-spacing caption-side color
      background background-color background-image background-position background-position-x
      background-position-y background-size background-repeat background-origin background-clip
      background-attachment
      border border-width border-style border-color border-radius
      border-top border-right border-bottom border-left
      border-top-width border-right-width border-bottom-width border-left-width
      border-top-style border-right-style border-bottom-style border-left-style
      border-top-color border-right-color border-bottom-color border-left-color
      border-top-left-radius border-top-right-radius border-bottom-left-radius
      border-bottom-right-radius
      outline outline-width outline-style outline-color opacity box-shadow text-shadow
      -webkit-text-stroke -webkit-text-stroke-width -webkit-text-stroke-color paint-order
      accent-color isolation mix-blend-mode
      font font-family font-size font-weight font-style font-stretch font-variation-settings
      font-feature-settings font-kerning font-variant font-variant-ligatures font-variant-caps
      font-variant-numeric font-variant-east-asian font-variant-position
      line-height letter-spacing word-spacing text-align text-indent text-transform
      text-decoration text-decoration-line text-decoration-color text-decoration-style
      text-decoration-thickness text-underline-offset white-space white-space-collapse
      text-wrap text-wrap-mode word-break overflow-wrap word-wrap line-break vertical-align
      writing-mode direction unicode-bidi list-style list-style-type list-style-position
      list-style-image content object-fit object-position image-rendering
      transform transform-origin translate rotate scale
      animation animation-name animation-duration animation-delay animation-timing-function
      animation-iteration-count animation-direction animation-fill-mode animation-play-state
      transition transition-property transition-duration transition-delay
      transition-timing-function
      pointer-events touch-action cursor user-select caret-color filter clip clip-path
      mask mask-image mask-mode mask-position mask-size mask-repeat mask-origin mask-clip
      mask-composite will-change color-scheme scroll-behavior
    `),
    fontFaceDescriptors: words(
      'font-family src font-style font-weight font-stretch font-display unicode-range font-feature-settings font-variation-settings',
    ),
    pseudoClasses: words(`
      root host host-context is where not has empty
      first-child last-child only-child nth-child nth-last-child
      first-of-type last-of-type only-of-type nth-of-type nth-last-of-type
      hover active focus focus-visible enabled disabled checked indeterminate
      required optional valid invalid in-range out-of-range read-only read-write
      placeholder-shown link any-link lang dir scope
    `),
    pseudoElements: words('before after marker selection placeholder'),
    mediaFeatures: words(
      'width height aspect-ratio orientation device-width device-height resolution prefers-reduced-motion',
    ),
    // Known parsed-but-unimplemented values; shorthand occurrences are checked too.
    unsupportedKeywords: {
      display: words('contents ruby ruby-base ruby-text ruby-base-container ruby-text-container'),
      position: ['sticky'],
      contain: words('size inline-size strict'),
      outline: outlineUnsupported,
      'outline-style': outlineUnsupported,
      grid: gridUnsupported,
      'grid-template': gridUnsupported,
      'grid-template-columns': gridUnsupported,
      'grid-template-rows': gridUnsupported,
      mask: maskUnsupported,
      'mask-mode': maskUnsupported,
      'clip-path': words('margin-box round evenodd'),
      'text-wrap': words('balance pretty stable'),
      'vertical-align': ['center'],
      'touch-action': words('pan-left pan-right pan-up pan-down pinch-zoom'),
    },
    normalizableSelectors: words('html body :root'),
    packageVariablePrefix: '--fx-',
    engineVariablePrefix: '--forgeax-',
  },
  precedence: ['runtime-bound', 'normalizable', 'native'],
};

/** Authored companion URL policy shared by HTML attributes and CSS url(). */
export function authoringUrlCategory(value: string): UiAuthoringCategory {
  if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(value)) return 'runtime-bound';
  if (value.startsWith('/') || value.startsWith('../')) return 'normalizable';
  return 'native';
}

export function pickAuthoringCategory(
  ...categories: readonly UiAuthoringCategory[]
): UiAuthoringCategory {
  return (
    UI_AUTHORING_PROFILE.precedence.find((category) => categories.includes(category)) ?? 'native'
  );
}
