import {
  createNativeRenderKernel,
  isNativeRenderKernelAvailable,
} from '@forgeax/engine-render-kernel/native';
import { describe, expect, it } from 'vitest';
import { extractDirectEnvironmentTexture } from '../direct/direct-camera-env';
import {
  DataTexture,
  EquirectangularReflectionMapping,
  Euler,
  FloatType,
  LinearSRGBColorSpace,
  Matrix4,
  Mesh,
  MeshStandardMaterial,
  NoToneMapping,
  OrthographicCamera,
  RGBAFormat,
  Scene,
  SphereGeometry,
  Vector3,
  WebGPURenderer,
} from '../index';

function makeAzimuthEquirect(): DataTexture {
  const w = 64;
  const h = 32;
  const data = new Float32Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const u = (x + 0.5) / w;
      const theta = (u - 0.5) * Math.PI * 2;
      let r = 0.1;
      let g = 0.1;
      let b = 0.1;
      if (theta >= -Math.PI / 4 && theta < Math.PI / 4) {
        r = 2.0;
        g = 0.1;
        b = 0.1;
      } else if (theta >= Math.PI / 4 && theta < (3 * Math.PI) / 4) {
        r = 0.1;
        g = 2.0;
        b = 0.1;
      } else if (theta >= (-3 * Math.PI) / 4 && theta < -Math.PI / 4) {
        r = 0.1;
        g = 0.2;
        b = 2.0;
      } else {
        r = 2.0;
        g = 1.8;
        b = 0.1;
      }
      const idx = (y * w + x) * 4;
      data[idx] = r;
      data[idx + 1] = g;
      data[idx + 2] = b;
      data[idx + 3] = 1.0;
    }
  }
  const tex = new DataTexture(data, w, h, RGBAFormat, FloatType);
  tex.mapping = EquirectangularReflectionMapping;
  tex.colorSpace = LinearSRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

function sampleCenter(pixels: Uint8Array, w: number, h: number): readonly [number, number, number] {
  const idx = (Math.floor(h / 2) * w + Math.floor(w / 2)) * 4;
  return [pixels[idx] ?? 0, pixels[idx + 1] ?? 0, pixels[idx + 2] ?? 0];
}

