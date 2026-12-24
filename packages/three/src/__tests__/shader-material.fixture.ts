import * as THREE from '@forgeax/engine/three';
import { decodeImage, toRgba8 } from '@forgeax/engine-rhi-debug';
import { expect } from 'vitest';

const SIZE = 64;
const value = <T>(result: { ok: true; value: T } | { ok: false; error: unknown }): T => {
  if (!result.ok) throw result.error;
  return result.value;
};

/** A WebGL-authored mesh ShaderMaterial draws untouched, among stock materials. */
export async function verifyShaderMaterial(renderer: THREE.WebGPURenderer) {
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(90, 1, 0.1, 100);
  camera.position.z = 1;
  // A unit quad filling the view. The program shades the half above its
  // middle by `tint * gain`, and the half below by the view-space normal.
  const geometry = new THREE.PlaneGeometry(2, 2);
  const gain = { value: 1 };
  const shift = { value: new THREE.Vector2(0, 0) };
  const textured = { value: false };
  const scale = { value: 1 };
  // Rows from the bottom, as GLSL reads them: red, green / blue, white.
  const map = new THREE.DataTexture(
    new Uint8Array([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255]),
    2,
    2,
  );
  map.needsUpdate = true;
  const material = new THREE.ShaderMaterial({
    uniforms: {
      tint: { value: new THREE.Color(0.5, 0.25, 0.125) },
      gain,
      shift,
      textured,
      scale,
      map: { value: map },
    },
    vertexShader: `uniform vec2 shift; varying vec2 vUv; varying vec3 vNormal;
      void main(){ vUv = uv; vNormal = normalMatrix * normal;
        vec4 world = modelMatrix * vec4(position, 1.0); world.xy += shift;
        gl_Position = projectionMatrix * viewMatrix * world; }`,
    fragmentShader: `uniform vec3 tint; uniform float gain; uniform bool textured; uniform int scale;
      uniform sampler2D map; varying vec2 vUv; varying vec3 vNormal;
      void main(){ vec3 upper = tint * gain; vec3 lower = normalize(vNormal) * 0.5;
        if (textured) lower = texture2D(map, vUv).rgb * float(scale);
        if (gl_FragCoord.y < 4.0) lower = vec3(1.0, 0.0, 1.0);
        gl_FragColor = vec4(mix(lower, upper, step(0.5, vUv.y)), 1.0); }`,
  });
  const mesh = new THREE.Mesh(geometry, material);
  scene.add(mesh);
  // A stock quad nearer the camera over the left quarter: depth agrees between the two.
  const cover = new THREE.Mesh(
    new THREE.PlaneGeometry(0.5, 2),
    new THREE.MeshBasicMaterial({ color: new THREE.Color(0, 0.5, 0) }),
  );
  cover.position.set(-0.75, 0, 0.25);
  cover.scale.setScalar(0.75);
  scene.add(cover);
  const broken = new THREE.ShaderMaterial({
    vertexShader: 'void main(){ gl_Position = vec4(position, 1.0); }',
    fragmentShader: 'void main(){ gl_FragColor = vec4(undeclared); }',
  });
  const draw = async () => {
    for (let attempt = 0; attempt < 16; attempt++) {
      renderer.render(scene, camera);
      const receipt = renderer.inspect().receipt;
      if (receipt === undefined) throw new Error('missing receipt');
      value(await receipt.completed);
      if (receipt.presentation === 'ready') return;
      if (receipt.preparationCompleted !== undefined) value(await receipt.preparationCompleted);
    }
    throw new Error('scene did not present');
  };
  const pixels = async () => {
    await draw();
    const directHost = Reflect.get(renderer, 'directHost') as
      | {
          readbackLastDisplay(): Promise<
            { pixels: Uint8Array; width: number; height: number; format: string } | undefined
          >;
        }
      | undefined;
    const rb = await directHost?.readbackLastDisplay();
    if (rb === undefined) throw new Error('missing display pixels');
    const rgba = toRgba8(
      decodeImage(rb.pixels, {
        width: rb.width,
        height: rb.height,
        format: rb.format as 'rgba8unorm' | 'bgra8unorm',
        bytesPerRow: rb.width * 4,
      }).unwrap(),
    );
    // Image rows run from the top.
    return (column: number, row: number) =>
      Array.from(rgba.subarray((row * SIZE + column) * 4, (row * SIZE + column) * 4 + 3));
  };
  const near = (actual: readonly number[] | undefined, expected: readonly number[]) => {
    expect(actual).toHaveLength(3);
    actual?.forEach((value, index) => {
      expect(
        Math.abs(value - (expected[index] ?? 0)),
        `${actual} vs ${expected}`,
      ).toBeLessThanOrEqual(3);
    });
  };
  /** The object joins the frame once its program has compiled. */
  const settle = async (drawn: (at: Awaited<ReturnType<typeof pixels>>) => boolean) => {
    for (let attempt = 0; attempt < 400; attempt++) {
      const at = await pixels();
      if (drawn(at)) return at;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error('ShaderMaterial did not join the frame');
  };
  try {
    await renderer.init();
    for (let frame = 0; frame < 60; frame++) await draw();
    // sRGB of linear 0.5 / 0.25 / 0.125 is 188 / 137 / 99.
    let at = await settle((at) => (at(48, 8)[0] ?? 0) > 100);
    near(at(48, 8), [188, 137, 99]);
    // The view-space normal of a camera-facing quad is +Z: linear (0, 0, 0.5).
    near(at(48, 56), [0, 0, 188]);
    // The nearer stock quad covers the left quarter; linear 0.5 green.
    near(at(4, 8), [0, 188, 0]);
    near(at(4, 56), [0, 188, 0]);
    // gl_FragCoord rises from the bottom row of the target.
    near(at(48, 62), [255, 0, 255]);
    // Uniforms are read each frame.
    gain.value = 0.5;
    at = await pixels();
    near(at(48, 8), [137, 99, 71]);
    // The object's own matrix moves it: a quarter turn carries the upper half to the left.
    mesh.rotation.z = Math.PI / 2;
    at = await pixels();
    near(at(20, 32), [137, 99, 71]);
    near(at(44, 32), [0, 0, 188]);
    mesh.rotation.z = 0;
    // A bool and an int uniform select a texture read; its first row is the bottom one.
    textured.value = true;
    cover.visible = false;
    at = await pixels();
    near(at(16, 48), [255, 0, 0]);
    near(at(48, 48), [0, 255, 0]);
    scale.value = 0;
    at = await pixels();
    near(at(48, 48), [0, 0, 0]);
    textured.value = false;
    // Half a unit right in world space, a quarter of the 2-unit view: background on the left edge.
    shift.value.set(1, 0);
    cover.visible = false;
    at = await pixels();
    near(at(8, 8), [0, 0, 0]);
    near(at(56, 8), [137, 99, 71]);
    // Same-material A -> B -> A edit via needsUpdate while unrelated stock draws survive.
    shift.value.set(0, 0);
    cover.visible = true;
    const originalFragment = material.fragmentShader;
    material.fragmentShader = `uniform vec3 tint; uniform float gain;
      varying vec2 vUv; varying vec3 vNormal;
      void main(){ vec3 swapped = vec3(tint.b, tint.g, tint.r) * gain;
        gl_FragColor = vec4(swapped, 1.0); }`;
    material.needsUpdate = true;
    at = await settle((px) => (px(48, 8)[2] ?? 0) > 120 && (px(48, 8)[0] ?? 0) < 90);
    near(at(48, 8), [71, 99, 137]);
    near(at(4, 8), [0, 188, 0]);
    material.fragmentShader = originalFragment;
    material.needsUpdate = true;
    at = await settle((px) => (px(48, 8)[0] ?? 0) > 120 && (px(48, 8)[2] ?? 0) < 90);
    near(at(48, 8), [137, 99, 71]);
    near(at(4, 8), [0, 188, 0]);
    // A program the compiler rejects is reported from the frame that would draw it.
    mesh.material = broken;
    await expect(settle(() => false)).rejects.toThrow(/ShaderMaterial/);
    // Recovery: restoring a valid material resumes rendering cleanly alongside unrelated draws.
    mesh.material = material;
    at = await settle((px) => (px(48, 8)[0] ?? 0) > 120);
    near(at(48, 8), [137, 99, 71]);
    near(at(4, 8), [0, 188, 0]);
  } finally {
    geometry.dispose();
    material.dispose();
    map.dispose();
    broken.dispose();
    cover.geometry.dispose();
    (cover.material as THREE.Material).dispose();
  }
}
