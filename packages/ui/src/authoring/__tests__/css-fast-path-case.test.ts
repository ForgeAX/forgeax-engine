import { describe, expect, it } from 'vitest';
import { parseCssAuthoring } from '../css.js';

describe('parseCssAuthoring fast-path case and fallback boundaries', () => {
  it('accepts ASCII mixed-case fast properties without losing invalid-value rejection', () => {
    const opts = { portableOnly: true, context: 'declaration' as const };
    for (const decl of [
      'TRANSFORM: translate(12px, -4px)',
      'Opacity: 0.5',
      'LEFT: auto',
      'Top: -5%',
      'RIGHT: 0',
      'Bottom: 10px',
      'WIDTH: 120px',
      'Height: auto',
      'MIN-WIDTH: 0',
      'min-height: 2rem',
      'MAX-WIDTH: none',
      'max-height: 50vh',
      'Z-INDEX: 42',
    ]) {
      const res = parseCssAuthoring(decl, '<test>', opts);
      expect(res.category, decl).toBe('native');
      expect(res.diagnostics, decl).toEqual([]);
    }

    for (const decl of [
      'width: -10px',
      'max-width: auto',
      'z-index: 1.5',
      'opacity: red',
      'opacity: 0.5 !banana',
      'transform: rotateY(40deg)',
      'transform\u0000: translate(1px)',
      'w\u0130dth: 10px',
      'to\u212ap: 1px',
      '  left  :  auto  ',
      'transform: translate(1px, 2px) !important',
    ]) {
      const res = parseCssAuthoring(decl, '<test>', opts);
      if (decl === '  left  :  auto  ' || decl === 'transform: translate(1px, 2px) !important') {
        expect(res.category, decl).toBe('native');
        expect(res.diagnostics, decl).toEqual([]);
      } else {
        expect(
          res.diagnostics.some((d) => d.severity === 'error'),
          decl,
        ).toBe(true);
      }
    }
  });
});
