import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import * as RK from '@forgeax/engine-render-kernel';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { ensureReady } from '@forgeax/engine-render-wasm';
import { bloom } from 'three/examples/jsm/tsl/display/BloomNode.js';
import { fxaa } from 'three/examples/jsm/tsl/display/FXAANode.js';
import { ao } from 'three/examples/jsm/tsl/display/GTAONode.js';
import {
  MeshBasicNodeMaterial,
  MeshPhysicalNodeMaterial,
  MeshStandardNodeMaterial,
} from 'three/src/materials/nodes/NodeMaterials.js';
import {
  ACESFilmicToneMapping,
  BoxGeometry,
  DataTexture,
  Mesh,
  NoToneMapping,
  PerspectiveCamera,
  PlaneGeometry,
  RGBAFormat,
  Scene,
  Vector3,
} from 'three/src/Three.Core.js';
import {
  cameraFar,
  cameraNear,
  cameraPosition,
  cameraProjectionMatrix,
  cameraViewMatrix,
  cos,
  deltaTime,
  float,
  frameId,
  materialReference,
  mix,
  pass,
  positionLocal,
  rtt,
  screenSize,
  screenUV,
  sin,
  texture,
  time,
  uniform,
  uv,
  vec3,
  vec4,
  viewportDepthTexture,
  viewportUV,
} from 'three/src/Three.TSL.js';
import { describe, expect, it, vi } from 'vitest';
import { ThinThreeAssetBridge } from '../assets/thin-asset-bridge.js';
import { PostProcessing } from '../post-processing.js';
import { ThinThreeSceneSync } from '../scene/thin-scene-sync.js';
import { compileTslPostGraph, ForgeaxWGSLNodeBuilder, PostFeatureAdapter } from '../tsl/index.js';

function must<T>(v: T | undefined): T {
  if (v === undefined) throw new Error('expected defined');
  return v;
}

function encodeFxsbManifest(entries: readonly (readonly [string, string])[]): Buffer {
  const chunks: Buffer[] = [];
  const header = Buffer.alloc(12);
  header.write('FXSB', 0, 'ascii');
  header.writeUInt32LE(1, 4);
  header.writeUInt32LE(entries.length, 8);
  chunks.push(header);
  for (const [name, wgsl] of entries) {
    const nb = Buffer.from(name, 'utf8');
    const wb = Buffer.from(wgsl, 'utf8');
    const nl = Buffer.alloc(4);
    const wl = Buffer.alloc(4);
    nl.writeUInt32LE(nb.length, 0);
    wl.writeUInt32LE(wb.length, 0);
    chunks.push(nl, nb, wl, wb);
  }
  return Buffer.concat(chunks);
}

function resolveShaderCheckBin(): string | undefined {
  const candidates = [
    process.env.FORGEAX_SHADER_BACKEND_CHECK_BIN,
    resolve(
      process.cwd(),
      'packages/render-kernel/rust/target/release/forgeax-shader-backend-check',
    ),
    resolve(
      process.cwd(),
      '../../packages/render-kernel/rust/target/release/forgeax-shader-backend-check',
    ),
    resolve(
      __dirname,
      '../../../../../packages/render-kernel/rust/target/release/forgeax-shader-backend-check',
    ),
  ];
  return candidates.find((p): p is string => Boolean(p && existsSync(p)));
}

function makeQuadGeometry(half = 1.1) {
  const positions = new Float32Array([
    -half,
    -half,
    0,
    half,
    -half,
    0,
    half,
    half,
    0,
    -half,
    half,
    0,
  ]);
  const normals = new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]);
  const uvs = new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]);
  const indices = new Uint16Array([0, 1, 2, 0, 2, 3]);
  return { vertices: RK.packKernelMeshVertices(positions, normals, uvs), indices };
}

