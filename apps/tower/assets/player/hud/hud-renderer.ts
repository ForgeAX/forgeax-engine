import type { UiAsset, UiInstance } from '@forgeax/engine/ui';
import type { GamepadGlyphStyle, PlayerHudSnapshot } from '../contracts/combat-contract.ts';
import { KIT_UI_GUIDS, guidText } from '../contracts/package-guids.ts';
import {
  type SoulsHudAnimState,
  createDefaultPlayerHudSnapshot,
  createSoulsHudAnimState,
  stepSoulsHudAnimState,
} from './hud-state.ts';

/** Exact minimal control hint string displayed at bottom-right while active. */
export const SOULS_HUD_CONTROL_HINT_TEXT =
  'Click Lock Mouse · Tab Mode · T Dummy · G Dummy Attack · Q/MMB Lock · Wheel Switch · R Estus' as const;
export const SOULS_HUD_CONTROL_HINT_PS5 =
  'L Move · R Camera/Switch · R3 Lock · ○ Roll/Sprint · R1 Light · R2 Heavy · L1 Guard · □ Estus';
export const SOULS_HUD_CONTROL_HINT_XBOX =
  'LS Move · RS Camera/Switch · RS Lock · B Roll/Sprint · RB Light · RT Heavy · LB Guard · X Estus';

/** Portable ShadowRoot HTML fragment validated by ForgeAX `UI_AUTHORING_PROFILE`. */
export const SOULS_HUD_HTML = `
<div
  class="souls-hud-root"
  data-ui-part="souls-hud-root"
  data-active="false"
  aria-hidden="true"
  hidden
>
  <section class="status-cluster" data-ui-part="status-cluster" aria-label="Player Vitals">
    <div class="bar-frame bar-frame-hp" data-ui-part="hp-bar-frame">
      <div class="bar-track">
        <div class="bar-ghost" data-ui-part="hp-ghost-fill"></div>
        <div class="bar-fill bar-fill-hp" data-ui-part="hp-fill"></div>
        <div class="bar-gloss"></div>
      </div>
    </div>
    <div class="bar-frame bar-frame-stamina" data-ui-part="stamina-bar-frame" data-exhausted="false">
      <div class="bar-track">
        <div class="bar-ghost" data-ui-part="stamina-ghost-fill"></div>
        <div class="bar-fill bar-fill-stamina" data-ui-part="stamina-fill"></div>
        <div class="bar-gloss"></div>
      </div>
    </div>
  </section>

  <section class="estus-slot-wrap" data-ui-part="estus-slot-wrap" aria-label="Estus Flask">
    <div class="estus-slot" data-ui-part="estus-slot" data-empty="false">
      <div class="estus-aura" data-ui-part="estus-aura"></div>
      <div class="estus-icon" data-ui-part="estus-icon"></div>
      <span class="estus-count" data-ui-slot="estus-count">5</span>
    </div>
    <span class="estus-key-badge" data-ui-part="estus-key-badge">[R]</span>
  </section>

  <div class="lock-reticle-anchor" data-ui-part="lock-reticle-anchor" data-visible="false" hidden>
    <div class="target-hp-frame" data-ui-part="target-hp-frame" data-visible="false" hidden>
      <div class="target-hp-track">
        <div class="target-hp-ghost" data-ui-part="target-hp-ghost"></div>
        <div class="target-hp-fill" data-ui-part="target-hp-fill"></div>
      </div>
    </div>
    <div class="lock-reticle-ring" data-ui-part="lock-reticle-ring">
      <div class="lock-reticle-dot" data-ui-part="lock-reticle-dot"></div>
    </div>
  </div>

  <aside class="control-hint" data-ui-part="control-hint" data-locked="false" data-visible="true">
    <span class="control-hint-text" data-ui-slot="control-hint-text">${SOULS_HUD_CONTROL_HINT_TEXT}</span>
  </aside>
</div>
`.trim();

