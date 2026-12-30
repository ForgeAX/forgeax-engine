import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import Ajv2020 from 'ajv/dist/2020.js';
import type { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createPlaneGeometry, createPrimitiveMesh } from '@forgeax/engine-geometry';
import { admitShaderTemplateManifest } from '@forgeax/engine-shader';
import type { TextureAsset } from '@forgeax/engine-types';
import {
  Camera,
  DEFAULT_STANDARD_PROFILE,
  DirectionalLight,
  Materials,
  MeshFilter,
  MeshRenderer,
  PointLight,
  SpotLight,
  TONEMAP_ACES_FILMIC,
} from '@forgeax/engine-render';
import { createKernelCompatRenderer, type KernelCompatDebugDrawHost } from '@forgeax/engine-runtime';
import { Transform } from '@forgeax/engine-scene';
import { buildEngineShaderTemplateManifest } from '@forgeax/engine-vite-plugin-shader';
import { afterAll, describe, expect, it } from 'vitest';
import { rewriteShaderTemplateSources } from '../../../../../../packages/runtime/src/__tests__/shader-manifest-url.fixture';
import { drawReadyFrame } from '../../../../../../scripts/test/ready-render-frame.mjs';
import sceneCaseSchema from '../../../schemas/scene-case.schema.json' with { type: 'json' };
import { createForgeaxAdapter } from '../../../src/adapters/forgeax-adapter';
import { createThreeAdapter } from '../../../src/adapters/three-adapter';
import {
  decodeLinearHdrRgba16Float,
  projectObservation,
  validateAttachmentEvidence,
  type AttachmentEvidence,
} from '../../../src/capture/attachment-readback';
import { probeReadback } from '../../../src/capture/readback-probe';
import type { CaptureConfig } from '../../../src/capture/named-capture';
import { runParityMatrix } from '../../../src/cli/run-parity';
import { loadSceneCase } from '../../../src/contracts/load-scene-case';
import type { SceneCase } from '../../../src/contracts/types';
import { createPipelineEvidenceArtifact, writePipelineEvidence } from '../../../src/report/write-pipeline-evidence';
import {
  asSceneCase,
  compareSpotShadowRoi,
  compareSpotShadowToCanonicalExpected,
  createDirectLightCanonicalExpected,
  createDirectLightPairedRecord,
  currentDirectLightExactSha,
  directLightCarrierIdentity,
  directLightUnavailableByApi,
  measureSpotShadowDelta,
  perturbDirectLightCanonicalExpected,
  SPOT_SHADOW_SCENES,
  type DirectLightProvenance,
  type SpotShadowFalsifierId,
  type SpotShadowReceiverVariant,
  type SpotShadowScene,
} from '../spot-shadow-fixture';

const dawnReady = typeof navigator !== 'undefined' && navigator.gpu !== undefined;
// The direct-light matrix is a static producer contract. Its Browser parity
// adapter uses the same bounded 2-frame warmup while each artifact retains its
// producer-local frameId. The CI job opts into the bounded warmup because the
// partition runner already provides a fresh native process; local and nightly
// runs keep the longer window for debugging and full evidence collection.
const SPOT_SHADOW_CAPTURE_FRAMES = process.env.FORGEAX_DAWN_LIGHTWEIGHT === '1' ? 2 : 60;
const SPOT_SHADOW_FALSIFIER_CAPTURE_FRAMES =
  process.env.FORGEAX_DAWN_LIGHTWEIGHT === '1' ? 2 : 60;
// The partition runner gives each scene group a fresh native process.
// On Ubuntu lavapipe, the paired and falsifier captures can legitimately exceed
// the ordinary two-minute per-test budget. The runner bounds the complete
// process lifetime; keep the shorter default for a direct Vitest invocation.
const SPOT_SHADOW_HEAVY_TEST_TIMEOUT_MS = process.env.FORGEAX_DAWN_PARTITION === undefined
  ? 120_000
  : 600_000;
const lightCaseNames = ['directional', 'point', 'spot', 'khr-spot'] as const;
const casePaths = lightCaseNames.map((name) =>
  resolve(import.meta.dirname, `../cases/${name}-forward.json`),
);
const deferredCasePaths = lightCaseNames.map((name) =>
  resolve(import.meta.dirname, `../cases/${name}-deferred.json`),
);
const validate = new Ajv2020({ allErrors: true, strict: false }).compile(sceneCaseSchema);

