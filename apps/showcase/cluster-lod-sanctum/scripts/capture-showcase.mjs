#!/usr/bin/env node
// Real 1920x1080 Dawn/Metal GPU benchmark, telemetry-annotated capture & RHI Debug v7
// verification script for Ancient Canyon Sanctum (apps/showcase/cluster-lod-sanctum).
//
// Supports:
//   --tier=standard  (default: 6.59M virtual tris, 139 instances -> /tmp/cluster-lod-sanctum-evidence)
//   --tier=100m      (flagship: 114.71M virtual tris, 636 instances -> /tmp/cluster-lod-sanctum-100m-v2-evidence)
//   --clod-dir=<dir> (override .clod binary directory)
//   --out-dir=<dir>  (override output evidence directory)
//   --bench-frames=N (override steady-state benchmark frame count, default 32)

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const SHOWCASE_DIR = resolve(SCRIPT_DIR, '..');
const REPO_ROOT = resolve(SHOWCASE_DIR, '../../..');

function parseCliFlag(prefix) {
  const hit = process.argv.slice(2).find((arg) => arg.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : undefined;
}

const TIER = (parseCliFlag('--tier=') ?? process.env.SANCTUM_TIER ?? 'standard').toLowerCase();
assert.ok(TIER === 'standard' || TIER === '100m', `Unsupported --tier=${TIER} (expected standard or 100m)`);
const IS_100M = TIER === '100m';

const GENERATED_DIR = resolve(
  parseCliFlag('--clod-dir=') ??
    (IS_100M
      ? (process.env.SANCTUM_100M_DIR ?? '/tmp/cluster-lod-sanctum-100m-generated')
      : resolve(SHOWCASE_DIR, 'assets/generated')),
);
const EVIDENCE_DIR = resolve(
  parseCliFlag('--out-dir=') ??
    process.env.SANCTUM_EVIDENCE_DIR ??
    (IS_100M ? '/tmp/cluster-lod-sanctum-100m-v2-evidence' : '/tmp/cluster-lod-sanctum-evidence'),
);
const BENCH_FRAMES = Math.max(8, Number(parseCliFlag('--bench-frames=') ?? 32));
const TIMING_FRAMES = Math.max(8, Math.min(32, BENCH_FRAMES));
const WARMUP_FRAMES = 10;

const WIDTH = 1920;
const HEIGHT = 1080;

// Ensure .clod binaries exist before starting GPU work
const ARCHETYPE_FILES = [
  'canyon-cliff-wall.clod',
  'ribbed-temple-arch.clod',
  'fluted-monolith-column.clod',
  'guardian-relic-monolith.clod',
  'terraced-canyon-floor.clod',
  'eroded-rock-spire.clod',
];
if (ARCHETYPE_FILES.some((f) => !existsSync(resolve(GENERATED_DIR, f)))) {
  const bakerScript = resolve(
    SCRIPT_DIR,
    IS_100M ? 'bake-cluster-lod-100m.mjs' : 'bake-cluster-lod.mjs',
  );
  console.log(`[capture-showcase] Missing .clod in ${GENERATED_DIR}; running ${bakerScript}...`);
  const bakeArgs = IS_100M ? [bakerScript, '--if-missing', `--out=${GENERATED_DIR}`] : [bakerScript, '--if-missing'];
  const res = spawnSync(process.execPath, bakeArgs, { stdio: 'inherit' });
  if (res.status !== 0) {
    throw new Error(`Failed to bake ClusterLodBin assets (exit ${res.status})`);
  }
}

// --- 1. Bootstrap Dawn WebGPU on macOS Metal ---
const { create, globals } = await import('upstream-webgpu');
Object.assign(globalThis, globals);
if (!('navigator' in globalThis) || globalThis.navigator === undefined) {
  Object.defineProperty(globalThis, 'navigator', { value: {}, configurable: true, writable: true });
}
const gpu = create([]);
gpu.getPreferredCanvasFormat = () => 'rgba8unorm';
Object.defineProperty(globalThis.navigator, 'gpu', { value: gpu, configurable: true, writable: true });

// --- 2. Load Engine Runtime & Showcase Shared Modules ---
const [
  { AssetRegistry },
  { createWorldContext, World },
  { encodePng },
  { quat },
  { WasmWgpuRenderKernel },
  { ensureReady },
  {
    Atmosphere,
    BLOOM_ENABLED,
    Camera,
    DirectionalLight,
    Fog,
    Materials,
    MeshFilter,
    MeshRenderer,
    perspective,
    renderComponentsPlugin,
    Skylight,
    TONEMAP_ACES_FILMIC,
  },
  { KernelRenderHost },
  { buildFrameModel, decodeTape, kernelDeviceRecorder, summarizeFrame, summarizePasses },
  { Name, scenePlugin, Transform },
  { createCompactMeshAssetFromClod, readClodHierarchyStats },
  { generateSanctumProceduralPbrSet },
  {
    BAKED_SOURCE_TRIANGLES_BY_ARCHETYPE,
    SANCTUM_DEFAULT_TARGET_PIXELS_PER_EDGE,
    SANCTUM_LIGHTING,
    SANCTUM_PBR_TEXTURE_SIZE,
    sunDirectionFromAngles,
  },
  { SANCTUM_ARCHETYPE_IDS, SANCTUM_MATERIAL_IDS },
  standardLayout,
  tier100mLayout,
] = await Promise.all([
  import(resolve(REPO_ROOT, 'packages/assets-runtime/dist/index.mjs')),
  import(resolve(REPO_ROOT, 'packages/ecs/dist/index.mjs')),
  import(resolve(REPO_ROOT, 'packages/image/dist/png-encoder.mjs')),
  import(resolve(REPO_ROOT, 'packages/math/dist/index.mjs')),
  import(resolve(REPO_ROOT, 'packages/render-kernel/dist/index.mjs')),
  import(resolve(REPO_ROOT, 'packages/render-wasm/dist/index.mjs')),
  import(resolve(REPO_ROOT, 'packages/render/dist/index.mjs')),
  import(resolve(REPO_ROOT, 'packages/render/dist/kernel/index.mjs')),
  import(resolve(REPO_ROOT, 'packages/rhi-debug/dist/index.mjs')),
  import(resolve(REPO_ROOT, 'packages/scene/dist/index.mjs')),
  import(resolve(SHOWCASE_DIR, 'assets/shared/clod-mesh-helper.ts')),
  import(resolve(SHOWCASE_DIR, 'assets/shared/pbr-textures.ts')),
  import(resolve(SHOWCASE_DIR, 'assets/shared/presets.ts')),
  import(resolve(SHOWCASE_DIR, 'assets/shared/sanctum-archetypes.ts')),
  import(resolve(SHOWCASE_DIR, 'assets/shared/sanctum-layout.ts')),
  import(resolve(SHOWCASE_DIR, 'assets/shared/sanctum-100m-tier.ts')),
]);

const ACTIVE_INSTANCES = IS_100M ? tier100mLayout.SANCTUM_100M_INSTANCES : standardLayout.SANCTUM_INSTANCES;
const getActiveCamera = IS_100M ? tier100mLayout.getSanctum100mCamera : standardLayout.getSanctumCamera;
const computeActiveStats = IS_100M ? tier100mLayout.computeSanctum100mStats : standardLayout.computeSanctumStats;
const EXPECTED_SOURCE_TRIS = IS_100M
  ? tier100mLayout.SANCTUM_100M_SOURCE_TRIANGLES_BY_ARCHETYPE
  : BAKED_SOURCE_TRIANGLES_BY_ARCHETYPE;

function cameraQuatFromYawPitch(yawDeg, pitchDeg) {
  const yaw = (yawDeg * Math.PI) / 180;
  const pitch = (pitchDeg * Math.PI) / 180;
  const qYaw = quat.fromAxisAngle(quat.create(), [0, 1, 0], yaw);
  const qPitch = quat.fromAxisAngle(quat.create(), [1, 0, 0], pitch);
  const out = quat.multiply(quat.create(), qYaw, qPitch);
  return [out[0], out[1], out[2], out[3]];
}

// Complete 5x7 uppercase ASCII bitmap font for crisp telemetry overlays & 2x3 contact sheet.
const FONT_5X7 = {
  ' ': [0, 0, 0, 0, 0, 0, 0],
  '+': [0, 4, 4, 31, 4, 4, 0],
  '-': [0, 0, 0, 31, 0, 0, 0],
  '=': [0, 0, 31, 0, 31, 0, 0],
  '.': [0, 0, 0, 0, 0, 12, 12],
  ',': [0, 0, 0, 0, 12, 4, 8],
  '/': [1, 2, 2, 4, 8, 8, 16],
  ':': [0, 12, 12, 0, 12, 12, 0],
  '|': [4, 4, 4, 4, 4, 4, 4],
  '%': [25, 25, 2, 4, 8, 19, 19],
  '&': [12, 18, 20, 8, 21, 18, 13],
  '<': [2, 4, 8, 16, 8, 4, 2],
  '>': [8, 4, 2, 1, 2, 4, 8],
  '(': [2, 4, 8, 8, 8, 4, 2],
  ')': [8, 4, 2, 2, 2, 4, 8],
  '[': [14, 8, 8, 8, 8, 8, 14],
  ']': [14, 2, 2, 2, 2, 2, 14],
  '0': [14, 17, 19, 21, 25, 17, 14],
  '1': [4, 12, 4, 4, 4, 4, 14],
  '2': [14, 17, 1, 6, 8, 16, 31],
  '3': [31, 2, 4, 6, 1, 17, 14],
  '4': [2, 6, 10, 18, 31, 2, 2],
  '5': [31, 16, 30, 1, 1, 17, 14],
  '6': [6, 8, 16, 30, 17, 17, 14],
  '7': [31, 1, 2, 4, 8, 8, 8],
  '8': [14, 17, 17, 14, 17, 17, 14],
  '9': [14, 17, 17, 15, 1, 2, 12],
  A: [14, 17, 17, 31, 17, 17, 17],
  B: [30, 17, 17, 30, 17, 17, 30],
  C: [14, 17, 16, 16, 16, 17, 14],
  D: [28, 18, 17, 17, 17, 18, 28],
  E: [31, 16, 16, 30, 16, 16, 31],
  F: [31, 16, 16, 30, 16, 16, 16],
  G: [14, 17, 16, 23, 17, 17, 15],
  H: [17, 17, 17, 31, 17, 17, 17],
  I: [14, 4, 4, 4, 4, 4, 14],
  J: [7, 2, 2, 2, 18, 18, 12],
  K: [17, 18, 20, 24, 20, 18, 17],
  L: [16, 16, 16, 16, 16, 16, 31],
  M: [17, 27, 21, 21, 17, 17, 17],
  N: [17, 25, 21, 19, 17, 17, 17],
  O: [14, 17, 17, 17, 17, 17, 14],
  P: [30, 17, 17, 30, 16, 16, 16],
  Q: [14, 17, 17, 17, 21, 18, 13],
  R: [30, 17, 17, 30, 20, 18, 17],
  S: [15, 16, 16, 14, 1, 1, 30],
  T: [31, 4, 4, 4, 4, 4, 4],
  U: [17, 17, 17, 17, 17, 17, 14],
  V: [17, 17, 17, 17, 17, 10, 4],
  W: [17, 17, 17, 21, 21, 27, 17],
  X: [17, 17, 10, 4, 10, 17, 17],
  Y: [17, 17, 10, 4, 4, 4, 4],
  Z: [31, 1, 2, 4, 8, 16, 31],
};

const LEVEL_PALETTE_RGB = [
  [59, 130, 246],
  [6, 182, 212],
  [16, 185, 129],
  [132, 204, 22],
  [234, 179, 8],
  [245, 158, 11],
  [249, 115, 22],
  [239, 68, 68],
  [220, 38, 38],
  [185, 28, 28],
  [153, 27, 27],
];

function setRgba(buf, w, h, x, y, r, g, b, alpha = 1.0) {
  if (x < 0 || x >= w || y < 0 || y >= h) return;
  const o = (y * w + x) * 4;
  if (alpha >= 0.999) {
    buf[o] = r;
    buf[o + 1] = g;
    buf[o + 2] = b;
    buf[o + 3] = 255;
  } else {
    buf[o] = Math.round(buf[o] * (1 - alpha) + r * alpha);
    buf[o + 1] = Math.round(buf[o + 1] * (1 - alpha) + g * alpha);
    buf[o + 2] = Math.round(buf[o + 2] * (1 - alpha) + b * alpha);
    buf[o + 3] = 255;
  }
}

function fillRect(buf, w, h, ox, oy, rw, rh, r, g, b, alpha = 1.0) {
  const x0 = Math.max(0, ox);
  const y0 = Math.max(0, oy);
  const x1 = Math.min(w, ox + rw);
  const y1 = Math.min(h, oy + rh);
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      setRgba(buf, w, h, x, y, r, g, b, alpha);
    }
  }
}

