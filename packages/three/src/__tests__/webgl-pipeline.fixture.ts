import * as THREE from '@forgeax/engine/three';
import { EffectComposer } from '@forgeax/engine/three/addons/postprocessing/EffectComposer.js';
import { GTAOPass } from '@forgeax/engine/three/addons/postprocessing/GTAOPass.js';
import { OutputPass } from '@forgeax/engine/three/addons/postprocessing/OutputPass.js';
import type { Pass } from '@forgeax/engine/three/addons/postprocessing/Pass.js';
import { RenderPass } from '@forgeax/engine/three/addons/postprocessing/RenderPass.js';
import { ShaderPass } from '@forgeax/engine/three/addons/postprocessing/ShaderPass.js';
import { UnrealBloomPass } from '@forgeax/engine/three/addons/postprocessing/UnrealBloomPass.js';
import { decodeImage, toRgba8 } from '@forgeax/engine-rhi-debug';
import { expect } from 'vitest';

const SIZE = 64;
const value = <T>(result: { ok: true; value: T } | { ok: false; error: unknown }): T => {
  if (!result.ok) throw result.error;
  return result.value;
};
type Shared = Pick<THREE.WebGLRendererParameters, 'canvas' | 'forgeax'>;

/** Display pixels of frames drawn by `frame` through public `readThreeFrame`. */
function display(renderer: THREE.WebGLRenderer, frame: () => void) {
  const draw = async () => {
    for (let attempt = 0; attempt < 400; attempt++) {
      frame();
      const receipt = renderer.initialized ? renderer.inspect().receipt : undefined;
      if (receipt !== undefined) {
        value(await receipt.completed);
        if (receipt.presentation === 'ready') return;
        if (receipt.preparationCompleted !== undefined) value(await receipt.preparationCompleted);
      } else {
        await renderer.waitForGPU();
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error('frame did not present');
  };
  const pixels = async () => {
    await draw();
    const captured = THREE.readThreeFrame(renderer);
    if (captured === undefined) throw new Error('missing frame');
    const capture = value(await captured.observe({ include: ['final-display'] }));
    const image = capture.observations?.find((entry) => entry.domain === 'final-display');
    if (image === undefined) throw new Error('missing display pixels');
    const rgba = toRgba8(decodeImage(image.bytes, image.metadata).unwrap());
    return (column: number, row: number) =>
      Array.from(rgba.subarray((row * SIZE + column) * 4, (row * SIZE + column) * 4 + 3));
  };
  const settle = async (holds: (at: Awaited<ReturnType<typeof pixels>>) => boolean) => {
    await draw();
    for (let i = 0; i < 10; i++) await draw();
    for (let attempt = 0; attempt < 120; attempt++) {
      const at = await pixels();
      if (holds(at)) return at;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error('the expected picture did not appear');
  };
  return { settle };
}

const near = (
  actual: readonly number[] | undefined,
  expected: readonly number[],
  tolerance = 4,
) => {
  expect(actual).toHaveLength(3);
  actual?.forEach((v, index) => {
    expect(Math.abs(v - (expected[index] ?? 0)), `${actual} vs ${expected}`).toBeLessThanOrEqual(
      tolerance,
    );
  });
};

/**
 * Offscreen multisampled WebGLRenderTarget resolve + additive blending,
 * presented to the display surface via WebGLRenderer.
 */
export async function verifyWebGLMultisampledTarget(shared: Shared) {
  const renderer = new THREE.WebGLRenderer({ ...shared, antialias: false, stencil: false });
  renderer.setPixelRatio(1);
  renderer.setSize(SIZE, SIZE, false);
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(90, 1, 0.1, 100);
  camera.position.z = 1;
  const upper = new THREE.Mesh(
    new THREE.PlaneGeometry(2, 1),
    new THREE.MeshBasicMaterial({ color: new THREE.Color(0.5, 0.125, 0) }),
  );
  upper.position.y = 0.5;
  const lower = new THREE.Mesh(
    new THREE.PlaneGeometry(2, 1),
    new THREE.MeshBasicMaterial({ color: new THREE.Color(0, 0.125, 0.5) }),
  );
  lower.position.y = -0.5;
  const glow = new THREE.Mesh(
    new THREE.PlaneGeometry(0.5, 0.5),
    new THREE.MeshBasicMaterial({
      color: new THREE.Color(0, 0.25, 0),
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    }),
  );
  glow.position.set(0, 0.5, 0.1);
  scene.add(upper, lower, glow);
  const rt = new THREE.WebGLRenderTarget(SIZE, SIZE, { type: THREE.HalfFloatType, samples: 4 });
  const presentScene = new THREE.Scene();
  const presentCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  const presentQuad = new THREE.Mesh(
    new THREE.PlaneGeometry(2, 2),
    new THREE.MeshBasicMaterial({ map: rt.texture }),
  );
  presentScene.add(presentQuad);
  const { settle } = display(renderer, () => {
    renderer.setRenderTarget(rt);
    renderer.render(scene, camera);
    renderer.setRenderTarget(null);
    renderer.render(presentScene, presentCamera);
  });
  try {
    const at = await settle(
      (at) => (at(8, 8)[0] ?? 0) > 150 && (at(32, 16)[1] ?? 0) > 140 && (at(32, 56)[2] ?? 0) > 150,
    );
    near(at(8, 8), [188, 99, 0]);
    near(at(32, 16), [188, 165, 0]);
    near(at(32, 56), [0, 99, 188]);
  } finally {
    rt.dispose();
    for (const mesh of [upper, lower, glow, presentQuad]) {
      mesh.geometry.dispose();
      mesh.material.dispose();
    }
    await renderer.dispose();
  }
}

/**
 * The synchronous WebGL environment bake, called before the renderer has
 * started: `CubeCamera.update` then `PMREMGenerator.fromCubemap`, twice.
 */
export async function verifyWebGLEnvironmentBake(shared: Shared) {
  const renderer = new THREE.WebGLRenderer({ ...shared, antialias: false, stencil: false });
  renderer.setPixelRatio(1);
  renderer.setSize(SIZE, SIZE, false);
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0.2, 0.4, 0.8);
  scene.fog = new THREE.FogExp2(0x000000, 0.0001);
  const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 100);
  camera.position.z = 3;
  const sphere = new THREE.Mesh(
    new THREE.SphereGeometry(1, 32, 16),
    new THREE.MeshStandardMaterial({ color: 0xffffff, metalness: 1, roughness: 0.5 }),
  );
  const panel = new THREE.Mesh(
    new THREE.PlaneGeometry(0.2, 0.2),
    new THREE.MeshBasicMaterial({ color: 0xffffff, fog: false }),
  );
  panel.position.set(0, 0, -5);
  scene.add(sphere, panel);
  const rt = new THREE.WebGLCubeRenderTarget(64, {
    type: THREE.HalfFloatType,
    generateMipmaps: true,
    minFilter: THREE.LinearMipmapLinearFilter,
  });
  const probe = new THREE.CubeCamera(0.1, 60, rt);
  const pmrem = new THREE.PMREMGenerator(renderer);
  for (let bounce = 0; bounce < 2; bounce++) {
    probe.update(renderer, scene);
    const old = scene.environment;
    scene.environment = pmrem.fromCubemap(rt.texture).texture;
    if (old) old.dispose();
  }
  pmrem.dispose();
  const { settle } = display(renderer, () => renderer.render(scene, camera));
  try {
    await renderer.waitForGPU();
    const at = await settle((at) => (at(32, 32)[2] ?? 0) > 150);
    near(at(32, 32), [124, 170, 231], 24);
    near(at(2, 2), [124, 170, 231]);
  } finally {
    rt.dispose();
    sphere.geometry.dispose();
    sphere.material.dispose();
    panel.geometry.dispose();
    panel.material.dispose();
    await renderer.dispose();
  }
}

/**
 * Native `GTAOPass` inside `EffectComposer`: darkens a floor/wall crease
 * while leaving the open floor and upper wall bright.
 */
export async function verifyWebGLAmbientOcclusion(shared: Shared) {
  const renderer = new THREE.WebGLRenderer({ ...shared, antialias: false, stencil: false });
  renderer.setPixelRatio(1);
  renderer.setSize(SIZE, SIZE, false);
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 20);
  camera.position.set(0, 1.2, 2.2);
  camera.lookAt(0, 0.2, -1);
  const white = new THREE.MeshBasicMaterial({ color: 0xffffff });
  const floor = new THREE.Mesh(new THREE.PlaneGeometry(12, 6), white);
  floor.rotation.x = -Math.PI / 2;
  floor.position.z = 2;
  const wall = new THREE.Mesh(new THREE.PlaneGeometry(12, 6), white);
  wall.position.set(0, 3, -1);
  scene.add(floor, wall);
  const composer = new EffectComposer(renderer);
  const occlusion = new GTAOPass(scene, camera, SIZE, SIZE);
  occlusion.updateGtaoMaterial({ radius: 0.6, scale: 1.2, samples: 16 });
  composer.addPass(new RenderPass(scene, camera));
  composer.addPass(occlusion);
  composer.addPass(new OutputPass());
  const { settle } = display(renderer, () => composer.render());
  const mean = (at: (column: number, row: number) => number[], row: number, from = 4, to = 60) => {
    let sum = 0;
    for (let column = from; column <= to; column += 4) sum += at(column, row)[0] ?? 0;
    return sum / ((to - from) / 4 + 1);
  };
  const crease = (at: (column: number, row: number) => number[]) => {
    let darkest = 0;
    for (let row = 1; row < SIZE; row++) if (mean(at, row) < mean(at, darkest)) darkest = row;
    return darkest;
  };
  try {
    const at = await settle((at) => mean(at, crease(at)) < 242);
    const row = crease(at);
    expect(row).toBeGreaterThan(8);
    expect(row).toBeLessThan(48);
    expect(mean(at, 60)).toBeGreaterThan(245);
    expect(mean(at, 2)).toBeGreaterThan(245);
    expect(mean(at, 60) - mean(at, row)).toBeGreaterThan(8);
  } finally {
    composer.dispose();
    occlusion.dispose();
    floor.geometry.dispose();
    wall.geometry.dispose();
    white.dispose();
    await renderer.dispose();
  }
}

