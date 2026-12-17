import { World } from '@forgeax/engine-ecs';
import {
  ANTIALIAS_MSAA,
  DEFAULT_STANDARD_PROFILE,
  TONEMAP_ACES_FILMIC,
  TONEMAP_AGX,
  TONEMAP_NONE,
  TONEMAP_REINHARD,
} from '@forgeax/engine-render';
import { decodeTape, kernelDeviceRecorder } from '@forgeax/engine-rhi-debug';
import { propagateTransforms } from '@forgeax/engine-scene';
import { buildEngineShaderTemplateManifest } from '@forgeax/engine-vite-plugin-shader';
import { describe, expect, it } from 'vitest';
import { drawReadyFrame } from '../../../../scripts/test/ready-render-frame.mjs';
import { compactTape } from '../../../runtime/src/__tests__/compact-tape.fixture';
import { shaderManifestUrl } from '../../../runtime/src/__tests__/shader-manifest-url.fixture';
import { renderValue } from '../../../runtime/src/__tests__/standard-gbuffer-replay.fixture';
import { constructRuntimeRendererHost } from '../../../runtime/src/internal-renderer-host-shim';
import { buildDirectOutputShowcaseScene } from './direct-output-scene.fixture';

const WIDTH = 512;
const HEIGHT = 288;
const manifestUrl = shaderManifestUrl(await buildEngineShaderTemplateManifest());

function unpackRgba(observation: {
  readonly bytes: Uint8Array;
  readonly metadata: { readonly bytesPerRow: number; readonly format?: string };
}) {
  const out = new Uint8Array(WIDTH * HEIGHT * 4);
  const bgra = observation.metadata.format?.startsWith('bgra') === true;
  for (let y = 0; y < HEIGHT; y++) {
    const src = y * observation.metadata.bytesPerRow;
    const dst = y * WIDTH * 4;
    if (!bgra) {
      out.set(observation.bytes.subarray(src, src + WIDTH * 4), dst);
    } else {
      for (let x = 0; x < WIDTH; x++) {
        out[dst + x * 4] = observation.bytes[src + x * 4 + 2] ?? 0;
        out[dst + x * 4 + 1] = observation.bytes[src + x * 4 + 1] ?? 0;
        out[dst + x * 4 + 2] = observation.bytes[src + x * 4] ?? 0;
        out[dst + x * 4 + 3] = observation.bytes[src + x * 4 + 3] ?? 0;
      }
    }
  }
  return out;
}

function measureDiff(a: Uint8Array, b: Uint8Array) {
  let maxDiff = 0;
  let sumSq = 0;
  let within2 = 0;
  let within4 = 0;
  const total = WIDTH * HEIGHT;
  for (let i = 0; i < total * 4; i += 4) {
    const dr = Math.abs((a[i] ?? 0) - (b[i] ?? 0));
    const dg = Math.abs((a[i + 1] ?? 0) - (b[i + 1] ?? 0));
    const db = Math.abs((a[i + 2] ?? 0) - (b[i + 2] ?? 0));
    const m = Math.max(dr, dg, db);
    if (m > maxDiff) maxDiff = m;
    if (m <= 2) within2 += 1;
    if (m <= 4) within4 += 1;
    sumSq += (dr * dr + dg * dg + db * db) / 3;
  }
  return {
    maxDiff,
    rmse: Math.sqrt(sumSq / total),
    pctWithin2: (within2 / total) * 100,
    pctWithin4: (within4 / total) * 100,
  };
}

