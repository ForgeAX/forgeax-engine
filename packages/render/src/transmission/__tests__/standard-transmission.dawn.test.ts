import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createPlaneGeometry } from '@forgeax/engine-geometry';
import {
  Camera,
  DEFAULT_STANDARD_PROFILE,
  DirectionalLight,
  type FrameReceipt,
  Materials,
  MeshFilter,
  MeshRenderer,
  PointLight,
  TONEMAP_LINEAR,
} from '@forgeax/engine-render';
import { Transform } from '@forgeax/engine-scene';
import type { TextureAsset } from '@forgeax/engine-types';
import { afterEach, describe, expect, it } from 'vitest';
import { completeReadyFrame } from '../../../../../scripts/test/ready-render-frame.mjs';
import { shaderManifestUrl } from '../../../../runtime/src/__tests__/shader-manifest-url.fixture';
import { constructRuntimeRendererHost } from '../../../../runtime/src/internal-renderer-host-shim';

const WIDTH = 32;
const HEIGHT = 32;
const TEXTURE_USAGE_COPY_SRC = 0x01;
const TEXTURE_USAGE_RENDER_ATTACHMENT = 0x10;
const BUFFER_USAGE_MAP_READ = 0x0001;
const BUFFER_USAGE_COPY_DST = 0x0008;
const GPU_MAP_MODE_READ = 0x0001;
const TEST_REACTIVE = 0;
const LIGHTWEIGHT_DAWN = process.env.FORGEAX_DAWN_LIGHTWEIGHT === '1';
const ROSTER_SMOKE = process.env.FORGEAX_DAWN_ROSTER_SMOKE === '1';
const requestedSmokeFrames = Number.parseInt(process.env.SMOKE_MIN_FRAMES ?? '60', 10);
const ROSTER_SMOKE_FRAMES =
  Number.isInteger(requestedSmokeFrames) && requestedSmokeFrames > 0 ? requestedSmokeFrames : 60;

const ENGINE_MANIFEST = await (async () => {
  const { buildEngineShaderTemplateManifest } = await import('@forgeax/engine-vite-plugin-shader');
  return buildEngineShaderTemplateManifest();
})();
const ENGINE_MANIFEST_URL = shaderManifestUrl(ENGINE_MANIFEST);

interface TransmissionCase {
  readonly name: string;
  readonly transmission: number;
  readonly ior: number;
  readonly thickness: number;
  readonly roughness: number;
  readonly roughRefraction?: boolean;
  readonly forceCopy?: boolean;
  readonly attenuationColor: readonly [number, number, number];
  readonly attenuationDistance?: number;
  readonly transmissionTexture?: number;
  readonly thicknessTexture?: number;
  readonly masked?: boolean;
  readonly overlap?: boolean;
  readonly renderPath?: 'forward' | 'deferred';
  readonly surfaceQuat?: readonly [number, number, number, number];
  readonly directionalLight?: boolean;
  readonly directionalShadow?: boolean;
  readonly alternateRoughBacks?: boolean;
  readonly cycleOpaque?: boolean;
  readonly localLight?: boolean;
  readonly splitBackdrop?: boolean;
  /** Clamp the device below the dedicated 21-texture transmission layout. */
  readonly sampledTextureLimit?: number;
  /** Author a split metallic map, which owns a shared-transmission host pair. */
  readonly metallicTexture?: boolean;
}

function textureAsset(value: number): TextureAsset {
  const channel = Math.round(value * 255);
  return {
    kind: 'texture',
    shape: { viewDimension: '2d', extent: { width: 1, height: 1 } },
    format: 'rgba8unorm',
    data: Uint8Array.from([channel, channel, channel, 255]),
    colorSpace: 'linear',
    mips: { kind: 'none' },
  };
}

async function readCenter(
  device: GPUDevice,
  target: GPUTexture,
): Promise<[number, number, number, number]> {
  const bytesPerRow = Math.ceil((WIDTH * 4) / 256) * 256;
  const readback = device.createBuffer({
    size: bytesPerRow * HEIGHT,
    usage: BUFFER_USAGE_MAP_READ | BUFFER_USAGE_COPY_DST,
  });
  const encoder = device.createCommandEncoder();
  encoder.copyTextureToBuffer(
    { texture: target },
    { buffer: readback, bytesPerRow, rowsPerImage: HEIGHT },
    { width: WIDTH, height: HEIGHT, depthOrArrayLayers: 1 },
  );
  device.queue.submit([encoder.finish()]);
  await readback.mapAsync(GPU_MAP_MODE_READ);
  const bytes = new Uint8Array(readback.getMappedRange().slice(0));
  readback.unmap();
  readback.destroy();
  const offset = Math.floor(HEIGHT / 2) * bytesPerRow + Math.floor(WIDTH / 2) * 4;
  return [
    bytes[offset] ?? 0,
    bytes[offset + 1] ?? 0,
    bytes[offset + 2] ?? 0,
    bytes[offset + 3] ?? 0,
  ];
}

