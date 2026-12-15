import type { BenchCase } from '../harness/types.ts';
import { wrapBenchHtml } from './shared-styles.ts';

export const C6_FORMS_CONTROLS: BenchCase = {
  id: 'C6-forms-controls',
  title: 'C6: Forms, All 14 Input Types & Native Controls',
  summary:
    'Exercises form, fieldset, label, all 14 input types, textarea, select, optgroup, option, button, output, and progress with disabled/readonly/validity/reset toggles.',
  category: 'catalog',
  group: 'C6',
  tags: [
    'form',
    'fieldset',
    'label',
    'input',
    'textarea',
    'select',
    'optgroup',
    'option',
    'button',
    'output',
    'progress',
  ],
  inputTypes: [
    'text',
    'search',
    'email',
    'url',
    'tel',
    'password',
    'number',
    'range',
    'checkbox',
    'radio',
    'button',
    'submit',
    'reset',
    'hidden',
  ],
  attributes: [
    'type',
    'value',
    'min',
    'max',
    'step',
    'required',
    'disabled',
    'readonly',
    'checked',
    'placeholder',
    'for',
    'name',
  ],
  portableCheck: true,
  width: 720,
  height: 560,
  html: wrapBenchHtml(
    'C6 Forms & All 14 Input Types',
    `
      form { display: flex; flex-direction: column; gap: 8px; }
      fieldset {
        border: 1px solid #30363d;
        border-radius: 8px;
        padding: 10px;
        margin: 0;
        background: #161b22;
      }
      .grid-2 { display: grid; grid-template-columns: 1fr 1fr; gap: 8px 12px; }
      .field { display: flex; flex-direction: column; gap: 3px; }
      label { font-size: 11px; color: #8b949e; }
      input, select, textarea, button {
        font-family: inherit;
        font-size: 12px;
        color: #e6edf3;
        background: #0d1117;
        border: 1px solid #30363d;
        border-radius: 5px;
        padding: 4px 7px;
      }
      button, input[type="button"], input[type="submit"], input[type="reset"] {
        background: #21262d;
        cursor: pointer;
      }
      .inline-controls { display: flex; gap: 12px; align-items: center; flex-wrap: wrap; }
      progress { width: 160px; height: 14px; }
      output { color: #3fb950; font-weight: 700; }
    `,
    `<div class="bench-shell" id="c6-root">
      <form id="c6-form" data-ui-part="controls-form">
        <fieldset id="c6-fs-text" data-ui-part="fs-text">
          <div class="grid-2">
            <div class="field">
              <label for="c6-in-text">text (required)</label>
              <input id="c6-in-text" name="callsign" type="text" value="Commander" required>
            </div>
            <div class="field">
              <label for="c6-in-search">search</label>
              <input id="c6-in-search" name="q" type="search" placeholder="Search loadout">
            </div>
            <div class="field">
              <label for="c6-in-email">email</label>
              <input id="c6-in-email" name="contact" type="email" value="pilot@example.com">
            </div>
            <div class="field">
              <label for="c6-in-url">url</label>
              <input id="c6-in-url" name="site" type="url" value="https://example.com">
            </div>
            <div class="field">
              <label for="c6-in-tel">tel</label>
              <input id="c6-in-tel" name="phone" type="tel" value="+1-555-0199">
            </div>
            <div class="field">
              <label for="c6-in-pass">masked field</label>
              <input id="c6-in-pass" name="pin" type="password" placeholder="Enter PIN">
            </div>
            <div class="field">
              <label for="c6-in-number">number (0..100)</label>
              <input id="c6-in-number" name="fov" type="number" min="0" max="100" step="5" value="75">
            </div>
            <div class="field">
              <label for="c6-in-range">range (0..100)</label>
              <input id="c6-in-range" name="volume" type="range" min="0" max="100" value="65">
            </div>
          </div>
          <input id="c6-in-hidden" name="buildRev" type="hidden" value="rev-42">
        </fieldset>

        <fieldset id="c6-fs-choice" data-ui-part="fs-choice">
          <div class="inline-controls">
            <label><input id="c6-in-checkbox" type="checkbox" checked> Auto-Reload</label>
            <label><input id="c6-in-radio-a" name="mode" type="radio" value="perf" checked> Performance</label>
            <label><input id="c6-in-radio-b" name="mode" type="radio" value="qual"> Quality</label>
            <select id="c6-select" name="region" data-ui-part="region-select">
              <optgroup label="Americas">
                <option value="us-west" selected>US West</option>
                <option value="us-east">US East</option>
              </optgroup>
              <optgroup label="Asia">
                <option value="ap-east">Tokyo</option>
                <option value="ap-south">Singapore</option>
              </optgroup>
            </select>
            <progress id="c6-progress" value="65" max="100"></progress>
            <output id="c6-output" for="c6-in-range">65%</output>
          </div>
        </fieldset>

        <fieldset id="c6-fs-actions" data-ui-part="fs-actions">
          <div class="field">
            <label for="c6-textarea">Mission Notes (&lt;textarea&gt;)</label>
            <textarea id="c6-textarea" rows="2">Ready for deployment.</textarea>
          </div>
          <div class="inline-controls" style="margin-top:8px;">
            <input id="c6-in-button" type="button" value="Ping">
            <input id="c6-in-submit" type="submit" value="Apply">
            <input id="c6-in-reset" type="reset" value="Reset">
            <button id="c6-button" type="button">Native &lt;button&gt;</button>
          </div>
        </fieldset>
      </form>
    </div>`,
  ),
  toggles: [
    {
      id: 'c6-disabled',
      label: 'disabled on <fieldset>',
      apply(doc, active) {
        const fs = doc.getElementById('c6-fs-text');
        if (fs !== null) {
          if (active) fs.setAttribute('disabled', '');
          else fs.removeAttribute('disabled');
        }
      },
    },
    {
      id: 'c6-readonly',
      label: 'readonly on text/textarea',
      apply(doc, active) {
        for (const id of ['c6-in-text', 'c6-textarea']) {
          const el = doc.getElementById(id);
          if (el !== null) {
            if (active) el.setAttribute('readonly', '');
            else el.removeAttribute('readonly');
          }
        }
      },
    },
    {
      id: 'c6-indeterminate',
      label: 'checkbox.indeterminate',
      apply(doc, active) {
        const cb = doc.getElementById('c6-in-checkbox') as HTMLInputElement | null;
        if (cb !== null) cb.indeterminate = active;
      },
    },
    {
      id: 'c6-invalid',
      label: 'Clear required + reportValidity()',
      apply(doc, active) {
        const input = doc.getElementById('c6-in-text') as HTMLInputElement | null;
        if (input === null) return;
        input.value = active ? '' : 'Commander';
        if (active && typeof input.reportValidity === 'function') {
          input.reportValidity();
        }
      },
    },
    {
      id: 'c6-reset',
      label: 'form.reset()',
      apply(doc, active) {
        if (!active) return;
        const form = doc.getElementById('c6-form') as HTMLFormElement | null;
        if (form !== null && typeof form.reset === 'function') form.reset();
      },
    },
  ],
  verify(ctx) {
    const form = ctx.document.getElementById('c6-form') as HTMLFormElement | null;
    const textInput = ctx.document.getElementById('c6-in-text') as HTMLInputElement | null;
    const hiddenInput = ctx.document.getElementById('c6-in-hidden');
    const hiddenRect = hiddenInput?.getBoundingClientRect();
    let validityWorks = false;
    if (textInput !== null) {
      const prev = textInput.value;
      textInput.value = '';
      validityWorks = textInput.checkValidity() === false;
      textInput.value = prev;
    }
    return [
      {
        id: 'c6-hidden-zero-box',
        label: '<input type="hidden"> occupies 0x0 layout box',
        passed: hiddenRect !== undefined && hiddenRect.width === 0 && hiddenRect.height === 0,
        severity: 'high',
        detail: `hidden rect=${hiddenRect?.width ?? -1}x${hiddenRect?.height ?? -1}`,
      },
      {
        id: 'c6-constraint-validity',
        label: 'Required <input> reports invalid when empty',
        passed: form !== null && validityWorks,
        severity: 'high',
        detail: `validityWorks=${validityWorks}`,
      },
    ];
  },
};
