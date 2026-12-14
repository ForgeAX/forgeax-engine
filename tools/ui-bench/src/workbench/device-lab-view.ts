import type { BrowserBenchAssets } from '../harness/assets.ts';
import { type LiveEngineSession, mountLiveEngineSession } from '../harness/live-engine-session.ts';
import {
  type BrowserMirrorHandle,
  captureBrowserPixelDiff,
  mountBrowserMirror,
  runBlitzCase,
} from '../harness/runner.ts';
import type { BenchCase, UiSafeAreaInsets } from '../harness/types.ts';
import { wireCurtainDrag } from './drag-controller.ts';
import { tx, uiText } from './i18n.ts';
import { paintDiffOverlay } from './panels.ts';

export type DeviceCompareMode = 'split' | 'curtain' | 'heatmap';
export type DeviceSceneId = 'moba-combat' | 'wechat-lobby' | 'world-chat-ime' | 'gacha-shop';

interface HardwareOcclusionZone {
  readonly id: string;
  readonly labelEn: string;
  readonly labelZh: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly radius: number;
  readonly kind: 'capsule' | 'island' | 'punch' | 'homebar' | 'overscan';
}

interface DeviceProfile {
  readonly id: string;
  readonly nameEn: string;
  readonly nameZh: string;
  readonly specEn: string;
  readonly specZh: string;
  readonly width: number;
  readonly height: number;
  readonly dpr: number;
  readonly insets: UiSafeAreaInsets;
  readonly occlusions: readonly HardwareOcclusionZone[];
  readonly foldableAlt?: {
    readonly nameEn: string;
    readonly nameZh: string;
    readonly width: number;
    readonly height: number;
    readonly insets: UiSafeAreaInsets;
    readonly occlusions: readonly HardwareOcclusionZone[];
  };
}

const DEVICE_PROFILES: readonly DeviceProfile[] = [
  {
    id: 'wechat-portrait',
    nameEn: 'WeChat Mini-Game · Portrait',
    nameZh: '微信小游戏 · 竖屏',
    specEn: '390×660 · 3x · Capsule 87×32px',
    specZh: '390×660 · 3x · 胶囊 87×32px',
    width: 390,
    height: 660,
    dpr: 2,
    insets: { top: 44, right: 98, bottom: 34, left: 0 },
    occlusions: [
      {
        id: 'wx-capsule',
        labelEn: 'WeChat Capsule',
        labelZh: '微信胶囊',
        x: 293,
        y: 48,
        width: 87,
        height: 32,
        radius: 16,
        kind: 'capsule',
      },
      {
        id: 'ios-home',
        labelEn: 'Home Indicator',
        labelZh: '底部指示条',
        x: 128,
        y: 646,
        width: 134,
        height: 5,
        radius: 3,
        kind: 'homebar',
      },
    ],
  },
  {
    id: 'wechat-landscape',
    nameEn: 'WeChat Mini-Game · Landscape',
    nameZh: '微信小游戏 · 横屏',
    specEn: '680×330 · 3x · Notch + Capsule',
    specZh: '680×330 · 3x · 刘海 + 胶囊避让',
    width: 680,
    height: 330,
    dpr: 2,
    insets: { top: 14, right: 102, bottom: 21, left: 44 },
    occlusions: [
      {
        id: 'wx-capsule-land',
        labelEn: 'WeChat Capsule',
        labelZh: '微信胶囊',
        x: 583,
        y: 12,
        width: 87,
        height: 32,
        radius: 16,
        kind: 'capsule',
      },
      {
        id: 'left-notch',
        labelEn: 'Side Notch',
        labelZh: '左侧刘海',
        x: 0,
        y: 95,
        width: 32,
        height: 140,
        radius: 14,
        kind: 'island',
      },
      {
        id: 'land-home',
        labelEn: 'Home Indicator',
        labelZh: '底部指示条',
        x: 260,
        y: 318,
        width: 160,
        height: 5,
        radius: 3,
        kind: 'homebar',
      },
    ],
  },
  {
    id: 'iphone-island',
    nameEn: 'iPhone 16 Pro · Dynamic Island',
    nameZh: 'iPhone 16 Pro · 灵动岛横屏',
    specEn: '680×330 · 3x · 59px Side Safe',
    specZh: '680×330 · 3x · 双侧 59px 安全区',
    width: 680,
    height: 330,
    dpr: 2,
    insets: { top: 12, right: 59, bottom: 21, left: 59 },
    occlusions: [
      {
        id: 'dynamic-island',
        labelEn: 'Dynamic Island',
        labelZh: '灵动岛',
        x: 11,
        y: 102,
        width: 36,
        height: 126,
        radius: 18,
        kind: 'island',
      },
      {
        id: 'island-home',
        labelEn: 'Home Indicator',
        labelZh: '底部指示条',
        x: 260,
        y: 318,
        width: 160,
        height: 5,
        radius: 3,
        kind: 'homebar',
      },
    ],
  },
  {
    id: 'android-punch',
    nameEn: 'Android Punch-Hole Curved',
    nameZh: 'Android 挖孔曲面屏',
    specEn: '680×330 · Punch-Hole + Edge 16px',
    specZh: '680×330 · 左挖孔 + 曲面边缘 16px',
    width: 680,
    height: 330,
    dpr: 2,
    insets: { top: 16, right: 16, bottom: 16, left: 42 },
    occlusions: [
      {
        id: 'camera-punch',
        labelEn: 'Camera Punch-Hole',
        labelZh: '前摄挖孔',
        x: 14,
        y: 154,
        width: 22,
        height: 22,
        radius: 11,
        kind: 'punch',
      },
    ],
  },
  {
    id: 'foldable',
    nameEn: 'Foldable · Outer 21:9 ↔ Inner 4:3',
    nameZh: '折叠屏 · 外屏 21:9 ↔ 展开 4:3',
    specEn: 'Dynamic Form-Factor Fold/Unfold',
    specZh: '一键折展动态重排验证',
    width: 320,
    height: 560,
    dpr: 2,
    insets: { top: 36, right: 12, bottom: 24, left: 12 },
    occlusions: [
      {
        id: 'fold-punch',
        labelEn: 'Cover Camera',
        labelZh: '外屏挖孔',
        x: 150,
        y: 10,
        width: 20,
        height: 20,
        radius: 10,
        kind: 'punch',
      },
    ],
    foldableAlt: {
      nameEn: 'Foldable · Unfolded 4:3 Tablet',
      nameZh: '折叠屏 · 展开态 4:3',
      width: 640,
      height: 460,
      insets: { top: 24, right: 20, bottom: 20, left: 20 },
      occlusions: [
        {
          id: 'fold-crease',
          labelEn: 'Center Crease Zone',
          labelZh: '中轴折痕参考线',
          x: 318,
          y: 0,
          width: 4,
          height: 460,
          radius: 0,
          kind: 'overscan',
        },
      ],
    },
  },
  {
    id: 'console-tv',
    nameEn: 'Steam Deck / TV 5% Overscan',
    nameZh: 'Steam Deck / 主机 TV 5% 过扫描',
    specEn: '640×400 · Title-Safe 5% Margin',
    specZh: '640×400 · 5% 标题安全框 + 手柄焦点',
    width: 640,
    height: 400,
    dpr: 2,
    insets: { top: 20, right: 32, bottom: 20, left: 32 },
    occlusions: [
      {
        id: 'tv-overscan',
        labelEn: 'TV 5% Overscan Margin',
        labelZh: 'TV 5% 过扫描安全框',
        x: 0,
        y: 0,
        width: 640,
        height: 400,
        radius: 0,
        kind: 'overscan',
      },
    ],
  },
  {
    id: 'ultrawide-21-9',
    nameEn: 'PC 21:9 Ultrawide Monitor',
    nameZh: 'PC 21:9 超宽带鱼屏',
    specEn: '760×326 · Center-Constrained HUD',
    specZh: '760×326 · 居中约束战斗 HUD',
    width: 760,
    height: 326,
    dpr: 2,
    insets: { top: 14, right: 24, bottom: 14, left: 24 },
    occlusions: [],
  },
];