// Parameter comparisons share only an initialized host. Each sample still owns
// a fresh World/lease; constrained 16-texture devices never share a native host
// with ordinary limits. The next test starts from fresh devices again.
const hosts = new Map<number | undefined, Promise<TransmissionHost>>();
let nativeDeviceRequests = 0;
type TransmissionHost = Awaited<ReturnType<typeof createTransmissionHost>>;

async function createTransmissionHost(testCase: TransmissionCase) {
  let device: GPUDevice | undefined;
  let configuredDevice: GPUDevice | undefined;
  let target: GPUTexture | undefined;
  const opaqueMaterialBindings: number[][] = [];
  const originalRequestAdapter = globalThis.navigator.gpu.requestAdapter.bind(
    globalThis.navigator.gpu,
  );
  globalThis.navigator.gpu.requestAdapter = async (options) => {
    const adapter = await originalRequestAdapter(options);
    if (adapter === null) return adapter;
    const requestDevice = adapter.requestDevice.bind(adapter);
    adapter.requestDevice = async (descriptor) => {
      const next = await requestDevice(
        testCase.sampledTextureLimit === undefined
          ? descriptor
          : {
              ...descriptor,
              requiredLimits: {
                ...descriptor?.requiredLimits,
                maxSampledTexturesPerShaderStage: testCase.sampledTextureLimit,
              },
            },
      );
      const createBindGroup = next.createBindGroup.bind(next);
      next.createBindGroup = (description) => {
        const group = createBindGroup(description);
        if (description.layout.label === 'pbr-opaque-material-bgl') {
          opaqueMaterialBindings.push(Array.from(description.entries, (entry) => entry.binding));
        }
        return group;
      };
      nativeDeviceRequests++;
      device ??= next;
      return next;
    };
    return adapter;
  };
  const canvas = {
    width: WIDTH,
    height: HEIGHT,
    getContext(kind: string): unknown {
      if (kind !== 'webgpu') return null;
      return {
        configure(desc: { device: GPUDevice; format?: GPUTextureFormat }) {
          configuredDevice ??= desc.device;
          target ??= desc.device.createTexture({
            size: { width: WIDTH, height: HEIGHT, depthOrArrayLayers: 1 },
            format: desc.format ?? 'rgba8unorm',
            usage: TEXTURE_USAGE_COPY_SRC | TEXTURE_USAGE_RENDER_ATTACHMENT,
            viewFormats: ['rgba8unorm-srgb'],
          });
        },
        unconfigure() {},
        getCurrentTexture() {
          if (target === undefined) throw new Error('render target was not configured');
          return target;
        },
      };
    },
    addEventListener() {},
    removeEventListener() {},
  } as unknown as HTMLCanvasElement;

  let host: Awaited<ReturnType<typeof constructRuntimeRendererHost>>;
  try {
    host = await constructRuntimeRendererHost(
      canvas,
      {
        standardProfile: {
          ...DEFAULT_STANDARD_PROFILE,
          renderPath: testCase.renderPath ?? DEFAULT_STANDARD_PROFILE.renderPath,
        },
      },
      { shaderManifestUrl: ENGINE_MANIFEST_URL },
    );
  } finally {
    globalThis.navigator.gpu.requestAdapter = originalRequestAdapter;
  }
  expect(host.ok).toBe(true);
  if (!host.ok || device === undefined) {
    throw new Error('runtime Dawn renderer was not ready');
  }

  return {
    ...host.value,
    device,
    opaqueMaterialBindings,
    renderPath: undefined as TransmissionCase['renderPath'],
    roughRefraction: undefined as boolean | undefined,
    get configuredDevice() {
      return configuredDevice;
    },
    get target() {
      return target;
    },
  };
}

afterEach(async () => {
  const pending = [...hosts.values()];
  const maximum = hosts.size;
  hosts.clear();
  try {
    for (const value of pending) {
      const { renderer, device, target } = await value;
      await device.queue.onSubmittedWorkDone();
      const disposed = await renderer.dispose();
      if (!disposed.ok) throw disposed.error;
      target?.destroy();
      device.destroy();
      expect((await device.lost).reason).toBe('destroyed');
    }
    expect(nativeDeviceRequests, 'real devices per transmission comparison').toBeGreaterThan(0);
    expect(maximum, 'separate native limit cohorts').toBeLessThanOrEqual(2);
    expect(nativeDeviceRequests, 'real devices per transmission comparison').toBeLessThanOrEqual(
      maximum,
    );
  } finally {
    nativeDeviceRequests = 0;
  }
});

