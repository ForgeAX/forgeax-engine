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

const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));
const SPHERICAL_BLUR_SAMPLES = 20;

function cubeDirFromFaceUv(face: number, u: number, v: number, out: Float64Array): void {
  let x = 0;
  let y = 0;
  let z = 0;
  if (face === 0) {
    x = 1;
    y = -v;
    z = -u;
  } else if (face === 1) {
    x = -1;
    y = -v;
    z = u;
  } else if (face === 2) {
    x = u;
    y = 1;
    z = v;
  } else if (face === 3) {
    x = u;
    y = -1;
    z = -v;
  } else if (face === 4) {
    x = u;
    y = -v;
    z = 1;
  } else {
    x = -u;
    y = -v;
    z = -1;
  }
  const inv = 1 / Math.hypot(x, y, z);
  out[0] = x * inv;
  out[1] = y * inv;
  out[2] = z * inv;
}

function sampleCubeBilinear(
  src: Float32Array,
  size: number,
  dx: number,
  dy: number,
  dz: number,
  weight: number,
  acc: Float64Array,
): void {
  const ax = Math.abs(dx);
  const ay = Math.abs(dy);
  const az = Math.abs(dz);
  let face = 0;
  let u = 0;
  let v = 0;
  if (ax >= ay && ax >= az) {
    const inv = 1 / Math.max(ax, 1e-12);
    if (dx >= 0) {
      face = 0;
      u = -dz * inv;
      v = -dy * inv;
    } else {
      face = 1;
      u = dz * inv;
      v = -dy * inv;
    }
  } else if (ay >= ax && ay >= az) {
    const inv = 1 / Math.max(ay, 1e-12);
    if (dy >= 0) {
      face = 2;
      u = dx * inv;
      v = dz * inv;
    } else {
      face = 3;
      u = dx * inv;
      v = -dz * inv;
    }
  } else {
    const inv = 1 / Math.max(az, 1e-12);
    if (dz >= 0) {
      face = 4;
      u = dx * inv;
      v = -dy * inv;
    } else {
      face = 5;
      u = -dx * inv;
      v = -dy * inv;
    }
  }
  const maxIdx = size - 1;
  let fx = (u * 0.5 + 0.5) * size - 0.5;
  let fy = (v * 0.5 + 0.5) * size - 0.5;
  if (fx < 0) fx = 0;
  else if (fx > maxIdx) fx = maxIdx;
  if (fy < 0) fy = 0;
  else if (fy > maxIdx) fy = maxIdx;
  const x0 = fx | 0;
  const y0 = fy | 0;
  const x1 = x0 < maxIdx ? x0 + 1 : maxIdx;
  const y1 = y0 < maxIdx ? y0 + 1 : maxIdx;
  const tx = fx - x0;
  const ty = fy - y0;
  const itx = 1 - tx;
  const ity = 1 - ty;
  const w00 = itx * ity * weight;
  const w10 = tx * ity * weight;
  const w01 = itx * ty * weight;
  const w11 = tx * ty * weight;
  const fBase = face * size * size * 3;
  const r0 = fBase + y0 * size * 3;
  const r1 = fBase + y1 * size * 3;
  const i00 = r0 + x0 * 3;
  const i10 = r0 + x1 * 3;
  const i01 = r1 + x0 * 3;
  const i11 = r1 + x1 * 3;
  acc[0] =
    (acc[0] as number) +
    (src[i00] as number) * w00 +
    (src[i10] as number) * w10 +
    (src[i01] as number) * w01 +
    (src[i11] as number) * w11;
  acc[1] =
    (acc[1] as number) +
    (src[i00 + 1] as number) * w00 +
    (src[i10 + 1] as number) * w10 +
    (src[i01 + 1] as number) * w01 +
    (src[i11 + 1] as number) * w11;
  acc[2] =
    (acc[2] as number) +
    (src[i00 + 2] as number) * w00 +
    (src[i10 + 2] as number) * w10 +
    (src[i01 + 2] as number) * w01 +
    (src[i11 + 2] as number) * w11;
}

