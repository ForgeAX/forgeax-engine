import { wrapBenchHtml } from '../catalog/shared-styles.ts';
import type { BenchCase } from '../harness/types.ts';

const S07_DAMAGE_NUMBERS: BenchCase = {
  id: 'S07-damage-numbers-500',
  title: 'S07: 500+ Floating Damage Numbers (Compositor Budget Overflow)',
  summary:
    'Animates 512 transform+opacity combat damage floaters simultaneously, intentionally exceeding the 16-layer compositor budget.',
  category: 'scenario',
  group: 'ZB',
  tags: ['div', 'span'],
  portableCheck: true,
  width: 720,
  height: 440,
  stressFrames: 20,
  html: wrapBenchHtml(
    'S07 500+ Damage Numbers',
    `
      #s07-arena {
        position: relative;
        width: 100%;
        height: 410px;
        overflow: hidden;
        background: radial-gradient(circle at 50% 50%, #1d2638 0%, #090d14 100%);
        border: 1px solid #30363d;
        border-radius: 8px;
      }
      .dmg {
        position: absolute;
        left: 0;
        top: 0;
        font-size: 12px;
        font-weight: 700;
        color: #ff7b72;
        will-change: transform, opacity;
      }
      .dmg.crit { color: #f2cc60; font-size: 14px; }
    `,
    `<div class="bench-shell" id="s07-root"><div id="s07-arena" data-ui-part="dmg-arena"></div></div>`,
  ),
  setup(doc) {
    const arena = doc.getElementById('s07-arena');
    if (arena === null) return;
    const html: string[] = [];
    for (let i = 0; i < 512; i += 1) {
      const crit = i % 7 === 0 ? ' crit' : '';
      html.push(`<span class="dmg${crit}" id="s07-d-${i}">${120 + ((i * 37) % 9800)}</span>`);
    }
    arena.innerHTML = html.join('');
    updateDamagePositions(doc, 0);
  },
  step(ctx) {
    updateDamagePositions(ctx.document, ctx.frameIndex);
    ctx.metrics.activeFloaters = 512;
  },
  verify(ctx) {
    const arena = ctx.document.getElementById('s07-arena');
    return [
      {
        id: 's07-512-mounted',
        label: 'All 512 floating damage nodes render without crash',
        passed: (arena?.children.length ?? 0) === 512,
        severity: 'high',
        detail: `children=${arena?.children.length ?? 0}`,
      },
    ];
  },
};

function updateDamagePositions(doc: Document, frame: number): void {
  for (let i = 0; i < 512; i += 1) {
    const el = doc.getElementById(`s07-d-${i}`);
    if (el === null) continue;
    const x = (i * 53 + frame * 7) % 680;
    const y = 380 - ((i * 29 + frame * 11) % 360);
    const opacity = (0.3 + ((i + frame) % 7) * 0.1).toFixed(2);
    el.style.transform = `translate3d(${x}px, ${y}px, 0)`;
    el.style.opacity = opacity;
  }
}

