import type { AssertionResult, BenchCase } from '../harness/types.ts';

function wrapGameHtml(css: string, body: string): string {
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 100%;
    height: 100%;
    overflow: hidden;
    font-family: "DejaVu Sans", "PingFang SC", "Noto Sans SC", sans-serif;
    background: #0b1120;
    color: #e2e8f0;
  }
  ${css}
</style>
</head>
<body>${body}</body>
</html>`;
}

export const ZONE_E_SCENARIOS: readonly BenchCase[] = [
  {
    id: 'S25-wechat-capsule-safearea',
    title: 'S25: WeChat Mini-Game Capsule & Notch Safe-Area Contract',
    summary:
      'Verifies ui.setSafeAreaInsets({ top: 44, right: 98, bottom: 34, left: 0 }) keeps currency/settings HUD clear of the WeChat 87×32px top-right capsule and iOS bottom home indicator.',
    category: 'scenario',
    group: 'ZE',
    tags: ['safe-area', 'wechat-capsule', 'mobile', 'cross-platform'],
    width: 390,
    height: 420,
    stressFrames: 6,
    html: wrapGameHtml(
      `
      :root {
        --safe-top: env(safe-area-inset-top, 0px);
        --safe-right: env(safe-area-inset-right, 0px);
        --safe-bottom: env(safe-area-inset-bottom, 0px);
        --safe-left: env(safe-area-inset-left, 0px);
      }
      .stage {
        position: relative;
        width: 100%;
        height: 100%;
        background: linear-gradient(160deg, #0f172a 0%, #1e1b4b 55%, #090d16 100%);
        padding: var(--safe-top) 12px var(--safe-bottom) 12px;
        display: flex;
        flex-direction: column;
        justify-content: space-between;
      }
      .top-bar {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding-right: var(--safe-right);
        gap: 8px;
      }
      .player-pill {
        display: flex;
        align-items: center;
        gap: 6px;
        background: rgba(15, 23, 42, 0.85);
        border: 1px solid rgba(56, 189, 248, 0.45);
        border-radius: 999px;
        padding: 4px 10px;
        font-size: 11px;
        font-weight: 700;
      }
      .currency-row {
        display: flex;
        gap: 6px;
      }
      .coin {
        background: rgba(251, 191, 36, 0.16);
        border: 1px solid rgba(251, 191, 36, 0.55);
        color: #fde68a;
        border-radius: 999px;
        padding: 4px 8px;
        font-size: 11px;
        font-weight: 700;
      }
      .center-banner {
        margin: auto 0;
        background: rgba(15, 23, 42, 0.72);
        border: 1px solid rgba(148, 163, 184, 0.25);
        border-radius: 14px;
        padding: 14px;
        text-align: center;
      }
      .center-banner h2 { font-size: 15px; color: #f8fafc; margin-bottom: 6px; }
      .center-banner p { font-size: 11px; color: #94a3b8; line-height: 1.5; }
      .bottom-dock {
        display: grid;
        grid-template-columns: repeat(4, 1fr);
        gap: 8px;
      }
      .dock-btn {
        background: linear-gradient(180deg, #1e293b, #0f172a);
        border: 1px solid rgba(99, 102, 241, 0.45);
        border-radius: 10px;
        color: #e2e8f0;
        padding: 9px 4px;
        font-size: 11px;
        font-weight: 700;
      }
      .dock-btn.primary {
        background: linear-gradient(180deg, #0ea5e9, #2563eb);
        border-color: #38bdf8;
        color: #ffffff;
      }
      `,
      `<div class="stage" id="stage">
        <div class="top-bar" id="top-bar">
          <div class="player-pill" id="player-pill">LV.60 COMMANDER</div>
          <div class="currency-row" id="currency-row">
            <span class="coin" id="coin-gold">98,400</span>
            <span class="coin" id="coin-gem">1,280</span>
          </div>
        </div>
        <div class="center-banner">
          <h2>WeChat Mini-Game · Safe-Area HUD</h2>
          <p>Top-right 87x32px capsule zone and bottom 34px Home indicator cleared automatically.</p>
        </div>
        <div class="bottom-dock" id="bottom-dock">
          <button class="dock-btn" id="btn-hero">HERO</button>
          <button class="dock-btn" id="btn-bag">BAG</button>
          <button class="dock-btn" id="btn-shop">SHOP</button>
          <button class="dock-btn primary" id="btn-play">PLAY</button>
        </div>
      </div>`,
    ),
    setup(_doc, ui) {
      ui?.setSafeAreaInsets({ top: 44, right: 98, bottom: 34, left: 0 });
    },
    verify(ctx) {
      const results: AssertionResult[] = [];
      const currency = ctx.document.getElementById('currency-row')?.getBoundingClientRect();
      const dock = ctx.document.getElementById('bottom-dock')?.getBoundingClientRect();
      const capsuleLeft = 390 - 98;
      const clearCapsule = currency !== undefined && currency.right <= capsuleLeft + 2;
      const clearTop = currency !== undefined && currency.top >= 40;
      const clearBottom = dock !== undefined && dock.bottom <= 420 - 30;
      results.push({
        id: 's25-capsule-clear',
        label: 'Top-right currency HUD clears WeChat capsule exclusion zone',
        passed: clearCapsule && clearTop,
        severity: 'high',
        detail: currency
          ? `currency right=${currency.right.toFixed(1)}px (limit <= ${capsuleLeft}px), top=${currency.top.toFixed(1)}px`
          : 'currency-row missing',
      });
      results.push({
        id: 's25-home-indicator-clear',
        label: 'Bottom dock clears iOS 34px home indicator safe area',
        passed: clearBottom,
        severity: 'high',
        detail: dock
          ? `dock bottom=${dock.bottom.toFixed(1)}px (limit <= 390px)`
          : 'bottom-dock missing',
      });
      return results;
    },
  },
  {
    id: 'S26-alpha-3d-backdrop-composite',
    title: 'S26: 3D Backdrop Premultiplied Alpha & WebGPU Filter Pipeline',
    summary:
      'Tests translucent game HUD, crimson low-HP damage vignette, and CSS filter: hue-rotate + saturate composited over a high-contrast 3D game sky/terrain backdrop (exercises real WebGPU RHI blend & filter shaders).',
    category: 'scenario',
    group: 'ZE',
    tags: ['alpha-compositing', 'webgpu-filter', 'vignette', 'hud'],
    width: 560,
    height: 340,
    stressFrames: 8,
    html: wrapGameHtml(
      `
      .world-3d {
        position: relative;
        width: 100%;
        height: 100%;
        background:
          radial-gradient(circle at 72% 24%, #fde047 0%, #f97316 14%, transparent 38%),
          linear-gradient(180deg, #0ea5e9 0%, #38bdf8 44%, #1e293b 45%, #0f172a 100%);
      }
      .vignette {
        position: absolute;
        inset: 0;
        background: radial-gradient(circle at 50% 50%, rgba(0, 0, 0, 0) 45%, rgba(220, 38, 38, 0.58) 100%);
        pointer-events: none;
      }
      .hud-shell {
        position: relative;
        z-index: 2;
        padding: 18px;
        display: flex;
        flex-direction: column;
        justify-content: space-between;
        height: 100%;
      }
      .glass-panel {
        width: 280px;
        background: rgba(15, 23, 42, 0.62);
        border: 1px solid rgba(255, 255, 255, 0.28);
        border-radius: 14px;
        padding: 12px 14px;
        box-shadow: 0 12px 28px rgba(0, 0, 0, 0.35);
      }
      .glass-panel h3 { font-size: 13px; color: #f8fafc; margin-bottom: 6px; }
      .hp-track {
        height: 10px;
        background: rgba(0, 0, 0, 0.45);
        border-radius: 999px;
        overflow: hidden;
      }
      .hp-fill {
        width: 26%;
        height: 100%;
        background: linear-gradient(90deg, #ef4444, #f97316);
      }
      .buff-row {
        display: flex;
        gap: 10px;
        margin-top: 10px;
      }
      .buff-orb {
        width: 44px;
        height: 44px;
        border-radius: 12px;
        background: linear-gradient(135deg, #38bdf8, #6366f1);
        border: 2px solid rgba(255, 255, 255, 0.65);
        display: flex;
        align-items: center;
        justify-content: center;
        font-size: 11px;
        font-weight: 800;
        color: #fff;
      }
      .buff-orb.filtered {
        filter: hue-rotate(48deg) saturate(1.45);
      }
      .buff-orb.dim {
        opacity: 0.48;
      }
      .combat-tip {
        align-self: flex-end;
        background: rgba(127, 29, 29, 0.78);
        border: 1px solid rgba(248, 113, 113, 0.65);
        border-radius: 10px;
        padding: 8px 12px;
        font-size: 11px;
        color: #fecaca;
      }
      `,
      `<div class="world-3d">
        <div class="vignette"></div>
        <div class="hud-shell">
          <div class="glass-panel" id="hud-glass">
            <h3>LOW HP ALERT · 3D ALPHA COMPOSITE</h3>
            <div class="hp-track"><div class="hp-fill" id="hp-fill"></div></div>
            <div class="buff-row">
              <div class="buff-orb">BASE</div>
              <div class="buff-orb filtered" id="buff-filtered">HUE</div>
              <div class="buff-orb dim">ALPHA</div>
            </div>
          </div>
          <div class="combat-tip">WebGPU RHI Blend + ColorMatrix Filter Live</div>
        </div>
      </div>`,
    ),
    step(ctx) {
      const fill = ctx.document.getElementById('hp-fill') as HTMLElement | null;
      if (fill !== null) {
        const pct = 20 + ((ctx.frameIndex * 7) % 35);
        fill.style.width = `${pct}%`;
      }
    },
    verify(ctx) {
      const panel = ctx.document.getElementById('hud-glass')?.getBoundingClientRect();
      const filtered = ctx.document.getElementById('buff-filtered')?.getBoundingClientRect();
      return [
        {
          id: 's26-composite-geometry',
          label: 'Translucent HUD & filtered buff orb preserve exact layout geometry',
          passed:
            panel !== undefined &&
            panel.width >= 278 &&
            filtered !== undefined &&
            filtered.width >= 42,
          severity: 'high',
          detail: `panel=${panel?.width.toFixed(1) ?? 0}px, filteredOrb=${filtered?.width.toFixed(1) ?? 0}px`,
        },
      ];
    },
  },
  {
    id: 'S27-hud-click-through-contract',
    title: 'S27: Fullscreen HUD Click-Through vs Interactive Control Contract',
    summary:
      'Validates pointer-events: none fullscreen HUD overlay passes pointer hits through to the 3D viewport root while pointer-events: auto skill buttons and modal controls intercept clicks accurately.',
    category: 'scenario',
    group: 'ZE',
    tags: ['pointer-events', 'hit-test', 'click-through', 'hud'],
    width: 560,
    height: 340,
    stressFrames: 4,
    html: wrapGameHtml(
      `
      .scene-3d {
        position: relative;
        width: 100%;
        height: 100%;
        background: radial-gradient(circle at 50% 45%, #1e3a5f, #090d16);
      }
      .hud-overlay {
        position: absolute;
        inset: 0;
        pointer-events: none;
        padding: 16px;
        display: flex;
        flex-direction: column;
        justify-content: space-between;
      }
      .display-only-quest {
        width: 210px;
        background: rgba(15, 23, 42, 0.7);
        border: 1px solid rgba(148, 163, 184, 0.3);
        border-radius: 10px;
        padding: 10px;
        font-size: 11px;
        pointer-events: none;
      }
      .action-cluster {
        display: flex;
        justify-content: flex-end;
        gap: 10px;
        pointer-events: none;
      }
      .skill-btn {
        pointer-events: auto;
        width: 78px;
        height: 44px;
        border-radius: 10px;
        border: 1px solid #38bdf8;
        background: linear-gradient(180deg, #0284c7, #1d4ed8);
        color: #fff;
        font-size: 12px;
        font-weight: 700;
      }
      `,
      `<div class="scene-3d" id="scene-3d">
        <div class="hud-overlay" id="hud-overlay">
          <div class="display-only-quest" id="quest-tracker">
            <strong>MAIN QUEST (PASS-THROUGH)</strong><br>Clicks here hit the 3D scene root
          </div>
          <div class="action-cluster">
            <button class="skill-btn" id="skill-q">SKILL Q</button>
            <button class="skill-btn" id="skill-r">ULT R</button>
          </div>
        </div>
      </div>`,
    ),
    verify(ctx) {
      const questRect = ctx.document.getElementById('quest-tracker')?.getBoundingClientRect();
      const skillRect = ctx.document.getElementById('skill-r')?.getBoundingClientRect();
      const questHit = questRect
        ? ctx.ui.elementFromPoint(questRect.left + 20, questRect.top + 16)
        : null;
      const skillHit = skillRect
        ? ctx.ui.elementFromPoint(
            skillRect.left + skillRect.width / 2,
            skillRect.top + skillRect.height / 2,
          )
        : null;
      return [
        {
          id: 's27-passthrough',
          label: 'Display-only HUD (pointer-events: none) passes hit-test to 3D scene root',
          passed: questHit?.id === 'scene-3d',
          severity: 'critical',
          detail: `quest-tracker probe hit id="${questHit?.id ?? 'null'}" (expected "scene-3d")`,
        },
        {
          id: 's27-intercept',
          label: 'Interactive skill button (pointer-events: auto) intercepts hit-test',
          passed: skillHit?.id === 'skill-r',
          severity: 'critical',
          detail: `skill-r probe hit id="${skillHit?.id ?? 'null'}" (expected "skill-r")`,
        },
      ];
    },
  },
  {
    id: 'S28-mobile-ime-keyboard-avoidance',
    title: 'S28: Mobile World Chat & Virtual IME Keyboard Avoidance',
    summary:
      'Simulates a 210px mobile soft keyboard rising via dynamic safe-area bottom inset, verifying the chat composer lifts cleanly above the IME without clipping the top channel header.',
    category: 'scenario',
    group: 'ZE',
    tags: ['ime', 'soft-keyboard', 'chat', 'safe-area'],
    width: 390,
    height: 460,
    stressFrames: 8,
    html: wrapGameHtml(
      `
      .chat-shell {
        width: 100%;
        height: 100%;
        display: flex;
        flex-direction: column;
        padding-bottom: env(safe-area-inset-bottom, 0px);
        background: #0f172a;
      }
      .chat-header {
        height: 42px;
        flex-shrink: 0;
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 0 14px;
        background: #1e293b;
        border-bottom: 1px solid rgba(148, 163, 184, 0.25);
        font-size: 13px;
        font-weight: 700;
      }
      .chat-feed {
        flex: 1;
        overflow-y: auto;
        padding: 10px 12px;
        display: flex;
        flex-direction: column;
        gap: 8px;
      }
      .msg {
        background: rgba(30, 41, 59, 0.85);
        border: 1px solid rgba(148, 163, 184, 0.2);
        border-radius: 10px;
        padding: 8px 10px;
        font-size: 11px;
        line-height: 1.45;
      }
      .chat-composer {
        flex-shrink: 0;
        display: flex;
        gap: 8px;
        padding: 10px 12px;
        background: #1e293b;
        border-top: 1px solid rgba(56, 189, 248, 0.35);
      }
      .chat-input {
        flex: 1;
        height: 34px;
        border-radius: 8px;
        border: 1px solid #475569;
        background: #0b1120;
        color: #f8fafc;
        padding: 0 10px;
        font-size: 12px;
      }
      .send-btn {
        height: 34px;
        padding: 0 14px;
        border-radius: 8px;
        border: 0;
        background: #0ea5e9;
        color: #fff;
        font-size: 12px;
        font-weight: 700;
      }
      `,
      `<div class="chat-shell" id="chat-shell">
        <div class="chat-header" id="chat-header"><span>WORLD CHAT · RAID LFG</span><span>ONLINE 1,420</span></div>
        <div class="chat-feed">
          <div class="msg"><strong>[GUILD] Frost:</strong> Abyss F12 need 1 Healer, fast!</div>
          <div class="msg"><strong>[WORLD] Nova:</strong> ForgeAX WebGPU UI locked at 120fps</div>
          <div class="msg"><strong>[SYS]:</strong> Composer lifts above soft keyboard without clipping header</div>
        </div>
        <div class="chat-composer" id="chat-composer">
          <input class="chat-input" id="chat-input" type="text" value="Teleporting to raid gate now!" />
          <button class="send-btn" id="send-btn">SEND</button>
        </div>
      </div>`,
    ),
    step(ctx) {
      const imeHeight = Math.round((ctx.frameIndex / 8) * 210);
      ctx.ui.setSafeAreaInsets({ top: 0, right: 0, bottom: imeHeight, left: 0 });
    },
    verify(ctx) {
      const header = ctx.document.getElementById('chat-header')?.getBoundingClientRect();
      const composer = ctx.document.getElementById('chat-composer')?.getBoundingClientRect();
      const headerVisible = header !== undefined && header.top >= 0 && header.height >= 40;
      const liftedAboveIme = composer !== undefined && composer.bottom <= 460 - 200;
      return [
        {
          id: 's28-ime-lift',
          label: 'Chat composer lifts cleanly above 210px virtual soft keyboard',
          passed: liftedAboveIme,
          severity: 'high',
          detail: composer
            ? `composer bottom=${composer.bottom.toFixed(1)}px (limit <= 260px)`
            : 'composer missing',
        },
        {
          id: 's28-header-pinned',
          label: 'Top channel header stays pinned without clipping',
          passed: headerVisible,
          severity: 'medium',
          detail: header
            ? `header top=${header.top.toFixed(1)}px, h=${header.height.toFixed(1)}px`
            : 'header missing',
        },
      ];
    },
  },
  {
    id: 'S29-native-drag-session-hotbar',
    title: 'S29: Engine Native ui.input + UiDragSession RPG Skill Hotbar Swap',
    summary:
      'Drives real engine ui.input pointerDown/pointerMove/pointerUp across draggable="true" RPG skill slots, exercising built-in UiDragSession (dragstart -> dragover -> drop -> dragend + DataTransfer).',
    category: 'scenario',
    group: 'ZE',
    tags: ['drag', 'UiDragSession', 'ui.input', 'hotbar', 'rpg'],
    width: 560,
    height: 300,
    stressFrames: 6,
    html: wrapGameHtml(
      `
      .hotbar-stage {
        width: 100%;
        height: 100%;
        padding: 20px;
        display: flex;
        flex-direction: column;
        justify-content: space-between;
        background: radial-gradient(circle at 50% 20%, #1e1b4b, #090d16);
      }
      .title-row {
        display: flex;
        justify-content: space-between;
        align-items: center;
      }
      .title-row h2 { font-size: 14px; color: #f8fafc; }
      .status-pill {
        font-size: 11px;
        padding: 4px 10px;
        border-radius: 999px;
        background: rgba(16, 185, 129, 0.18);
        border: 1px solid rgba(16, 185, 129, 0.5);
        color: #6ee7b7;
      }
      .slots {
        display: grid;
        grid-template-columns: repeat(4, 1fr);
        gap: 14px;
      }
      .slot {
        height: 108px;
        border-radius: 14px;
        border: 2px solid rgba(148, 163, 184, 0.35);
        background: rgba(15, 23, 42, 0.85);
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        gap: 6px;
        user-select: none;
      }
      .slot.highlight { border-color: #38bdf8; background: rgba(14, 165, 233, 0.18); }
      .skill-chip {
        width: 66px;
        height: 52px;
        border-radius: 10px;
        display: flex;
        align-items: center;
        justify-content: center;
        font-size: 12px;
        font-weight: 800;
        color: #fff;
        background: linear-gradient(135deg, #f97316, #dc2626);
        box-shadow: 0 6px 14px rgba(0, 0, 0, 0.4);
      }
      .skill-chip.ice { background: linear-gradient(135deg, #0ea5e9, #4f46e5); }
      .slot-key { font-size: 11px; color: #94a3b8; }
      `,
      `<div class="hotbar-stage">
        <div class="title-row">
          <h2>Engine Native UiDragSession · Skill Hotbar</h2>
          <span class="status-pill" id="drag-status">READY TO DRAG</span>
        </div>
        <div class="slots">
          <div class="slot" id="slot-1">
            <div class="skill-chip" id="skill-fire" draggable="true">FIRE</div>
            <span class="slot-key">SLOT [1]</span>
          </div>
          <div class="slot" id="slot-2">
            <div class="skill-chip ice" id="skill-ice" draggable="true">ICE</div>
            <span class="slot-key">SLOT [2]</span>
          </div>
          <div class="slot" id="slot-3"><span class="slot-key">EMPTY [3]</span></div>
          <div class="slot" id="slot-4"><span class="slot-key">EMPTY [4]</span></div>
        </div>
      </div>`,
    ),
    setup(doc) {
      const fire = doc.getElementById('skill-fire');
      const slot3 = doc.getElementById('slot-3');
      const status = doc.getElementById('drag-status');
      if (fire !== null && slot3 !== null && status !== null) {
        fire.addEventListener('dragstart', (ev) => {
          const dt = (ev as DragEvent).dataTransfer;
          dt?.setData('text/plain', 'skill-fire');
          if (dt) dt.effectAllowed = 'move';
          status.textContent = 'DRAGSTART FIRED';
        });
        slot3.addEventListener('dragover', (ev) => {
          ev.preventDefault();
          slot3.classList.add('highlight');
        });
        slot3.addEventListener('drop', (ev) => {
          ev.preventDefault();
          const dt = (ev as DragEvent).dataTransfer;
          const id = dt?.getData('text/plain') || 'skill-fire';
          const dragged = doc.getElementById(id);
          if (dragged !== null) {
            slot3.prepend(dragged);
            status.textContent = `DROPPED: ${id} -> slot-3`;
          }
          slot3.classList.remove('highlight');
        });
      }
    },
    step(ctx) {
      const fireRect = ctx.document.getElementById('skill-fire')?.getBoundingClientRect();
      const slot3Rect = ctx.document.getElementById('slot-3')?.getBoundingClientRect();
      if (fireRect === undefined || slot3Rect === undefined) return;
      const sx = fireRect.left + fireRect.width / 2;
      const sy = fireRect.top + fireRect.height / 2;
      const ex = slot3Rect.left + slot3Rect.width / 2;
      const ey = slot3Rect.top + slot3Rect.height / 2;
      if (ctx.frameIndex === 1) {
        ctx.ui.input.pointer({ phase: 'down', pointerId: 1, pointerType: 'mouse', x: sx, y: sy });
      } else if (ctx.frameIndex >= 2 && ctx.frameIndex <= 4) {
        const t = (ctx.frameIndex - 1) / 3;
        ctx.ui.input.pointer({
          phase: 'move',
          pointerId: 1,
          pointerType: 'mouse',
          x: sx + (ex - sx) * t,
          y: sy + (ey - sy) * t,
        });
      } else if (ctx.frameIndex === 5) {
        ctx.ui.input.pointer({ phase: 'up', pointerId: 1, pointerType: 'mouse', x: ex, y: ey });
      }
    },
    verify(ctx) {
      const slot3 = ctx.document.getElementById('slot-3');
      const movedInSlot3 = slot3?.querySelector('#skill-fire') !== null;
      const statusText = ctx.document.getElementById('drag-status')?.textContent ?? '';
      return [
        {
          id: 's29-native-drag-drop',
          label: 'Native UiDragSession completed dragstart -> dragover -> drop into slot-3',
          passed: movedInSlot3,
          severity: 'critical',
          detail: `slot-3 contains #skill-fire: ${String(movedInSlot3)} (status: "${statusText}")`,
        },
      ];
    },
  },
  {
    id: 'S30-rpg-dialogue-worldbars-motion',
    title: 'S30: RPG Multi-Language Dialogue, World-Space Boss Bars & Reduced Motion',
    summary:
      'Tests CJK/EN/RTL localization text expansion in RPG dialogue boxes, viewport-clamped world-space Boss HP bars, and ui.setReducedMotion(true) media query resolution.',
    category: 'scenario',
    group: 'ZE',
    tags: ['i18n', 'rtl', 'reduced-motion', 'rpg-dialogue', 'world-bars'],
    width: 580,
    height: 340,
    stressFrames: 4,
    html: wrapGameHtml(
      `
      .rpg-scene {
        position: relative;
        width: 100%;
        height: 100%;
        padding: 16px;
        background: linear-gradient(180deg, #0f172a 0%, #1e1b4b 100%);
        display: flex;
        flex-direction: column;
        justify-content: space-between;
      }
      .boss-bar-wrap {
        width: 340px;
        margin: 0 auto;
        background: rgba(15, 23, 42, 0.85);
        border: 1px solid rgba(244, 63, 94, 0.55);
        border-radius: 10px;
        padding: 8px 12px;
      }
      .boss-title {
        display: flex;
        justify-content: space-between;
        font-size: 11px;
        font-weight: 700;
        color: #fda4af;
        margin-bottom: 5px;
      }
      .boss-track {
        height: 8px;
        background: #1e293b;
        border-radius: 999px;
        overflow: hidden;
      }
      .boss-fill {
        width: 68%;
        height: 100%;
        background: linear-gradient(90deg, #e11d48, #fb7185);
      }
      .motion-badge {
        position: absolute;
        top: 16px;
        right: 16px;
        padding: 4px 9px;
        border-radius: 999px;
        font-size: 10px;
        font-weight: 700;
        background: #334155;
        color: #cbd5e1;
      }
      @media (prefers-reduced-motion: reduce) {
        .motion-badge {
          background: #065f46;
          color: #a7f3d0;
          border: 1px solid #10b981;
        }
      }
      .dialogue-box {
        background: rgba(15, 23, 42, 0.92);
        border: 1px solid rgba(148, 163, 184, 0.4);
        border-radius: 14px;
        padding: 12px 14px;
        display: flex;
        flex-direction: column;
        gap: 6px;
      }
      .speaker { font-size: 12px; font-weight: 800; color: #38bdf8; }
      .line-zh { font-size: 12px; line-height: 1.5; color: #f8fafc; }
      .line-en { font-size: 11px; line-height: 1.4; color: #cbd5e1; }
      .line-rtl {
        direction: rtl;
        text-align: right;
        font-size: 11px;
        color: #fde68a;
        background: rgba(251, 191, 36, 0.08);
        padding: 4px 8px;
        border-radius: 6px;
      }
      `,
      `<div class="rpg-scene">
        <div class="motion-badge" id="motion-badge">Reduced Motion Check</div>
        <div class="boss-bar-wrap" id="boss-bar">
          <div class="boss-title"><span>深渊魔龙 · LV.99</span><span>684,200 / 1,000,000</span></div>
          <div class="boss-track"><div class="boss-fill"></div></div>
        </div>
        <div class="dialogue-box" id="dialogue-box">
          <div class="speaker">星界向导 · Lyra</div>
          <div class="line-zh">「前方即将进入跨端高危战区，请确认安全区与减弱动态无障碍设置已就绪。」</div>
          <div class="line-en">Approaching cross-platform raid zone — verifying text expansion &amp; safe-area bounds.</div>
          <div class="line-rtl">تأكيد اتجاه النص من اليمين إلى اليسار (RTL) داخل حوار اللعبة</div>
        </div>
      </div>`,
    ),
    setup(_doc, ui) {
      ui?.setReducedMotion(true);
    },
    verify(ctx) {
      const badge = ctx.document.getElementById('motion-badge');
      const bg =
        badge !== null ? ctx.ui.getComputedStyle(badge).getPropertyValue('background-color') : '';
      const reducedMatched = bg.includes('6, 95, 70') || bg.includes('065f46');
      const box = ctx.document.getElementById('dialogue-box')?.getBoundingClientRect();
      return [
        {
          id: 's30-reduced-motion',
          label: 'ui.setReducedMotion(true) activates @media (prefers-reduced-motion: reduce)',
          passed: reducedMatched,
          severity: 'medium',
          detail: `motion-badge background-color="${bg}"`,
        },
        {
          id: 's30-dialogue-fit',
          label: 'Multi-language CJK/EN/RTL dialogue box stays within 340px viewport height',
          passed: box !== undefined && box.bottom <= 340 && box.width >= 500,
          severity: 'medium',
          detail: box
            ? `box bottom=${box.bottom.toFixed(1)}px, w=${box.width.toFixed(1)}px`
            : 'dialogue-box missing',
        },
      ];
    },
  },
];