function selectTransmissionProfile(host: TransmissionHost, testCase: TransmissionCase): void {
  const next = testCase.renderPath ?? DEFAULT_STANDARD_PROFILE.renderPath;
  // The first sample explicitly installs its profile. Only later samples with
  // the same accepted path retain this test's ready host and graph epoch.
  const roughRefraction = testCase.roughRefraction ?? testCase.alternateRoughBacks === true;
  if (host.renderPath === next && host.roughRefraction === roughRefraction) return;
  const selected = host.renderer.setProfile({
    ...DEFAULT_STANDARD_PROFILE,
    renderPath: next,
    roughRefraction,
  });
  if (!selected.ok) throw selected.error;
  host.renderPath = next;
  host.roughRefraction = roughRefraction;
}

function assertChangingTransmissionPasses(
  names: readonly string[],
  frame: number,
  phase: number,
  doubleSided: boolean,
): void {
  expect(names.includes('transmission-backs'), `submitted frame ${frame}: ${names.join(',')}`).toBe(
    doubleSided,
  );
  expect(names.includes('transmission-backdrop-mip')).toBe(doubleSided);
  expect(names.includes('transmission-forward')).toBe(phase !== 2);
  const merging = names.includes('transmission-forward-merge');
  const copying = names.includes('transmission-backdrop-copy');
  expect(copying || merging).toBe(phase !== 2);
  if (doubleSided) {
    expect(copying).toBe(true);
    expect(names.indexOf('transmission-backs')).toBeLessThan(
      names.lastIndexOf('transmission-backdrop-copy'),
    );
    expect(names.lastIndexOf('transmission-backdrop-mip')).toBeLessThan(
      names.indexOf('transmission-forward'),
    );
  }
}