const S08_COMBAT_HUD: BenchCase = {
  id: 'S08-combat-hud-60fps',
  title: 'S08: 60FPS Combat HUD (Dynamic Bars vs Static Skill Bar)',
  summary:
    'Updates HP/shield bars and match timer every frame while keeping a 12-slot skill dock static to exercise partial dirty repaint and subtree caching.',
  category: 'scenario',
  group: 'ZB',
  tags: ['div', 'progress', 'span', 'button'],
  portableCheck: true,
  width: 720,
  height: 440,
  stressFrames: 24,
  html: wrapBenchHtml(
    'S08 60FPS Combat HUD',
    `
      .hud-root { position: relative; width: 100%; height: 100%; background: #0a1019; }
      .hud-top { display: flex; justify-content: space-between; padding: 12px; }
      .vitals { width: 240px; background: #161b22; border: 1px solid #30363d; border-radius: 8px; padding: 8px; }
      .bar-track { height: 12px; background: #21262d; border-radius: 6px; overflow: hidden; margin: 4px 0; }
      #s08-hp-fill { height: 100%; width: 100%; background: #3fb950; }
      #s08-mp-fill { height: 100%; width: 80%; background: #58a6ff; }
      #s08-timer { font-size: 20px; font-weight: 700; color: #f2cc60; padding: 8px 14px; background: #161b22; border-radius: 8px; border: 1px solid #30363d; }
      #s08-skill-dock {
        position: absolute;
        left: 60px;
        right: 60px;
        bottom: 16px;
        display: grid;
        grid-template-columns: repeat(12, 1fr);
        gap: 6px;
        background: #161b22;
        border: 1px solid #30363d;
        border-radius: 10px;
        padding: 8px;
      }
      .skill-slot { height: 42px; background: #21262d; border: 1px solid #30363d; border-radius: 6px; color: #c9d1d9; font-weight: 700; }
    `,
    `<div class="hud-root" id="s08-root">
      <div class="hud-top">
        <div class="vitals" data-ui-part="vitals">
          <div id="s08-hp-label">HP 1000 / 1000</div>
          <div class="bar-track"><div id="s08-hp-fill"></div></div>
          <div id="s08-mp-label">MP 800 / 1000</div>
          <div class="bar-track"><div id="s08-mp-fill"></div></div>
        </div>
        <div id="s08-timer" data-ui-part="match-timer">00:00.0</div>
      </div>
      <div id="s08-skill-dock" data-ui-part="static-skill-dock">
        <button class="skill-slot">1</button><button class="skill-slot">2</button><button class="skill-slot">3</button><button class="skill-slot">4</button>
        <button class="skill-slot">5</button><button class="skill-slot">6</button><button class="skill-slot">7</button><button class="skill-slot">8</button>
        <button class="skill-slot">9</button><button class="skill-slot">0</button><button class="skill-slot">Q</button><button class="skill-slot">E</button>
      </div>
    </div>`,
  ),
  step(ctx) {
    const hpPct = 20 + ((100 - ctx.frameIndex * 3) % 80);
    const mpPct = 30 + ((ctx.frameIndex * 5) % 70);
    const hpFill = ctx.document.getElementById('s08-hp-fill');
    const mpFill = ctx.document.getElementById('s08-mp-fill');
    const hpLabel = ctx.document.getElementById('s08-hp-label');
    const timer = ctx.document.getElementById('s08-timer');
    if (hpFill !== null) hpFill.style.width = `${hpPct}%`;
    if (mpFill !== null) mpFill.style.width = `${mpPct}%`;
    if (hpLabel !== null) hpLabel.textContent = `HP ${hpPct * 10} / 1000`;
    if (timer !== null) timer.textContent = `00:${String(ctx.frameIndex).padStart(2, '0')}.4`;
  },
  verify(ctx) {
    const dock = ctx.document.getElementById('s08-skill-dock');
    const dockRect = dock?.getBoundingClientRect();
    return [
      {
        id: 's08-dock-pinned',
        label: 'Static 12-slot skill dock stays pinned at bottom of HUD',
        passed: dockRect !== undefined && dockRect.bottom >= 400 && dockRect.width > 500,
        severity: 'high',
        detail: `dock bottom=${dockRect?.bottom ?? 0}, width=${dockRect?.width ?? 0}`,
      },
    ];
  },
};

