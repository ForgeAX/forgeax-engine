// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { parseCssAuthoring } from '../css.js';

function normalizeDiagnostics(
  diagnostics: ReturnType<typeof parseCssAuthoring>['diagnostics'],
  offsetShift = 0,
) {
  return diagnostics.map((d) => ({
    code: d.code,
    severity: d.severity,
    rule: d.rule,
    expected: d.expected,
    actual: d.actual,
    start: d.sourceRange.start - offsetShift,
    end: d.sourceRange.end - offsetShift,
    line: d.sourceRange.line,
    column: d.sourceRange.column - offsetShift,
  }));
}

describe('parseCssAuthoring single-declaration fast path differential parity', () => {
  const cases = [
    'opacity: 0.75',
    'opacity: 0.5\n',
    'opacity: 0.5\t',
    'opacity: 0.5\u0000',
    'opacity: 0.5\u0001',
    'opacity: 0.5\u001f',
    'opacity: 0.5\u007f',
    'opacity: 0.5\u00a0',
    'left: 42.5%',
    'top: -10px',
    'width: 120px',
    'width: -10px',
    'width: red',
    'width: var(width)',
    'width: var(--fx-w)',
    'width: env(safe-area-inset-left)',
    'width: calc(100% - 16px)',
    'color: #fff',
    'color: rgba(10, 20, 30, 0.5)',
    'color: red !important',
    'color: red !banana',
    'color: red /* note */',
    'background-image: url(icon.png)',
    'background-image: URL(icon.png)',
    'background-image: url("icon.png")',
    'transform: translate(12px, -4.5px)',
    'transform: translate(-50%, -50%) scale(1.25) rotate(-15deg)',
    'transform: translate3d(1px, 2px, 0) scale3d(1.5, 0.5, 1)',
    'transform: translate3d(1px, 2px, 5px)',
    'transform: translate(10px) var(--extra)',
    'transform: rotateY(40deg)',
    'transform-origin: 1px 2px 3px',
    'filter: drop-shadow(1px 1px currentColor)',
    'filter: blur(4px) contrast(2)',
    'content: attr(title)',
    'src: local(Arial)',
    'display: flex',
    'display: contents',
    'position: sticky',
    'touch-action: pan-x pan-y',
    'touch-action: pinch-zoom',
    'constructor: 1',
    'toString: 1',
    '__proto__: 1',
    'opacity: 0.5; color: red',
    '--bad: {unclosed',
    '--ok: 12px',
    'transform: translate(10px',
    'transform: translate(10px) /* ) */',
    // Narrow fast-path forward & reverse differential matrix (bounds, units, case, malformed)
    'opacity: 0',
    'opacity: -0',
    'opacity: +0',
    'opacity: .5',
    'opacity: 0.',
    'opacity: 10.',
    'opacity: 50%',
    'opacity: 150%',
    'opacity: -1',
    'opacity: 1e2',
    'opacity: 1e-2',
    'opacity: 1E3',
    'opacity: 0.5%px',
    'opacity: 0.5foo',
    'opacity: ',
    'OPACITY: 0.5',
    'left: 0',
    'left: -0px',
    'left: +12.5PX',
    'left: 50vw',
    'left: 25vh',
    'left: 10vmin',
    'left: 10vmax',
    'left: 2em',
    'left: 1.5rem',
    'left: 5svh',
    'left: 5cqw',
    'left: 10',
    'left: 10foo',
    'left: 10.px',
    'left: auto',
    'left: AUTO',
    'right: -5.5%',
    'top: 0%',
    'bottom: +0rem',
    'width: 0',
    'width: 0%',
    'width: -0px',
    'width: -1px',
    'width: .5px',
    'width: 10pxfoo',
    'width: 10.px',
    'width: 99999999999999999999px',
    'width: auto',
    'height: auto',
    'min-width: auto',
    'min-width: none',
    'min-height: 24px',
    'max-width: none',
    'max-width: auto',
    'max-height: 100%',
    'z-index: 0',
    'z-index: -5',
    'z-index: +5',
    'z-index: 1.0',
    'z-index: 1e2',
    'z-index: 99999999999999999999',
    'z-index: auto',
    'Z-Index: 5',
    'transform: none',
    'transform: NONE',
    'transform: translate(10px)scale(2)',
    'transform: TRANSLATE(10PX, -20pX)',
    'transform: translate(0)',
    'transform: translate(10)',
    'transform: translate(10, 20)',
    'transform: translate(10px,)',
    'transform: translate(10px, )',
    'transform: translate(10px 20px)',
    'transform: translate()',
    'transform: translate(1e2px, 0)',
    'transform: translate(10px, 20cqw)',
    'transform: translateX(1rem)',
    'transform: translateY(-25%)',
    'transform: translate3d(1px, 2px, 0px)',
    'transform: translate3d(1px, 2px, 0.0)',
    'transform: translate3d(1px, 2px, -0px)',
    'transform: translate3d(1px, 2px, 0%)',
    'transform: translate3d(1px, 2px)',
    'transform: translate3d(1px, 2px, 0px, 0px)',
    'transform: scale(1.25)',
    'transform: scale(1, 50%)',
    'transform: scale(1, 2, 3)',
    'transform: scaleX(0.5)',
    'transform: scaleY(2)',
    'transform: scale3d(1, 2, 1.0)',
    'transform: scale3d(1, 2, +1)',
    'transform: scale3d(1, 2, 1.)',
    'transform: scale3d(1, 2, 01)',
    'transform: scale3d(1, 2, 100%)',
    'transform: scale3d(1, 2, 1px)',
    'transform: rotate(0)',
    'transform: rotate(15DEG)',
    'transform: rotate(1rad)',
    'transform: rotate(100grad)',
    'transform: rotate(0.5turn)',
    'transform: rotate(10)',
    'transform: rotate(10px)',
    'transform: rotateZ(-30deg)',
    'transform: skew(10deg)',
    'transform: skew(10deg, 5deg)',
    'transform: skewX(15deg)',
    'transform: skewY(-5deg)',
    'transform: translate(10px) none',
    'transform: none translate(10px)',
    'transform: translate(10px) extra',
    'transform: translate(10px) !important',
    'transform: translate(10px) !bad',
    'transform: translate(10px, var(--x))',
    'transform: calc(10px)',
    'transform: perspective(100px)',
    'transform: matrix(1, 0, 0, 1, 10, 20)',
    'transform: matrix3d(1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1)',
    'background-color: rgba(10, 20, 30, 0.5)',
    'box-shadow: 0 2px 4px rgba(0, 0, 0, 0.2)',
  ];

  it('matches full stylesheet validation for category, diagnostics, and references', () => {
    for (const decl of cases) {
      const fast = parseCssAuthoring(decl, '<diff>', {
        portableOnly: true,
        context: 'declaration',
      });
      const full = parseCssAuthoring(`a{${decl}}`, '<diff>', {
        portableOnly: true,
        context: 'stylesheet',
      });
      if (decl === 'transform: translate(10px') {
        // In stylesheet mode the outer rule block owns the recovery error; declaration mode reports exact syntax error.
        expect(fast.category).toBe('runtime-bound');
        expect(fast.diagnostics.some((d) => d.code === 'css-syntax-error')).toBe(true);
      } else if (decl === 'opacity: 0.5; color: red') {
        // Two declarations are valid inside a stylesheet rule block, invalid in single-declaration context.
        expect(fast.category).toBe('runtime-bound');
        expect(fast.diagnostics.some((d) => d.code === 'css-syntax-error')).toBe(true);
      } else {
        expect(fast.category, `category for ${JSON.stringify(decl)}`).toBe(full.category);
        expect(
          fast.references.map((r) => r.value),
          `refs for ${JSON.stringify(decl)}`,
        ).toEqual(full.references.map((r) => r.value));
        expect(
          normalizeDiagnostics(fast.diagnostics, 0),
          `diagnostics for ${JSON.stringify(decl)}`,
        ).toEqual(normalizeDiagnostics(full.diagnostics, 2));
      }
    }
  });

  it('preserves browserExtensions categories without taking the portable fast path', () => {
    for (const ext of [['css'], ['backdrop-filter']] as const) {
      const fast = parseCssAuthoring('opacity: 0.5', '<diff>', {
        portableOnly: true,
        context: 'declaration',
        browserExtensions: ext,
      });
      const full = parseCssAuthoring('a{opacity: 0.5}', '<diff>', {
        portableOnly: true,
        context: 'stylesheet',
        browserExtensions: ext,
      });
      expect(fast.category).toBe(full.category);
      expect(fast.diagnostics).toEqual(full.diagnostics);
    }
  });

  it('guards against prototype property names and keeps full diagnostics for unsupported/invalid values', () => {
    for (const protoProp of ['constructor', 'toString', '__proto__']) {
      const res = parseCssAuthoring(`${protoProp}: 1`, '<diff>', {
        portableOnly: true,
        context: 'declaration',
      });
      expect(res.category).toBe('runtime-bound');
      expect(res.diagnostics.some((d) => d.code === 'unknown-css-property')).toBe(true);
    }
  });
});