/** Portable ShadowRoot CSS validated by ForgeAX `UI_AUTHORING_PROFILE` (zero external assets). */
export const SOULS_HUD_CSS = `
:host {
  --fx-souls-bezel: #8f754a;
  --fx-souls-bezel-hi: #c8aa70;
  --fx-souls-bezel-dark: #1b1610;
  --fx-souls-track: #0d0c0f;
  --fx-souls-hp-top: #a32327;
  --fx-souls-hp-mid: #731317;
  --fx-souls-hp-bot: #47090b;
  --fx-souls-stamina-top: #2f804b;
  --fx-souls-stamina-mid: #1d5931;
  --fx-souls-stamina-bot: #10361d;
  --fx-souls-ghost-top: #edd07c;
  --fx-souls-ghost-bot: #b58f3b;
  --fx-souls-slot-bg: rgb(11 11 15 / 78%);
  --fx-souls-text: #ebe2cf;
  --fx-souls-text-muted: #cfc4ae;
  --fx-souls-amber: #f5b449;

  display: block;
  position: relative;
  width: 100%;
  height: 100%;
  pointer-events: none;
  user-select: none;
  font-family: Georgia, "Times New Roman", serif;
  font-variant-numeric: tabular-nums;
  color: var(--fx-souls-text);
}

.souls-hud-root,
.souls-hud-root * {
  pointer-events: none;
  box-sizing: border-box;
}

.souls-hud-root {
  position: absolute;
  inset: 0;
  overflow: hidden;
  pointer-events: none;
}

.souls-hud-root[hidden],
.souls-hud-root[data-active='false'] {
  display: none;
}

/* Top-left Dark Souls III vital status bars */
.status-cluster {
  position: absolute;
  top: 22px;
  left: 24px;
  display: flex;
  flex-direction: column;
  gap: 7px;
}

.bar-frame {
  position: relative;
  padding: 2px;
  background: linear-gradient(180deg, rgb(34 29 22 / 94%) 0%, rgb(14 12 11 / 96%) 100%);
  border: 1px solid var(--fx-souls-bezel);
  box-shadow:
    0 2px 8px rgb(0 0 0 / 72%),
    0 0 0 1px var(--fx-souls-bezel-dark),
    inset 0 1px 0 rgb(200 170 112 / 36%);
}

.bar-frame-hp {
  width: 288px;
  height: 14px;
}

.bar-frame-stamina {
  width: 216px;
  height: 11px;
}

.bar-frame-stamina[data-exhausted='true'] {
  border-color: #6b5839;
}

.bar-track {
  position: relative;
  width: 100%;
  height: 100%;
  overflow: hidden;
  background: linear-gradient(180deg, #09080a 0%, #151317 100%);
  box-shadow: inset 0 1px 3px rgb(0 0 0 / 85%);
}

.bar-ghost {
  position: absolute;
  top: 0;
  left: 0;
  bottom: 0;
  width: 100%;
  background: linear-gradient(180deg, var(--fx-souls-ghost-top) 0%, var(--fx-souls-ghost-bot) 100%);
}

.bar-fill {
  position: absolute;
  top: 0;
  left: 0;
  bottom: 0;
  width: 100%;
}

.bar-fill-hp {
  background: linear-gradient(
    180deg,
    var(--fx-souls-hp-top) 0%,
    var(--fx-souls-hp-mid) 56%,
    var(--fx-souls-hp-bot) 100%
  );
}

.bar-fill-stamina {
  background: linear-gradient(
    180deg,
    var(--fx-souls-stamina-top) 0%,
    var(--fx-souls-stamina-mid) 56%,
    var(--fx-souls-stamina-bot) 100%
  );
}

.bar-gloss {
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  height: 36%;
  background: linear-gradient(180deg, rgb(255 245 224 / 16%) 0%, rgb(255 245 224 / 0%) 100%);
}

/* Bottom-left Estus Flask quick slot */
.estus-slot-wrap {
  position: absolute;
  left: 24px;
  bottom: 22px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
}

.estus-slot {
  position: relative;
  width: 56px;
  height: 66px;
  display: flex;
  align-items: center;
  justify-content: center;
  background: linear-gradient(180deg, rgb(20 18 22 / 86%) 0%, var(--fx-souls-slot-bg) 100%);
  border: 1px solid var(--fx-souls-bezel);
  box-shadow:
    0 4px 14px rgb(0 0 0 / 74%),
    0 0 0 1px var(--fx-souls-bezel-dark),
    inset 0 0 0 1px rgb(200 170 112 / 20%),
    inset 0 10px 18px rgb(0 0 0 / 45%);
}

.estus-slot[data-empty='true'] {
  border-color: #5a4c36;
}

.estus-aura {
  position: absolute;
  inset: 8px;
  border-radius: 50%;
  background: radial-gradient(
    circle,
    rgb(245 170 54 / 32%) 0%,
    rgb(212 110 24 / 12%) 52%,
    rgb(0 0 0 / 0%) 76%
  );
}

.estus-slot[data-empty='true'] .estus-aura {
  opacity: 0;
}

.estus-icon {
  position: relative;
  width: 38px;
  height: 46px;
  display: flex;
  align-items: center;
  justify-content: center;
}

.estus-count {
  position: absolute;
  right: 5px;
  bottom: 3px;
  font-size: 14px;
  font-weight: 700;
  line-height: 1;
  color: #f4ebd6;
  text-shadow:
    0 1px 2px rgb(0 0 0 / 95%),
    0 0 6px rgb(0 0 0 / 85%);
}

.estus-slot[data-empty='true'] .estus-count {
  color: #827b70;
}

.estus-key-badge {
  padding: 1px 6px;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.04em;
  color: var(--fx-souls-bezel-hi);
  background: rgb(12 11 14 / 82%);
  border: 1px solid rgb(143 117 74 / 52%);
  text-shadow: 0 1px 2px rgb(0 0 0 / 90%);
}

/* Screen-projected Lock-On Reticle + Enemy HP bar */
.lock-reticle-anchor {
  position: absolute;
  top: 50%;
  left: 50%;
  transform: translate(-50%, -50%);
}

.lock-reticle-anchor[hidden],
.lock-reticle-anchor[data-visible='false'] {
  display: none;
}

.target-hp-frame {
  position: absolute;
  left: 50%;
  bottom: 20px;
  width: 78px;
  height: 6px;
  padding: 1px;
  transform: translateX(-50%);
  background: rgb(16 14 14 / 90%);
  border: 1px solid rgb(143 117 74 / 76%);
  box-shadow: 0 1px 6px rgb(0 0 0 / 82%);
}

.target-hp-frame[hidden],
.target-hp-frame[data-visible='false'] {
  display: none;
}

.target-hp-track {
  position: relative;
  width: 100%;
  height: 100%;
  overflow: hidden;
  background: #0d0b0d;
}

.target-hp-ghost {
  position: absolute;
  top: 0;
  left: 0;
  bottom: 0;
  width: 100%;
  background: linear-gradient(180deg, var(--fx-souls-ghost-top) 0%, var(--fx-souls-ghost-bot) 100%);
}

.target-hp-fill {
  position: absolute;
  top: 0;
  left: 0;
  bottom: 0;
  width: 100%;
  background: linear-gradient(180deg, #b52429 0%, #6e1014 100%);
}

.lock-reticle-ring {
  position: relative;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  border: 1.5px solid rgb(255 255 255 / 78%);
  box-shadow:
    0 0 8px rgb(255 255 255 / 62%),
    0 0 16px rgb(214 228 255 / 35%),
    inset 0 0 5px rgb(255 255 255 / 38%);
  transform-origin: center center;
}

.lock-reticle-dot {
  position: absolute;
  top: 50%;
  left: 50%;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  transform: translate(-50%, -50%);
  background: #ffffff;
  box-shadow:
    0 0 5px #ffffff,
    0 0 10px rgb(255 255 255 / 88%);
}

/* Bottom-right subtle control hint */
.control-hint {
  position: absolute;
  right: 22px;
  bottom: 18px;
  padding: 5px 10px;
  background: rgb(10 10 14 / 58%);
  border: 1px solid rgb(143 117 74 / 28%);
  box-shadow: 0 2px 10px rgb(0 0 0 / 45%);
  max-width: calc(100% - 44px);
  text-align: right;
}

.control-hint[hidden],
.control-hint[data-visible='false'] {
  display: none;
}

.control-hint-text {
  font-family: ui-sans-serif, system-ui, -apple-system, sans-serif;
  font-size: 11px;
  font-weight: 500;
  letter-spacing: 0.03em;
  color: var(--fx-souls-text-muted);
  text-shadow: 0 1px 2px rgb(0 0 0 / 92%);
}
`.trim();