function strokeRect(buf, w, h, ox, oy, rw, rh, r, g, b, alpha = 1.0) {
  for (let x = ox; x < ox + rw; x++) {
    setRgba(buf, w, h, x, oy, r, g, b, alpha);
    setRgba(buf, w, h, x, oy + rh - 1, r, g, b, alpha);
  }
  for (let y = oy; y < oy + rh; y++) {
    setRgba(buf, w, h, ox, y, r, g, b, alpha);
    setRgba(buf, w, h, ox + rw - 1, y, r, g, b, alpha);
  }
}

function drawText5x7(buf, w, h, ox, oy, text, scale, r, g, b) {
  const charAdv = 6 * scale;
  const upper = String(text).toUpperCase();
  for (let i = 0; i < upper.length; i++) {
    const glyph = FONT_5X7[upper[i]] ?? FONT_5X7[' '];
    const gx = ox + i * charAdv;
    if (gx + 5 * scale >= w) break;
    for (let row = 0; row < 7; row++) {
      const bits = glyph[row];
      for (let col = 0; col < 5; col++) {
        if ((bits & (1 << (4 - col))) === 0) continue;
        for (let sy = 0; sy < scale; sy++) {
          for (let sx = 0; sx < scale; sx++) {
            setRgba(buf, w, h, gx + col * scale + sx, oy + row * scale + sy, r, g, b, 1.0);
          }
        }
      }
    }
  }
}

function drawBadgeLabel(buf, w, h, ox, oy, text, scale = 2) {
  const charAdv = 6 * scale;
  const padX = 10;
  const padY = 6;
  const boxW = text.length * charAdv + padX * 2 - scale;
  const boxH = 7 * scale + padY * 2;
  fillRect(buf, w, h, ox, oy, boxW, boxH, 10, 12, 18, 0.80);
  strokeRect(buf, w, h, ox, oy, boxW, boxH, 245, 186, 98, 0.78);
  drawText5x7(buf, w, h, ox + padX, oy + padY, text, scale, 252, 243, 224);
}

function annotateFrameWithTelemetry1080p(rawPixels, lines) {
  const out = new Uint8Array(rawPixels);
  const scale = 2;
  const linePitch = 19;
  const padX = 16;
  const padY = 10;
  const maxLen = Math.max(...lines.map((l) => l.text.length));
  const boxW = Math.min(WIDTH - 24, maxLen * 6 * scale + padX * 2);
  const boxH = lines.length * linePitch + padY * 2 - 4;
  const ox = 12;
  const oy = 12;

  fillRect(out, WIDTH, HEIGHT, ox, oy, boxW, boxH, 8, 10, 16, 0.80);
  strokeRect(out, WIDTH, HEIGHT, ox, oy, boxW, boxH, 245, 186, 98, 0.72);
  fillRect(out, WIDTH, HEIGHT, ox, oy, 4, boxH, 245, 186, 98, 0.95);

  for (let i = 0; i < lines.length; i++) {
    const [r, g, b] = lines[i].rgb;
    drawText5x7(out, WIDTH, HEIGHT, ox + padX, oy + padY + i * linePitch, lines[i].text, scale, r, g, b);
  }
  return out;
}

function composeContactSheet2x3(panels, headerLines, footerInfo) {
  const out = new Uint8Array(WIDTH * HEIGHT * 4);
  fillRect(out, WIDTH, HEIGHT, 0, 0, WIDTH, HEIGHT, 9, 11, 16, 1.0);

  // Top 108px masthead
  const headerH = 108;
  fillRect(out, WIDTH, HEIGHT, 0, 0, WIDTH, headerH, 12, 15, 22, 1.0);
  fillRect(out, WIDTH, HEIGHT, 0, headerH - 2, WIDTH, 2, 235, 174, 86, 0.85);
  for (let i = 0; i < headerLines.length; i++) {
    const [r, g, b] = headerLines[i].rgb;
    drawText5x7(out, WIDTH, HEIGHT, 20, 14 + i * 22, headerLines[i].text, 2, r, g, b);
  }

  // 3x2 grid of exact 16:9 640x360 panels (3x3 box-filtered from 1920x1080 -> zero distortion/crop)
  const tileW = 640;
  const tileH = 360;
  const gridTop = headerH;
  for (let idx = 0; idx < 6; idx++) {
    const p = panels[idx];
    const col = idx % 3;
    const row = Math.floor(idx / 3);
    const dstOx = col * tileW;
    const dstOy = gridTop + row * tileH;
    for (let ty = 0; ty < tileH; ty++) {
      const sy0 = ty * 3;
      for (let tx = 0; tx < tileW; tx++) {
        const sx0 = tx * 3;
        let rSum = 0;
        let gSum = 0;
        let bSum = 0;
        for (let dy = 0; dy < 3; dy++) {
          const rowBase = ((sy0 + dy) * WIDTH + sx0) * 4;
          for (let dx = 0; dx < 3; dx++) {
            const o = rowBase + dx * 4;
            rSum += p.pixels[o];
            gSum += p.pixels[o + 1];
            bSum += p.pixels[o + 2];
          }
        }
        const dst = ((dstOy + ty) * WIDTH + (dstOx + tx)) * 4;
        out[dst] = Math.round(rSum / 9);
        out[dst + 1] = Math.round(gSum / 9);
        out[dst + 2] = Math.round(bSum / 9);
        out[dst + 3] = 255;
      }
    }
    strokeRect(out, WIDTH, HEIGHT, dstOx, dstOy, tileW, tileH, 225, 172, 90, 0.55);
    drawBadgeLabel(out, WIDTH, HEIGHT, dstOx + 12, dstOy + 10, p.label, 2);
  }

  // Bottom 252px telemetry & L0..L10 DAG histogram + GPU pass bar chart
  const footTop = gridTop + tileH * 2;
  fillRect(out, WIDTH, HEIGHT, 0, footTop, WIDTH, HEIGHT - footTop, 11, 14, 21, 1.0);
  fillRect(out, WIDTH, HEIGHT, 0, footTop, WIDTH, 2, 235, 174, 86, 0.85);

  // Left block: L0..L10 Active Cluster Histogram
  drawText5x7(
    out,
    WIDTH,
    HEIGHT,
    24,
    footTop + 16,
    `ACTIVE DAG CUT HISTOGRAM (${footerInfo.levelRangeLabel} | ${footerInfo.selectedClusters} SELECTED CLUSTERS)`,
    2,
    245,
    196,
    112,
  );
  const hist = footerInfo.histogram;
  const maxHist = Math.max(1, ...hist);
  const barAreaTop = footTop + 48;
  const barMaxH = 142;
  const barStepX = Math.min(78, Math.floor(860 / Math.max(1, hist.length)));
  const barW = Math.max(24, barStepX - 14);
  for (let i = 0; i < hist.length; i++) {
    const val = hist[i];
    const bh = val === 0 ? 3 : Math.max(8, Math.round((val / maxHist) * barMaxH));
    const bx = 28 + i * barStepX;
    const by = barAreaTop + (barMaxH - bh);
    const [cr, cg, cb] = LEVEL_PALETTE_RGB[Math.min(i, LEVEL_PALETTE_RGB.length - 1)];
    fillRect(out, WIDTH, HEIGHT, bx, by, barW, bh, cr, cg, cb, 0.94);
    strokeRect(out, WIDTH, HEIGHT, bx, by, barW, bh, 255, 255, 255, 0.25);
    drawText5x7(out, WIDTH, HEIGHT, bx + 4, barAreaTop + barMaxH + 10, `L${i}`, 2, 224, 216, 200);
    drawText5x7(out, WIDTH, HEIGHT, bx + 2, Math.max(footTop + 34, by - 14), String(val), 1, 210, 225, 240);
  }

  // Right block: Cluster LOD v2 Real-GPU Pass Breakdown & V2 vs V1 Scaling Summary
  const rx = 968;
  drawText5x7(
    out,
    WIDTH,
    HEIGHT,
    rx,
    footTop + 16,
    'STEADY-STATE NO-READBACK GPU PASS TIMINGS & V2 SCALING',
    2,
    167,
    243,
    208,
  );
  const passBars = footerInfo.passBars;
  const maxPassMs = Math.max(0.05, ...passBars.map((b) => b.ms));
  for (let i = 0; i < passBars.length; i++) {
    const pb = passBars[i];
    const py = footTop + 48 + i * 27;
    drawText5x7(out, WIDTH, HEIGHT, rx, py + 2, pb.name.padEnd(22), 2, 232, 226, 214);
    const trackX = rx + 276;
    const trackW = 460;
    fillRect(out, WIDTH, HEIGHT, trackX, py, trackW, 16, 26, 31, 44, 1.0);
    const fillW = Math.max(3, Math.round((pb.ms / maxPassMs) * trackW));
    fillRect(out, WIDTH, HEIGHT, trackX, py, fillW, 16, pb.rgb[0], pb.rgb[1], pb.rgb[2], 0.94);
    drawText5x7(
      out,
      WIDTH,
      HEIGHT,
      trackX + trackW + 14,
      py + 2,
      `${pb.ms.toFixed(3)} MS`,
      2,
      252,
      243,
      224,
    );
  }
  drawText5x7(out, WIDTH, HEIGHT, rx, footTop + 220, footerInfo.v2SummaryLine, 2, 245, 196, 112);
  return out;
}