const S09_BACKDROP_BLUR: BenchCase = {
  id: 'S09-backdrop-blur-cards',
  title: 'S09: 6 Overlapping Rotated Backdrop-Filter Glass Cards',
  summary:
    'Stacks 6 semi-transparent rotated backdrop-filter: blur(12px) cards over a high-contrast grid to stress offscreen blur passes.',
  category: 'scenario',
  group: 'ZB',
  tags: ['div', 'section'],
  portableCheck: false,
  width: 680,
  height: 440,
  stressFrames: 12,
  html: wrapBenchHtml(
    'S09 Backdrop Blur Glass Cards',
    `
      #s09-stage {
        position: relative;
        width: 100%;
        height: 410px;
        overflow: hidden;
        background: repeating-linear-gradient(45deg, #1f6feb 0 18px, #8957e5 18px 36px, #0d1117 36px 54px);
        border-radius: 8px;
      }
      .glass {
        position: absolute;
        width: 210px;
        height: 130px;
        padding: 12px;
        border-radius: 14px;
        background: rgba(22, 27, 34, 0.48);
        border: 1px solid rgba(255, 255, 255, 0.28);
        backdrop-filter: blur(12px);
        color: #ffffff;
        font-weight: 700;
      }
    `,
    `<div class="bench-shell" id="s09-root">
      <div id="s09-stage" data-ui-part="glass-stage">
        <section class="glass" id="s09-c0" style="left:24px;top:24px;transform:rotate(-4deg);">Glass Card 1</section>
        <section class="glass" id="s09-c1" style="left:130px;top:60px;transform:rotate(3deg);">Glass Card 2</section>
        <section class="glass" id="s09-c2" style="left:240px;top:96px;transform:rotate(-2deg);">Glass Card 3</section>
        <section class="glass" id="s09-c3" style="left:350px;top:132px;transform:rotate(5deg);">Glass Card 4</section>
        <section class="glass" id="s09-c4" style="left:160px;top:210px;transform:rotate(-6deg);">Glass Card 5</section>
        <section class="glass" id="s09-c5" style="left:310px;top:240px;transform:rotate(2deg);">Glass Card 6</section>
      </div>
    </div>`,
  ),
  step(ctx) {
    const c5 = ctx.document.getElementById('s09-c5');
    if (c5 !== null) {
      c5.style.transform = `translateX(${(ctx.frameIndex - 6) * 8}px) rotate(${ctx.frameIndex * 2}deg)`;
    }
  },
  verify(ctx) {
    const stage = ctx.document.getElementById('s09-stage');
    return [
      {
        id: 's09-glass-count',
        label: 'All 6 overlapping backdrop-filter glass cards remain mounted',
        passed: (stage?.children.length ?? 0) === 6,
        severity: 'medium',
        detail: `cards=${stage?.children.length ?? 0}`,
      },
    ];
  },
};

const S10_CANVAS_SANDWICH: BenchCase = {
  id: 'S10-canvas-z-sandwich',
  title: 'S10: 4 Promoted <canvas> Layers in CSS Z-Index Sandwich',
  summary:
    'Interleaves 4 animated 2D canvases with CSS z-index HUD badges (z=1..8) to verify painter-order interleaving.',
  category: 'scenario',
  group: 'ZB',
  tags: ['canvas', 'div'],
  portableCheck: true,
  width: 680,
  height: 420,
  stressFrames: 12,
  html: wrapBenchHtml(
    'S10 Canvas Z-Index Sandwich',
    `
      #s10-stage { position: relative; width: 100%; height: 390px; background: #0b0f17; border: 1px solid #30363d; border-radius: 8px; }
      .layer-canvas { position: absolute; border: 2px solid #58a6ff; border-radius: 6px; }
      .layer-badge { position: absolute; padding: 6px 12px; border-radius: 6px; font-weight: 700; color: #fff; }
    `,
    `<div class="bench-shell" id="s10-root">
      <div id="s10-stage" data-ui-part="sandwich-stage">
        <canvas class="layer-canvas" id="s10-cv-0" width="220" height="140" style="left:24px;top:24px;z-index:1;"></canvas>
        <div class="layer-badge" id="s10-bd-0" style="left:110px;top:70px;z-index:2;background:#da3633;">Z=2 Badge</div>
        <canvas class="layer-canvas" id="s10-cv-1" width="220" height="140" style="left:140px;top:84px;z-index:3;"></canvas>
        <div class="layer-badge" id="s10-bd-1" style="left:240px;top:140px;z-index:4;background:#238636;">Z=4 Badge</div>
        <canvas class="layer-canvas" id="s10-cv-2" width="220" height="140" style="left:260px;top:144px;z-index:5;"></canvas>
        <div class="layer-badge" id="s10-bd-2" style="left:360px;top:210px;z-index:6;background:#8957e5;">Z=6 Badge</div>
        <canvas class="layer-canvas" id="s10-cv-3" width="220" height="140" style="left:380px;top:204px;z-index:7;"></canvas>
        <div class="layer-badge" id="s10-bd-3" style="left:450px;top:260px;z-index:8;background:#d29922;">Z=8 Top</div>
      </div>
    </div>`,
  ),
  setup(doc) {
    paintSandwichCanvases(doc, 0);
  },
  step(ctx) {
    paintSandwichCanvases(ctx.document, ctx.frameIndex);
  },
  verify(ctx) {
    const topBadge = ctx.document.getElementById('s10-bd-3')?.getBoundingClientRect();
    let hitId = 'null';
    if (topBadge !== undefined) {
      hitId =
        ctx.ui.elementFromPoint(topBadge.left + 20, topBadge.top + 10)?.getAttribute('id') ??
        'null';
    }
    return [
      {
        id: 's10-top-z-hit',
        label: 'Top z-index=8 badge wins hit-test over z-index=7 canvas',
        passed: hitId === 's10-bd-3',
        severity: 'high',
        detail: `hitId=${hitId}`,
      },
    ];
  },
};

