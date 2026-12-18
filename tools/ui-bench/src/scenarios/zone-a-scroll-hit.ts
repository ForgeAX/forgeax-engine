import { wrapBenchHtml } from '../catalog/shared-styles.ts';
import type { BenchCase } from '../harness/types.ts';

const S01_LEADERBOARD: BenchCase = {
  id: 'S01-virtual-leaderboard',
  title: 'S01: 10,000-Row Virtualized Leaderboard',
  summary:
    'Sliding 40-node virtual window over a 10,000-row (360,000px) scroll runway with rapid scroll jumps and row recycling.',
  category: 'scenario',
  group: 'ZA',
  tags: ['div', 'span', 'header', 'main'],
  portableCheck: true,
  width: 680,
  height: 440,
  stressFrames: 24,
  html: wrapBenchHtml(
    'S01 Virtual Leaderboard',
    `
      .lb-header { display: flex; justify-content: space-between; padding: 8px 12px; background: #161b22; border: 1px solid #30363d; border-radius: 6px; }
      #s01-viewport { position: relative; height: 340px; overflow-y: auto; border: 1px solid #30363d; border-radius: 6px; background: #0b0f17; }
      #s01-runway { position: relative; height: 360000px; width: 100%; }
      #s01-window { position: absolute; top: 0; left: 0; right: 0; }
      .lb-row {
        height: 36px;
        display: grid;
        grid-template-columns: 76px 1fr 110px 90px;
        align-items: center;
        padding: 0 12px;
        border-bottom: 1px solid #1f242c;
        font-size: 12px;
      }
      .lb-row.alt { background: #121821; }
      .rank { color: #f2cc60; font-weight: 700; }
      .score { color: #3fb950; text-align: right; }
    `,
    `<div class="bench-shell" id="s01-root">
      <div class="lb-header" id="s01-header" data-ui-part="lb-header">
        <strong>Season 14 Global Leaderboard (10,000 Players)</strong>
        <span id="s01-offset-readout" class="accent">Top Row: #1</span>
      </div>
      <div id="s01-viewport" data-ui-part="lb-viewport">
        <div id="s01-runway"><div id="s01-window"></div></div>
      </div>
    </div>`,
  ),
  setup(doc) {
    renderLeaderboardWindow(doc, 0, false);
  },
  toggles: [
    {
      id: 's01-full-dom',
      label: 'Full 300-Row DOM (vs 40-Node Virtual)',
      apply(doc, active) {
        renderLeaderboardWindow(doc, 0, active);
      },
    },
  ],
  step(ctx) {
    const vp = ctx.document.getElementById('s01-viewport');
    if (vp === null) return;
    const isFull = ctx.document.getElementById('s01-window')?.getAttribute('data-mode') === 'full';
    const targetRow = (ctx.frameIndex * 380) % 9900;
    vp.scrollTop = targetRow * 36;
    if (!isFull) renderLeaderboardWindow(ctx.document, targetRow, false);
    ctx.metrics.virtualRows = 10000;
    ctx.metrics.mountedWindowNodes = isFull ? 300 : 40;
  },
  verify(ctx) {
    const vp = ctx.document.getElementById('s01-viewport');
    const win = ctx.document.getElementById('s01-window');
    return [
      {
        id: 's01-runway-scrollheight',
        label: 'Scroll viewport preserves 360,000px runway height',
        passed: vp !== null && vp.scrollHeight >= 359000,
        severity: 'high',
        detail: `scrollHeight=${vp?.scrollHeight ?? 0}`,
      },
      {
        id: 's01-window-recycled',
        label: 'Window keeps exactly 40 recycled row nodes mounted',
        passed: win !== null && win.children.length === 40,
        severity: 'medium',
        detail: `children=${win?.children.length ?? 0}`,
      },
    ];
  },
};

function renderLeaderboardWindow(doc: Document, startRow: number, fullMode: boolean): void {
  const win = doc.getElementById('s01-window');
  if (win === null) return;
  const count = fullMode ? 300 : 40;
  win.setAttribute('data-mode', fullMode ? 'full' : 'virtual');
  const rows: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const idx = startRow + i + 1;
    const alt = idx % 2 === 0 ? ' alt' : '';
    const score = Math.max(100, 999999 - idx * 47);
    rows.push(
      `<div class="lb-row${alt}" id="s01-r-${i}"><span class="rank">#${idx}</span><span>Pilot_${idx}</span><span class="score">${score}</span><span class="muted">Tier ${1 + (idx % 7)}</span></div>`,
    );
  }
  win.style.transform = fullMode ? 'none' : `translateY(${startRow * 36}px)`;
  win.innerHTML = rows.join('');
  const readout = doc.getElementById('s01-offset-readout');
  if (readout !== null) {
    readout.textContent = fullMode ? 'Full 300-Row DOM' : `Top Row: #${startRow + 1}`;
  }
}

