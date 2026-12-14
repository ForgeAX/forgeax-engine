import type { BenchCase } from '../harness/types.ts';
import { wrapBenchHtml } from './shared-styles.ts';

export const C3_INLINE_TEXT: BenchCase = {
  id: 'C3-inline-text',
  title: 'C3: Inline Typography, Code & Word Breaks',
  summary:
    'Exercises 19 inline text elements (span, a, strong, em, b, i, u, s, del, ins, mark, small, sub, sup, abbr, code, kbd, br, wbr) with narrow wrap and nowrap toggles.',
  category: 'catalog',
  group: 'C3',
  tags: [
    'span',
    'a',
    'strong',
    'em',
    'b',
    'i',
    'u',
    's',
    'del',
    'ins',
    'mark',
    'small',
    'sub',
    'sup',
    'abbr',
    'code',
    'kbd',
    'br',
    'wbr',
  ],
  attributes: ['href', 'title', 'class', 'data-ui-part'],
  portableCheck: true,
  width: 640,
  height: 360,
  html: wrapBenchHtml(
    'C3 Inline Typography',
    `
      .specimen { width: 580px; }
      .specimen.narrow { width: 220px; }
      .specimen.nowrap { white-space: nowrap; overflow: hidden; }
      a { color: #58a6ff; text-decoration: underline; }
      mark { background: #f2cc60; color: #0d1117; padding: 0 3px; border-radius: 3px; }
      code { background: #21262d; padding: 1px 4px; border-radius: 4px; font-size: 12px; }
      kbd { background: #30363d; border: 1px solid #6e7681; border-radius: 4px; padding: 1px 5px; font-size: 11px; }
      del { color: #f85149; }
      ins { color: #3fb950; text-decoration: underline; }
      abbr { text-decoration: underline dotted; }
    `,
    `<div class="bench-shell" id="c3-root">
      <div class="bench-card specimen" id="c3-specimen" data-ui-part="specimen">
        <p id="c3-para-1" data-ui-part="para-1">
          <span id="c3-span">Span</span>,
          <a id="c3-link" href="#patch-notes">Patch Notes Link</a>,
          <strong id="c3-strong">Strong</strong>,
          <em id="c3-em">Emphasis</em>,
          <b id="c3-b">Bold</b>,
          <i id="c3-i">Italic</i>,
          <u id="c3-u">Underline</u>,
          <s id="c3-s">Strike</s>,
          <del id="c3-del">Removed 120</del>
          <ins id="c3-ins">Buffed 145</ins>,
          <mark id="c3-mark">Critical Hit</mark>,
          <small id="c3-small">Small footnote</small>.
        </p>
        <p id="c3-para-2" data-ui-part="para-2">
          Formula: H<sub id="c3-sub">2</sub>O + E = mc<sup id="c3-sup">2</sup>
          <br id="c3-br">
          Tooltip <abbr id="c3-abbr" title="Damage Per Second">DPS</abbr>,
          inline <code id="c3-code">castSkill(42)</code>,
          hotkey <kbd id="c3-kbd">Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>R</kbd>.
        </p>
        <p id="c3-wbr-para" data-ui-part="wbr-para">
          LongToken<wbr>Opportunity<wbr>BreakPoint<wbr>Verification<wbr>Segment
        </p>
      </div>
    </div>`,
  ),
  toggles: [
    {
      id: 'c3-narrow',
      label: 'Narrow 220px (<wbr>)',
      apply(doc, active) {
        doc.getElementById('c3-specimen')?.classList.toggle('narrow', active);
      },
    },
    {
      id: 'c3-nowrap',
      label: 'white-space: nowrap',
      apply(doc, active) {
        doc.getElementById('c3-specimen')?.classList.toggle('nowrap', active);
      },
    },
  ],
  verify(ctx) {
    const specimen = ctx.document.getElementById('c3-specimen');
    const wideHeight = specimen?.getBoundingClientRect().height ?? 0;
    specimen?.classList.add('narrow');
    const narrowHeight = specimen?.getBoundingClientRect().height ?? 0;
    specimen?.classList.remove('narrow');
    return [
      {
        id: 'c3-wrap-reflow',
        label: 'Narrowing container increases wrapped text height',
        passed: narrowHeight > wideHeight + 10,
        severity: 'high',
        detail: `wide=${wideHeight}px -> narrow=${narrowHeight}px`,
      },
    ];
  },
};