async function dawnProvenance(backend: string): Promise<DirectLightProvenance> {
  const adapter = navigator.gpu === undefined ? null : await navigator.gpu.requestAdapter();
  const info = (adapter as unknown as { readonly info?: Record<string, unknown> } | null)?.info;
  const adapterInfo = info === undefined
    ? directLightUnavailableByApi('GPUAdapter.info is absent in the Dawn carrier')
    : { value: Object.fromEntries(Object.entries(info).map(([key, value]) => [key, String(value)])), source: 'GPUAdapter.info' };
  const versions = process.versions as unknown as Record<string, string | undefined>;
  return {
    os: { value: process.platform, source: 'node:process.platform' },
    arch: { value: process.arch, source: 'node:process.arch' },
    runtime: { value: process.version, source: 'node:process.version' },
    browser: directLightUnavailableByApi('Dawn is a Node carrier and has no browser identity'),
    backend: { value: backend, source: 'live linear-HDR observation.backendId' },
    adapter: { value: adapter === null ? 'unavailable-by-api' : 'available', source: 'navigator.gpu.requestAdapter()' },
    device: { value: 'available-by-capture', source: 'live Dawn capture created and read back linear HDR bytes' },
    adapterInfo,
    adapterCreation: { value: adapter === null ? 'unavailable-by-api' : 'available', source: 'navigator.gpu.requestAdapter()' },
    deviceCreation: { value: 'available-by-capture', source: 'live Dawn capture' },
    ...(versions.dawn === undefined ? {} : { dawnVersion: { value: versions.dawn, source: 'node:process.versions.dawn' } }),
  };
}

function mutateSpotShaderSource(source: string, falsifier: string): string {
  if (falsifier === 'tile-minus-one' || falsifier === 'wrong-tile') {
    const tile = falsifier === 'tile-minus-one' ? '-1' : '99';
    return source.replaceAll(
      /(let (?:tile|encoded_tile) = )bitcast<i32>\(light\.metadata\.y\);/g,
      `$1${tile};`,
    );
  }
  if (falsifier === 'eval-spot') {
    return source.replace(
      /(fn evalSpotShadowedLobes\([^{}]*\) -> DirectLobes \{)[\s\S]*?^\}/m,
      '$1\n  return DirectLobes(vec3<f32>(0.0), vec3<f32>(0.0), vec3<f32>(0.0));\n}',
    );
  }
  return source;
}

const manifestPath = process.env.FORGEAX_DAWN_SHADER_MANIFEST;
const sourceManifest = manifestPath === undefined
  ? await buildEngineShaderTemplateManifest()
  : admitShaderTemplateManifest(JSON.parse(readFileSync(manifestPath, 'utf8'))).unwrap().wire;
const falsifier = process.env.FORGEAX_DAWN_SPOT_SHADOW_FALSIFIER;
const shaderControl = falsifier === undefined
  ? undefined
  : rewriteShaderTemplateSources(sourceManifest, (source) => mutateSpotShaderSource(source, falsifier));
if (shaderControl?.patched === 0)
  throw new Error(`spot-shadow falsifier ${falsifier} did not match the template source`);
const ENGINE_MANIFEST = shaderControl?.manifest ?? sourceManifest;
const ENGINE_MANIFEST_URL = URL.createObjectURL(
  new Blob([JSON.stringify(ENGINE_MANIFEST)], { type: 'application/json' }),
);
afterAll(() => URL.revokeObjectURL(ENGINE_MANIFEST_URL));

interface DawnSurface {
  readonly canvas: HTMLCanvasElement;
  readonly getTexture: () => GPUTexture;
  readonly getFormat: () => string;
  readonly dispose: () => Promise<void>;
}

interface CapturedProducerEvidence {
  readonly evidence: AttachmentEvidence;
  readonly pipelineId: 'forgeax::standard';
  readonly copySrc: boolean;
  readonly lifetime: 'active' | 'retired';
  readonly errorCodes: readonly string[];
}

/**
 * A deliberately high-contrast cookie for the live surface falsifier.  The
 * texture is authored in the same TextureAsset POD shape used by a game
 * project, then resolved through the normal World shared-ref and GPU-resident
 * paths; no test-only shader or bind group is involved.
 */
function projectorTexture(): TextureAsset {
  return {
    kind: 'texture',
    shape: { viewDimension: '2d', extent: { width: 1, height: 1 } },
    format: 'rgba8unorm',
    data: Uint8Array.from([0, 0, 0, 255]),
    colorSpace: 'linear',
    mips: { kind: 'none' },
  };
}

function createDawnSurface(width: number, height: number): DawnSurface {
  let texture: GPUTexture | undefined;
  let device: GPUDevice | undefined;
  let format = 'rgba8unorm';
  const canvas = {
    width,
    height,
    getContext(kind: string): unknown {
      if (kind !== 'webgpu') return null;
      return {
        configure(desc: { device: GPUDevice; format?: GPUTextureFormat }) {
          texture?.destroy();
          device = desc.device;
          format = desc.format ?? 'rgba8unorm';
          texture = desc.device.createTexture({
            size: { width, height, depthOrArrayLayers: 1 },
            format,
            usage: 0x10 | 0x01,
            viewFormats: [format === 'rgba8unorm' ? 'rgba8unorm-srgb' : 'bgra8unorm-srgb'],
          });
        },
        unconfigure() {
          texture?.destroy();
          texture = undefined;
        },
        getCurrentTexture(): GPUTexture {
          if (texture === undefined) throw new Error('Dawn surface is not configured');
          return texture;
        },
      };
    },
    addEventListener() {},
    removeEventListener() {},
  } as unknown as HTMLCanvasElement;
  return {
    canvas,
    getTexture: () => {
      if (texture === undefined) throw new Error('Dawn surface texture is unavailable');
      return texture;
    },
    getFormat: () => format,
    dispose: async () => {
      try {
        await device?.queue.onSubmittedWorkDone();
      } finally {
        texture?.destroy();
        texture = undefined;
        if (device !== undefined) {
          device.destroy();
          expect((await device.lost).reason).toBe('destroyed');
          device = undefined;
        }
      }
    },
  };
}

