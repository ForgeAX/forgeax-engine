import { wrapBenchHtml } from '../catalog/shared-styles.ts';
import type { BenchCase } from '../harness/types.ts';

const S13_SETTINGS_CENTER: BenchCase = {
  id: 'S13-settings-center',
  title: 'S13: Full Game Settings Center (Validity, Select, Range & Reset)',
  summary:
    'Exercises nested <select>/<optgroup>, <input type=range>, <input type=number>, reportValidity() bubble, and form.reset() state restoration.',
  category: 'scenario',
  group: 'ZC',
  tags: ['form', 'fieldset', 'label', 'input', 'select', 'optgroup', 'option', 'button', 'output'],
  portableCheck: true,
  width: 680,
  height: 440,
  stressFrames: 6,
  html: wrapBenchHtml(
    'S13 Settings Center',
    `
      .settings-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
      fieldset { border: 1px solid #30363d; border-radius: 8px; padding: 10px; margin: 0; background: #161b22; }
      .row { display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px; gap: 8px; }
      input, select, button { background: #0d1117; color: #e6edf3; border: 1px solid #30363d; border-radius: 5px; padding: 4px 8px; }
    `,
    `<div class="bench-shell" id="s13-root">
      <form id="s13-form" data-ui-part="settings-form">
        <div class="settings-grid">
          <fieldset>
            <div class="row"><label for="s13-name">Profile Name</label><input id="s13-name" type="text" value="DefaultPilot" required></div>
            <div class="row"><label for="s13-fov">Field of View</label><input id="s13-fov" type="number" min="60" max="120" value="90"></div>
            <div class="row"><label for="s13-vol">Master Volume</label><input id="s13-vol" type="range" min="0" max="100" value="80"><output id="s13-vol-out">80</output></div>
          </fieldset>
          <fieldset>
            <div class="row">
              <label for="s13-quality">Graphics Preset</label>
              <select id="s13-quality">
                <optgroup label="Standard"><option value="low">Low</option><option value="med">Medium</option></optgroup>
                <optgroup label="High End"><option value="high" selected>High</option><option value="ultra">Ultra</option></optgroup>
              </select>
            </div>
            <div class="row"><label><input id="s13-vsync" type="checkbox" checked> V-Sync Enabled</label></div>
            <div class="row"><button id="s13-reset" type="reset">Reset Defaults</button></div>
          </fieldset>
        </div>
      </form>
    </div>`,
  ),
  step(ctx) {
    const name = ctx.document.getElementById('s13-name') as HTMLInputElement | null;
    const fov = ctx.document.getElementById('s13-fov') as HTMLInputElement | null;
    const form = ctx.document.getElementById('s13-form') as HTMLFormElement | null;
    if (ctx.frameIndex === 2 && name !== null && fov !== null) {
      name.value = '';
      fov.value = '150';
      if (typeof name.reportValidity === 'function') name.reportValidity();
    } else if (ctx.frameIndex === 4 && form !== null && typeof form.reset === 'function') {
      form.reset();
    }
  },
  verify(ctx) {
    const name = ctx.document.getElementById('s13-name') as HTMLInputElement | null;
    const fov = ctx.document.getElementById('s13-fov') as HTMLInputElement | null;
    return [
      {
        id: 's13-form-reset-restores',
        label: 'form.reset() restores text and number defaults after invalid mutation',
        passed: name?.value === 'DefaultPilot' && fov?.value === '90',
        severity: 'high',
        detail: `name="${name?.value ?? ''}", fov="${fov?.value ?? ''}"`,
      },
    ];
  },
};

