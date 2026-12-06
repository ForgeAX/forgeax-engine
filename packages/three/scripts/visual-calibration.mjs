#!/usr/bin/env node
// Orthogonal 4-Card Visual Calibration Suite:
// Compares Upstream Three.js 0.187.0 (Chrome WebGL2, --force-color-profile=srgb)
// against ForgeaX Direct-Kernel (Native Metal / Dawn) on identical deterministic scenes.
//
// Outputs:
//   - calibration-report.json (machine-queryable patch metrics + ratios + A/B/C triage)
//   - card1_pbr_furnace.png ... card4_tonemap_gamma.png (Three | ForgeaX | 4x Diff Heatmap)
//   - calibration-report.html (compact single-page visual & quantitative report)

import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, extname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { deflateSync } from 'node:zlib';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ENGINE_ROOT = resolve(__dirname, '../../..');
const OUT_DIR = process.env.CALIBRATION_OUT_DIR
  ? resolve(process.env.CALIBRATION_OUT_DIR)
  : resolve(ENGINE_ROOT, 'artifacts/visual-calibration');
mkdirSync(OUT_DIR, { recursive: true });

// Resolve ForgeaX @forgeax/engine/three dist + native kernel (supports fresh worktrees cleanly).
function findExistingPath(candidates, label) {
  for (const p of candidates) {
    if (p && existsSync(p)) return p;
  }
  throw new Error(`Unable to locate ${label}. Tried:\n  ${candidates.filter(Boolean).join('\n  ')}`);
}

const FORGEAX_THREE_MJS = findExistingPath(
  [
    process.env.FORGEAX_THREE_DIST,
    resolve(ENGINE_ROOT, 'packages/three/dist/index.mjs'),
    resolve(ENGINE_ROOT, '../mac-release/packages/three/dist/index.mjs'),
  ],
  '@forgeax/engine-three dist/index.mjs',
);
const FORGEAX_TSL_MJS = findExistingPath(
  [
    process.env.FORGEAX_TSL_DIST,
    resolve(dirname(FORGEAX_THREE_MJS), 'tsl.mjs'),
  ],
  '@forgeax/engine-three dist/tsl.mjs',
);
const FORGEAX_KERNEL_MJS = findExistingPath(
  [
    process.env.FORGEAX_KERNEL_DIST,
    resolve(ENGINE_ROOT, 'packages/render-kernel/dist/desktop/index.mjs'),
    resolve(ENGINE_ROOT, '../mac-release/packages/render-kernel/dist/desktop/index.mjs'),
  ],
  '@forgeax/engine-render-kernel desktop/index.mjs',
);
const UPSTREAM_THREE_BUILD = findExistingPath(
  [
    process.env.UPSTREAM_THREE_DIR,
    resolve(ENGINE_ROOT, 'node_modules/three/build'),
    resolve(ENGINE_ROOT, '../../node_modules/three/build'),
  ],
  'upstream Three.js 0.187.0 build directory',
);
const PLAYWRIGHT_ENTRY = findExistingPath(
  [
    process.env.PLAYWRIGHT_PATH,
    resolve(ENGINE_ROOT, 'node_modules/playwright/index.mjs'),
    resolve(ENGINE_ROOT, 'node_modules/playwright/index.js'),
    resolve(ENGINE_ROOT, '../../node_modules/playwright/index.js'),
  ],
  'playwright',
);

const CARD_W = 512;
const CARD_H = 512;

// ---------------------------------------------------------------------------
// Pure PNG Encoder (zero external deps)
// ---------------------------------------------------------------------------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function encodePng(width, height, rgba) {
  const chunk = (type, data) => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, 4, 'ascii');
    data.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
    return out;
  };
  const stride = width * 4;
  const raw = Buffer.alloc(height * (1 + stride));
  for (let y = 0; y < height; y++) {
    raw[y * (1 + stride)] = 0;
    Buffer.from(rgba.buffer, rgba.byteOffset + y * stride, stride).copy(raw, y * (1 + stride) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function composeSideBySide(width, height, leftRgba, rightRgba) {
  const gap = 4;
  const totalW = width * 3 + gap * 2;
  const out = new Uint8Array(totalW * height * 4);
  // Fill subtle dark divider
  for (let i = 0; i < out.length; i += 4) {
    out[i] = 36;
    out[i + 1] = 40;
    out[i + 2] = 48;
    out[i + 3] = 255;
  }
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const s = (y * width + x) * 4;
      const rL = leftRgba[s], gL = leftRgba[s + 1], bL = leftRgba[s + 2];
      const rR = rightRgba[s], gR = rightRgba[s + 1], bR = rightRgba[s + 2];
      // Left: Three.js 0.187.0
      const d0 = (y * totalW + x) * 4;
      out[d0] = rL; out[d0 + 1] = gL; out[d0 + 2] = bL; out[d0 + 3] = 255;
      // Middle: ForgeaX Direct-Kernel
      const d1 = (y * totalW + width + gap + x) * 4;
      out[d1] = rR; out[d1 + 1] = gR; out[d1 + 2] = bR; out[d1 + 3] = 255;
      // Right: 4x amplified per-channel absolute diff heatmap (red=ForgeaX brighter, cyan=Three brighter)
      const dr = Math.abs(rR - rL);
      const dg = Math.abs(gR - gL);
      const db = Math.abs(bR - bL);
      const maxD = Math.max(dr, dg, db);
      const signed = (rR + gR + bR) - (rL + gL + bL);
      const d2 = (y * totalW + (width + gap) * 2 + x) * 4;
      const amp = Math.min(255, maxD * 4);
      if (maxD <= 2) {
        out[d2] = 14; out[d2 + 1] = 22; out[d2 + 2] = 18; out[d2 + 3] = 255;
      } else if (signed >= 0) {
        out[d2] = amp; out[d2 + 1] = Math.min(255, Math.round(amp * 0.35)); out[d2 + 2] = 20; out[d2 + 3] = 255;
      } else {
        out[d2] = 20; out[d2 + 1] = Math.min(255, Math.round(amp * 0.75)); out[d2 + 2] = amp; out[d2 + 3] = 255;
      }
    }
  }
  return { width: totalW, height, rgba: out };
}

