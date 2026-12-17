import {
  createNativeRenderKernel,
  isNativeRenderKernelAvailable,
} from '@forgeax/engine-render-kernel/native';
import {
  BoxGeometry,
  Color,
  Mesh,
  MeshBasicMaterial,
  NoToneMapping,
  PerspectiveCamera,
  Scene,
} from 'three/src/Three.Core.js';
import {
  cameraPosition,
  exp,
  float,
  fog,
  length,
  max,
  mix,
  oneMinus,
  positionView,
  positionViewDirection,
  positionWorld,
  saturate,
  vec3,
} from 'three/src/Three.TSL.js';
import { describe, expect, it } from 'vitest';
import { patchFogNodeWorldAndViewVaryings } from '../direct/direct-fog-node';
import { WebGPURenderer } from '../index';

function srgbFromLinear(x: number): number {
  const c = Math.max(0, Math.min(1, x));
  const v = c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055;
  return Math.round(v * 255);
}

describe('Direct-kernel scene.fogNode depth reconstruction & parity', () => {
  it('patches bare and prefixed world/view varying identifiers strictly inside fs_main body', () => {
    const sampleWgsl = `
@fragment
fn fs_main( @location( 0 ) v_positionWorld : vec3<f32>,
  @location( 1 ) v_positionView : vec3<f32>,
  @location( 2 ) v_positionViewDirection : vec3<f32> ) -> OutputStruct {
  _fx_recon_view = vec3<f32>(0.0);
  _fx_recon_world = vec3<f32>(0.0);
  let a = v_positionWorld - render.cameraPosition;
  let b = varyings.v_positionWorld.y;
  let c = v_positionView.z;
  let d = normalize(v_positionViewDirection);
  return output;
}
@vertex
fn vs_main(@builtin(vertex_index) idx: u32) -> ForgeaxPostVsOut {
  var v_positionWorld = vec3<f32>(0.0);
  return o;
}`;
    const patched = patchFogNodeWorldAndViewVaryings(sampleWgsl);
    // Signature must stay intact
    expect(patched).toContain('@location( 0 ) v_positionWorld : vec3<f32>');
    expect(patched).toContain('@location( 1 ) v_positionView : vec3<f32>');
    expect(patched).toContain('@location( 2 ) v_positionViewDirection : vec3<f32>');
    // Vertex shader untouched
    expect(patched.slice(patched.indexOf('@vertex'))).toContain('var v_positionWorld =');
    // Fragment body rewritten
    const fsStart = patched.indexOf('{', patched.indexOf('fn fs_main('));
    const fsBody = patched.slice(fsStart, patched.indexOf('@vertex'));
    expect(fsBody).not.toContain('v_positionWorld');
    expect(fsBody).not.toContain('v_positionView');
    expect(fsBody).not.toContain('v_positionViewDirection');
    expect(fsBody).toContain('let a = _fx_recon_world - render.cameraPosition;');
    expect(fsBody).toContain('let b = _fx_recon_world.y;');
    expect(fsBody).toContain('let c = _fx_recon_view.z;');
    expect(fsBody).toContain('let d = normalize((-_fx_recon_view));');
  });

  it('evaluates positionWorld directional + height scene.fogNode accurately far from world origin on GPU', async () => {
    if (!isNativeRenderKernelAvailable()) return;
    const width = 128;
    const height = 128;
    const kernel = createNativeRenderKernel({ width, height }).unwrap();
    const renderer = new WebGPURenderer({
      forgeax: { mode: 'direct-kernel', kernel, headless: true },
      antialias: false,
    });
    try {
      await renderer.init();
      renderer.setSize(width, height, false);
      renderer.toneMapping = NoToneMapping;

      const scene = new Scene();
      scene.background = new Color(0x000000);

      // Place camera far from world origin (500, 5, 500) looking along -Z so any regression that
      // falls back to quad-origin v_positionWorld = (0,0,0) computes ~707m fog on the near box.
      const camX = 500;
      const camY = 5;
      const camZ = 500;
      const camera = new PerspectiveCamera(55, 1, 0.1, 6000);
      camera.position.set(camX, camY, camZ);
      camera.lookAt(camX, camY, camZ - 100);
      camera.updateMatrixWorld(true);

      const fogStart = 20.0;
      const fogDensity = 0.015;
      const fogColorLin: readonly [number, number, number] = [0.1, 0.35, 0.8];

      // PositionWorld-based distance + height fog (no getViewZ call)
      const toFrag = positionWorld.sub(cameraPosition);
      const fDist = length(toFrag);
      const distEff = max(fDist.sub(fogStart), float(0.0));
      const fHeight = float(0.25).add(
        float(0.75).mul(exp(max(positionWorld.y, float(0.0)).mul(-0.08))),
      );
      const fFactor = saturate(oneMinus(exp(distEff.mul(fogDensity).mul(fHeight).negate())));
      const fogCol = vec3(fogColorLin[0], fogColorLin[1], fogColorLin[2]);
      (scene as Scene & { fogNode?: unknown }).fogNode = fog(fogCol, fFactor);

      // Left: near red box at z = camZ - 8 (dist = 8m < fogStart=20m -> ZERO fog!)
      const nearBox = new Mesh(
        new BoxGeometry(3.2, 3.2, 0.2),
        new MeshBasicMaterial({ color: 0xff0000 }),
      );
      nearBox.position.set(camX - 2.6, camY, camZ - 8);
      scene.add(nearBox);

      // Center-bottom: far low red box at z = camZ - 120, y = 2 (strong fog!)
      const farLowBox = new Mesh(
        new BoxGeometry(36, 36, 0.5),
        new MeshBasicMaterial({ color: 0xff0000 }),
      );
      farLowBox.position.set(camX + 26, 2, camZ - 120);
      scene.add(farLowBox);

      // Top-right: far high red box at z = camZ - 120, y = 42 (height falloff -> weaker fog!)
      const farHighBox = new Mesh(
        new BoxGeometry(36, 28, 0.5),
        new MeshBasicMaterial({ color: 0xff0000 }),
      );
      farHighBox.position.set(camX + 26, 42, camZ - 120);
      scene.add(farHighBox);

      // Warm up & read back rendered pixels
      renderer.render(scene, camera);
      const px = await renderer.readRenderTargetPixelsAsync(null as never, 0, 0, width, height);
      expect(px.byteLength).toBe(width * height * 4);
      expect(renderer.getCompatibilityDiagnostics().issues).toEqual([]);

      const sampleRgb = (nx: number, ny: number): readonly [number, number, number] => {
        const x = Math.max(0, Math.min(width - 1, Math.round(nx * (width - 1))));
        const y = Math.max(0, Math.min(height - 1, Math.round(ny * (height - 1))));
        const off = (y * width + x) * 4;
        return [px[off] ?? 0, px[off + 1] ?? 0, px[off + 2] ?? 0];
      };

      // Near box (left center): dist ~8.4m < 20m -> MUST stay pure red (no origin-distance fog!)
      const nearRgb = sampleRgb(0.22, 0.5);
      expect(nearRgb[0]).toBeGreaterThanOrEqual(248);
      expect(nearRgb[1]).toBeLessThanOrEqual(6);
      expect(nearRgb[2]).toBeLessThanOrEqual(6);

      // Far low box (right lower): dist ~122m, y ~2m -> strong blue fog
      const farLowRgb = sampleRgb(0.72, 0.54);
      const expectedLowF =
        1 - Math.exp(-(122 - fogStart) * fogDensity * (0.25 + 0.75 * Math.exp(-2 * 0.08)));
      const expLowR = srgbFromLinear((1 - expectedLowF) * 1.0 + expectedLowF * fogColorLin[0]);
      const expLowB = srgbFromLinear((1 - expectedLowF) * 0.0 + expectedLowF * fogColorLin[2]);
      expect(Math.abs(farLowRgb[0] - expLowR)).toBeLessThanOrEqual(16);
      expect(Math.abs(farLowRgb[2] - expLowB)).toBeLessThanOrEqual(16);

      // Far high box (right upper): dist ~128m, y ~42m -> height falloff makes fog noticeably weaker
      const farHighRgb = sampleRgb(0.72, 0.22);
      expect(farHighRgb[0]).toBeGreaterThan(farLowRgb[0] + 15);
      expect(farHighRgb[2]).toBeLessThan(farLowRgb[2] - 15);

      // Sky background (top-left corner, depth=1.0): MUST stay pure black (unfogged!)
      const skyRgb = sampleRgb(0.05, 0.05);
      expect(skyRgb[0]).toBeLessThanOrEqual(2);
      expect(skyRgb[1]).toBeLessThanOrEqual(2);
      expect(skyRgb[2]).toBeLessThanOrEqual(2);

      // Also smoke-test positionView + positionViewDirection fogNode compiles & renders cleanly
      const viewFogFactor = saturate(
        positionView.z.negate().div(80.0).mul(positionViewDirection.z.abs().max(0.5)),
      );
      (scene as Scene & { fogNode?: unknown }).fogNode = fog(
        mix(vec3(0.1, 0.2, 0.3), vec3(0.3, 0.4, 0.5), float(0.5)),
        viewFogFactor,
      );
      renderer.render(scene, camera);
      await renderer.waitForGPU();
      expect(renderer.getCompatibilityDiagnostics().issues).toEqual([]);
    } finally {
      renderer.dispose();
      kernel.dispose();
    }
  });
});
