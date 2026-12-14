import type {} from '@forgeax/engine/app';
import type { GameHost } from '@forgeax/engine/app';
import type { AssetRegistry } from '@forgeax/engine/assets-runtime';
import type { Plugin } from '@forgeax/engine/plugin';
import { type UiAsset, mountUi, uiAssetContribution } from '@forgeax/engine/ui';
import {
  type PlayerHudSnapshot,
  SOULS_HUD_STATE_CHANNEL,
} from '../contracts/combat-contract.ts';
import { KIT_PLUGIN_GUIDS, KIT_UI_GUIDS, guidText } from '../contracts/package-guids.ts';
import { classifyGamepadBrand } from '../core/gamepad-adapter.ts';
import {
  type SoulsHudRendererHandle,
  createSoulsHudUiAsset,
  createSoulsHudRenderer,
  type SoulsHudRendererOptions,
  SOULS_HUD_UI_ASSET,
} from './hud-renderer.ts';
import { type SoulsHudAnimState, isPlayerHudStateMessage } from './hud-state.ts';

export const SOULS_HUD_PLUGIN_SOURCE_KEY = 'plugin/souls-hud' as const;
export const SOULS_HUD_UI_GUID = guidText(KIT_UI_GUIDS.soulsHudUi);
export const SOULS_HUD_PLUGIN_GUID = guidText(KIT_PLUGIN_GUIDS.soulsHud);

const SVG_NS = 'http://www.w3.org/2000/svg';

interface EstusSvgHandles {
  readonly svg: Element;
  readonly glowCircle: Element;
  readonly liquidClipRect: Element;
  readonly liquidBody: Element;
  readonly liquidTopHighlight: Element;
  readonly glassBody: Element;
}

function createSvgEl(
  doc: Document,
  tag: string,
  attrs: Readonly<Record<string, string>>,
): Element {
  const el = doc.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attrs)) {
    el.setAttribute(key, value);
  }
  return el;
}

/**
 * Constructs a crisp pure-SVG Estus Flask silhouette inside the ShadowRoot icon container.
 * Uses zero external images/fonts and dynamically reflects glowing amber vs. empty dull glass.
 */