function composeFlagshipQuad1080p(tl, tr, bl, br, maxLevel) {
  const out = new Uint8Array(WIDTH * HEIGHT * 4);
  const hw = WIDTH / 2;
  const hh = HEIGHT / 2;
  const quadrants = [
    { src: tl, dstX: 0, dstY: 0, label: '1. LIT PBR (DEFERRED + VB)' },
    { src: tr, dstX: hw, dstY: 0, label: '3. CLUSTER LOD : CLUSTER ID' },
    { src: bl, dstX: 0, dstY: hh, label: '7. VISIBILITY BUFFER : MATERIAL BINS' },
    { src: br, dstX: hw, dstY: hh, label: `4. CLUSTER LOD : LEVELS (L0-L${maxLevel})` },
  ];

  for (const q of quadrants) {
    for (let y = 0; y < hh; y++) {
      const sy0 = y * 2;
      const sy1 = sy0 + 1;
      for (let x = 0; x < hw; x++) {
        const sx0 = x * 2;
        const sx1 = sx0 + 1;
        const i00 = (sy0 * WIDTH + sx0) * 4;
        const i10 = (sy0 * WIDTH + sx1) * 4;
        const i01 = (sy1 * WIDTH + sx0) * 4;
        const i11 = (sy1 * WIDTH + sx1) * 4;
        const dst = ((q.dstY + y) * WIDTH + (q.dstX + x)) * 4;
        out[dst] = (q.src[i00] + q.src[i10] + q.src[i01] + q.src[i11] + 2) >> 2;
        out[dst + 1] = (q.src[i00 + 1] + q.src[i10 + 1] + q.src[i01 + 1] + q.src[i11 + 1] + 2) >> 2;
        out[dst + 2] = (q.src[i00 + 2] + q.src[i10 + 2] + q.src[i01 + 2] + q.src[i11 + 2] + 2) >> 2;
        out[dst + 3] = 255;
      }
    }
    drawBadgeLabel(out, WIDTH, HEIGHT, q.dstX + 16, q.dstY + 14, q.label, 2);
  }

  for (let y = 0; y < HEIGHT; y++) {
    setRgba(out, WIDTH, HEIGHT, hw - 1, y, 22, 20, 18, 1.0);
    setRgba(out, WIDTH, HEIGHT, hw, y, 215, 165, 88, 0.65);
  }
  for (let x = 0; x < WIDTH; x++) {
    setRgba(out, WIDTH, HEIGHT, x, hh - 1, 22, 20, 18, 1.0);
    setRgba(out, WIDTH, HEIGHT, x, hh, 215, 165, 88, 0.65);
  }
  return out;
}

function analyzeImageBasics(pixels) {
  let nonFinite = 0;
  let lumSum = 0;
  const buckets = new Set();
  const totalPixels = WIDTH * HEIGHT;
  for (let i = 0; i < pixels.length; i += 4) {
    const r = pixels[i];
    const g = pixels[i + 1];
    const b = pixels[i + 2];
    if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) nonFinite++;
    lumSum += 0.2126 * r + 0.7152 * g + 0.0722 * b;
    buckets.add(((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4));
  }
  return {
    nonFinite,
    meanLuma: Number((lumSum / totalPixels).toFixed(2)),
    distinctColorBuckets12Bit: buckets.size,
  };
}

function analyzeHeroGeometryAndFallback(clustersPx, levelsPx, errorPx, vbTriPx) {
  const totalPixels = WIDTH * HEIGHT;
  let foregroundPixels = 0;
  let fallbackMagentaLevels = 0;
  let fallbackMagentaError = 0;
  let nearCoolLevelPixels = 0;
  let midGreenYellowLevelPixels = 0;
  let farWarmLevelPixels = 0;

  for (let i = 0; i < totalPixels * 4; i += 4) {
    const cR = clustersPx[i], cG = clustersPx[i + 1], cB = clustersPx[i + 2];
    const lR = levelsPx[i], lG = levelsPx[i + 1], lB = levelsPx[i + 2];
    const eR = errorPx[i], eG = errorPx[i + 1], eB = errorPx[i + 2];
    const vR = vbTriPx[i], vG = vbTriPx[i + 1], vB = vbTriPx[i + 2];

    const maxDiff = Math.max(
      Math.abs(cR - lR) + Math.abs(cG - lG) + Math.abs(cB - lB),
      Math.abs(vR - lR) + Math.abs(vG - lG) + Math.abs(vB - lB),
      Math.abs(cR - eR) + Math.abs(cG - eG) + Math.abs(cB - eB),
      Math.abs(vR - eR) + Math.abs(vG - eG) + Math.abs(vB - eB),
    );
    if (maxDiff <= 3) continue;
    foregroundPixels++;

    if (lR > 120 && lB > 95 && lG < 75 && lR - lG > 75 && lB - lG > 50) {
      fallbackMagentaLevels++;
    }
    if (eR > 120 && eB > 95 && eG < 75 && eR - eG > 75 && eB - eG > 50) {
      fallbackMagentaError++;
    }

    if (lB > lR + 25) nearCoolLevelPixels++;
    else if (lG >= lB && lG >= lR - 30) midGreenYellowLevelPixels++;
    else if (lR > lB + 25) farWarmLevelPixels++;
  }

  const foregroundCoveragePct = Number(((foregroundPixels / totalPixels) * 100).toFixed(2));
  return {
    totalPixels,
    foregroundPixels,
    foregroundCoveragePct,
    fallbackMagentaPixels: fallbackMagentaLevels + fallbackMagentaError,
    fallbackMagentaLevels,
    fallbackMagentaError,
    levelSpectrumPixels: {
      nearCoolBlueCyan: nearCoolLevelPixels,
      midGreenYellow: midGreenYellowLevelPixels,
      farWarmOrangeRed: farWarmLevelPixels,
    },
  };
}

function summarizeSeries(values) {
  if (values.length === 0) return { mean: 0, p50: 0, p95: 0, min: 0, max: 0 };
  const sorted = [...values].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const pick = (q) => sorted[Math.min(sorted.length - 1, Math.floor(q * (sorted.length - 1)))];
  return {
    mean: Number((sum / sorted.length).toFixed(4)),
    p50: Number(pick(0.5).toFixed(4)),
    p95: Number(pick(0.95).toFixed(4)),
    min: Number(sorted[0].toFixed(4)),
    max: Number(sorted[sorted.length - 1].toFixed(4)),
  };
}

function computeGpuTickUnionMs(passes, periodNs) {
  const intervals = [];
  for (const p of passes) {
    if (p.invertedTicks || p.endTick <= p.beginningTick) continue;
    intervals.push([p.beginningTick, p.endTick]);
  }
  if (intervals.length === 0) return { unionMs: 0, spanMs: 0 };
  intervals.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  let unionTicks = 0n;
  let curStart = intervals[0][0];
  let curEnd = intervals[0][1];
  let minTick = curStart;
  let maxTick = curEnd;
  for (let i = 1; i < intervals.length; i++) {
    const [s, e] = intervals[i];
    if (e > maxTick) maxTick = e;
    if (s <= curEnd) {
      if (e > curEnd) curEnd = e;
    } else {
      unionTicks += curEnd - curStart;
      curStart = s;
      curEnd = e;
    }
  }
  unionTicks += curEnd - curStart;
  return {
    unionMs: (Number(unionTicks) * periodNs) / 1e6,
    spanMs: (Number(maxTick - minTick) * periodNs) / 1e6,
  };
}

function buildPassLabelTable(graphInfo) {
  if (!graphInfo) return [''];
  const labels = ['', ...graphInfo.passes.map((p) => p.name)];
  for (const batch of graphInfo.rasterBatches ?? []) {
    labels[batch.first + 1] = batch.name;
  }
  return labels;
}

function classifyTimedPassBucket(label) {
  if (label === 'cluster-lod-select') return 'clusterLodSelect';
  if (
    label === 'visibility-raster' ||
    label === 'visibility-init' ||
    label.includes('visibility-raster')
  ) {
    return 'visibilityRaster';
  }
  if (
    label === 'material-bin-count' ||
    label === 'material-bin-reserve' ||
    label === 'material-bin-scatter'
  ) {
    return 'visibilityBinning';
  }
  if (label === 'shade-compact-gbuffer') return 'visibilityShade';
  if (label.startsWith('shadow')) return 'shadowRaster';
  return 'lightingAndPost';
}