function samplePatchMean(rgba, width, height, cx, cy, radius = 3) {
  let r = 0, g = 0, b = 0, count = 0;
  for (let dy = -radius; dy <= radius; dy++) {
    for (let dx = -radius; dx <= radius; dx++) {
      const x = Math.max(0, Math.min(width - 1, Math.round(cx + dx)));
      const y = Math.max(0, Math.min(height - 1, Math.round(cy + dy)));
      const i = (y * width + x) * 4;
      r += rgba[i];
      g += rgba[i + 1];
      b += rgba[i + 2];
      count++;
    }
  }
  return [
    Number((r / count).toFixed(1)),
    Number((g / count).toFixed(1)),
    Number((b / count).toFixed(1)),
  ];
}

function srgbToLinear(u8) {
  const c = Math.max(0, Math.min(1, u8 / 255));
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function patchLuma(rgb) {
  return Number((0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]).toFixed(1));
}

function patchLinearLuma(rgb) {
  return Number(
    (
      0.2126 * srgbToLinear(rgb[0]) +
      0.7152 * srgbToLinear(rgb[1]) +
      0.0722 * srgbToLinear(rgb[2])
    ).toFixed(4),
  );
}

// ---------------------------------------------------------------------------
// Shared Pure Scene Builders (identical JS source runs in BOTH Chrome Three.js
// 0.187.0 AND Node ForgeaX Direct-Kernel!)
// ---------------------------------------------------------------------------
function getSharedSceneBuildersSource() {
  return `
function makeUniformEquirect(T, r, g, b) {
  const w = 64, h = 32;
  const data = new Float32Array(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    data[i * 4] = r;
    data[i * 4 + 1] = g;
    data[i * 4 + 2] = b;
    data[i * 4 + 3] = 1.0;
  }
  const tex = new T.DataTexture(data, w, h, T.RGBAFormat, T.FloatType);
  tex.mapping = T.EquirectangularReflectionMapping;
  tex.colorSpace = T.LinearSRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

function makeStudioEquirect(T) {
  const w = 128, h = 64;
  const data = new Float32Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    // v=0 bottom or top: use spherical theta from v in [0,1]
    const v = (y + 0.5) / h;
    const phi = v * Math.PI; // 0=top(+Y), PI=bottom(-Y)
    const dirY = Math.cos(phi);
    const sinP = Math.sin(phi);
    for (let x = 0; x < w; x++) {
      const u = (x + 0.5) / w;
      const theta = (u - 0.5) * Math.PI * 2;
      const dirX = sinP * Math.cos(theta);
      const dirZ = sinP * Math.sin(theta);
      let r, g, b;
      if (dirY > 0.0) {
        const t = Math.pow(dirY, 0.7);
        r = 1.4 * (1 - t) + 2.8 * t;
        g = 1.5 * (1 - t) + 2.4 * t;
        b = 1.9 * (1 - t) + 1.9 * t;
      } else {
        const t = Math.min(1, -dirY);
        r = 0.25 * (1 - t) + 0.08 * t;
        g = 0.23 * (1 - t) + 0.07 * t;
        b = 0.22 * (1 - t) + 0.06 * t;
      }
      // Bright sun lobe at normalized (0.45, 0.65, 0.61)
      const dotSun = dirX * 0.45 + dirY * 0.65 + dirZ * 0.61;
      if (dotSun > 0.92) {
        const lobe = Math.pow((dotSun - 0.92) / 0.08, 2.0);
        r += 12.0 * lobe;
        g += 10.5 * lobe;
        b += 8.5 * lobe;
      }
      const idx = (y * w + x) * 4;
      data[idx] = r;
      data[idx + 1] = g;
      data[idx + 2] = b;
      data[idx + 3] = 1.0;
    }
  }
  const tex = new T.DataTexture(data, w, h, T.RGBAFormat, T.FloatType);
  tex.mapping = T.EquirectangularReflectionMapping;
  tex.colorSpace = T.LinearSRGBColorSpace;
  tex.flipY = true;
  tex.needsUpdate = true;
  return tex;
}

function makeAzimuthEquirect(T) {
  const w = 64, h = 32;
  const data = new Float32Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const u = (x + 0.5) / w;
      const theta = (u - 0.5) * Math.PI * 2;
      // 4 distinct cardinal quadrants in azimuth
      let r = 0.1, g = 0.1, b = 0.1;
      if (theta >= -Math.PI / 4 && theta < Math.PI / 4) { r = 2.0; g = 0.1; b = 0.1; } // Red
      else if (theta >= Math.PI / 4 && theta < 3 * Math.PI / 4) { r = 0.1; g = 2.0; b = 0.1; } // Green
      else if (theta >= -3 * Math.PI / 4 && theta < -Math.PI / 4) { r = 0.1; g = 0.2; b = 2.0; } // Blue
      else { r = 2.0; g = 1.8; b = 0.1; } // Yellow
      const idx = (y * w + x) * 4;
      data[idx] = r; data[idx + 1] = g; data[idx + 2] = b; data[idx + 3] = 1.0;
    }
  }
  const tex = new T.DataTexture(data, w, h, T.RGBAFormat, T.FloatType);
  tex.mapping = T.EquirectangularReflectionMapping;
  tex.colorSpace = T.LinearSRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

function makeQuadrantAlphaTexture(T, flipY) {
  const s = 64;
  const data = new Uint8Array(s * s * 4);
  for (let y = 0; y < s; y++) {
    for (let x = 0; x < s; x++) {
      const right = x >= s / 2;
      const highY = y >= s / 2;
      // Row 0..31 (low y): Left=Red, Right=Green. Row 32..63 (high y): Left=Blue, Right=Yellow.
      let r, g, b;
      if (!highY && !right) { r = 235; g = 35; b = 35; }
      else if (!highY && right) { r = 35; g = 225; b = 45; }
      else if (highY && !right) { r = 35; g = 80; b = 240; }
      else { r = 240; g = 215; b = 35; }
      const dx = (x + 0.5) - s / 2;
      const dy = (y + 0.5) - s / 2;
      const dist = Math.hypot(dx, dy);
      const a = dist < 11 ? 50 : 230; // center circle alpha=0.2 < 0.5 -> cutout!
      const i = (y * s + x) * 4;
      data[i] = r; data[i + 1] = g; data[i + 2] = b; data[i + 3] = a;
    }
  }
  const tex = new T.DataTexture(data, s, s, T.RGBAFormat, T.UnsignedByteType);
  tex.colorSpace = T.SRGBColorSpace;
  tex.flipY = flipY;
  tex.minFilter = T.NearestFilter;
  tex.magFilter = T.NearestFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

function makeFlatNormalTexture(T) {
  const data = new Uint8Array([128, 128, 255, 255, 128, 128, 255, 255, 128, 128, 255, 255, 128, 128, 255, 255]);
  const tex = new T.DataTexture(data, 2, 2, T.RGBAFormat, T.UnsignedByteType);
  tex.colorSpace = T.NoColorSpace;
  tex.needsUpdate = true;
  return tex;
}

function buildCard1Half(T, renderer, mode) {
  // mode === 'furnace' (top half 512x256) or 'studio' (bottom half 512x256)
  const scene = new T.Scene();
  const cam = new T.OrthographicCamera(-5, 5, 2.5, -2.5, 0.1, 50);
  cam.position.set(0, 0, 10);
  cam.lookAt(0, 0, 0);

  const roughs = [0.05, 0.25, 0.5, 0.75, 1.0];
  const sphereGeo = new T.SphereGeometry(0.68, 36, 24);
  if (mode === 'furnace') {
    const eq = makeUniformEquirect(T, 1.0, 1.0, 1.0);
    scene.background = new T.Color(0x000000);
    scene.environment = eq;
    scene.environmentIntensity = 1.0;
    const metals = [0.0, 1.0];
    const ys = [1.05, -1.05];
    for (let r = 0; r < metals.length; r++) {
      for (let c = 0; c < roughs.length; c++) {
        const mat = new T.MeshStandardMaterial({
          color: 0xffffff,
          roughness: roughs[c],
          metalness: metals[r],
        });
        const m = new T.Mesh(sphereGeo, mat);
        m.position.set(-3.6 + c * 1.8, ys[r], 0);
        scene.add(m);
      }
    }
    renderer.toneMapping = T.NoToneMapping;
    renderer.toneMappingExposure = 1.0;
  } else {
    const eq = makeStudioEquirect(T);
    scene.background = new T.Color(0x0b0e14);
    scene.environment = eq;
    scene.environmentIntensity = 1.0;
    const metals = [0.0, 0.5, 1.0];
    const ys = [1.45, 0.0, -1.45];
    const smallGeo = new T.SphereGeometry(0.56, 36, 24);
    for (let r = 0; r < metals.length; r++) {
      for (let c = 0; c < roughs.length; c++) {
        const mat = new T.MeshStandardMaterial({
          color: 0xd8b878,
          roughness: roughs[c],
          metalness: metals[r],
        });
        const m = new T.Mesh(smallGeo, mat);
        m.position.set(-3.6 + c * 1.8, ys[r], 0);
        scene.add(m);
      }
    }
    renderer.toneMapping = T.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.0;
  }
  return { scene, camera: cam };
}

function buildCard2Strip(T, renderer, kind) {
  // 512x170 strips: 'point', 'spot', 'shadow'
  const scene = new T.Scene();
  scene.background = new T.Color(0x040508);
  renderer.toneMapping = T.NoToneMapping;
  renderer.toneMappingExposure = 1.0;
  const matte = new T.MeshStandardMaterial({ color: 0xffffff, roughness: 1.0, metalness: 0.0 });

  if (kind === 'point') {
    const cam = new T.OrthographicCamera(-6, 6, 2, -2, 0.1, 50);
    cam.position.set(0, 0, 10);
    cam.lookAt(0, 0, 0);
    const plane = new T.Mesh(new T.PlaneGeometry(12, 3.6), matte);
    scene.add(plane);
    const pt = new T.PointLight(0xffcc88, 10.0, 8.0, 2.0);
    pt.position.set(0, 0, 1.5);
    scene.add(pt);
    renderer.shadowMap.enabled = false;
    return { scene, camera: cam };
  }
  if (kind === 'spot') {
    const cam = new T.OrthographicCamera(-6, 6, 2, -2, 0.1, 50);
    cam.position.set(0, 0, 10);
    cam.lookAt(0, 0, 0);
    const plane = new T.Mesh(new T.PlaneGeometry(12, 3.6), matte);
    scene.add(plane);
    const sp = new T.SpotLight(0x88ccff, 15.0, 10.0, Math.PI / 5, 0.5, 2.0);
    sp.position.set(0, 0, 3.0);
    sp.target.position.set(0, 0, 0);
    scene.add(sp);
    scene.add(sp.target);
    renderer.shadowMap.enabled = false;
    return { scene, camera: cam };
  }
  // shadow strip
  const cam = new T.OrthographicCamera(-6, 6, 2, -2, 0.1, 50);
  cam.position.set(0, 8, 2.5);
  cam.lookAt(0, 0, 0);
  const floor = new T.Mesh(new T.PlaneGeometry(14, 6), matte);
  floor.rotation.x = -Math.PI / 2;
  floor.receiveShadow = true;
  scene.add(floor);
  const blocker = new T.Mesh(
    new T.BoxGeometry(1.4, 0.4, 3.0),
    new T.MeshStandardMaterial({ color: 0xcc4444, roughness: 0.7, metalness: 0.0 }),
  );
  blocker.position.set(-1.5, 1.2, 0);
  blocker.castShadow = true;
  blocker.receiveShadow = true;
  scene.add(blocker);
  const sun = new T.DirectionalLight(0xffffff, 2.0);
  sun.position.set(-3.0, 5.0, 0.0);
  sun.castShadow = true;
  sun.shadow.mapSize.set(1024, 1024);
  sun.shadow.camera.left = -8;
  sun.shadow.camera.right = 8;
  sun.shadow.camera.top = 5;
  sun.shadow.camera.bottom = -5;
  sun.shadow.camera.near = 0.5;
  sun.shadow.camera.far = 20;
  sun.shadow.bias = -0.0005;
  sun.shadow.normalBias = 0.02;
  scene.add(sun);
  scene.add(sun.target);
  renderer.shadowMap.enabled = true;
  return { scene, camera: cam };
}

function buildCard3Quadrant(T, renderer, quad) {
  const scene = new T.Scene();
  scene.background = new T.Color(0x10141c);
  renderer.toneMapping = T.NoToneMapping;
  renderer.toneMappingExposure = 1.0;
  renderer.shadowMap.enabled = false;
  const cam = new T.OrthographicCamera(-2.2, 2.2, 2.2, -2.2, 0.1, 50);
  cam.position.set(0, 0, 10);
  cam.lookAt(0, 0, 0);

  if (quad === 'flipy_alpha') {
    const texFalse = makeQuadrantAlphaTexture(T, false);
    const texTrue = makeQuadrantAlphaTexture(T, true);
    const q1 = new T.Mesh(
      new T.PlaneGeometry(1.8, 1.8),
      new T.MeshBasicMaterial({ map: texFalse, alphaTest: 0.5, side: T.DoubleSide }),
    );
    q1.position.set(-1.05, 0, 0);
    const q2 = new T.Mesh(
      new T.PlaneGeometry(1.8, 1.8),
      new T.MeshBasicMaterial({ map: texTrue, alphaTest: 0.5, side: T.DoubleSide }),
    );
    q2.position.set(1.05, 0, 0);
    scene.add(q1, q2);
  } else if (quad === 'vcolor_tangent') {
    const makeColoredQuad = (withTangent) => {
      const geo = new T.PlaneGeometry(1.8, 1.8);
      // 4 vertices: TL=Red, TR=Green, BL=Blue, BR=Yellow (linear)
      const colors = new Float32Array([
        1.0, 0.05, 0.05,
        0.05, 1.0, 0.05,
        0.05, 0.1, 1.0,
        1.0, 0.9, 0.05,
      ]);
      geo.setAttribute('color', new T.BufferAttribute(colors, 3));
      if (withTangent) {
        const tangents = new Float32Array([
          1, 0, 0, 1,
          1, 0, 0, 1,
          1, 0, 0, 1,
          1, 0, 0, 1,
        ]);
        geo.setAttribute('tangent', new T.BufferAttribute(tangents, 4));
      }
      return geo;
    };
    const sun = new T.DirectionalLight(0xffffff, 2.5);
    sun.position.set(0, 0, 5);
    scene.add(sun);
    const left = new T.Mesh(
      makeColoredQuad(false),
      new T.MeshStandardMaterial({ color: 0xffffff, vertexColors: true, roughness: 0.9, metalness: 0 }),
    );
    left.position.set(-1.05, 0, 0);
    const right = new T.Mesh(
      makeColoredQuad(true),
      new T.MeshStandardMaterial({
        color: 0xffffff,
        vertexColors: true,
        normalMap: makeFlatNormalTexture(T),
        roughness: 0.9,
        metalness: 0,
      }),
    );
    right.position.set(1.05, 0, 0);
    scene.add(left, right);
  } else if (quad === 'alpha_blend') {
    const back = new T.Mesh(
      new T.PlaneGeometry(3.2, 3.2),
      new T.MeshBasicMaterial({ color: 0x2060e0 }),
    );
    back.position.set(0, 0, -0.5);
    const front = new T.Mesh(
      new T.PlaneGeometry(2.0, 2.0),
      new T.MeshBasicMaterial({ color: 0xe03020, transparent: true, opacity: 0.5, depthWrite: false }),
    );
    front.position.set(0, 0, 0.5);
    scene.add(back, front);
  } else {
    // env_rot: mirror sphere in azimuth-split equirect rotated +90 deg around Y
    const eq = makeAzimuthEquirect(T);
    scene.environment = eq;
    scene.environmentIntensity = 1.0;
    if (scene.environmentRotation && typeof scene.environmentRotation.set === 'function') {
      scene.environmentRotation.set(0, Math.PI / 2, 0);
    }
    const sphere = new T.Mesh(
      new T.SphereGeometry(1.5, 48, 32),
      new T.MeshStandardMaterial({ color: 0xffffff, metalness: 1.0, roughness: 0.04 }),
    );
    scene.add(sphere);
  }
  return { scene, camera: cam };
}

function buildCard4Band(T, renderer, bandKind) {
  // 13 swatches in 1 horizontal strip (512x100):
  // 9 linear grayscale ramps + 4 saturated linear colors
  const scene = new T.Scene();
  scene.background = new T.Color(0x000000);
  renderer.shadowMap.enabled = false;
  const cam = new T.OrthographicCamera(0, 13, 1, 0, 0.1, 10);
  cam.position.set(0, 0, 5);
  cam.lookAt(0, 0, 0);

  const linearSwatches = [
    [0.0, 0.0, 0.0],
    [0.05, 0.05, 0.05],
    [0.18, 0.18, 0.18],
    [0.5, 0.5, 0.5],
    [1.0, 1.0, 1.0],
    [2.0, 2.0, 2.0],
    [4.0, 4.0, 4.0],
    [8.0, 8.0, 8.0],
    [16.0, 16.0, 16.0],
    [1.0, 0.05, 0.05],
    [0.05, 1.0, 0.05],
    [0.05, 0.05, 1.0],
    [1.0, 0.65, 0.15],
  ];
  const geo = new T.PlaneGeometry(0.92, 0.84);
  for (let i = 0; i < linearSwatches.length; i++) {
    const [r, g, b] = linearSwatches[i];
    const col = new T.Color();
    col.setRGB(r, g, b); // direct linear RGB values (including HDR > 1.0)
    const mat = new T.MeshBasicMaterial({ color: col });
    const m = new T.Mesh(geo, mat);
    m.position.set(i + 0.5, 0.5, 0);
    scene.add(m);
  }
  if (bandKind === 'direct_none') {
    renderer.toneMapping = T.NoToneMapping;
    renderer.toneMappingExposure = 1.0;
  } else if (bandKind === 'direct_aces') {
    renderer.toneMapping = T.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.0;
  } else if (bandKind === 'direct_agx') {
    renderer.toneMapping = T.AgXToneMapping;
    renderer.toneMappingExposure = 1.0;
  } else if (bandKind === 'post_oct_true') {
    renderer.toneMapping = T.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.0;
  } else {
    renderer.toneMapping = T.NoToneMapping;
    renderer.toneMappingExposure = 1.0;
  }
  return { scene, camera: cam };
}
`;
}

