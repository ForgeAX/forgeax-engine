import type { BenchCase } from '../harness/types.ts';
import { wrapBenchHtml } from './shared-styles.ts';

export const C5_TABLE: BenchCase = {
  id: 'C5-table',
  title: 'C5: Semantic Table, Colgroup & Cell Spanning',
  summary:
    'Exercises table, caption, colgroup, col, thead, tbody, tfoot, tr, th, and td with border-collapse and colspan/rowspan toggles.',
  category: 'catalog',
  group: 'C5',
  tags: ['table', 'caption', 'colgroup', 'col', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td'],
  attributes: ['colspan', 'rowspan', 'scope', 'data-ui-part'],
  portableCheck: true,
  width: 660,
  height: 400,
  html: wrapBenchHtml(
    'C5 Semantic Table',
    `
      .table-wrap { max-height: 320px; overflow: auto; }
      table { width: 100%; border-collapse: collapse; border: 1px solid #30363d; background: #161b22; }
      table.separate { border-collapse: separate; border-spacing: 4px; }
      caption { caption-side: top; text-align: left; font-weight: 700; padding: 6px 2px; color: #58a6ff; }
      th, td { border: 1px solid #30363d; padding: 6px 8px; text-align: left; }
      thead th { background: #21262d; color: #f0f6fc; position: sticky; top: 0; }
      tfoot td { background: #1c2128; font-weight: 700; color: #3fb950; }
      .col-num { width: 18%; }
      .col-name { width: 46%; }
    `,
    `<div class="bench-shell" id="c5-root">
      <div class="table-wrap" id="c5-wrap" data-ui-part="table-wrap">
        <table id="c5-table" data-ui-part="score-table">
          <caption id="c5-caption">Squad Raid Damage Breakdown</caption>
          <colgroup id="c5-colgroup">
            <col class="col-name" id="c5-col-1">
            <col class="col-num" id="c5-col-2">
            <col class="col-num" id="c5-col-3">
            <col class="col-num" id="c5-col-4">
          </colgroup>
          <thead id="c5-thead">
            <tr id="c5-head-row">
              <th scope="col" id="c5-th-1">Operator</th>
              <th scope="col" id="c5-th-2">DPS</th>
              <th scope="col" id="c5-th-3">Shield</th>
              <th scope="col" id="c5-th-4">Rank</th>
            </tr>
          </thead>
          <tbody id="c5-tbody">
            <tr id="c5-r1">
              <td id="c5-r1-c1">Valkyrie-01</td>
              <td id="c5-r1-c2">14,820</td>
              <td id="c5-r1-c3">4,200</td>
              <td id="c5-r1-c4" rowspan="2">S+</td>
            </tr>
            <tr id="c5-r2">
              <td id="c5-r2-c1">Aegis-04</td>
              <td id="c5-r2-c2">9,410</td>
              <td id="c5-r2-c3">12,600</td>
            </tr>
            <tr id="c5-r3">
              <td id="c5-r3-c1">Spectre-07</td>
              <td id="c5-r3-c2" colspan="2">Hybrid Support (11,100)</td>
              <td id="c5-r3-c4">A</td>
            </tr>
          </tbody>
          <tfoot id="c5-tfoot">
            <tr id="c5-foot-row">
              <td id="c5-tf-1">Squad Total</td>
              <td id="c5-tf-2" colspan="2">35,330 Combined</td>
              <td id="c5-tf-4">Clear</td>
            </tr>
          </tfoot>
        </table>
      </div>
    </div>`,
  ),
  toggles: [
    {
      id: 'c5-separate',
      label: 'border-collapse: separate',
      apply(doc, active) {
        doc.getElementById('c5-table')?.classList.toggle('separate', active);
      },
    },
    {
      id: 'c5-toggle-colspan',
      label: 'Expand Footer colspan=3',
      apply(doc, active) {
        const cell = doc.getElementById('c5-tf-2');
        const tail = doc.getElementById('c5-tf-4');
        if (cell !== null && tail !== null) {
          cell.setAttribute('colspan', active ? '3' : '2');
          if (active) tail.setAttribute('hidden', '');
          else tail.removeAttribute('hidden');
        }
      },
    },
  ],
  verify(ctx) {
    const r1c4 = ctx.document.getElementById('c5-r1-c4')?.getBoundingClientRect();
    const r1c1 = ctx.document.getElementById('c5-r1-c1')?.getBoundingClientRect();
    const r3c2 = ctx.document.getElementById('c5-r3-c2')?.getBoundingClientRect();
    const r1c2 = ctx.document.getElementById('c5-r1-c2')?.getBoundingClientRect();
    return [
      {
        id: 'c5-rowspan-height',
        label: 'rowspan="2" cell is taller than single-row cell',
        passed: r1c4 !== undefined && r1c1 !== undefined && r1c4.height > r1c1.height * 1.4,
        severity: 'high',
        detail: `rowspanCell=${r1c4?.height ?? 0}px vs singleCell=${r1c1?.height ?? 0}px`,
      },
      {
        id: 'c5-colspan-width',
        label: 'colspan="2" cell is wider than single-column cell',
        passed: r3c2 !== undefined && r1c2 !== undefined && r3c2.width > r1c2.width * 1.4,
        severity: 'high',
        detail: `colspanCell=${r3c2?.width ?? 0}px vs singleCell=${r1c2?.width ?? 0}px`,
      },
    ];
  },
};
