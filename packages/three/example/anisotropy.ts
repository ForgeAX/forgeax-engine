import * as THREE from '@forgeax/engine/three';

function element<T extends HTMLElement>(id: string) {
  const result = document.getElementById(id);
  if (result === null) throw new Error(`Missing ${id}`);
  return result as T;
}

function stripEnvironment() {
  const width = 256;
  const height = 128;
  const data = new Float32Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const strip = y > 40 && y < 86 && (Math.abs(x - 38) < 3 || Math.abs(x - 119) < 3);
      const softbox = y > 56 && y < 67 && x > 186 && x < 222;
      data.set(strip ? [3, 3, 3, 1] : softbox ? [1.6, 0.9, 0.35, 1] : [0.04, 0.05, 0.07, 1],
        (y * width + x) * 4);
    }
  }
  const texture = new THREE.DataTexture(data, width, height, THREE.RGBAFormat, THREE.FloatType);
  texture.mapping = THREE.EquirectangularReflectionMapping;
  texture.needsUpdate = true;
  return texture;
}

// The lobe stretches radially across the circular grooves. Planar UVs alone
// would supply a constant tangent, so author the radial field explicitly.
const ring = new THREE.RingGeometry(0.18, 1, 128, 32);
const positions = ring.getAttribute('position');
const tangents = new Float32Array(positions.count * 4);
for (let i = 0; i < positions.count; i++) {
  const x = positions.getX(i);
  const y = positions.getY(i);
  const inverseRadius = 1 / Math.hypot(x, y);
  tangents.set([x * inverseRadius, y * inverseRadius, 0, 1], i * 4);
}
ring.setAttribute('tangent', new THREE.BufferAttribute(tangents, 4));
const sphere = new THREE.SphereGeometry(1, 96, 64);
const drum = new THREE.CylinderGeometry(0.8, 0.8, 1.65, 96, 2, true);
sphere.computeTangents();
drum.computeTangents();
const geometries = [sphere, drum, ring];

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x202933);
const camera = new THREE.OrthographicCamera(-3.6, 3.6, 1.2, -1.2, 0.1, 40);
camera.position.set(0, 0, 10);
const samples = [-2.4, 0, 2.4].map((x) => {
  const material = new THREE.MeshPhysicalMaterial({ color: 0xa5bddb, metalness: 1 });
  const mesh = new THREE.Mesh<THREE.BufferGeometry, THREE.MeshPhysicalMaterial>(sphere, material);
  mesh.position.x = x;
  scene.add(mesh);
  const point = new THREE.PointLight(0xffffff, 2.4, 1.8);
  point.position.set(x, 0.18, 1.65);
  const spot = new THREE.SpotLight(0xffffff, 2.4, 1.8, Math.PI / 4, 0.2);
  spot.position.copy(point.position);
  spot.target.position.x = x;
  scene.add(spot.target);
  return { mesh, material, point, spot };
});
const sun = new THREE.DirectionalLight(0xffffff, 0.75);
sun.position.set(0, 0.18, 5);
const environment = stripEnvironment();
const renderer = new THREE.WebGPURenderer({ canvas: element<HTMLCanvasElement>('scene') });
const shape = element<HTMLSelectElement>('shape');
const lighting = element<HTMLSelectElement>('lighting');
const strength = element<HTMLInputElement>('strength');
const rotation = element<HTMLInputElement>('rotation');
const roughness = element<HTMLInputElement>('roughness');
const status = element('status');

function updateShape() {
  const geometry = geometries[Number(shape.value)] ?? sphere;
  for (const { mesh } of samples) {
    mesh.geometry = geometry;
    mesh.rotation.set(geometry === drum ? 0.2 : 0, geometry === ring ? 0.3 : 0, 0);
  }
}

function updateLighting() {
  const mode = lighting.value;
  scene.remove(sun);
  if (mode === '0') scene.add(sun);
  scene.environment = mode === '3' ? environment : null;
  for (const { point, spot } of samples) {
    scene.remove(point, spot);
    if (mode === '1') scene.add(point);
    if (mode === '2') scene.add(spot);
  }
}

function updateMaterial() {
  samples.forEach(({ material }, index) => {
    material.anisotropy = index === 0 ? 0 : strength.valueAsNumber;
    material.anisotropyRotation = rotation.valueAsNumber * Math.PI / 180 + (index === 2 ? Math.PI / 2 : 0);
    material.roughness = roughness.valueAsNumber;
  });
  element('strength-value').textContent = strength.value;
  element('rotation-value').textContent = `${rotation.value}°`;
  element('roughness-value').textContent = roughness.value;
}

shape.onchange = updateShape;
lighting.onchange = updateLighting;
for (const control of [strength, rotation, roughness]) control.oninput = updateMaterial;
updateShape();
updateLighting();
updateMaterial();
try {
  await renderer.init();
  await renderer.setAnimationLoop(() => {
    try {
      renderer.render(scene, camera);
      const ready = renderer.inspect().receipt?.presentation === 'ready';
      status.textContent = ready ? 'ForgeaX · WebGPU' : 'Preparing material and lighting…';
      document.documentElement.dataset.ready = String(ready);
    } catch (error) {
      status.textContent = String(error);
      void renderer.setAnimationLoop(null);
    }
  });
} catch (error) {
  status.textContent = String(error);
}