async function renderCase(
  testCase: TransmissionCase,
  frameCount = 1,
): Promise<{
  readonly pixel: readonly [number, number, number, number];
  readonly passNames: readonly string[];
  readonly observation: boolean;
  readonly errors: readonly string[];
  readonly errorEvents: readonly { readonly code: string; readonly detail?: unknown }[];
  readonly framesObserved: number;
  readonly opaqueMaterialBindings: readonly (readonly number[])[];
}> {
  let pending = hosts.get(testCase.sampledTextureLimit);
  if (pending === undefined) {
    pending = createTransmissionHost(testCase);
    hosts.set(testCase.sampledTextureLimit, pending);
  }
  const fixture = await pending;
  const firstOpaqueBinding = fixture.opaqueMaterialBindings.length;
  const { renderer, device } = fixture;
  selectTransmissionProfile(fixture, testCase);
  let lease: ReturnType<typeof renderer.attach> | undefined;
  const errors: { readonly code: string; readonly detail?: unknown }[] = [];
  const unsubscribe = renderer.subscribe((event) => {
    if (event.kind === 'error') errors.push(event.error);
  });
  try {
    const assets = new AssetRegistry();
    const world = new World({ assets });
    lease = renderer.attach(world);
    if (!lease.ok) throw lease.error;
    const activeLease = lease.value;
    const plane = createPlaneGeometry(2, 2);
    if (!plane.ok) throw plane.error;
    const mesh = assets
      .create({
        ...plane.value,
        materialSlots: [{ slotName: 'Default' }],
      })
      .unwrap();
    const transmissionHandle =
      testCase.transmissionTexture === undefined
        ? undefined
        : assets.create(textureAsset(testCase.transmissionTexture)).unwrap();
    const thicknessHandle =
      testCase.thicknessTexture === undefined
        ? undefined
        : assets.create(textureAsset(testCase.thicknessTexture)).unwrap();
    const material = Materials.standard({
      baseColor: [0.7, 0.8, 0.9, testCase.masked ? 0.35 : 1],
      metallic: 0,
      roughness: testCase.roughness,
      transmission: testCase.transmission,
      ior: testCase.ior,
      thickness: testCase.thickness,
      attenuationColor: testCase.attenuationColor,
      ...(testCase.attenuationDistance === undefined
        ? {}
        : { attenuationDistance: testCase.attenuationDistance }),
      ...(testCase.masked
        ? {
            queue: 2450,
            alphaCutoff: 0.5,
            baseColorTexture: {
              texture: assets
                .create({
                  kind: 'texture',
                  shape: { viewDimension: '2d', extent: { width: 2, height: 2 } },
                  format: 'rgba8unorm',
                  data: Uint8Array.from([
                    255, 255, 255, 0, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 0,
                  ]),
                  colorSpace: 'linear',
                  mips: { kind: 'none' },
                })
                .unwrap(),
            },
          }
        : { queue: 2000 }),
      ...(testCase.surfaceQuat === undefined ? {} : { renderState: { cullMode: 'none' as const } }),
      ...(testCase.forceCopy
        ? {
            renderState: {
              blend: {
                color: { srcFactor: 'one' as const, dstFactor: 'zero' as const },
                alpha: { srcFactor: 'one' as const, dstFactor: 'zero' as const },
              },
            },
          }
        : {}),
      ...(transmissionHandle === undefined
        ? {}
        : { transmissionTexture: { texture: transmissionHandle as never } }),
      ...(thicknessHandle === undefined
        ? {}
        : { thicknessTexture: { texture: thicknessHandle as never } }),
      ...(testCase.metallicTexture === true
        ? {
            metallicTexture: {
              texture: assets.create(textureAsset(0)).unwrap() as never,
            },
          }
        : {}),
    });
    const materialHandle = assets.create(material).unwrap();
    const changingMaterial = () => {
      if (!testCase.alternateRoughBacks) return undefined;
      const forward = material.passes?.find((pass) => pass.name === 'forward');
      if (forward === undefined || material.passes === undefined)
        throw new Error('Missing Forward pass');
      return assets
        .create({
          ...material,
          values: { ...material.values, roughness: 0.65 },
          passes: [
            {
              ...forward,
              name: 'transmission-back',
              renderState: {
                ...forward.renderState,
                tags: { LightMode: 'TransmissionBack' },
                cullMode: 'front',
              },
            },
            ...material.passes,
          ],
        })
        .unwrap();
    };
    const roughBacks = changingMaterial();
    const opaque = testCase.cycleOpaque
      ? assets.create({ ...material, values: { ...material.values, transmission: 0 } }).unwrap()
      : undefined;
    const meshEntity = world.spawn(
      {
        component: Transform,
        data: testCase.surfaceQuat === undefined ? {} : { quat: testCase.surfaceQuat },
      },
      { component: MeshFilter, data: { assetHandle: mesh } },
      { component: MeshRenderer, data: { materials: [materialHandle] } },
    );
    expect(meshEntity.ok, `${testCase.name}: mesh spawn must succeed`).toBe(true);
    if (!meshEntity.ok) throw meshEntity.error;
    if (testCase.overlap) {
      const overlay = Materials.unlit([0.1, 0.9, 0.2, 0.35], {
        queue: 3000,
        renderState: {
          cullMode: 'none',
          depthWriteEnabled: false,
          blend: {
            color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' },
            alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
          },
        },
      });
      const overlayHandle = assets.create(overlay).unwrap();
      const overlayEntity = world.spawn(
        { component: Transform, data: { pos: [0, 0, -0.1] } },
        { component: MeshFilter, data: { assetHandle: mesh } },
        { component: MeshRenderer, data: { materials: [overlayHandle] } },
      );
      expect(overlayEntity.ok, `${testCase.name}: overlay spawn must succeed`).toBe(true);
      if (!overlayEntity.ok) throw overlayEntity.error;
    }
    if (testCase.splitBackdrop) {
      for (const [color, y] of [
        [[1, 0, 0, 1], 2],
        [[0, 0, 1, 1], -2],
      ] as const) {
        const half = assets.create(Materials.unlit(color)).unwrap();
        const halfEntity = world.spawn(
          { component: Transform, data: { pos: [0, y, -2], scale: [3, 2, 1] } },
          { component: MeshFilter, data: { assetHandle: mesh } },
          { component: MeshRenderer, data: { materials: [half] } },
        );
        expect(halfEntity.ok, `${testCase.name}: backdrop spawn must succeed`).toBe(true);
        if (!halfEntity.ok) throw halfEntity.error;
      }
    }
    const cameraEntity = world.spawn(
      { component: Transform, data: { pos: [0, 0, 3] } },
      {
        component: Camera,
        data: {
          fov: Math.PI / 4,
          aspect: 1,
          near: 0.1,
          far: 10,
          tonemap: TONEMAP_LINEAR,
          clearColor: [0.05, 0.1, 0.15, 1],
        },
      },
    );
    expect(cameraEntity.ok, `${testCase.name}: camera spawn must succeed`).toBe(true);
    if (!cameraEntity.ok) throw cameraEntity.error;
    if (testCase.directionalLight !== false) {
      const lightEntity = world.spawn({
        component: DirectionalLight,
        data: {
          direction: [0, 0, -1],
          color: [1, 1, 1],
          intensity: 1,
          castShadow: testCase.directionalShadow === true,
          mapSize: 32,
          cascadeCount: 1,
          shadowDistance: 8,
        },
      });
      expect(lightEntity.ok, `${testCase.name}: light spawn must succeed`).toBe(true);
      if (!lightEntity.ok) throw lightEntity.error;
    }
    if (testCase.localLight === true) {
      const localLightEntity = world.spawn(
        { component: Transform, data: { pos: [0, 0, 1] } },
        { component: PointLight, data: { intensity: 8, range: 10 } },
      );
      expect(localLightEntity.ok, `${testCase.name}: local light spawn must succeed`).toBe(true);
      if (!localLightEntity.ok) throw localLightEntity.error;
    }
    if (!Number.isSafeInteger(frameCount) || frameCount < 1)
      throw new Error(`invalid transmission frame count: ${frameCount}`);
    world.update().unwrap();
    let lastDraw: FrameReceipt | undefined;
    const phasePixels: number[][] = [];
    for (let frame = 0; frame < frameCount; frame += 1) {
      const phase = frame % (opaque === undefined ? 2 : 3);
      const doubleSided = phase === 0;
      if (roughBacks !== undefined) {
        world
          .set(meshEntity.value, MeshRenderer, {
            materials: [
              doubleSided
                ? roughBacks
                : phase === 2 && opaque !== undefined
                  ? opaque
                  : materialHandle,
            ],
          })
          .unwrap();
      }
      if (testCase.directionalShadow)
        world.set(meshEntity.value, Transform, { pos: [phase * 0.01, 0, 0] }).unwrap();
      if (frame > 0 || roughBacks !== undefined) world.update(1 / 60).unwrap();
      const drawn = await completeReadyFrame(() => {
        const submitted = renderer.draw({ source: activeLease });
        if (!submitted.ok) throw submitted.error;
        return submitted.value;
      }).catch((cause) => {
        throw new Error(`Transmission frame ${testCase.name}: ${JSON.stringify(cause)}`, { cause });
      });
      lastDraw = drawn;
      if (roughBacks !== undefined) {
        const state = renderer.inspect();
        const names = state.perFramePassNames;
        assertChangingTransmissionPasses(names, frame, phase, doubleSided);
        if (opaque !== undefined) {
          if (frame < 3 || frame >= frameCount - 3) {
            const target = fixture.target;
            if (target === undefined) throw new Error('missing completed material-cycle output');
            const pixel = await readCenter(fixture.configuredDevice ?? device, target);
            if (frame < 3) phasePixels[phase] = pixel;
            else expect(pixel).toEqual(phasePixels[phase]);
          }
        }
      }
    }
    if (lastDraw === undefined) throw new Error('transmission smoke did not submit a frame');
    const observation = await renderer.observe(lastDraw, { include: ['draws', 'bindings'] });
    expect(observation.ok).toBe(true);
    await device.queue.onSubmittedWorkDone();
    const target = fixture.target;
    if (target === undefined) throw new Error('render target was not configured after draw');
    const renderDevice = fixture.configuredDevice ?? device;
    if (testCase.sampledTextureLimit !== undefined)
      expect(renderDevice.limits.maxSampledTexturesPerShaderStage).toBe(
        testCase.sampledTextureLimit,
      );
    const passNames = renderer.inspect().perFramePassNames;
    expect(renderer.inspect().renderScene.projectionRecords).toBeGreaterThanOrEqual(1);
    return {
      pixel: await readCenter(renderDevice, target),
      passNames,
      observation: observation.ok,
      errors: errors.map((error) => error.code),
      errorEvents: errors,
      framesObserved: frameCount,
      opaqueMaterialBindings: fixture.opaqueMaterialBindings.slice(firstOpaqueBinding),
    };
  } finally {
    unsubscribe();
    await device.queue.onSubmittedWorkDone();
    if (lease?.ok) lease.value.dispose();
  }
}