function buildEstusFlaskSvg(doc: Document, container: HTMLElement): EstusSvgHandles | null {
  if (typeof doc.createElementNS !== 'function') return null;

  const svg = createSvgEl(doc, 'svg', {
    viewBox: '0 0 40 48',
    width: '38',
    height: '46',
    'aria-hidden': 'true',
    style: 'pointer-events:none;display:block;overflow:visible;',
  });

  const defs = createSvgEl(doc, 'defs', {});

  const liquidGrad = createSvgEl(doc, 'linearGradient', {
    id: 'souls-estus-amber',
    x1: '0',
    y1: '0',
    x2: '0',
    y2: '1',
  });
  liquidGrad.append(
    createSvgEl(doc, 'stop', { offset: '0%', 'stop-color': '#fff2a8' }),
    createSvgEl(doc, 'stop', { offset: '36%', 'stop-color': '#f5a524' }),
    createSvgEl(doc, 'stop', { offset: '100%', 'stop-color': '#b84808' }),
  );

  const glassGrad = createSvgEl(doc, 'linearGradient', {
    id: 'souls-estus-glass',
    x1: '0',
    y1: '0',
    x2: '1',
    y2: '1',
  });
  glassGrad.append(
    createSvgEl(doc, 'stop', { offset: '0%', 'stop-color': '#4c5750', 'stop-opacity': '0.52' }),
    createSvgEl(doc, 'stop', { offset: '55%', 'stop-color': '#232826', 'stop-opacity': '0.72' }),
    createSvgEl(doc, 'stop', { offset: '100%', 'stop-color': '#131616', 'stop-opacity': '0.88' }),
  );

  const glowGrad = createSvgEl(doc, 'radialGradient', {
    id: 'souls-estus-glow',
    cx: '50%',
    cy: '56%',
    r: '50%',
  });
  glowGrad.append(
    createSvgEl(doc, 'stop', { offset: '0%', 'stop-color': '#ffd666', 'stop-opacity': '0.75' }),
    createSvgEl(doc, 'stop', { offset: '60%', 'stop-color': '#e07a14', 'stop-opacity': '0.24' }),
    createSvgEl(doc, 'stop', { offset: '100%', 'stop-color': '#e07a14', 'stop-opacity': '0' }),
  );

  const clipPath = createSvgEl(doc, 'clipPath', { id: 'souls-estus-level-clip' });
  const liquidClipRect = createSvgEl(doc, 'rect', {
    x: '4',
    y: '19',
    width: '32',
    height: '25',
  });
  clipPath.append(liquidClipRect);

  defs.append(liquidGrad, glassGrad, glowGrad, clipPath);
  svg.append(defs);

  const glowCircle = createSvgEl(doc, 'circle', {
    cx: '20',
    cy: '29',
    r: '17',
    fill: 'url(#souls-estus-glow)',
  });

  // Outer emerald-smoked glass vessel silhouette.
  const flaskBodyPath =
    'M16.5 6.5 L23.5 6.5 L23.5 11.2 L25.2 13.5 C26.0 15.2 29.8 18.0 31.2 22.8 C32.6 27.6 31.6 35.8 27.8 40.4 C25.8 42.8 23.2 43.8 20.0 43.8 C16.8 43.8 14.2 42.8 12.2 40.4 C8.4 35.8 7.4 27.6 8.8 22.8 C10.2 18.0 14.0 15.2 14.8 13.5 L16.5 11.2 Z';

  const glassBody = createSvgEl(doc, 'path', {
    d: flaskBodyPath,
    fill: 'url(#souls-estus-glass)',
    stroke: '#a8946c',
    'stroke-width': '1.25',
    'stroke-linejoin': 'round',
  });

  // Glowing golden-amber Estus liquid clipped to remaining charge level.
  const innerLiquidPath =
    'M15.4 17.6 C13.2 19.6 11.1 22.0 10.4 24.4 C9.3 28.4 10.2 35.2 13.4 39.0 C15.1 41.0 17.3 42.0 20.0 42.0 C22.7 42.0 24.9 41.0 26.6 39.0 C29.8 35.2 30.7 28.4 29.6 24.4 C28.9 22.0 26.8 19.6 24.6 17.6 Z';

  const liquidBody = createSvgEl(doc, 'path', {
    d: innerLiquidPath,
    fill: 'url(#souls-estus-amber)',
    'clip-path': 'url(#souls-estus-level-clip)',
  });

  const liquidTopHighlight = createSvgEl(doc, 'ellipse', {
    cx: '20',
    cy: '22',
    rx: '7.5',
    ry: '1.8',
    fill: '#fff7c4',
    opacity: '0.78',
    'clip-path': 'url(#souls-estus-level-clip)',
  });

  // Aged-bronze flask lip & neck collar ring.
  const rim = createSvgEl(doc, 'rect', {
    x: '14.5',
    y: '4.0',
    width: '11',
    height: '2.8',
    rx: '1.2',
    fill: '#9a7e4f',
    stroke: '#d2b47c',
    'stroke-width': '0.6',
  });
  const collar = createSvgEl(doc, 'rect', {
    x: '15.4',
    y: '11.2',
    width: '9.2',
    height: '2.0',
    rx: '0.8',
    fill: '#7d653e',
  });

  // Left-shoulder specular glass reflection.
  const glassHighlight = createSvgEl(doc, 'path', {
    d: 'M13.2 21.8 C11.4 25.0 11.2 30.8 13.4 35.6',
    fill: 'none',
    stroke: '#ffffff',
    'stroke-width': '1.35',
    'stroke-linecap': 'round',
    opacity: '0.32',
  });

  svg.append(glowCircle, glassBody, liquidBody, liquidTopHighlight, rim, collar, glassHighlight);
  container.replaceChildren(svg);

  return {
    svg,
    glowCircle,
    liquidClipRect,
    liquidBody,
    liquidTopHighlight,
    glassBody,
  };
}

function pct(ratio: number): string {
  const clamped = ratio <= 0 ? 0 : ratio >= 1 ? 1 : ratio;
  return `${(clamped * 100).toFixed(2)}%`;
}