const S02_MMO_INVENTORY: BenchCase = {
  id: 'S02-mmo-inventory-256',
  title: 'S02: MMO 256-Slot Equipment Grid & Streaming Icons',
  summary:
    '16x16 inventory grid with streaming synthetic PNG icons, rarity borders, and live selection tooltip.',
  category: 'scenario',
  group: 'ZA',
  tags: ['div', 'img', 'span', 'aside'],
  portableCheck: true,
  width: 760,
  height: 500,
  stressFrames: 16,
  html: wrapBenchHtml(
    'S02 MMO 256-Slot Grid',
    `
      .inv-layout { display: grid; grid-template-columns: 1fr 200px; gap: 12px; height: 460px; }
      #s02-grid-wrap { overflow: auto; border: 1px solid #30363d; border-radius: 6px; padding: 8px; background: #0b0f17; }
      #s02-grid { display: grid; grid-template-columns: repeat(16, 36px); gap: 4px; }
      .slot {
        width: 36px;
        height: 36px;
        border: 1px solid #30363d;
        border-radius: 4px;
        background: #161b22;
        position: relative;
        overflow: hidden;
      }
      .slot.rare { border-color: #58a6ff; }
      .slot.epic { border-color: #a371f7; }
      .slot.legendary { border-color: #f2cc60; }
      .slot.selected { outline: 2px solid #3fb950; }
      .slot img { width: 100%; height: 100%; object-fit: cover; display: block; }
      #s02-tooltip { background: #161b22; border: 1px solid #58a6ff; border-radius: 8px; padding: 10px; }
    `,
    `<div class="bench-shell" id="s02-root">
      <div class="inv-layout">
        <div id="s02-grid-wrap" data-ui-part="inv-grid-wrap"><div id="s02-grid"></div></div>
        <aside id="s02-tooltip" data-ui-part="inv-tooltip">
          <strong id="s02-item-name">Slot #0</strong>
          <p class="muted" id="s02-item-meta">Streaming 256 icon assets...</p>
        </aside>
      </div>
    </div>`,
  ),
  setup(doc) {
    const grid = doc.getElementById('s02-grid');
    if (grid === null) return;
    const rarities = ['', 'rare', 'epic', 'legendary'];
    const parts: string[] = [];
    for (let i = 0; i < 256; i += 1) {
      const rarity = rarities[i % rarities.length] ?? '';
      parts.push(
        `<div class="slot ${rarity}" id="s02-slot-${i}" data-slot="${i}"><img src="https://blitz-bench.local/item-${i}.png" alt="Item ${i}"></div>`,
      );
    }
    grid.innerHTML = parts.join('');
  },
  step(ctx) {
    const prevIdx = (ctx.frameIndex - 1) * 15;
    const nextIdx = (ctx.frameIndex * 15) % 256;
    ctx.document.getElementById(`s02-slot-${prevIdx % 256}`)?.classList.remove('selected');
    ctx.document.getElementById(`s02-slot-${nextIdx}`)?.classList.add('selected');
    const nameEl = ctx.document.getElementById('s02-item-name');
    if (nameEl !== null) nameEl.textContent = `Relic Blade #${nextIdx}`;
    ctx.metrics.inventorySlots = 256;
  },
  verify(ctx) {
    const grid = ctx.document.getElementById('s02-grid');
    const slot0 = ctx.document.getElementById('s02-slot-0')?.getBoundingClientRect();
    const slot255 = ctx.document.getElementById('s02-slot-255')?.getBoundingClientRect();
    return [
      {
        id: 's02-256-slots-mounted',
        label: 'All 256 inventory slots exist and lay out in 16-column grid',
        passed:
          (grid?.children.length ?? 0) === 256 &&
          slot0 !== undefined &&
          slot255 !== undefined &&
          slot255.top > slot0.top + 400,
        severity: 'high',
        detail: `slots=${grid?.children.length ?? 0}, slot0.top=${slot0?.top ?? 0}, slot255.top=${slot255?.top ?? 0}`,
      },
    ];
  },
};

