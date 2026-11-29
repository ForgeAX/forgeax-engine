import * as THREE from '@forgeax/engine/three';
import type { Renderer } from '@forgeax/engine-render';
import { decodeImage, toRgba8 } from '@forgeax/engine-rhi-debug';
import { expect } from 'vitest';

const SIZE = 64;
const value = <T>(result: { ok: true; value: T } | { ok: false; error: unknown }): T => {
  if (!result.ok) throw result.error;
  return result.value;
};

/**
 * `onBeforeCompile` on a standard material: r187's own program, edited by the
 * hook, drawn with native lighting. An empty hook must change nothing.
 */
export async function verifyHookedMaterial(renderer: THREE.WebGPURenderer) {
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(90, 1, 0.1, 100);
  camera.position.z = 1;
  const light = new THREE.DirectionalLight(0xffffff, 2);
  light.position.set(0.3, 0.5, 1);
  scene.add(light, new THREE.AmbientLight(0xffffff, 0.3));
  const surface = { color: new THREE.Color(0.8, 0.5, 0.2), roughness: 0.6, metalness: 0.1 };
  const geometry = new THREE.PlaneGeometry(1, 2);
  // The stock material on the left half, the hooked one on the right.
  const stock = new THREE.Mesh(geometry, new THREE.MeshStandardMaterial(surface));
  stock.position.x = -0.5;
  const hooked = new THREE.MeshStandardMaterial(surface);
  const tint = { value: new THREE.Color(1, 1, 1) };
  const glow = { value: 0 };
  const shift = { value: 0 };
  let edits = false;
  hooked.onBeforeCompile = (shader) => {
    if (!edits) return;
    Object.assign(shader.uniforms, { uTint: tint, uGlow: glow, uShift: shift });
    // A vertex edit and a varying of the hook's own.
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nuniform float uShift; varying float vBand;')
      .replace(
        '#include <begin_vertex>',
        '#include <begin_vertex>\ntransformed.y += uShift; vBand = step( 0.0, position.y );',
      );
    // A surface edit ahead of lighting and a lighting edit after it.
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        '#include <common>\nuniform vec3 uTint; uniform float uGlow; varying float vBand;',
      )
      .replace('#include <map_fragment>', '#include <map_fragment>\ndiffuseColor.rgb *= uTint;')
      .replace(
        '#include <lights_fragment_end>',
        `#include <lights_fragment_end>
        reflectedLight.directDiffuse = min( reflectedLight.directDiffuse, vec3( 100.0 ) );
        reflectedLight.indirectDiffuse += vec3( 0.0, uGlow * vBand, 0.0 );`,
      );
  };
  hooked.customProgramCacheKey = () => String(edits);
  const edited = new THREE.Mesh(geometry, hooked);
  edited.position.x = 0.5;
  scene.add(stock, edited);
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
    const native = (Reflect.get(renderer, 'runtime') as { readonly native: Renderer }).native;
    const requested = native.requestObservation?.(['final-display']);
    if (requested === undefined) throw new Error('missing native output observation');
    value(requested);
    await draw();
    const frame = THREE.readThreeFrame(renderer);
    if (frame === undefined) throw new Error('missing frame');
    const capture = value(await frame.observe({ include: ['final-display'] }));
    const image = capture.observations?.find((entry) => entry.domain === 'final-display');
    if (image === undefined) throw new Error('missing display pixels');
    const rgba = toRgba8(decodeImage(image.bytes, image.metadata).unwrap());
    return (column: number, row: number) =>
      Array.from(rgba.subarray((row * SIZE + column) * 4, (row * SIZE + column) * 4 + 3));
  };
  const near = (actual: readonly number[], expected: readonly number[], tolerance = 3) => {
    actual.forEach((value, index) => {
      expect(
        Math.abs(value - (expected[index] ?? 0)),
        `${actual} vs ${expected}`,
      ).toBeLessThanOrEqual(tolerance);
    });
  };
  /** The hooked object joins the frame once its program has compiled. */
  const settle = async (drawn: (at: Awaited<ReturnType<typeof pixels>>) => boolean) => {
    let failure: unknown = new Error('the hooked material did not join the frame');
    for (let attempt = 0; attempt < 400; attempt++) {
      try {
        const at = await pixels();
        if (drawn(at)) return at;
      } catch (error) {
        // A frame held for a compiling pipeline takes the armed observation; ask again.
        if (!(error instanceof Error) || !error.message.includes('observe contract')) throw error;
        failure = error;
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw failure;
  };
  try {
    await renderer.init();
    for (let frame = 0; frame < 60; frame++) await draw();
    // The same mesh drawn with the stock material is the reference: a
    // highlight depends on where on screen it is seen.
    edited.material = stock.material;
    let at = await settle((at) => (at(48, 32)[0] ?? 0) > 20);
    const reference = at(48, 32);
    const highlight = at(48, 12);
    expect(reference[0]).toBeGreaterThan(60);
    // An empty hook: r187's program with native lighting is the stock material.
    edited.material = hooked;
    await draw();
    at = await settle((at) => (at(48, 32)[0] ?? 0) > 20);
    near(at(48, 32), reference);
    near(at(48, 12), highlight);
    // The same material with its hook editing each stage.
    edits = true;
    tint.value.setRGB(0.5, 1, 1);
    hooked.needsUpdate = true;
    // The mesh leaves the frame while the new program compiles, then returns tinted.
    at = await settle((at) => {
      const red = at(48, 32)[0] ?? 0;
      return red > 20 && red < (reference[0] ?? 0) - 15;
    });
    expect(at(48, 32)[1]).toBeGreaterThan((reference[1] ?? 0) - 4);
    // Uniforms of the hook are live; its varying selects the upper half.
    const lowerGreen = at(48, 48)[1] ?? 0;
    glow.value = 0.5;
    at = await pixels();
    expect(at(48, 16)[1]).toBeGreaterThan(lowerGreen + 40);
    near([at(48, 48)[1] ?? 0], [lowerGreen]);
    // The vertex edit moves the mesh: shifted up by half its height, the lower quarter shows the background.
    shift.value = 1;
    at = await pixels();
    near(at(48, 56), [0, 0, 0]);
    expect(at(48, 8)[0]).toBeGreaterThan(20);
    near(at(16, 56), at(16, 32), 12);
  } finally {
    geometry.dispose();
    hooked.dispose();
    (stock.material as THREE.Material).dispose();
  }
}