/** Builds the portable ForgeAX `UiAsset` descriptor for the Dark Souls III minimal HUD. */
export function createSoulsHudUiAsset(guid: string = guidText(KIT_UI_GUIDS.soulsHudUi)): UiAsset {
  return {
    guid,
    html: SOULS_HUD_HTML,
    css: SOULS_HUD_CSS,
    sourcePath: 'hud/souls-hud.ui.html',
  };
}

/** Default frozen `UiAsset` instance bound to `KIT_UI_GUIDS.soulsHudUi`. */
export const SOULS_HUD_UI_ASSET: UiAsset = Object.freeze(createSoulsHudUiAsset());

export interface SoulsHudRendererOptions {
  readonly root: UiInstance['host'];
  /** Render layer mapped to host `zIndex` (default: `40`, below debug drawers at `50+`). */
  readonly layer?: number;
  /** Optional custom `UiAsset` override (defaults to `SOULS_HUD_UI_ASSET`). */
  readonly asset?: UiAsset;
  /** Optional initial snapshot (defaults to inactive snapshot). */
  readonly initialSnapshot?: PlayerHudSnapshot;
  /** Whether to animate automatically while active (default: `true`). */
  readonly autoAnimate?: boolean;
}

export interface SoulsHudRendererHandle {
  readonly ui: UiInstance;
  readonly getSnapshot: () => PlayerHudSnapshot;
  readonly getAnimState: () => Readonly<SoulsHudAnimState>;
  /** Replaces the latest authoritative snapshot and immediately paints updated DOM state. */
  readonly applySnapshot: (snapshot: PlayerHudSnapshot) => void;
  readonly setGamepadGlyphStyle: (style: GamepadGlyphStyle) => void;
  /** Deterministically advances animation state by `dtSec` and updates the ShadowRoot DOM. */
  readonly step: (dtSec: number) => void;
  /** Disposes the ShadowRoot mount, animation ticker, and all listeners. */
  readonly dispose: () => void;
}