const S03_NESTED_CHAT: BenchCase = {
  id: 'S03-nested-chat-log',
  title: 'S03: Nested Channel Chat & Battle Log',
  summary:
    'Outer chat feed containing an inner scrollable combat log with mixed CJK, code tokens, word-break opportunities, and scroll chaining.',
  category: 'scenario',
  group: 'ZA',
  tags: ['div', 'p', 'code', 'wbr', 'details', 'summary'],
  portableCheck: true,
  width: 640,
  height: 420,
  stressFrames: 12,
  html: wrapBenchHtml(
    'S03 Nested Chat & Battle Log',
    `
      #s03-outer { height: 370px; overflow-y: auto; border: 1px solid #30363d; border-radius: 8px; padding: 10px; background: #0b0f17; display: flex; flex-direction: column; gap: 8px; }
      .msg { background: #161b22; border: 1px solid #262c36; border-radius: 6px; padding: 7px 9px; font-size: 12px; }
      #s03-inner-log { max-height: 110px; overflow-y: auto; background: #0d1117; border: 1px solid #30363d; border-radius: 4px; padding: 6px; margin-top: 6px; }
      .log-line { font-size: 11px; color: #8b949e; padding: 2px 0; }
    `,
    `<div class="bench-shell" id="s03-root">
      <div id="s03-outer" data-ui-part="chat-outer">
        <details open id="s03-battle-box" data-ui-part="battle-details">
          <summary>Live Raid Combat Log (Nested Scroll)</summary>
          <div id="s03-inner-log" data-ui-part="chat-inner"></div>
        </details>
        <div id="s03-messages"></div>
      </div>
    </div>`,
  ),
  setup(doc) {
    const inner = doc.getElementById('s03-inner-log');
    if (inner !== null) {
      const lines: string[] = [];
      for (let i = 0; i < 24; i += 1) {
        lines.push(
          `<div class="log-line">[00:${String(i).padStart(2, '0')}] <code>Fireball</code> hit Boss for ${420 + i * 31} DMG</div>`,
        );
      }
      inner.innerHTML = lines.join('');
    }
    const msgs = doc.getElementById('s03-messages');
    if (msgs !== null) {
      const items: string[] = [];
      for (let i = 0; i < 20; i += 1) {
        items.push(
          `<div class="msg" id="s03-msg-${i}"><strong>Player${i}:</strong> Sector<wbr>Bravo<wbr>Coordinates <code>X=${i * 12}</code> Ready for wave ${i + 1}!</div>`,
        );
      }
      msgs.innerHTML = items.join('');
    }
  },
  step(ctx) {
    const inner = ctx.document.getElementById('s03-inner-log');
    const outer = ctx.document.getElementById('s03-outer');
    if (inner !== null) inner.scrollTop = ctx.frameIndex * 18;
    if (outer !== null) outer.scrollTop = ctx.frameIndex * 24;
  },
  verify(ctx) {
    const inner = ctx.document.getElementById('s03-inner-log');
    const outer = ctx.document.getElementById('s03-outer');
    return [
      {
        id: 's03-nested-scroll-overflow',
        label: 'Both outer chat and inner battle log report vertical overflow',
        passed:
          inner !== null &&
          outer !== null &&
          inner.scrollHeight > inner.clientHeight &&
          outer.scrollHeight > outer.clientHeight,
        severity: 'high',
        detail: `inner=${inner?.scrollHeight ?? 0}/${inner?.clientHeight ?? 0}, outer=${outer?.scrollHeight ?? 0}/${outer?.clientHeight ?? 0}`,
      },
    ];
  },
};