// Preload 4 procedural PBR material payloads + 6 baked ClusterLodBin MeshAssets once in host RAM
console.log(
  `[capture-showcase] Loading Sanctum tier='${TIER}' (${ACTIVE_INSTANCES.length} instances) from ${GENERATED_DIR}...`,
);
const preloadedPbrByMat = {};
for (const matId of SANCTUM_MATERIAL_IDS) {
  preloadedPbrByMat[matId] = generateSanctumProceduralPbrSet(matId, SANCTUM_PBR_TEXTURE_SIZE);
}
const preloadedMeshAssets = {};
const clodHierarchyByArch = {};
let totalClodBytes = 0;
for (const archId of SANCTUM_ARCHETYPE_IDS) {
  const clodPath = resolve(GENERATED_DIR, `${archId}.clod`);
  const clodBytes = new Uint8Array(readFileSync(clodPath));
  totalClodBytes += clodBytes.byteLength;
  const hStats = readClodHierarchyStats(archId, clodBytes);
  assert.equal(
    hStats.finestTriangles,
    EXPECTED_SOURCE_TRIS[archId],
    `Archetype ${archId} finestTriangles ${hStats.finestTriangles} != expected ${EXPECTED_SOURCE_TRIS[archId]}`,
  );
  clodHierarchyByArch[archId] = { ...hStats, byteLength: clodBytes.byteLength };
  preloadedMeshAssets[archId] = createCompactMeshAssetFromClod(archId, clodBytes);
}

async function populateSanctumWorld() {
  const assets = new AssetRegistry();
  const world = new World({ assets });
  await createWorldContext(world, [renderComponentsPlugin(), scenePlugin()]);

  const materialHandles = {};
  for (const matId of SANCTUM_MATERIAL_IDS) {
    const pbr = preloadedPbrByMat[matId];
    const albedoTex = assets
      .create({
        kind: 'texture',
        format: 'rgba8unorm-srgb',
        colorSpace: 'srgb',
        data: pbr.albedo,
        shape: { viewDimension: '2d', extent: { width: pbr.size, height: pbr.size } },
        mips: { kind: 'generate' },
      })
      .unwrap();
    const normalTex = assets
      .create({
        kind: 'texture',
        format: 'rgba8unorm',
        colorSpace: 'linear',
        data: pbr.normal,
        shape: { viewDimension: '2d', extent: { width: pbr.size, height: pbr.size } },
        mips: { kind: 'generate' },
      })
      .unwrap();
    const mrTex = assets
      .create({
        kind: 'texture',
        format: 'rgba8unorm',
        colorSpace: 'linear',
        data: pbr.metallicRoughness,
        shape: { viewDimension: '2d', extent: { width: pbr.size, height: pbr.size } },
        mips: { kind: 'generate' },
      })
      .unwrap();

    materialHandles[matId] = assets
      .create(
        Materials.standard({
          baseColor: [1, 1, 1, 1],
          roughness: 1.0,
          metallic: 1.0,
          baseColorTexture: albedoTex,
          normalTexture: normalTex,
          normalScale: [1.0, 1.0],
          metallicRoughnessTexture: mrTex,
        }),
      )
      .unwrap();
  }

  const meshHandles = {};
  for (const archId of SANCTUM_ARCHETYPE_IDS) {
    meshHandles[archId] = assets.create(preloadedMeshAssets[archId]).unwrap();
  }

  world
    .spawn(
      { component: Name, data: { value: 'Canyon Atmosphere' } },
      { component: Transform, data: { pos: [0, 0, 0], quat: [0, 0, 0, 1], scale: [1, 1, 1] } },
      { component: Atmosphere, data: { backgroundOnly: false } },
    )
    .unwrap();
  world
    .spawn(
      { component: Name, data: { value: 'Canyon Skylight' } },
      { component: Transform, data: { pos: [0, 120, 0], quat: [0, 0, 0, 1], scale: [1, 1, 1] } },
      { component: Skylight, data: { intensity: SANCTUM_LIGHTING.skylightIntensity } },
    )
    .unwrap();
  world
    .spawn(
      { component: Name, data: { value: 'Golden Canyon Haze' } },
      {
        component: Fog,
        data: {
          mode: 0,
          color: [...SANCTUM_LIGHTING.fogColor],
          density: SANCTUM_LIGHTING.fogDensity,
          heightFalloff: SANCTUM_LIGHTING.fogHeightFalloff,
          maxOpacity: SANCTUM_LIGHTING.fogMaxOpacity,
        },
      },
    )
    .unwrap();
  world
    .spawn(
      { component: Name, data: { value: 'Canyon Raking Sun' } },
      {
        component: DirectionalLight,
        data: {
          direction: sunDirectionFromAngles(
            SANCTUM_LIGHTING.sunElevationDeg,
            SANCTUM_LIGHTING.sunAzimuthDeg,
          ),
          color: [...SANCTUM_LIGHTING.sunColor],
          intensity: SANCTUM_LIGHTING.sunIntensity,
          castShadow: true,
          shadowDistance: SANCTUM_LIGHTING.shadowDistance,
        },
      },
    )
    .unwrap();

  for (const inst of ACTIVE_INSTANCES) {
    const s = inst.uniformScale;
    world
      .spawn(
        { component: Name, data: { value: inst.id } },
        {
          component: Transform,
          data: { pos: [...inst.position], quat: [...inst.rotationQuat], scale: [s, s, s] },
        },
        { component: MeshFilter, data: { assetHandle: meshHandles[inst.archetypeId] } },
        { component: MeshRenderer, data: { materials: [materialHandles[inst.materialId]] } },
      )
      .unwrap();
  }

  const heroCam = getActiveCamera('grand-vista');
  const cameraEntity = world
    .spawn(
      { component: Name, data: { value: 'Sanctum Camera' } },
      {
        component: Transform,
        data: {
          pos: [...heroCam.position],
          quat: cameraQuatFromYawPitch(heroCam.yawDeg, heroCam.pitchDeg),
          scale: [1, 1, 1],
        },
      },
      {
        component: Camera,
        data: {
          ...perspective({
            fov: (heroCam.fovDeg * Math.PI) / 180,
            aspect: WIDTH / HEIGHT,
            near: heroCam.near,
            far: heroCam.far,
          }),
          tonemap: TONEMAP_ACES_FILMIC,
          exposure: SANCTUM_LIGHTING.exposure,
          bloom: BLOOM_ENABLED,
          bloomThreshold: SANCTUM_LIGHTING.bloomThreshold,
          bloomIntensity: SANCTUM_LIGHTING.bloomIntensity,
        },
      },
    )
    .unwrap();

  const setCameraPreset = (camId, dollyPhaseSec = 0) => {
    const cam = getActiveCamera(camId);
    const omega = (Math.PI * 2) / 26;
    const swayX = dollyPhaseSec === 0 ? 0 : Math.sin(dollyPhaseSec * omega) * 1.15;
    const swayY = dollyPhaseSec === 0 ? 0 : Math.sin(dollyPhaseSec * omega * 0.5) * 0.35;
    const pushZ = dollyPhaseSec === 0 ? 0 : (1 - Math.cos(dollyPhaseSec * omega)) * -1.45;
    world
      .set(cameraEntity, Transform, {
        pos: [cam.position[0] + swayX, cam.position[1] + swayY, cam.position[2] + pushZ],
        quat: cameraQuatFromYawPitch(cam.yawDeg, cam.pitchDeg),
        scale: [1, 1, 1],
      })
      .unwrap();
    world
      .set(cameraEntity, Camera, {
        fov: (cam.fovDeg * Math.PI) / 180,
        near: cam.near,
        far: cam.far,
      })
      .unwrap();
    world.update(1 / 60).unwrap();
  };

  world.update(1 / 60).unwrap();
  return { world, setCameraPreset };
}

mkdirSync(EVIDENCE_DIR, { recursive: true });
const wasmMod = await ensureReady();
let capturedAdapterInfo = null;

const origReqAdapter = globalThis.navigator.gpu.requestAdapter.bind(globalThis.navigator.gpu);
globalThis.navigator.gpu.requestAdapter = async (opts) => {
  const adapter = await origReqAdapter(opts);
  if (adapter && adapter.info) {
    capturedAdapterInfo = {
      vendor: adapter.info.vendor ?? '',
      architecture: adapter.info.architecture ?? '',
      device: adapter.info.device ?? '',
      description: adapter.info.description ?? '',
    };
  }
  return adapter;
};

const renderOptsBase = {
  width: WIDTH,
  height: HEIGHT,
  renderPath: 'deferred',
  compactGbuffer: true,
  visibilityBuffer: true,
  clusterLod: {
    enabled: true,
    targetPixelsPerEdge: SANCTUM_DEFAULT_TARGET_PIXELS_PER_EDGE,
  },
  deltaSeconds: 1 / 60,
};