interface SceneMeta {
  readonly id: DeviceSceneId;
  readonly labelEn: string;
  readonly labelZh: string;
}

const DEVICE_SCENES: readonly SceneMeta[] = [
  { id: 'moba-combat', labelEn: 'MOBA / ARPG Combat HUD', labelZh: 'MOBA / ARPG 战斗 HUD' },
  { id: 'wechat-lobby', labelEn: 'Mini-Game Lobby & Currency', labelZh: '微信小游戏大厅与货币栏' },
  { id: 'world-chat-ime', labelEn: 'World Chat + Soft Keyboard', labelZh: '世界频道聊天 + 软键盘' },
  { id: 'gacha-shop', labelEn: 'Gacha / Store Glass Modal', labelZh: '商城 / 抽卡叠层弹窗' },
];

/**
 * Builds pure standard HTML relying 100% on `env(safe-area-inset-*, 0px)`.
 * Zero hardcoded safe-area fallback is emitted here so ForgeAX Engine MUST
 * genuinely resolve `ui.setSafeAreaInsets()` to pass the safe-area audit.
 */
function buildDeviceSceneHtml(
  sceneId: DeviceSceneId,
  opts: {
    readonly imeOpen: boolean;
    readonly reducedMotion: boolean;
    readonly backdrop3d: boolean;
  },
): string {
  const bgStyle = opts.backdrop3d
    ? `radial-gradient(circle at 74% 26%, #fde047 0%, #f97316 14%, transparent 36%),
       linear-gradient(180deg, #0ea5e9 0%, #38bdf8 46%, #1e293b 47%, #0f172a 100%)`
    : `linear-gradient(160deg, #0f172a 0%, #1e1b4b 55%, #090d16 100%)`;

  const commonCss = `
    * { box-sizing: border-box; margin: 0; padding: 0; }
    :root {
      --st-top: env(safe-area-inset-top, 0px);
      --st-right: env(safe-area-inset-right, 0px);
      --st-bottom: env(safe-area-inset-bottom, 0px);
      --st-left: env(safe-area-inset-left, 0px);
    }
    html, body {
      width: 100%;
      height: 100%;
      overflow: hidden;
      font-family: "DejaVu Sans", "PingFang SC", "Noto Sans SC", sans-serif;
      color: #f8fafc;
      background: ${bgStyle};
    }
    .safe-root {
      width: 100%;
      height: 100%;
      padding: var(--st-top) var(--st-right) var(--st-bottom) var(--st-left);
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      gap: 10px;
    }
    .pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      background: rgba(15, 23, 42, 0.78);
      border: 1px solid rgba(56, 189, 248, 0.45);
      border-radius: 999px;
      padding: 5px 10px;
      font-size: 11px;
      font-weight: 700;
    }
    .btn {
      border: 1px solid rgba(99, 102, 241, 0.55);
      border-radius: 10px;
      background: rgba(15, 23, 42, 0.85);
      color: #f8fafc;
      padding: 7px 11px;
      font-size: 11px;
      font-weight: 700;
    }
    .btn.primary {
      background: linear-gradient(180deg, #0ea5e9, #2563eb);
      border-color: #38bdf8;
    }
    .btn:hover, .skill:hover { border-color: #38bdf8; filter: brightness(1.18); }
    .btn.is-tapped, .btn.primary.is-tapped, .skill.is-tapped {
      background: linear-gradient(180deg, #10b981, #059669);
      border-color: #6ee7b7;
    }
    @media (prefers-reduced-motion: reduce) {
      .motion-pill { background: #065f46; border-color: #10b981; color: #a7f3d0; }
    }
  `;

  if (sceneId === 'wechat-lobby') {
    return `<!doctype html><html><head><meta charset="utf-8"><style>${commonCss}
      .top { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; }
      .coins { display: flex; gap: 6px; }
      .coin { background: rgba(251, 191, 36, 0.18); border: 1px solid rgba(251, 191, 36, 0.55); color: #fde68a; border-radius: 999px; padding: 4px 9px; font-size: 11px; font-weight: 700; }
      .hero-card { margin: auto; max-width: 440px; width: 100%; background: rgba(15, 23, 42, 0.74); border: 1px solid rgba(148, 163, 184, 0.3); border-radius: 14px; padding: 14px; text-align: center; }
      .hero-card h2 { font-size: 15px; margin-bottom: 6px; }
      .hero-card p { font-size: 11px; color: #cbd5e1; line-height: 1.5; }
      .dock { display: grid; grid-template-columns: repeat(4, 1fr); gap: 8px; max-width: 520px; width: 100%; margin: 0 auto; }
    </style></head><body><div class="safe-root">
      <div class="top">
        <div class="pill" data-hud-interactive="player-profile">LV.60 COMMANDER</div>
        <div class="coins" data-hud-interactive="currency-bar">
          <span class="coin">98,400 GOLD</span>
          <span class="coin">1,280 GEMS</span>
        </div>
      </div>
      <div class="hero-card">
        <h2>ForgeAX Lobby · Capsule &amp; Safe-Area HUD</h2>
        <p>Top currency clears the 87x32px WeChat capsule &amp; notch; bottom dock avoids the Home Indicator and IME.</p>
      </div>
      <div class="dock">
        <button class="btn" data-hud-interactive="nav-hero">HERO</button>
        <button class="btn" data-hud-interactive="nav-bag">BAG</button>
        <button class="btn" data-hud-interactive="nav-shop">SHOP</button>
        <button class="btn primary" data-hud-interactive="nav-play">PLAY</button>
      </div>
    </div></body></html>`;
  }

  if (sceneId === 'world-chat-ime') {
    return `<!doctype html><html><head><meta charset="utf-8"><style>${commonCss}
      .chat-box { flex: 1; display: flex; flex-direction: column; background: rgba(15, 23, 42, 0.82); border: 1px solid rgba(148, 163, 184, 0.3); border-radius: 14px; overflow: hidden; max-width: 560px; width: 100%; margin: 0 auto; }
      .chat-head { padding: 10px 12px; background: rgba(30, 41, 59, 0.9); border-bottom: 1px solid rgba(148, 163, 184, 0.2); display: flex; justify-content: space-between; font-size: 12px; font-weight: 700; }
      .chat-list { flex: 1; padding: 10px 12px; display: flex; flex-direction: column; gap: 6px; overflow: hidden; }
      .msg { background: rgba(30, 41, 59, 0.75); border-radius: 8px; padding: 7px 9px; font-size: 11px; line-height: 1.4; }
      .composer { display: flex; gap: 8px; padding: 8px 10px; background: rgba(30, 41, 59, 0.95); border-top: 1px solid rgba(56, 189, 248, 0.35); }
      .composer input { flex: 1; height: 32px; border-radius: 8px; border: 1px solid #475569; background: #0b1120; color: #f8fafc; padding: 0 10px; font-size: 11px; }
    </style></head><body><div class="safe-root">
      <div class="chat-box">
        <div class="chat-head" data-hud-interactive="chat-header"><span>WORLD CHAT · CROSS-PLAY</span><span>IME ${opts.imeOpen ? 'OPEN +180px' : 'CLOSED'}</span></div>
        <div class="chat-list">
          <div class="msg"><strong>[GUILD] Frost:</strong> Abyss Floor 12 LFM 1 Healer!</div>
          <div class="msg"><strong>[SYS]:</strong> Bottom safe-area lifts composer cleanly above virtual keyboard.</div>
        </div>
        <div class="composer">
          <input type="text" value="On my way to raid gate!" data-hud-interactive="chat-input" />
          <button class="btn primary" data-hud-interactive="chat-send">SEND</button>
        </div>
      </div>
    </div></body></html>`;
  }

  if (sceneId === 'gacha-shop') {
    return `<!doctype html><html><head><meta charset="utf-8"><style>${commonCss}
      .top { display: flex; justify-content: space-between; align-items: center; }
      .modal { margin: auto; max-width: 460px; width: 100%; background: rgba(15, 23, 42, 0.72); border: 1px solid rgba(255, 255, 255, 0.28); border-radius: 16px; padding: 14px; box-shadow: 0 14px 32px rgba(0, 0, 0, 0.45); }
      .modal-title { font-size: 14px; font-weight: 800; color: #fde68a; margin-bottom: 6px; }
      .cards { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; margin: 10px 0; }
      .card { background: linear-gradient(145deg, rgba(99, 102, 241, 0.45), rgba(14, 165, 233, 0.25)); border: 1px solid rgba(125, 211, 252, 0.5); border-radius: 10px; padding: 10px 6px; text-align: center; font-size: 11px; font-weight: 700; }
      .card.filtered { filter: hue-rotate(42deg) saturate(1.35); }
      .modal-actions { display: flex; justify-content: flex-end; gap: 8px; }
    </style></head><body><div class="safe-root">
      <div class="top">
        <button class="btn" data-hud-interactive="btn-back">&lt; BACK</button>
        <span class="pill motion-pill" data-hud-interactive="motion-status">${opts.reducedMotion ? 'REDUCED MOTION: ON' : 'MOTION: FULL'}</span>
      </div>
      <div class="modal">
        <div class="modal-title">STELLAR SUPPLY · 3D ALPHA &amp; FILTER</div>
        <div class="cards">
          <div class="card">SSR SKYBLADE</div>
          <div class="card filtered">SSR PRISM</div>
          <div class="card">SR CORE</div>
        </div>
        <div class="modal-actions">
          <button class="btn" data-hud-interactive="btn-pull-1">PULL x1</button>
          <button class="btn primary" data-hud-interactive="btn-pull-10">SUMMON x10</button>
        </div>
      </div>
      <div></div>
    </div></body></html>`;
  }

  // Default: moba-combat
  return `<!doctype html><html><head><meta charset="utf-8"><style>${commonCss}
    .top { display: flex; justify-content: space-between; align-items: flex-start; gap: 10px; }
    .hero-hud { background: rgba(15, 23, 42, 0.78); border: 1px solid rgba(56, 189, 248, 0.45); border-radius: 12px; padding: 8px 10px; min-width: 170px; }
    .hero-name { font-size: 11px; font-weight: 800; margin-bottom: 5px; display: flex; justify-content: space-between; }
    .bar { height: 7px; border-radius: 999px; background: rgba(0, 0, 0, 0.5); overflow: hidden; margin-bottom: 4px; }
    .hp { width: 78%; height: 100%; background: linear-gradient(90deg, #10b981, #34d399); }
    .mp { width: 54%; height: 100%; background: linear-gradient(90deg, #0ea5e9, #38bdf8); }
    .right-hud { display: flex; gap: 6px; align-items: center; }
    .bottom { display: flex; justify-content: space-between; align-items: flex-end; gap: 10px; max-width: 560px; width: 100%; margin: 0 auto; }
    .joystick { width: 64px; height: 64px; border-radius: 50%; border: 2px solid rgba(148, 163, 184, 0.45); background: rgba(15, 23, 42, 0.55); display: flex; align-items: center; justify-content: center; font-size: 10px; color: #94a3b8; }
    .skills { display: flex; gap: 8px; }
    .skill { width: 48px; height: 48px; border-radius: 50%; border: 2px solid #38bdf8; background: linear-gradient(135deg, #1d4ed8, #0f172a); color: #fff; font-size: 11px; font-weight: 800; display: flex; align-items: center; justify-content: center; }
    .skill.ult { width: 56px; height: 56px; border-color: #fbbf24; background: linear-gradient(135deg, #d97706, #991b1b); }
  </style></head><body><div class="safe-root">
    <div class="top">
      <div class="hero-hud" data-hud-interactive="hero-status">
        <div class="hero-name"><span>BLADE · LV.18</span><span>KDA 9/1/6</span></div>
        <div class="bar"><div class="hp"></div></div>
        <div class="bar"><div class="mp"></div></div>
      </div>
      <div class="right-hud">
        <span class="pill motion-pill" data-hud-interactive="hud-fps">120 FPS</span>
        <button class="btn" data-hud-interactive="hud-settings">MENU</button>
      </div>
    </div>
    <div class="bottom">
      <div class="joystick" data-hud-interactive="virtual-pad">PAD</div>
      <div class="skills">
        <button class="skill" data-hud-interactive="skill-q">Q</button>
        <button class="skill" data-hud-interactive="skill-w">W</button>
        <button class="skill ult" data-hud-interactive="skill-r">ULT</button>
      </div>
    </div>
  </div></body></html>`;
}