function makeCamera(z = 3, tonemap: 'none' | 'aces' = 'none') {
  const view = new Float32Array(16);
  const proj = new Float32Array(16);
  const viewProj = new Float32Array(16);
  RK.kernelMat4LookAt([0, 0, z], [0, 0, 0], [0, 1, 0], view);
  RK.kernelMat4Perspective((55 * Math.PI) / 180, 1, 0.1, 50, proj);
  RK.kernelMat4Multiply(proj, view, viewProj);
  return {
    view,
    proj,
    viewProj,
    position: [0, 0, z] as const,
    clearColor: [0, 0, 0, 1] as const,
    tonemap,
    exposure: 1.0,
  };
}

function sampleRgba(
  pixels: Uint8Array,
  width: number,
  x: number,
  y: number,
): [number, number, number, number] {
  const o = (y * width + x) * 4;
  return [pixels[o] ?? 0, pixels[o + 1] ?? 0, pixels[o + 2] ?? 0, pixels[o + 3] ?? 0];
}

async function createHeadlessDawnHarness() {
  const mod = (await ensureReady()) as unknown as RK.WasmWgpuKernelModule;
  const kernel = await RK.WasmWgpuRenderKernel.createForCanvas(mod, null, 'webgpu');
  const renderer = RK.KernelStandardSceneRenderer.create(kernel, {
    headless: true,
    outputFormat: 'rgba8unorm',
  }).unwrap();
  RK.mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);
  return {
    kernel,
    renderer,
    dispose() {
      renderer.dispose();
      kernel.dispose();
    },
  };
}

function collectTslAndPostShaders(): readonly (readonly [string, string])[] {
  const builder = new ForgeaxWGSLNodeBuilder();
  const entries: [string, string][] = [];
  const pushPlan = (tag: string, res: ReturnType<ForgeaxWGSLNodeBuilder['compileMaterial']>) => {
    if (res.compiled?.wgsl) entries.push([`surface-host/${tag}`, res.compiled.wgsl]);
    if (res.standaloneWgsl) entries.push([`standalone/${tag}`, res.standaloneWgsl]);
    const kp = res.kernelPlan;
    if (!kp) return;
    entries.push([`4bgl-surface/${tag}`, kp.surfaceWgsl]);
    entries.push([`4bgl-skinned/${tag}`, kp.skinnedSurfaceWgsl]);
    if (kp.shadowWgsl) entries.push([`4bgl-shadow/${tag}`, kp.shadowWgsl]);
    if (kp.gbufferWgsl) entries.push([`4bgl-gbuffer/${tag}`, kp.gbufferWgsl]);
  };

  const texA = new DataTexture(new Uint8Array([255, 128, 64, 255]), 1, 1, RGBAFormat);
  const pbrTime = new MeshStandardNodeMaterial();
  pbrTime.colorNode = mix(
    texture(texA, uv()).rgb,
    vec3(
      sin(time.add(deltaTime)).mul(0.5).add(0.5),
      float(frameId).mul(0.01),
      cameraNear.div(cameraFar),
    ),
    0.5,
  ) as never;
  pbrTime.roughnessNode = uniform(0.35) as never;
  pbrTime.metalnessNode = uniform(0.65) as never;
  pushPlan('pbr-time-tex', builder.compileMaterial(pbrTime as unknown as Record<string, unknown>));

  const physMat = new MeshPhysicalNodeMaterial() as unknown as Record<string, unknown>;
  physMat.map = texA;
  physMat.gain = new Vector3(0.8, 0.9, 1.0);
  physMat.toneMapped = false;
  const refMap = materialReference('map', 'texture') as unknown as ReturnType<typeof texture>;
  physMat.colorNode = refMap.rgb.mul(materialReference('gain', 'vec3'));
  physMat.clearcoatNode = float(0.75);
  physMat.clearcoatRoughnessNode = float(0.2);
  physMat.maskNode = uv().x.sub(0.2);
  physMat.positionNode = positionLocal.add(vec3(0.0, sin(time).mul(0.1), 0.0));
  pushPlan('phys-pos-mask-cc-matref', builder.compileMaterial(physMat));

  const depthGlobals = new MeshStandardNodeMaterial();
  const clipProbe = cameraProjectionMatrix.mul(cameraViewMatrix).mul(vec4(cameraPosition, 1.0));
  depthGlobals.emissiveNode = vec3(
    viewportDepthTexture(screenUV),
    viewportUV.x.add(clipProbe.w.mul(0.0001)),
    screenUV.y.div(screenSize.y.max(1.0)),
  ) as never;
  pushPlan(
    'reverse-z-depth-globals',
    builder.compileMaterial(depthGlobals as unknown as Record<string, unknown>),
  );

  const unlit = new MeshBasicNodeMaterial();
  unlit.fragmentNode = vec4(uv().x, uv().y, 0.5, 1.0) as never;
  pushPlan(
    'unlit-standalone',
    builder.compileMaterial(unlit as unknown as Record<string, unknown>),
  );

  const sceneA = new Scene();
  const sceneB = new Scene();
  const cam = new PerspectiveCamera(60, 1, 0.1, 100);
  const pA = pass(sceneA, cam);
  const pB = pass(sceneB, cam);
  const aoN = ao(pA.getTextureNode('depth'), pA.getTextureNode('normal'), cam);
  const rttN = rtt(
    vec4(
      pA
        .getTextureNode('output')
        .rgb.add(pB.getTextureNode('output').rgb)
        .add(pA.getTextureNode('diffuseColor').rgb.mul(0.1))
        .add(vec3(pA.getTextureNode('metalness').r, pA.getTextureNode('roughness').r, 0.0))
        .add(pA.getTextureNode('velocity').rgb.mul(0.05)),
      1.0,
    ),
  );
  const bloomN = bloom(rttN, 0.6, 0.4, 0.7);
  const postRoot = fxaa(
    vec4(
      rttN.rgb
        .mul(aoN.getTextureNode().r)
        .add(bloomN.rgb)
        .add(vec3(pA.getTextureNode('depth').r.mul(0.05))),
      1.0,
    ),
  );
  const postHdr = compileTslPostGraph(postRoot, {
    outputColorTransform: true,
    toneMapping: ACESFilmicToneMapping,
  });
  const postLinear = compileTslPostGraph(pA.getTextureNode('depth'), {
    outputColorTransform: false,
    toneMapping: NoToneMapping,
  });
  for (const [label, plan] of [
    ['hdr', postHdr],
    ['linear', postLinear],
  ] as const) {
    for (const st of plan.passes ?? []) {
      entries.push([`post-${label}/${st.name}`, st.wgsl]);
      if (st.wgslMsaa) entries.push([`post-${label}/${st.name}.msaa`, st.wgslMsaa]);
    }
  }
  return entries;
}