function blitRegion(dst, dstW, src, srcW, srcH, dstX, dstY) {
  for (let y = 0; y < srcH; y++) {
    const sOff = y * srcW * 4;
    const dOff = ((dstY + y) * dstW + dstX) * 4;
    dst.set(src.subarray(sOff, sOff + srcW * 4), dOff);
  }
}

// ---------------------------------------------------------------------------
// 1) Run ForgeaX Direct-Kernel (Native Metal)
// ---------------------------------------------------------------------------
async function runForgeaxCalibration() {
  const T = await import(pathToFileURL(FORGEAX_THREE_MJS).href);
  const TSL = await import(pathToFileURL(FORGEAX_TSL_MJS).href);
  const K = await import(pathToFileURL(FORGEAX_KERNEL_MJS).href);
  const builders = new Function(
    `${getSharedSceneBuildersSource()}\nreturn { buildCard1Half, buildCard2Strip, buildCard3Quadrant, buildCard4Band };`,
  )();

  const renderDirect = async (w, h, buildFn, postMode) => {
    const kernel = K.createNativeRenderKernel({ width: w, height: h }).unwrap();
    const renderer = new T.WebGPURenderer({
      forgeax: { mode: 'direct-kernel', kernel, headless: true, shadowMapSize: 1024 },
    });
    try {
      await renderer.init();
      renderer.setSize(w, h, false);
      const { scene, camera } = buildFn(T, renderer);
      if (postMode === 'oct_true' || postMode === 'oct_false') {
        const scenePass = TSL.pass(scene, camera);
        const pipeline = new T.RenderPipeline(renderer);
        pipeline.outputColorTransform = postMode === 'oct_true';
        pipeline.outputNode = scenePass;
        pipeline.needsUpdate = true;
        await pipeline.renderAsync();
        const plan = pipeline.cachedTslPlan;
        const host = renderer.readyDirect();
        const opts = renderer.buildDirectRenderOptions(host, scene, camera, {
          tslPostGraph: plan,
          toneMapping: renderer.toneMapping,
          toneMappingExposure: renderer.toneMappingExposure,
        });
        const rb = await host.renderAndReadback(scene, camera, opts);
        return new Uint8Array(rb.pixels);
      }
      const rb = await renderer.renderAndReadbackDirect(scene, camera);
      return new Uint8Array(rb.pixels);
    } finally {
      await renderer.dispose();
      kernel.dispose();
    }
  };

  // Card 1: 512x512 (top 512x256 furnace, bottom 512x256 studio)
  const card1 = new Uint8Array(CARD_W * CARD_H * 4);
  blitRegion(card1, CARD_W, await renderDirect(512, 256, (t, r) => builders.buildCard1Half(t, r, 'furnace')), 512, 256, 0, 0);
  blitRegion(card1, CARD_W, await renderDirect(512, 256, (t, r) => builders.buildCard1Half(t, r, 'studio')), 512, 256, 0, 256);

  // Card 2: 512x512 (3 strips of 512x170)
  const card2 = new Uint8Array(CARD_W * CARD_H * 4);
  blitRegion(card2, CARD_W, await renderDirect(512, 170, (t, r) => builders.buildCard2Strip(t, r, 'point')), 512, 170, 0, 0);
  blitRegion(card2, CARD_W, await renderDirect(512, 170, (t, r) => builders.buildCard2Strip(t, r, 'spot')), 512, 170, 0, 171);
  blitRegion(card2, CARD_W, await renderDirect(512, 170, (t, r) => builders.buildCard2Strip(t, r, 'shadow')), 512, 170, 0, 342);

  // Card 3: 512x512 (4 quadrants of 256x256)
  const card3 = new Uint8Array(CARD_W * CARD_H * 4);
  blitRegion(card3, CARD_W, await renderDirect(256, 256, (t, r) => builders.buildCard3Quadrant(t, r, 'flipy_alpha')), 256, 256, 0, 0);
  blitRegion(card3, CARD_W, await renderDirect(256, 256, (t, r) => builders.buildCard3Quadrant(t, r, 'vcolor_tangent')), 256, 256, 256, 0);
  blitRegion(card3, CARD_W, await renderDirect(256, 256, (t, r) => builders.buildCard3Quadrant(t, r, 'alpha_blend')), 256, 256, 0, 256);
  blitRegion(card3, CARD_W, await renderDirect(256, 256, (t, r) => builders.buildCard3Quadrant(t, r, 'env_rot')), 256, 256, 256, 256);

  // Card 4: 512x512 (5 bands of 512x100)
  const card4 = new Uint8Array(CARD_W * CARD_H * 4);
  blitRegion(card4, CARD_W, await renderDirect(512, 100, (t, r) => builders.buildCard4Band(t, r, 'direct_none')), 512, 100, 0, 0);
  blitRegion(card4, CARD_W, await renderDirect(512, 100, (t, r) => builders.buildCard4Band(t, r, 'direct_aces')), 512, 100, 0, 102);
  blitRegion(card4, CARD_W, await renderDirect(512, 100, (t, r) => builders.buildCard4Band(t, r, 'direct_agx')), 512, 100, 0, 204);
  blitRegion(card4, CARD_W, await renderDirect(512, 100, (t, r) => builders.buildCard4Band(t, r, 'post_oct_true'), 'oct_true'), 512, 100, 0, 306);
  blitRegion(card4, CARD_W, await renderDirect(512, 100, (t, r) => builders.buildCard4Band(t, r, 'post_oct_false'), 'oct_false'), 512, 100, 0, 408);

  return { card1, card2, card3, card4 };
}