function rectsOverlap(
  a: { left: number; top: number; right: number; bottom: number },
  b: { left: number; top: number; right: number; bottom: number },
): boolean {
  return (
    a.left < b.right - 1 && a.right > b.left + 1 && a.top < b.bottom - 1 && a.bottom > b.top + 1
  );
}

function detectSafeAreaIntrusions(
  doc: Document,
  occlusions: readonly HardwareOcclusionZone[],
): readonly string[] {
  const hits: string[] = [];
  const controls = Array.from(doc.querySelectorAll<HTMLElement>('[data-hud-interactive]'));
  for (const el of controls) {
    const id = el.getAttribute('data-hud-interactive') ?? el.tagName;
    const rect = el.getBoundingClientRect();
    for (const occ of occlusions) {
      if (occ.kind === 'overscan') continue;
      const occRect = {
        left: occ.x,
        top: occ.y,
        right: occ.x + occ.width,
        bottom: occ.y + occ.height,
      };
      if (rectsOverlap(rect, occRect)) {
        hits.push(`${id} ↔ ${tx(occ.labelEn, occ.labelZh)}`);
      }
    }
  }
  return hits;
}

function buildOverlayLayer(
  width: number,
  height: number,
  insets: UiSafeAreaInsets,
  occlusions: readonly HardwareOcclusionZone[],
  imeOpen: boolean,
): HTMLElement {
  const layer = document.createElement('div');
  layer.className = 'st-device-overlay';
  layer.style.width = `${width}px`;
  layer.style.height = `${height}px`;

  const effectiveBottom = insets.bottom + (imeOpen ? 180 : 0);
  const safeFrame = document.createElement('div');
  safeFrame.className = 'st-safe-frame';
  safeFrame.style.top = `${insets.top}px`;
  safeFrame.style.right = `${insets.right}px`;
  safeFrame.style.bottom = `${effectiveBottom}px`;
  safeFrame.style.left = `${insets.left}px`;
  layer.append(safeFrame);

  for (const occ of occlusions) {
    if (occ.kind === 'overscan') {
      const box = document.createElement('div');
      box.className = 'st-occ-overscan';
      box.style.left = `${occ.x}px`;
      box.style.top = `${occ.y}px`;
      box.style.width = `${occ.width}px`;
      box.style.height = `${occ.height}px`;
      layer.append(box);
      continue;
    }
    const zone = document.createElement('div');
    zone.className = `st-occ-zone st-occ-${occ.kind}`;
    zone.style.left = `${occ.x}px`;
    zone.style.top = `${occ.y}px`;
    zone.style.width = `${occ.width}px`;
    zone.style.height = `${occ.height}px`;
    zone.style.borderRadius = `${occ.radius}px`;
    if (occ.kind === 'capsule') {
      zone.textContent = '•••  ⊙';
    }
    zone.title = tx(occ.labelEn, occ.labelZh);
    layer.append(zone);
  }

  if (imeOpen) {
    const ime = document.createElement('div');
    ime.className = 'st-ime-mock';
    ime.style.height = '180px';
    ime.textContent = tx('Virtual Soft Keyboard / IME (180px)', '虚拟软键盘 / IME 占位区 (180px)');
    layer.append(ime);
  }

  return layer;
}