/**
 * A material samples a render target nothing was ever drawn into.
 * The target reads zero-filled black while sibling meshes render normally.
 */
export async function verifyWebGLUnwrittenTarget(shared: Shared) {
  const renderer = new THREE.WebGLRenderer({ ...shared, antialias: false, stencil: false });
  renderer.setPixelRatio(1);
  renderer.setSize(SIZE, SIZE, false);
  renderer.setClearColor(0x0000ff);
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(90, 1, 0.1, 100);
  camera.position.z = 1;
  const never = new THREE.WebGLRenderTarget(4, 4, { type: THREE.HalfFloatType });
  const sampling = new THREE.Mesh(
    new THREE.PlaneGeometry(1, 2),
    new THREE.MeshBasicMaterial({ map: never.texture }),
  );
  sampling.position.x = -0.5;
  const plain = new THREE.Mesh(
    new THREE.PlaneGeometry(0.5, 2),
    new THREE.MeshBasicMaterial({ color: 0xffffff }),
  );
  plain.position.x = 0.5;
  scene.add(sampling, plain);
  const { settle } = display(renderer, () => renderer.render(scene, camera));
  try {
    const at = await settle((at) => (at(48, 32)[0] ?? 0) > 200);
    near(at(16, 32), [0, 0, 0]);
    near(at(48, 32), [255, 255, 255]);
    near(at(60, 32), [0, 0, 255]);
  } finally {
    never.dispose();
    for (const mesh of [sampling, plain]) {
      mesh.geometry.dispose();
      mesh.material.dispose();
    }
    await renderer.dispose();
  }
}

