import * as THREE from '@forgeax/engine/three';
import { EffectComposer } from '@forgeax/engine/three/addons/postprocessing/EffectComposer.js';
import { GTAOPass } from '@forgeax/engine/three/addons/postprocessing/GTAOPass.js';
import { OutputPass } from '@forgeax/engine/three/addons/postprocessing/OutputPass.js';
import { FullScreenQuad, Pass } from '@forgeax/engine/three/addons/postprocessing/Pass.js';
import { RenderPass } from '@forgeax/engine/three/addons/postprocessing/RenderPass.js';
import { ShaderPass } from '@forgeax/engine/three/addons/postprocessing/ShaderPass.js';
import { UnrealBloomPass } from '@forgeax/engine/three/addons/postprocessing/UnrealBloomPass.js';
import type { Renderer } from '@forgeax/engine-render';
import { decodeImage, toRgba8 } from '@forgeax/engine-rhi-debug';
import { expect } from 'vitest';

const SIZE = 64;
const value = <T>(result: { ok: true; value: T } | { ok: false; error: unknown }): T => {
  if (!result.ok) throw result.error;
  return result.value;
};
type Shared = Pick<THREE.WebGLRendererParameters, 'canvas' | 'forgeax'>;

/**
 * Display pixels of frames drawn by `frame`, which a WebGL-shaped loop calls
 * synchronously. An observation binds to the next submission, so a frame
 * that writes targets first arms it itself, through `arm`, before its display draw.
 */
