import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import {
  AmbientOcclusion,
  ANTIALIAS_MSAA,
  ANTIALIAS_MSAA_FXAA,
  ANTIALIAS_NONE,
  BLOOM_ENABLED,
  Camera,
  DEFAULT_STANDARD_PROFILE,
  DirectionalLight,
  Materials,
  MeshFilter,
  MeshRenderer,
  ScreenSpaceReflection,
  Skylight,
  TONEMAP_ACES_FILMIC,
  TONEMAP_FILMIC,
  TONEMAP_NONE,
  TRANSPARENCY_WEIGHTED_BLENDED,
} from '@forgeax/engine-render';
import { renderGraphCompileCount } from '@forgeax/engine-render/internal';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { buildFrameModel, decodeTape, type Tape } from '@forgeax/engine-rhi-debug';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import { prepareShaderProgramCompiler } from '@forgeax/engine-shader-compiler/program';
import { describe, expect, it } from 'vitest';
import { drawReadyFrame } from '../../../../scripts/test/ready-render-frame.mjs';
import { buildDirectOutputShowcaseScene } from '../../../render/src/__tests__/direct-output-scene.fixture';
import { createKernelCompatRenderer } from '../createKernelCompatRenderer';
import { compactTape } from './compact-tape.fixture';
import { recordKernelDevice } from './helpers/kernel-device-recording';
import { renderValue } from './standard-gbuffer-replay.fixture';

const WIDTH = 160;
const HEIGHT = 96;

function unpackPixels(observation: {
  readonly bytes: Uint8Array;
  readonly metadata: { readonly bytesPerRow: number; readonly format?: string };
}) {
  const packed = new Uint8Array(WIDTH * HEIGHT * 4);
  const bgra = observation.metadata.format?.startsWith('bgra') === true;
  for (let y = 0; y < HEIGHT; y++) {
    const srcOffset = y * observation.metadata.bytesPerRow;
    const dstOffset = y * WIDTH * 4;
    if (!bgra) {
      packed.set(observation.bytes.subarray(srcOffset, srcOffset + WIDTH * 4), dstOffset);
    } else {
      for (let x = 0; x < WIDTH; x++) {
        const s = srcOffset + x * 4;
        const d = dstOffset + x * 4;
        packed[d] = observation.bytes[s + 2] ?? 0;
        packed[d + 1] = observation.bytes[s + 1] ?? 0;
        packed[d + 2] = observation.bytes[s] ?? 0;
        packed[d + 3] = observation.bytes[s + 3] ?? 0;
      }
    }
  }
  return packed;
}

function bytesPerSample(format: string | undefined): number {
  switch (format) {
    case 'rgba16float':
    case 'depth32float-stencil8':
      return 8;
    case 'rg11b10ufloat':
    case 'rgba8unorm':
    case 'bgra8unorm':
    case 'rgba8unorm-srgb':
    case 'bgra8unorm-srgb':
    case 'r32float':
    case 'depth32float':
    case 'depth24plus':
    case 'depth24plus-stencil8':
      return 4;
    case 'r16float':
      return 2;
    case 'r8unorm':
      return 1;
    default:
      return 4;
  }
}

interface TapeTextureInfo {
  readonly width: number;
  readonly height: number;
  readonly sampleCount: number;
  readonly format: string;
}

function indexTapeTextures(tape: Tape) {
  const textures = new Map<string, TapeTextureInfo>();
  const viewToTexture = new Map<string, string>();
  const allEvents = [
    ...tape.bootstrap.map((r) => r.create as Record<string, unknown>),
    ...(tape.events as readonly Record<string, unknown>[]),
  ];
  for (const event of allEvents) {
    const id = (event.handleId ?? event.resultHandleId) as string | undefined;
    if (event.kind === 'createTexture' && id) {
      const desc = event.desc as {
        size?: { width?: number; height?: number } | readonly number[];
        sampleCount?: number;
        format?: string;
      };
      const size = Array.isArray(desc?.size)
        ? { width: desc.size[0] ?? WIDTH, height: desc.size[1] ?? HEIGHT }
        : { width: desc?.size?.width ?? WIDTH, height: desc?.size?.height ?? HEIGHT };
      textures.set(id, {
        width: size.width,
        height: size.height,
        sampleCount: desc?.sampleCount ?? 1,
        format: desc?.format ?? 'rgba8unorm',
      });
    } else if (event.kind === 'createTextureView' && id) {
      const src = event.sourceHandleId as string | undefined;
      if (src) viewToTexture.set(id, src);
    }
  }
  return (viewId: string | undefined): TapeTextureInfo | undefined => {
    if (!viewId) return undefined;
    const texId = viewToTexture.get(viewId);
    return (
      (texId ? textures.get(texId) : undefined) ?? {
        width: WIDTH,
        height: HEIGHT,
        sampleCount: 1,
        format: 'rgba8unorm',
      }
    );
  };
}