interface SoulsHudSurface {
  readonly ui: UiInstance;
  paint(snapshot: PlayerHudSnapshot, animState: SoulsHudAnimState): void;
  setLabels(badge: string, hint: string): void;
  requestFrame?: (tick: (timeMs: number) => void) => number;
  cancelFrame?: (id: number) => void;
}

/** Drives presentation state using only the bindings supplied by the frontend. */
export function createSoulsHudRenderer(
  options: SoulsHudRendererOptions,
  surface: SoulsHudSurface,
): SoulsHudRendererHandle {
  const ui = surface.ui;
  let snapshot: PlayerHudSnapshot = options.initialSnapshot ?? createDefaultPlayerHudSnapshot();
  const animState = createSoulsHudAnimState(snapshot);

  let rafId: number | null = null;
  let lastRafTimeMs: number | null = null;
  let disposed = false;
  let glyphStyle: GamepadGlyphStyle = 'xbox';
  let displayedStyle: 'kbm' | GamepadGlyphStyle | undefined;
  const updateGlyphs = (): void => {
    const style = snapshot.inputDevice === 'gamepad' ? glyphStyle : 'kbm';
    if (displayedStyle === style) return;
    displayedStyle = style;
    if (style === 'kbm') surface.setLabels('[R]', SOULS_HUD_CONTROL_HINT_TEXT);
    else if (style === 'playstation') surface.setLabels('[□]', SOULS_HUD_CONTROL_HINT_PS5);
    else surface.setLabels('[X]', SOULS_HUD_CONTROL_HINT_XBOX);
  };

  const paint = (): void => surface.paint(snapshot, animState);

  const stopRaf = (): void => {
    if (rafId !== null) surface.cancelFrame?.(rafId);
    rafId = null;
    lastRafTimeMs = null;
  };

  const autoAnimate = options.autoAnimate !== false;

  const ensureRafRunning = (): void => {
    if (!autoAnimate || disposed || !snapshot.active) {
      stopRaf();
      return;
    }
    const requestFrame = surface.requestFrame;
    if (rafId !== null || !requestFrame) return;

    const tick = (timestampMs: number): void => {
      rafId = null;
      if (disposed || !snapshot.active) {
        lastRafTimeMs = null;
        return;
      }
      const dtSec =
        lastRafTimeMs !== null && Number.isFinite(timestampMs)
          ? Math.max(0, Math.min((timestampMs - lastRafTimeMs) / 1000, 0.1))
          : 1 / 60;
      lastRafTimeMs = timestampMs;

      stepSoulsHudAnimState(animState, snapshot, dtSec);
      paint();
      rafId = requestFrame(tick);
    };

    rafId = requestFrame(tick);
  };

  const applySnapshot = (next: PlayerHudSnapshot): void => {
    if (disposed) return;
    snapshot = next;
    stepSoulsHudAnimState(animState, snapshot, 0);
    updateGlyphs();
    paint();
    ensureRafRunning();
  };

  const step = (dtSec: number): void => {
    if (disposed) return;
    stepSoulsHudAnimState(animState, snapshot, dtSec);
    paint();
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    stopRaf();
    ui.dispose();
  };

  ui.signal.addEventListener(
    'abort',
    () => {
      disposed = true;
      stopRaf();
    },
    { once: true },
  );

  updateGlyphs();
  paint();
  ensureRafRunning();

  return {
    ui,
    getSnapshot: () => snapshot,
    getAnimState: () => animState,
    applySnapshot,
    setGamepadGlyphStyle: (style) => {
      if (disposed) return;
      glyphStyle = style;
      updateGlyphs();
    },
    step,
    dispose,
  };
}

// Preserve the standalone mount entry point. Only the frontend owns the UI surface.
export { mountSoulsHud } from './souls-hud-plugin.ts';