/**
 * InstancedMesh, SkinnedMesh and lit Lambert meshes rendered through WebGLRenderer.
 */
export async function verifyWebGLMeshKinds(shared: Shared) {
  const renderer = new THREE.WebGLRenderer({ ...shared, antialias: false, stencil: false });
  renderer.setPixelRatio(1);
  renderer.setSize(SIZE, SIZE, false);
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(90, 1, 0.1, 100);
  camera.position.z = 1;
  const light = new THREE.DirectionalLight(0xffffff, 2);
  light.position.set(0, 0, 1);
  scene.add(light, new THREE.AmbientLight(0xffffff, 0.2));
  const quad = new THREE.PlaneGeometry(0.4, 0.4);
  const redMat = new THREE.MeshBasicMaterial({ color: 0xff0000 });
  const instanced = new THREE.InstancedMesh(quad, redMat, 2);
  instanced.setMatrixAt(0, new THREE.Matrix4().makeTranslation(-0.75, 0.5, 0));
  instanced.setMatrixAt(1, new THREE.Matrix4().makeTranslation(-0.25, 0.5, 0));

  const skinGeometry = new THREE.PlaneGeometry(0.4, 0.4);
  const count = skinGeometry.attributes.position?.count ?? 0;
  skinGeometry.setAttribute(
    'skinIndex',
    new THREE.Uint16BufferAttribute(new Uint16Array(count * 4), 4),
  );
  skinGeometry.setAttribute(
    'skinWeight',
    new THREE.Float32BufferAttribute(Array.from({ length: count }, () => [1, 0, 0, 0]).flat(), 4),
  );
  const greenMat = new THREE.MeshBasicMaterial({ color: 0x00ff00 });
  const skinned = new THREE.SkinnedMesh(skinGeometry, greenMat);
  skinned.position.set(0.5, 0.75, 0);
  const bone = new THREE.Bone();
  skinned.add(bone);
  skinned.bind(new THREE.Skeleton([bone]));
  bone.position.y = -0.5;

  const lambertMat = new THREE.MeshLambertMaterial({ color: 0xcccccc });
  const lit = new THREE.Mesh(quad, lambertMat);
  lit.position.set(0.5, -0.5, 0);
  scene.add(instanced, skinned, lit);
  const { settle } = display(renderer, () => renderer.render(scene, camera));
  try {
    const at = await settle(
      (at) => (at(8, 16)[0] ?? 0) > 200 && (at(48, 24)[1] ?? 0) > 200 && (at(48, 48)[0] ?? 0) > 40,
    );
    near(at(8, 16), [255, 0, 0]);
    near(at(24, 16), [255, 0, 0]);
    near(at(16, 16), [0, 0, 0]);
    near(at(48, 24), [0, 255, 0]);
    near(at(48, 8), [0, 0, 0]);
    expect(at(48, 48)[0]).toBeGreaterThan(80);
  } finally {
    quad.dispose();
    skinGeometry.dispose();
    redMat.dispose();
    greenMat.dispose();
    lambertMat.dispose();
    instanced.dispose();
    await renderer.dispose();
  }
}