function measureColorAttachments(
  attachments: readonly ({ loadOp: string; storeOp: string } | null)[],
  viewIds: readonly (string | undefined)[],
  resolveIds: readonly (string | undefined)[],
  resolveTexture: (viewId: string | undefined) => TapeTextureInfo | undefined,
) {
  const colorStoreOps: string[] = [];
  let hasResolve = false;
  let bytes = 0;
  for (let i = 0; i < attachments.length; i++) {
    const att = attachments[i];
    if (!att) continue;
    colorStoreOps.push(att.storeOp);
    const tex = resolveTexture(viewIds[i]);
    if (tex) {
      const sizeBytes = tex.width * tex.height * bytesPerSample(tex.format) * tex.sampleCount;
      if (att.loadOp === 'load') bytes += sizeBytes;
      if (att.storeOp === 'store') bytes += sizeBytes;
    }
    const rtex = resolveTexture(resolveIds[i]);
    if (rtex) {
      hasResolve = true;
      bytes += rtex.width * rtex.height * bytesPerSample(rtex.format);
    }
  }
  return { colorStoreOps, hasResolve, bytes };
}

function measureDepthAttachment(
  ds:
    | {
        depthLoadOp?: string;
        depthStoreOp?: string;
        stencilStoreOp?: string;
      }
    | undefined,
  dTex: TapeTextureInfo | undefined,
) {
  if (!ds || !dTex) return 0;
  const sizeBytes = dTex.width * dTex.height * bytesPerSample(dTex.format) * dTex.sampleCount;
  return (
    (ds.depthLoadOp === 'load' ? sizeBytes : 0) + (ds.depthStoreOp === 'store' ? sizeBytes : 0)
  );
}

function summarizeTapeBandwidth(tape: Tape) {
  const resolveTexture = indexTapeTextures(tape);
  let rasterPasses = 0;
  let logicalAttachmentBytes = 0;
  const passDetails: {
    label: string;
    colorStoreOps: string[];
    colorTarget: TapeTextureInfo | undefined;
    hasResolve: boolean;
    depthFormat: string | undefined;
    depthStoreOp: string | undefined;
    stencilStoreOp: string | undefined;
  }[] = [];

  for (const raw of tape.events) {
    const event = raw as Record<string, unknown>;
    if (event.kind !== 'beginRenderPass') continue;
    rasterPasses += 1;
    const desc = event.desc as {
      label?: string;
      colorAttachments?: readonly ({ loadOp: string; storeOp: string } | null)[];
      depthStencilAttachment?: {
        depthLoadOp?: string;
        depthStoreOp?: string;
        stencilStoreOp?: string;
      };
    };
    const color = measureColorAttachments(
      desc.colorAttachments ?? [],
      (event.colorAttachmentViewHandleIds as readonly (string | undefined)[]) ?? [],
      (event.colorAttachmentResolveTargetHandleIds as readonly (string | undefined)[]) ?? [],
      resolveTexture,
    );
    const depthTexture = resolveTexture(event.depthStencilViewHandleId as string | undefined);
    logicalAttachmentBytes +=
      color.bytes + measureDepthAttachment(desc.depthStencilAttachment, depthTexture);
    passDetails.push({
      colorTarget: resolveTexture(
        (event.colorAttachmentViewHandleIds as readonly string[] | undefined)?.[0],
      ),
      label: desc.label ?? '',
      colorStoreOps: color.colorStoreOps,
      hasResolve: color.hasResolve,
      depthFormat: depthTexture?.format,
      depthStoreOp: desc.depthStencilAttachment?.depthStoreOp,
      stencilStoreOp: desc.depthStencilAttachment?.stencilStoreOp,
    });
  }
  return { rasterPasses, logicalAttachmentBytes, passDetails };
}

