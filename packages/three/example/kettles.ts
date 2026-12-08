import * as THREE from '@forgeax/engine/three';
import { makeKettle, type KettleId, kettleDesigns } from './kettle-model';

function element<T extends HTMLElement>(id: string) {
  const result = document.getElementById(id);
  if (result === null) throw new Error(`Missing ${id}`);
  return result as T;
}

const finishes = {
  vertical: { title: 'Vertical brushing', roughness: 0.24, strength: 0.62, rotation: 0 },
  circular: { title: 'Circular brushing', roughness: 0.24, strength: 0.62, rotation: Math.PI / 2 },
  mirror: { title: 'Mirror polish', roughness: 0.09, strength: 0, rotation: 0 },
} as const;

function reflectors(grid: boolean) {
  const width = 512;
  const height = 256;
  const data = new Float32Array(width * height * 4);
  const panels = [
    { x: 0.116, y: 0.46, w: 0.16, h: 0.43, light: [2.8, 2.5, 2.05] },
    { x: 0.355, y: 0.36, w: 0.105, h: 0.48, light: [2.05, 2.45, 3] },
    { x: 0.606, y: 0.47, w: 0.17, h: 0.44, light: [2.7, 2.52, 2.2] },
    { x: 0.844, y: 0.39, w: 0.108, h: 0.5, light: [2.75, 2.15, 1.47] },
  ] as const;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const offset = (y * width + x) * 4;
      const u = (x + 0.5) / width;
      const v = (y + 0.5) / height;
      const overhead = Math.max(0, 1 - v / 0.33) * 0.42;
      data[offset] = 0.11 + overhead;
      data[offset + 1] = 0.105 + overhead;
      data[offset + 2] = 0.09 + overhead;
      data[offset + 3] = 1;
      for (const panel of panels) {
        const column = (u - panel.x) / (grid ? panel.w : 0.026) + 0.5;
        const row = (v - panel.y) / panel.h + 0.5;
        if (column < 0 || column >= 1 || row < 0 || row >= 1) continue;
        const bar = grid && (
          Math.abs(column * 4 - Math.round(column * 4)) < 0.065 ||
          Math.abs(row * 5 - Math.round(row * 5)) < 0.08
        );
        const brightness = bar ? 0.035 : 1;
        data[offset] = panel.light[0] * brightness;
        data[offset + 1] = panel.light[1] * brightness;
        data[offset + 2] = panel.light[2] * brightness;
      }
    }
  }
  const texture = new THREE.DataTexture(data, width, height, THREE.RGBAFormat, THREE.FloatType);
  texture.mapping = THREE.EquirectangularReflectionMapping;
  texture.needsUpdate = true;
  return texture;
}

function steelPiece(model: THREE.Object3D, name: string) {
  const piece = model.getObjectByName(name);
  if (!(piece instanceof THREE.Mesh) || !(piece.material instanceof THREE.MeshPhysicalMaterial)) {
    throw new Error(`${name} requires a physical material`);
  }
  const position = piece.geometry.getAttribute('position');
  if (piece.geometry.getAttribute('tangent')?.count !== position.count || piece.material.anisotropy <= 0) {
    throw new Error(`${name} lost its tangent frame or authored anisotropy`);
  }
  return { piece, material: piece.material };
}

function createKettle(id: KettleId) {
  const model = makeKettle(id);
  const { piece: plate, material: base } = steelPiece(model, 'bottom-plate');
  const { piece: shell } = steelPiece(model, 'formed-shell');
  const size = new THREE.Vector3();
  new THREE.Box3().setFromObject(plate).getSize(size);
  const baseDiameter = Math.round(size.x * 1000);
  if (baseDiameter !== kettleDesigns[id].baseDiameter || Math.round(size.z * 1000) !== baseDiameter) {
    throw new Error(`Unexpected base footprint for ${id}`);
  }
  new THREE.Box3().setFromObject(shell).getSize(size);
  const bodyDiameter = Math.round(size.x * 1000);
  const bounds = new THREE.Box3().setFromObject(model);
  bounds.getSize(size);
  return {
    model,
    baseDiameter,
    bodyDiameter,
    height: Math.round(size.y * 1000),
    centerY: (bounds.max.y + bounds.min.y) * 0.5,
    baseStrength: base.anisotropy,
  };
}

function instantiate(model: THREE.Object3D) {
  const kettle = model.clone(true);
  const body = steelPiece(kettle, 'formed-shell');
  const base = steelPiece(kettle, 'bottom-plate');
  body.piece.material = body.material.clone();
  base.piece.material = base.material.clone();
  return { kettle, body: body.piece.material, base: base.piece.material };
}

const canvas = element<HTMLCanvasElement>('scene');
const kettle = element<HTMLSelectElement>('kettle');
const surface = element<HTMLSelectElement>('finish');
const lighting = element<HTMLSelectElement>('lighting');
const sampleLabel = element('sample-label');
const dimensions = element('dimensions');
const status = element('status');
const download = element<HTMLButtonElement>('download');
const angles = document.querySelectorAll<HTMLButtonElement>('[data-angle]');
const scene = new THREE.Scene();
scene.background = new THREE.Color(0x34302c);
const { width, height } = canvas;
const extentY = 0.167;
const extentX = extentY * width / height;
const comparison = [new THREE.Group(), new THREE.Group()] as const;
comparison[0].position.x = -extentX * 0.5;
comparison[1].position.x = extentX * 0.5;
scene.add(...comparison);
const camera = new THREE.OrthographicCamera(-extentX, extentX, extentY, -extentY, 0.01, 4);
const sun = new THREE.DirectionalLight(0xffefe0, 2.5);
sun.position.set(0.3, 0.6, 1);
const inspectionLights = comparison.map(({ position }) => {
  const light = new THREE.PointLight(0xffefe0, 0.007, 0.22, 2);
  light.position.set(position.x + 0.028, -0.11, -0.026);
  return light;
});
const environments = { grid: reflectors(true), strip: reflectors(false) };
const renderer = new THREE.WebGPURenderer({ canvas });
renderer.toneMapping = THREE.ACESFilmicToneMapping;