function spawnDeferredCameraAndFloor(
  world: World,
  assets: AssetRegistry,
  sceneCase: SceneCase,
  spotScene: SpotShadowScene | undefined,
  receiver: SpotShadowReceiverVariant,
): void {
  const floorSize = spotScene?.floor.size ?? [2.8, 2.8];
  const plane = createPlaneGeometry(floorSize[0], floorSize[1]);
  if (!plane.ok) throw new Error(`deferred plane creation failed: ${plane.error.code}`);
  const meshHandle = assets.create(plane.value).unwrap();
  const materialHandle = assets.create(Materials.standard({
    baseColor: [0.55, 0.55, 0.6, 1],
    metallic: 0,
    roughness: 0.9,
    ...(receiver === 'clearcoat' ? { clearcoat: 1, clearcoatRoughness: 0.2 } : {}),
  })).unwrap();
  const camera = spotScene?.camera;
  const dims = spotScene?.scene ?? sceneCase.scene;
  world.spawn(
    {
      component: Transform,
      data: {
        pos: camera?.position ?? [0, 0, 3],
        quat: camera?.rotation ?? [0, 0, 0, 1],
      },
    },
    {
      component: Camera,
      data: {
        fov: ((camera?.fovDeg ?? 45) * Math.PI) / 180,
        aspect: dims.width / dims.height,
        near: 0.1,
        far: 100,
        tonemap: TONEMAP_ACES_FILMIC,
      },
    },
  ).unwrap();
  world.spawn(
    {
      component: Transform,
      data: {
        pos: spotScene?.floor.position ?? [0, 0, 0],
        quat: spotScene?.floor.rotation ?? [0, 0, 0, 1],
      },
    },
    { component: MeshFilter, data: { assetHandle: meshHandle } },
    { component: MeshRenderer, data: { materials: [materialHandle] } },
  ).unwrap();
}

function spawnDeferredOccluder(
  world: World,
  assets: AssetRegistry,
  spotScene: SpotShadowScene,
  falsifier?: SpotShadowFalsifierId,
): void {
  const occluderMaterial = assets.create(Materials.standard({
    baseColor: [0.85, 0.5, 0.25, 1],
    metallic: 0,
    roughness: 0.6,
  })).unwrap();
  const occluderPosition = falsifier === 'reverse-occlusion'
    ? ([
      spotScene.occluder.position[0],
      spotScene.floor.position[1] - spotScene.occluder.size[1],
      spotScene.occluder.position[2],
    ] as const)
    : spotScene.occluder.position;
  world.spawn(
    { component: Transform, data: { pos: occluderPosition } },
    { component: MeshFilter, data: { assetHandle: assets.create(createPrimitiveMesh('cube').unwrap()).unwrap() } },
    { component: MeshRenderer, data: { materials: [occluderMaterial] } },
  ).unwrap();
}

function spawnDeferredSpotAndClusterLights(
  world: World,
  assets: AssetRegistry,
  light: NonNullable<SceneCase['light']>,
  color: [number, number, number],
  spotScene: SpotShadowScene | undefined,
  falsifier: SpotShadowFalsifierId | undefined,
  projectorEnabled: boolean,
): void {
  const spot = spotScene?.light;
  const projectorHandle = projectorEnabled
    ? assets.create(projectorTexture()).unwrap()
    : undefined;
  world.spawn(
    { component: Transform, data: { pos: spot?.position ?? [0, 0, 2] } },
    { component: SpotLight, data: {
      direction: spot?.direction ?? light.direction ?? [0, 0, -1],
      color: spot?.color ?? color,
      intensity: spot?.intensity ?? light.intensity,
      range: spot?.range ?? light.range ?? 10,
      innerConeDeg: spot?.innerConeDeg ?? light.innerConeDeg ?? 0,
      outerConeDeg: spot?.outerConeDeg ?? light.outerConeDeg ?? 45,
      castShadow: falsifier === 'no-shadow-allocation' ? false : (spot?.castShadow ?? false),
      // Preserve the independent spot-shadow conformance oracle's resolution.
      mapSize: 1024,
      ...(projectorHandle === undefined ? {} : { projector: projectorHandle }),
    } },
  ).unwrap();

  world.spawn({
    component: DirectionalLight,
    data: { direction: [-0.2, -1, -0.3], color: [1, 1, 1], intensity: 0.5, castShadow: false },
  }).unwrap();
  const clusterPoints: readonly (readonly [readonly [number, number, number], readonly [number, number, number]])[] = [
    [[0.7, 0.2, 2], [1, 1, 1]],
    [[2.3, -3.3, -4], [1, 0, 0]],
    [[-4, 2, -12], [0, 1, 0]],
    [[0, 0, -3], [0, 0, 1]],
  ];
  for (const [position, pointColor] of clusterPoints) {
    world.spawn(
      { component: Transform, data: { pos: position } },
      { component: PointLight, data: { color: pointColor, intensity: 100, range: 50 } },
    ).unwrap();
  }
}

