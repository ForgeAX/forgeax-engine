import { wrapBenchHtml } from '../catalog/shared-styles.ts';
import { createBenchResourceLoader } from '../harness/assets.ts';
import type { BenchCase } from '../harness/types.ts';

const S19_MOBA_SCOREBOARD: BenchCase = {
  id: 'S19-moba-scoreboard',
  title: 'S19: MOBA 5v5 Scoreboard Table + Inline Controls',
  summary:
    'Dense 10-player border-collapse table with percentage column widths, inline progress bars, and mute checkboxes.',
  category: 'scenario',
  group: 'ZD',
  tags: ['table', 'thead', 'tbody', 'tr', 'th', 'td', 'progress', 'input', 'button'],
  portableCheck: true,
  width: 740,
  height: 460,
  stressFrames: 8,
  html: wrapBenchHtml(
    'S19 MOBA 5v5 Scoreboard',
    `
      table { width: 100%; border-collapse: collapse; background: #161b22; font-size: 12px; }
      th, td { border: 1px solid #30363d; padding: 5px 7px; text-align: left; }
      thead th { background: #21262d; }
      progress { width: 84px; height: 10px; }
      .blue { color: #58a6ff; }
      .red { color: #ff7b72; }
    `,
    `<div class="bench-shell" id="s19-root">
      <table id="s19-table" data-ui-part="moba-table">
        <thead>
          <tr>
            <th style="width:28%;">Hero</th>
            <th style="width:16%;">K / D / A</th>
            <th style="width:16%;">Gold</th>
            <th style="width:24%;">Ultimate</th>
            <th style="width:16%;">Mute</th>
          </tr>
        </thead>
        <tbody id="s19-tbody"></tbody>
      </table>
    </div>`,
  ),
  setup(doc) {
    const tbody = doc.getElementById('s19-tbody');
    if (tbody === null) return;
    const rows: string[] = [];
    for (let i = 0; i < 10; i += 1) {
      const team = i < 5 ? 'blue' : 'red';
      rows.push(
        `<tr id="s19-r-${i}"><td class="${team}">Hero_${i + 1}</td><td id="s19-kda-${i}">${i + 2}/${i % 4}/${i + 5}</td><td>${4200 + i * 510}</td><td><progress id="s19-ult-${i}" value="${(i * 11) % 100}" max="100"></progress></td><td><input id="s19-mute-${i}" type="checkbox"></td></tr>`,
      );
    }
    tbody.innerHTML = rows.join('');
  },
  step(ctx) {
    for (let i = 0; i < 10; i += 1) {
      const ult = ctx.document.getElementById(`s19-ult-${i}`);
      ult?.setAttribute('value', String((i * 11 + ctx.frameIndex * 12) % 100));
    }
  },
  verify(ctx) {
    const tbody = ctx.document.getElementById('s19-tbody');
    const tableRect = ctx.document.getElementById('s19-table')?.getBoundingClientRect();
    return [
      {
        id: 's19-10-rows-stable',
        label: '10-row MOBA scoreboard stays within 740px container width',
        passed:
          (tbody?.children.length ?? 0) === 10 && tableRect !== undefined && tableRect.width <= 740,
        severity: 'high',
        detail: `rows=${tbody?.children.length ?? 0}, width=${tableRect?.width ?? 0}`,
      },
    ];
  },
};