/**
 * Mounts the portable Dark Souls III minimal ShadowRoot HUD via `@forgeax/engine/ui`.
 * Guarantees `pointer-events: none` across the entire overlay and complete `display: none`
 * invisibility whenever `snapshot.active === false`.
 */
export function mountSoulsHud(options: SoulsHudRendererOptions): SoulsHudRendererHandle {
  const asset = options.asset ?? SOULS_HUD_UI_ASSET;
  const layer = options.layer ?? 40;
  const mounted = mountUi(asset, {
    root: options.root,
    layer,
  });
  if (!mounted.ok) {
    throw mounted.error;
  }

  const ui = mounted.value;
  ui.host.style.pointerEvents = 'none';

  const shadow = ui.host.shadowRoot;
  const doc = ui.host.ownerDocument;

  const hudRoot = shadow?.querySelector<HTMLElement>('[data-ui-part="souls-hud-root"]') ?? null;
  const hpFill = shadow?.querySelector<HTMLElement>('[data-ui-part="hp-fill"]') ?? null;
  const hpGhost = shadow?.querySelector<HTMLElement>('[data-ui-part="hp-ghost-fill"]') ?? null;
  const staminaFrame =
    shadow?.querySelector<HTMLElement>('[data-ui-part="stamina-bar-frame"]') ?? null;
  const staminaFill = shadow?.querySelector<HTMLElement>('[data-ui-part="stamina-fill"]') ?? null;
  const staminaGhost =
    shadow?.querySelector<HTMLElement>('[data-ui-part="stamina-ghost-fill"]') ?? null;
  const estusSlot = shadow?.querySelector<HTMLElement>('[data-ui-part="estus-slot"]') ?? null;
  const estusIcon = shadow?.querySelector<HTMLElement>('[data-ui-part="estus-icon"]') ?? null;
  const estusCountEl = shadow?.querySelector<HTMLElement>('[data-ui-slot="estus-count"]') ?? null;
  const lockAnchor =
    shadow?.querySelector<HTMLElement>('[data-ui-part="lock-reticle-anchor"]') ?? null;
  const lockRing = shadow?.querySelector<HTMLElement>('[data-ui-part="lock-reticle-ring"]') ?? null;
  const targetHpFrame =
    shadow?.querySelector<HTMLElement>('[data-ui-part="target-hp-frame"]') ?? null;
  const targetHpGhost =
    shadow?.querySelector<HTMLElement>('[data-ui-part="target-hp-ghost"]') ?? null;
  const targetHpFill =
    shadow?.querySelector<HTMLElement>('[data-ui-part="target-hp-fill"]') ?? null;
  const controlHint = shadow?.querySelector<HTMLElement>('[data-ui-part="control-hint"]') ?? null;
  const hintText = shadow?.querySelector('[data-ui-slot="control-hint-text"]');
  const estusKey = shadow?.querySelector('[data-ui-part="estus-key-badge"]');

  const estusSvg = estusIcon ? buildEstusFlaskSvg(doc, estusIcon) : null;

  let lastEstusCount = Number.NaN;
  let lastEstusMax = Number.NaN;
  let lastActiveRendered: boolean | null = null;

  const updateEstusVisual = (count: number, maxCount: number): void => {
    const safeCount = Math.max(0, Math.floor(Number.isFinite(count) ? count : 0));
    const safeMax = Math.max(1, Math.floor(Number.isFinite(maxCount) ? maxCount : 5));
    if (safeCount === lastEstusCount && safeMax === lastEstusMax) return;
    lastEstusCount = safeCount;
    lastEstusMax = safeMax;

    const empty = safeCount <= 0;
    if (estusSlot) {
      estusSlot.setAttribute('data-empty', empty ? 'true' : 'false');
      estusSlot.setAttribute('data-estus-count', String(safeCount));
    }
    if (estusCountEl) {
      estusCountEl.textContent = String(safeCount);
    }
    if (estusSvg) {
      if (empty) {
        estusSvg.glowCircle.setAttribute('opacity', '0');
        estusSvg.liquidBody.setAttribute('opacity', '0');
        estusSvg.liquidTopHighlight.setAttribute('opacity', '0');
        estusSvg.glassBody.setAttribute('stroke', '#645c50');
        estusSvg.glassBody.setAttribute('opacity', '0.72');
      } else {
        const fillFraction = Math.max(0.24, Math.min(1, safeCount / safeMax));
        const clipHeight = 24.5 * fillFraction;
        const clipY = 42.5 - clipHeight;
        estusSvg.liquidClipRect.setAttribute('y', clipY.toFixed(2));
        estusSvg.liquidClipRect.setAttribute('height', clipHeight.toFixed(2));
        estusSvg.liquidTopHighlight.setAttribute('cy', (clipY + 0.6).toFixed(2));
        estusSvg.glowCircle.setAttribute('opacity', '1');
        estusSvg.liquidBody.setAttribute('opacity', '0.96');
        estusSvg.liquidTopHighlight.setAttribute('opacity', '0.78');
        estusSvg.glassBody.setAttribute('stroke', '#b59a68');
        estusSvg.glassBody.setAttribute('opacity', '1');
      }
    }
  };

  const paintVitals = (snapshot: PlayerHudSnapshot, animState: SoulsHudAnimState): void => {
    // HP and delayed pale-gold ghost drain bar.
    if (hpFill) {
      hpFill.style.width = pct(animState.hpRatio);
    }
    if (hpGhost) {
      hpGhost.style.width = pct(animState.hpGhostRatio);
    }

    // Stamina, delayed ghost drain bar, and exhaustion dim-pulse.
    if (staminaFrame) {
      staminaFrame.setAttribute('data-exhausted', snapshot.exhausted ? 'true' : 'false');
    }
    if (staminaFill) {
      staminaFill.style.width = pct(animState.staminaRatio);
      staminaFill.style.opacity = animState.staminaBarOpacity.toFixed(3);
    }
    if (staminaGhost) {
      staminaGhost.style.width = pct(animState.staminaGhostRatio);
    }

    // Bottom-left Estus Flask quick slot.
    updateEstusVisual(snapshot.estusCount, snapshot.estusMax);
  };

  const paintLockOn = (snapshot: PlayerHudSnapshot, animState: SoulsHudAnimState): void => {
    // Screen-projected Lock-On Reticle and sleek target HP bar.
    const lock = snapshot.lockOn;
    const reticleOnScreen =
      lock.active &&
      Number.isFinite(lock.screenNormX) &&
      Number.isFinite(lock.screenNormY) &&
      lock.screenNormX >= -0.05 &&
      lock.screenNormX <= 1.05 &&
      lock.screenNormY >= -0.05 &&
      lock.screenNormY <= 1.05;

    if (lockAnchor) {
      if (reticleOnScreen) {
        lockAnchor.removeAttribute('hidden');
        lockAnchor.setAttribute('data-visible', 'true');
        lockAnchor.style.display = '';
        lockAnchor.style.left = `${(lock.screenNormX * 100).toFixed(3)}%`;
        lockAnchor.style.top = `${(lock.screenNormY * 100).toFixed(3)}%`;
      } else {
        lockAnchor.setAttribute('hidden', '');
        lockAnchor.setAttribute('data-visible', 'false');
        lockAnchor.style.display = 'none';
      }
    }

    if (lockRing && reticleOnScreen) {
      lockRing.style.transform = `scale(${animState.reticleScale.toFixed(3)})`;
    }

    if (targetHpFrame) {
      if (reticleOnScreen && animState.targetHpRatio !== null) {
        targetHpFrame.removeAttribute('hidden');
        targetHpFrame.setAttribute('data-visible', 'true');
        targetHpFrame.style.display = '';
        if (targetHpFill) {
          targetHpFill.style.width = pct(animState.targetHpRatio);
        }
        if (targetHpGhost) {
          targetHpGhost.style.width = pct(animState.targetHpGhostRatio);
        }
      } else {
        targetHpFrame.setAttribute('hidden', '');
        targetHpFrame.setAttribute('data-visible', 'false');
        targetHpFrame.style.display = 'none';
      }
    }
  };

  const paint = (snapshot: PlayerHudSnapshot, animState: SoulsHudAnimState): void => {
    if (!hudRoot) return;

    const active = snapshot.active;
    if (lastActiveRendered !== active) {
      lastActiveRendered = active;
      ui.host.style.display = active ? '' : 'none';
      hudRoot.style.display = active ? '' : 'none';
      hudRoot.setAttribute('data-active', active ? 'true' : 'false');
      hudRoot.setAttribute('aria-hidden', active ? 'false' : 'true');
      if (active) {
        hudRoot.removeAttribute('hidden');
      } else {
        hudRoot.setAttribute('hidden', '');
      }
    }

    if (!active) return;

    paintVitals(snapshot, animState);
    paintLockOn(snapshot, animState);

    // Bottom-right subtle control hint.
    if (controlHint) {
      const hintHidden = snapshot.hudPromptHidden;
      controlHint.setAttribute('data-locked', snapshot.pointerLocked && snapshot.inputDevice !== 'gamepad' ? 'true' : 'false');
      if (hintHidden) {
        controlHint.setAttribute('hidden', '');
        controlHint.setAttribute('data-visible', 'false');
        controlHint.style.display = 'none';
      } else {
        controlHint.removeAttribute('hidden');
        controlHint.setAttribute('data-visible', 'true');
        controlHint.style.display = '';
        controlHint.style.opacity = animState.hintOpacity.toFixed(3);
      }
    }
  };

  return createSoulsHudRenderer(options, {
    ui,
    paint,
    setLabels(badge, hint) {
      if (estusKey) estusKey.textContent = badge;
      if (hintText) hintText.textContent = hint;
    },
    requestFrame: globalThis.requestAnimationFrame?.bind(globalThis),
    cancelFrame: globalThis.cancelAnimationFrame?.bind(globalThis),
  });
}

