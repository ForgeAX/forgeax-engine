// Direct-kernel 6-face HDR CubeCamera capture for PMREMGenerator.fromCubemap IBL.
// Renders all 6 cubemap faces (+X, -X, +Y, -Y, +Z, -Z) into a HalfFloat render target,
// packs them in WebGPU cubemap orientation with GPU mip generation, and estimates true
// HDR hemisphere irradiance for diffuse IBL.

import {
  type Color,
  type CubeCamera,
  DataUtils,
  HalfFloatType,
  NoToneMapping,
  PerspectiveCamera,
  RenderTarget,
  type Scene,
  WebGPUCoordinateSystem,
} from 'three/src/Three.Core.js';
import { registerDirectEnvironmentIrradiance } from './direct-camera-env';
import type { ThreeDirectKernelHost } from './direct-renderer-host';

const CUBE_CAPTURE_SIZE = 64;

// WebGPU cube faces 0..5 = +X, -X, +Y, -Y, +Z, -Z.
// Each right-handed PerspectiveCamera render has U mirrored relative to WebGPU's cube face
// coordinate frame, so rows are horizontally flipped when packing into the 6-layer cubemap.
const CUBE_FACE_BASIS: readonly (readonly [
  readonly [number, number, number],
  readonly [number, number, number],
])[] = [
  [
    [1, 0, 0],
    [0, 1, 0],
  ], // +X
  [
    [-1, 0, 0],
    [0, 1, 0],
  ], // -X
  [
    [0, 1, 0],
    [0, 0, -1],
  ], // +Y
  [
    [0, -1, 0],
    [0, 0, 1],
  ], // -Y
  [
    [0, 0, 1],
    [0, 1, 0],
  ], // +Z
  [
    [0, 0, -1],
    [0, 1, 0],
  ], // -Z
];

function halfToFloat(h: number): number {
  const s = (h & 0x8000) !== 0 ? -1 : 1;
  const e = (h >> 10) & 0x1f;
  const m = h & 0x03ff;
  if (e === 0) return m === 0 ? 0 : s * 2 ** -14 * (m / 1024);
  if (e === 31) return 0; // Clamp NaN/Inf safely to 0 for irradiance estimation
  return s * 2 ** (e - 15) * (1 + m / 1024);
}

function accumulateFaceIrradiance(
  face: number,
  size: number,
  u16: Uint16Array,
  acc: {
    skyR: number;
    skyG: number;
    skyB: number;
    skyN: number;
    gndR: number;
    gndG: number;
    gndB: number;
    gndN: number;
  },
): void {
  const halfH = size >> 1;
  for (let y = 0; y < size; y += 2) {
    const isSky = face === 2 || (face !== 3 && y < halfH);
    for (let x = 0; x < size; x += 2) {
      const idx = (y * size + x) * 4;
      const r = Math.max(0, Math.min(8, halfToFloat(u16[idx] ?? 0)));
      const g = Math.max(0, Math.min(8, halfToFloat(u16[idx + 1] ?? 0)));
      const b = Math.max(0, Math.min(8, halfToFloat(u16[idx + 2] ?? 0)));
      if (isSky) {
        acc.skyR += r;
        acc.skyG += g;
        acc.skyB += b;
        acc.skyN++;
      } else {
        acc.gndR += r;
        acc.gndG += g;
        acc.gndB += b;
        acc.gndN++;
      }
    }
  }
}

function copyFlippedHalfFace(
  src: Uint16Array,
  dst: Uint16Array,
  faceOffset: number,
  size: number,
): void {
  for (let y = 0; y < size; y++) {
    const rowStart = y * size;
    for (let x = 0; x < size; x++) {
      const si = (rowStart + x) * 4;
      const di = faceOffset + (rowStart + (size - 1 - x)) * 4;
      dst[di] = src[si] ?? 0;
      dst[di + 1] = src[si + 1] ?? 0;
      dst[di + 2] = src[si + 2] ?? 0;
      dst[di + 3] = src[si + 3] ?? 0x3c00; // 1.0 in fp16
    }
  }
}