function spawnDeferredScene(
  world: World,
  assets: AssetRegistry,
  sceneCase: SceneCase,
  spotScene?: SpotShadowScene,
  falsifier?: SpotShadowFalsifierId,
  receiver: SpotShadowReceiverVariant = 'base',
  projectorEnabled = false,
): void {
  const light = sceneCase.light;
  if (light === undefined) throw new Error(`deferred case ${sceneCase.caseId} is missing light metadata`);
  spawnDeferredCameraAndFloor(world, assets, sceneCase, spotScene, receiver);
  if (spotScene !== undefined && falsifier !== 'no-caster') {
    spawnDeferredOccluder(world, assets, spotScene, falsifier);
  }
  const color: [number, number, number] = [light.color[0], light.color[1], light.color[2]];
  if (light.kind === 'directional') {
    world.spawn({ component: DirectionalLight, data: { direction: light.direction ?? [0, 0, -1], color, intensity: light.intensity, castShadow: false } }).unwrap();
    return;
  }
  if (light.kind === 'point') {
    world.spawn(
      { component: Transform, data: { pos: [0, 0, 2] } },
      { component: PointLight, data: { color, intensity: light.intensity, range: light.range ?? 10 } },
    ).unwrap();
    return;
  }
  spawnDeferredSpotAndClusterLights(world, assets, light, color, spotScene, falsifier, projectorEnabled);
}

async function readDeferredEvidence(
  legacyHost: KernelCompatDebugDrawHost,
  sceneCase: SceneCase,
  expectedPipelineId: 'forgeax::standard',
): Promise<CapturedProducerEvidence> {
  const linearResult = await legacyHost.observeCurrentFrame({ semantic: 'linear-hdr' });
  if (!linearResult.ok) throw new Error(`deferred linear readback failed: ${linearResult.error.code}`);
  if (linearResult.value.metadata.pipelineId !== 'forgeax::standard') {
    throw new Error(`deferred producer identity mismatch: ${linearResult.value.metadata.pipelineId}`);
  }
  const finalResult = await legacyHost.observeCurrentFrame({ semantic: 'final-display' });
  if (!finalResult.ok) throw new Error(`deferred display readback failed: ${finalResult.error.code}`);
  const finalBytes = finalResult.value.bytes;
  const evidence = {
    linearHdr: projectObservation('linearHdr', {
      status: 'ready',
      bytes: linearResult.value.bytes,
      format: linearResult.value.metadata.format,
      size: linearResult.value.metadata.size,
      rawHash: hashBytes(linearResult.value.bytes),
      frameId: linearResult.value.metadata.frameId,
      pipelineId: expectedPipelineId,
      backendId: linearResult.value.metadata.backendId,
    }),
    finalDisplay: projectObservation('finalDisplay', {
      status: 'ready',
      bytes: finalBytes,
      format: finalResult.value.metadata.format,
      size: finalResult.value.metadata.size,
      rawHash: hashBytes(finalBytes),
      frameId: linearResult.value.metadata.frameId,
      pipelineId: expectedPipelineId,
      backendId: linearResult.value.metadata.backendId,
    }),
  };
  return {
    evidence,
    pipelineId: expectedPipelineId,
    copySrc: (linearResult.value.metadata.usage & 0x01) !== 0,
    lifetime: linearResult.value.metadata.lifetime.state,
  };
}

async function capturePipelineEvidence(
  sceneCase: SceneCase,
  pipelineId: 'forgeax::standard',
  falsifier?: SpotShadowFalsifierId,
  receiver: SpotShadowReceiverVariant = 'base',
  captureFrames = SPOT_SHADOW_CAPTURE_FRAMES,
  projectorEnabled = false,
): Promise<CapturedProducerEvidence> {
  const surface = createDawnSurface(sceneCase.scene.width, sceneCase.scene.height);
  const expectedRenderPath = sceneCase.pipeline?.renderPath ?? 'forward';
  const constructed = await createKernelCompatRenderer(surface.canvas, { renderPlugins: [standard3dBrowserPlugin()],
    surfaceAlphaMode: 'premultiplied',
    standardProfile: { ...DEFAULT_STANDARD_PROFILE, renderPath: expectedRenderPath },
    bundler: { shaderManifestUrl: ENGINE_MANIFEST_URL },
  });
  if (!constructed.ok) {
    await surface.dispose();
    throw constructed.error;
  }
  const { renderer, debugDrawHost } = constructed.value;
  const legacyHost = debugDrawHost;
  const errorCodes: string[] = [];
  renderer.subscribe((event) => {
    if (event.kind === 'error') errorCodes.push(event.error.code);
  });
  let lease: import('@forgeax/engine-render').RenderWorldLease | undefined;
  try {
    if (renderer.inspect().profile.renderPath !== expectedRenderPath) {
      throw new Error(`direct-light ${pipelineId} selected ${renderer.inspect().profile.renderPath} instead of ${expectedRenderPath}`);
    }
    const world = new World({ assets: constructed.value.assets });
    const worldAttachment1 = renderer.attach(world);
    if (!worldAttachment1.ok) throw worldAttachment1.error;
    lease = worldAttachment1.value;
    const spotScene = sceneCase.caseId === 'direct-spot-forward'
      ? SPOT_SHADOW_SCENES.forward
      : sceneCase.caseId === 'direct-spot-deferred'
        ? SPOT_SHADOW_SCENES.deferred
        : undefined;
    spawnDeferredScene(world, constructed.value.assets, sceneCase, spotScene, falsifier, receiver, projectorEnabled);
    world.update().unwrap();
    for (let frame = 0; frame < captureFrames; frame += 1) {
      await drawReadyFrame(renderer, { source: lease });
      if (frame + 1 < captureFrames) world.update().unwrap();
    }
    return {
      ...(await readDeferredEvidence(legacyHost, sceneCase, pipelineId)),
      errorCodes,
    };
  } finally {
    lease?.dispose();
    try {
      const disposed = await renderer.dispose();
      if (!disposed.ok) throw disposed.error;
    } finally {
      await surface.dispose();
    }
  }
}