const S14_MODAL_STACK_INERT: BenchCase = {
  id: 'S14-modal-stack-inert',
  title: 'S14: 4-Layer Modal Stack + Inert Backdrop + Fixed Fatal Overlay',
  summary:
    'Stacks 4 nested modal layers with inert background locking and a position: fixed fatal alert verifying top-layer hit isolation.',
  category: 'scenario',
  group: 'ZC',
  tags: ['div', 'button', 'section'],
  portableCheck: true,
  width: 680,
  height: 440,
  stressFrames: 6,
  html: wrapBenchHtml(
    'S14 4-Layer Modal Stack',
    `
      #s14-backdrop { padding: 16px; }
      .modal-layer {
        position: fixed;
        inset: 0;
        display: flex;
        align-items: center;
        justify-content: center;
        background: rgba(9, 13, 20, 0.55);
      }
      .modal-card {
        width: 300px;
        padding: 14px;
        border-radius: 10px;
        background: #161b22;
        border: 2px solid #58a6ff;
      }
      #s14-fatal-card { border-color: #f85149; background: #261419; }
      .btn { padding: 6px 12px; border-radius: 6px; border: 0; background: #238636; color: #fff; font-weight: 700; }
    `,
    `<div class="bench-shell" id="s14-root">
      <div id="s14-backdrop" inert data-ui-part="inert-backdrop">
        <button class="btn" id="s14-bg-btn">Blocked Background Action</button>
      </div>
      <div class="modal-layer" id="s14-m1" style="z-index:10;"><div class="modal-card">Modal Layer 1</div></div>
      <div class="modal-layer" id="s14-m2" style="z-index:20;"><div class="modal-card">Modal Layer 2</div></div>
      <div class="modal-layer" id="s14-m3" style="z-index:30;"><div class="modal-card">Modal Layer 3</div></div>
      <div class="modal-layer" id="s14-m4" style="z-index:40;">
        <div class="modal-card" id="s14-fatal-card" data-ui-part="fatal-modal">
          <strong>Fatal Network Disconnect (Layer 4)</strong>
          <p>All underlying layers are locked.</p>
          <button class="btn" id="s14-reconnect-btn" data-ui-part="reconnect-btn">Reconnect</button>
        </div>
      </div>
    </div>`,
  ),
  verify(ctx) {
    const btn = ctx.document.getElementById('s14-reconnect-btn');
    const rect = btn?.getBoundingClientRect();
    let hitId = 'null';
    if (rect !== undefined && rect.width > 0) {
      hitId =
        ctx.ui
          .elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
          ?.getAttribute('id') ?? 'null';
    }
    const bgBtn = ctx.document.getElementById('s14-bg-btn');
    const bgRect = bgBtn?.getBoundingClientRect();
    let bgHit = 'null';
    if (bgRect !== undefined && bgRect.width > 0) {
      bgHit =
        ctx.ui.elementFromPoint(bgRect.left + 8, bgRect.top + 8)?.getAttribute('id') ?? 'null';
    }
    return [
      {
        id: 's14-top-modal-hit',
        label: 'Layer 4 reconnect button receives top-layer hit test',
        passed: hitId === 's14-reconnect-btn',
        severity: 'high',
        detail: `hitId=${hitId}`,
      },
      {
        id: 's14-bg-occluded',
        label: 'Background button under inert + 4 modals is occluded from pointer hits',
        passed: bgHit !== 's14-bg-btn',
        severity: 'high',
        detail: `bgHit=${bgHit}`,
      },
    ];
  },
};