// ---------------------------------------------------------------------------
// 2) Run Upstream Three.js 0.187.0 (Chrome WebGL2 with --force-color-profile=srgb)
// ---------------------------------------------------------------------------
async function runUpstreamThreeCalibration() {
  const pw = await import(pathToFileURL(PLAYWRIGHT_ENTRY).href);
  const chromium = pw.chromium ?? pw.default?.chromium;

  const html = `<!doctype html><html><body style="margin:0;background:#000">
<script type="importmap">
{
  "imports": {
    "three": "/three/three.webgpu.js",
    "three/webgpu": "/three/three.webgpu.js",
    "three/tsl": "/three/three.tsl.js"
  }
}
</script>
<script type="module">
import * as T from 'three/webgpu';
import * as TSL from 'three/tsl';

${getSharedSceneBuildersSource()}

async function renderOne(w, h, buildFn, postMode) {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const renderer = new T.WebGPURenderer({ canvas, forceWebGL: true, antialias: false });
  await renderer.init();
  renderer.setPixelRatio(1);
  renderer.setSize(w, h, false);
  const { scene, camera } = buildFn(T, renderer);
  if (postMode === 'oct_true' || postMode === 'oct_false') {
    const pp = new T.PostProcessing(renderer);
    pp.outputColorTransform = postMode === 'oct_true';
    pp.outputNode = TSL.pass(scene, camera);
    await pp.renderAsync();
  } else {
    await renderer.renderAsync(scene, camera);
  }
  const gl = canvas.getContext('webgl2');
  const raw = new Uint8Array(w * h * 4);
  if (gl) {
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, raw);
    // Flip Y from WebGL bottom-left to top-left
    const flipped = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y++) {
      flipped.set(raw.subarray((h - 1 - y) * w * 4, (h - y) * w * 4), y * w * 4);
    }
    renderer.dispose();
    return Array.from(flipped);
  }
  // Fallback via 2d drawImage if context unavailable
  const c2 = document.createElement('canvas');
  c2.width = w; c2.height = h;
  const ctx = c2.getContext('2d');
  ctx.drawImage(canvas, 0, 0);
  const img = ctx.getImageData(0, 0, w, h).data;
  renderer.dispose();
  return Array.from(img);
}

window.__runCalibration = async () => {
  const out = {};
  out.c1_furnace = await renderOne(512, 256, (t, r) => buildCard1Half(t, r, 'furnace'));
  out.c1_studio = await renderOne(512, 256, (t, r) => buildCard1Half(t, r, 'studio'));
  out.c2_point = await renderOne(512, 170, (t, r) => buildCard2Strip(t, r, 'point'));
  out.c2_spot = await renderOne(512, 170, (t, r) => buildCard2Strip(t, r, 'spot'));
  out.c2_shadow = await renderOne(512, 170, (t, r) => buildCard2Strip(t, r, 'shadow'));
  out.c3_flipy = await renderOne(256, 256, (t, r) => buildCard3Quadrant(t, r, 'flipy_alpha'));
  out.c3_vcol = await renderOne(256, 256, (t, r) => buildCard3Quadrant(t, r, 'vcolor_tangent'));
  out.c3_blend = await renderOne(256, 256, (t, r) => buildCard3Quadrant(t, r, 'alpha_blend'));
  out.c3_envrot = await renderOne(256, 256, (t, r) => buildCard3Quadrant(t, r, 'env_rot'));
  out.c4_none = await renderOne(512, 100, (t, r) => buildCard4Band(t, r, 'direct_none'));
  out.c4_aces = await renderOne(512, 100, (t, r) => buildCard4Band(t, r, 'direct_aces'));
  out.c4_agx = await renderOne(512, 100, (t, r) => buildCard4Band(t, r, 'direct_agx'));
  out.c4_post_t = await renderOne(512, 100, (t, r) => buildCard4Band(t, r, 'post_oct_true'), 'oct_true');
  out.c4_post_f = await renderOne(512, 100, (t, r) => buildCard4Band(t, r, 'post_oct_false'), 'oct_false');
  return out;
};
window.__calibrationLoaded = true;
</script></body></html>`;

  const server = createServer((req, res) => {
    const url = req.url?.split('?')[0] ?? '/';
    if (url === '/' || url === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }
    if (url.startsWith('/three/')) {
      const file = resolve(UPSTREAM_THREE_BUILD, url.slice('/three/'.length));
      if (file.startsWith(UPSTREAM_THREE_BUILD) && existsSync(file)) {
        const mime = extname(file) === '.js' ? 'application/javascript; charset=utf-8' : 'application/octet-stream';
        res.writeHead(200, { 'Content-Type': mime });
        res.end(readFileSync(file));
        return;
      }
    }
    res.writeHead(404);
    res.end('Not found');
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const chromeExec = existsSync('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')
    ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
    : undefined;
  const browser = await chromium.launch({
    headless: true,
    ...(chromeExec ? { executablePath: chromeExec } : {}),
    args: ['--force-color-profile=srgb', '--use-gl=angle', '--enable-webgl', '--ignore-gpu-blocklist'],
  });
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    page.on('console', (m) => {
      if (m.type() === 'error') errors.push(m.text());
    });
    await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__calibrationLoaded === true, { timeout: 15000 });
    const raw = await page.evaluate(() => window.__runCalibration());
    if (errors.length > 0) {
      console.warn('[three-0.187-chrome] console/page errors:', errors);
    }
    const u8 = (arr) => new Uint8Array(arr);

    const card1 = new Uint8Array(CARD_W * CARD_H * 4);
    blitRegion(card1, CARD_W, u8(raw.c1_furnace), 512, 256, 0, 0);
    blitRegion(card1, CARD_W, u8(raw.c1_studio), 512, 256, 0, 256);

    const card2 = new Uint8Array(CARD_W * CARD_H * 4);
    blitRegion(card2, CARD_W, u8(raw.c2_point), 512, 170, 0, 0);
    blitRegion(card2, CARD_W, u8(raw.c2_spot), 512, 170, 0, 171);
    blitRegion(card2, CARD_W, u8(raw.c2_shadow), 512, 170, 0, 342);

    const card3 = new Uint8Array(CARD_W * CARD_H * 4);
    blitRegion(card3, CARD_W, u8(raw.c3_flipy), 256, 256, 0, 0);
    blitRegion(card3, CARD_W, u8(raw.c3_vcol), 256, 256, 256, 0);
    blitRegion(card3, CARD_W, u8(raw.c3_blend), 256, 256, 0, 256);
    blitRegion(card3, CARD_W, u8(raw.c3_envrot), 256, 256, 256, 256);

    const card4 = new Uint8Array(CARD_W * CARD_H * 4);
    blitRegion(card4, CARD_W, u8(raw.c4_none), 512, 100, 0, 0);
    blitRegion(card4, CARD_W, u8(raw.c4_aces), 512, 100, 0, 102);
    blitRegion(card4, CARD_W, u8(raw.c4_agx), 512, 100, 0, 204);
    blitRegion(card4, CARD_W, u8(raw.c4_post_t), 512, 100, 0, 306);
    blitRegion(card4, CARD_W, u8(raw.c4_post_f), 512, 100, 0, 408);

    return { card1, card2, card3, card4, browserErrors: errors };
  } finally {
    await browser.close();
    server.close();
  }
}