function hashBytes(bytes: Uint8Array): string {
  let hash = 0x811c9dc5;
  for (const byte of bytes) {
    hash ^= byte;
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function producerArtifactPath(basePath: string, caseId: string): string {
  return basePath.endsWith('.json')
    ? `${basePath.slice(0, -'.json'.length)}-${caseId}.json`
    : `${basePath}-${caseId}.json`;
}

async function createDeferredArtifact(
  sceneCase: SceneCase,
  capture: CapturedProducerEvidence,
): Promise<Awaited<ReturnType<typeof createPipelineEvidenceArtifact>>> {
  const linearHdr = capture.evidence.linearHdr;
  const finalDisplay = capture.evidence.finalDisplay;
  if (
    linearHdr.bytes === undefined
    || linearHdr.format === undefined
    || linearHdr.size === undefined
    || linearHdr.frameId === undefined
    || linearHdr.backendId === undefined
    || finalDisplay.bytes === undefined
    || finalDisplay.format === undefined
    || finalDisplay.size === undefined
  ) throw new Error(`deferred producer evidence is incomplete for ${sceneCase.caseId}`);
  return createPipelineEvidenceArtifact({
    invocationId: process.env.FORGEAX_PARITY_INVOCATION_ID ?? 'm4-dawn-artifact-contract',
    sceneCase,
    pipelineId: capture.pipelineId,
    runtimeId: 'dawn',
    backendId: linearHdr.backendId,
    frameId: linearHdr.frameId,
    copySrc: capture.copySrc,
    lifetime: capture.lifetime,
    provenance: {
      implementation: 'forgeax',
      version: 'workspace',
      renderer: 'dawn',
      adapterId: 'forgeax-dawn-deferred',
    },
    normalization: {
      authorityId: 'threeR184SquaredWindow',
      intensityScale: 1,
      rangeModel: 'squared-finite',
      coneModel: 'radians-to-degrees',
    },
    linearHdr,
    finalDisplay,
  });
}

describe('direct-light Dawn evidence contract', () => {
  it('captures one fixed spot-shadow scene through paired forward and deferred Dawn producers', async () => {
    if (!dawnReady) throw new Error('dawn-node navigator.gpu is required for spot-shadow paired evidence');
    const scene = SPOT_SHADOW_SCENES.deferred;
    for (const receiver of ['base', 'clearcoat'] as const) {
      const forwardCapture = await capturePipelineEvidence(
        asSceneCase(SPOT_SHADOW_SCENES.forward, 'forward'),
        'forgeax::standard',
        undefined,
        receiver,
      );
      const deferredCapture = await capturePipelineEvidence(
        asSceneCase(scene, 'deferred'),
        'forgeax::standard',
        undefined,
        receiver,
      );
      const forwardBytes = forwardCapture.evidence.linearHdr.bytes;
      const deferredBytes = deferredCapture.evidence.linearHdr.bytes;
      if (!(forwardBytes instanceof Uint8Array) || !(deferredBytes instanceof Uint8Array)) {
        throw new Error(`spot-shadow ${receiver} paired linear HDR bytes are unavailable`);
      }
      const forwardMetrics = measureSpotShadowDelta(forwardBytes, SPOT_SHADOW_SCENES.forward);
      const deferredMetrics = measureSpotShadowDelta(deferredBytes, scene);

      expect(forwardCapture.pipelineId).toBe('forgeax::standard');
      expect(deferredCapture.pipelineId).toBe('forgeax::standard');
      expect(forwardCapture.evidence.linearHdr.status).toBe('ready');
      expect(deferredCapture.evidence.linearHdr.status).toBe('ready');
      expect(forwardMetrics.delta, `${receiver} forward metrics`).toBeGreaterThan(scene.threshold.shadowDelta);
      expect(deferredMetrics.delta, JSON.stringify({ receiver, forwardMetrics, deferredMetrics })).toBeGreaterThan(scene.threshold.shadowDelta);
      expect(Math.abs(forwardMetrics.delta - deferredMetrics.delta), `${receiver} cross-pipeline metrics`).toBeLessThanOrEqual(scene.threshold.pipelineEpsilon);
      const record = createDirectLightPairedRecord({
        exactSha: currentDirectLightExactSha(),
        scene,
        receiver,
        legacyProjectedExpected: forwardMetrics,
        dawn: {
          ...directLightCarrierIdentity('dawn', deferredCapture.evidence.linearHdr.backendId ?? 'unavailable-by-api'),
          observed: deferredMetrics,
          provenance: await dawnProvenance(deferredCapture.evidence.linearHdr.backendId ?? 'unavailable-by-api'),
        },
      });
      console.log(`DIRECT_LIGHT_PAIRED_RECORD ${JSON.stringify(record)}`);
    }
  }, SPOT_SHADOW_HEAVY_TEST_TIMEOUT_MS);

  it('reports deferred spot-shadow falsifier pixels for an external baseline comparison', async () => {
    if (process.env.FORGEAX_DAWN_SPOT_SHADOW_METRICS !== '1') return;
    const falsifier = process.env.FORGEAX_DAWN_SPOT_SHADOW_FALSIFIER;
    if (falsifier !== undefined && falsifier !== 'tile-minus-one' && falsifier !== 'wrong-tile' && falsifier !== 'eval-spot') {
      throw new Error(`unknown deferred spot-shadow falsifier ${falsifier}`);
    }
    if (!dawnReady) throw new Error('dawn-node navigator.gpu is required for shader falsifiers');
    const metricPipeline = process.env.FORGEAX_DAWN_SPOT_SHADOW_PIPELINE === 'forward' ? 'forward' : 'deferred';
    const scene = metricPipeline === 'forward' ? SPOT_SHADOW_SCENES.forward : SPOT_SHADOW_SCENES.deferred;
    const sceneFalsifier = process.env.FORGEAX_DAWN_SPOT_SHADOW_SCENE_FALSIFIER as
      | SpotShadowFalsifierId | undefined;
    const capture = await capturePipelineEvidence(
      asSceneCase(scene, metricPipeline),
      'forgeax::standard',
      sceneFalsifier,
    );
    const bytes = capture.evidence.linearHdr.bytes;
    if (!(bytes instanceof Uint8Array)) {
      throw new Error(`${falsifier ?? 'baseline'} linear HDR bytes are unavailable`);
    }
    const metrics = measureSpotShadowDelta(bytes, scene);
    const canonical = createDirectLightCanonicalExpected(scene);
    const perturbedExpected = perturbDirectLightCanonicalExpected(canonical, 'base', 0, canonical.epsilonAbs + 0.01);
    const canonicalComparison = compareSpotShadowToCanonicalExpected(perturbedExpected, 'base', metrics);
    expect(canonicalComparison.verdict).toBe('non-pass');
    const record = {
      falsifier: falsifier ?? sceneFalsifier ?? 'baseline',
      bytes: bytes.byteLength,
      metrics,
      roi: scene.roi,
      epsilonAbs: canonical.epsilonAbs,
      canonicalComparison,
      hash: capture.evidence.linearHdr.rawHash,
    };
    console.log(`SPOT_SHADOW_METRICS ${JSON.stringify(record)}`);
    const metricsPath = process.env.FORGEAX_DAWN_SPOT_SHADOW_METRICS_OUT;
    if (metricsPath !== undefined) {
      writeFileSync(metricsPath, JSON.stringify(record));
    }
    expect(capture.pipelineId).toBe('forgeax::standard');
    expect(Number.isFinite(metrics.delta)).toBe(true);
  }, 120_000);

  for (const pipelineCase of [
    { scene: SPOT_SHADOW_SCENES.forward, pipeline: 'forward' as const, pipelineId: 'forgeax::standard' as const },
    { scene: SPOT_SHADOW_SCENES.deferred, pipeline: 'deferred' as const, pipelineId: 'forgeax::standard' as const },
  ]) {
    for (const receiver of ['base', 'clearcoat'] as const) {
      it(`keeps no-caster and no-shadow-allocation as real-pixel falsifiers (${pipelineCase.pipeline}/${receiver})`, async () => {
        if (!dawnReady) throw new Error('dawn-node navigator.gpu is required for spot-shadow falsifiers');
        const provenance = await dawnProvenance(pipelineCase.pipelineId);
        const baseline = await capturePipelineEvidence(
          asSceneCase(pipelineCase.scene, pipelineCase.pipeline),
          pipelineCase.pipelineId,
          undefined,
          receiver,
          SPOT_SHADOW_FALSIFIER_CAPTURE_FRAMES,
        );
        const baselineBytes = baseline.evidence.linearHdr.bytes;
        if (!(baselineBytes instanceof Uint8Array)) {
          throw new Error(
            `${pipelineCase.pipelineId}/${receiver}/baseline linear HDR bytes are unavailable`,
          );
        }
        const baselineMetrics = measureSpotShadowDelta(baselineBytes, pipelineCase.scene);
        for (const falsifier of ['no-caster', 'no-shadow-allocation', 'reverse-occlusion'] as const) {
          const capture = await capturePipelineEvidence(
            asSceneCase(pipelineCase.scene, pipelineCase.pipeline),
            pipelineCase.pipelineId,
            falsifier,
            receiver,
            SPOT_SHADOW_FALSIFIER_CAPTURE_FRAMES,
          );
          const bytes = capture.evidence.linearHdr.bytes;
          if (!(bytes instanceof Uint8Array)) throw new Error(`${pipelineCase.pipelineId}/${receiver}/${falsifier} linear HDR bytes are unavailable`);
          const metrics = measureSpotShadowDelta(bytes, pipelineCase.scene);
          const collapsedDelta = baselineMetrics.delta > pipelineCase.scene.threshold.shadowDelta
            ? baselineMetrics.delta - pipelineCase.scene.threshold.shadowDelta
            : pipelineCase.scene.threshold.shadowDelta;
          if (falsifier === 'no-caster' || falsifier === 'reverse-occlusion') {
            expect(metrics.delta, `${pipelineCase.pipelineId}/${receiver}/${falsifier} must collapse the shadow/lit ROI delta`).toBeLessThan(
              collapsedDelta,
            );
          } else {
            expect(metrics.delta, `${pipelineCase.pipelineId}/${receiver}/${falsifier} must not create a shadow delta`).toBeLessThanOrEqual(
              baselineMetrics.delta,
            );
          }
          const comparison = compareSpotShadowRoi(
            baselineMetrics,
            metrics,
            pipelineCase.scene.threshold.shadowDelta,
          );
          expect(comparison.verdict, `${pipelineCase.pipelineId}/${receiver}/${falsifier} ROI falsifier`).toBe('non-pass');
          console.log(`DIRECT_LIGHT_FALSIFIER_RECORD ${JSON.stringify({
            exactSha: currentDirectLightExactSha(),
            scene: { caseId: pipelineCase.scene.caseId, receiver, roi: pipelineCase.scene.roi, colorDomain: 'linearHdr' },
            adapter: directLightCarrierIdentity('dawn', capture.evidence.linearHdr.backendId ?? 'unavailable-by-api'),
            provenance,
            falsifier,
            comparison,
          })}`);
        }
      }, SPOT_SHADOW_HEAVY_TEST_TIMEOUT_MS);
    }
  }

  it('loads the required light, import, pipeline, and finite budget fields', async () => {
    const cases = await Promise.all(casePaths.map(async (path) => {
      const value = JSON.parse(readFileSync(path, 'utf8')) as unknown;
      expect(validate(value)).toBe(true);
      const result = await loadSceneCase(path);
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error(result.error.hint);
      return result.value;
    }));
    expect(cases.every((sceneCase) => sceneCase.pipeline?.identity === 'standard')).toBe(true);
    expect(cases.every((sceneCase) => sceneCase.pipeline?.engineId === 'forgeax::standard')).toBe(true);
    expect(cases.every((sceneCase) => sceneCase.pipeline?.renderPath === 'forward')).toBe(true);
    expect(cases.every((sceneCase) => sceneCase.light?.authorityId === 'threeR184SquaredWindow')).toBe(true);
    expect(cases.every((sceneCase) => sceneCase.import?.intensityScale === 1)).toBe(true);
    expect(cases.every((sceneCase) => Number.isFinite(sceneCase.budget.analyticMax))).toBe(true);
  });

  it('does not promote a final-only Dawn readback to paired parity evidence', () => {
    const probe = probeReadback({
      finalReadbackAvailable: true,
      linearReadbackAvailable: false,
      namedAttachmentAvailable: false,
      rawHashAvailable: true,
    });
    expect(probe.source).toBe('unavailable');
    expect(probe.linearReadback).toBe(false);
  });

  it('keeps light metadata and readback status in the case report', async () => {
    const loaded = await loadSceneCase(casePaths[0]!);
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) throw new Error(loaded.error.hint);
    const sceneCase = loaded.value;
    const config: CaptureConfig = {
      width: sceneCase.scene.width,
      height: sceneCase.scene.height,
      colorDomain: sceneCase.colorDomain,
      background: sceneCase.scene.background,
      ...(sceneCase.pipeline === undefined ? {} : { pipeline: sceneCase.pipeline.identity }),
      readback: probeReadback({
        finalReadbackAvailable: true,
        linearReadbackAvailable: false,
        namedAttachmentAvailable: false,
        rawHashAvailable: true,
      }),
    };
    const capture = { linear: [], final: [0, 0, 0, 255], config };
    const result = await runParityMatrix(
      [sceneCase],
      createForgeaxAdapter(async () => capture),
      createThreeAdapter(async () => capture),
      { expectedErrors: { [sceneCase.caseId]: 'status-incomplete' } },
    );
    const report = result.cases[0]?.report;
    expect(result.ok).toBe(true);
    expect(report?.pipeline?.engineId).toBe('forgeax::standard');
    expect(report?.light?.kind).toBe('directional');
    expect(report?.import?.intensityScale).toBe(1);
    expect(report?.readback).toEqual({ forgeax: 'unavailable', three: 'unavailable' });
    expect(report?.status).toBe('partial');
  });

  it.skipIf(!dawnReady)('requires a real Dawn adapter before evidence can be recorded', async () => {
    const adapter = await navigator.gpu.requestAdapter();
    expect(adapter).not.toBeNull();
  });

  for (const [index, lightKind] of lightCaseNames.entries()) {
    it(`captures independent deferred producer evidence (${lightKind})`, async () => {
      if (!dawnReady) throw new Error('dawn-node navigator.gpu is required for deferred producer evidence');
      const result = await loadSceneCase(deferredCasePaths[index]!);
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error(result.error.hint);
      const sceneCase = result.value;
      expect(sceneCase.pipeline?.identity).toBe('standard');
      expect(sceneCase.pipeline?.engineId).toBe('forgeax::standard');
      expect(sceneCase.pipeline?.renderPath).toBe('deferred');
      const deferredCapture = await capturePipelineEvidence(sceneCase, 'forgeax::standard');
      const evidence = deferredCapture.evidence;
      const evidenceValidation = validateAttachmentEvidence(evidence, 'forgeax::standard');
      expect(evidenceValidation.ok).toBe(true);
      expect(evidence.linearHdr.status).toBe('ready');
      expect(evidence.linearHdr.format).toBe('rgba16float');
      expect(evidence.linearHdr.bytes?.byteLength).toBeGreaterThan(0);
      expect(evidence.linearHdr.rawHash).toMatch(/^[0-9a-f]{8,}$/);
      expect(evidence.linearHdr.pipelineId).toBe('forgeax::standard');
      expect(evidence.finalDisplay.status).toBe('ready');
      expect(evidence.finalDisplay.format).toMatch(/^(rgba|bgra)8unorm$/);
      expect(evidence.finalDisplay.bytes?.byteLength).toBeGreaterThan(0);
      expect(evidence.finalDisplay.rawHash).toMatch(/^[0-9a-f]{8,}$/);
      expect(evidence.finalDisplay.rawHash).not.toBe(evidence.linearHdr.rawHash);
      const linearBytes = evidence.linearHdr.bytes;
      const finalBytes = evidence.finalDisplay.bytes;
      if (!(linearBytes instanceof Uint8Array) || !(finalBytes instanceof Uint8Array)) {
        throw new Error(`deferred evidence bytes are unavailable for ${sceneCase.caseId}`);
      }
      const forgeaxConfig: CaptureConfig = {
        width: sceneCase.scene.width,
        height: sceneCase.scene.height,
        colorDomain: sceneCase.colorDomain,
        background: sceneCase.scene.background,
        pipeline: 'standard',
        readback: {
          source: 'rhi-debug',
          linearReadback: true,
          finalReadback: true,
          namedAttachment: true,
          rawHash: true,
          requiresRhiDebugExtension: false,
        },
      };
      const threeConfig: CaptureConfig = {
        width: sceneCase.scene.width,
        height: sceneCase.scene.height,
        colorDomain: sceneCase.colorDomain,
        background: sceneCase.scene.background,
        pipeline: 'standard',
        readback: probeReadback({
          finalReadbackAvailable: true,
          linearReadbackAvailable: false,
          namedAttachmentAvailable: false,
          rawHashAvailable: true,
        }),
      };
      const reportResult = await runParityMatrix(
        [sceneCase],
        createForgeaxAdapter(async () => ({
          linear: Array.from(linearBytes),
          final: Array.from(finalBytes),
          config: forgeaxConfig,
          observations: evidence,
        })),
        createThreeAdapter(async () => ({ linear: [], final: [], config: threeConfig })),
        { expectedErrors: { [sceneCase.caseId]: 'status-incomplete' } },
      );
      expect(reportResult.ok).toBe(true);
      const report = reportResult.cases[0]?.report;
      expect(report?.attachmentEvidence?.linearHdr.pipelineId).toBe('forgeax::standard');
      expect(report?.attachmentEvidence?.finalDisplay.pipelineId).toBe('forgeax::standard');
      expect(report?.status).toBe('partial');
      const sourceCaseResult = await loadSceneCase(casePaths[index]!);
      expect(sourceCaseResult.ok).toBe(true);
      if (!sourceCaseResult.ok) throw new Error(sourceCaseResult.error.hint);
      const artifact = await createDeferredArtifact(sourceCaseResult.value, deferredCapture);
      expect(artifact.pipelineId).toBe('forgeax::standard');
      expect(artifact.runtimeId).toBe('dawn');
      expect(artifact.source).toBe('live-producer');
      expect(artifact.linearHdr.bytes).toEqual(Array.from(linearBytes));
      const outputPath = process.env.FORGEAX_PARITY_DEFERRED_ARTIFACT;
      if (outputPath !== undefined) {
        await writePipelineEvidence(
          producerArtifactPath(outputPath, sourceCaseResult.value.caseId),
          artifact,
        );
      }
    }, SPOT_SHADOW_HEAVY_TEST_TIMEOUT_MS);
  }
});