const models = new Map<KettleId, ReturnType<typeof createKettle>>();
let samples: readonly [ReturnType<typeof instantiate>, ReturnType<typeof instantiate>] | undefined;
let centerY = 0.105;
let baseStrength = 0.64;
let pitch = 0.29;
let yaw = -0.31;
let sideLighting = lighting.value;
let revision = 0;
let reported = -1;

function invalidate() {
  revision++;
  document.documentElement.dataset.ready = 'false';
}

function updateView() {
  camera.position.set(0, centerY + Math.sin(pitch), Math.cos(pitch));
  camera.lookAt(0, centerY, 0);
  for (const group of comparison) group.rotation.y = yaw;
  invalidate();
}

function updateLighting() {
  scene.remove(sun, ...inspectionLights);
  scene.environment = lighting.value === 'grid' ? environments.grid :
    lighting.value === 'strip' ? environments.strip : null;
  if (lighting.value === 'direct') scene.add(sun);
  if (lighting.value === 'inspection') scene.add(...inspectionLights);
  invalidate();
}

function updateFinish() {
  const finish = finishes[surface.value as keyof typeof finishes];
  if (finish === undefined) return;
  sampleLabel.textContent = pitch < -0.9 ? 'Circular brushing on base' : finish.title;
  samples?.forEach(({ body, base }, index) => {
    body.roughness = finish.roughness;
    body.anisotropy = index === 0 ? 0 : finish.strength;
    body.anisotropyRotation = finish.rotation;
    base.anisotropy = index === 0 ? 0 : baseStrength;
  });
  invalidate();
}

function selectKettle(id: KettleId) {
  let asset = models.get(id);
  if (!asset) {
    asset = createKettle(id);
    models.set(id, asset);
  }
  for (const [index, sample] of (samples ?? []).entries()) {
    comparison[index]?.remove(sample.kettle);
    sample.body.dispose();
    sample.base.dispose();
  }
  samples = [instantiate(asset.model), instantiate(asset.model)];
  comparison[0].add(samples[0].kettle);
  comparison[1].add(samples[1].kettle);
  centerY = asset.centerY;
  baseStrength = asset.baseStrength;
  dimensions.textContent = `Base Ø ${asset.baseDiameter} mm · Widest body Ø ${asset.bodyDiameter} mm · Overall height ${asset.height} mm`;
  document.documentElement.dataset.kettle = id;
  updateView();
  updateFinish();
}

download.onclick = async () => {
  const id = kettle.value as KettleId;
  const asset = models.get(id);
  if (!asset) return;
  download.disabled = true;
  try {
    const { GLTFExporter } = await import('@forgeax/engine/three/addons/exporters/GLTFExporter.js');
    const glb = await new GLTFExporter().parseAsync(asset.model, { binary: true });
    if (!(glb instanceof ArrayBuffer)) throw new Error('Expected a binary glTF kettle');
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([glb], { type: 'model/gltf-binary' }));
    link.download = `${id}-kettle.glb`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  } catch (error) {
    status.textContent = String(error);
  } finally {
    download.disabled = false;
  }
};

kettle.onchange = () => selectKettle(kettle.value as KettleId);
surface.onchange = updateFinish;
lighting.onchange = () => {
  if (lighting.value !== 'inspection') sideLighting = lighting.value;
  updateLighting();
};
for (const button of angles) {
  button.onclick = () => {
    pitch = button.dataset.angle === 'base' ? -1.48 : button.dataset.angle === 'top' ? 0.79 : 0.29;
    yaw = button.dataset.angle === 'top' ? -0.65 : -0.31;
    if (button.dataset.angle === 'base') lighting.value = 'inspection';
    else if (lighting.value === 'inspection') lighting.value = sideLighting;
    for (const angle of angles) angle.setAttribute('aria-pressed', String(angle === button));
    updateView();
    updateFinish();
    updateLighting();
  };
}

canvas.onpointerdown = (event) => canvas.setPointerCapture(event.pointerId);
canvas.onpointermove = (event) => {
  if (!canvas.hasPointerCapture(event.pointerId)) return;
  yaw += event.movementX * 0.012;
  pitch = THREE.MathUtils.clamp(pitch + event.movementY * 0.01, -1.52, 1.3);
  for (const angle of angles) angle.setAttribute('aria-pressed', 'false');
  updateView();
  updateFinish();
};

try {
  updateLighting();
  selectKettle('stovetop');
  await renderer.init();
  await renderer.setAnimationLoop(() => {
    if (samples === undefined) return;
    try {
      renderer.render(scene, camera);
      const receipt = renderer.inspect().receipt;
      if (receipt?.presentation !== 'ready' || reported === revision) return;
      const observed = revision;
      reported = observed;
      void receipt.completed.then((result) => {
        if (revision !== observed) return;
        document.documentElement.dataset.ready = String(result.ok);
        status.textContent = result.ok ? 'Procedural model and lighting · ForgeaX WebGPU' : String(result.error);
      });
    } catch (error) {
      status.textContent = String(error);
      void renderer.setAnimationLoop(null);
    }
  });
} catch (error) {
  status.textContent = String(error);
}