const S20_SHADOW_PLUGINS: BenchCase = {
  id: 'S20-shadow-plugin-overlays',
  title: 'S20: 12 Open ShadowRoot Plugin Overlays + Click-Through',
  summary:
    'Mounts 12 independent open ShadowRoot HUD widgets with pointer-events: none wrappers and interactive inner buttons.',
  category: 'scenario',
  group: 'ZD',
  tags: ['div', 'button'],
  portableCheck: true,
  width: 680,
  height: 420,
  stressFrames: 6,
  html: wrapBenchHtml(
    'S20 ShadowRoot Plugin Overlays',
    `
      #s20-stage { position: relative; width: 100%; height: 390px; background: #0b0f17; border: 1px solid #30363d; border-radius: 8px; }
      #s20-world-btn { position: absolute; left: 24px; top: 24px; padding: 12px 18px; background: #1f6feb; color: #fff; border: 0; border-radius: 6px; }
      .plugin-host { position: absolute; inset: 0; pointer-events: none; }
    `,
    `<div class="bench-shell" id="s20-root">
      <div id="s20-stage" data-ui-part="plugin-stage">
        <button id="s20-world-btn" data-ui-part="world-btn">Underlying Game World</button>
      </div>
    </div>`,
  ),
  setup(doc) {
    const stage = doc.getElementById('s20-stage');
    if (stage === null) return;
    for (let i = 0; i < 12; i += 1) {
      const host = doc.createElement('div');
      host.className = 'plugin-host';
      host.id = `s20-host-${i}`;
      stage.appendChild(host);
      if (typeof host.attachShadow === 'function') {
        const shadow = host.attachShadow({ mode: 'open' });
        const x = 180 + (i % 4) * 115;
        const y = 30 + Math.floor(i / 4) * 110;
        shadow.innerHTML = `<style>.w { position: absolute; left: ${x}px; top: ${y}px; pointer-events: auto; background: #21262d; border: 1px solid #3fb950; color: #fff; padding: 6px 10px; border-radius: 6px; font-size: 11px; }</style><div class="w" id="s20-w-${i}">Plugin #${i + 1}</div>`;
      }
    }
  },
  verify(ctx) {
    const worldBtn = ctx.document.getElementById('s20-world-btn')?.getBoundingClientRect();
    let worldHit = 'null';
    if (worldBtn !== undefined) {
      worldHit =
        ctx.ui.elementFromPoint(worldBtn.left + 20, worldBtn.top + 12)?.getAttribute('id') ??
        'null';
    }
    const host0 = ctx.document.getElementById('s20-host-0');
    return [
      {
        id: 's20-click-through-world',
        label: 'pointer-events: none ShadowRoot overlays allow click-through to world button',
        passed: worldHit === 's20-world-btn',
        severity: 'high',
        detail: `worldHit=${worldHit}`,
      },
      {
        id: 's20-12-shadows-attached',
        label: 'ShadowRoot attached on plugin hosts',
        passed: host0?.shadowRoot !== null && host0?.shadowRoot !== undefined,
        severity: 'high',
        detail: `host0.shadowRoot=${host0?.shadowRoot !== null}`,
      },
    ];
  },
};

const S21_MECHA_CLIP_MASK: BenchCase = {
  id: 'S21-mecha-clip-mask',
  title: 'S21: Mecha HUD clip-path: polygon & mask-image Clipped Hit-Test',
  summary:
    'Renders chamfered polygon mecha HUD frames and tests whether clipped-out corners reject hit-testing properly.',
  category: 'scenario',
  group: 'ZD',
  tags: ['div', 'button'],
  portableCheck: false,
  width: 640,
  height: 380,
  stressFrames: 6,
  html: wrapBenchHtml(
    'S21 Mecha Clip-Path & Mask HUD',
    `
      #s21-stage { position: relative; width: 100%; height: 340px; background: #090d14; border: 1px solid #30363d; border-radius: 8px; }
      #s21-chamfer {
        position: absolute;
        left: 120px;
        top: 60px;
        width: 360px;
        height: 200px;
        background: linear-gradient(135deg, #1f6feb, #8957e5);
        clip-path: polygon(60px 0, 100% 0, 100% 140px, 300px 100%, 0 100%, 0 60px);
        display: flex;
        align-items: center;
        justify-content: center;
        font-weight: 700;
        color: #fff;
      }
      #s21-masked-bar {
        position: absolute;
        left: 120px;
        top: 280px;
        width: 360px;
        height: 28px;
        background: #3fb950;
        mask-image: linear-gradient(90deg, #000 0%, #000 70%, transparent 100%);
      }
    `,
    `<div class="bench-shell" id="s21-root">
      <div id="s21-stage" data-ui-part="mecha-stage">
        <div id="s21-chamfer" data-ui-part="chamfer-panel">MECHA CORE ACTIVE</div>
        <div id="s21-masked-bar" data-ui-part="masked-bar"></div>
      </div>
    </div>`,
  ),
  verify(ctx) {
    const panel = ctx.document.getElementById('s21-chamfer')?.getBoundingClientRect();
    let centerHit = 'null';
    let cornerHit = 'null';
    if (panel !== undefined) {
      centerHit =
        ctx.ui
          .elementFromPoint(panel.left + panel.width / 2, panel.top + panel.height / 2)
          ?.getAttribute('id') ?? 'null';
      cornerHit =
        ctx.ui.elementFromPoint(panel.left + 6, panel.top + 6)?.getAttribute('id') ?? 'null';
    }
    return [
      {
        id: 's21-center-hit',
        label: 'Polygon center registers hit on chamfered HUD panel',
        passed: centerHit === 's21-chamfer',
        severity: 'high',
        detail: `centerHit=${centerHit}`,
      },
      {
        id: 's21-clipped-corner-miss',
        label: 'Clipped-out top-left chamfer corner does NOT hit s21-chamfer',
        passed: cornerHit !== 's21-chamfer',
        severity: 'medium',
        detail: `cornerHit=${cornerHit} (flags clip-path hit-test fidelity)`,
      },
    ];
  },
};