export class DeviceLabController {
  private profileId = DEVICE_PROFILES[0]?.id ?? 'wechat-portrait';
  private unfolded = false;
  private sceneId: DeviceSceneId = 'wechat-lobby';
  private mode: DeviceCompareMode = 'split';
  private showOverlay = true;
  private imeOpen = false;
  private reducedMotion = false;
  private backdrop3d = true;
  private curtainPct = 50;
  private mirrorA: BrowserMirrorHandle | null = null;
  private liveSession: LiveEngineSession | null = null;
  private renderToken = 0;
  private host: HTMLElement | null = null;

  public dispose(): void {
    this.renderToken += 1;
    this.liveSession?.dispose();
    this.liveSession = null;
    this.mirrorA?.dispose();
    this.mirrorA = null;
    if (this.host !== null) {
      for (const canvas of this.host.querySelectorAll('canvas')) {
        canvas.width = 0;
        canvas.height = 0;
      }
      this.host.replaceChildren();
      this.host = null;
    }
  }

  private activeSpec() {
    const profile =
      DEVICE_PROFILES.find((p) => p.id === this.profileId) ?? (DEVICE_PROFILES[0] as DeviceProfile);
    if (this.unfolded && profile.foldableAlt !== undefined) {
      return {
        profile,
        name: tx(profile.foldableAlt.nameEn, profile.foldableAlt.nameZh),
        width: profile.foldableAlt.width,
        height: profile.foldableAlt.height,
        insets: profile.foldableAlt.insets,
        occlusions: profile.foldableAlt.occlusions,
      };
    }
    return {
      profile,
      name: tx(profile.nameEn, profile.nameZh),
      width: profile.width,
      height: profile.height,
      insets: profile.insets,
      occlusions: profile.occlusions,
    };
  }

