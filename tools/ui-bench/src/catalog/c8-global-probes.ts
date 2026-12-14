import type { BenchCase } from '../harness/types.ts';
import { wrapBenchHtml } from './shared-styles.ts';

export const C8_GLOBAL_PROBES: BenchCase = {
  id: 'C8-global-probes',
  title: 'C8: Non-Portable Probes & Global Attribute Boundaries',
  summary:
    'Probes portableCheck=false elements (dialog, legend, svg, meter, custom x-blitz-badge) plus inert, tabindex, ARIA, and data-ui-* hooks.',
  category: 'catalog',
  group: 'C8',
  tags: ['dialog', 'legend', 'svg', 'meter', 'x-blitz-badge'],
  attributes: [
    'inert',
    'tabindex',
    'aria-label',
    'aria-labelledby',
    'aria-live',
    'aria-hidden',
    'data-ui-action',
    'data-ui-setting',
    'data-framework-island',
  ],
  portableCheck: false,
  width: 660,
  height: 440,
  html: wrapBenchHtml(
    'C8 Global & Boundary Probes',
    `
      fieldset { border: 1px solid #30363d; border-radius: 8px; padding: 10px; background: #161b22; }
      legend { padding: 0 6px; color: #f2cc60; font-weight: 700; }
      meter { width: 180px; height: 16px; }
      x-blitz-badge {
        display: inline-block;
        padding: 4px 10px;
        border-radius: 999px;
        background: #8957e5;
        color: #ffffff;
        font-weight: 700;
        font-size: 12px;
      }
      dialog {
        background: #161b22;
        color: #e6edf3;
        border: 2px solid #58a6ff;
        border-radius: 10px;
        padding: 14px;
      }
      .inert-zone {
        padding: 8px;
        border: 1px solid #30363d;
        border-radius: 6px;
        background: #0f1622;
      }
      .probe-btn {
        background: #238636;
        color: #fff;
        border: 0;
        border-radius: 5px;
        padding: 5px 10px;
      }
    `,
    `<div class="bench-shell" id="c8-root" data-framework-island="probe-island">
      <fieldset id="c8-fieldset" data-ui-part="legend-fieldset">
        <legend id="c8-legend">Legend Tag (Missing from UI_AUTHORING_PROFILE)</legend>
        <div class="bench-row">
          <svg id="c8-svg" width="52" height="52" viewBox="0 0 52 52" aria-label="Vector Shield">
            <polygon points="26,3 48,14 44,38 26,49 8,38 4,14" fill="#1f6feb" stroke="#f2cc60" stroke-width="3"></polygon>
            <circle cx="26" cy="26" r="9" fill="#3fb950"></circle>
          </svg>
          <div>
            <div><meter id="c8-meter" min="0" max="100" low="30" high="80" optimum="90" value="72">72%</meter></div>
            <div style="margin-top:6px;">
              <x-blitz-badge id="c8-custom" data-ui-setting="badge-tier">CUSTOM ELEMENT</x-blitz-badge>
            </div>
          </div>
        </div>
      </fieldset>

      <div class="inert-zone" id="c8-inert-zone" data-ui-part="inert-zone" aria-live="polite">
        <span id="c8-inert-label">Interactive Zone (toggle inert to lock)</span>
        <button class="probe-btn" id="c8-inert-btn" tabindex="0" data-ui-action="ping">Action Button</button>
      </div>

      <dialog id="c8-dialog" data-ui-part="native-dialog" aria-labelledby="c8-dialog-title">
        <div id="c8-dialog-title"><strong>Native &lt;dialog&gt; Modal Probe</strong></div>
        <p>Tests showModal() top-layer rendering &amp; backdrop hit-test.</p>
      </dialog>
    </div>`,
  ),
  toggles: [
    {
      id: 'c8-open-dialog',
      label: 'dialog.showModal()',
      apply(doc, active) {
        const dlg = doc.getElementById('c8-dialog') as HTMLDialogElement | null;
        if (dlg === null) return;
        if (active) {
          if (typeof dlg.showModal === 'function' && !dlg.open) {
            try {
              dlg.showModal();
            } catch {
              dlg.setAttribute('open', '');
            }
          } else {
            dlg.setAttribute('open', '');
          }
        } else if (typeof dlg.close === 'function' && dlg.open) {
          dlg.close();
        } else {
          dlg.removeAttribute('open');
        }
      },
    },
    {
      id: 'c8-inert',
      label: 'inert on zone',
      apply(doc, active) {
        const zone = doc.getElementById('c8-inert-zone');
        if (zone !== null) {
          if (active) zone.setAttribute('inert', '');
          else zone.removeAttribute('inert');
        }
      },
    },
    {
      id: 'c8-meter-low',
      label: '<meter value="18">',
      apply(doc, active) {
        const meter = doc.getElementById('c8-meter');
        if (meter !== null) meter.setAttribute('value', active ? '18' : '72');
      },
    },
  ],
  verify(ctx) {
    const svgRect = ctx.document.getElementById('c8-svg')?.getBoundingClientRect();
    const customRect = ctx.document.getElementById('c8-custom')?.getBoundingClientRect();
    const legendRect = ctx.document.getElementById('c8-legend')?.getBoundingClientRect();
    return [
      {
        id: 'c8-svg-box',
        label: '<svg> element lays out at 52x52',
        passed:
          svgRect !== undefined &&
          Math.abs(svgRect.width - 52) <= 4 &&
          Math.abs(svgRect.height - 52) <= 4,
        severity: 'high',
        detail: `svg=${svgRect?.width ?? 0}x${svgRect?.height ?? 0}`,
      },
      {
        id: 'c8-custom-element-box',
        label: 'Custom element <x-blitz-badge> participates in layout',
        passed: customRect !== undefined && customRect.width > 40 && customRect.height > 12,
        severity: 'medium',
        detail: `custom=${customRect?.width ?? 0}x${customRect?.height ?? 0}`,
      },
      {
        id: 'c8-legend-box',
        label: '<legend> inside <fieldset> lays out with non-zero size',
        passed: legendRect !== undefined && legendRect.width > 40 && legendRect.height > 10,
        severity: 'medium',
        detail: `legend=${legendRect?.width ?? 0}x${legendRect?.height ?? 0}`,
      },
    ];
  },
};