export interface SoulsHudPluginConfig {
  readonly layer?: number;
  readonly uiGuid?: string;
  /** Optional external `UiAsset` GUID to load from `AssetRegistry` instead of the built-in portable asset. */
  readonly uiAssetOverride?: string;
}

export interface SoulsHudService {
  readonly getSnapshot: () => PlayerHudSnapshot;
  readonly getAnimState: () => Readonly<SoulsHudAnimState>;
  readonly applySnapshot: (snapshot: PlayerHudSnapshot) => void;
  readonly step: (dtSec: number) => void;
}

declare module '@forgeax/engine/plugin' {
  interface EngineContextServices {
    soulsHud: SoulsHudService;
  }
}

export interface SoulsHudRuntimeOptions {
  readonly layer?: number;
  readonly asset?: UiAsset;
  readonly initialSnapshot?: PlayerHudSnapshot;
  readonly autoAnimate?: boolean;
}

/**
 * Mounts the portable ShadowRoot Souls HUD into `host.uiRoot` and binds cross-realm
 * snapshot delivery over `host.presentationPort ?? host.port` on `SOULS_HUD_STATE_CHANNEL`.
 */
export function createSoulsHudRuntime(
  host: GameHost,
  options: SoulsHudRuntimeOptions = {},
): SoulsHudRendererHandle {
  if (!host.uiRoot) {
    throw new Error('souls-greatsword-player/hud requires GameHost.uiRoot in frontend realm');
  }

  const hud = mountSoulsHud({
    root: host.uiRoot,
    layer: options.layer ?? 40,
    asset: options.asset ?? createSoulsHudUiAsset(SOULS_HUD_UI_GUID),
    initialSnapshot: options.initialSnapshot,
    autoAnimate: options.autoAnimate,
  });

  let lastId: string | undefined;
  const refreshGlyphs = (slot: number | undefined): void => {
    if (typeof navigator === 'undefined') return;
    let pads: ReturnType<Navigator['getGamepads']> | undefined;
    try {
      pads = navigator.getGamepads?.();
    } catch {
      // A host may disable gamepad access for its embedded frontend.
      return;
    }
    let id = '';
    for (let i = 0; pads && i < pads.length; i++) {
      const pad = pads[i];
      if (pad?.connected && (slot === undefined || pad.index === slot)) {
        id = pad.id;
        break;
      }
    }
    if (id !== lastId) {
      lastId = id;
      hud.setGamepadGlyphStyle(classifyGamepadBrand(id));
    }
  };
  const applySnapshot = (state: PlayerHudSnapshot): void => {
    if (state.inputDevice === 'gamepad') refreshGlyphs(state.activeGamepadSlot);
    hud.applySnapshot(state);
  };
  refreshGlyphs(hud.getSnapshot().activeGamepadSlot);

  // Always prefer `presentationPort` on frontend so both Worker and local single-thread modes work.
  const port = host.presentationPort ?? host.port;
  if (port) {
    const onMessage = (event: MessageEvent): void => {
      if (isPlayerHudStateMessage(event.data)) {
        applySnapshot(event.data.state);
      }
    };
    port.addEventListener('message', onMessage, { signal: hud.ui.signal });
    port.start();
    // Request initial state in case the engine realm published before frontend attached.
    port.postMessage({
      channel: SOULS_HUD_STATE_CHANNEL,
      kind: 'request-snapshot',
    });
  }

  // Prevent browser Tab focus traversal from stealing canvas keyboard focus on mode toggle.
  if (typeof window !== 'undefined') {
    const preventTabFocusSteal = (event: KeyboardEvent): void => {
      if (event.code === 'Tab' || event.key === 'Tab') {
        event.preventDefault();
      }
    };
    window.addEventListener('keydown', preventTabFocusSteal, { signal: hud.ui.signal });
    const onGamepadChange = (): void => refreshGlyphs(hud.getSnapshot().activeGamepadSlot);
    window.addEventListener('gamepadconnected', onGamepadChange, { signal: hud.ui.signal });
    window.addEventListener('gamepaddisconnected', onGamepadChange, { signal: hud.ui.signal });
  }

  return { ...hud, applySnapshot };
}