const S15_FOCUS_MAZE: BenchCase = {
  id: 'S15-focus-maze',
  title: 'S15: Keyboard/Gamepad Focus Maze & Focused-Node Removal',
  summary:
    'Traverses tabindex=0/-1 nodes via Tab keys, then removes the currently focused button from DOM to verify focus reconciliation.',
  category: 'scenario',
  group: 'ZC',
  tags: ['div', 'button'],
  portableCheck: true,
  width: 640,
  height: 380,
  stressFrames: 6,
  html: wrapBenchHtml(
    'S15 Focus Maze',
    `
      .maze { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; }
      .node {
        padding: 14px;
        border-radius: 8px;
        background: #161b22;
        border: 2px solid #30363d;
        color: #e6edf3;
        font-weight: 700;
      }
      .node:focus, .node:focus-visible { border-color: #f2cc60; outline: 2px solid #58a6ff; }
    `,
    `<div class="bench-shell" id="s15-root">
      <div class="maze" id="s15-maze" data-ui-part="focus-maze">
        <button class="node" id="s15-n1" tabindex="0">Node 1</button>
        <button class="node" id="s15-n2" tabindex="-1">Skip (-1)</button>
        <button class="node" id="s15-n3" tabindex="0">Node 3 (Will Remove)</button>
        <button class="node" id="s15-n4" tabindex="0">Node 4</button>
        <button class="node" id="s15-n5" disabled>Disabled</button>
        <button class="node" id="s15-n6" tabindex="0">Node 6</button>
      </div>
    </div>`,
  ),
  step(ctx) {
    if (ctx.frameIndex === 1) {
      const n3 = ctx.document.getElementById('s15-n3') as HTMLElement | null;
      n3?.focus();
    } else if (ctx.frameIndex === 3) {
      ctx.document.getElementById('s15-n3')?.remove();
    } else if (ctx.frameIndex === 4) {
      ctx.ui.input.key({ type: 'keydown', key: 'Tab', code: 'Tab' });
      ctx.ui.input.key({ type: 'keyup', key: 'Tab', code: 'Tab' });
    }
  },
  verify(ctx) {
    const active = ctx.document.activeElement;
    const removedStillActive = active?.getAttribute('id') === 's15-n3';
    return [
      {
        id: 's15-removed-focus-reconciled',
        label: 'Removing focused node clears/reconciles activeElement safely',
        passed: !removedStillActive,
        severity: 'high',
        detail: `activeElement=${active?.getAttribute('id') ?? active?.tagName ?? 'null'}`,
      },
    ];
  },
};

const S16_DUAL_STICK_TOUCH: BenchCase = {
  id: 'S16-dual-stick-touch',
  title: 'S16: Dual-Stick Mobile Controls (touch-action + cancel preserveFocus)',
  summary:
    'Combines touch-action: none virtual joystick with touch-action: pan-y ability list and verifies ui.input.cancel({ preserveFocus: true }).',
  category: 'scenario',
  group: 'ZC',
  tags: ['div', 'button', 'input'],
  portableCheck: true,
  width: 680,
  height: 400,
  stressFrames: 6,
  html: wrapBenchHtml(
    'S16 Dual-Stick Mobile Touch',
    `
      .arena { display: grid; grid-template-columns: 200px 1fr 200px; gap: 12px; height: 340px; }
      #s16-stick-left, #s16-stick-right {
        touch-action: none;
        background: #161b22;
        border: 2px solid #58a6ff;
        border-radius: 16px;
        display: flex;
        align-items: center;
        justify-content: center;
        font-weight: 700;
      }
      #s16-ability-feed {
        touch-action: pan-y;
        overflow-y: auto;
        background: #0b0f17;
        border: 1px solid #30363d;
        border-radius: 8px;
        padding: 8px;
      }
      #s16-chat-input { width: 100%; padding: 6px; margin-bottom: 8px; background: #161b22; color: #fff; border: 1px solid #30363d; border-radius: 5px; }
    `,
    `<div class="bench-shell" id="s16-root">
      <div class="arena">
        <div id="s16-stick-left" data-ui-part="stick-left">Left Stick (none)</div>
        <div id="s16-ability-feed" data-ui-part="ability-feed">
          <input id="s16-chat-input" type="text" value="Hold focus during pointer cancel">
          <div style="height:420px;color:#8b949e;">Scrollable pan-y ability log</div>
        </div>
        <div id="s16-stick-right" data-ui-part="stick-right">Right Stick (none)</div>
      </div>
    </div>`,
  ),
  setup(doc) {
    // Virtual joystick prevents default pointerdown so touching it does not blur active chat input.
    doc.getElementById('s16-stick-left')?.addEventListener('pointerdown', (event) => {
      event.preventDefault();
    });
  },
  step(ctx) {
    if (ctx.frameIndex === 1) {
      const input = ctx.document.getElementById('s16-chat-input') as HTMLElement | null;
      input?.focus();
    } else if (ctx.frameIndex === 2) {
      ctx.ui.input.pointer({ phase: 'down', x: 80, y: 180, pointerId: 1, pointerType: 'touch' });
      ctx.ui.input.pointer({ phase: 'move', x: 110, y: 195, pointerId: 1, pointerType: 'touch' });
    } else if (ctx.frameIndex === 4) {
      ctx.ui.input.cancel({ preserveFocus: true });
    }
  },
  verify(ctx) {
    const activeId = ctx.document.activeElement?.getAttribute('id') ?? 'null';
    return [
      {
        id: 's16-preserve-focus-on-cancel',
        label: 'ui.input.cancel({ preserveFocus: true }) retains focused input',
        passed: activeId === 's16-chat-input',
        severity: 'high',
        detail: `activeElement=${activeId}`,
      },
    ];
  },
};