describe('Cutover #1 ForgeaxWGSLNodeBuilder & PostFeatureAdapter — Naga/MSL + Dawn GPU', () => {
  it('lowers all generated TSL surface/4-BGL/shadow/gbuffer & PostProcessing WGSL through Rust naga + Metal MSL 2.4', () => {
    const shaders = collectTslAndPostShaders();
    expect(shaders.length).toBeGreaterThanOrEqual(20);
    for (const [name, wgsl] of shaders) {
      expect(wgsl.length, `shader ${name} must be non-empty`).toBeGreaterThan(32);
    }
    const bin = resolveShaderCheckBin();
    if (!bin) {
      if (process.env.FORGEAX_REQUIRE_SHADER_BACKEND_CHECK === '1') {
        throw new Error(
          'FORGEAX_REQUIRE_SHADER_BACKEND_CHECK=1 requires forgeax-shader-backend-check release binary to exist.',
        );
      }
      return;
    }
    const res = spawnSync(bin, [], {
      input: encodeFxsbManifest(shaders),
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    });
    expect(res.status, res.stderr || res.stdout).toBe(0);
    const summary = JSON.parse(res.stdout.trim()) as {
      ok: boolean;
      checkedShaders: number;
      backends: string[];
      spvBytes: number;
      mslBytes: number;
      hlslBytes: number;
    };
    expect(summary.ok).toBe(true);
    expect(summary.checkedShaders).toBe(shaders.length);
    expect(summary.backends).toContain('msl-2.4');
    expect(summary.spvBytes).toBeGreaterThan(0);
    expect(summary.mslBytes).toBeGreaterThan(0);
    expect(summary.hlslBytes).toBeGreaterThan(0);
  }, 30_000);

  it('animates global time on Dawn GPU with requiresPerFrameCpuRepack === false and 0 per-frame CPU uniform uploads', async () => {
    const h = await createHeadlessDawnHarness();
    try {
      const builder = new ForgeaxWGSLNodeBuilder();
      const mat = new MeshBasicNodeMaterial();
      mat.fragmentNode = vec4(
        sin(time).clamp(0.0, 1.0),
        cos(time).clamp(0.0, 1.0),
        0.25,
        1.0,
      ) as never;
      const compiled = builder.compileMaterial(mat as unknown as Record<string, unknown>);
      const plan = must(compiled.kernelPlan);
      expect(plan).toBeDefined();
      expect(compiled.requiresPerFrameCpuRepack).toBe(false);
      expect(plan.requiresPerFrameCpuRepack).toBe(false);

      const src = h.renderer.createSceneSource('tsl-time').unwrap();
      const quad = makeQuadGeometry(1.5);
      src.ensureMesh({ key: 'q', vertices: quad.vertices, indices: quad.indices }).unwrap();
      src
        .registerCustomShader(plan.shaderKey, plan.surfaceWgsl, {
          customMaterialLayout: plan.customMaterialLayout,
        })
        .unwrap();
      src
        .ensureMaterial({
          key: 'm-time',
          baseColor: [1, 1, 1, 1],
          unlit: true,
          customShaderKey: plan.shaderKey,
          extraParams: plan.packExtraUniforms(mat as unknown as Record<string, unknown>),
        })
        .unwrap();
      const idMat = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
      src
        .syncIncremental({
          upserts: [{ entityId: 1, meshKey: 'q', materialKey: 'm-time', worldMatrix: idMat }],
        })
        .unwrap();

      const camera = makeCamera(2.5, 'none');
      h.renderer
        .renderCompositeFrame({
          width: 32,
          height: 32,
          camera,
          elapsedSeconds: 0.0,
          deltaSeconds: 0.016,
          readbackTicketId: 101,
        })
        .unwrap();
      const img0 = (await h.renderer.readbackTicket(101)).unwrap();
      const px0 = sampleRgba(img0.pixels, 32, 16, 16);
      expect(px0[0]).toBeLessThan(15);
      expect(px0[1]).toBeGreaterThan(220);

      // Frame 2: advance elapsedSeconds to PI/2 with ZERO updateMaterialExtraParams calls!
      h.renderer
        .renderCompositeFrame({
          width: 32,
          height: 32,
          camera,
          elapsedSeconds: Math.PI / 2,
          deltaSeconds: 0.016,
          readbackTicketId: 102,
        })
        .unwrap();
      const img1 = (await h.renderer.readbackTicket(102)).unwrap();
      const px1 = sampleRgba(img1.pixels, 32, 16, 16);
      expect(px1[0]).toBeGreaterThan(220);
      expect(px1[1]).toBeLessThan(15);
    } finally {
      h.dispose();
    }
  }, 60_000);

  it('executes positionNode displacement, maskNode discard, MaterialReferenceNode, and Reverse-Z viewportDepthTexture on Dawn GPU', async () => {
    const h = await createHeadlessDawnHarness();
    try {
      const builder = new ForgeaxWGSLNodeBuilder();
      const whiteTex = new DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1, RGBAFormat);
      const mat = new MeshBasicNodeMaterial() as unknown as Record<string, unknown>;
      mat.gain = new Vector3(0.0, 1.0, 1.0);
      mat.colorNode = texture(whiteTex, uv())
        .rgb.mul(materialReference('gain', 'vec3'))
        .mul(viewportDepthTexture(screenUV));
      mat.positionNode = positionLocal.add(vec3(0.85, 0.0, 0.0));
      mat.maskNode = uv().y.sub(0.5);

      const plan = must(builder.compileMaterial(mat).kernelPlan);
      expect(plan.usesViewportDepth).toBe(true);
      const offColorId = h.kernel.assets
        .createTexture({
          width: 32,
          height: 32,
          mipLevelCount: 1,
          format: RK.TEXTURE_FORMAT_RGBA8_UNORM,
          usage: 0x10 | 0x04 | 0x01,
          label: 'test.revz.offcolor',
        })
        .unwrap();
      const depthSnapId = h.kernel.assets
        .createTexture({
          width: 32,
          height: 32,
          mipLevelCount: 1,
          format: RK.TEXTURE_FORMAT_DEPTH32_FLOAT,
          usage: 0x10 | 0x04,
          label: 'test.revz.depth',
        })
        .unwrap();

      // Render a real Reverse-Z depth prepass blocker quad into depthSnapId (far z = -2.0 -> high standard-Z ~0.98)
      const blockerSrc = h.renderer.createSceneSource('blocker').unwrap();
      const bigQuad = makeQuadGeometry(4.0);
      blockerSrc
        .ensureMesh({ key: 'bq', vertices: bigQuad.vertices, indices: bigQuad.indices })
        .unwrap();
      blockerSrc.ensureMaterial({ key: 'bm', baseColor: [1, 1, 1, 1], unlit: true }).unwrap();
      const zMat = (z: number) =>
        new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, z, 1]);
      blockerSrc
        .syncIncremental({
          upserts: [{ entityId: 1, meshKey: 'bq', materialKey: 'bm', worldMatrix: zMat(-2.0) }],
        })
        .unwrap();
      const camera = makeCamera(3.0, 'none');
      h.renderer
        .renderCompositeFrame({
          width: 32,
          height: 32,
          camera,
          outputTextureId: offColorId,
          outputTextureFormats: ['rgba8unorm'],
          outputDepthTextureId: depthSnapId,
        })
        .unwrap();
      blockerSrc.dispose();

      const src = h.renderer.createSceneSource('tsl-features').unwrap();
      const quad = makeQuadGeometry(0.75);
      src.ensureMesh({ key: 'q', vertices: quad.vertices, indices: quad.indices }).unwrap();
      src
        .ensureTexture({
          key: 'white',
          width: 1,
          height: 1,
          data: new Uint8Array([255, 255, 255, 255]),
          srgb: false,
        })
        .unwrap();
      const customBindings: RK.KernelStandardMaterialCustomBinding[] = [];
      for (const s of plan.samplerSlots) {
        src.ensureSampler(s.samplerKey, s.desc).unwrap();
        customBindings.push({
          binding: s.group1Binding,
          kind: 'sampler',
          samplerKey: s.samplerKey,
        });
      }
      for (const sl of plan.textureSlots) {
        if (sl.isViewportDepth) {
          customBindings.push({
            binding: sl.group1Binding,
            kind: 'texture',
            textureId: depthSnapId,
          });
        } else {
          customBindings.push({ binding: sl.group1Binding, kind: 'texture', textureKey: 'white' });
        }
      }
      src
        .registerCustomShader(plan.shaderKey, plan.surfaceWgsl, {
          customMaterialLayout: plan.customMaterialLayout,
        })
        .unwrap();
      src
        .ensureMaterial({
          key: 'm-feat',
          baseColor: [1, 1, 1, 1],
          unlit: true,
          customShaderKey: plan.shaderKey,
          extraParams: plan.packExtraUniforms(mat),
          customBindings,
        })
        .unwrap();
      src
        .syncIncremental({
          upserts: [{ entityId: 1, meshKey: 'q', materialKey: 'm-feat', worldMatrix: zMat(0) }],
        })
        .unwrap();

      h.renderer
        .renderCompositeFrame({ width: 32, height: 32, camera, readbackTicketId: 201 })
        .unwrap();
      const img1 = (await h.renderer.readbackTicket(201)).unwrap();
      const pxLeft = sampleRgba(img1.pixels, 32, 4, 8);
      const pxTopRight = sampleRgba(img1.pixels, 32, 24, 8);
      const pxBotRight = sampleRgba(img1.pixels, 32, 24, 24);
      expect(pxLeft[1]).toBeLessThan(10);
      expect(pxBotRight[1]).toBeLessThan(10);
      expect(pxTopRight[0]).toBeLessThan(15);
      expect(pxTopRight[1]).toBeGreaterThan(220);
      expect(pxTopRight[2]).toBeGreaterThan(220);

      // Re-render Reverse-Z depth prepass with NEAR blocker (z = 2.85, dist = 0.15 from cam z=3, near=0.1 -> Reverse-Z ~0.67 -> standard-Z ~0.33!)
      // and update MaterialReferenceNode (`mat.gain`) to red without shader recompilation!
      src.dispose();
      const blocker2 = h.renderer.createSceneSource('blocker2').unwrap();
      blocker2
        .ensureMesh({ key: 'bq', vertices: bigQuad.vertices, indices: bigQuad.indices })
        .unwrap();
      blocker2.ensureMaterial({ key: 'bm', baseColor: [1, 1, 1, 1], unlit: true }).unwrap();
      blocker2
        .syncIncremental({
          upserts: [{ entityId: 1, meshKey: 'bq', materialKey: 'bm', worldMatrix: zMat(2.85) }],
        })
        .unwrap();
      h.renderer
        .renderCompositeFrame({
          width: 32,
          height: 32,
          camera,
          outputTextureId: offColorId,
          outputTextureFormats: ['rgba8unorm'],
          outputDepthTextureId: depthSnapId,
        })
        .unwrap();
      blocker2.dispose();

      const src2 = h.renderer.createSceneSource('tsl-features-2').unwrap();
      src2.ensureMesh({ key: 'q', vertices: quad.vertices, indices: quad.indices }).unwrap();
      src2
        .ensureTexture({
          key: 'white',
          width: 1,
          height: 1,
          data: new Uint8Array([255, 255, 255, 255]),
          srgb: false,
        })
        .unwrap();
      for (const s of plan.samplerSlots) src2.ensureSampler(s.samplerKey, s.desc).unwrap();
      src2
        .registerCustomShader(plan.shaderKey, plan.surfaceWgsl, {
          customMaterialLayout: plan.customMaterialLayout,
        })
        .unwrap();
      src2
        .ensureMaterial({
          key: 'm-feat',
          baseColor: [1, 1, 1, 1],
          unlit: true,
          customShaderKey: plan.shaderKey,
          extraParams: plan.packExtraUniforms(mat),
          customBindings,
        })
        .unwrap();
      mat.gain = new Vector3(1.0, 0.0, 0.0);
      src2.updateMaterialExtraParams('m-feat', plan.packExtraUniforms(mat));
      src2
        .syncIncremental({
          upserts: [{ entityId: 1, meshKey: 'q', materialKey: 'm-feat', worldMatrix: zMat(0) }],
        })
        .unwrap();
      h.renderer
        .renderCompositeFrame({ width: 32, height: 32, camera, readbackTicketId: 202 })
        .unwrap();
      const img2 = (await h.renderer.readbackTicket(202)).unwrap();
      const pxTopRight2 = sampleRgba(img2.pixels, 32, 24, 8);
      expect(pxTopRight2[0]).toBeGreaterThan(60);
      expect(pxTopRight2[0]).toBeLessThan(175);
      expect(pxTopRight2[1]).toBeLessThan(10);
      h.kernel.assets.destroyTexture(offColorId);
      h.kernel.assets.destroyTexture(depthSnapId);
    } finally {
      h.dispose();
    }
  }, 60_000);

  it('executes PostFeatureAdapter + PostProcessing multi-stage graphs (rtt, uniform, bloom, ao, Reverse-Z depth, outputColorTransform) on Dawn GPU', async () => {
    const h = await createHeadlessDawnHarness();
    try {
      const adapter = new PostFeatureAdapter({
        assets: h.kernel.assets,
        hdrFormat: 'rgba16float',
        outputFormat: 'rgba8unorm',
      });
      h.renderer.registerFeature(adapter.kernelFeature).unwrap();
      h.renderer.setFeatureEnabled(adapter.kernelFeature.name, false);

      const src = h.renderer.createSceneSource('post-scene').unwrap();
      const quad = makeQuadGeometry(1.5);
      src.ensureMesh({ key: 'q', vertices: quad.vertices, indices: quad.indices }).unwrap();
      src.ensureMaterial({ key: 'red', baseColor: [1.0, 0.0, 0.0, 1.0], unlit: true }).unwrap();
      const idMat = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
      src
        .syncIncremental({
          upserts: [{ entityId: 1, meshKey: 'q', materialKey: 'red', worldMatrix: idMat }],
        })
        .unwrap();

      const threeScene = new Scene();
      const threeCam = new PerspectiveCamera(55, 1, 0.1, 50);
      threeCam.position.set(0, 0, 2.5);
      threeCam.updateMatrixWorld();
      const scenePass = pass(threeScene, threeCam);
      const uScale = uniform(0.5);
      // Swap R <-> B inside an RTT stage so red scene becomes blue!
      const swapped = rtt(vec4(scenePass.getTextureNode('output').bgr.mul(uScale), 1.0));
      const post = new PostProcessing({ toneMapping: NoToneMapping }, swapped);

      // 1. outputColorTransform = true (sRGB encoded 0.5 -> ~188)
      post.outputColorTransform = true;
      const planSrgb = must(post.compilePlan());
      const sync1 = adapter.sync(planSrgb, threeCam, NoToneMapping, 1.0);
      expect(sync1.enabled).toBe(true);
      h.renderer.setFeatureEnabled(adapter.kernelFeature.name, true);
      const cam = makeCamera(2.5, 'none');
      h.renderer
        .renderCompositeFrame({ width: 32, height: 32, camera: cam, readbackTicketId: 301 })
        .unwrap();
      const imgSrgb = (await h.renderer.readbackTicket(301)).unwrap();
      const pxSrgb = sampleRgba(imgSrgb.pixels, 32, 16, 16);
      expect(pxSrgb[0]).toBeLessThan(10);
      expect(pxSrgb[2]).toBeGreaterThan(170);

      // 2. outputColorTransform = false (linear 0.5 -> ~127)
      post.outputColorTransform = false;
      post.needsUpdate = true;
      const planLin = must(post.compilePlan());
      if (adapter.sync(planLin, threeCam, NoToneMapping, 1.0).topologyChanged)
        h.renderer.invalidateFeatureGraph();
      h.renderer
        .renderCompositeFrame({ width: 32, height: 32, camera: cam, readbackTicketId: 302 })
        .unwrap();
      const imgLin = (await h.renderer.readbackTicket(302)).unwrap();
      const pxLin = sampleRgba(imgLin.pixels, 32, 16, 16);
      expect(pxLin[0]).toBeLessThan(10);
      expect(pxLin[2]).toBeGreaterThan(115);
      expect(pxLin[2]).toBeLessThan(140);

      // 3. Multi-stage AO + Bloom + Reverse-Z scene depth post chain
      const aoStage = ao(
        scenePass.getTextureNode('depth'),
        scenePass.getTextureNode('normal'),
        threeCam,
      );
      const bloomStage = bloom(scenePass.getTextureNode('output'), 0.8, 0.4, 0.2);
      const depthVis = scenePass.getTextureNode('depth').r;
      const fxGraph = vec4(
        scenePass
          .getTextureNode('output')
          .rgb.mul(aoStage.getTextureNode().r)
          .add(bloomStage.rgb)
          .add(vec3(0.0, depthVis, 0.0)),
        1.0,
      );
      const fxPlan = must(
        compileTslPostGraph(fxGraph, {
          outputColorTransform: false,
          toneMapping: NoToneMapping,
        }),
      );
      expect(fxPlan.usesDepth).toBe(true);
      if (adapter.sync(fxPlan, threeCam, NoToneMapping, 1.0).topologyChanged)
        h.renderer.invalidateFeatureGraph();
      h.renderer
        .renderCompositeFrame({ width: 32, height: 32, camera: cam, readbackTicketId: 303 })
        .unwrap();
      const imgFx = (await h.renderer.readbackTicket(303)).unwrap();
      const pxFx = sampleRgba(imgFx.pixels, 32, 16, 16);
      // Red channel from scene + bloom, green channel from restored standard-Z depth > 0!
      expect(pxFx[0]).toBeGreaterThan(200);
      expect(pxFx[1]).toBeGreaterThan(100);

      post.dispose();
      adapter.dispose();
    } finally {
      h.dispose();
    }
  }, 60_000);

  it('pre-registers textured and transparent direct tsl-v28:... JSON entries (without inner shaderKey or customMaterialLayout) on Dawn GPU with zero late-roam registerCustomShader calls', async () => {
    const h = await createHeadlessDawnHarness();
    try {
      const greenTex = new DataTexture(new Uint8Array([0, 235, 0, 255]), 1, 1, RGBAFormat);
      greenTex.needsUpdate = true;
      const makeTexturedTransMat = () => {
        const m = new MeshBasicNodeMaterial({ transparent: true, opacity: 0.9 });
        m.colorNode = texture(greenTex, uv()).rgb;
        m.opacityNode = float(0.9);
        return m;
      };

      const baker = new ForgeaxWGSLNodeBuilder({ load: () => null, save: () => {} });
      const bakedPlan = must(
        baker.compileMaterial(makeTexturedTransMat() as unknown as Record<string, unknown>)
          .kernelPlan,
      );
      const compact = must(bakedPlan.compact);
      const rawDirectJson = JSON.stringify({
        v: RK.TSL_TEMPLATE_DISK_CACHE_VERSION,
        kernelShaderHash: RK.TSL_TEMPLATE_CACHE_HASH,
        entries: { [bakedPlan.shaderKey]: { compact } },
      });

      const hydratedBuilder = new ForgeaxWGSLNodeBuilder({ load: () => null, save: () => {} });
      expect(hydratedBuilder.hydratePersistedTemplates(rawDirectJson, true)).toBe(1);
      const bridge = new ThinThreeAssetBridge(h.renderer, { tslBuilder: hydratedBuilder });
      // Prewarm under offscreen preserveOpaqueAlpha=false first
      expect(bridge.prewarmPersistedSurfaceShaders(false)).toBeGreaterThanOrEqual(6);

      const regSpy = vi.spyOn(h.renderer, 'registerCustomShader');
      const src = h.renderer.createSceneSource('v14-direct-v28-dawn').unwrap();
      const sink = new ThinThreeSceneSync(src, bridge);
      const scene = new Scene();
      const quadMesh = new Mesh(new PlaneGeometry(3, 3), makeTexturedTransMat());
      const boxCheck = new BoxGeometry(0.1, 0.1, 0.1);
      boxCheck.dispose();
      scene.add(quadMesh);

      // Sync under swapchain preserveOpaqueAlpha=true (requests blendKey='normal:opaque-a')
      const syncOut = sink
        .syncScene(scene, {
          shadowMapEnabled: false,
          updateMatrices: true,
          preserveOpaqueAlpha: true,
        })
        .unwrap();
      expect(regSpy).toHaveBeenCalledTimes(0);

      h.renderer
        .renderExternalSceneFrame({
          width: 32,
          height: 32,
          camera: {
            ...makeCamera(2.5, 'none'),
            clearColor: [0, 0, 0, 1],
            transparentQueueCount: syncOut.transparentQueueCount,
          },
          lights: syncOut.lights,
          readbackTicketId: 401,
        })
        .unwrap();
      const img = (await h.renderer.readbackTicket(401)).unwrap();
      const px = sampleRgba(img.pixels, 32, 16, 16);
      expect(px[0]).toBeLessThan(30);
      expect(px[1]).toBeGreaterThan(190);
      expect(px[2]).toBeLessThan(60);
      expect(px[3]).toBe(255);
      regSpy.mockRestore();
      bridge.dispose();
    } finally {
      h.dispose();
    }
  }, 30_000);
});