/**
 * Portable ForgeAX frontend Cordis plugin (`KIT_PLUGIN_GUIDS.soulsHud`).
 * Mounts the Dark Souls III minimal ShadowRoot HUD (`KIT_UI_GUIDS.soulsHudUi`)
 * via `@forgeax/engine/ui`, listens on `SOULS_HUD_STATE_CHANNEL`, and provides
 * the `soulsHud` service.
 */
export const soulsHudPlugin: Plugin.Object<SoulsHudPluginConfig> = {
  name: 'souls-greatsword-player/hud',
  inject: ['gameHost'],
  provide: ['soulsHud'],
  async apply(ctx, config) {
    const host = ctx.gameHost;
    if (!host) {
      throw new Error('souls-greatsword-player/hud requires GameHost');
    }
    const assets = ctx.get('assets', false) as AssetRegistry | undefined;
    const targetUiGuid = config?.uiGuid ?? SOULS_HUD_UI_GUID;
    const overrideGuid = config?.uiAssetOverride;
    const layer = config?.layer ?? 40;

    await ctx.effect(async function* () {
      let uiAsset: UiAsset = createSoulsHudUiAsset(targetUiGuid);

      if (overrideGuid !== undefined && assets !== undefined) {
        const lease = assets.installDecoder(uiAssetContribution.kind, uiAssetContribution.decoder);
        yield () => lease.dispose();

        const loaded = await assets.load(overrideGuid, uiAssetContribution.kind);
        if (!loaded.ok) throw loaded.error;
        const read = assets.read(loaded.value);
        assets.release(loaded.value).unwrap();
        if (!read.ok) throw read.error;
        uiAsset = read.value;
      }

      const hud = createSoulsHudRuntime(host, {
        layer,
        asset: uiAsset,
      });
      yield () => hud.dispose();

      const service: SoulsHudService = {
        getSnapshot: hud.getSnapshot,
        getAnimState: hud.getAnimState,
        applySnapshot: hud.applySnapshot,
        step: hud.step,
      };
      yield ctx.provide('soulsHud', service);
    }, 'souls-greatsword-player/hud');
  },
};