const S17_I18N_RTL_SWAP: BenchCase = {
  id: 'S17-i18n-rtl-swap',
  title: 'S17: 4-Language + RTL Live Hot-Swap Preserving Draft & Focus',
  summary:
    'Cycles zh-CN, en, long fr, and ar (dir="rtl") live copy while verifying that active input draft text and focus survive locale changes.',
  category: 'scenario',
  group: 'ZC',
  tags: ['div', 'h2', 'p', 'input', 'button'],
  portableCheck: true,
  width: 640,
  height: 360,
  stressFrames: 8,
  html: wrapBenchHtml(
    'S17 I18N & RTL Live Swap',
    `
      .i18n-card { background: #161b22; border: 1px solid #30363d; border-radius: 8px; padding: 14px; display: flex; flex-direction: column; gap: 10px; }
      #s17-draft { width: 100%; padding: 7px 10px; background: #0d1117; color: #e6edf3; border: 1px solid #58a6ff; border-radius: 6px; }
      .actions { display: flex; gap: 8px; justify-content: flex-end; }
      .btn { padding: 6px 12px; border-radius: 6px; border: 0; background: #1f6feb; color: #fff; }
    `,
    `<div class="bench-shell" id="s17-root" dir="ltr" lang="en">
      <div class="i18n-card" data-ui-part="i18n-card">
        <h2 id="s17-title">Guild Recruitment Notice</h2>
        <p id="s17-desc">Switch locales live without losing your typed draft or cursor focus.</p>
        <input id="s17-draft" type="text" value="Draft-Alpha-99">
        <div class="actions">
          <button class="btn" id="s17-save">Save</button>
          <button class="btn" id="s17-cancel">Cancel</button>
        </div>
      </div>
    </div>`,
  ),
  step(ctx) {
    const locales = [
      { lang: 'zh-CN', dir: 'ltr', title: '公会招募公告', desc: '实时切换多语言并保留草稿。' },
      {
        lang: 'fr',
        dir: 'ltr',
        title: 'Avis de recrutement de guilde intergalactique',
        desc: 'Changement de langue en direct avec texte plus long pour tester le retour à la ligne.',
      },
      {
        lang: 'ar',
        dir: 'rtl',
        title: 'إعلان تجنيد النقابة',
        desc: 'تبديل اللغة مع اتجاه من اليمين إلى اليسار.',
      },
      {
        lang: 'en',
        dir: 'ltr',
        title: 'Guild Recruitment Notice',
        desc: 'Restored English layout.',
      },
    ];
    const draft = ctx.document.getElementById('s17-draft') as HTMLInputElement | null;
    if (ctx.frameIndex === 1 && draft !== null) {
      draft.focus();
      draft.value = 'Unsaved-Squad-Invite';
    }
    const loc = locales[(ctx.frameIndex - 1) % locales.length];
    if (loc === undefined) return;
    const root = ctx.document.getElementById('s17-root');
    const title = ctx.document.getElementById('s17-title');
    const desc = ctx.document.getElementById('s17-desc');
    if (root !== null) {
      root.setAttribute('lang', loc.lang);
      root.setAttribute('dir', loc.dir);
    }
    if (title !== null) title.textContent = loc.title;
    if (desc !== null) desc.textContent = loc.desc;
  },
  verify(ctx) {
    const draft = ctx.document.getElementById('s17-draft') as HTMLInputElement | null;
    const focused = ctx.document.activeElement?.getAttribute('id') === 's17-draft';
    return [
      {
        id: 's17-draft-and-focus-preserved',
        label: 'Draft text and focus survive 4-language + RTL hot-swap',
        passed: draft?.value === 'Unsaved-Squad-Invite' && focused,
        severity: 'high',
        detail: `value="${draft?.value ?? ''}", focused=${focused}`,
      },
    ];
  },
};