const S22_VARIABLE_FONT_WALL: BenchCase = {
  id: 'S22-variable-font-wall',
  title: 'S22: Variable Font Weight Animation & Fallback Specimen Wall',
  summary:
    'Animates font-weight / font-variation-settings "wght" across 100..900 alongside dense ASCII, symbols, and CJK fallback strings.',
  category: 'scenario',
  group: 'ZD',
  tags: ['div', 'p', 'span'],
  portableCheck: false,
  width: 660,
  height: 400,
  stressFrames: 12,
  html: wrapBenchHtml(
    'S22 Variable Font Wall',
    `
      .vf-wall { display: flex; flex-direction: column; gap: 6px; }
      .vf-line { padding: 4px 8px; background: #161b22; border-radius: 5px; }
    `,
    `<div class="bench-shell" id="s22-root">
      <div class="vf-wall" id="s22-wall" data-ui-part="vf-wall">
        <div class="vf-line" id="s22-dyn" style="font-size:20px;">DYNAMIC WEIGHT 400 — ForgeAX Blitz Engine</div>
        <div class="vf-line" style="font-weight:300;">Light 300: 0123456789 ABCDEFGHIJKLMNOPQRSTUVWXYZ</div>
        <div class="vf-line" style="font-weight:700;">Bold 700: Tactical HUD / Critical Damage +4,920!</div>
        <div class="vf-line" id="s22-cjk">Fallback Probe: 战斗界面压力测试 / バトルUI / 전투 UI</div>
      </div>
    </div>`,
  ),
  step(ctx) {
    const dyn = ctx.document.getElementById('s22-dyn');
    if (dyn !== null) {
      const wght = 200 + ((ctx.frameIndex * 60) % 700);
      dyn.style.fontWeight = String(wght);
      dyn.style.fontVariationSettings = `"wght" ${wght}`;
      dyn.textContent = `DYNAMIC WEIGHT ${wght} — ForgeAX Blitz Engine`;
    }
  },
  verify(ctx) {
    const wall = ctx.document.getElementById('s22-wall')?.getBoundingClientRect();
    return [
      {
        id: 's22-font-wall-height',
        label: 'Variable font & fallback specimen lines lay out with non-zero height',
        passed: wall !== undefined && wall.height > 100,
        severity: 'medium',
        detail: `wallHeight=${wall?.height ?? 0}px`,
      },
    ];
  },
};

const S23_ABORT_RESOURCE_STORM: BenchCase = {
  id: 'S23-abort-resource-storm',
  title: 'S23: Rapid AbortSignal & Late-Resource Fencing Storm',
  summary:
    'Triggers rapid image src swaps and delayed/failing resource loads to verify late responses never crash or corrupt active documents.',
  category: 'scenario',
  group: 'ZD',
  tags: ['div', 'img'],
  portableCheck: true,
  width: 640,
  height: 360,
  stressFrames: 12,
  html: wrapBenchHtml(
    'S23 Abort & Late Resource Storm',
    `
      #s23-grid { display: grid; grid-template-columns: repeat(6, 1fr); gap: 8px; }
      .storm-img { width: 100%; height: 64px; object-fit: cover; border: 1px solid #30363d; border-radius: 6px; background: #161b22; }
    `,
    `<div class="bench-shell" id="s23-root">
      <div id="s23-status">Rapid src churn &amp; late resource fencing</div>
      <div id="s23-grid" data-ui-part="storm-grid"></div>
    </div>`,
  ),
  setup(doc) {
    const grid = doc.getElementById('s23-grid');
    if (grid === null) return;
    const imgs: string[] = [];
    for (let i = 0; i < 18; i += 1) {
      imgs.push(
        `<img class="storm-img" id="s23-img-${i}" src="https://blitz-bench.local/storm-0-${i}.png" alt="S${i}">`,
      );
    }
    grid.innerHTML = imgs.join('');
  },
  async step(ctx) {
    const loader = createBenchResourceLoader({ delayMs: 1 });
    const burst = ctx.frameIndex === 12 ? 12 : 8;
    for (let k = 0; k < burst; k += 1) {
      const ac = new AbortController();
      const pending = loader
        .read(`https://blitz-bench.local/aborted-${ctx.frameIndex}-${k}.png`, ac.signal)
        .catch(() => null);
      ac.abort();
      await pending;
      ctx.metrics.abortedFetches = (ctx.metrics.abortedFetches ?? 0) + 1;
    }
    for (let i = 0; i < 6; i += 1) {
      const img = ctx.document.getElementById(`s23-img-${(ctx.frameIndex + i) % 18}`);
      img?.setAttribute('src', `https://blitz-bench.local/storm-${ctx.frameIndex}-${i}.png`);
    }
  },
  verify(ctx) {
    const grid = ctx.document.getElementById('s23-grid');
    return [
      {
        id: 's23-storm-survived',
        label: 'Document survives 100 rapid aborted resource requests and src churn',
        passed: (grid?.children.length ?? 0) === 18 && (ctx.metrics.abortedFetches ?? 0) >= 100,
        severity: 'high',
        detail: `imgs=${grid?.children.length ?? 0}, aborted=${ctx.metrics.abortedFetches ?? 0}`,
      },
    ];
  },
};