// ============================================================================
// PHASE 1: Pure Unwrapped No-Readback Steady-State Cluster LOD v2 GPU Benchmark
// ============================================================================
console.log(
  `[capture-showcase] Phase 1: Running no-readback steady-state Cluster LOD v2 GPU benchmark (${WIDTH}x${HEIGHT}, ${BENCH_FRAMES} frames)...`,
);
let steadyBenchmark = null;
{
  const benchKernel = await WasmWgpuRenderKernel.createForCanvas(wasmMod, null, 'webgpu');
  const benchHost = KernelRenderHost.create(benchKernel, {
    renderPlugins: [standard3dBrowserPlugin()],
    headless: true,
    outputFormat: 'rgba8unorm',
    shadowMapSize: 2048,
  }).unwrap();
  try {
    const { world: bWorld, setCameraPreset: bSetCam } = await populateSanctumWorld();
    benchHost.setViewportOutputMode('lit');
    let bFrame = 0;

    for (let w = 0; w < WARMUP_FRAMES; w++) {
      bSetCam('grand-vista', w / 60);
      benchHost.renderWorld(bWorld, { ...renderOptsBase, elapsedSeconds: ++bFrame / 60 }).unwrap();
    }
    await benchKernel.onSubmittedWorkDone();

    // 1A: Steady-state Host+GPU wall-clock throughput (live dolly sway, max 2 frames in flight, zero readback)
    const inFlight = [];
    const cpuCutEvalSamples = [];
    const cpuPrepareSamples = [];
    const tDynamicStart = performance.now();
    for (let f = 0; f < BENCH_FRAMES; f++) {
      bSetCam('grand-vista', (WARMUP_FRAMES + f) / 60);
      benchHost.renderWorld(bWorld, { ...renderOptsBase, elapsedSeconds: ++bFrame / 60 }).unwrap();
      const d = benchHost.getClusterLodDiagnostics();
      if (d) {
        cpuCutEvalSamples.push(d.cpuCutEvalMs);
        cpuPrepareSamples.push(d.cpuPrepareMs);
      }
      const p = benchKernel.onSubmittedWorkDone();
      inFlight.push(p);
      if (inFlight.length >= 2) await inFlight.shift();
    }
    await Promise.all(inFlight);
    const dynamicElapsedMs = performance.now() - tDynamicStart;
    const meanHostGpuFrameMs = Number((dynamicElapsedMs / BENCH_FRAMES).toFixed(3));
    const steadyStateFps = Number((1000 / meanHostGpuFrameMs).toFixed(1));

    // Also measure static-camera steady-state Host+GPU throughput
    bSetCam('grand-vista', 0);
    benchHost.renderWorld(bWorld, { ...renderOptsBase, elapsedSeconds: ++bFrame / 60 }).unwrap();
    await benchKernel.onSubmittedWorkDone();
    const staticInFlight = [];
    const tStaticStart = performance.now();
    for (let f = 0; f < BENCH_FRAMES; f++) {
      benchHost.renderWorld(bWorld, { ...renderOptsBase, elapsedSeconds: ++bFrame / 60 }).unwrap();
      const p = benchKernel.onSubmittedWorkDone();
      staticInFlight.push(p);
      if (staticInFlight.length >= 2) await staticInFlight.shift();
    }
    await Promise.all(staticInFlight);
    const staticElapsedMs = performance.now() - tStaticStart;
    const staticMeanHostGpuFrameMs = Number((staticElapsedMs / BENCH_FRAMES).toFixed(3));
    const staticSteadyStateFps = Number((1000 / staticMeanHostGpuFrameMs).toFixed(1));

    // 1B: Hardware Timestamp-Query Pass Timings (no-readback steady state, 8-slot timing ring)
    const passTimingEnabled = benchKernel.enablePassTiming(256, 8);
    assert.equal(passTimingEnabled, true, 'Expected Dawn Metal hardware timestamp-query pass timing');

    // Warm 2 timed frames so label table and query ring stabilize
    for (let w = 0; w < 2; w++) {
      bSetCam('grand-vista', (WARMUP_FRAMES + BENCH_FRAMES + w) / 60);
      benchHost.renderWorld(bWorld, { ...renderOptsBase, elapsedSeconds: ++bFrame / 60 }).unwrap();
      const th = benchKernel.takeFrameTiming();
      if (th) (await th.resolve()).unwrap();
    }

    const bucketSeries = {
      clusterLodSelect: [],
      clusterLodSelectPrimary: [],
      clusterLodSelectShadow: [],
      visibilityRaster: [],
      visibilityBinning: [],
      visibilityShade: [],
      shadowRaster: [],
      lightingAndPost: [],
      wholeFrameGpuUnion: [],
      wholeFrameGpuSpan: [],
      passSumGpu: [],
    };
    const perPassAccum = new Map();
    let timestampPeriodNs = benchKernel.timestampPeriodNanoseconds() ?? 1;
    let timedFramesCollected = 0;

    const pendingTimingQueue = [];
    const drainOneTiming = async () => {
      const item = pendingTimingQueue.shift();
      if (!item) return;
      const res = (await item.handle.resolve()).unwrap();
      timestampPeriodNs = res.timestampPeriodNanoseconds;
      const bucketSamples = {
        clusterLodSelect: [],
        clusterLodSelectPrimary: [],
        clusterLodSelectShadow: [],
        visibilityRaster: [],
        visibilityBinning: [],
        visibilityShade: [],
        shadowRaster: [],
        lightingAndPost: [],
      };
      let passSumGpu = 0;
      let selectOccurrence = 0;
      for (const sample of res.passes) {
        const ms = sample.durationNanoseconds / 1e6;
        const label = item.labels[sample.labelId] || `${sample.passKind}#${sample.labelId}`;
        const bucket = classifyTimedPassBucket(label);
        bucketSamples[bucket].push(sample);
        passSumGpu += ms;
        if (label === 'cluster-lod-select') {
          if (selectOccurrence === 0) bucketSamples.clusterLodSelectPrimary.push(sample);
          else bucketSamples.clusterLodSelectShadow.push(sample);
          selectOccurrence++;
        }
        const key = `${label} (${sample.passKind})`;
        const prev = perPassAccum.get(key) ?? { totalMs: 0, count: 0 };
        prev.totalMs += ms;
        prev.count += 1;
        perPassAccum.set(key, prev);
      }
      const pNs = res.timestampPeriodNanoseconds;
      const { unionMs, spanMs } = computeGpuTickUnionMs(res.passes, pNs);
      bucketSeries.clusterLodSelect.push(computeGpuTickUnionMs(bucketSamples.clusterLodSelect, pNs).unionMs);
      bucketSeries.clusterLodSelectPrimary.push(computeGpuTickUnionMs(bucketSamples.clusterLodSelectPrimary, pNs).unionMs);
      bucketSeries.clusterLodSelectShadow.push(computeGpuTickUnionMs(bucketSamples.clusterLodSelectShadow, pNs).unionMs);
      bucketSeries.visibilityRaster.push(computeGpuTickUnionMs(bucketSamples.visibilityRaster, pNs).unionMs);
      bucketSeries.visibilityBinning.push(computeGpuTickUnionMs(bucketSamples.visibilityBinning, pNs).unionMs);
      bucketSeries.visibilityShade.push(computeGpuTickUnionMs(bucketSamples.visibilityShade, pNs).unionMs);
      bucketSeries.shadowRaster.push(computeGpuTickUnionMs(bucketSamples.shadowRaster, pNs).unionMs);
      bucketSeries.lightingAndPost.push(computeGpuTickUnionMs(bucketSamples.lightingAndPost, pNs).unionMs);
      bucketSeries.wholeFrameGpuUnion.push(unionMs);
      bucketSeries.wholeFrameGpuSpan.push(spanMs);
      bucketSeries.passSumGpu.push(passSumGpu);
      timedFramesCollected++;
    };

    for (let f = 0; f < TIMING_FRAMES; f++) {
      bSetCam('grand-vista', (WARMUP_FRAMES + BENCH_FRAMES + 2 + f) / 60);
      benchHost.renderWorld(bWorld, { ...renderOptsBase, elapsedSeconds: ++bFrame / 60 }).unwrap();
      const labels = buildPassLabelTable(benchHost.inspectGraph());
      const th = benchKernel.takeFrameTiming();
      assert.ok(th, 'Expected KernelFrameTimingHandle on timed steady-state frame');
      pendingTimingQueue.push({ handle: th, labels });
      if (pendingTimingQueue.length >= 3) await drainOneTiming();
    }
    while (pendingTimingQueue.length > 0) await drainOneTiming();

    const perPassMeanGpuMs = {};
    for (const [key, val] of perPassAccum.entries()) {
      perPassMeanGpuMs[key] = Number((val.totalMs / Math.max(1, timedFramesCollected)).toFixed(4));
    }

    const steadyDiag = benchHost.getClusterLodDiagnostics();
    steadyBenchmark = {
      warmupFrames: WARMUP_FRAMES,
      throughputFrames: BENCH_FRAMES,
      timedFrames: timedFramesCollected,
      timestampPeriodNanoseconds: timestampPeriodNs,
      hostGpuFrameIntervalMs: meanHostGpuFrameMs,
      steadyStateFps,
      staticCameraHostGpuFrameIntervalMs: staticMeanHostGpuFrameMs,
      staticCameraSteadyStateFps: staticSteadyStateFps,
      cpuCutEvalMs: summarizeSeries(cpuCutEvalSamples),
      cpuPrepareMs: summarizeSeries(cpuPrepareSamples),
      gpuPassTimingsMs: {
        clusterLodSelect: summarizeSeries(bucketSeries.clusterLodSelect),
        clusterLodSelectPrimary: summarizeSeries(bucketSeries.clusterLodSelectPrimary),
        clusterLodSelectShadow: summarizeSeries(bucketSeries.clusterLodSelectShadow),
        visibilityRaster: summarizeSeries(bucketSeries.visibilityRaster),
        visibilityBinning: summarizeSeries(bucketSeries.visibilityBinning),
        visibilityShade: summarizeSeries(bucketSeries.visibilityShade),
        shadowRaster: summarizeSeries(bucketSeries.shadowRaster),
        lightingAndPost: summarizeSeries(bucketSeries.lightingAndPost),
        wholeFrameGpuUnion: summarizeSeries(bucketSeries.wholeFrameGpuUnion),
        wholeFrameGpuSpan: summarizeSeries(bucketSeries.wholeFrameGpuSpan),
        passSumGpu: summarizeSeries(bucketSeries.passSumGpu),
      },
      perPassMeanGpuMs,
      activeDynamicBufferMiB: Number(
        ((steadyDiag?.activeDynamicBufferBytes ?? 0) / (1024 * 1024)).toFixed(2),
      ),
      peakDynamicBufferMiB: Number(
        ((steadyDiag?.peakDynamicBufferBytes ?? 0) / (1024 * 1024)).toFixed(2),
      ),
    };
  } finally {
    benchHost.dispose();
    benchKernel.dispose();
  }
}

// ============================================================================
// PHASE 2: RHI Debug v7 .rhitape & 1920x1080 Telemetry-Annotated Captures
// ============================================================================
console.log(
  `[capture-showcase] Phase 2: Capturing RHI Debug v7 tape + 1920x1080 telemetry-annotated PNGs into ${EVIDENCE_DIR}...`,
);

const { standard3dBrowserPlugin } = await import(
  new URL('../../../../packages/render-kernel/dist/plugins/standard-3d-browser.mjs', import.meta.url).href
);
const rhiRec = kernelDeviceRecorder();
const kernel = await WasmWgpuRenderKernel.createForCanvas(wasmMod, null, 'webgpu', {
  gpuDeviceObserver: rhiRec.observer,
});
const host = KernelRenderHost.create(kernel, {
  renderPlugins: [standard3dBrowserPlugin()],
  headless: true,
  outputFormat: 'rgba8unorm',
  shadowMapSize: 2048,
}).unwrap();