const S04_TRANSFORMED_HIT: BenchCase = {
  id: 'S04-transformed-panel-hit',
  title: 'S04: Rotated/Scaled Tactical Panel Hit-Testing',
  summary:
    '2D rotated (-6deg) and scaled (0.92) scrollable panel testing transformed elementFromPoint() precision.',
  category: 'scenario',
  group: 'ZA',
  tags: ['div', 'button', 'section'],
  portableCheck: true,
  width: 640,
  height: 420,
  stressFrames: 8,
  html: wrapBenchHtml(
    'S04 Transformed Panel Hit Test',
    `
      .stage { display: flex; justify-content: center; align-items: center; height: 380px; }
      #s04-panel {
        width: 360px;
        height: 240px;
        overflow-y: auto;
        background: #161b22;
        border: 2px solid #58a6ff;
        border-radius: 10px;
        padding: 12px;
        transform: rotate(-6deg) scale(0.92);
      }
      .tac-btn {
        display: block;
        width: 100%;
        margin-bottom: 10px;
        padding: 12px;
        background: #238636;
        color: #fff;
        border: 0;
        border-radius: 6px;
        font-weight: 700;
      }
    `,
    `<div class="bench-shell" id="s04-root">
      <div class="stage">
        <section id="s04-panel" data-ui-part="rotated-panel">
          <button class="tac-btn" id="s04-btn-0" data-ui-part="btn-0">Deploy Orbital Strike</button>
          <button class="tac-btn" id="s04-btn-1" data-ui-part="btn-1">Activate Shield Dome</button>
          <button class="tac-btn" id="s04-btn-2" data-ui-part="btn-2">Launch Recon Drone</button>
          <button class="tac-btn" id="s04-btn-3" data-ui-part="btn-3">Overcharge Reactor</button>
          <button class="tac-btn" id="s04-btn-4" data-ui-part="btn-4">Recall Extraction Pod</button>
          <button class="tac-btn" id="s04-btn-5" data-ui-part="btn-5">Emergency Warp</button>
        </section>
      </div>
    </div>`,
  ),
  step(ctx) {
    const panel = ctx.document.getElementById('s04-panel');
    if (panel !== null) panel.scrollTop = ctx.frameIndex * 12;
  },
  verify(ctx) {
    const targetBtn = ctx.document.getElementById('s04-btn-2');
    const rect = targetBtn?.getBoundingClientRect();
    let hitId = 'null';
    if (rect !== undefined && rect.width > 0 && rect.height > 0) {
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      const hit = ctx.ui.elementFromPoint(cx, cy);
      hitId = hit?.getAttribute('id') ?? hit?.tagName.toLowerCase() ?? 'null';
    }
    return [
      {
        id: 's04-rotated-center-hit',
        label: 'elementFromPoint at rotated scrolled button center hits that button',
        passed: hitId === 's04-btn-2',
        severity: 'high',
        detail: `expected=s04-btn-2, actual=${hitId}`,
      },
    ];
  },
};

const S05_STAR_MAP_4500: BenchCase = {
  id: 'S05-starmap-4500',
  title: 'S05: 4500x4500 Talent Star Map (>4096px Atlas Boundary)',
  summary:
    '2D pannable 4500x4500 skill tree crossing the 4096px GPU texture dimension threshold with far-corner node hit testing.',
  category: 'scenario',
  group: 'ZA',
  tags: ['div', 'button'],
  portableCheck: true,
  width: 680,
  height: 440,
  stressFrames: 10,
  html: wrapBenchHtml(
    'S05 4500x4500 Star Map',
    `
      #s05-viewport {
        width: 100%;
        height: 400px;
        overflow: auto;
        touch-action: pan-x pan-y;
        border: 1px solid #30363d;
        border-radius: 8px;
        background: #070b12;
      }
      #s05-world {
        position: relative;
        width: 4500px;
        height: 4500px;
        background: linear-gradient(135deg, #0b1324 0%, #1b1130 50%, #0a1f24 100%);
      }
      .star-node {
        position: absolute;
        width: 56px;
        height: 56px;
        border-radius: 999px;
        border: 2px solid #f2cc60;
        background: #1f6feb;
        color: #fff;
        font-size: 11px;
        font-weight: 700;
      }
    `,
    `<div class="bench-shell" id="s05-root">
      <div id="s05-viewport" data-ui-part="starmap-vp">
        <div id="s05-world" data-ui-part="starmap-world">
          <button class="star-node" id="s05-origin" style="left:40px;top:40px;">N0</button>
          <button class="star-node" id="s05-mid" style="left:2200px;top:2200px;">MID</button>
          <button class="star-node" id="s05-far" style="left:4280px;top:4280px;">END</button>
        </div>
      </div>
    </div>`,
  ),
  step(ctx) {
    const vp = ctx.document.getElementById('s05-viewport');
    if (vp === null) return;
    const ratio = ctx.frameIndex / 10;
    vp.scrollLeft = Math.round(4050 * ratio);
    vp.scrollTop = Math.round(4050 * ratio);
  },
  verify(ctx) {
    const vp = ctx.document.getElementById('s05-viewport');
    const far = ctx.document.getElementById('s05-far');
    const farRect = far?.getBoundingClientRect();
    let hitId = 'null';
    if (farRect !== undefined && farRect.width > 0) {
      hitId =
        ctx.ui
          .elementFromPoint(farRect.left + farRect.width / 2, farRect.top + farRect.height / 2)
          ?.getAttribute('id') ?? 'null';
    }
    return [
      {
        id: 's05-4500-dimensions',
        label: 'Star map scrollWidth and scrollHeight reach 4500px',
        passed: vp !== null && vp.scrollWidth >= 4500 && vp.scrollHeight >= 4500,
        severity: 'high',
        detail: `scroll=${vp?.scrollWidth ?? 0}x${vp?.scrollHeight ?? 0}`,
      },
      {
        id: 's05-far-corner-hit',
        label: 'Far corner node at (4280, 4280) remains hit-testable after panning',
        passed: hitId === 's05-far',
        severity: 'high',
        detail: `hitId=${hitId}`,
      },
    ];
  },
};