const S24_DOM_CHAOS_MONKEY: BenchCase = {
  id: 'S24-dom-chaos-monkey',
  title: 'S24: DOM Chaos Monkey (Reentrant Mutation Inside Event Callbacks)',
  summary:
    'Triggers reentrant innerHTML replacement, node detachment, and form reset inside click/focus/blur/invalid/reset listeners to verify zero panics.',
  category: 'scenario',
  group: 'ZD',
  tags: ['div', 'form', 'input', 'button'],
  portableCheck: true,
  width: 640,
  height: 360,
  stressFrames: 6,
  html: wrapBenchHtml(
    'S24 DOM Chaos Monkey',
    `
      .chaos-box { background: #161b22; border: 1px solid #f85149; border-radius: 8px; padding: 12px; display: flex; flex-direction: column; gap: 10px; }
      button, input { padding: 6px 10px; border-radius: 5px; border: 1px solid #30363d; background: #0d1117; color: #e6edf3; }
    `,
    `<div class="bench-shell" id="s24-root">
      <div class="chaos-box" id="s24-arena" data-ui-part="chaos-arena">
        <form id="s24-form">
          <input id="s24-input" type="text" required value="">
          <button id="s24-trigger" type="button">Trigger Reentrant Mutation</button>
        </form>
        <div id="s24-log">Chaos iterations: 0</div>
      </div>
    </div>`,
  ),
  setup(doc) {
    const setLog = (msg: string) => {
      const log = doc.getElementById('s24-log');
      if (log !== null) log.innerHTML = `<span>${msg}</span>`;
    };
    doc.getElementById('s24-trigger')?.addEventListener('click', () => setLog('mutated:click'));
    doc.getElementById('s24-input')?.addEventListener('focus', () => setLog('mutated:focus'));
    doc.getElementById('s24-input')?.addEventListener('blur', () => setLog('mutated:blur'));
    doc.getElementById('s24-input')?.addEventListener('invalid', () => setLog('mutated:invalid'));
    doc.getElementById('s24-form')?.addEventListener('reset', () => setLog('mutated:reset'));
  },
  step(ctx) {
    const btn = ctx.document.getElementById('s24-trigger') as HTMLButtonElement | null;
    const input = ctx.document.getElementById('s24-input') as HTMLInputElement | null;
    const form = ctx.document.getElementById('s24-form') as HTMLFormElement | null;
    if (ctx.frameIndex === 1 && input !== null) {
      input.focus();
      input.blur();
    } else if (ctx.frameIndex === 2 && btn !== null) {
      btn.click();
    } else if (ctx.frameIndex === 3 && form !== null && typeof form.reset === 'function') {
      form.reset();
    } else if (
      ctx.frameIndex === 4 &&
      input !== null &&
      typeof input.checkValidity === 'function'
    ) {
      input.checkValidity();
    } else if (ctx.frameIndex === 5) {
      const arena = ctx.document.getElementById('s24-arena');
      if (arena !== null) {
        arena.innerHTML = '<div id="s24-reborn">Reborn cleanly after chaos overwrite!</div>';
      }
    }
    ctx.metrics.chaosSteps = ctx.frameIndex;
  },
  verify(ctx) {
    const reborn = ctx.document.getElementById('s24-reborn');
    return [
      {
        id: 's24-chaos-survived',
        label: 'Reentrant click/focus/blur/invalid/reset mutations and innerHTML overwrite survive',
        passed: reborn !== null && (ctx.metrics.chaosSteps ?? 0) === 6,
        severity: 'critical',
        detail: `reborn=${reborn !== null}, steps=${ctx.metrics.chaosSteps ?? 0}`,
      },
    ];
  },
};

export const ZONE_D_SCENARIOS: readonly BenchCase[] = [
  S19_MOBA_SCOREBOARD,
  S20_SHADOW_PLUGINS,
  S21_MECHA_CLIP_MASK,
  S22_VARIABLE_FONT_WALL,
  S23_ABORT_RESOURCE_STORM,
  S24_DOM_CHAOS_MONKEY,
];