function paintSandwichCanvases(doc: Document, frame: number): void {
  const colors = ['#1f6feb', '#3fb950', '#a371f7', '#f78166'];
  for (let i = 0; i < 4; i += 1) {
    const cv = doc.getElementById(`s10-cv-${i}`) as HTMLCanvasElement | null;
    const c = cv?.getContext('2d');
    if (c === null || c === undefined) continue;
    c.fillStyle = '#0f1622';
    c.fillRect(0, 0, 220, 140);
    c.fillStyle = colors[i] ?? '#58a6ff';
    c.fillRect((frame * 14 + i * 24) % 160, 28, 52, 84);
  }
}

const S11_GACHA_ANIM_POOL: BenchCase = {
  id: 'S11-gacha-anim-idle',
  title: 'S11: 20-Slot Gacha Keyframe Pool (display: none Idle Check)',
  summary:
    'Runs 20 infinite CSS @keyframes gacha cards then hides the pool with display: none to verify Blitz returns null (idle) instead of spinning CPU.',
  category: 'scenario',
  group: 'ZB',
  tags: ['div'],
  portableCheck: true,
  width: 680,
  height: 400,
  stressFrames: 12,
  html: wrapBenchHtml(
    'S11 Gacha Keyframe Pool',
    `
      @keyframes shimmer {
        0% { transform: scale(0.95); opacity: 0.7; }
        50% { transform: scale(1.04); opacity: 1; }
        100% { transform: scale(0.95); opacity: 0.7; }
      }
      #s11-pool { display: grid; grid-template-columns: repeat(5, 1fr); gap: 8px; }
      #s11-pool.hidden-pool { display: none; }
      .gacha-card {
        height: 76px;
        border-radius: 8px;
        border: 1px solid #f2cc60;
        background: linear-gradient(135deg, #271c45, #1f6feb);
        display: flex;
        align-items: center;
        justify-content: center;
        font-weight: 700;
        animation: shimmer 0.8s linear infinite;
      }
    `,
    `<div class="bench-shell" id="s11-root">
      <div id="s11-status" data-ui-part="gacha-status">Pool Active (20 animated cards)</div>
      <div id="s11-pool" data-ui-part="gacha-pool"></div>
    </div>`,
  ),
  setup(doc) {
    const pool = doc.getElementById('s11-pool');
    if (pool === null) return;
    const cards: string[] = [];
    for (let i = 0; i < 20; i += 1) {
      cards.push(`<div class="gacha-card" id="s11-card-${i}">SSR #${i + 1}</div>`);
    }
    pool.innerHTML = cards.join('');
  },
  step(ctx) {
    const pool = ctx.document.getElementById('s11-pool');
    if (pool === null) return;
    if (ctx.frameIndex === 6) {
      pool.classList.add('hidden-pool');
      const status = ctx.document.getElementById('s11-status');
      if (status !== null) status.textContent = 'Pool Hidden (display: none)';
    }
  },
  verify(ctx) {
    const idleNulls = ctx.metrics.idleNullFrames ?? 0;
    return [
      {
        id: 's11-hidden-anim-idle',
        label: 'Hidden display:none keyframe pool stops unnecessary repaints (idle null)',
        passed: idleNulls >= 3,
        severity: 'high',
        detail: `idleNullFrames=${idleNulls} (expected >= 3 out of 6 hidden frames)`,
      },
    ];
  },
};