function luma(pixel: readonly [number, number, number, number]): number {
  return 0.2126 * pixel[0] + 0.7152 * pixel[1] + 0.0722 * pixel[2];
}

describe('Standard transmission Dawn ROI', () => {
  it('completes a 60-frame transmission stream without renderer errors', async () => {
    const result = await renderCase(
      {
        name: 'sustained-transmission',
        transmission: 1,
        ior: 1.5,
        thickness: 0.5,
        roughness: 0.3,
        attenuationColor: [0.7, 0.8, 0.9],
        attenuationDistance: 2,
        renderPath: 'forward',
      },
      60,
    );
    expect(result.framesObserved).toBe(60);
    expect(result.errors).toEqual([]);
    expect(result.observation).toBe(true);
    expect(result.passNames).toContain('transmission-forward');
    expect(result.pixel.every(Number.isFinite)).toBe(true);
    process.stdout.write(
      `[transmission-smoke-frames] ${JSON.stringify({ framesObserved: result.framesObserved })}\n`,
    );
  }, 120_000);

  it.each([
    'forward',
    'deferred',
  ] as const)('records sixty alternating smooth fronts and rough double-sided draws on one %s view', async (renderPath) => {
    const result = await renderCase(
      {
        name: 'changing-transmission',
        transmission: 1,
        ior: 1.4,
        thickness: 0.5,
        roughness: 0,
        attenuationColor: [1, 1, 1],
        renderPath,
        alternateRoughBacks: true,
      },
      60,
    );
    expect(result.framesObserved).toBe(60);
    expect(result.errors).toEqual([]);
    expect(result.pixel[3]).toBe(255);
  }, 120_000);

  it.each([
    ['forward', false],
    ['deferred', false],
    ['forward', true],
    ['deferred', true],
  ] as const)(
    'releases inactive glass and records its return without recompiling a %s view (shadow %s)',
    async (renderPath, directionalShadow) => {
      const result = await renderCase(
        {
          name: 'material-replacement',
          directionalShadow,
          transmission: 1,
          ior: 1.4,
          thickness: 0.5,
          roughness: 0,
          attenuationColor: [1, 1, 1],
          renderPath,
          alternateRoughBacks: true,
          cycleOpaque: true,
        },
        60,
      );
      expect(result.framesObserved).toBe(60);
      expect(result.errors).toEqual([]);
    },
    120_000,
  );

  it.each([
    'forward',
    'deferred',
  ] as const)('composites current-frame stock %s transmission with matching identity-blend output', async (renderPath) => {
    const options = {
      transmission: 1,
      ior: 1.5,
      thickness: 0.5,
      roughness: 0.3,
      attenuationColor: [0.7, 0.8, 0.9] as const,
      attenuationDistance: 2,
      renderPath,
    };
    const direct = await renderCase({ ...options, name: 'current-scene' }, 3);
    const copied = await renderCase({ ...options, name: 'identity-blend', forceCopy: true });
    expect(direct.errors).toEqual([]);
    expect(copied.errors).toEqual([]);
    expect(direct.passNames).toContain('transmission-backdrop-copy');
    expect(direct.passNames).not.toContain('transmission-backdrop-mip');
    expect(copied.passNames).toContain('transmission-backdrop-copy');
    for (let channel = 0; channel < 4; channel++)
      expect(
        Math.abs((direct.pixel[channel] as number) - (copied.pixel[channel] as number)),
      ).toBeLessThanOrEqual(1);
  }, 120_000);

  it('uses linear HDR observation and responds to F0, Beer, texture, TIR, and fallback inputs', async () => {
    const baseline = await renderCase({
      name: 'baseline',
      transmission: 0,
      ior: 1.5,
      thickness: 0,
      roughness: 0.5,
      attenuationColor: [1, 1, 1],
      renderPath: 'forward',
    });
    expect(baseline.errors).toEqual([]);
    expect(baseline.pixel[0]).toBeGreaterThan(20);
    const transmitted = await renderCase({
      name: 'transmitted',
      transmission: 1,
      ior: 1.5,
      thickness: 0.5,
      roughness: 0.5,
      attenuationColor: [0.1, 0.4, 0.8],
      attenuationDistance: 1,
      transmissionTexture: 1,
      thicknessTexture: 1,
    });
    const tir = await renderCase({
      name: 'total-internal-reflection',
      transmission: 1,
      ior: 1.5,
      thickness: 0.5,
      roughness: 0.5,
      attenuationColor: [0.1, 0.4, 0.8],
      attenuationDistance: 1,
      transmissionTexture: 1,
      thicknessTexture: 1,
      // Back side at a grazing angle: eta=ior exercises TIR. The old case
      // duplicated the air-to-glass inputs (eta=1/ior), where TIR is impossible.
      surfaceQuat: [0, Math.sin((Math.PI * 235) / 360), 0, Math.cos((Math.PI * 235) / 360)],
    });

    expect(baseline.passNames).not.toContain('transmission-forward');
    expect(transmitted.passNames).toContain('transmission-forward');
    expect(transmitted.observation).toBe(true);
    expect(transmitted.pixel.every(Number.isFinite)).toBe(true);
    expect(transmitted.pixel).not.toEqual(baseline.pixel);
    expect(tir.pixel).not.toEqual(transmitted.pixel);
    expect(TEST_REACTIVE).toBe(0);
  }, 120_000);

  it('keeps IOR, thickness, and roughness monotonic in a finite linear ROI', async () => {
    const fullCases = [
      {
        name: 'ior-low',
        transmission: 1,
        ior: 1.1,
        thickness: 0.1,
        roughness: 0.1,
        attenuationColor: [0.8, 0.8, 0.8],
        attenuationDistance: 4,
      },
      {
        name: 'ior-high',
        transmission: 1,
        ior: 2.2,
        thickness: 0.1,
        roughness: 0.1,
        attenuationColor: [0.8, 0.8, 0.8],
        attenuationDistance: 4,
      },
      {
        name: 'thick',
        transmission: 1,
        ior: 1.5,
        thickness: 1.5,
        roughness: 0.1,
        attenuationColor: [0.1, 0.1, 0.1],
        attenuationDistance: 1,
      },
      {
        name: 'rough',
        transmission: 1,
        ior: 1.5,
        thickness: 0.1,
        roughness: 0.9,
        attenuationColor: [0.8, 0.8, 0.8],
        attenuationDistance: 4,
      },
    ] as const;
    // Browser parity still exercises every transmission fixture. The PR
    // Dawn lane keeps the low/high IOR and roughness boundaries, while the
    // full local/nightly lane retains the thickness case as well.
    const selectedCases = LIGHTWEIGHT_DAWN ? [fullCases[0], fullCases[1], fullCases[3]] : fullCases;
    // Each fixture temporarily owns navigator.gpu.requestAdapter. Run it to
    // completion before installing the next hook or allocating its device.
    const cases = [];
    for (const testCase of selectedCases)
      cases.push(await renderCase({ ...testCase, roughRefraction: true }));
    for (const result of cases) expect(result.pixel.every(Number.isFinite)).toBe(true);
    expect(cases[1]?.pixel).not.toEqual(cases[0]?.pixel);
    if (!LIGHTWEIGHT_DAWN) expect(cases[2]?.pixel).not.toEqual(cases[0]?.pixel);
    const rough = LIGHTWEIGHT_DAWN ? cases[2] : cases[3];
    expect(rough?.passNames).toContain('transmission-backdrop-mip');
    expect(luma(rough?.pixel ?? [0, 0, 0, 0])).toBeLessThanOrEqual(
      luma(cases[0]?.pixel ?? [0, 0, 0, 0]) + 2,
    );
  }, 120_000);

  it('samples the backdrop where the refracted ray exits, in screen orientation', async () => {
    // Rotating +Z by +30 deg about X tilts the glass normal down (y < 0). The
    // ray refracts toward -normal, so its exit point rises and the center pixel
    // must read the red upper backdrop half; the mirrored tilt reads blue. A
    // world-space xy offset added to screen UV (V points down) inverts both.
    const half = Math.PI / 12;
    const tilted = (sign: 1 | -1) =>
      renderCase({
        name: sign > 0 ? 'tilt-down-normal' : 'tilt-up-normal',
        transmission: 1,
        ior: 1.5,
        thickness: 3,
        roughness: 0,
        attenuationColor: [1, 1, 1],
        surfaceQuat: [sign * Math.sin(half), 0, 0, Math.cos(half)],
        directionalLight: false,
        splitBackdrop: true,
      });
    const up = await tilted(1);
    const down = await tilted(-1);
    expect(up.errors).toEqual([]);
    expect(down.errors).toEqual([]);
    expect(up.pixel[0], `tilt-down-normal center ${up.pixel}`).toBeGreaterThan(up.pixel[2] + 32);
    expect(down.pixel[2], `tilt-up-normal center ${down.pixel}`).toBeGreaterThan(
      down.pixel[0] + 32,
    );
  }, 120_000);

  it('exercises both Standard render paths and sorted transmission/BLEND overlap', async () => {
    const options = {
      transmission: 1,
      ior: 1.5,
      thickness: 0.5,
      roughness: 0.3,
      attenuationColor: [0.7, 0.8, 0.9] as const,
      attenuationDistance: 2,
    };
    const baseline = await renderCase({
      ...options,
      name: 'without-overlay',
      renderPath: 'forward',
    });
    const outputs = [];
    for (const renderPath of ['forward', 'deferred'] as const) {
      const output = await renderCase({ ...options, name: renderPath, overlap: true, renderPath });
      const prefix = output.passNames.indexOf('transparent-before-transmission');
      const copy = output.passNames.indexOf('transmission-backdrop-copy');
      const suffix = output.passNames.indexOf('transmission-forward');
      const merge = output.passNames.indexOf('transmission-forward-merge');
      expect(prefix).toBeGreaterThanOrEqual(0);
      expect(suffix).toBeGreaterThan(prefix);
      if (copy >= 0) {
        expect(copy).toBeGreaterThan(prefix);
        expect(suffix).toBeGreaterThan(copy);
      } else {
        expect(merge).toBeGreaterThan(suffix);
      }
      expect(output.errors).toEqual([]);
      expect(output.pixel.every(Number.isFinite)).toBe(true);
      // The green BLEND surface must survive the transmitting surface's composition.
      // A clear-only or omitted transparent draw cannot satisfy this pixel control.
      expect(output.pixel[1]).toBeGreaterThan(baseline.pixel[1] + 16);
      outputs.push(output.pixel);
    }
    expect(baseline.errors).toEqual([]);
    const [forward, deferred] = outputs;
    if (forward === undefined || deferred === undefined) throw new Error('Missing render path');
    for (let channel = 0; channel < 4; channel++)
      expect(
        Math.abs((forward[channel] ?? 0) - (deferred[channel] ?? 0)) / 255,
      ).toBeLessThanOrEqual(0.05);
  }, 120_000);

  it('submits a real clustered local-light frame through the Standard front door', async () => {
    const clustered = await renderCase({
      name: 'clustered-local-light',
      transmission: 0,
      ior: 1.5,
      thickness: 0,
      roughness: 0.4,
      attenuationColor: [1, 1, 1],
      directionalLight: false,
      localLight: true,
      renderPath: 'forward',
    });

    expect(clustered.passNames).toEqual(expect.arrayContaining(['main']));
    expect(clustered.observation).toBe(true);
    expect(clustered.errors).toEqual([]);
  }, 120_000);

  it('refracts through the shared-slot variant at a 16-texture limit', async () => {
    // The tilted glass reads the red upper backdrop half (see the screen
    // orientation case). No light keeps every channel below saturation, so the
    // parity check and both falsifiers compare unclamped transmission output.
    const half = Math.PI / 12;
    const glass = (
      name: string,
      options: {
        readonly sign?: 1 | -1;
        readonly transmissionTexture?: number;
        readonly sampledTextureLimit?: number;
      } = {},
    ): TransmissionCase => ({
      name,
      transmission: 1,
      ior: 1.5,
      thickness: 3,
      roughness: 0,
      attenuationColor: [1, 1, 1],
      transmissionTexture: options.transmissionTexture ?? 1,
      thicknessTexture: 1,
      surfaceQuat: [(options.sign ?? 1) * Math.sin(half), 0, 0, Math.cos(half)],
      directionalLight: false,
      splitBackdrop: true,
      renderPath: 'forward',
      ...(options.sampledTextureLimit === undefined
        ? {}
        : { sampledTextureLimit: options.sampledTextureLimit }),
    });
    const full = await renderCase(glass('full-limit'));
    const shared = await renderCase(glass('shared-slots', { sampledTextureLimit: 16 }));
    const mirrored = await renderCase(
      glass('shared-slots-mirrored', { sign: -1, sampledTextureLimit: 16 }),
    );
    const masked = await renderCase(
      glass('shared-slots-zero-map', { transmissionTexture: 0, sampledTextureLimit: 16 }),
    );

    expect(shared.errors).toEqual([]);
    expect(shared.observation).toBe(true);
    expect(shared.passNames).toContain('transmission-forward');
    expect(shared.pixel[0], `shared center ${shared.pixel}`).toBeGreaterThan(shared.pixel[2] + 32);
    expect(shared.pixel[0]).toBeLessThan(255);
    // Only binding numbers move, so the two limits resolve the same pixel.
    for (let channel = 0; channel < 3; channel += 1)
      expect(
        Math.abs((shared.pixel[channel] ?? 0) - (full.pixel[channel] ?? 0)),
      ).toBeLessThanOrEqual(2);
    // Falsifiers: the backdrop at binding 22 follows the refracted exit point,
    // and the transmission map at the shared pair scales the refracted term.
    expect(mirrored.pixel[2], `mirrored center ${mirrored.pixel}`).toBeGreaterThan(
      mirrored.pixel[0] + 32,
    );
    expect(masked.pixel[0], `zero-map center ${masked.pixel}`).toBeLessThan(shared.pixel[0] - 32);
  }, 120_000);

  it('refracts cleanly with a split metallic map inside the 16-texture limit on 4-BGL render-kernel', async () => {
    const half = Math.PI / 12;
    const budgetCase = (
      name: string,
      transmission: number,
      sampledTextureLimit?: number,
    ): TransmissionCase => ({
      name,
      transmission,
      ior: 1.5,
      thickness: transmission === 0 ? 0 : 3,
      roughness: 0,
      attenuationColor: [1, 1, 1],
      surfaceQuat: [Math.sin(half), 0, 0, Math.cos(half)],
      directionalLight: false,
      splitBackdrop: true,
      renderPath: 'forward',
      metallicTexture: true,
      ...(sampledTextureLimit === undefined ? {} : { sampledTextureLimit }),
    });
    const dedicated = await renderCase(budgetCase('budget-dedicated', 1));
    const constrained = await renderCase(budgetCase('budget-constrained-16', 1, 16), 3);
    const opaque = await renderCase(budgetCase('budget-opaque', 0, 16));

    expect(dedicated.errors).toEqual([]);
    expect(constrained.errors).toEqual([]);
    expect(opaque.errors).toEqual([]);
    // 4-BGL render-kernel uses 9 sampled textures total, so metallicTexture + transmission
    // fits natively inside the 16-texture limit and matches full-limit refraction output.
    for (let channel = 0; channel < 3; channel += 1)
      expect(
        Math.abs((constrained.pixel[channel] ?? 0) - (dedicated.pixel[channel] ?? 0)),
      ).toBeLessThanOrEqual(2);
    expect(constrained.pixel[0], `constrained center ${constrained.pixel}`).toBeGreaterThan(
      opaque.pixel[0] + 32,
    );
  }, 120_000);

  if (ROSTER_SMOKE) {
    it('emits the canonical 60-frame Dawn roster receipt', async () => {
      const result = await renderCase(
        {
          name: 'roster-stability',
          transmission: 1,
          ior: 1.5,
          thickness: 0.5,
          roughness: 0.4,
          attenuationColor: [0.7, 0.8, 0.9],
          attenuationDistance: 2,
          renderPath: 'forward',
        },
        ROSTER_SMOKE_FRAMES,
      );
      expect(result.framesObserved).toBeGreaterThanOrEqual(60);
      expect(result.observation).toBe(true);
      expect(result.errors).toEqual([]);
      process.stdout.write(`[smoke] frames observed=${result.framesObserved}\n`);
      process.stdout.write(
        `[smoke] PASS - transmission stability frames=${result.framesObserved}\n`,
      );
    }, 120_000);
  }
});