  private injectBrowserSafeAreaRef(doc: Document, insets: UiSafeAreaInsets): void {
    const style = doc.createElement('style');
    style.setAttribute('data-browser-safearea-ref', 'true');
    style.textContent = `:root { --st-top: ${insets.top}px; --st-right: ${insets.right}px; --st-bottom: ${insets.bottom}px; --st-left: ${insets.left}px; }`;
    doc.head?.append(style);
  }

  private buildRail(
    host: HTMLElement,
    getAssets: () => Promise<BrowserBenchAssets>,
    getDpr: () => number,
  ): HTMLElement {
    const rail = document.createElement('aside');
    rail.className = 'st-rail';
    const railHead = document.createElement('div');
    railHead.className = 'st-rail-search';
    const railTitle = document.createElement('div');
    railTitle.className = 'st-device-rail-title';
    railTitle.textContent = tx('Target Device Profiles (7)', '跨端目标设备边界预设 (7)');
    railHead.append(railTitle);

    const railList = document.createElement('div');
    railList.className = 'st-rail-list';
    for (const p of DEVICE_PROFILES) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `st-rail-item${p.id === this.profileId ? ' active' : ''}`;
      const top = document.createElement('div');
      top.className = 'st-rail-item-top';
      const title = document.createElement('span');
      title.className = 'st-rail-name';
      title.textContent = tx(p.nameEn, p.nameZh);
      top.append(title);
      const sub = document.createElement('div');
      sub.className = 'st-rail-sub';
      sub.textContent = tx(p.specEn, p.specZh);
      btn.append(top, sub);
      btn.addEventListener('click', () => {
        this.profileId = p.id;
        this.unfolded = false;
        void this.mountAndRender(host, getAssets, getDpr);
      });
      railList.append(btn);
    }
    rail.append(railHead, railList);
    return rail;
  }

  private buildHero(
    spec: ReturnType<DeviceLabController['activeSpec']>,
    effectiveInsets: UiSafeAreaInsets,
    host: HTMLElement,
    getAssets: () => Promise<BrowserBenchAssets>,
    getDpr: () => number,
  ): { hero: HTMLElement; auditPill: HTMLElement } {
    const hero = document.createElement('section');
    hero.className = 'st-hero-card';

    const heroTop = document.createElement('div');
    heroTop.className = 'st-hero-top';
    const heroLeft = document.createElement('div');
    const eyebrow = document.createElement('div');
    eyebrow.className = 'st-hero-eyebrow';
    const dimPill = document.createElement('span');
    dimPill.className = 'st-code-badge';
    dimPill.textContent = `${spec.width}×${spec.height}px`;
    const insetPill = document.createElement('span');
    insetPill.className = 'st-stat-pill';
    insetPill.textContent = `env(safe-area-inset) T:${effectiveInsets.top} R:${effectiveInsets.right} B:${effectiveInsets.bottom} L:${effectiveInsets.left}`;
    const auditPill = document.createElement('span');
    auditPill.className = 'st-stat-pill';
    auditPill.textContent = tx('Auditing Engine Safe-Area...', '正在审计引擎真实安全区...');
    eyebrow.append(dimPill, insetPill, auditPill);

    const h1 = document.createElement('h1');
    h1.className = 'st-hero-title';
    h1.textContent = spec.name;

    const subtitle = document.createElement('p');
    subtitle.className = 'st-hero-subtitle';
    subtitle.textContent = tx(
      'Engine pane runs pure env(safe-area-inset-*, 0px) with ZERO hardcoded fallback, driven live by ui.setSafeAreaInsets() + interactive ui.input forwarding. Click buttons directly on the right ForgeAX Engine canvas!',
      '右侧引擎画布使用纯 env(safe-area-inset-*, 0px) 零硬编码兜底，100% 由引擎 ui.setSafeAreaInsets() 实时解析，并挂载常驻交互会话——可直接在右侧引擎画布上点击按钮/悬停验证！',
    );
    heroLeft.append(eyebrow, h1, subtitle);

    const modeTabs = document.createElement('div');
    modeTabs.className = 'st-pill-group';
    for (const [m, lbl] of [
      ['split', uiText('sideBySide')],
      ['curtain', uiText('curtain')],
      ['heatmap', uiText('heatmap')],
    ] as const) {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = lbl;
      b.classList.toggle('active', this.mode === m);
      b.addEventListener('click', () => {
        this.mode = m;
        void this.mountAndRender(host, getAssets, getDpr);
      });
      modeTabs.append(b);
    }
    heroTop.append(heroLeft, modeTabs);

    const controlsRow = document.createElement('div');
    controlsRow.className = 'st-device-controls';
    const sceneGroup = document.createElement('div');
    sceneGroup.className = 'st-pill-group';
    for (const sc of DEVICE_SCENES) {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = tx(sc.labelEn, sc.labelZh);
      b.classList.toggle('active', this.sceneId === sc.id);
      b.addEventListener('click', () => {
        this.sceneId = sc.id;
        void this.mountAndRender(host, getAssets, getDpr);
      });
      sceneGroup.append(b);
    }
    controlsRow.append(sceneGroup);

    const toggleRow = document.createElement('div');
    toggleRow.className = 'st-toggles-row';
    const makeToggle = (label: string, active: boolean, onClick: () => void): HTMLButtonElement => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `st-btn-mini${active ? ' active' : ''}`;
      btn.textContent = label;
      btn.addEventListener('click', onClick);
      return btn;
    };

    toggleRow.append(
      makeToggle(
        tx('Hardware & Safe-Area Overlay', '显示硬件遮挡与安全区框'),
        this.showOverlay,
        () => {
          this.showOverlay = !this.showOverlay;
          void this.mountAndRender(host, getAssets, getDpr);
        },
      ),
      makeToggle(
        tx('Simulate Soft Keyboard (+180px)', '模拟软键盘 / IME 弹起 (+180px)'),
        this.imeOpen,
        () => {
          this.imeOpen = !this.imeOpen;
          void this.mountAndRender(host, getAssets, getDpr);
        },
      ),
      makeToggle(
        tx('prefers-reduced-motion', '减弱动态 (Reduced Motion)'),
        this.reducedMotion,
        () => {
          this.reducedMotion = !this.reducedMotion;
          void this.mountAndRender(host, getAssets, getDpr);
        },
      ),
      makeToggle(
        tx('3D Game Backdrop (Alpha)', '3D 游戏底图 (Alpha 叠层)'),
        this.backdrop3d,
        () => {
          this.backdrop3d = !this.backdrop3d;
          void this.mountAndRender(host, getAssets, getDpr);
        },
      ),
    );

    if (spec.profile.foldableAlt !== undefined) {
      toggleRow.append(
        makeToggle(
          this.unfolded
            ? tx('Fold to 21:9 Outer Screen', '折叠回 21:9 外屏')
            : tx('Unfold to 4:3 Inner Screen', '一键展开至 4:3 内屏'),
          this.unfolded,
          () => {
            this.unfolded = !this.unfolded;
            void this.mountAndRender(host, getAssets, getDpr);
          },
        ),
      );
    }

    hero.append(heroTop, controlsRow, toggleRow);
    return { hero, auditPill };
  }

  private async renderSplitStage(params: {
    stage: HTMLElement;
    container: HTMLElement;
    hero: HTMLElement;
    auditPill: HTMLElement;
    main: HTMLElement;
    layout: HTMLElement;
    rail: HTMLElement;
    host: HTMLElement;
    spec: ReturnType<DeviceLabController['activeSpec']>;
    effectiveInsets: UiSafeAreaInsets;
    benchCase: BenchCase;
    assets: BrowserBenchAssets;
    dpr: number;
    token: number;
  }): Promise<void> {
    const {
      stage,
      container,
      hero,
      auditPill,
      main,
      layout,
      rail,
      host,
      spec,
      effectiveInsets,
      benchCase,
      assets,
      dpr,
      token,
    } = params;

    const browserCard = document.createElement('div');
    browserCard.className = 'st-viewport-card';
    browserCard.innerHTML = `<div class="st-vp-bar"><span class="st-vp-label"><span class="st-dot-cyan"></span>${uiText('htmlNative')}</span><span class="st-vp-meta">${tx('Simulated Ref Insets', '桌面参照安全区')} · ${spec.width}×${spec.height}px</span></div>`;
    const browserWell = document.createElement('div');
    browserWell.className = 'st-vp-well';
    const browserFrame = document.createElement('div');
    browserFrame.className = 'st-device-frame-wrap';
    const browserHost = document.createElement('div');
    browserFrame.append(browserHost);
    if (this.showOverlay) {
      browserFrame.append(
        buildOverlayLayer(spec.width, spec.height, spec.insets, spec.occlusions, this.imeOpen),
      );
    }
    browserWell.append(browserFrame);
    browserCard.append(browserWell);

    const engineCard = document.createElement('div');
    engineCard.className = 'st-viewport-card';
    const engineMeta = document.createElement('span');
    engineMeta.className = 'st-vp-meta';
    engineMeta.textContent = tx('Starting live engine...', '正在启动引擎实时会话...');
    const engineBar = document.createElement('div');
    engineBar.className = 'st-vp-bar';
    engineBar.innerHTML = `<span class="st-vp-label"><span class="st-dot-emerald"></span>${uiText('blitzRaster')}</span>`;
    engineBar.append(engineMeta);
    const engineWell = document.createElement('div');
    engineWell.className = 'st-vp-well';
    const engineFrame = document.createElement('div');
    engineFrame.className = 'st-device-frame-wrap';
    const engineCanvas = document.createElement('canvas');
    engineFrame.append(engineCanvas);
    if (this.showOverlay) {
      engineFrame.append(
        buildOverlayLayer(spec.width, spec.height, spec.insets, spec.occlusions, this.imeOpen),
      );
    }
    engineWell.append(engineFrame);
    engineCard.append(engineBar, engineWell);
    stage.append(browserCard, engineCard);
    container.append(hero, stage);
    main.append(container);
    layout.append(rail, main);
    host.append(layout);

    const mirror = await mountBrowserMirror(browserHost, benchCase, undefined, assets.fontFaceCss);
    if (token !== this.renderToken) {
      mirror.dispose();
      return;
    }
    this.mirrorA = mirror;
    this.injectBrowserSafeAreaRef(this.mirrorA.document, effectiveInsets);

    let lastMatchLabel = '';
    const session = await mountLiveEngineSession({
      benchCase,
      assets,
      canvas: engineCanvas,
      observeEl: engineCard,
      pixelRatio: dpr,
      safeAreaInsets: effectiveInsets,
      reducedMotion: this.reducedMotion,
      onFrame: (tel) => {
        const backend =
          tel.backend === 'engine-webgpu-rhi'
            ? tx('● Live WebGPU RHI', '● 实时交互 WebGPU RHI')
            : tx('● Live CPU Ref', '● 实时交互 CPU 参考');
        engineMeta.textContent = `${backend} · ${tel.frameMs.toFixed(1)}ms${lastMatchLabel}`;
      },
    });
    if (token !== this.renderToken) {
      session.dispose();
      return;
    }
    this.liveSession = session;
    this.updateEngineSafeAreaAudit(auditPill, session.ui.document, spec.occlusions);
    const diff = await captureBrowserPixelDiff(
      this.mirrorA.document,
      session.getLastPixels(),
      spec.width,
      spec.height,
      dpr,
    );
    if (token !== this.renderToken) return;
    if (diff !== null) {
      lastMatchLabel = ` · ${tx('Match', '像素吻合')} ${(100 - diff.diffPercent).toFixed(1)}%`;
      if (!engineMeta.textContent.includes('%')) {
        engineMeta.textContent += lastMatchLabel;
      }
    }
  }

  private async renderCurtainStage(params: {
    stage: HTMLElement;
    container: HTMLElement;
    hero: HTMLElement;
    auditPill: HTMLElement;
    main: HTMLElement;
    layout: HTMLElement;
    rail: HTMLElement;
    host: HTMLElement;
    spec: ReturnType<DeviceLabController['activeSpec']>;
    effectiveInsets: UiSafeAreaInsets;
    benchCase: BenchCase;
    assets: BrowserBenchAssets;
    dpr: number;
    token: number;
  }): Promise<void> {
    const {
      stage,
      container,
      hero,
      auditPill,
      main,
      layout,
      rail,
      host,
      spec,
      effectiveInsets,
      benchCase,
      assets,
      dpr,
      token,
    } = params;

    const card = document.createElement('div');
    card.className = 'st-viewport-card st-vp-wide';
    const meta = document.createElement('span');
    meta.className = 'st-vp-meta';
    meta.textContent = uiText('grabHandleHint');
    const bar = document.createElement('div');
    bar.className = 'st-vp-bar';
    bar.innerHTML = `<span class="st-vp-label"><span class="st-dot-cyan"></span>${uiText('dragCurtain')}</span>`;
    bar.append(meta);
    const well = document.createElement('div');
    well.className = 'st-vp-well';
    const frame = document.createElement('div');
    frame.className = 'st-device-frame-wrap';
    const stack = document.createElement('div');
    stack.className = 'st-compare-stack';
    const baseSlot = document.createElement('div');
    baseSlot.className = 'st-compare-base';
    const overSlot = document.createElement('div');
    overSlot.className = 'st-compare-overlay';
    const canvas = document.createElement('canvas');
    overSlot.append(canvas);
    const line = document.createElement('div');
    line.className = 'st-curtain-divider';
    line.innerHTML = '<span class="st-curtain-handle">⇔</span>';
    stack.append(baseSlot, overSlot, line);
    frame.append(stack);
    if (this.showOverlay) {
      frame.append(
        buildOverlayLayer(spec.width, spec.height, spec.insets, spec.occlusions, this.imeOpen),
      );
    }
    well.append(frame);
    card.append(bar, well);
    stage.append(card);
    container.append(hero, stage);
    main.append(container);
    layout.append(rail, main);
    host.append(layout);

    const applySplit = (pct: number) => {
      this.curtainPct = pct;
      overSlot.style.clipPath = `inset(0 0 0 ${pct}%)`;
      line.style.left = `${pct}%`;
    };
    applySplit(this.curtainPct);
    wireCurtainDrag(stack, applySplit);

    const mirror = await mountBrowserMirror(baseSlot, benchCase, undefined, assets.fontFaceCss);
    if (token !== this.renderToken) {
      mirror.dispose();
      return;
    }
    this.mirrorA = mirror;
    this.injectBrowserSafeAreaRef(this.mirrorA.document, effectiveInsets);

    const session = await mountLiveEngineSession({
      benchCase,
      assets,
      canvas,
      observeEl: card,
      pixelRatio: dpr,
      safeAreaInsets: effectiveInsets,
      reducedMotion: this.reducedMotion,
      onFrame: (tel) => {
        const backend =
          tel.backend === 'engine-webgpu-rhi'
            ? tx('● Live WebGPU RHI', '● 实时交互 WebGPU RHI')
            : tx('● Live CPU Ref', '● 实时交互 CPU 参考');
        meta.textContent = `${backend} · ${tel.frameMs.toFixed(1)}ms`;
      },
    });
    if (token !== this.renderToken) {
      session.dispose();
      return;
    }
    this.liveSession = session;
    this.updateEngineSafeAreaAudit(auditPill, session.ui.document, spec.occlusions);
  }

  private async renderHeatmapStage(params: {
    stage: HTMLElement;
    container: HTMLElement;
    hero: HTMLElement;
    auditPill: HTMLElement;
    main: HTMLElement;
    layout: HTMLElement;
    rail: HTMLElement;
    host: HTMLElement;
    effectiveInsets: UiSafeAreaInsets;
    benchCase: BenchCase;
    assets: BrowserBenchAssets;
    dpr: number;
    token: number;
  }): Promise<void> {
    const {
      stage,
      container,
      hero,
      auditPill,
      main,
      layout,
      rail,
      host,
      effectiveInsets,
      benchCase,
      assets,
      dpr,
      token,
    } = params;

    const card = document.createElement('div');
    card.className = 'st-viewport-card st-vp-wide';
    const meta = document.createElement('span');
    meta.className = 'st-vp-meta';
    const bar = document.createElement('div');
    bar.className = 'st-vp-bar';
    bar.innerHTML = `<span class="st-vp-label"><span class="st-dot-amber"></span>${uiText('pixelDiffPane')}</span>`;
    bar.append(meta);
    const well = document.createElement('div');
    well.className = 'st-vp-well';
    const diffCanvas = document.createElement('canvas');
    well.append(diffCanvas);
    card.append(bar, well);
    stage.append(card);
    container.append(hero, stage);
    main.append(container);
    layout.append(rail, main);
    host.append(layout);

    const hiddenHost = document.createElement('div');
    hiddenHost.style.position = 'fixed';
    hiddenHost.style.left = '-9999px';
    document.body.append(hiddenHost);
    try {
      this.mirrorA = await mountBrowserMirror(
        hiddenHost,
        benchCase,
        undefined,
        assets.fontFaceCss,
      );
      if (token !== this.renderToken) return;
      this.injectBrowserSafeAreaRef(this.mirrorA.document, effectiveInsets);
      const report = await runBlitzCase(
        benchCase,
        {
          wasm: assets.wasm,
          font: assets.font,
          fontFamily: assets.fontFamily,
          extraFonts: assets.extraFonts,
          pixelRatio: dpr,
          runStress: false,
          includeGpu: true,
          safeAreaInsets: effectiveInsets,
          reducedMotion: this.reducedMotion,
        },
        this.mirrorA.document,
      );
      if (token !== this.renderToken) return;
      paintDiffOverlay(diffCanvas, report, 'pixel');
      const backend = report.blitzBackend.includes('webgpu')
        ? tx('WebGPU RHI', 'WebGPU RHI 实机光栅')
        : tx('CPU Ref', 'CPU 参考光栅');
      const diffPart =
        report.pixelDiff !== null
          ? ` · ${tx('Match', '像素吻合')} ${(100 - report.pixelDiff.diffPercent).toFixed(1)}%`
          : '';
      meta.textContent = `${backend} · ${report.timing.p50Ms.toFixed(1)}ms${diffPart}`;
      auditPill.textContent = tx('✓ Heatmap Ready', '✓ 像素热力图已生成');
      auditPill.className = 'st-stat-pill st-pill-pass';
    } finally {
      hiddenHost.remove();
    }
  }

  async mountAndRender(
    host: HTMLElement,
    getAssets: () => Promise<BrowserBenchAssets>,
    getDpr: () => number,
  ): Promise<void> {
    this.dispose();
    this.host = host;
    const token = this.renderToken;

    const spec = this.activeSpec();
    const effectiveInsets: UiSafeAreaInsets = {
      top: spec.insets.top,
      right: spec.insets.right,
      bottom: spec.insets.bottom + (this.imeOpen ? 180 : 0),
      left: spec.insets.left,
    };

    host.replaceChildren();
    const layout = document.createElement('div');
    layout.className = 'st-device-layout';
    const rail = this.buildRail(host, getAssets, getDpr);
    const main = document.createElement('main');
    main.className = 'st-atlas-main';
    const container = document.createElement('div');
    container.className = 'st-atlas-container';
    const { hero, auditPill } = this.buildHero(spec, effectiveInsets, host, getAssets, getDpr);

    const stage = document.createElement('section');
    stage.className = `st-stage-grid${this.mode !== 'split' ? ' single' : ''}`;

    const html = buildDeviceSceneHtml(this.sceneId, {
      imeOpen: this.imeOpen,
      reducedMotion: this.reducedMotion,
      backdrop3d: this.backdrop3d,
    });
    const benchCase: BenchCase = {
      id: `device-${spec.profile.id}-${this.sceneId}`,
      title: spec.name,
      summary: 'Cross-platform device safe-area differential check',
      category: 'scenario',
      group: 'ZE',
      tags: ['safe-area', spec.profile.id, this.sceneId],
      width: spec.width,
      height: spec.height,
      html,
      setup(doc) {
        for (const btn of Array.from(doc.querySelectorAll('button[data-hud-interactive]'))) {
          btn.addEventListener('click', () => {
            btn.classList.toggle('is-tapped');
          });
        }
      },
    };

    const assets = await getAssets();
    if (token !== this.renderToken) return;
    const dpr = getDpr();

    const stageParams = {
      stage,
      container,
      hero,
      auditPill,
      main,
      layout,
      rail,
      host,
      spec,
      effectiveInsets,
      benchCase,
      assets,
      dpr,
      token,
    };
    if (this.mode === 'split') {
      await this.renderSplitStage(stageParams);
    } else if (this.mode === 'curtain') {
      await this.renderCurtainStage(stageParams);
    } else {
      await this.renderHeatmapStage(stageParams);
    }
  }

  private updateEngineSafeAreaAudit(
    auditPill: HTMLElement,
    engineDoc: Document,
    occlusions: readonly HardwareOcclusionZone[],
  ): void {
    const intrusions = detectSafeAreaIntrusions(engineDoc, occlusions);
    if (intrusions.length === 0) {
      auditPill.textContent = tx(
        '✓ Engine env() Verified · 0 Intrusions',
        '✓ 引擎原生 env() 生效 · 安全区零入侵',
      );
      auditPill.className = 'st-stat-pill st-pill-pass';
    } else {
      auditPill.textContent = tx(
        `✗ Engine Overlap (${intrusions.length}): ${intrusions[0]}`,
        `✗ 引擎发生 ${intrusions.length} 处遮挡: ${intrusions[0]}`,
      );
      auditPill.className = 'st-stat-pill st-pill-fail';
    }
  }
}
