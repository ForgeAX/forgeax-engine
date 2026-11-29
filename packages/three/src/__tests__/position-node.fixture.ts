import * as Engine from '@forgeax/engine/three';
import * as Nodes from '@forgeax/engine/three/tsl';
import { expect } from 'vitest';
import { displayPixels, readyFrames, SIZE } from './render.fixture';

/** Host-neutral recipe shared by the producer and the player. */
export function positionNodeExample(THREE = Engine, nodes = Nodes) {
  const material = new THREE.MeshStandardNodeMaterial({ color: 0x000000, emissive: 0xffffff });
  const shift = nodes.uniform(0);
  // Slides along x, gated by a texture the vertex stage reads, and swells
  // along the normal, from live uniforms.
  const swell = nodes.uniform(0);
  const gate = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
  gate.needsUpdate = true;
  material.positionNode = nodes.positionLocal
    .add(nodes.vec3(shift.mul(nodes.texture(gate, nodes.uv()).r), 0, 0))
    .add(nodes.normalLocal.mul(swell));
  return { material, shift, swell, gate };
}

/**
 * `positionNode` on a cooked mesh material moves the vertices the native draw
 * projects, in the color pass and the shadow pass alike.
 */
export async function verifyPositionNode(
  renderer: Engine.WebGPURenderer,
  recipe: Engine.ThreeSurfaceRecipe,
) {
  const THREE = Engine;
  const { material, shift, swell, gate } = positionNodeExample();
  THREE.bindThreeSurface(material, recipe).unwrap();
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(90, 1, 0.1, 100);
  camera.position.z = 1;
  // One unit wide a unit away: the middle half of the picture.
  const geometry = new THREE.PlaneGeometry(1, 1);
  const mesh = new THREE.Mesh(geometry, material);
  scene.add(mesh);
  const at = async (column: number, row: number) => {
    await readyFrames(renderer, scene, camera, 2);
    const pixels = displayPixels(await renderer.captureFrame(scene, camera));
    return pixels[(row * SIZE + column) * 4] ?? 0;
  };
  try {
    await renderer.init();
    await renderer.renderAsync(scene, camera);
    await readyFrames(renderer, scene, camera, 60);
    const middle = SIZE / 2;
    expect(await at(middle, middle)).toBeGreaterThan(200);
    expect(await at(SIZE - 8, middle)).toBeLessThan(20);
    // Three quarters of a unit to the right: the middle is uncovered.
    shift.value = 0.75;
    expect(await at(middle, middle)).toBeLessThan(20);
    expect(await at(SIZE - 8, middle)).toBeGreaterThan(200);
    // The vertex stage reads the gate: closed, the plane stays put.
    gate.image.data?.fill(0);
    gate.needsUpdate = true;
    expect(await at(middle, middle)).toBeGreaterThan(200);
    gate.image.data?.fill(255);
    gate.needsUpdate = true;
    // Half a unit toward the camera doubles its size on screen.
    shift.value = 0;
    swell.value = 0.5;
    expect(await at(8, middle)).toBeGreaterThan(200);
    swell.value = 0;
    expect(await at(8, middle)).toBeLessThan(20);
  } finally {
    geometry.dispose();
    material.dispose();
    gate.dispose();
  }
}