// ---------------------------------------------------------------------------
// 3) Quantitative Sampling + Analysis
// ---------------------------------------------------------------------------
function comparePatch(label, threeRgba, fxRgba, cx, cy, radius = 3) {
  const three = samplePatchMean(threeRgba, CARD_W, CARD_H, cx, cy, radius);
  const forgeax = samplePatchMean(fxRgba, CARD_W, CARD_H, cx, cy, radius);
  const diffs = [
    Number((forgeax[0] - three[0]).toFixed(1)),
    Number((forgeax[1] - three[1]).toFixed(1)),
    Number((forgeax[2] - three[2]).toFixed(1)),
  ];
  const maxAbsDiff = Number(Math.max(Math.abs(diffs[0]), Math.abs(diffs[1]), Math.abs(diffs[2])).toFixed(1));
  const lT = patchLinearLuma(three);
  const lF = patchLinearLuma(forgeax);
  const linearRatio = lT > 0.005 ? Number((lF / lT).toFixed(3)) : null;
  return {
    label,
    threeSrgb: three,
    forgeaxSrgb: forgeax,
    srgbDiff: diffs,
    maxAbsDiff,
    threeLuma: patchLuma(three),
    forgeaxLuma: patchLuma(forgeax),
    linearRatio,
    aligned: maxAbsDiff <= 2.0,
  };
}