function buildTestScene(
  world: World,
  assets: Extract<
    Awaited<ReturnType<typeof createKernelCompatRenderer>>,
    { ok: true }
  >['value']['assets'],
  options: {
    readonly antialias: number;
    readonly withUnsupportedRequests?: boolean;
  },
) {
  const floor = assets
    .create(
      Materials.standard({
        baseColor: [0.18, 0.24, 0.34, 1],
        metallic: 0.2,
        roughness: 0.45,
      }),
    )
    .unwrap();
  const pillar = assets
    .create(
      Materials.standard({
        baseColor: [0.85, 0.22, 0.12, 1],
        emissive: [0.6, 0.1, 0.05],
        emissiveIntensity: 1.5,
        roughness: 0.35,
      }),
    )
    .unwrap();
  const unlitMat = assets.create(Materials.unlit([0.2, 0.75, 0.3, 1])).unwrap();
  const glass = assets
    .create(
      Materials.standard({
        baseColor: [0.15, 0.55, 0.9, 0.4],
        queue: 3000,
        renderState: {
          depthWriteEnabled: false,
          blend: {
            color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha' },
            alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
          },
        },
      }),
    )
    .unwrap();

  const items = [
    {
      size: [12, 0.2, 10] as const,
      pos: [0, -1.6, -1] as const,
      rot: [0, 0, 0, 1] as const,
      mat: floor,
    },
    {
      size: [1.6, 2.4, 1.2] as const,
      pos: [-1.8, 0, -1.0] as const,
      rot: [0, 0, Math.sin(0.2), Math.cos(0.2)] as const,
      mat: pillar,
    },
    {
      size: [1.6, 2.4, 1.2] as const,
      pos: [1.8, 0, -1.0] as const,
      rot: [0, 0, 0, 1] as const,
      mat: unlitMat,
    },
    {
      size: [1.4, 1.8, 0.1] as const,
      pos: [0, 0, 0.2] as const,
      rot: [0, 0, 0, 1] as const,
      mat: glass,
    },
  ];
  for (const item of items) {
    world
      .spawn(
        { component: Transform, data: { pos: item.pos, quat: item.rot } },
        {
          component: MeshFilter,
          data: {
            assetHandle: assets
              .create(createBoxGeometry(item.size[0], item.size[1], item.size[2]).unwrap())
              .unwrap(),
          },
        },
        { component: MeshRenderer, data: { materials: [item.mat] } },
      )
      .unwrap();
  }
  world.spawn({ component: Skylight, data: { color: [0.6, 0.7, 0.9], intensity: 0.4 } }).unwrap();
  world
    .spawn({
      component: DirectionalLight,
      data: {
        direction: [-0.4, -0.8, -0.4],
        color: [1, 0.96, 0.9],
        intensity: 2.2,
        castShadow: false,
      },
    })
    .unwrap();

  const camera = world
    .spawn(
      { component: Transform, data: { pos: [0, 0, 4.0] } },
      {
        component: Camera,
        data: {
          near: 0.1,
          far: 40,
          fov: Math.PI / 3,
          aspect: WIDTH / HEIGHT,
          tonemap: TONEMAP_ACES_FILMIC,
          exposure: 1.35,
          antialias: options.antialias,
          clearColor: [0.12, 0.18, 0.28, 1],
          ...(options.withUnsupportedRequests
            ? {
                bloom: BLOOM_ENABLED,
                bloomIntensity: 0.5,
                transparency: TRANSPARENCY_WEIGHTED_BLENDED,
              }
            : {}),
        },
      },
    )
    .unwrap();
  if (options.withUnsupportedRequests) {
    world.addComponent(camera, { component: AmbientOcclusion, data: { enabled: true } }).unwrap();
    world
      .addComponent(camera, {
        component: ScreenSpaceReflection,
        data: { maxDistance: 10, thickness: 0.2, maxRoughness: 0.6 },
      })
      .unwrap();
  }
  return camera;
}