export function blurCubemapBaseHalfFaces(cubeU16: Uint16Array, size: number, sigma: number): void {
  // Match Three.js 0.187 PMREMGenerator._blur + sphericalGaussianBlur (PMREMUtils.js:28-63):
  // 2-pass spherical Gaussian blur with sigmaPass = min(sigma, PI) / sqrt(2), 20 golden-angle
  // inverse-CDF samples truncated at 3*sigmaPass, seamless across all 6 cube faces.
  const sigmaPass = Math.min(sigma, Math.PI) / Math.SQRT2;
  if (!(sigmaPass > 1e-6)) return;
  const thetaMax = Math.min(sigmaPass * 3, Math.PI);
  const truncation = 1 - Math.exp((-0.5 * thetaMax * thetaMax) / (sigmaPass * sigmaPass));
  const cosTheta = new Float64Array(SPHERICAL_BLUR_SAMPLES);
  const sinTheta = new Float64Array(SPHERICAL_BLUR_SAMPLES);
  const cosPhi = new Float64Array(SPHERICAL_BLUR_SAMPLES);
  const sinPhi = new Float64Array(SPHERICAL_BLUR_SAMPLES);
  const weights = new Float64Array(SPHERICAL_BLUR_SAMPLES);
  let wSum = 0;
  for (let i = 0; i < SPHERICAL_BLUR_SAMPLES; i++) {
    const stratum = (i + 0.5) / SPHERICAL_BLUR_SAMPLES;
    const theta = sigmaPass * Math.sqrt(-2 * Math.log(Math.max(1 - stratum * truncation, 1e-12)));
    const phi = i * GOLDEN_ANGLE;
    cosTheta[i] = Math.cos(theta);
    sinTheta[i] = Math.sin(theta);
    cosPhi[i] = Math.cos(phi);
    sinPhi[i] = Math.sin(phi);
    const w = theta > 1e-6 ? Math.sin(theta) / theta : 1;
    weights[i] = w;
    wSum += w;
  }
  const invW = wSum > 1e-12 ? 1 / wSum : 1;

  const totalTexels = 6 * size * size;
  let srcRgb = new Float32Array(totalTexels * 3);
  let dstRgb = new Float32Array(totalTexels * 3);
  for (let i = 0; i < totalTexels; i++) {
    const si = i * 4;
    const di = i * 3;
    srcRgb[di] = halfToFloat(cubeU16[si] ?? 0);
    srcRgb[di + 1] = halfToFloat(cubeU16[si + 1] ?? 0);
    srcRgb[di + 2] = halfToFloat(cubeU16[si + 2] ?? 0);
  }

  const dir = new Float64Array(3);
  const acc = new Float64Array(3);
  const invSize = 2 / size;
  const faceRgbStride = size * size * 3;

  for (let pass = 0; pass < 2; pass++) {
    for (let face = 0; face < 6; face++) {
      const fBase = face * faceRgbStride;
      for (let y = 0; y < size; y++) {
        const v = (y + 0.5) * invSize - 1;
        const rowBase = fBase + y * size * 3;
        for (let x = 0; x < size; x++) {
          const u = (x + 0.5) * invSize - 1;
          cubeDirFromFaceUv(face, u, v, dir);
          const nx = dir[0] as number;
          const ny = dir[1] as number;
          const nz = dir[2] as number;
          // Tangent basis matching Three.js sphericalGaussianBlur
          let tx = 0;
          let ty = 0;
          let tz = 0;
          if (Math.abs(nz) < 0.999) {
            // cross((0,0,1), N) = (-ny, nx, 0)
            const invT = 1 / Math.hypot(-ny, nx);
            tx = -ny * invT;
            ty = nx * invT;
            tz = 0;
          } else {
            // cross((1,0,0), N) = (0, -nz, ny)
            const invT = 1 / Math.hypot(-nz, ny);
            tx = 0;
            ty = -nz * invT;
            tz = ny * invT;
          }
          // bitangent = cross(N, T)
          const bx = ny * tz - nz * ty;
          const by = nz * tx - nx * tz;
          const bz = nx * ty - ny * tx;

          acc[0] = 0;
          acc[1] = 0;
          acc[2] = 0;
          for (let i = 0; i < SPHERICAL_BLUR_SAMPLES; i++) {
            const ct = cosTheta[i] as number;
            const st = sinTheta[i] as number;
            const cp = cosPhi[i] as number;
            const sp = sinPhi[i] as number;
            const ox = tx * cp + bx * sp;
            const oy = ty * cp + by * sp;
            const oz = tz * cp + bz * sp;
            sampleCubeBilinear(
              srcRgb,
              size,
              nx * ct + ox * st,
              ny * ct + oy * st,
              nz * ct + oz * st,
              weights[i] as number,
              acc,
            );
          }
          const di = rowBase + x * 3;
          dstRgb[di] = (acc[0] as number) * invW;
          dstRgb[di + 1] = (acc[1] as number) * invW;
          dstRgb[di + 2] = (acc[2] as number) * invW;
        }
      }
    }
    const tmp = srcRgb;
    srcRgb = dstRgb;
    dstRgb = tmp;
  }

  for (let i = 0; i < totalTexels; i++) {
    const si = i * 3;
    const di = i * 4;
    cubeU16[di] = DataUtils.toHalfFloat(srcRgb[si] as number);
    cubeU16[di + 1] = DataUtils.toHalfFloat(srcRgb[si + 1] as number);
    cubeU16[di + 2] = DataUtils.toHalfFloat(srcRgb[si + 2] as number);
    cubeU16[di + 3] = 0x3c00;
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
    const useNativePrefilter = host.supportsNativeEnvPrefilter === true;
    const blurSigma = Number.isFinite(sigma) && sigma > 0 ? sigma : 0;
    if (blurSigma > 0 && !useNativePrefilter) {
      blurCubemapBaseHalfFaces(cubeU16, size, blurSigma);
    }
    host.registerCubeRenderTargetFaces(camera.renderTarget, size, rawFaces);
    const cubeBytes = new Uint8Array(cubeU16.buffer, cubeU16.byteOffset, cubeU16.byteLength);
    host.registerEnvironmentCubemap(
      camera.renderTarget.texture,
      size,
      cubeBytes,
      useNativePrefilter ? blurSigma : 0,
    );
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