function analyzeCards(three, fx) {
  const roughs = [0.05, 0.25, 0.5, 0.75, 1.0];
  // Card 1: Furnace (top 256px) + Studio (bottom 256px)
  const card1Patches = [];
  const xs = roughs.map((_, i) => (( -3.6 + i * 1.8 + 5) / 10) * 512);
  for (let r = 0; r < 2; r++) {
    const metal = r === 0 ? 0.0 : 1.0;
    const wy = r === 0 ? 1.05 : -1.05;
    const py = ((2.5 - wy) / 5) * 256;
    for (let c = 0; c < roughs.length; c++) {
      card1Patches.push(comparePatch(`furnace_m${metal}_r${roughs[c]}`, three.card1, fx.card1, xs[c], py, 4));
    }
  }
  const studioYs = [1.45, 0.0, -1.45];
  const studioMetals = [0.0, 0.5, 1.0];
  for (let r = 0; r < studioMetals.length; r++) {
    const py = 256 + ((2.5 - studioYs[r]) / 5) * 256;
    for (let c = 0; c < roughs.length; c++) {
      card1Patches.push(comparePatch(`studio_m${studioMetals[r]}_r${roughs[c]}`, three.card1, fx.card1, xs[c], py, 4));
    }
  }

  // Card 2: PointLight 1D profile, SpotLight 1D profile, Directional Shadow
  const card2Patches = [];
  for (const wx of [0, 1, 2, 3, 4, 5]) {
    const px = ((wx + 6) / 12) * 512;
    card2Patches.push(comparePatch(`point_x${wx}`, three.card2, fx.card2, px, 85, 3));
  }
  for (const wx of [0, 1, 2, 3, 4]) {
    const px = ((wx + 6) / 12) * 512;
    card2Patches.push(comparePatch(`spot_x${wx}`, three.card2, fx.card2, px, 171 + 85, 3));
  }
  card2Patches.push(comparePatch('shadow_lit_floor', three.card2, fx.card2, 420, 342 + 85, 4));
  card2Patches.push(comparePatch('shadow_umbra', three.card2, fx.card2, 235, 342 + 85, 4));
  card2Patches.push(comparePatch('shadow_blocker', three.card2, fx.card2, 192, 342 + 65, 4));

  // Card 3: Contracts (4 quadrants)
  const card3Patches = [
    comparePatch('flipY_false_topLeft', three.card3, fx.card3, 48, 108, 3),
    comparePatch('flipY_false_bottomLeft', three.card3, fx.card3, 48, 148, 3),
    comparePatch('flipY_false_alphaCutout', three.card3, fx.card3, 66, 128, 2),
    comparePatch('flipY_true_topLeft', three.card3, fx.card3, 170, 108, 3),
    comparePatch('flipY_true_bottomLeft', three.card3, fx.card3, 170, 148, 3),
    comparePatch('flipY_true_alphaCutout', three.card3, fx.card3, 189, 128, 2),
    comparePatch('vcolor_noTangent_TL', three.card3, fx.card3, 256 + 44, 104, 3),
    comparePatch('vcolor_noTangent_BR', three.card3, fx.card3, 256 + 88, 152, 3),
    comparePatch('vcolor_withTangent_TL', three.card3, fx.card3, 256 + 168, 104, 3),
    comparePatch('vcolor_withTangent_BR', three.card3, fx.card3, 256 + 212, 152, 3),
    comparePatch('alphaBlend_overlap', three.card3, fx.card3, 128, 256 + 128, 4),
    comparePatch('alphaBlend_backOnly', three.card3, fx.card3, 56, 256 + 128, 4),
    comparePatch('envRot90_center', three.card3, fx.card3, 256 + 128, 256 + 128, 4),
    comparePatch('envRot90_leftEdge', three.card3, fx.card3, 256 + 75, 256 + 128, 4),
    comparePatch('envRot90_rightEdge', three.card3, fx.card3, 256 + 181, 256 + 128, 4),
  ];

  // Card 4: ToneMapping & Gamma (5 bands x 13 swatches)
  const bandNames = ['direct_none', 'direct_aces', 'direct_agx', 'post_oct_true', 'post_oct_false'];
  const bandYs = [50, 152, 254, 356, 458];
  const swatchNames = ['lin0', 'lin0.05', 'lin0.18', 'lin0.5', 'lin1', 'lin2', 'lin4', 'lin8', 'lin16', 'red', 'green', 'blue', 'gold'];
  const card4Patches = [];
  for (let b = 0; b < bandNames.length; b++) {
    for (let s = 0; s < swatchNames.length; s++) {
      const cx = ((s + 0.5) / 13) * 512;
      card4Patches.push(comparePatch(`${bandNames[b]}_${swatchNames[s]}`, three.card4, fx.card4, cx, bandYs[b], 3));
    }
  }

  return { card1Patches, card2Patches, card3Patches, card4Patches };
}