async function runCase(options: {
  readonly backend: 'webgl2' | 'webgpu';
  readonly directOutput: boolean;
  readonly forwardPrepass: boolean;
  readonly antialias: number;
  readonly stripFloatRt?: boolean;
  readonly withUnsupportedRequests?: boolean;
  readonly frames?: number;
}) {
  const canvas = document.createElement('canvas');
  canvas.width = WIDTH;
  canvas.height = HEIGHT;
  document.body.append(canvas);
  const recording = recordKernelDevice(
    canvas,
    options.backend === 'webgl2' ? 'wgpu-webgl2' : 'webgpu',
  );
  let host: Awaited<ReturnType<typeof createKernelCompatRenderer>> | undefined;
  try {
    host = await createKernelCompatRenderer(canvas, {
      renderPlugins: [standard3dBrowserPlugin()],
      ...recording.options,
      surfaceAlphaMode: 'opaque',
      standardProfile: {
        ...DEFAULT_STANDARD_PROFILE,
        renderPath: 'forward',
        forwardPrepass: options.forwardPrepass,
        directOutput: options.directOutput,
        ambientOcclusion: { enabled: options.withUnsupportedRequests === true },
      },
      bundler: { shaderManifestUrl: '/shaders/manifest.json', prepareShaderProgramCompiler },
    });
    if (!host.ok) throw new Error(JSON.stringify(host.error));
    renderValue(await host.value.initialization);
    if (options.stripFloatRt && host.value.kernelRenderer.kernelDeviceCaps !== undefined) {
      Object.assign(host.value.kernelRenderer.kernelDeviceCaps, {
        rgba16floatRenderable: false,
        rg11b10ufloatRenderable: false,
      });
    }
    const { renderer, assets } = host.value;
    const world = new World({ assets });
    buildTestScene(world, assets, {
      antialias: options.antialias,
      withUnsupportedRequests: options.withUnsupportedRequests,
    });
    const lease = renderValue(renderer.attach(world));
    const errors: unknown[] = [];
    const unsubscribe = renderer.subscribe((event) => {
      if (event.kind === 'error') errors.push(event.error);
    });
    const draw = async (domains?: readonly 'final-display'[]) => {
      world.update(1 / 60).unwrap();
      propagateTransforms(world).unwrap();
      return drawReadyFrame(renderer, { source: lease }, domains);
    };
    try {
      // Warmup frame
      await draw();
      // Capture clean display frame (NO observation readback!) for bandwidth & pass topology proof.
      // Bandwidth accounting only reads texture/view descriptors and pass storeOps, never replaying seeds.
      const capture = recording.recorder.captureFrame({ seed: { maxResourceBytes: 0 } });
      (await recording.recorder.frameBoundary()).unwrap();
      await draw();
      (await recording.recorder.frameBoundary()).unwrap();
      const captured = compactTape((await capture).unwrap());
      const tape = decodeTape(captured.bytes).unwrap();
      const bandwidth = summarizeTapeBandwidth(tape);

      const steadyCompiles = renderGraphCompileCount();
      const extraFrames = options.frames ?? 1;
      for (let i = 1; i < extraFrames; i++) {
        await draw();
      }
      if (extraFrames > 1) {
        expect(renderGraphCompileCount()).toBe(steadyCompiles);
      }

      // Capture pixels
      const receipt = await draw(['final-display']);
      const obs = renderValue(
        await renderer.observe(receipt, { include: ['final-display'] }),
      ).observations?.find((o) => o.domain === 'final-display');
      if (obs === undefined) throw new Error('missing final-display observation');
      const rgba = unpackPixels(obs);
      const inspection = renderer.inspect();
      expect(errors).toEqual([]);
      return { bandwidth, rgba, inspection };
    } finally {
      unsubscribe();
      lease.dispose();
    }
  } finally {
    if (host?.ok) await host.value.renderer.dispose();
    await recording.dispose();
    canvas.remove();
  }
}

async function runBackendModes<
  const TModes extends readonly {
    readonly directOutput: boolean;
    readonly forwardPrepass: boolean;
    readonly antialias: number;
    readonly tone?: { tonemap: number; exposure: number; outputGamma?: number };
  }[],