/**
 * `PMREMGenerator.fromScene`, as applications light a scene with a room:
 * the scene is captured around the origin and filtered natively.
 */
export async function verifyWebGLEnvironmentFromScene(shared: Shared) {
  const renderer = new THREE.WebGLRenderer({ ...shared, antialias: false, stencil: false });
  renderer.setPixelRatio(1);
  renderer.setSize(SIZE, SIZE, false);
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 100);
  camera.position.z = 3;
  const sphere = new THREE.Mesh(
    new THREE.SphereGeometry(1, 32, 16),
    new THREE.MeshStandardMaterial({ color: 0xffffff, metalness: 1, roughness: 0.5 }),
  );
  scene.add(sphere);
  const room = new THREE.Scene();
  const walls = new THREE.Mesh(
    new THREE.BoxGeometry(10, 10, 10),
    new THREE.MeshBasicMaterial({ color: new THREE.Color(0.2, 0.4, 0.8), side: THREE.BackSide }),
  );
  room.add(walls);
  const pmrem = new THREE.PMREMGenerator(renderer);
  expect(() => pmrem.fromScene(room, -0.04)).toThrow(/sigma/);
  const blurred = pmrem.fromScene(room, 0.04, 0.1, 100, { size: 64 });
  blurred.dispose();
  const environment = pmrem.fromScene(room, 0, 0.1, 100, { size: 64 });
  scene.environment = environment.texture;
  pmrem.dispose();
  const { settle } = display(renderer, () => renderer.render(scene, camera));
  try {
    const at = await settle((at) => (at(32, 32)[2] ?? 0) > 150);
    near(at(32, 32), [124, 170, 231], 24);
    near(at(2, 2), [0, 0, 0], 1);
  } finally {
    environment.dispose();
    sphere.geometry.dispose();
    sphere.material.dispose();
    walls.geometry.dispose();
    walls.material.dispose();
    await renderer.dispose();
  }
}

/**
 * EffectComposer native chains (override material, UnrealBloomPass, OutputPass)
 * and structured rejection of unsupported GLSL ShaderPass.
 */