export function blurCubemapBaseHalfFaces(cubeU16: Uint16Array, size: number, sigma: number): void {
  const sigmaPx = Math.max(0.5, sigma * (size / (Math.PI * 0.5)));
  const radius = Math.min(8, Math.max(1, Math.ceil(sigmaPx * 2.5)));
  const weights = new Float32Array(radius * 2 + 1);
  const invTwoSigmaSq = 0.5 / (sigmaPx * sigmaPx);
  let wSum = 0;
  for (let k = -radius; k <= radius; k++) {
    const w = Math.exp(-(k * k) * invTwoSigmaSq);
    weights[k + radius] = w;
    wSum += w;
  }
  const invW = 1 / wSum;
  for (let i = 0; i < weights.length; i++) weights[i] = (weights[i] as number) * invW;

  const faceFloats = size * size * 4;
  const srcF = new Float32Array(faceFloats);
  const tmpF = new Float32Array(faceFloats);
  const faceStride = size * size * 4;

  for (let face = 0; face < 6; face++) {
    const faceBase = face * faceStride;
    for (let i = 0; i < faceFloats; i++) {
      srcF[i] = halfToFloat(cubeU16[faceBase + i] ?? 0);
    }
    // Horizontal pass
    for (let y = 0; y < size; y++) {
      const row = y * size;
      for (let x = 0; x < size; x++) {
        let r = 0;
        let g = 0;
        let b = 0;
        let a = 0;
        for (let k = -radius; k <= radius; k++) {
          const sx = Math.max(0, Math.min(size - 1, x + k));
          const si = (row + sx) * 4;
          const w = weights[k + radius] as number;
          r += (srcF[si] as number) * w;
          g += (srcF[si + 1] as number) * w;
          b += (srcF[si + 2] as number) * w;
          a += (srcF[si + 3] as number) * w;
        }
        const di = (row + x) * 4;
        tmpF[di] = r;
        tmpF[di + 1] = g;
        tmpF[di + 2] = b;
        tmpF[di + 3] = a;
      }
    }
    // Vertical pass -> pack back to fp16
    for (let y = 0; y < size; y++) {
      const row = y * size;
      for (let x = 0; x < size; x++) {
        let r = 0;
        let g = 0;
        let b = 0;
        let a = 0;
        for (let k = -radius; k <= radius; k++) {
          const sy = Math.max(0, Math.min(size - 1, y + k));
          const si = (sy * size + x) * 4;
          const w = weights[k + radius] as number;
          r += (tmpF[si] as number) * w;
          g += (tmpF[si + 1] as number) * w;
          b += (tmpF[si + 2] as number) * w;
          a += (tmpF[si + 3] as number) * w;
        }
        const di = faceBase + (row + x) * 4;
        cubeU16[di] = DataUtils.toHalfFloat(r);
        cubeU16[di + 1] = DataUtils.toHalfFloat(g);
        cubeU16[di + 2] = DataUtils.toHalfFloat(b);
        cubeU16[di + 3] = DataUtils.toHalfFloat(a);
      }
    }
  }
}