async function renderDawnShowcase(options: {
  readonly directOutput: boolean;
  readonly tonemap: number;
  readonly antialias: number;
  readonly skybox?: boolean;
  readonly castShadow?: boolean;
}) {
  let texture: GPUTexture | undefined;
  const canvas = {
    width: WIDTH,
    height: HEIGHT,
    getContext: () => ({
      configure: (config: GPUCanvasConfiguration) => {
        texture?.destroy();
        texture = config.device.createTexture({
          size: [WIDTH, HEIGHT],
          format: config.format,
          usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
          viewFormats: [config.format === 'bgra8unorm' ? 'bgra8unorm-srgb' : 'rgba8unorm-srgb'],
        });
      },
      unconfigure: () => {},
      getCurrentTexture: () => texture,
    }),
  };
  const recording = kernelDeviceRecorder();
  const constructed = await constructRuntimeRendererHost(
    canvas,
    {
      gpuDeviceObserver: recording.observer,
      standardProfile: {
        ...DEFAULT_STANDARD_PROFILE,
        renderPath: 'forward',
        forwardPrepass: false,
        directOutput: options.directOutput,
      },
    },
    { shaderManifestUrl: manifestUrl },
  );
  if (!constructed.ok) throw new Error(JSON.stringify(constructed.error));
  const { renderer, assets } = constructed.value;
  const world = new World({ assets });
  buildDirectOutputShowcaseScene(world, assets, {
    width: WIDTH,
    height: HEIGHT,
    tonemap: options.tonemap,
    antialias: options.antialias,
    skybox: options.skybox ?? true,
    castShadow: options.castShadow ?? true,
  });

  const lease = renderValue(renderer.attach(world));
  const draw = async (domains?: readonly 'final-display'[]) => {
    world.update(1 / 60).unwrap();
    propagateTransforms(world).unwrap();
    return drawReadyFrame(renderer, { source: lease }, domains, {
      stageTimeoutMs: 45_000,
      timeoutMs: 90_000,
    });
  };
  try {
    // Allow equirect-to-cubemap IBL projection and shadow maps to settle.
    const warmup = options.skybox === false ? 2 : 6;
    for (let i = 0; i < warmup; i++) {
      await draw();
    }
    const capture = recording.recorder.captureFrame();
    (await recording.recorder.frameBoundary()).unwrap();
    await draw();
    (await recording.recorder.frameBoundary()).unwrap();
    const tape = decodeTape(compactTape((await capture).unwrap()).bytes).unwrap();
    const resources = [...tape.bootstrap.map((b) => b.create), ...tape.events];
    const texFormats = new Map<string, string>();
    const viewToTex = new Map<string, string>();
    const lodReadbackBuffers = new Set<string>();
    for (const rawEvent of resources) {
      const ev = rawEvent as Record<string, unknown>;
      if (ev.kind === 'createTexture' && typeof ev.handleId === 'string') {
        const desc = ev.desc as { format?: string } | undefined;
        if (typeof desc?.format === 'string') texFormats.set(ev.handleId, desc.format);
      } else if (
        ev.kind === 'createTextureView' &&
        typeof ev.resultHandleId === 'string' &&
        typeof ev.sourceHandleId === 'string'
      ) {
        viewToTex.set(ev.resultHandleId, ev.sourceHandleId);
      } else if (ev.kind === 'createBuffer' && typeof ev.handleId === 'string') {
        const desc = ev.desc as { label?: string } | undefined;
        if (desc?.label?.endsWith('-lodReadback')) lodReadbackBuffers.add(ev.handleId);
      }
    }
    const hasLodReadbackCopy = tape.events.some((rawEvent) => {
      const ev = rawEvent as Record<string, unknown>;
      return (
        ev.kind === 'copyBufferToBuffer' &&
        typeof ev.destinationHandleId === 'string' &&
        lodReadbackBuffers.has(ev.destinationHandleId)
      );
    });
    let mainColorFormat: string | undefined;
    const passes = tape.events
      .filter((e) => e.kind === 'beginRenderPass')
      .map((e) => {
        const event = e as unknown as {
          desc: {
            label?: string;
            colorAttachments?: readonly ({ storeOp: string } | null)[];
            depthStencilAttachment?: { depthStoreOp?: string; stencilStoreOp?: string };
          };
          colorAttachmentViewHandleIds?: readonly (string | undefined)[];
          colorAttachmentResolveTargetHandleIds?: readonly (string | undefined)[];
        };
        const label = event.desc.label ?? '';
        const labelMembers = label.split(' + ');
        if (labelMembers.includes('main') || labelMembers.includes('standard-forward-opaque')) {
          const viewId = event.colorAttachmentViewHandleIds?.[0];
          const texId = viewId === undefined ? undefined : viewToTex.get(viewId);
          if (texId !== undefined) mainColorFormat = texFormats.get(texId);
        }
        return {
          label,
          colorStoreOps: (event.desc.colorAttachments ?? [])
            .filter((a): a is { storeOp: string } => a !== null)
            .map((a) => a.storeOp),
          hasResolve: (event.colorAttachmentResolveTargetHandleIds ?? []).some(Boolean),
          depthStoreOp: event.desc.depthStencilAttachment?.depthStoreOp,
          stencilStoreOp: event.desc.depthStencilAttachment?.stencilStoreOp,
        };
      });

    const receipt = await draw(['final-display']);
    const obs = renderValue(
      await renderer.observe(receipt, { include: ['final-display'] }),
    ).observations?.find((o) => o.domain === 'final-display');
    if (obs === undefined) throw new Error('missing final-display observation');
    return { passes, mainColorFormat, hasLodReadbackCopy, rgba: unpackRgba(obs) };
  } finally {
    lease.dispose();
    await renderer.dispose();
    await recording.dispose();
    texture?.destroy();
  }
}