>(backend: 'webgl2' | 'webgpu', modes: TModes, maxRenderShortSide?: number) {
  const canvas = document.createElement('canvas');
  canvas.width = WIDTH;
  canvas.height = HEIGHT;
  document.body.append(canvas);
  const recording = recordKernelDevice(canvas, backend === 'webgl2' ? 'wgpu-webgl2' : 'webgpu');
  let host: Awaited<ReturnType<typeof createKernelCompatRenderer>> | undefined;
  try {
    const first = modes[0];
    if (first === undefined) throw new Error('Expected at least one mode');
    host = await createKernelCompatRenderer(canvas, {
      renderPlugins: [standard3dBrowserPlugin()],
      ...recording.options,
      ...(maxRenderShortSide !== undefined ? { maxRenderShortSide } : {}),
      surfaceAlphaMode: 'opaque',
      standardProfile: {
        ...DEFAULT_STANDARD_PROFILE,
        renderPath: 'forward',
        forwardPrepass: first.forwardPrepass,
        directOutput: first.directOutput,
        ambientOcclusion: { enabled: false },
      },
      bundler: { shaderManifestUrl: '/shaders/manifest.json', prepareShaderProgramCompiler },
    });
    if (!host.ok) throw new Error(JSON.stringify(host.error));
    renderValue(await host.value.initialization);
    const { renderer, assets } = host.value;
    const world = new World({ assets });
    const camera = buildTestScene(world, assets, { antialias: first.antialias });
    const lease = renderValue(renderer.attach(world));
    const errors: unknown[] = [];
    const unsubscribe = renderer.subscribe((event) => {
      if (event.kind === 'error') errors.push(event.error);
    });
    const draw = async (domains?: readonly 'final-display'[]) => {
      world.update(1 / 60).unwrap();
      propagateTransforms(world).unwrap();
      return drawReadyFrame(renderer, { source: lease }, domains);
    };
    const results: {
      bandwidth: ReturnType<typeof summarizeTapeBandwidth>;
      rgba: Uint8Array;
      gradeEntries: string[];
      finalEntry: string | undefined;
    }[] = [];
    try {
      for (const mode of modes) {
        renderer
          .setProfile({
            ...DEFAULT_STANDARD_PROFILE,
            renderPath: 'forward',
            forwardPrepass: mode.forwardPrepass,
            directOutput: mode.directOutput,
            ambientOcclusion: { enabled: false },
          })
          .unwrap();
        world.set(camera, Camera, { antialias: mode.antialias, ...mode.tone }).unwrap();
        await draw();
        // Topology/bandwidth proof only reads texture descriptors and render-pass storeOps; omit seeds.
        const capture = recording.recorder.captureFrame({ seed: { maxResourceBytes: 0 } });
        (await recording.recorder.frameBoundary()).unwrap();
        await draw();
        (await recording.recorder.frameBoundary()).unwrap();
        const captured = compactTape((await capture).unwrap());
        const tape = decodeTape(captured.bytes).unwrap();
        const bandwidth = summarizeTapeBandwidth(tape);
        const receipt = await draw(['final-display']);
        const observed = renderValue(
          await renderer.observe(receipt, { include: ['final-display'] }),
        );
        const display = observed.observations?.find((entry) => entry.domain === 'final-display');
        if (display === undefined) throw new Error('Missing final-display observation');
        const fragments = mode.tone
          ? buildFrameModel(tape)
              .works.flatMap((work) => work.pipeline.shaders)
              .filter((shader) => shader.stage === 'fragment')
              .map((shader) => shader.entryPoint)
              .filter((entry): entry is string => entry !== null)
          : [];
        const gradeEntries = fragments.filter((entry) => entry.startsWith('fs_grade'));
        results.push({
          bandwidth,
          rgba: unpackPixels(display),
          gradeEntries,
          finalEntry: fragments.at(-1),
        });
      }
      expect(errors).toEqual([]);
      return results;
    } finally {
      unsubscribe();
      lease.dispose();
    }
  } finally {
    if (host?.ok) await host.value.renderer.dispose();
    await recording.dispose();
    canvas.remove();
  }
}