function display(renderer: THREE.WebGLRenderer, frame: () => void, armsItself = false) {
  let armed = false;
  const arm = () => {
    if (!armed) return;
    armed = false;
    const native = (Reflect.get(renderer, 'runtime') as { readonly native: Renderer }).native;
    const requested = native.requestObservation?.(['final-display']);
    if (requested === undefined) throw new Error('missing native output observation');
    value(requested);
  };
  const draw = async () => {
    for (let attempt = 0; attempt < 400; attempt++) {
      frame();
      const receipt = renderer.initialized ? renderer.inspect().receipt : undefined;
      if (receipt !== undefined) {
        value(await receipt.completed);
        if (receipt.presentation === 'ready') return;
        if (receipt.preparationCompleted !== undefined) value(await receipt.preparationCompleted);
      } else {
        // A cold renderer or queued cube capture can own the device before a
        // display receipt exists. Wait for that accepted work before polling.
        await renderer.waitForGPU();
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error('frame did not present');
  };
  const pixels = async () => {
    armed = true;
    if (!armsItself) arm();
    await draw();
    const captured = THREE.readThreeFrame(renderer);
    if (captured === undefined) throw new Error('missing frame');
    const capture = value(await captured.observe({ include: ['final-display'] }));
    const image = capture.observations?.find((entry) => entry.domain === 'final-display');
    if (image === undefined) throw new Error('missing display pixels');
    const rgba = toRgba8(decodeImage(image.bytes, image.metadata).unwrap());
    // Image rows run from the top.
    return (column: number, row: number) =>
      Array.from(rgba.subarray((row * SIZE + column) * 4, (row * SIZE + column) * 4 + 3));
  };
  /** Frames keep being requested until the picture holds. */
  const settle = async (holds: (at: Awaited<ReturnType<typeof pixels>>) => boolean) => {
    await draw();
    for (let frame = 0; frame < 30; frame++) await draw();
    let failure: unknown = new Error('the expected picture did not appear');
    for (let attempt = 0; attempt < 400; attempt++) {
      try {
        const at = await pixels();
        if (holds(at)) return at;
      } catch (error) {
        // Deferred target work may take the armed observation; ask again.
        if (!(error instanceof Error) || !error.message.includes('observe contract')) throw error;
        failure = error;
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw failure;
  };
  return { settle, arm };
}

const near = (
  actual: readonly number[] | undefined,
  expected: readonly number[],
  tolerance = 4,
) => {
  expect(actual).toHaveLength(3);
  actual?.forEach((value, index) => {
    expect(
      Math.abs(value - (expected[index] ?? 0)),
      `${actual} vs ${expected}`,
    ).toBeLessThanOrEqual(tolerance);
  });
};

/**
 * A WebGL post chain as applications write it: a custom Pass that renders the
 * scene into its own multisampled target and resolves it through a
 * FullScreenQuad, the output transform, then a display-space ShaderPass.
 */
export async function verifyWebGLCustomPass(shared: Shared) {
  const renderer = new THREE.WebGLRenderer({ ...shared, antialias: false, stencil: false });
  renderer.setPixelRatio(1);
  renderer.setSize(SIZE, SIZE, false);
  const scene = new THREE.Scene();
  // Fog too thin to tint a pixel still selects the fogged programs; the glow opts out.
  scene.fog = new THREE.FogExp2(0x000000, 0.0001);
  const camera = new THREE.PerspectiveCamera(90, 1, 0.1, 100);
  camera.position.z = 1;
  // Upper half linear (0.5, 0.125, 0), lower half (0, 0.125, 0.5).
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
  scene.add(upper, lower);
  // An additive transparent quad over the middle of the upper half adds 0.25 green.
  const glow = new THREE.Mesh(
    new THREE.PlaneGeometry(0.5, 0.5),
    // A GLSL program of the scene itself, as the game's light shaft is.
    new THREE.ShaderMaterial({
      uniforms: { amount: { value: 0.25 } },
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      vertexShader:
        'void main(){ gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
      fragmentShader:
        'uniform float amount; void main(){ gl_FragColor = vec4(0.0, amount, 0.0, 1.0); }',
    }),
  );
  glow.position.set(0, 0.5, 0.1);
  scene.add(glow);
  const composer = new EffectComposer(
    renderer,
    new THREE.WebGLRenderTarget(SIZE, SIZE, { type: THREE.HalfFloatType }),
  );
  class SceneMSAAPass extends Pass {
    readonly rt = new THREE.WebGLRenderTarget(4, 4, { type: THREE.HalfFloatType, samples: 4 });
    readonly fsq = new FullScreenQuad(
      new THREE.ShaderMaterial({
        uniforms: { t: { value: this.rt.texture } },
        depthTest: false,
        depthWrite: false,
        vertexShader:
          'varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
        fragmentShader:
          'uniform sampler2D t; varying vec2 vUv; void main(){ gl_FragColor = texture2D(t, vUv); }',
      }),
    );
    override setSize(width: number, height: number) {
      this.rt.setSize(width, height);
    }
    override render(r: Parameters<Pass['render']>[0], writeBuffer: THREE.WebGLRenderTarget) {
      r.setRenderTarget(this.rt);
      r.clear();
      r.render(scene, camera);
      r.setRenderTarget(this.renderToScreen ? null : writeBuffer);
      this.fsq.render(r);
    }
  }
  let arm = () => {};
  /** The same pass, announcing that its target writes are done. */
  class ObservedPass extends SceneMSAAPass {
    override render(r: Parameters<Pass['render']>[0], writeBuffer: THREE.WebGLRenderTarget) {
      super.render(r, writeBuffer);
      arm();
    }
  }
  const msaa = new ObservedPass();
  const output = new OutputPass();
  const invert = new ShaderPass({
    uniforms: { tDiffuse: { value: null } },
    vertexShader:
      'varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
    fragmentShader:
      'uniform sampler2D tDiffuse; varying vec2 vUv; void main(){ gl_FragColor = vec4(1.0 - texture2D(tDiffuse, vUv).rgb, 1.0); }',
  });
  composer.addPass(msaa);
  composer.addPass(output);
  composer.addPass(invert);
  const observed = display(renderer, () => composer.render(), true);
  const { settle } = observed;
  arm = observed.arm;
  try {
    // sRGB of linear 0.5 / 0.125 is 188 / 99; the display pass inverts it.
    const at = await settle(
      (at) =>
        (at(8, 8)[2] ?? 0) > 200 && (at(32, 56)[0] ?? 0) > 200 && (at(32, 16)[1] ?? 255) < 120,
    );
    near(at(8, 8), [255 - 188, 255 - 99, 255]);
    // sRGB of linear 0.375 is 165.
    near(at(32, 16), [255 - 188, 255 - 165, 255]);
    near(at(32, 56), [255, 255 - 99, 255 - 188]);
  } finally {
    composer.dispose();
    msaa.rt.dispose();
    msaa.fsq.dispose();
    output.dispose();
    invert.dispose();
    for (const mesh of [upper, lower, glow]) {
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
  // Fog too thin to tint a pixel: the capture still draws fogged and unfogged programs.
  scene.fog = new THREE.FogExp2(0x000000, 0.0001);
  const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 100);
  camera.position.z = 3;
  // A rough white metal lit by nothing but its environment.
  const sphere = new THREE.Mesh(
    new THREE.SphereGeometry(1, 32, 16),
    new THREE.MeshStandardMaterial({ color: 0xffffff, metalness: 1, roughness: 0.5 }),
  );
  // A material that opts out of fog, as the game's emissive panels do.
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
    // The background color, as the metal reflects it: sRGB of 0.2 / 0.4 / 0.8 is 124 / 170 / 231.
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

const COPY_MESH_VERTEX =
  'varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4( position, 1.0 ); }';
const COPY_VERTEX =
  'varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }';

/** A lead pass of the application's own: the scene into a target, then onto the chain. */
class ScenePass extends Pass {
  readonly rt: THREE.WebGLRenderTarget;
  readonly fsq: FullScreenQuad;
  constructor(
    private readonly scene: THREE.Scene,
    private readonly camera: THREE.Camera,
    fragmentShader: string,
    depthTexture?: THREE.DepthTexture,
    private readonly written = () => {},
    samples = 0,
  ) {
    super();
    this.rt = new THREE.WebGLRenderTarget(4, 4, {
      type: THREE.HalfFloatType,
      samples,
      ...(depthTexture === undefined ? {} : { depthTexture }),
    });
    this.fsq = new FullScreenQuad(
      new THREE.ShaderMaterial({
        uniforms: { t: { value: this.rt.texture }, tDepth: { value: depthTexture ?? null } },
        depthTest: false,
        depthWrite: false,
        vertexShader: COPY_VERTEX,
        fragmentShader,
      }),
    );
  }
  override setSize(width: number, height: number) {
    this.rt.setSize(width, height);
  }
  override render(r: Parameters<Pass['render']>[0], writeBuffer: THREE.WebGLRenderTarget) {
    r.setRenderTarget(this.rt);
    r.clear();
    r.render(this.scene, this.camera);
    r.setRenderTarget(this.renderToScreen ? null : writeBuffer);
    this.fsq.render(r);
    this.written();
  }
  override dispose() {
    this.rt.dispose();
    this.fsq.dispose();
  }
}

/**
 * `WebGLRenderTarget.depthTexture`: a program samples the depth a scene render
 * left, in WebGL's convention: 0 at the near plane, 1 at the far plane and
 * where nothing was drawn, rows counted from the bottom.
 */
/** `samples`: a multisampled target resolves the depth its receivers read. */
export async function verifyWebGLDepthTexture(shared: Shared, samples = 0, webgpu = false) {
  // WebGPURenderer writes targets inside its view's frame graph; WebGLRenderer
  // submits each write in order. Both resolve a multisampled depth.
  const renderer = webgpu
    ? (new THREE.WebGPURenderer({ ...shared, antialias: false }) as unknown as THREE.WebGLRenderer)
    : new THREE.WebGLRenderer({ ...shared, antialias: false, stencil: false });
  if (webgpu) await (renderer as unknown as THREE.WebGPURenderer).init();
  renderer.setPixelRatio(1);
  renderer.setSize(SIZE, SIZE, false);
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(90, 1, 1, 3);
  const material = new THREE.MeshBasicMaterial({ color: 0xffffff });
  // Depth f (z - n) / ((f - n) z): 0.75 two units away, 0.5 at one and a half.
  const far = new THREE.Mesh(new THREE.PlaneGeometry(4, 1.2), material);
  far.position.set(0, 1.4, -2);
  const close = new THREE.Mesh(new THREE.PlaneGeometry(4, 0.9), material);
  close.position.set(0, -1.05, -1.5);
  scene.add(far, close);
  const composer = new EffectComposer(
    renderer,
    new THREE.WebGLRenderTarget(SIZE, SIZE, { type: THREE.HalfFloatType }),
  );
  let arm = () => {};
  const pass = new ScenePass(
    scene,
    camera,
    'uniform sampler2D tDepth; varying vec2 vUv; void main(){ gl_FragColor = vec4(vec3(texture2D(tDepth, vUv).x), 1.0); }',
    new THREE.DepthTexture(SIZE, SIZE),
    () => arm(),
    samples,
  );
  const output = new OutputPass();
  composer.addPass(pass);
  composer.addPass(output);
  // A WebGPURenderer skips the frames before its targets are prepared.
  const frame = () => {
    try {
      composer.render();
    } catch (error) {
      if (!webgpu || !String(error).includes('renderer-not-ready')) throw error;
    }
  };
  const observed = display(renderer, frame, true);
  arm = observed.arm;
  try {
    const at = await observed.settle(
      (at) => (at(32, 4)[0] ?? 0) > 200 && (at(32, 4)[0] ?? 0) < 240,
    );
    // sRGB of 0.75 and of 0.5; the band between the planes holds the cleared far plane.
    near(at(32, 4), [225, 225, 225], 2);
    near(at(32, 60), [188, 188, 188], 2);
    near(at(32, 32), [255, 255, 255], 1);
  } finally {
    composer.dispose();
    pass.dispose();
    output.dispose();
    far.geometry.dispose();
    close.geometry.dispose();
    material.dispose();
    await renderer.dispose();
  }
}

/**
 * `GTAOPass` behind a lead pass that draws for itself runs r187's own program:
 * its normal and depth render of the scene, its occlusion and denoise, and its
 * multiply over what the lead pass drew.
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
  // A floor meeting a wall: the crease is occluded, the open floor is not.
  const floor = new THREE.Mesh(new THREE.PlaneGeometry(12, 6), white);
  floor.rotation.x = -Math.PI / 2;
  floor.position.z = 2;
  const wall = new THREE.Mesh(new THREE.PlaneGeometry(12, 6), white);
  wall.position.set(0, 3, -1);
  scene.add(floor, wall);
  const composer = new EffectComposer(
    renderer,
    new THREE.WebGLRenderTarget(SIZE, SIZE, { type: THREE.HalfFloatType }),
  );
  let arm = () => {};
  const lead = new ScenePass(
    scene,
    camera,
    'uniform sampler2D t; varying vec2 vUv; void main(){ gl_FragColor = texture2D(t, vUv); }',
  );
  const occlusion = new GTAOPass(scene, camera, SIZE, SIZE);
  occlusion.updateGtaoMaterial({ radius: 0.6, scale: 1.2, samples: 16 });
  // The application wraps the pass, as a game hiding effects from it does.
  const render = occlusion.render.bind(occlusion);
  let wrapped = 0;
  occlusion.render = (...parameters: Parameters<typeof render>) => {
    wrapped++;
    render(...parameters);
    arm();
  };
  const output = new OutputPass();
  composer.addPass(lead);
  composer.addPass(occlusion);
  composer.addPass(output);
  const observed = display(renderer, () => composer.render(), true);
  arm = observed.arm;
  // r187 seeds the pass's noise at random: rows are averaged, and judged against the open floor.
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
    const at = await observed.settle((at) => mean(at, crease(at)) < 242);
    expect(wrapped).toBeGreaterThan(0);
    const row = crease(at);
    // Darkest along the crease, untouched on the open floor and high on the wall.
    expect(row).toBeGreaterThan(8);
    expect(row).toBeLessThan(48);
    expect(mean(at, 60)).toBeGreaterThan(247);
    expect(mean(at, 2)).toBeGreaterThan(247);
    expect(mean(at, 60) - mean(at, row)).toBeGreaterThan(10);
    // Occlusion is grey, and runs the whole width of the crease.
    const [r, g, b] = at(32, row);
    expect(Math.abs((r ?? 0) - (g ?? 0)) + Math.abs((g ?? 0) - (b ?? 0))).toBeLessThan(4);
    expect(mean(at, row, 4, 28)).toBeLessThan(246);
    expect(mean(at, row, 36, 60)).toBeLessThan(246);
  } finally {
    composer.dispose();
    lead.dispose();
    occlusion.dispose();
    output.dispose();
    floor.geometry.dispose();
    wall.geometry.dispose();
    white.dispose();
    await renderer.dispose();
  }
}

/**
 * A material samples a render target nothing was ever drawn into, as a game
 * with its reflections switched off does. WebGL allocates the target
 * zero-filled: the frame draws, and the lookup reads black.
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
  // The left half samples the target; the right half shows the frame did draw.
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
 * The program kinds a WebGL application writes beside a plain `ShaderMaterial`:
 * a `RawShaderMaterial` that declares its whole interface, and samplers over a
 * volume, a layered texture and a cube render target.
 */
export async function verifyWebGLProgramKinds(shared: Shared) {
  const renderer = new THREE.WebGLRenderer({ ...shared, antialias: false, stencil: false });
  renderer.setPixelRatio(1);
  renderer.setSize(SIZE, SIZE, false);
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(90, 1, 0.1, 100);
  camera.position.z = 1;
  const geometry = new THREE.PlaneGeometry(1, 1);
  const quad = (material: THREE.Material, x: number, y: number) => {
    const mesh = new THREE.Mesh(geometry, material);
    mesh.position.set(x, y, 0);
    scene.add(mesh);
    return material;
  };
  // Upper left: GLSL ES 1.00 with the matrices declared by the program itself.
  const raw = quad(
    new THREE.RawShaderMaterial({
      uniforms: { tint: { value: new THREE.Color(0.5, 0.125, 0) } },
      vertexShader: `precision highp float;
        uniform mat4 modelViewMatrix; uniform mat4 projectionMatrix; uniform mat3 normalMatrix;
        attribute vec3 position; attribute vec3 normal; varying float facing;
        void main(){ facing = ( normalMatrix * normal ).z;
          gl_Position = projectionMatrix * modelViewMatrix * vec4( position, 1.0 ); }`,
      fragmentShader: `precision highp float; uniform vec3 tint; varying float facing;
        void main(){ gl_FragColor = vec4( tint * facing, 1.0 ); }`,
    }),
    -0.5,
    0.5,
  );
  const texels = (colors: readonly (readonly [number, number, number])[]) =>
    new Uint8Array(colors.flatMap(([r, g, b]) => [r, g, b, 255]));
  // Upper right: a volume whose two slices are red and green.
  const volumeTexture = new THREE.Data3DTexture(
    texels([
      [255, 0, 0],
      [0, 255, 0],
    ]),
    1,
    1,
    2,
  );
  volumeTexture.needsUpdate = true;
  const pick = (sampler: string, lookup: string) => `precision highp ${sampler};
    uniform ${sampler} map; varying vec2 vUv;
    void main(){ gl_FragColor = vec4( texture( map, ${lookup} ).rgb, 1.0 ); }`;
  const volume = quad(
    new THREE.ShaderMaterial({
      uniforms: { map: { value: volumeTexture } },
      vertexShader: COPY_MESH_VERTEX,
      fragmentShader: pick('sampler3D', 'vec3( 0.5, 0.5, vUv.x )'),
    }),
    0.5,
    0.5,
  );
  // Lower left: a layered texture; the right half reads its second, blue layer.
  const layeredTexture = new THREE.DataArrayTexture(
    texels([
      [255, 255, 0],
      [0, 0, 255],
    ]),
    1,
    1,
    2,
  );
  layeredTexture.needsUpdate = true;
  const layered = quad(
    new THREE.ShaderMaterial({
      uniforms: { map: { value: layeredTexture } },
      vertexShader: COPY_MESH_VERTEX,
      fragmentShader: pick('sampler2DArray', 'vec3( 0.5, 0.5, step( 0.5, vUv.x ) )'),
    }),
    -0.5,
    -0.5,
  );
  // Lower right: a cube render target; its left half looks along +X, its right along -X.
  const surroundings = new THREE.Scene();
  const wall = (color: number, x: number) => {
    const mesh = new THREE.Mesh(
      new THREE.PlaneGeometry(8, 8),
      new THREE.MeshBasicMaterial({ color, side: THREE.DoubleSide }),
    );
    mesh.position.x = x;
    mesh.rotation.y = Math.PI / 2;
    surroundings.add(mesh);
    return mesh;
  };
  const walls = [wall(0xff0000, 2), wall(0x00ff00, -2)];
  const cubeTarget = new THREE.WebGLCubeRenderTarget(16, { type: THREE.HalfFloatType });
  const cubeCamera = new THREE.CubeCamera(0.1, 10, cubeTarget);
  const cube = quad(
    new THREE.ShaderMaterial({
      uniforms: { map: { value: cubeTarget.texture } },
      vertexShader: COPY_MESH_VERTEX,
      fragmentShader: pick('samplerCube', 'vec3( 1.0 - 2.0 * step( 0.5, vUv.x ), 0.0, 0.0 )'),
    }),
    0.5,
    -0.5,
  );
  let captured = false;
  const { settle } = display(renderer, () => {
    if (!captured) cubeCamera.update(renderer, surroundings);
    captured = true;
    renderer.render(scene, camera);
  });
  try {
    const at = await settle(
      (at) => (at(8, 8)[0] ?? 0) > 100 && (at(36, 8)[0] ?? 0) > 200 && (at(36, 56)[0] ?? 0) > 200,
    );
    near(at(16, 16), [188, 99, 0]);
    near(at(36, 16), [255, 0, 0]);
    near(at(60, 16), [0, 255, 0]);
    near(at(4, 48), [255, 255, 0]);
    near(at(28, 48), [0, 0, 255]);
    near(at(36, 48), [255, 0, 0]);
    near(at(60, 48), [0, 255, 0]);
  } finally {
    geometry.dispose();
    for (const material of [raw, volume, layered, cube]) material.dispose();
    volumeTexture.dispose();
    layeredTexture.dispose();
    cubeTarget.dispose();
    for (const mesh of walls) {
      mesh.geometry.dispose();
      mesh.material.dispose();
    }
    await renderer.dispose();
  }
}

/**
 * GLSL programs on the mesh kinds r187 gives them: an InstancedMesh's
 * program applies each `instanceMatrix`, a SkinnedMesh's skinning chunks see
 * the skinned vertex, and `onBeforeCompile` reaches Basic and Lambert too.
 */
export async function verifyWebGLProgramMeshKinds(shared: Shared) {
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
  const disposables: { dispose(): void }[] = [quad];
  const flat = (color: string) => `void main(){ gl_FragColor = vec4( ${color}, 1.0 ); }`;
  // Upper left: two instances through r187's own project_vertex chunk.
  const instancedProgram = new THREE.ShaderMaterial({
    vertexShader: `#include <common>
      void main(){
        #include <begin_vertex>
        #include <project_vertex>
      }`,
    fragmentShader: flat('vec3( 1.0, 0.0, 0.0 )'),
  });
  const instanced = new THREE.InstancedMesh(quad, instancedProgram, 2);
  instanced.setMatrixAt(0, new THREE.Matrix4().makeTranslation(-0.75, 0.5, 0));
  instanced.setMatrixAt(1, new THREE.Matrix4().makeTranslation(-0.25, 0.5, 0));
  // Upper right: one bone moves the quad down by half a unit.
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
  const skinnedProgram = new THREE.ShaderMaterial({
    vertexShader: `#include <common>
      #include <skinning_pars_vertex>
      void main(){
        #include <skinbase_vertex>
        #include <begin_vertex>
        #include <skinning_vertex>
        #include <project_vertex>
      }`,
    fragmentShader: flat('vec3( 0.0, 1.0, 0.0 )'),
  });
  const skinned = new THREE.SkinnedMesh(skinGeometry, skinnedProgram);
  skinned.position.set(0.5, 0.75, 0);
  const bone = new THREE.Bone();
  skinned.add(bone);
  skinned.bind(new THREE.Skeleton([bone]));
  bone.position.y = -0.5;
  // Lower left: a hooked Basic material, instanced.
  const hookedBasic = new THREE.MeshBasicMaterial({ color: 0xffffff });
  hookedBasic.onBeforeCompile = (shader) => {
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <color_fragment>',
      '#include <color_fragment>\ndiffuseColor.rgb *= vec3( 0.0, 0.0, 1.0 );',
    );
  };
  const basics = new THREE.InstancedMesh(quad, hookedBasic, 2);
  basics.setMatrixAt(0, new THREE.Matrix4().makeTranslation(-0.75, -0.5, 0));
  basics.setMatrixAt(1, new THREE.Matrix4().makeTranslation(-0.25, -0.5, 0));
  // Lower right: stock Lambert beside a hooked one that halves its green.
  const stockLambert = new THREE.MeshLambertMaterial({ color: 0xcccccc });
  const hookedLambert = new THREE.MeshLambertMaterial({ color: 0xcccccc });
  hookedLambert.onBeforeCompile = (shader) => {
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <map_fragment>',
      '#include <map_fragment>\ndiffuseColor.g *= 0.5;',
    );
  };
  const stock = new THREE.Mesh(quad, stockLambert);
  stock.position.set(0.3, -0.5, 0);
  const hooked = new THREE.Mesh(quad, hookedLambert);
  hooked.position.set(0.75, -0.5, 0);
  scene.add(instanced, skinned, basics, stock, hooked);
  disposables.push(
    instancedProgram,
    skinGeometry,
    skinnedProgram,
    hookedBasic,
    stockLambert,
    hookedLambert,
  );
  const { settle } = display(renderer, () => renderer.render(scene, camera));
  try {
    const at = await settle(
      (at) =>
        (at(8, 16)[0] ?? 0) > 200 &&
        (at(48, 24)[1] ?? 0) > 200 &&
        (at(8, 48)[2] ?? 0) > 200 &&
        (at(56, 48)[0] ?? 0) > 40 &&
        (at(42, 48)[0] ?? 0) > 40,
    );
    // Both instances, and nothing between them.
    near(at(8, 16), [255, 0, 0]);
    near(at(24, 16), [255, 0, 0]);
    near(at(16, 16), [0, 0, 0]);
    // The skinned quad left its bind position for the bone's.
    near(at(48, 24), [0, 255, 0]);
    near(at(48, 8), [0, 0, 0]);
    // The hooked Basic program's color, on both instances.
    near(at(8, 48), [0, 0, 255]);
    near(at(24, 48), [0, 0, 255]);
    // Native lighting on the hooked Lambert matches the stock one where the hook left it alone.
    const lit = at(42, 48);
    const edited = at(56, 48);
    near([edited[0] ?? 0, edited[2] ?? 0, 0], [lit[0] ?? 0, lit[2] ?? 0, 0], 3);
    expect(edited[1] ?? 0).toBeLessThan((lit[1] ?? 0) - 20);
  } finally {
    for (const item of disposables) item.dispose();
    instanced.dispose();
    basics.dispose();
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
  // A room lit by nothing: its walls are the light, as RoomEnvironment's are.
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
    // The metal reflects the walls: sRGB of 0.2 / 0.4 / 0.8 is 124 / 170 / 231.
    const at = await settle((at) => (at(32, 32)[2] ?? 0) > 150);
    near(at(32, 32), [124, 170, 231], 24);
    // Nothing but the sphere draws the environment.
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
 * Composer chains the native frame cannot lead: a RenderPass with an override
 * material, a fullscreen pass ahead of Bloom, and an offscreen composer whose
 * result an application reads from `readBuffer`.
 */
export async function verifyWebGLComposerModes(shared: Shared) {
  const renderer = new THREE.WebGLRenderer({ ...shared, antialias: false, stencil: false });
  renderer.setPixelRatio(1);
  renderer.setSize(SIZE, SIZE, false);
  const scene = new THREE.Scene();
  const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
  camera.position.z = 1;
  // A white quad over the left half.
  const quad = new THREE.Mesh(
    new THREE.PlaneGeometry(1, 2),
    new THREE.MeshBasicMaterial({ color: 0xffffff }),
  );
  quad.position.x = -0.5;
  scene.add(quad);
  const red = new THREE.MeshBasicMaterial({ color: 0xff0000 });
  const shader = (body: string) =>
    new ShaderPass({
      uniforms: { tDiffuse: { value: null } },
      vertexShader: COPY_VERTEX,
      fragmentShader: `uniform sampler2D tDiffuse; varying vec2 vUv;
        void main(){ vec4 c = texture2D( tDiffuse, vUv ); gl_FragColor = ${body}; }`,
    });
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
  // Leading passes write targets first: the observation arms after them.
  let arm = () => {};
  class ArmPass extends Pass {
    override needsSwap = false;
    override render() {
      arm();
    }
  }
  const observed = (composer: EffectComposer) => {
    const shown = display(renderer, () => composer.render(), true);
    arm = shown.arm;
    return shown;
  };
  try {
    // The override material draws every object.
    const overridden = new RenderPass(scene, camera, red);
    const first = chain(overridden, new ArmPass(), new OutputPass());
    let at = await observed(first).settle((at) => (at(16, 32)[0] ?? 0) > 200);
    near(at(16, 32), [255, 0, 0]);
    near(at(48, 32), [0, 0, 0]);
    // A fullscreen pass the native frame would only run after Bloom keeps its place.
    const tinted = chain(
      new RenderPass(scene, camera),
      shader('vec4( c.r, 0.0, c.b, 1.0 )'),
      new ArmPass(),
      new UnrealBloomPass(new THREE.Vector2(SIZE, SIZE), 0.01, 0, 1),
      new OutputPass(),
    );
    at = await observed(tinted).settle(
      (at) => (at(16, 32)[0] ?? 0) > 200 && (at(16, 32)[1] ?? 255) < 60,
    );
    expect(at(16, 32)[2]).toBeGreaterThan(200);
    expect(at(16, 32)[1]).toBeLessThan(60);
    // Offscreen: the result stays in readBuffer, linear and unencoded.
    const offscreen = chain(new RenderPass(scene, camera), shader('vec4( 1.0 - c.rgb, 1.0 )'));
    offscreen.renderToScreen = false;
    let texels: Uint16Array | undefined;
    for (let attempt = 0; attempt < 200 && texels === undefined; attempt++) {
      offscreen.render();
      await new Promise((resolve) => setTimeout(resolve, 10));
      try {
        const read = (await renderer.readRenderTargetPixelsAsync(
          offscreen.readBuffer,
          0,
          0,
          SIZE,
          SIZE,
        )) as Uint16Array;
        if (THREE.DataUtils.fromHalfFloat(read[(32 * SIZE + 48) * 4] ?? 0) > 0.5) texels = read;
      } catch (error) {
        if (!(error instanceof Error) || !/not-ready|preparation/.test(error.message)) throw error;
      }
    }
    if (texels === undefined) throw new Error('the offscreen composer never wrote its buffer');
    const texel = (column: number, row: number) =>
      [0, 1, 2].map((channel) =>
        THREE.DataUtils.fromHalfFloat(texels?.[(row * SIZE + column) * 4 + channel] ?? 0),
      );
    // The quad inverted to black, the empty half to white.
    for (const value of texel(16, 32)) expect(value).toBeLessThan(0.01);
    for (const value of texel(48, 32)) expect(value).toBeGreaterThan(0.99);
  } finally {
    for (const composer of composers) composer.dispose();
    for (const item of disposables) item.dispose();
    await renderer.dispose();
  }
}

/**
 * `SpotLight.map` projects its image through the light, as r187's spot map:
 * the image's bottom-left reaches the light's -X / -Y side of its cone.
 */
export async function verifyWebGLSpotLightMap(shared: Shared) {
  const renderer = new THREE.WebGLRenderer({ ...shared, antialias: false, stencil: false });
  renderer.setPixelRatio(1);
  renderer.setSize(SIZE, SIZE, false);
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 100);
  camera.position.z = 6;
  const wall = new THREE.Mesh(
    new THREE.PlaneGeometry(8, 8),
    new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 1 }),
  );
  scene.add(wall);
  // DataTexture rows run from the bottom: red, green below; blue, white above,
  // each a 2x2 block so linear filtering stays inside its quadrant.
  const quadrant = (column: number, row: number) =>
    row < 2 ? (column < 2 ? [255, 0, 0] : [0, 255, 0]) : column < 2 ? [0, 0, 255] : [255, 255, 255];
  const map = new THREE.DataTexture(
    new Uint8Array(
      Array.from({ length: 16 }, (_, index) => [
        ...quadrant(index % 4, Math.floor(index / 4)),
        255,
      ]).flat(),
    ),
    4,
    4,
  );
  map.magFilter = THREE.LinearFilter;
  map.needsUpdate = true;
  // About half of white on the wall: 30 / (25 pi).
  const spot = new THREE.SpotLight(0xffffff, 30, 0, Math.PI / 5, 0, 2);
  spot.position.set(0, 0, 5);
  spot.map = map;
  scene.add(spot, spot.target);
  const { settle } = display(renderer, () => renderer.render(scene, camera));
  const dominant = (pixel: readonly number[]) => pixel.indexOf(Math.max(...pixel));
  try {
    const at = await settle((at) => (at(16, 48)[0] ?? 0) > 40 && (at(48, 16)[0] ?? 0) > 40);
    const unsaturated = (pixel: readonly number[]) => expect(Math.max(...pixel)).toBeLessThan(250);
    for (const pixel of [at(16, 48), at(48, 48), at(16, 16), at(48, 16)]) unsaturated(pixel);
    expect(dominant(at(16, 48)), `${at(16, 48)}`).toBe(0);
    expect(dominant(at(48, 48)), `${at(48, 48)}`).toBe(1);
    expect(dominant(at(16, 16)), `${at(16, 16)}`).toBe(2);
    const white = at(48, 16);
    expect(Math.min(...white)).toBeGreaterThan(Math.max(...white) - 12);
    // The renderer binds one projector.
    const second = new THREE.SpotLight(0xffffff, 1);
    second.map = map;
    scene.add(second);
    expect(() => renderer.render(scene, camera)).toThrow(/second SpotLight.map/);
    scene.remove(second);
  } finally {
    wall.geometry.dispose();
    wall.material.dispose();
    map.dispose();
    await renderer.dispose();
  }
}

/**
 * Several views in one canvas, as r187's multiple-views example draws them:
 * each render sets a viewport, a scissor box and a clear color, and the
 * canvas outside the box keeps what earlier renders drew.
 */
export async function verifyWebGLViewports(shared: Shared) {
  const renderer = new THREE.WebGLRenderer({ ...shared, antialias: false, stencil: false });
  renderer.setPixelRatio(1);
  renderer.setSize(SIZE, SIZE, false);
  const scene = new THREE.Scene();
  const plane = new THREE.Mesh(
    // A small plane in the middle of the right view, its clear color around it.
    new THREE.PlaneGeometry(0.5, 0.5),
    new THREE.MeshBasicMaterial({ color: 0xffffff }),
  );
  scene.add(plane);
  // The left view looks away from the plane and shows its clear color alone.
  const away = new THREE.PerspectiveCamera(60, 0.5, 0.1, 100);
  away.position.z = 3;
  away.rotation.y = Math.PI;
  const toward = new THREE.PerspectiveCamera(30, 0.5, 0.1, 100);
  toward.position.z = 3;
  let arm = () => {};
  const view = (x: number, color: number, camera: THREE.Camera) => {
    renderer.setViewport(x, 0, SIZE / 2, SIZE);
    renderer.setScissor(x, 0, SIZE / 2, SIZE);
    renderer.setScissorTest(true);
    renderer.setClearColor(color);
    renderer.render(scene, camera);
  };
  const observed = display(
    renderer,
    () => {
      view(0, 0xff0000, away);
      arm();
      view(SIZE / 2, 0x0000ff, toward);
    },
    true,
  );
  arm = observed.arm;
  try {
    const at = await observed.settle(
      (at) => (at(8, 32)[0] ?? 0) > 200 && (at(48, 32)[1] ?? 0) > 200,
    );
    near(at(8, 32), [255, 0, 0]);
    near(at(24, 4), [255, 0, 0]);
    near(at(48, 32), [255, 255, 255]);
    near(at(40, 2), [0, 0, 255]);
    // Without a scissor test, WebGL's clear fills the whole canvas before the view.
    renderer.setScissorTest(false);
    renderer.setViewport(SIZE / 2, 0, SIZE / 2, SIZE);
    renderer.setClearColor(0x00ff00);
    const whole = await display(renderer, () => renderer.render(scene, toward)).settle(
      (at) => (at(8, 32)[1] ?? 0) > 200,
    );
    near(whole(8, 32), [0, 255, 0]);
    near(whole(48, 32), [255, 255, 255]);
    // A scissor box beyond the viewport would clear pixels no view covers.
    renderer.setScissorTest(true);
    renderer.setScissor(0, 0, SIZE, SIZE);
    expect(() => renderer.render(scene, toward)).toThrow(/scissor box outside the viewport/);
  } finally {
    plane.geometry.dispose();
    plane.material.dispose();
    await renderer.dispose();
  }
}