export async function verifyWebGLComposerModes(shared: Shared) {
  const renderer = new THREE.WebGLRenderer({ ...shared, antialias: false, stencil: false });
  renderer.setPixelRatio(1);
  renderer.setSize(SIZE, SIZE, false);
  const scene = new THREE.Scene();
  const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
  camera.position.z = 1;
  const quad = new THREE.Mesh(
    new THREE.PlaneGeometry(1, 2),
    new THREE.MeshBasicMaterial({ color: 0xffffff }),
  );
  quad.position.x = -0.5;
  scene.add(quad);
  const red = new THREE.MeshBasicMaterial({ color: 0xff0000 });
  const composers: EffectComposer[] = [];
  const disposables: { dispose(): void }[] = [quad.geometry, quad.material, red];
  const chain = (...passes: Pass[]) => {
    const composer = new EffectComposer(renderer);
    for (const pass of passes) {
      composer.addPass(pass);
      disposables.push(pass);
    }
    composers.push(composer);
    return composer;
  };
  try {
    const first = chain(new RenderPass(scene, camera, red), new OutputPass());
    const at = await display(renderer, () => first.render()).settle(
      (at) => (at(16, 32)[0] ?? 0) > 200,
    );
    near(at(16, 32), [255, 0, 0]);
    near(at(48, 32), [0, 0, 0]);

    const bloom = chain(
      new RenderPass(scene, camera),
      new UnrealBloomPass(new THREE.Vector2(SIZE, SIZE), 0.35, 0.2, 0.5),
      new OutputPass(),
    );
    const bloomAt = await display(renderer, () => bloom.render()).settle(
      (at) => (at(16, 32)[0] ?? 0) > 200,
    );
    expect(bloomAt(16, 32)[0]).toBeGreaterThan(200);

    const unsupportedShader = chain(
      new RenderPass(scene, camera),
      new ShaderPass({
        uniforms: { tDiffuse: { value: null } },
        vertexShader:
          'varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
        fragmentShader:
          'uniform sampler2D tDiffuse; varying vec2 vUv; void main(){ gl_FragColor = texture2D(tDiffuse, vUv); }',
      }),
      new OutputPass(),
    );
    expect(() => unsupportedShader.render()).toThrow(
      /EffectComposer GLSL ShaderPass is not supported/,
    );
  } finally {
    for (const composer of composers) composer.dispose();
    for (const item of disposables) item.dispose();
    await renderer.dispose();
  }
}

/**
 * Several views in one canvas: each render sets a viewport, a scissor box and
 * a clear color, and the canvas outside the box keeps what earlier renders drew.
 */
export async function verifyWebGLViewports(shared: Shared) {
  const renderer = new THREE.WebGLRenderer({ ...shared, antialias: false, stencil: false });
  renderer.setPixelRatio(1);
  renderer.setSize(SIZE, SIZE, false);
  const scene = new THREE.Scene();
  const plane = new THREE.Mesh(
    new THREE.PlaneGeometry(0.5, 0.5),
    new THREE.MeshBasicMaterial({ color: 0xffffff }),
  );
  scene.add(plane);
  const away = new THREE.PerspectiveCamera(60, 0.5, 0.1, 100);
  away.position.z = 3;
  away.rotation.y = Math.PI;
  const toward = new THREE.PerspectiveCamera(30, 0.5, 0.1, 100);
  toward.position.z = 3;
  const view = (x: number, color: number, camera: THREE.Camera) => {
    renderer.setViewport(x, 0, SIZE / 2, SIZE);
    renderer.setScissor(x, 0, SIZE / 2, SIZE);
    renderer.setScissorTest(true);
    renderer.setClearColor(color);
    renderer.render(scene, camera);
  };
  const observed = display(renderer, () => {
    view(0, 0xff0000, away);
    view(SIZE / 2, 0x0000ff, toward);
  });
  try {
    const at = await observed.settle(
      (at) => (at(8, 32)[0] ?? 0) > 200 && (at(48, 32)[1] ?? 0) > 200,
    );
    near(at(8, 32), [255, 0, 0]);
    near(at(24, 4), [255, 0, 0]);
    near(at(48, 32), [255, 255, 255]);
    near(at(40, 2), [0, 0, 255]);
    renderer.setScissorTest(false);
    renderer.setViewport(SIZE / 2, 0, SIZE / 2, SIZE);
    renderer.setClearColor(0x00ff00);
    const whole = await display(renderer, () => renderer.render(scene, toward)).settle(
      (at) => (at(8, 32)[1] ?? 0) > 200,
    );
    near(whole(8, 32), [0, 255, 0]);
    near(whole(48, 32), [255, 255, 255]);
    renderer.setScissorTest(true);
    renderer.setScissor(0, 0, SIZE, SIZE);
    expect(() => renderer.render(scene, toward)).toThrow(/scissor box outside the viewport/);
  } finally {
    plane.geometry.dispose();
    plane.material.dispose();
    await renderer.dispose();
  }
}
