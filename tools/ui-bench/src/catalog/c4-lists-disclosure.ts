import type { BenchCase } from '../harness/types.ts';
import { wrapBenchHtml } from './shared-styles.ts';

export const C4_LISTS_DISCLOSURE: BenchCase = {
  id: 'C4-lists-disclosure',
  title: 'C4: Lists, Descriptions & Native Disclosure',
  summary:
    'Exercises ul, ol, li, dl, dt, dd, details, and summary with open, reversed, start, and list-style toggles.',
  category: 'catalog',
  group: 'C4',
  tags: ['ul', 'ol', 'li', 'dl', 'dt', 'dd', 'details', 'summary'],
  attributes: ['open', 'reversed', 'start', 'data-ui-part'],
  portableCheck: true,
  width: 640,
  height: 400,
  html: wrapBenchHtml(
    'C4 Lists & Disclosure',
    `
      .cols { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
      ul, ol { margin: 6px 0; padding-left: 22px; }
      ol.roman { list-style-type: upper-roman; }
      dl { margin: 6px 0; }
      dt { font-weight: 700; color: #58a6ff; margin-top: 4px; }
      dd { margin: 0 0 4px 16px; color: #c9d1d9; }
      details { background: #161b22; border: 1px solid #30363d; border-radius: 6px; padding: 8px 10px; }
      summary { cursor: pointer; font-weight: 700; color: #f2cc60; }
      .disclosure-body { margin-top: 8px; padding-top: 8px; border-top: 1px solid #30363d; }
    `,
    `<div class="bench-shell" id="c4-root">
      <div class="cols">
        <div class="bench-card" id="c4-lists-card" data-ui-part="lists-card">
          <ul id="c4-ul" data-ui-part="unordered-list">
            <li id="c4-ul-1">Primary Weapon</li>
            <li id="c4-ul-2">Secondary Sidearm</li>
            <li id="c4-ul-3">Tactical Utility</li>
          </ul>
          <ol id="c4-ol" start="3" data-ui-part="ordered-list">
            <li id="c4-ol-1">Phase Alpha</li>
            <li id="c4-ol-2">Phase Bravo</li>
            <li id="c4-ol-3">Phase Charlie</li>
          </ol>
        </div>
        <div class="bench-card" id="c4-dl-card" data-ui-part="dl-card">
          <dl id="c4-dl">
            <dt id="c4-dt-1">Armor Class</dt>
            <dd id="c4-dd-1">Heavy Composite Mk.IV</dd>
            <dt id="c4-dt-2">Shield Regen</dt>
            <dd id="c4-dd-2">42 pts / sec after 3.0s delay</dd>
          </dl>
        </div>
      </div>
      <details id="c4-details" data-ui-part="details">
        <summary id="c4-summary" data-ui-part="summary">Patch 4.2 Combat Balance Notes</summary>
        <div class="disclosure-body" id="c4-details-body" data-ui-part="details-body">
          Expanded disclosure panel verifying height transition and hit-test visibility.
        </div>
      </details>
    </div>`,
  ),
  toggles: [
    {
      id: 'c4-open-details',
      label: '<details open>',
      apply(doc, active) {
        const details = doc.getElementById('c4-details');
        if (details !== null) {
          if (active) details.setAttribute('open', '');
          else details.removeAttribute('open');
        }
      },
    },
    {
      id: 'c4-ol-reversed',
      label: '<ol reversed start="10">',
      apply(doc, active) {
        const ol = doc.getElementById('c4-ol');
        if (ol !== null) {
          if (active) {
            ol.setAttribute('reversed', '');
            ol.setAttribute('start', '10');
          } else {
            ol.removeAttribute('reversed');
            ol.setAttribute('start', '3');
          }
        }
      },
    },
    {
      id: 'c4-ol-roman',
      label: 'list-style: upper-roman',
      apply(doc, active) {
        doc.getElementById('c4-ol')?.classList.toggle('roman', active);
      },
    },
  ],
  verify(ctx) {
    const details = ctx.document.getElementById('c4-details');
    const closedH = details?.getBoundingClientRect().height ?? 0;
    details?.setAttribute('open', '');
    const openH = details?.getBoundingClientRect().height ?? 0;
    details?.removeAttribute('open');
    return [
      {
        id: 'c4-details-toggle-height',
        label: 'Setting open on <details> expands its bounding height',
        passed: openH > closedH + 8,
        severity: 'high',
        detail: `closed=${closedH}px -> open=${openH}px`,
      },
    ];
  },
};