const S18_TICKET_EDITOR: BenchCase = {
  id: 'S18-ticket-editor',
  title: 'S18: Guild Notice & Ticket Editor (Overflow Input + Textarea)',
  summary:
    'Exercises overflowing single-line <input>, multiline required <textarea>, ui.input.text() typing, and beforeinput/input event flow.',
  category: 'scenario',
  group: 'ZC',
  tags: ['form', 'input', 'textarea', 'button'],
  portableCheck: true,
  width: 640,
  height: 380,
  stressFrames: 6,
  html: wrapBenchHtml(
    'S18 Guild Ticket Editor',
    `
      .editor { display: flex; flex-direction: column; gap: 10px; }
      input, textarea { width: 100%; background: #161b22; color: #e6edf3; border: 1px solid #30363d; border-radius: 6px; padding: 8px; font-family: inherit; }
      textarea { min-height: 150px; }
    `,
    `<div class="bench-shell" id="s18-root">
      <form class="editor" id="s18-form" data-ui-part="ticket-form">
        <input id="s18-subject" type="text" value="Urgent raid loot distribution issue on sector 9 overflow subject line check">
        <textarea id="s18-body" required placeholder="Describe the issue..."></textarea>
        <button id="s18-submit" type="submit">Submit Ticket</button>
      </form>
    </div>`,
  ),
  step(ctx) {
    const body = ctx.document.getElementById('s18-body') as HTMLTextAreaElement | null;
    if (ctx.frameIndex === 1 && body !== null) {
      body.focus();
      ctx.ui.input.text('Line 1: Raid boss dropped duplicate key.');
    } else if (ctx.frameIndex === 3 && body !== null) {
      ctx.ui.input.key({ type: 'keydown', key: 'Enter', code: 'Enter' });
      ctx.ui.input.text('Line 2: Please verify inventory log.');
    }
  },
  verify(ctx) {
    const body = ctx.document.getElementById('s18-body') as HTMLTextAreaElement | null;
    const valid = body !== null && body.value.length > 10 && body.checkValidity();
    return [
      {
        id: 's18-textarea-typing-valid',
        label: 'ui.input.text() populates multiline <textarea> and satisfies required validity',
        passed: valid,
        severity: 'high',
        detail: `len=${body?.value.length ?? 0}, valid=${body?.checkValidity() ?? false}`,
      },
    ];
  },
};

export const ZONE_C_SCENARIOS: readonly BenchCase[] = [
  S13_SETTINGS_CENTER,
  S14_MODAL_STACK_INERT,
  S15_FOCUS_MAZE,
  S16_DUAL_STICK_TOUCH,
  S17_I18N_RTL_SWAP,
  S18_TICKET_EDITOR,
];