describe('Forward directOutput real browser verification (WebGL2 & WebGPU)', () => {
  it('switches Filmic LUT domains without retaining an explicit gamma on the next view', async () => {
    const mode = { directOutput: false, forwardPrepass: false, antialias: ANTIALIAS_NONE };
    const tone = { tonemap: TONEMAP_FILMIC, exposure: 1 };
    const gamma = { ...mode, tone: { ...tone, outputGamma: 2.2 } };
    const frames = await runBackendModes(
      'webgl2',
      [gamma, { ...mode, tone: { ...tone, outputGamma: 0 } }, gamma],
      HEIGHT / 2,
    );
    expect(frames[0]?.gradeEntries).toEqual(['fs_grade_filmic_lut_gamma']);
    expect(frames[1]?.gradeEntries).not.toEqual(frames[0]?.gradeEntries);
    expect(frames[2]?.gradeEntries).toEqual(frames[0]?.gradeEntries);
    expect(frames[0]?.rgba).not.toEqual(frames[1]?.rgba);
    expect(frames[0]?.rgba).toEqual(frames[2]?.rgba);
  }, 60_000);

  it('keeps spatial Filmic grading within the recorded WebGL2 scene domain across camera edits', async () => {
    const base = { directOutput: false, forwardPrepass: false, antialias: ANTIALIAS_NONE };
    const neutral = { ...base, tone: { tonemap: TONEMAP_FILMIC, exposure: 1 } };
    const frames = await runBackendModes(
      'webgl2',
      [
        neutral,
        { ...base, tone: { tonemap: TONEMAP_FILMIC, exposure: 1.35 } },
        { ...base, tone: { tonemap: TONEMAP_ACES_FILMIC, exposure: 1 } },
        neutral,
      ],
      HEIGHT / 2,
    );
    const target = frames[0]?.bandwidth.passDetails[0]?.colorTarget;
    expect(target).toMatchObject({ width: WIDTH / 2, height: HEIGHT / 2 });
    expect(target?.format).toMatch(/^(rgba8unorm|bgra8unorm|rgba16float|rg11b10ufloat)$/);
    const bounded = target?.format === 'rgba8unorm' || target?.format === 'bgra8unorm';
    const neutralGrade = bounded ? 'fs_grade_filmic_lut' : 'fs_grade_srgb';
    expect(frames.map((frame) => frame.gradeEntries)).toEqual([
      [neutralGrade],
      ['fs_grade_srgb'],
      ['fs_grade_srgb'],
      [neutralGrade],
    ]);
    expect(frames.map((frame) => frame.finalEntry)).toEqual(Array(4).fill('fragment'));
    expect(frames[0]?.rgba).toEqual(frames[3]?.rgba);
    expect(frames[0]?.rgba).not.toEqual(frames[1]?.rgba);
    expect(frames[0]?.rgba).not.toEqual(frames[2]?.rgba);
  }, 60_000);

  it.each([
    'webgl2',
    'webgpu',
  ] as const)('renders 1x and 4x MSAA directOutput on %s with single pass, depth discard, pixel parity, and bandwidth reduction', async (backend) => {
    const [hdrPrepass, hdrNoPrepass, direct1x, direct4x] = await runBackendModes(backend, [
      { directOutput: false, forwardPrepass: true, antialias: 0 },
      { directOutput: false, forwardPrepass: false, antialias: 0 },
      { directOutput: true, forwardPrepass: false, antialias: 0 },
      { directOutput: true, forwardPrepass: false, antialias: ANTIALIAS_MSAA },
    ]);
    if (!hdrPrepass || !hdrNoPrepass || !direct1x || !direct4x) {
      throw new Error('Missing directOutput verification mode results');
    }

    // Topology & bandwidth proof on real display frames (no observation readback)
    expect(direct1x.bandwidth.rasterPasses).toBe(1);
    for (const direct of [direct1x, direct4x]) {
      const pass = direct.bandwidth.passDetails[0];
      expect(pass?.depthFormat).toMatch(/^depth/);
      expect(pass?.depthStoreOp).toBe('discard');
      expect(pass?.stencilStoreOp).toBe(
        pass?.depthFormat?.endsWith('-stencil8') ? 'discard' : undefined,
      );
    }
    expect(direct1x.bandwidth.logicalAttachmentBytes).toBeLessThan(
      hdrNoPrepass.bandwidth.logicalAttachmentBytes,
    );
    expect(direct1x.bandwidth.logicalAttachmentBytes).toBeLessThan(
      hdrPrepass.bandwidth.logicalAttachmentBytes,
    );

    expect(direct4x.bandwidth.rasterPasses).toBe(1);
    expect(direct4x.bandwidth.passDetails[0]?.colorStoreOps).toEqual(['discard']);
    expect(direct4x.bandwidth.passDetails[0]?.hasResolve).toBe(true);
    // 4x MSAA discard+resolve writes only the 1x swapchain!
    expect(direct4x.bandwidth.logicalAttachmentBytes).toBe(
      direct1x.bandwidth.logicalAttachmentBytes,
    );

    // Pixel parity check: clearColor corner (5, 5), opaque pillar, opaque unlit box
    const pixelAt = (buf: Uint8Array, x: number, y: number) => {
      const i = (y * WIDTH + x) * 4;
      return [buf[i] ?? 0, buf[i + 1] ?? 0, buf[i + 2] ?? 0, buf[i + 3] ?? 0] as const;
    };
    const maxRgbDiff = (
      a: readonly [number, number, number, number],
      b: readonly [number, number, number, number],
    ) => Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]));

    // Background clearColor pixel must match HDR pipeline (<= 2/255)
    const bgHdr = pixelAt(hdrNoPrepass.rgba, 4, 4);
    const bgDirect = pixelAt(direct1x.rgba, 4, 4);
    expect(bgDirect[0]).toBeGreaterThan(20);
    expect(maxRgbDiff(bgHdr, bgDirect)).toBeLessThanOrEqual(2);

    // Opaque PBR pillar region (left side of image, unobstructed by glass)
    const pbrHdr = pixelAt(hdrNoPrepass.rgba, Math.floor(WIDTH * 0.31), Math.floor(HEIGHT * 0.5));
    const pbrDirect = pixelAt(direct1x.rgba, Math.floor(WIDTH * 0.31), Math.floor(HEIGHT * 0.5));
    expect(pbrDirect[0]).toBeGreaterThan(pbrDirect[2] + 40);
    expect(maxRgbDiff(pbrHdr, pbrDirect)).toBeLessThanOrEqual(2);

    // Opaque Unlit green box (right side of image, unobstructed by glass)
    const unlitHdr = pixelAt(hdrNoPrepass.rgba, Math.floor(WIDTH * 0.69), Math.floor(HEIGHT * 0.5));
    const unlitDirect = pixelAt(direct1x.rgba, Math.floor(WIDTH * 0.69), Math.floor(HEIGHT * 0.5));
    expect(unlitDirect[1]).toBeGreaterThan(unlitDirect[0] + 30);
    expect(maxRgbDiff(unlitHdr, unlitDirect)).toBeLessThanOrEqual(2);

    // Translucent glass pane at center (renders in the single merged directOutput pass)
    const glassDirect = pixelAt(direct1x.rgba, Math.floor(WIDTH * 0.5), Math.floor(HEIGHT * 0.5));
    expect(glassDirect[2]).toBeGreaterThan(bgDirect[2] + 10);

    // 4x MSAA directOutput should differ along slanted pillar edge due to partial MSAA coverage
    let edgeDiffPixels = 0;
    for (let y = 0; y < HEIGHT; y++) {
      for (let x = 0; x < WIDTH; x++) {
        if (maxRgbDiff(pixelAt(direct1x.rgba, x, y), pixelAt(direct4x.rgba, x, y)) > 4) {
          edgeDiffPixels += 1;
        }
      }
    }
    expect(edgeDiffPixels).toBeGreaterThan(10);
  }, 120_000);

  it('runs 60 completed frames on WebGL2 without float RT capabilities and reports forward-direct-output diagnostics', async () => {
    const noFloat1x = await runCase({
      backend: 'webgl2',
      directOutput: true,
      forwardPrepass: false,
      antialias: ANTIALIAS_MSAA_FXAA,
      stripFloatRt: true,
      withUnsupportedRequests: true,
      frames: 60,
    });
    expect(noFloat1x.inspection.capabilities.rgba16floatRenderable).toBe(false);
    expect(noFloat1x.inspection.profile.directOutput).toBe(true);
    expect(noFloat1x.inspection.viewConfiguration?.effective.antialias).toBe('msaa');
    expect(noFloat1x.inspection.viewConfiguration?.effective.geometrySampleCount).toBe(4);
    expect(noFloat1x.inspection.ssr.status).toBe('fallback-only');
    expect(noFloat1x.inspection.ssr.failure).toMatchObject({
      detail: { reason: 'forward-direct-output' },
    });
    expect(noFloat1x.inspection.standardLighting?.ambientOcclusion.reason).toBe(
      'forward-direct-output',
    );
    expect(noFloat1x.inspection.transparency?.resolved).toBe('sorted');
    expect(noFloat1x.inspection.transparency?.reason).toBe('forward-direct-output');
    expect(noFloat1x.bandwidth.rasterPasses).toBe(1);
    expect(noFloat1x.bandwidth.passDetails[0]?.colorStoreOps).toEqual(['discard']);
    expect(noFloat1x.bandwidth.passDetails[0]?.hasResolve).toBe(true);
  }, 60_000);

  it('matches rich showcase visual parity on both WebGL2 and WebGPU (skybox, shadows, PBR, unlit, sprites, 4x MSAA)', async () => {
    const W = 256;
    const H = 144;
    const unpack = (obs: {
      readonly bytes: Uint8Array;
      readonly metadata: { readonly bytesPerRow: number; readonly format?: string };
    }) => {
      const out = new Uint8Array(W * H * 4);
      const bgra = obs.metadata.format?.startsWith('bgra') === true;
      for (let y = 0; y < H; y++) {
        const src = y * obs.metadata.bytesPerRow;
        const dst = y * W * 4;
        if (!bgra) {
          out.set(obs.bytes.subarray(src, src + W * 4), dst);
        } else {
          for (let x = 0; x < W; x++) {
            out[dst + x * 4] = obs.bytes[src + x * 4 + 2] ?? 0;
            out[dst + x * 4 + 1] = obs.bytes[src + x * 4 + 1] ?? 0;
            out[dst + x * 4 + 2] = obs.bytes[src + x * 4] ?? 0;
            out[dst + x * 4 + 3] = obs.bytes[src + x * 4 + 3] ?? 0;
          }
        }
      }
      return out;
    };
    const renderShowcaseBackend = async (backend: 'webgl2' | 'webgpu') => {
      const canvas = document.createElement('canvas');
      canvas.width = W;
      canvas.height = H;
      document.body.append(canvas);
      let host: Awaited<ReturnType<typeof createKernelCompatRenderer>> | undefined;
      try {
        host = await createKernelCompatRenderer(canvas, {
          renderPlugins: [standard3dBrowserPlugin()],
          renderBackend: backend,
          surfaceAlphaMode: 'opaque',
          standardProfile: {
            ...DEFAULT_STANDARD_PROFILE,
            renderPath: 'forward',
            forwardPrepass: false,
            directOutput: false,
          },
          bundler: { shaderManifestUrl: '/shaders/manifest.json', prepareShaderProgramCompiler },
        });
        if (!host.ok) throw new Error(JSON.stringify(host.error));
        const { initialization, renderer, assets } = host.value;
        renderValue(await initialization);
        const world = new World({ assets });
        const camera = buildDirectOutputShowcaseScene(world, assets, {
          width: W,
          height: H,
          tonemap: TONEMAP_ACES_FILMIC,
          antialias: 0,
          skybox: true,
          castShadow: true,
        });
        const lease = renderValue(renderer.attach(world));
        let coldFrame = true;
        const captureMode = async (
          directOutput: boolean | undefined,
          antialias: number,
          tonemap: number = TONEMAP_ACES_FILMIC,
        ) => {
          if (directOutput !== undefined)
            renderer
              .setProfile({
                ...DEFAULT_STANDARD_PROFILE,
                renderPath: 'forward',
                forwardPrepass: false,
                directOutput,
              })
              .unwrap();
          world.set(camera, Camera, { antialias, tonemap }).unwrap();
          for (let i = 0; i < 2; i++) {
            world.update(1 / 60).unwrap();
            propagateTransforms(world).unwrap();
            // A mode's first frame is the first use of that profile's pipelines; on a
            // software adapter they compile inside its GPU completion (CI #6069).
            const firstOfMode = i === 0 ? { stageTimeoutMs: 45_000 } : undefined;
            const options = coldFrame
              ? { ...firstOfMode, preparationCompleted: initialization }
              : firstOfMode;
            coldFrame = false;
            await drawReadyFrame(renderer, { source: lease }, undefined, options);
          }
          world.update(1 / 60).unwrap();
          propagateTransforms(world).unwrap();
          const receipt = await drawReadyFrame(renderer, { source: lease }, ['final-display']);
          const obs = renderValue(
            await renderer.observe(receipt, { include: ['final-display'] }),
          ).observations?.find((o) => o.domain === 'final-display');
          if (obs === undefined) throw new Error('missing final-display observation');
          return unpack(obs);
        };
        try {
          const hdr1x = await captureMode(false, 0);
          // Change only the camera under the existing graph, then cross the output boundary.
          const compiles = renderGraphCompileCount();
          const ungraded = await captureMode(undefined, 0, TONEMAP_NONE);
          expect(pctWithin(hdr1x, ungraded, 2)).toBeLessThan(90);
          expect(pctWithin(hdr1x, await captureMode(undefined, 0), 2)).toBeGreaterThan(99);
          expect(renderGraphCompileCount()).toBe(compiles);
          const direct1x = await captureMode(true, 0);
          expect(pctWithin(hdr1x, await captureMode(false, 0), 2)).toBeGreaterThan(99);
          const direct4x = await captureMode(true, ANTIALIAS_MSAA);
          return { hdr1x, direct1x, direct4x };
        } finally {
          lease.dispose();
        }
      } finally {
        if (host?.ok) await host.value.renderer.dispose();
        canvas.remove();
      }
    };

    const pctWithin = (a: Uint8Array, b: Uint8Array, tol: number) => {
      let okCount = 0;
      const total = W * H;
      for (let i = 0; i < total * 4; i += 4) {
        const d = Math.max(
          Math.abs((a[i] ?? 0) - (b[i] ?? 0)),
          Math.abs((a[i + 1] ?? 0) - (b[i + 1] ?? 0)),
          Math.abs((a[i + 2] ?? 0) - (b[i + 2] ?? 0)),
        );
        if (d <= tol) okCount += 1;
      }
      return (okCount / total) * 100;
    };

    const gl = await renderShowcaseBackend('webgl2');
    const gpu = await renderShowcaseBackend('webgpu');

    // DirectOutput matches HDR on opaque geometry + skybox + shadows (>88% within 2/255) on both backends
    expect(pctWithin(gl.hdr1x, gl.direct1x, 2)).toBeGreaterThan(88);
    expect(pctWithin(gpu.hdr1x, gpu.direct1x, 2)).toBeGreaterThan(88);
    // WebGL2 and WebGPU DirectOutput match each other across both 1x and 4x MSAA
    expect(pctWithin(gl.direct1x, gpu.direct1x, 4)).toBeGreaterThan(92);
    expect(pctWithin(gl.direct4x, gpu.direct4x, 6)).toBeGreaterThan(90);
  }, 120_000);
});