describe('Direct-Kernel scene.environmentRotation parity', () => {
  it('extracts identity as undefined and non-zero Euler rotations as exact transposed Three.js matrix', () => {
    const scene = new Scene();
    scene.environment = makeAzimuthEquirect();

    const idInfo = extractDirectEnvironmentTexture(scene);
    expect(idInfo.rotationRows).toBeUndefined();
    expect(idInfo.rotationKey).toBeUndefined();

    const euler = new Euler(0.45, Math.PI / 2, -0.3, 'YXZ');
    scene.environmentRotation.copy(euler);
    const rotInfo = extractDirectEnvironmentTexture(scene);
    expect(rotInfo.rotationRows).toBeDefined();
    expect(rotInfo.rotationKey).toBeDefined();

    const expected = new Matrix4().makeRotationFromEuler(euler).transpose();
    const probe = new Vector3(0.3, -0.5, 0.8).normalize();
    const viaExpected = probe.clone().applyMatrix4(expected);
    const rows = rotInfo.rotationRows as NonNullable<typeof rotInfo.rotationRows>;
    const viaRows = new Vector3(
      rows[0] * probe.x + rows[1] * probe.y + rows[2] * probe.z,
      rows[3] * probe.x + rows[4] * probe.y + rows[5] * probe.z,
      rows[6] * probe.x + rows[7] * probe.y + rows[8] * probe.z,
    );
    expect(viaRows.distanceTo(viaExpected)).toBeLessThan(1e-5);

    // A -> B -> A reset back to identity
    scene.environmentRotation.set(0, 0, 0, 'XYZ');
    const resetInfo = extractDirectEnvironmentTexture(scene);
    expect(resetInfo.rotationRows).toBeUndefined();

    // Full 2*PI rotation collapses to identity fast-path
    scene.environmentRotation.set(0, Math.PI * 2, 0, 'XYZ');
    expect(extractDirectEnvironmentTexture(scene).rotationRows).toBeUndefined();
  });

  it('rotates GPU IBL cubemap across 0, +90/-90/180 Y, +90/-90 X, and A->B->A reset on Metal GPU', async () => {
    if (!isNativeRenderKernelAvailable()) return;
    const w = 64;
    const h = 64;
    const kernel = createNativeRenderKernel({ width: w, height: h }).unwrap();
    const renderer = new WebGPURenderer({
      forgeax: { mode: 'direct-kernel', kernel, headless: true },
    });
    try {
      await renderer.init();
      renderer.setSize(w, h, false);
      renderer.toneMapping = NoToneMapping;
      renderer.toneMappingExposure = 1.0;

      // 6-face directional equirectangular map: +X Red, -X Yellow, +Y Cyan, -Y Magenta, +Z Green, -Z Blue
      const ew = 64;
      const eh = 32;
      const edata = new Float32Array(ew * eh * 4);
      for (let y = 0; y < eh; y++) {
        const phi = Math.PI * (1 - (y + 0.5) / eh);
        const sinP = Math.sin(phi);
        const cosP = Math.cos(phi);
        for (let x = 0; x < ew; x++) {
          const theta = ((x + 0.5) / ew - 0.5) * Math.PI * 2;
          const dx = sinP * Math.cos(theta);
          const dy = cosP;
          const dz = sinP * Math.sin(theta);
          const ax = Math.abs(dx);
          const ay = Math.abs(dy);
          const az = Math.abs(dz);
          let r = 0.1;
          let g = 0.1;
          let b = 0.1;
          if (ax >= ay && ax >= az) {
            r = 2.0;
            g = dx >= 0 ? 0.1 : 2.0;
          } else if (ay >= ax && ay >= az) {
            r = dy >= 0 ? 0.1 : 2.0;
            g = dy >= 0 ? 2.0 : 0.1;
            b = 2.0;
          } else {
            g = dz >= 0 ? 2.0 : 0.2;
            b = dz >= 0 ? 0.1 : 2.0;
          }
          const idx = (y * ew + x) * 4;
          edata[idx] = r;
          edata[idx + 1] = g;
          edata[idx + 2] = b;
          edata[idx + 3] = 1.0;
        }
      }
      const envTex = new DataTexture(edata, ew, eh, RGBAFormat, FloatType);
      envTex.mapping = EquirectangularReflectionMapping;
      envTex.colorSpace = LinearSRGBColorSpace;
      envTex.needsUpdate = true;

      const scene = new Scene();
      scene.environment = envTex;
      scene.environmentIntensity = 1.0;
      const sphere = new Mesh(
        new SphereGeometry(1.5, 32, 24),
        new MeshStandardMaterial({ color: 0xffffff, metalness: 1.0, roughness: 0.04 }),
      );
      scene.add(sphere);
      const cam = new OrthographicCamera(-2, 2, 2, -2, 0.1, 20);
      cam.position.set(0, 0, 10);
      cam.lookAt(0, 0, 0);

      // 0 deg: center (+Z) -> Green
      scene.environmentRotation.set(0, 0, 0);
      const [r0, g0, b0] = sampleCenter(
        (await renderer.renderAndReadbackDirect(scene, cam)).pixels,
        w,
        h,
      );
      expect(g0).toBeGreaterThan(200);
      expect(r0).toBeLessThan(120);
      expect(b0).toBeLessThan(120);

      // +90 deg Y: R_y(+90)^T * (+Z) = -X -> Yellow
      scene.environmentRotation.set(0, Math.PI / 2, 0);
      const [rp, gp, bp] = sampleCenter(
        (await renderer.renderAndReadbackDirect(scene, cam)).pixels,
        w,
        h,
      );
      expect(rp).toBeGreaterThan(200);
      expect(gp).toBeGreaterThan(200);
      expect(bp).toBeLessThan(120);

      // -90 deg Y: R_y(-90)^T * (+Z) = +X -> Red
      scene.environmentRotation.set(0, -Math.PI / 2, 0);
      const [rn, gn, bn] = sampleCenter(
        (await renderer.renderAndReadbackDirect(scene, cam)).pixels,
        w,
        h,
      );
      expect(rn).toBeGreaterThan(200);
      expect(gn).toBeLessThan(120);
      expect(bn).toBeLessThan(120);

      // 180 deg Y: R_y(180)^T * (+Z) = -Z -> Blue
      scene.environmentRotation.set(0, Math.PI, 0);
      const [r180, g180, b180] = sampleCenter(
        (await renderer.renderAndReadbackDirect(scene, cam)).pixels,
        w,
        h,
      );
      expect(b180).toBeGreaterThan(200);
      expect(r180).toBeLessThan(120);
      expect(g180).toBeLessThan(150);

      // +90 deg X (pitch): R_x(+90)^T * (+Z) = +Y -> Cyan (verifies +Y/-Y cubemap faces)
      scene.environmentRotation.set(Math.PI / 2, 0, 0);
      const [rxp, gxp, bxp] = sampleCenter(
        (await renderer.renderAndReadbackDirect(scene, cam)).pixels,
        w,
        h,
      );
      expect(rxp).toBeLessThan(120);
      expect(gxp).toBeGreaterThan(200);
      expect(bxp).toBeGreaterThan(200);

      // -90 deg X (pitch): R_x(-90)^T * (+Z) = -Y -> Magenta
      scene.environmentRotation.set(-Math.PI / 2, 0, 0);
      const [rxn, gxn, bxn] = sampleCenter(
        (await renderer.renderAndReadbackDirect(scene, cam)).pixels,
        w,
        h,
      );
      expect(rxn).toBeGreaterThan(200);
      expect(gxn).toBeLessThan(120);
      expect(bxn).toBeGreaterThan(200);

      // A -> B -> A reset back to 0 deg -> Green again (zero drift)
      scene.environmentRotation.set(0, 0, 0);
      const [ra, ga, ba] = sampleCenter(
        (await renderer.renderAndReadbackDirect(scene, cam)).pixels,
        w,
        h,
      );
      expect(ga).toBeGreaterThan(200);
      expect(ra).toBeLessThan(120);
      expect(ba).toBeLessThan(120);
    } finally {
      await renderer.dispose();
      kernel.dispose();
    }
  });
});