const S12_RAID_FILTER_MATRIX: BenchCase = {
  id: 'S12-raid-filter-matrix',
  title: 'S12: 25x4 RAID Health Matrix with Drop-Shadow & Hue-Rotate',
  summary:
    '100-unit raid roster spanning >512px tile boundaries with per-unit CSS filter: drop-shadow & hue-rotate state transitions.',
  category: 'scenario',
  group: 'ZB',
  tags: ['div', 'progress'],
  portableCheck: false,
  width: 760,
  height: 580,
  stressFrames: 12,
  html: wrapBenchHtml(
    'S12 RAID Filter Matrix',
    `
      #s12-grid { display: grid; grid-template-columns: repeat(10, 1fr); gap: 6px; }
      .unit {
        background: #161b22;
        border: 1px solid #30363d;
        border-radius: 5px;
        padding: 4px;
        font-size: 10px;
      }
      .unit.buffed { filter: drop-shadow(0 2px 4px rgba(88, 166, 255, 0.7)) hue-rotate(45deg); }
      .unit.poisoned { filter: drop-shadow(0 2px 4px rgba(63, 185, 80, 0.7)) hue-rotate(110deg); }
      #s12-root.no-colormatrix .unit.buffed { filter: drop-shadow(0 2px 4px rgba(88, 166, 255, 0.7)); }
      #s12-root.no-colormatrix .unit.poisoned { filter: drop-shadow(0 2px 4px rgba(63, 185, 80, 0.7)); }
      .unit progress { width: 100%; height: 8px; }
    `,
    `<div class="bench-shell" id="s12-root"><div id="s12-grid" data-ui-part="raid-grid"></div></div>`,
  ),
  toggles: [
    {
      id: 's12-no-colormatrix',
      label: 'Drop-Shadow Only (Bypass hue-rotate CPU Crash)',
      apply(doc, active) {
        doc.getElementById('s12-root')?.classList.toggle('no-colormatrix', active);
      },
    },
  ],
  setup(doc) {
    const grid = doc.getElementById('s12-grid');
    if (grid === null) return;
    const units: string[] = [];
    for (let i = 0; i < 100; i += 1) {
      const cls = i % 3 === 0 ? ' buffed' : i % 5 === 0 ? ' poisoned' : '';
      units.push(
        `<div class="unit${cls}" id="s12-u-${i}"><div>U${i + 1}</div><progress id="s12-p-${i}" value="${40 + (i % 60)}" max="100"></progress></div>`,
      );
    }
    grid.innerHTML = units.join('');
  },
  step(ctx) {
    for (let i = 0; i < 20; i += 1) {
      const idx = (ctx.frameIndex * 7 + i * 5) % 100;
      const unit = ctx.document.getElementById(`s12-u-${idx}`);
      unit?.classList.toggle('buffed');
      const prog = ctx.document.getElementById(`s12-p-${idx}`);
      prog?.setAttribute('value', String(15 + ((ctx.frameIndex * 11 + idx) % 85)));
    }
  },
  verify(ctx) {
    const grid = ctx.document.getElementById('s12-grid');
    const lastUnit = ctx.document.getElementById('s12-u-99')?.getBoundingClientRect();
    return [
      {
        id: 's12-100-units-tile-cross',
        label: '100 RAID units lay out across 512px tile boundary cleanly',
        passed:
          (grid?.children.length ?? 0) === 100 && lastUnit !== undefined && lastUnit.right > 512,
        severity: 'medium',
        detail: `units=${grid?.children.length ?? 0}, lastUnit.right=${lastUnit?.right ?? 0}`,
      },
    ];
  },
};

export const ZONE_B_SCENARIOS: readonly BenchCase[] = [
  S07_DAMAGE_NUMBERS,
  S08_COMBAT_HUD,
  S09_BACKDROP_BLUR,
  S10_CANVAS_SANDWICH,
  S11_GACHA_ANIM_POOL,
  S12_RAID_FILTER_MATRIX,
];