function scenePassesOf(passes: readonly { readonly label: string }[]) {
  return passes.filter((p) => !p.label.startsWith('shadow') && !p.label.includes('shadow'));
}

describe('Forward directOutput Dawn GPU visual parity', () => {
  it.each([
    { name: 'aces', tonemap: TONEMAP_ACES_FILMIC },
    { name: 'agx', tonemap: TONEMAP_AGX },
    { name: 'reinhard', tonemap: TONEMAP_REINHARD },
    { name: 'none', tonemap: TONEMAP_NONE },
  ] as const)('matches HDR pixels across full showcase scene (skybox, shadows, PBR, unlit, sprites) for $name', {
    timeout: 120_000,
  }, async ({ tonemap }) => {
    const hdr = await renderDawnShowcase({
      directOutput: false,
      tonemap,
      antialias: 0,
      skybox: true,
      castShadow: true,
    });
    const direct = await renderDawnShowcase({
      directOutput: true,
      tonemap,
      antialias: 0,
      skybox: true,
      castShadow: true,
    });

    const directScene = scenePassesOf(direct.passes);
    const hdrScene = scenePassesOf(hdr.passes);
    expect(directScene).toHaveLength(1);
    expect(directScene[0]?.depthStoreOp).toBe('discard');
    expect(directScene[0]?.stencilStoreOp).toBe('discard');
    expect(hdrScene.length).toBeGreaterThan(1);
    expect(hdr.mainColorFormat).toBe('rg11b10ufloat');
    expect(hdr.hasLodReadbackCopy).toBe(false);
    expect(direct.hasLodReadbackCopy).toBe(false);

    // Opaque skybox, shadows, metallic chrome, dielectric PBR, emissive, unlit all match <= 2/255
    // (> 91% of the frame); only translucent glass/sprites blend in display-encoded LDR vs linear HDR.
    const diff = measureDiff(hdr.rgba, direct.rgba);
    expect(diff.pctWithin2).toBeGreaterThan(90);
    expect(diff.rmse).toBeLessThan(9);
  });

  it('matches HDR clearColor and shadow scene without skybox', { timeout: 120_000 }, async () => {
    const hdr = await renderDawnShowcase({
      directOutput: false,
      tonemap: TONEMAP_ACES_FILMIC,
      antialias: 0,
      skybox: false,
      castShadow: true,
    });
    const direct = await renderDawnShowcase({
      directOutput: true,
      tonemap: TONEMAP_ACES_FILMIC,
      antialias: 0,
      skybox: false,
      castShadow: true,
    });

    const directScene = scenePassesOf(direct.passes);
    expect(directScene).toHaveLength(1);
    expect(directScene[0]?.depthStoreOp).toBe('discard');
    const diff = measureDiff(hdr.rgba, direct.rgba);
    expect(diff.pctWithin2).toBeGreaterThan(80);
    expect(diff.rmse).toBeLessThan(8);
  });

  it('executes 4x MSAA directOutput showcase in one scene pass with color+depth discard and direct resolve', {
    timeout: 120_000,
  }, async () => {
    const hdr4x = await renderDawnShowcase({
      directOutput: false,
      tonemap: TONEMAP_ACES_FILMIC,
      antialias: ANTIALIAS_MSAA,
      skybox: true,
      castShadow: true,
    });
    const direct1x = await renderDawnShowcase({
      directOutput: true,
      tonemap: TONEMAP_ACES_FILMIC,
      antialias: 0,
      skybox: true,
      castShadow: true,
    });
    const direct4x = await renderDawnShowcase({
      directOutput: true,
      tonemap: TONEMAP_ACES_FILMIC,
      antialias: ANTIALIAS_MSAA,
      skybox: true,
      castShadow: true,
    });

    const direct4xScene = scenePassesOf(direct4x.passes);
    expect(direct4xScene).toHaveLength(1);
    expect(direct4xScene[0]?.colorStoreOps).toEqual(['discard']);
    expect(direct4xScene[0]?.hasResolve).toBe(true);
    expect(direct4xScene[0]?.depthStoreOp).toBe('discard');
    expect(direct4xScene[0]?.stencilStoreOp).toBe('discard');

    // 4x MSAA directOutput must visibly smooth silhouettes vs 1x directOutput
    const aaDelta = measureDiff(direct1x.rgba, direct4x.rgba);
    expect(aaDelta.maxDiff).toBeGreaterThan(20);
    // And match HDR 4x MSAA closely across opaque regions
    const parity4x = measureDiff(hdr4x.rgba, direct4x.rgba);
    expect(parity4x.pctWithin4).toBeGreaterThan(80);
    expect(parity4x.rmse).toBeLessThan(10);
  });
});