try {
  const { world, setCameraPreset } = await populateSanctumWorld();
  let ticket = 0;
  let frameIndex = 0;

  host.setViewportOutputMode('lit');
  for (let w = 0; w < 2; w++) {
    setCameraPreset('grand-vista', 0);
    host.renderWorld(world, { ...renderOptsBase, elapsedSeconds: ++frameIndex / 60 }).unwrap();
    (await rhiRec.recorder.frameBoundary()).unwrap();
  }

  // Capture RHI Debug v7 .rhitape on Hero Lit Frame
  const rhiCapturePromise = rhiRec.recorder.captureFrame();
  (await rhiRec.recorder.frameBoundary()).unwrap();
  host.renderWorld(world, { ...renderOptsBase, elapsedSeconds: ++frameIndex / 60 }).unwrap();
  (await rhiRec.recorder.frameBoundary()).unwrap();
  const encodedTape = (await rhiCapturePromise).unwrap();
  const rhitapePath = join(EVIDENCE_DIR, 'sanctum-hero-lit.rhitape');
  writeFileSync(rhitapePath, encodedTape.bytes);
  const decodedTape = decodeTape(encodedTape.bytes).unwrap();
  const frameModel = buildFrameModel(decodedTape);
  const frameSummary = summarizeFrame(frameModel);
  const passSummaries = summarizePasses(frameModel);

  // Extract exact RHI compute dispatches & indirect draws
  let clusterLodSelectDispatches = 0;
  let primaryClusterLodSelectDispatches = 0;
  let shadowClusterLodSelectDispatches = 0;
  let totalFrameComputeDispatches = 0;
  let visibilityIndirectDraws = 0;
  let selectPassSeen = 0;
  for (const ps of passSummaries) {
    const dispatches =
      (ps.workCounts.dispatchWorkgroups ?? 0) + (ps.workCounts.dispatchWorkgroupsIndirect ?? 0);
    totalFrameComputeDispatches += dispatches;
    if (ps.label === 'cluster-lod-select') {
      clusterLodSelectDispatches += dispatches;
      if (selectPassSeen === 0) primaryClusterLodSelectDispatches += dispatches;
      else shadowClusterLodSelectDispatches += dispatches;
      selectPassSeen++;
    }
    if (ps.label === 'visibility-raster' || (ps.label && ps.label.includes('visibility-raster'))) {
      visibilityIndirectDraws +=
        (ps.workCounts.drawIndexedIndirect ?? 0) + (ps.workCounts.drawIndirect ?? 0);
    }
  }

  const heroClodDiag = host.getClusterLodDiagnostics();
  const heroVbDiag = host.getVisibilityBufferDiagnostics();
  assert.ok(heroClodDiag?.active, 'Cluster LOD v2 must be active on hero view');
  assert.ok(heroVbDiag?.active, 'Visibility Buffer must be active on hero view');
  const heroPrimaryView = heroClodDiag.views.find((v) => !v.isShadow) ?? heroClodDiag.views[0];
  const heroShadowView = heroClodDiag.views.find((v) => v.isShadow);
  assert.equal(heroPrimaryView.overflowFallbacks, 0, 'Primary hero view must have 0 overflow fallbacks');
  assert.equal(heroPrimaryView.rejectedInstances, 0, 'Primary hero view must have 0 rejected instances');

  const staticStats = computeActiveStats(EXPECTED_SOURCE_TRIS);
  const totalVirtualTris = staticStats.totalVirtualTriangles;
  const submittedTris = heroPrimaryView.submittedTriangles;
  const reductionPct = Number(((1 - submittedTris / totalVirtualTris) * 100).toFixed(2));
  const maxAssetLevel = Math.max(
    ...Object.values(clodHierarchyByArch).map((s) => s.levelCount - 1),
  );
  const activeHist = heroPrimaryView.activeLevelHistogram.slice(0, maxAssetLevel + 1);
  const nonZeroLevels = activeHist
    .map((n, idx) => (n > 0 ? idx : -1))
    .filter((idx) => idx >= 0);
  const minActiveLevel = nonZeroLevels.length > 0 ? nonZeroLevels[0] : 0;
  const maxActiveLevel = nonZeroLevels.length > 0 ? nonZeroLevels[nonZeroLevels.length - 1] : maxAssetLevel;
  const levelRangeStr = `L0..L${maxAssetLevel} (ACTIVE L${minActiveLevel}..L${maxActiveLevel})`;

  // V1 unbatched/un-tiered baseline numbers on the exact same scene & admitted views
  const avgLevelsPlus3 =
    Math.round(
      Object.values(clodHierarchyByArch).reduce((a, s) => a + s.levelCount, 0) /
        SANCTUM_ARCHETYPE_IDS.length,
    ) + 3;
  const shadowComputedInstances = heroShadowView?.admittedInstances ?? 0;
  const v1PrimaryDispatchesEstimate = heroPrimaryView.admittedInstances * avgLevelsPlus3;
  const v1TotalSelectDispatchesEstimate =
    (heroPrimaryView.admittedInstances + shadowComputedInstances) * avgLevelsPlus3;
  // In V1, every admitted instance slot allocated full maxAssetIndices * 4B output IB + 16B/tri debug buffer
  let v1UnTieredPrimaryBytes = 0;
  for (const inst of ACTIVE_INSTANCES) {
    const archTris = EXPECTED_SOURCE_TRIS[inst.archetypeId];
    const alignedIndices = Math.ceil((archTris * 3) / 64) * 64;
    const perInstBytes = alignedIndices * 4 + (alignedIndices / 3) * 16 + 128 * 4 + 56;
    v1UnTieredPrimaryBytes += perInstBytes;
  }
  const v1UnTieredTotalMiB = Number(
    (
      (v1UnTieredPrimaryBytes * (heroShadowView?.active ? 1.5 : 1.0)) /
      (1024 * 1024)
    ).toFixed(2),
  );

  const rawVendor = (capturedAdapterInfo?.vendor || 'apple').toUpperCase();
  const rawArch = (capturedAdapterInfo?.architecture || 'metal-3').toUpperCase();
  const gpuAdapterShort = `${rawVendor} ${rawArch}`.trim();
  const gpt = steadyBenchmark.gpuPassTimingsMs;
  const buildBannerLines = (modeBadge) => [
    {
      text: `ANCIENT CANYON SANCTUM (${IS_100M ? '100M V2 FLAGSHIP' : '6.59M V2'})  |  ${modeBadge}  |  ${WIDTH}X${HEIGHT} ${gpuAdapterShort}`,
      rgb: [255, 214, 138],
    },
    {
      text: `VIRTUAL: ${(totalVirtualTris / 1e6).toFixed(2)}M TRIS (${staticStats.instanceCount} INST) -> DRAWN: ${(submittedTris / 1e6).toFixed(2)}M (-${reductionPct}%)  |  CLUSTERS: ${heroPrimaryView.selectedClusters.toLocaleString('en-US')}/${heroPrimaryView.candidateClusters.toLocaleString('en-US')} [L0..L${maxAssetLevel}]  |  FALLBACK: 0`,
      rgb: [252, 243, 224],
    },
    {
      text: `V2 GPU UNION: ${gpt.wholeFrameGpuUnion.mean.toFixed(2)} MS (SELECT ${gpt.clusterLodSelect.mean.toFixed(2)} / VB RASTER ${gpt.visibilityRaster.mean.toFixed(2)} / BIN ${gpt.visibilityBinning.mean.toFixed(2)} / SHADE ${gpt.visibilityShade.mean.toFixed(2)})  |  ${steadyBenchmark.steadyStateFps.toFixed(1)} FPS  |  DISPATCH: ${clusterLodSelectDispatches}/${totalFrameComputeDispatches}  |  DYN BUF: ${steadyBenchmark.activeDynamicBufferMiB.toFixed(1)} MIB`,
      rgb: [167, 243, 208],
    },
  ];

  // Mode catalog for 1920x1080 captures
  const HERO_CAPTURES = IS_100M
    ? [
        { mode: 'lit', file: '01-lit-beauty.png', rawFile: '01-lit-beauty-raw.png', badge: '01 : LIT BEAUTY (COMPACT DEFERRED + VB)' },
        { mode: 'cluster-lod-overview', file: '02-cluster-overview.png', badge: '02 : CLUSTER LOD 2X2 OVERVIEW' },
        { mode: 'cluster-lod-clusters', file: '03-cluster-id.png', badge: '03 : CLUSTER LOD : CLUSTER ID' },
        { mode: 'cluster-lod-levels', file: '04-lod-level.png', badge: `04 : CLUSTER LOD : DAG LEVEL (L0..L${maxAssetLevel})` },
        { mode: 'cluster-lod-groups', file: '05-cluster-group.png', badge: '05 : CLUSTER LOD : REPLACEMENT GROUP' },
        { mode: 'cluster-lod-error', file: '06-projected-error.png', badge: '06 : CLUSTER LOD : PROJECTED SCREEN ERROR' },
        { mode: 'visibility-material-bins', file: '07-visibility-material-bin.png', badge: '07 : VISIBILITY BUFFER : MATERIAL BINS' },
        { mode: 'visibility-triangles', file: '08-visibility-triangles.png', badge: '08 : VISIBILITY BUFFER : PRIMITIVE TRIANGLES' },
        { mode: 'visibility-overview', file: '09-visibility-coverage.png', badge: '09 : VISIBILITY BUFFER : 2X2 COVERAGE & DEPTH' },
      ]
    : [
        { mode: 'lit', file: 'sanctum-lit-1080p.png', badge: '1 : LIT PBR (DEFERRED + VB)' },
        { mode: 'cluster-lod-clusters', file: 'sanctum-clusters-1080p.png', badge: '2 : CLUSTER LOD : CLUSTERS' },
        { mode: 'cluster-lod-groups', file: 'sanctum-groups-1080p.png', badge: '3 : CLUSTER LOD : GROUPS' },
        { mode: 'cluster-lod-levels', file: 'sanctum-levels-1080p.png', badge: `4 : CLUSTER LOD : LEVELS (L0..L${maxAssetLevel})` },
        { mode: 'cluster-lod-error', file: 'sanctum-error-1080p.png', badge: '5 : CLUSTER LOD : SCREEN ERROR' },
        { mode: 'cluster-lod-overview', file: 'sanctum-cluster-overview-1080p.png', badge: '6 : CLUSTER LOD : 2X2 OVERVIEW' },
        { mode: 'visibility-triangles', file: 'sanctum-vb-triangles-1080p.png', badge: '7 : VISIBILITY BUFFER : TRIANGLES' },
        { mode: 'visibility-material-bins', file: 'sanctum-vb-material-bins-1080p.png', badge: '8 : VISIBILITY BUFFER : MATERIAL BINS' },
        { mode: 'visibility-overview', file: 'sanctum-vb-overview-1080p.png', badge: '9 : VISIBILITY BUFFER : 2X2 OVERVIEW' },
      ];

  const heroRawPixelsByMode = new Map();
  const captureRecords = [];

  async function captureModePng(cameraId, mode, fileName, badge, rawFileName) {
    setCameraPreset(cameraId, 0);
    const modeInsp = host.setViewportOutputMode(mode);
    assert.equal(modeInsp.effectiveMode, mode, `ViewportOutputMode ${mode} must activate`);
    const t0 = performance.now();
    host
      .renderWorld(world, {
        ...renderOptsBase,
        elapsedSeconds: ++frameIndex / 60,
        readbackTicketId: ++ticket,
      })
      .unwrap();
    const img = (await host.readbackTicket(ticket)).unwrap();
    const renderReadbackMs = Number((performance.now() - t0).toFixed(2));
    (await rhiRec.recorder.frameBoundary()).unwrap();

    // Verify raw unannotated pixels first so telemetry text never pollutes pixel checks
    const basics = analyzeImageBasics(img.pixels);
    assert.equal(basics.nonFinite, 0, `${fileName} has non-finite pixels`);

    if (rawFileName) {
      writeFileSync(join(EVIDENCE_DIR, rawFileName), encodePng(WIDTH, HEIGHT, img.pixels));
    }

    const finalPixels = IS_100M
      ? annotateFrameWithTelemetry1080p(img.pixels, buildBannerLines(badge))
      : img.pixels;
    const outPath = join(EVIDENCE_DIR, fileName);
    const pngBytes = encodePng(WIDTH, HEIGHT, finalPixels);
    writeFileSync(outPath, pngBytes);

    const clodDiag = host.getClusterLodDiagnostics();
    const primary = clodDiag?.views.find((v) => !v.isShadow) ?? clodDiag?.views[0];
    const rec = {
      cameraId,
      mode,
      file: fileName,
      path: outPath,
      pngBytes: pngBytes.byteLength,
      renderReadbackMs,
      ...basics,
      submittedTriangles: primary?.submittedTriangles ?? 0,
      selectedClusters: primary?.selectedClusters ?? 0,
      overflowFallbacks: primary?.overflowFallbacks ?? 0,
    };
    captureRecords.push(rec);
    console.log(
      `  + ${fileName.padEnd(44)} | luma=${String(basics.meanLuma).padStart(6)} | ` +
        `buckets=${String(basics.distinctColorBuckets12Bit).padStart(4)} | ${(pngBytes.byteLength / 1024).toFixed(0).padStart(5)} KiB`,
    );
    return img.pixels;
  }

  for (const spec of HERO_CAPTURES) {
    const rawPx = await captureModePng('grand-vista', spec.mode, spec.file, spec.badge, spec.rawFile);
    heroRawPixelsByMode.set(spec.mode, rawPx);
  }

  // Verify geometric foreground coverage & zero fallback magenta on unannotated raw hero pixels
  const heroGeo = analyzeHeroGeometryAndFallback(
    heroRawPixelsByMode.get('cluster-lod-clusters'),
    heroRawPixelsByMode.get('cluster-lod-levels'),
    heroRawPixelsByMode.get('cluster-lod-error'),
    heroRawPixelsByMode.get('visibility-triangles'),
  );
  assert.equal(
    heroGeo.fallbackMagentaPixels,
    0,
    `Expected 0 fallback magenta pixels, got ${heroGeo.fallbackMagentaPixels}`,
  );
  assert.ok(
    heroGeo.foregroundCoveragePct >= 85,
    `Expected hero geometric foreground coverage >= 85%, got ${heroGeo.foregroundCoveragePct}%`,
  );

  // Compose flagship contact sheet poster
  let posterFile;
  let posterPath;
  let posterPng;
  if (IS_100M) {
    const contactHeader = [
      {
        text: `ANCIENT CANYON SANCTUM — 114.71M VIRTUAL TRIANGLES ON CLUSTER LOD V2 + VISIBILITY BUFFER (${WIDTH}X${HEIGHT} ${gpuAdapterShort})`,
        rgb: [255, 214, 138],
      },
      {
        text: `SCENE: 636 INSTANCES (136 GUARDIAN STATUES, 6 WATERTIGHT ARCHETYPES, 107.3 MIB CLOD)  |  DRAWN: ${(submittedTris / 1e6).toFixed(2)}M TRIS (-${reductionPct}%)  |  COVERAGE: ${heroGeo.foregroundCoveragePct}%  |  FALLBACK MAGENTA: 0 PX`,
        rgb: [252, 243, 224],
      },
      {
        text: `NO-READBACK STEADY STATE: ${steadyBenchmark.hostGpuFrameIntervalMs.toFixed(2)} MS/FRAME (${steadyBenchmark.steadyStateFps.toFixed(1)} FPS)  |  GPU UNION: ${gpt.wholeFrameGpuUnion.mean.toFixed(2)} MS  |  CLOD V2 DISPATCHES: ${clusterLodSelectDispatches} (VS ~${v1TotalSelectDispatchesEstimate} IN V1)  |  DYNAMIC BUF: ${steadyBenchmark.activeDynamicBufferMiB.toFixed(1)} MIB`,
        rgb: [167, 243, 208],
      },
      {
        text: `PRIMARY BATCHES: ${heroPrimaryView.batchCount} (TIERS S:${heroPrimaryView.tierInstanceCounts[0]} M:${heroPrimaryView.tierInstanceCounts[1]} L:${heroPrimaryView.tierInstanceCounts[2]} F:${heroPrimaryView.tierInstanceCounts[3]})  |  CPU CUT EVAL: ${steadyBenchmark.cpuCutEvalMs.mean.toFixed(2)} MS  |  CPU PREPARE: ${steadyBenchmark.cpuPrepareMs.mean.toFixed(2)} MS  |  VB SHADING BINS: ${heroVbDiag.finalBinCount}`,
        rgb: [196, 215, 238],
      },
    ];
    const contactPanels = [
      { label: '01. LIT BEAUTY (PBR + VB)', pixels: heroRawPixelsByMode.get('lit') },
      { label: '03. CLUSTER ID', pixels: heroRawPixelsByMode.get('cluster-lod-clusters') },
      { label: `04. LOD LEVEL (L0..L${maxAssetLevel})`, pixels: heroRawPixelsByMode.get('cluster-lod-levels') },
      { label: '05. CLUSTER GROUP', pixels: heroRawPixelsByMode.get('cluster-lod-groups') },
      { label: '07. VB MATERIAL BINS', pixels: heroRawPixelsByMode.get('visibility-material-bins') },
      { label: '09. VB 2X2 COVERAGE', pixels: heroRawPixelsByMode.get('visibility-overview') },
    ];
    const contactPixels = composeContactSheet2x3(contactPanels, contactHeader, {
      levelRangeLabel: `L0..L${maxAssetLevel}`,
      selectedClusters: heroPrimaryView.selectedClusters.toLocaleString('en-US'),
      histogram: activeHist,
      passBars: [
        { name: 'FRAME GPU UNION', ms: gpt.wholeFrameGpuUnion.mean, rgb: [245, 186, 98] },
        { name: 'VISIBILITY-RASTER', ms: gpt.visibilityRaster.mean, rgb: [6, 182, 212] },
        { name: 'LIGHTING+POST UNION', ms: gpt.lightingAndPost.mean, rgb: [244, 114, 182] },
        { name: 'CLUSTER-LOD-SELECT', ms: gpt.clusterLodSelect.mean, rgb: [59, 130, 246] },
        { name: 'VISIBILITY-BINNING', ms: gpt.visibilityBinning.mean, rgb: [16, 185, 129] },
        { name: 'VISIBILITY-SHADE', ms: gpt.visibilityShade.mean, rgb: [245, 158, 11] },
      ],
      v2SummaryLine: `WHOLE-FRAME GPU UNION: ${gpt.wholeFrameGpuUnion.mean.toFixed(3)} MS (P50 ${gpt.wholeFrameGpuUnion.p50.toFixed(3)} / P95 ${gpt.wholeFrameGpuUnion.p95.toFixed(3)} MS)  |  DYN MEM SAVED VS V1: -${Number(((1 - steadyBenchmark.activeDynamicBufferMiB / v1UnTieredTotalMiB) * 100).toFixed(1))}%`,
    });
    posterFile = '00-contact-sheet-2x3.png';
    posterPath = join(EVIDENCE_DIR, posterFile);
    posterPng = encodePng(WIDTH, HEIGHT, contactPixels);
    writeFileSync(posterPath, posterPng);
    console.log(
      `  + ${posterFile.padEnd(44)} | 2x3 telemetry contact sheet | ${(posterPng.byteLength / 1024).toFixed(0).padStart(5)} KiB`,
    );
  } else {
    const quadPixels = composeFlagshipQuad1080p(
      heroRawPixelsByMode.get('lit'),
      heroRawPixelsByMode.get('cluster-lod-clusters'),
      heroRawPixelsByMode.get('visibility-material-bins'),
      heroRawPixelsByMode.get('cluster-lod-levels'),
      maxAssetLevel,
    );
    posterFile = 'sanctum-flagship-quad-1080p.png';
    posterPath = join(EVIDENCE_DIR, posterFile);
    posterPng = encodePng(WIDTH, HEIGHT, quadPixels);
    writeFileSync(posterPath, posterPng);
    console.log(
      `  + ${posterFile.padEnd(44)} | 2x2 flagship poster | ${(posterPng.byteLength / 1024).toFixed(0).padStart(5)} KiB`,
    );
  }

  // Capture additional camera views
  const EXTRA_CAPTURES = IS_100M
    ? [
        { cameraId: 'colonnade-sweep', mode: 'lit', file: '10-colonnade-sweep-lit.png', badge: 'COLONNADE SWEEP : LIT BEAUTY' },
        { cameraId: 'colonnade-sweep', mode: 'cluster-lod-clusters', file: '11-colonnade-sweep-cluster-id.png', badge: 'COLONNADE SWEEP : CLUSTER ID' },
        { cameraId: 'monolith-closeup', mode: 'lit', file: '12-monolith-closeup-lit.png', badge: 'GUARDIAN STATUE CLOSE-UP : LIT BEAUTY' },
        { cameraId: 'monolith-closeup', mode: 'cluster-lod-clusters', file: '13-monolith-closeup-cluster-id.png', badge: 'GUARDIAN STATUE CLOSE-UP : CLUSTER ID' },
      ]
    : [
        { cameraId: 'colonnade-sweep', mode: 'cluster-lod-clusters', file: 'sanctum-colonnade-sweep-clusters-1080p.png', badge: 'COLONNADE SWEEP : CLUSTERS' },
        { cameraId: 'colonnade-sweep', mode: 'visibility-triangles', file: 'sanctum-colonnade-sweep-vb-triangles-1080p.png', badge: 'COLONNADE SWEEP : VB TRIANGLES' },
        { cameraId: 'monolith-closeup', mode: 'cluster-lod-clusters', file: 'sanctum-monolith-closeup-clusters-1080p.png', badge: 'MONOLITH CLOSEUP : CLUSTERS' },
        { cameraId: 'monolith-closeup', mode: 'visibility-triangles', file: 'sanctum-monolith-closeup-vb-triangles-1080p.png', badge: 'MONOLITH CLOSEUP : VB TRIANGLES' },
      ];

  const cameraCutSummaries = {};
  for (const extra of EXTRA_CAPTURES) {
    await captureModePng(extra.cameraId, extra.mode, extra.file, extra.badge);
    const diag = host.getClusterLodDiagnostics();
    const pv = diag?.views.find((v) => !v.isShadow) ?? diag?.views[0];
    cameraCutSummaries[extra.cameraId] = {
      admittedInstances: pv?.admittedInstances ?? 0,
      batchCount: pv?.batchCount ?? 0,
      tierInstanceCounts: pv?.tierInstanceCounts ?? [0, 0, 0, 0],
      selectedClusters: pv?.selectedClusters ?? 0,
      submittedTriangles: pv?.submittedTriangles ?? 0,
      overflowFallbacks: pv?.overflowFallbacks ?? 0,
      activeLevelHistogram: pv?.activeLevelHistogram ?? [],
    };
  }

  const metrics = {
    showcase: 'cluster-lod-sanctum',
    tier: TIER,
    clusterLodVersion: 2,
    resolution: { width: WIDTH, height: HEIGHT },
    adapter: capturedAdapterInfo,
    pipeline: {
      renderPath: 'deferred',
      compactGbuffer: true,
      visibilityBufferActive: heroVbDiag.active,
      visibilityRasterMode: heroVbDiag.rasterMode,
      visibilityFinalBins: heroVbDiag.finalBinCount,
      visibilityDrawRows: heroVbDiag.drawRowCount,
      visibilityIndirectDraws,
      clusterLodActive: heroClodDiag.active,
      targetPixelsPerEdge: SANCTUM_DEFAULT_TARGET_PIXELS_PER_EDGE,
    },
    scene: {
      archetypeCount: SANCTUM_ARCHETYPE_IDS.length,
      materialCount: SANCTUM_MATERIAL_IDS.length,
      totalClodDiskMiB: Number((totalClodBytes / (1024 * 1024)).toFixed(2)),
      archetypes: clodHierarchyByArch,
      instanceCount: staticStats.instanceCount,
      archetypeInstanceCounts: staticStats.archetypeCounts,
      admittedInstances: heroPrimaryView.admittedInstances,
      rejectedInstances: heroPrimaryView.rejectedInstances,
      totalVirtualTriangles: totalVirtualTris,
      submittedTriangles: submittedTris,
      reductionPct,
      candidateClusters: heroPrimaryView.candidateClusters,
      selectedClusters: heroPrimaryView.selectedClusters,
      primaryViewOverflowFallbacks: heroPrimaryView.overflowFallbacks,
      maxAssetLodLevel: maxAssetLevel,
      activeLevelRange: levelRangeStr,
      activeLevelHistogram: activeHist,
    },
    clusterLodV2BatchingAndMemory: {
      primaryBatchCount: heroPrimaryView.batchCount,
      totalBatchCount: heroClodDiag.batchCount,
      primaryTierInstanceCounts: {
        small8kTris: heroPrimaryView.tierInstanceCounts[0],
        medium32kTris: heroPrimaryView.tierInstanceCounts[1],
        large128kTris: heroPrimaryView.tierInstanceCounts[2],
        fullAssetMax: heroPrimaryView.tierInstanceCounts[3],
      },
      totalTierInstanceCounts: heroClodDiag.tierInstanceCounts,
      activeDynamicBufferBytes: heroClodDiag.activeDynamicBufferBytes,
      activeDynamicBufferMiB: steadyBenchmark.activeDynamicBufferMiB,
      peakDynamicBufferBytes: heroClodDiag.peakDynamicBufferBytes,
      peakDynamicBufferMiB: steadyBenchmark.peakDynamicBufferMiB,
      primarySelectComputeDispatches: primaryClusterLodSelectDispatches,
      shadowSelectComputeDispatches: shadowClusterLodSelectDispatches,
      totalSelectComputeDispatches: clusterLodSelectDispatches,
      totalFrameComputeDispatches,
      v1BaselineComparison: {
        v1PrimarySelectDispatchesEstimate: v1PrimaryDispatchesEstimate,
        v1TotalSelectDispatchesEstimate,
        selectDispatchReductionFactor: Number(
          (v1TotalSelectDispatchesEstimate / Math.max(1, clusterLodSelectDispatches)).toFixed(1),
        ),
        v1UnTieredDynamicBufferMiBEstimate: v1UnTieredTotalMiB,
        dynamicBufferReductionPct: Number(
          ((1 - steadyBenchmark.activeDynamicBufferMiB / v1UnTieredTotalMiB) * 100).toFixed(2),
        ),
      },
    },
    steadyStateNoReadbackBenchmark: steadyBenchmark,
    heroImageVerification: heroGeo,
    extraCameraCuts: cameraCutSummaries,
    rhiDebugCapture: {
      tapePath: rhitapePath,
      tapeBytes: encodedTape.bytes.byteLength,
      passCount: passSummaries.length,
      passWorkSummary: passSummaries.map((p) => ({
        label: p.label || p.kind,
        kind: p.kind,
        workCounts: p.workCounts,
      })),
      resourceCounts: frameSummary.resources,
    },
    captures: [
      {
        cameraId: 'grand-vista',
        mode: IS_100M ? 'contact-sheet-2x3' : 'flagship-quad-2x2',
        file: posterFile,
        path: posterPath,
        pngBytes: posterPng.byteLength,
      },
      ...captureRecords,
    ],
  };

  const primaryMetricsFile = IS_100M ? 'sanctum-100m-v2-metrics.json' : 'sanctum-metrics.json';
  const metricsPath = join(EVIDENCE_DIR, primaryMetricsFile);
  writeFileSync(metricsPath, `${JSON.stringify(metrics, null, 2)}\n`, 'utf8');
  if (IS_100M) {
    writeFileSync(join(EVIDENCE_DIR, 'sanctum-metrics.json'), `${JSON.stringify(metrics, null, 2)}\n`, 'utf8');
  }

  console.log(`\n[capture-showcase] Cluster LOD v2 Verification Summary (tier='${TIER}'):`);
  console.log(`  Adapter             : ${capturedAdapterInfo?.description || capturedAdapterInfo?.device || capturedAdapterInfo?.architecture}`);
  console.log(`  Virtual Triangles   : ${totalVirtualTris.toLocaleString('en-US')} (${staticStats.instanceCount} instances)`);
  console.log(`  Submitted Triangles : ${submittedTris.toLocaleString('en-US')} (-${reductionPct}% DAG reduction)`);
  console.log(`  Selected Clusters   : ${heroPrimaryView.selectedClusters.toLocaleString('en-US')} / ${heroPrimaryView.candidateClusters.toLocaleString('en-US')}`);
  console.log(`  DAG Histogram       : ${activeHist.map((n, i) => `L${i}:${n}`).join(' ')}`);
  console.log(`  V2 Batches & Tiers  : ${heroPrimaryView.batchCount} primary / ${heroClodDiag.batchCount} total (S:${heroPrimaryView.tierInstanceCounts[0]} M:${heroPrimaryView.tierInstanceCounts[1]} L:${heroPrimaryView.tierInstanceCounts[2]} F:${heroPrimaryView.tierInstanceCounts[3]})`);
  console.log(`  Dynamic GPU Buffer  : ${steadyBenchmark.activeDynamicBufferMiB.toFixed(2)} MiB active / ${steadyBenchmark.peakDynamicBufferMiB.toFixed(2)} MiB peak (vs ~${v1UnTieredTotalMiB} MiB un-tiered V1)`);
  console.log(`  Compute Dispatches  : ${clusterLodSelectDispatches} select (${primaryClusterLodSelectDispatches} primary + ${shadowClusterLodSelectDispatches} shadow), ${totalFrameComputeDispatches} frame total (vs ~${v1TotalSelectDispatchesEstimate} select in V1)`);
  console.log(`  Host+GPU Steady FPS : ${steadyBenchmark.hostGpuFrameIntervalMs} ms/frame (${steadyBenchmark.steadyStateFps} FPS dolly | ${steadyBenchmark.staticCameraHostGpuFrameIntervalMs} ms / ${steadyBenchmark.staticCameraSteadyStateFps} FPS static)`);
  console.log(`  GPU Pass Timings    : Whole-Frame Union = ${gpt.wholeFrameGpuUnion.mean.toFixed(3)} ms (p50 ${gpt.wholeFrameGpuUnion.p50.toFixed(3)} / p95 ${gpt.wholeFrameGpuUnion.p95.toFixed(3)} ms)`);
  console.log(`                        cluster-lod-select = ${gpt.clusterLodSelect.mean.toFixed(3)} ms (primary ${gpt.clusterLodSelectPrimary.mean.toFixed(3)} + shadow ${gpt.clusterLodSelectShadow.mean.toFixed(3)} ms)`);
  console.log(`                        visibility-raster  = ${gpt.visibilityRaster.mean.toFixed(3)} ms`);
  console.log(`                        visibility-binning = ${gpt.visibilityBinning.mean.toFixed(3)} ms`);
  console.log(`                        visibility-shade   = ${gpt.visibilityShade.mean.toFixed(3)} ms`);
  console.log(`                        shadow-raster      = ${gpt.shadowRaster.mean.toFixed(3)} ms`);
  console.log(`                        lighting+post      = ${gpt.lightingAndPost.mean.toFixed(3)} ms`);
  console.log(`  Foreground Coverage : ${heroGeo.foregroundCoveragePct}% (target >= 85%)`);
  console.log(`  Fallback Magenta Px : ${heroGeo.fallbackMagentaPixels} (target === 0)`);
  console.log(`  Contact Sheet       : ${posterPath}`);
  console.log(`  Metrics JSON        : ${metricsPath}`);

  assert.ok(
    totalVirtualTris >= (IS_100M ? 100_000_000 : 5_000_000),
    `Expected >= ${IS_100M ? '100M' : '5M'} virtual source triangles, got ${totalVirtualTris}`,
  );
} finally {
  await rhiRec.dispose?.();
  host?.dispose?.();
  kernel?.dispose?.();
}
