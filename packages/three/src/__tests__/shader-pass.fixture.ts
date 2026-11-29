import * as THREE from '@forgeax/engine/three';
import { EffectComposer } from '@forgeax/engine/three/addons/postprocessing/EffectComposer.js';
import { OutputPass } from '@forgeax/engine/three/addons/postprocessing/OutputPass.js';
import { RenderPass } from '@forgeax/engine/three/addons/postprocessing/RenderPass.js';
import { ShaderPass } from '@forgeax/engine/three/addons/postprocessing/ShaderPass.js';
import type { Renderer } from '@forgeax/engine-render';
import { decodeImage, toRgba8 } from '@forgeax/engine-rhi-debug';
import { expect } from 'vitest';

const SIZE = 64;
const value = <T>(result: { ok: true; value: T } | { ok: false; error: unknown }): T => {
  if (!result.ok) throw result.error;
  return result.value;
};
const vertexShader =
  'varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }';

/** WebGL-authored ShaderPass fragments run untouched on both sides of the output transform. */
export async function verifyShaderPass(renderer: THREE.WebGPURenderer) {
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 100);
  camera.position.z = 2;
  const geometry = new THREE.PlaneGeometry(4, 4);
  const material = new THREE.MeshBasicMaterial({ color: new THREE.Color(0.25, 0.125, 0.0625) });
  scene.add(new THREE.Mesh(geometry, material));
  // Linear HDR: gain, a red band in the top quarter by vUv, a blue band in the
  // bottom quarter by gl_FragCoord. Both GLSL origins are the bottom-left corner.
  // A float array uniform: the compiler stores each element in a 16-byte slot.
  const gain = { value: [1.5, 0.5] };
  const band = { value: 0.5 };
  const grade = new ShaderPass({
    uniforms: { tDiffuse: { value: null }, gain, band },
    vertexShader,
    fragmentShader: `precision highp float;
      uniform sampler2D tDiffuse; uniform float gain[2]; uniform float band; varying vec2 vUv;
      float total(){ float sum = 0.0; for (int i = 0; i < 2; i++) sum += gain[i]; return sum; }
      void main(){ vec4 c = texture2D(tDiffuse, vUv) * total(); // sampled upright
        c.r += step(0.75, vUv.y) * band;
        c.b += step(gl_FragCoord.y, 16.0) * band;
        gl_FragColor = c; }`,
  });
  // Display-encoded: invert.
  const invert = new ShaderPass({
    uniforms: { tDiffuse: { value: null } },
    vertexShader,
    fragmentShader:
      'uniform sampler2D tDiffuse; varying vec2 vUv; void main(){ gl_FragColor = vec4(1.0 - texture2D(tDiffuse, vUv).rgb, 1.0); }',
  });
  invert.enabled = false;
  const broken = new ShaderPass({
    uniforms: {},
    vertexShader,
    fragmentShader: 'void main(){ gl_FragColor = vec4(undeclared); }',
  });
  const composer = new EffectComposer(renderer);
  const output = new OutputPass();
  composer.addPass(new RenderPass(scene, camera));
  composer.addPass(grade);
  composer.addPass(output);
  composer.addPass(invert);
  const draw = async () => {
    for (let attempt = 0; attempt < 16; attempt++) {
      composer.render();
      const receipt = renderer.inspect().receipt;
      if (receipt === undefined) throw new Error('missing composer receipt');
      value(await receipt.completed);
      if (receipt.presentation === 'ready') return;
      if (receipt.preparationCompleted !== undefined) value(await receipt.preparationCompleted);
    }
    throw new Error('composer did not present');
  };
  /** A pass joins the chain once its program and pipeline exist; frames present meanwhile. */
  const settle = async (linear: number, encoded: number) => {
    for (let attempt = 0; attempt < 400; attempt++) {
      await draw();
      const names = renderer.inspect().renderer.perFramePassNames;
      const count = (prefix: string) => names.filter((name) => name.startsWith(prefix)).length;
      if (count('hdr-output-effect-') === linear && count('encoded-output-effect-') === encoded)
        return;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error(`fullscreen chain did not settle at ${linear} + ${encoded} passes`);
  };
  const pixels = async () => {
    const native = (Reflect.get(renderer, 'runtime') as { readonly native: Renderer }).native;
    const requested = native.requestObservation?.(['final-display']);
    if (requested === undefined) throw new Error('missing native output observation');
    value(requested);
    await draw();
    const frame = THREE.readThreeFrame(renderer);
    if (frame === undefined) throw new Error('missing composer frame');
    const capture = value(await frame.observe({ include: ['final-display'] }));
    const image = capture.observations?.find((entry) => entry.domain === 'final-display');
    if (image === undefined) throw new Error('missing display pixels');
    const rgba = toRgba8(decodeImage(image.bytes, image.metadata).unwrap());
    // Image rows run from the top.
    return (row: number) =>
      Array.from(rgba.subarray((row * SIZE + 32) * 4, (row * SIZE + 32) * 4 + 3));
  };
  const near = (actual: readonly number[] | undefined, expected: readonly number[]) => {
    expect(actual).toHaveLength(3);
    actual?.forEach((value, index) => {
      expect(Math.abs(value - (expected[index] ?? 0))).toBeLessThanOrEqual(3);
    });
  };
  try {
    await renderer.init();
    for (let frame = 0; frame < 60; frame++) await draw();
    await settle(1, 0);
    // sRGB of linear 0.5 / 0.25 / 0.125 is 188 / 137 / 99; of 0.625 it is 207.
    let at = await pixels();
    near(at(32), [188, 137, 99]);
    near(at(4), [255, 137, 99]);
    near(at(60), [188, 137, 207]);
    // ShaderPass clones its uniforms; the live values are the pass's own.
    Object.assign(grade.uniforms.gain ?? gain, { value: [0.75, 0.25] });
    Object.assign(grade.uniforms.band ?? band, { value: 0 });
    at = await pixels();
    near(at(32), [137, 99, 71]);
    near(at(4), [137, 99, 71]);
    invert.enabled = true;
    await settle(1, 1);
    at = await pixels();
    near(at(32), [255 - 137, 255 - 99, 255 - 71]);
    grade.enabled = false;
    invert.enabled = false;
    await settle(0, 0);
    at = await pixels();
    near(at(32), [137, 99, 71]);
    // A fragment the translator rejects is reported, never omitted forever.
    composer.insertPass(broken, 1);
    await expect(settle(1, 0)).rejects.toThrow(/ShaderPass fragment shader/);
  } finally {
    composer.dispose();
    for (const pass of [grade, invert, broken, output]) pass.dispose();
    geometry.dispose();
    material.dispose();
  }
}