export async function captureDirectCubeEnvironment(
  host: ThreeDirectKernelHost,
  camera: CubeCamera,
  scene: Scene,
  clearColor: Color,
  clearAlpha: number,
  shadowMapEnabled: boolean,
  sigma = 0,
): Promise<void> {
  if (camera.coordinateSystem !== WebGPUCoordinateSystem) {
    camera.coordinateSystem = WebGPUCoordinateSystem;
    camera.updateCoordinateSystem();
  }
  camera.updateMatrixWorld(true);
  const pos = camera.position;
  const near = camera.children[0] instanceof PerspectiveCamera ? camera.children[0].near : 0.1;
  const rawFar = camera.children[0] instanceof PerspectiveCamera ? camera.children[0].far : 100;
  const far = Math.max(rawFar * 1.05, near + 1);
  const size = Math.max(1, camera.renderTarget.width | 0) || CUBE_CAPTURE_SIZE;
  const faceRt = new RenderTarget(size, size, { type: HalfFloatType });
  const faceCam = new PerspectiveCamera(90, 1, near, far);
  faceCam.position.copy(pos);
  const faceU16Stride = size * size * 4;
  const cubeU16 = new Uint16Array(faceU16Stride * 6);
  const rawFaces: Uint16Array[] = new Array<Uint16Array>(6);
  const acc = { skyR: 0, skyG: 0, skyB: 0, skyN: 0, gndR: 0, gndG: 0, gndB: 0, gndN: 0 };

  try {
    const childCams = camera.children;
    const swapXChildFaces = camera.coordinateSystem === WebGPUCoordinateSystem;
    for (let face = 0; face < 6; face++) {
      // Three.js CubeCamera in WebGPUCoordinateSystem aims childCams[0] at -X and childCams[1]
      // at +X to pair with Three.js's negated-X cubemap sampling. RenderKernel samples standard
      // right-handed WebGPU cubemap faces (+X, -X, +Y, -Y, +Z, -Z), so remap face 0 <-> 1 for
      // the IBL cubemap while preserving Three.js child-camera face indexing for CubeRenderTarget
      // pixel readback (`readRenderTargetPixelsAsync`).
      const childFace = swapXChildFaces ? (face === 0 ? 1 : face === 1 ? 0 : face) : face;
      const rawChild = childCams[childFace];
      const childCam = rawChild instanceof PerspectiveCamera ? rawChild : undefined;
      let activeCam: PerspectiveCamera;
      if (childCam !== undefined) {
        childCam.updateMatrixWorld();
        activeCam = childCam;
      } else {
        const [dir, up] = CUBE_FACE_BASIS[face] as readonly [
          readonly [number, number, number],
          readonly [number, number, number],
        ];
        faceCam.up.set(up[0], up[1], up[2]);
        faceCam.lookAt(pos.x + dir[0], pos.y + dir[1], pos.z + dir[2]);
        faceCam.updateMatrixWorld();
        activeCam = faceCam;
      }
      host.render(scene, activeCam, {
        width: size,
        height: size,
        clearColor,
        clearAlpha,
        toneMapping: NoToneMapping,
        toneMappingExposure: 1,
        shadowMapEnabled: face === 0 && shadowMapEnabled,
        updateMatrices: face === 0,
        renderTarget: faceRt,
        isCubeCapturePass: true,
      });
      const px = (await host.readRenderTargetPixelsAsync(faceRt, 0, 0, size, size)) as Uint16Array;
      rawFaces[childFace] = new Uint16Array(px);
      copyFlippedHalfFace(px, cubeU16, face * faceU16Stride, size);
      accumulateFaceIrradiance(face, size, px, acc);
    }
    if (Number.isFinite(sigma) && sigma > 0) {
      blurCubemapBaseHalfFaces(cubeU16, size, sigma);
    }
    host.registerCubeRenderTargetFaces(camera.renderTarget, size, rawFaces);
    const cubeBytes = new Uint8Array(cubeU16.buffer, cubeU16.byteOffset, cubeU16.byteLength);
    host.registerEnvironmentCubemap(camera.renderTarget.texture, size, cubeBytes);
    const sInv = acc.skyN > 0 ? 1 / acc.skyN : 0;
    const gInv = acc.gndN > 0 ? 1 / acc.gndN : sInv;
    registerDirectEnvironmentIrradiance(
      camera.renderTarget.texture,
      [acc.skyR * sInv, acc.skyG * sInv, acc.skyB * sInv],
      [acc.gndR * gInv, acc.gndG * gInv, acc.gndB * gInv],
    );
  } finally {
    faceRt.dispose();
  }
}