const S06_RESIZE_DPR_SAFEAREA: BenchCase = {
  id: 'S06-resize-dpr-safearea',
  title: 'S06: Portrait/Landscape Resize + DPR 1->3->1 + SafeArea',
  summary:
    'Alternates viewport orientation, pixelRatio 1/2/3, and mobile safe-area insets while verifying scroll clamping and sticky bar geometry.',
  category: 'scenario',
  group: 'ZA',
  tags: ['header', 'main', 'footer', 'div'],
  portableCheck: true,
  width: 640,
  height: 400,
  stressFrames: 9,
  html: wrapBenchHtml(
    'S06 Resize, DPR & SafeArea',
    `
      .shell-sa {
        display: flex;
        flex-direction: column;
        height: 100%;
        padding-top: env(safe-area-inset-top, 0px);
        padding-bottom: env(safe-area-inset-bottom, 0px);
      }
      #s06-top { padding: 10px; background: #1f6feb; color: #fff; font-weight: 700; }
      #s06-scroll { flex: 1; overflow-y: auto; padding: 10px; background: #0d1117; }
      .sa-card { height: 64px; margin-bottom: 8px; background: #161b22; border: 1px solid #30363d; border-radius: 6px; padding: 8px; }
      #s06-bottom { padding: 10px; background: #21262d; text-align: center; }
    `,
    `<div class="shell-sa" id="s06-root">
      <header id="s06-top" data-ui-part="safe-header">SafeArea Top HUD</header>
      <main id="s06-scroll" data-ui-part="safe-scroll">
        <div class="sa-card">Card 1</div>
        <div class="sa-card">Card 2</div>
        <div class="sa-card">Card 3</div>
        <div class="sa-card">Card 4</div>
        <div class="sa-card">Card 5</div>
        <div class="sa-card">Card 6</div>
        <div class="sa-card">Card 7</div>
        <div class="sa-card">Card 8</div>
      </main>
      <footer id="s06-bottom" data-ui-part="safe-footer">Bottom Action Bar</footer>
    </div>`,
  ),
  step(ctx) {
    const phase = ctx.frameIndex % 3;
    const scroll = ctx.document.getElementById('s06-scroll');
    if (phase === 1) {
      ctx.ui.resize(390, 844, 3);
      ctx.ui.setSafeAreaInsets({ top: 47, right: 0, bottom: 34, left: 0 });
      if (scroll !== null) scroll.scrollTop = 9999;
    } else if (phase === 2) {
      ctx.ui.resize(844, 390, 2);
      ctx.ui.setSafeAreaInsets({ top: 0, right: 44, bottom: 21, left: 44 });
    } else {
      ctx.ui.resize(640, 400, 1);
      ctx.ui.setSafeAreaInsets({ top: 0, right: 0, bottom: 0, left: 0 });
    }
  },
  verify(ctx) {
    const topRect = ctx.document.getElementById('s06-top')?.getBoundingClientRect();
    const scroll = ctx.document.getElementById('s06-scroll');
    const clamped =
      scroll !== null &&
      scroll.scrollTop <= Math.max(0, scroll.scrollHeight - scroll.clientHeight + 2);
    return [
      {
        id: 's06-final-restore',
        label: 'Viewport restores cleanly to 640px width after DPR 1->3->2->1 cycle',
        passed: topRect !== undefined && Math.abs(topRect.width - 640) <= 4,
        severity: 'high',
        detail: `topRect.width=${topRect?.width ?? 0}`,
      },
      {
        id: 's06-scroll-clamped',
        label: 'Scroll offset stays clamped within bounds after resize',
        passed: clamped,
        severity: 'medium',
        detail: `scrollTop=${scroll?.scrollTop ?? -1}, max=${(scroll?.scrollHeight ?? 0) - (scroll?.clientHeight ?? 0)}`,
      },
    ];
  },
};

export const ZONE_A_SCENARIOS: readonly BenchCase[] = [
  S01_LEADERBOARD,
  S02_MMO_INVENTORY,
  S03_NESTED_CHAT,
  S04_TRANSFORMED_HIT,
  S05_STAR_MAP_4500,
  S06_RESIZE_DPR_SAFEAREA,
];