function buildHtmlReport(report) {
  const renderRows = (patches) =>
    patches
      .map(
        (p) =>
          `<tr class="${p.aligned ? 'ok' : p.maxAbsDiff <= 12 ? 'warn' : 'bad'}">
<td>${p.label}</td>
<td>[${p.threeSrgb.join(', ')}]</td>
<td>[${p.forgeaxSrgb.join(', ')}]</td>
<td>[${p.srgbDiff.join(', ')}]</td>
<td>${p.maxAbsDiff}</td>
<td>${p.linearRatio ?? '-'}</td>
</tr>`,
      )
      .join('\n');

  return `<!doctype html>
<html><head><meta charset="utf-8"><title>ForgeaX vs Three.js 0.187.0 Visual Calibration</title>
<style>
body{font:13px/1.45 -apple-system,BlinkMacSystemFont,sans-serif;background:#11141a;color:#e6eaf2;margin:20px}
h1,h2{color:#fff} .card{margin:24px 0;padding:16px;background:#181d26;border:1px solid #2b3342;border-radius:8px}
img{max-width:100%;height:auto;border:1px solid #333c4d;display:block;margin:10px 0}
table{border-collapse:collapse;width:100%;font-family:ui-monospace,monospace;font-size:11.5px}
th,td{border:1px solid #2b3342;padding:3px 6px;text-align:left} th{background:#212836}
tr.ok{background:#12241b} tr.warn{background:#2a2414} tr.bad{background:#2e1619}
</style></head><body>
<h1>Orthogonal Visual Calibration: Three.js 0.187.0 (Chrome WebGL2 sRGB) vs ForgeaX Direct-Kernel (Metal)</h1>
<p>Generated: ${report.timestamp} | Layout per PNG: <b>Left</b> = Three.js 0.187.0 | <b>Center</b> = ForgeaX Direct-Kernel | <b>Right</b> = 4x Diff Heatmap (Red = ForgeaX brighter, Cyan = Three brighter, Dark Green = aligned &le;2/255)</p>
${[
  ['Card 1: PBR White Furnace + Studio HDR 5x3 Roughness×Metalness', 'card1_pbr_furnace.png', report.cards.card1Patches],
  ['Card 2: PointLight & SpotLight 1D Attenuation + Directional Shadow', 'card2_lights_shadows.png', report.cards.card2Patches],
  ['Card 3: flipY × alphaTest × VertexColor+Tangent × AlphaBlend × EnvRotation', 'card3_contracts.png', report.cards.card3Patches],
  ['Card 4: ToneMapping (None/ACES/AgX) × RenderPipeline outputColorTransform', 'card4_tonemap_gamma.png', report.cards.card4Patches],
]
  .map(
    ([title, img, patches]) =>
      `<div class="card"><h2>${title}</h2><img src="${img}"/><table><thead><tr><th>Patch</th><th>Three sRGB</th><th>ForgeaX sRGB</th><th>Diff</th><th>Max|Δ|</th><th>Linear Ratio (FX/Three)</th></tr></thead><tbody>${renderRows(patches)}</tbody></table></div>`,
  )
  .join('\n')}
</body></html>`;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
const t0 = performance.now();
console.log('[visual-calibration] Running ForgeaX Direct-Kernel (Metal) + Three.js 0.187.0 (Chrome WebGL2 sRGB)...');
const [fx, three] = await Promise.all([runForgeaxCalibration(), runUpstreamThreeCalibration()]);

const cards = analyzeCards(three, fx);
const files = [
  ['card1_pbr_furnace.png', three.card1, fx.card1],
  ['card2_lights_shadows.png', three.card2, fx.card2],
  ['card3_contracts.png', three.card3, fx.card3],
  ['card4_tonemap_gamma.png', three.card4, fx.card4],
];
for (const [name, tBuf, fBuf] of files) {
  const composed = composeSideBySide(CARD_W, CARD_H, tBuf, fBuf);
  writeFileSync(resolve(OUT_DIR, name), encodePng(composed.width, composed.height, composed.rgba));
}

const summarize = (list) => ({
  total: list.length,
  alignedLe2: list.filter((p) => p.aligned).length,
  maxAbsDiff: Math.max(...list.map((p) => p.maxAbsDiff)),
  meanAbsDiff: Number((list.reduce((a, b) => a + b.maxAbsDiff, 0) / list.length).toFixed(2)),
});

const report = {
  timestamp: new Date().toISOString(),
  elapsedMs: Math.round(performance.now() - t0),
  forgeaxThreeDist: FORGEAX_THREE_MJS,
  upstreamThreeDir: UPSTREAM_THREE_BUILD,
  browserErrors: three.browserErrors,
  summary: {
    card1: summarize(cards.card1Patches),
    card2: summarize(cards.card2Patches),
    card3: summarize(cards.card3Patches),
    card4: summarize(cards.card4Patches),
  },
  cards,
};

writeFileSync(resolve(OUT_DIR, 'calibration-report.json'), JSON.stringify(report, null, 2));
writeFileSync(resolve(OUT_DIR, 'calibration-report.html'), buildHtmlReport(report));
console.log(`[visual-calibration] Done in ${report.elapsedMs}ms -> ${OUT_DIR}`);
console.log(JSON.stringify(report.summary, null, 2));
