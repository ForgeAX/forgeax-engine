import { type EntityHandle, World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import {
  AmbientOcclusion,
  ANTIALIAS_FXAA,
  ANTIALIAS_MSAA,
  CAMERA_EXPOSURE_MODE_AUTO,
  CAMERA_EXPOSURE_MODE_MANUAL,
  Camera,
  DEFAULT_STANDARD_PROFILE,
  Materials,
  MeshFilter,
  MeshRenderer,
  MotionBlur,
  type RenderInspection,
  ScreenSpaceReflection,
  Skylight,
  TONEMAP_LINEAR,
} from '@forgeax/engine-render';
import {
  renderGraphCompileCount,
  renderOrderedViewBindCount,
} from '@forgeax/engine-render/internal';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { buildFrameModel, decodeTape, type Tape } from '@forgeax/engine-rhi-debug';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import { prepareShaderProgramCompiler } from '@forgeax/engine-shader-compiler/program';
import { expect, it } from 'vitest';
import { commands, page } from 'vitest/browser';
import { drawReadyFrame } from '../../../../scripts/test/ready-render-frame.mjs';
import { createKernelCompatRenderer } from '../createKernelCompatRenderer';
import { compactTape } from './compact-tape.fixture';
import { recordKernelDevice } from './helpers/kernel-device-recording';
import { renderValue } from './standard-gbuffer-replay.fixture';

const WIDTH = 97;
const HEIGHT = 65;
const EVIDENCE = 'artifacts/ci-focus/standard-effects';

function enableEffects(
  world: World,
  camera: EntityHandle,
  effect: 'exposure' | 'ssr' | 'combined',
) {
  if (effect !== 'ssr')
    world
      .set(camera, Camera, { exposureMode: CAMERA_EXPOSURE_MODE_AUTO, rates: [20, 20] })
      .unwrap();
  if (effect !== 'exposure')
    world
      .addComponent(camera, {
        component: ScreenSpaceReflection,
        data: { maxDistance: 12, thickness: 0.2, maxRoughness: 0.65 },
      })
      .unwrap();
  if (effect === 'combined') world.set(camera, AmbientOcclusion, { enabled: true }).unwrap();
}

async function save(name: string, bytes: Uint8Array) {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 8192)
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  await commands.writeFile(`${EVIDENCE}/${name}`, btoa(binary), 'base64');
}

async function completeEffectFrames(
  world: World,
  camera: EntityHandle,
  effect: 'exposure' | 'ssr' | 'combined',
  draw: () => Promise<unknown>,
) {
  const steadyBind = renderOrderedViewBindCount();
  for (let frame = 1; frame < 60; frame++) {
    if (effect !== 'exposure')
      world.set(camera, ScreenSpaceReflection, { thickness: 0.2 + frame * 0.001 }).unwrap();
    await draw();
  }
  if (effect !== 'exposure') expect(renderOrderedViewBindCount()).toBe(steadyBind);
}

function pixels(observation: {
  readonly bytes: Uint8Array;
  readonly metadata: { readonly bytesPerRow: number };
}) {
  const packed = new Uint8Array(WIDTH * HEIGHT * 4);
  for (let y = 0; y < HEIGHT; y++)
    packed.set(
      observation.bytes.subarray(
        y * observation.metadata.bytesPerRow,
        y * observation.metadata.bytesPerRow + WIDTH * 4,
      ),
      y * WIDTH * 4,
    );
  return packed;
}

/** Physical textures used by the Forward material and the post-transparency history writer. */
function historyTextures(tape: Tape, model = buildFrameModel(tape)) {
  const input = model.works
    .filter((work) => work.pipeline.shaders.some((shader) => shader.entryPoint === 'fs_opaque'))
    .flatMap((work) => work.bindings)
    .find((binding) => binding.groupIndex === 0 && binding.binding === 28)?.resourceId;
  const snapshot = tape.events.find(
    (event) => event.kind === 'beginRenderPass' && event.desc.label === 'ssr-scene-color-history',
  );
  if (snapshot?.kind !== 'beginRenderPass') throw Error('missing SSR history writer');
  const resources = [...tape.bootstrap.map((resource) => resource.create), ...tape.events];
  const texture = (view: string | undefined | null) => {
    const event = resources.find(
      (resource) => resource.kind === 'createTextureView' && resource.resultHandleId === view,
    );
    if (event?.kind !== 'createTextureView') throw Error('missing SSR history texture');
    return event.sourceHandleId;
  };
  return { read: texture(input), write: texture(snapshot.colorAttachmentViewHandleIds[0]) };
}

function expectPrepassState(tape: Tape, inspected: RenderInspection, forwardPrepass: boolean) {
  const passNames = tape.events.flatMap((event) =>
    event.kind === 'beginRenderPass' || event.kind === 'beginComputePass'
      ? [event.desc.label ?? '']
      : [],
  );
  const depthPasses = passNames.filter((name) => name.startsWith('standard-scene-surface-'));
  expect(depthPasses).toHaveLength(forwardPrepass ? 1 : 0);
  expect(passNames.some((name) => name.startsWith('hzb-seed'))).toBe(forwardPrepass);
  expect(passNames.some((name) => name.includes('ssao-calc'))).toBe(forwardPrepass);
  expect(passNames.includes('ssr-scene-color-history')).toBe(forwardPrepass);
  expect(inspected.ssr.status).toBe(forwardPrepass ? 'admitted' : 'fallback-only');
  expect(inspected.standardLighting?.ambientOcclusion.status).toBe(
    forwardPrepass ? 'active' : 'requested-unavailable',
  );
  if (!forwardPrepass) {
    expect(inspected.ssr.failure).toMatchObject({
      detail: { reason: 'forward-prepass-disabled' },
    });
    expect(inspected.standardLighting?.ambientOcclusion.reason).toBe('forward-prepass-disabled');
  }
}

function spawnTestGeometry(
  world: World,
  assets: Extract<
    Awaited<ReturnType<typeof createKernelCompatRenderer>>,
    { ok: true }
  >['value']['assets'],
  effectCase: string,
): EntityHandle | undefined {
  const depthState =
    effectCase === 'inclusive-depth'
      ? { renderState: { depthCompare: 'less-equal' as const } }
      : {};
  const floor = assets
    .create(
      Materials.standard({
        ...depthState,
        baseColor: [0.08, 0.08, 0.08, 1],
        metallic: 1,
        roughness: 0.08,
      }),
    )
    .unwrap();
  const pillar = assets
    .create(
      Materials.standard({
        ...depthState,
        baseColor: [0.8, 0.05, 0.02, 1],
        emissive: [1, 0.04, 0.01],
        emissiveIntensity: 3,
        roughness: 0.6,
      }),
    )
    .unwrap();
  for (const [size, position, material] of [
    [[12, 0.1, 12], [0, -0.05, -2], floor],
    [[1, 2, 1], [0, 1, -2], pillar],
    ...(effectCase === 'inclusive-depth' ? ([[[0.4, 2, 1], [0, 1, -2], floor]] as const) : []),
  ] as const)
    world
      .spawn(
        { component: Transform, data: { pos: position } },
        {
          component: MeshFilter,
          data: {
            assetHandle: assets
              .create(createBoxGeometry(size[0], size[1], size[2]).unwrap())
              .unwrap(),
          },
        },
        { component: MeshRenderer, data: { materials: [material] } },
      )
      .unwrap();
  let glassEntity: EntityHandle | undefined;
  if (
    effectCase === 'ssr-msaa' ||
    effectCase === 'opaque-webgpu' ||
    effectCase === 'dst-alpha-webgl2'
  ) {
    const glass = assets
      .create(
        Materials.standard({
          baseColor: [0.1, 0.5, 0.7, 0.3],
          queue: 3000,
          renderState: {
            depthWriteEnabled: false,
            blend: {
              color: {
                srcFactor: effectCase === 'dst-alpha-webgl2' ? 'dst-alpha' : 'src-alpha',
                dstFactor: 'one-minus-src-alpha',
              },
              alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
            },
          },
        }),
      )
      .unwrap();
    glassEntity = world
      .spawn(
        { component: Transform, data: { pos: [0.5, 0.6, 0] } },
        {
          component: MeshFilter,
          data: {
            assetHandle: assets.create(createBoxGeometry(1, 1, 0.1).unwrap()).unwrap(),
          },
        },
        { component: MeshRenderer, data: { materials: [glass] } },
      )
      .unwrap();
  }
  return glassEntity;
}

it.each([
  ['exposure', 'exposure', 0],
  ['exposure-fxaa', 'exposure', ANTIALIAS_FXAA],
  ['ssr', 'ssr', 0],
  ['ssr-msaa', 'ssr', ANTIALIAS_MSAA],
  ['inclusive-depth', 'ssr', ANTIALIAS_MSAA],
  ['combined', 'combined', 0],
  ['combined-msaa', 'combined', ANTIALIAS_MSAA],
  ['opaque-webgpu', 'ssr', ANTIALIAS_MSAA],
  ['opaque-webgl2', 'ssr', ANTIALIAS_MSAA],
  ['dst-alpha-webgl2', 'ssr', ANTIALIAS_MSAA],
] as const)(
  'runs public Standard %s through 60 completed frames',
  async (effectCase, effect, antialias) => {
    const canvas = document.createElement('canvas');
    canvas.width = WIDTH;
    canvas.height = HEIGHT;
    document.body.append(canvas);
    const gl = effectCase !== 'opaque-webgpu';
    const opaque = [
      'opaque-webgpu',
      'opaque-webgl2',
      'dst-alpha-webgl2',
      'inclusive-depth',
      'combined',
      'ssr-msaa',
    ].includes(effectCase);
    const recording = recordKernelDevice(canvas, gl ? 'wgpu-webgl2' : 'webgpu');
    let host: Awaited<ReturnType<typeof createKernelCompatRenderer>> | undefined;
    try {
      host = await createKernelCompatRenderer(canvas, {
        renderPlugins: [standard3dBrowserPlugin()],
        ...recording.options,
        surfaceAlphaMode: opaque ? 'opaque' : 'premultiplied',
        standardProfile: {
          ...DEFAULT_STANDARD_PROFILE,
          ambientOcclusion: { enabled: false, method: 'ssao' },
        },
        // Fixture-local identity runs the real format/fallback admission.
        // Reports separately retain the tested checkout/build provenance.
        ssrIdentity: {
          sourceHead: 'fixture:standard-effects-webgl2',
          sourceTree: 'fixture:standard-effects-webgl2',
          lockSha256: 'fixture:standard-effects-webgl2',
          buildSha256: 'fixture:standard-effects-webgl2',
        },
        bundler: { shaderManifestUrl: '/shaders/manifest.json', prepareShaderProgramCompiler },
      });
      if (!host.ok) throw new Error(JSON.stringify(host.error));
      const initialized = await host.value.initialization;
      if (!initialized.ok) throw initialized.error;
      const recorder = recording.recorder;
      const { renderer, assets } = host.value;
      expect(renderer.inspect().capabilities.compute).toBe(!gl);
      const world = new World({ assets });
      const glassEntity = spawnTestGeometry(world, assets, effectCase);
      world.spawn({ component: Skylight, data: { intensity: 0.1 } }).unwrap();
      const camera = world
        .spawn(
          {
            component: Transform,
            data: { pos: [0, 1.2, 5], quat: [Math.sin(-0.1), 0, 0, Math.cos(-0.1)] },
          },
          {
            component: Camera,
            data: {
              near: 0.1,
              far: 30,
              fov: Math.PI / 3,
              aspect: WIDTH / HEIGHT,
              tonemap: TONEMAP_LINEAR,
              antialias,
              clearColor: [0.002, 0.002, 0.002, 1],
            },
          },
        )
        .unwrap();
      world
        .addComponent(camera, { component: AmbientOcclusion, data: { enabled: false } })
        .unwrap();
      const lease = renderValue(renderer.attach(world));
      const errors: unknown[] = [];
      const unsubscribe = renderer.subscribe((event) => {
        if (event.kind === 'error') errors.push(event.error);
      });
      type Domains = readonly ('final-display' | 'linear-hdr')[];
      const draw = async (domains?: Domains) => {
        world.update(1 / 60).unwrap();
        propagateTransforms(world).unwrap();
        return drawReadyFrame(renderer, { source: lease }, domains);
      };
      const sample = async (name: string, domains: Domains = ['final-display']) => {
        const receipt = await draw(domains);
        const observation = renderValue(
          await renderer.observe(receipt, { include: domains }),
        ).observations?.find((image) => image.domain === 'final-display');
        if (observation === undefined) throw new Error('missing completed display observation');
        await save(`${effectCase}-${name}.rgba8`, pixels(observation));
        const shot = await page.elementLocator(canvas).screenshot({ base64: true });
        await commands.writeFile(
          `${EVIDENCE}/${effectCase}-${name}.png`,
          typeof shot === 'string' ? shot : shot.base64,
          'base64',
        );
        return pixels(observation);
      };
      const prepareWebGpuScene = async () => {
        if (gl) return;
        world.update(1 / 60).unwrap();
        propagateTransforms(world).unwrap();
        const cold = renderValue(renderer.draw({ source: lease }));
        if (cold.preparationCompleted) renderValue(await cold.preparationCompleted);
        renderValue(await cold.completed);
      };
      try {
        await prepareWebGpuScene();
        const baseline = await sample('off');
        const compile = renderGraphCompileCount();
        const bind = renderOrderedViewBindCount();
        enableEffects(world, camera, effect);
        await prepareWebGpuScene();
        const startup = recorder.captureFrame();
        (await recorder.frameBoundary()).unwrap();
        try {
          await draw();
        } finally {
          (await recorder.frameBoundary()).unwrap();
          await save(`${effectCase}-startup.rhitape`, compactTape((await startup).unwrap()).bytes);
        }
        await completeEffectFrames(world, camera, effect, draw);
        const capture = recorder.captureFrame();
        (await recorder.frameBoundary()).unwrap();
        const enabled = await sample('on');
        (await recorder.frameBoundary()).unwrap();
        const tape = compactTape((await capture).unwrap());
        await save(`${effectCase}.rhitape`, tape.bytes);
        const decoded = decodeTape(tape.bytes).unwrap();
        const model = buildFrameModel(decoded);
        const entryPoints = model.works.flatMap((work) =>
          work.pipeline.shaders.map((shader) => shader.entryPoint),
        );
        const inspection = renderer.inspect();
        await save(
          `${effectCase}.json`,
          new TextEncoder().encode(
            JSON.stringify({ inspection, entryPoints, completedFrames: 60 }),
          ),
        );
        const expectExposurePasses = (passNames: readonly (string | undefined)[]) => {
          if (effect !== 'ssr') {
            expect(inspection.output.autoExposure?.actualState).toBe('gpu-resident');
            expect(inspection.output.autoExposure?.recentFailure).toBeUndefined();
            expect(entryPoints).toContain('auto_exposure_adapt_fragment');
            // The compact FXAA input encodes neutral sRGB before the final filter.
            const grade = effectCase === 'exposure-fxaa' ? 'fs_grade_srgb' : 'fs_grade';
            expect(entryPoints.filter((entry) => entry.startsWith('fs_grade'))).toEqual([grade]);
            expect(passNames).not.toContain('standard-exposure-white-balance');
          }
          if (effectCase === 'exposure-fxaa') {
            expect(entryPoints).toContain('fs_final_fxaa');
            expect(passNames).not.toContain('standard-output-encoding');
          }
        };
        const expectFramePasses = () => {
          const sceneFormat =
            opaque &&
            effectCase !== 'dst-alpha-webgl2' &&
            inspection.capabilities.rg11b10ufloatRenderable
              ? 'rg11b10ufloat'
              : 'rgba16float';
          const resources = [
            ...decoded.bootstrap.map((resource) => resource.create),
            ...decoded.events,
          ];
          const views = resources.filter((event) => event.kind === 'createTextureView');
          const textures = resources.filter((event) => event.kind === 'createTexture');
          const colorAttachment = (view: string | null | undefined) => {
            const parent = views.find((event) => event.resultHandleId === view)?.sourceHandleId;
            return textures.find((event) => event.handleId === parent)?.desc;
          };
          const passes = decoded.events.filter((event) => event.kind === 'beginRenderPass');
          const main = passes.find((event) =>
            event.desc.label
              ?.split(' + ')
              .some((name) => name === 'main' || name === 'standard-forward-opaque'),
          );
          expect(colorAttachment(main?.colorAttachmentViewHandleIds[0])).toMatchObject({
            format: sceneFormat,
            sampleCount: antialias === ANTIALIAS_MSAA ? 4 : 1,
          });
          if (effectCase === 'inclusive-depth' || effectCase === 'ssr-msaa') {
            expect(passes.some((pass) => pass.desc.label === 'standard-scene-surface-center')).toBe(
              true,
            );
            expect(passes.some((pass) => pass.desc.label === 'standard-scene-surface-data')).toBe(
              false,
            );
            expect(main?.desc.depthStencilAttachment?.depthLoadOp).toBe('clear');
          }
          if (antialias === ANTIALIAS_MSAA) {
            const resolves = passes.filter(
              (event) =>
                event.colorAttachmentViewHandleIds[0] === main?.colorAttachmentViewHandleIds[0] &&
                event.colorAttachmentResolveTargetHandleIds?.[0] != null,
            );
            expect(resolves).toHaveLength(1);
            for (const pass of resolves)
              expect(
                colorAttachment(pass.colorAttachmentResolveTargetHandleIds?.[0]),
              ).toMatchObject({
                format: sceneFormat,
                sampleCount: 1,
              });
          }
          if (gl)
            expect(model.works.some((work) => work.kind === 'dispatchWorkgroups')).toBe(false);
          expectExposurePasses(passes.map((pass) => pass.desc.label));
          const expectSsrPasses = () => {
            if (effect !== 'exposure') {
              expect(inspection.ssr.status).toBe('admitted');
              expect(inspection.ssr.work).toMatchObject({
                attachmentCount: 0,
                passCount: 0,
                bindingCount: 2,
              });
              expect(main?.desc.colorAttachments).toHaveLength(1);
              expect(entryPoints).not.toContain('ssr_trace_fragment_history');
              expect(entryPoints).not.toContain('fs_ssr_compose_fragment');
              expect(inspection.ssr.passRoster).toContain('ssr-scene-color-history');
              if (gl) {
                expect(passes.some((p) => p.desc.label === 'ssr-scene-color-downsample')).toBe(
                  false,
                );
                const hzbSeedPass = passes.find((pass) => pass.desc.label === 'hzb-seed');
                const hzbTextureId = views.find(
                  (event) => event.resultHandleId === hzbSeedPass?.colorAttachmentViewHandleIds[0],
                )?.sourceHandleId;
                expect(hzbTextureId).toBeDefined();
                const copiedHzbMips = decoded.events.flatMap((event) =>
                  event.kind === 'copyTextureToTexture' &&
                  (event.destination.textureHandleId === hzbTextureId ||
                    textures.find(
                      (texture) => texture.handleId === event.destination.textureHandleId,
                    )?.desc.label === 'hzb')
                    ? [event.destination.mipLevel]
                    : [],
                );
                expect(copiedHzbMips).toEqual([1, 3, 5]);
              }
              const bindings = renderOrderedViewBindCount() - bind;
              expect(bindings).toBeGreaterThan(0);
              expect(renderGraphCompileCount() - compile).toBe(bindings);
            }
          };
          expectSsrPasses();
          return sceneFormat;
        };
        const sceneFormat = expectFramePasses();
        const expectHistorySwap = async () => {
          if (effectCase === 'ssr-msaa') {
            const current = historyTextures(decoded, model);
            expect(current.read).not.toBe(current.write);
            world.set(camera, Transform, { pos: [0.1, 1.2, 5] }).unwrap();
            const captureNext = recorder.captureFrame();
            (await recorder.frameBoundary()).unwrap();
            const moved = await sample('moved');
            (await recorder.frameBoundary()).unwrap();
            const nextTape = compactTape((await captureNext).unwrap());
            await save('ssr-msaa-moved.rhitape', nextTape.bytes);
            const next = historyTextures(decodeTape(nextTape.bytes).unwrap());
            expect(next).toEqual({ read: current.write, write: current.read });
            expect(moved.some((v, i) => i % 4 !== 3 && Math.abs(v - (enabled[i] ?? 0)) > 2)).toBe(
              true,
            );
            world.set(camera, Transform, { pos: [0, 1.2, 5] }).unwrap();
            world.set(camera, Camera, { historyVersion: 1 }).unwrap();
            const reset = await sample('history-reset');
            expect(reset.every((v, i) => Math.abs(v - (baseline[i] ?? 0)) <= 1)).toBe(true);
            const resumed = await sample('history-resumed');
            expect(resumed.some((v, i) => i % 4 !== 3 && Math.abs(v - (reset[i] ?? 0)) > 2)).toBe(
              true,
            );
          }
        };
        await expectHistorySwap();
        if (effect === 'combined') {
          expect(entryPoints).toContain('fs_ssao_full_depth_upsample');
          expect(entryPoints).toContain('fs_ssao_smooth');
          expect(inspection.standardLighting?.ambientOcclusion).toMatchObject({
            status: 'active',
            requestedMethod: 'ssao',
            effectiveMethod: 'ssao',
            levels: 2,
          });
          expect(inspection.standardLighting?.ambientOcclusion.output.clusterRegionBytes).toBe(0);
        }
        const expectRestoredColor = async () => {
          let changed = 0;
          for (let index = 0; index < baseline.length; index++)
            if (index % 4 !== 3 && Math.abs((baseline[index] ?? 0) - (enabled[index] ?? 0)) > 2)
              changed++;
          expect(changed).toBeGreaterThan(20);
          world.set(camera, Camera, { exposureMode: CAMERA_EXPOSURE_MODE_MANUAL }).unwrap();
          if (world.hasComponent(camera, ScreenSpaceReflection))
            world.removeComponent(camera, ScreenSpaceReflection).unwrap();
          if (world.hasComponent(camera, AmbientOcclusion))
            world.removeComponent(camera, AmbientOcclusion).unwrap();
          const restored = await sample('restored');
          let maximumRestoredError = 0;
          for (let index = 0; index < baseline.length; index++)
            maximumRestoredError = Math.max(
              maximumRestoredError,
              Math.abs((baseline[index] ?? 0) - (restored[index] ?? 0)),
            );
          expect(maximumRestoredError).toBeLessThanOrEqual(1);
          if (glassEntity !== undefined) {
            if (sceneFormat === 'rg11b10ufloat') {
              // An HDR observation takes the RGBA16F compatibility path for this same view.
              const reference = await sample('fp16-reference', ['linear-hdr', 'final-display']);
              let maxRgbError = 0;
              for (let i = 0; i < reference.length; i++)
                if (i % 4 !== 3)
                  maxRgbError = Math.max(
                    maxRgbError,
                    Math.abs((reference[i] ?? 0) - (restored[i] ?? 0)),
                  );
              expect(maxRgbError).toBeLessThanOrEqual(4);
            }
            world.despawn(glassEntity).unwrap();
            const withoutGlass = await sample('without-glass');
            expect(
              restored.some(
                (value, i) => i % 4 !== 3 && Math.abs(value - (withoutGlass[i] ?? 0)) > 2,
              ),
            ).toBe(true);
          }
        };
        await expectRestoredColor();
        const expectMotionAndPrepass = async () => {
          if (effectCase === 'ssr-msaa' || effectCase === 'opaque-webgpu') {
            world
              .addComponent(camera, {
                component: MotionBlur,
                data: {
                  shutterAngle: 270,
                  maxRadiusPixels: 32,
                  sampleCount: 16,
                },
              })
              .unwrap();
            await draw();
            for (const x of [0.08, 0.16, 0.24]) {
              world.set(camera, Transform, { pos: [x, 1.2, 5] }).unwrap();
              await draw();
            }
            world.set(camera, Transform, { pos: [0.36, 1.2, 5] }).unwrap();
            const blurred = await sample('moving-blur');
            world.removeComponent(camera, MotionBlur).unwrap();
            const sharp = await sample('moving-sharp');
            let changedPixels = 0;
            for (let pixel = 0; pixel < blurred.length; pixel += 4) {
              if (
                [0, 1, 2].some(
                  (c) => Math.abs((blurred[pixel + c] ?? 0) - (sharp[pixel + c] ?? 0)) > 2,
                )
              )
                changedPixels++;
            }
            expect(changedPixels).toBeGreaterThanOrEqual(8);
            world
              .addComponent(camera, { component: AmbientOcclusion, data: { enabled: true } })
              .unwrap();
            enableEffects(world, camera, 'ssr');
            const checkPrepass = async (forwardPrepass: boolean | 'auto') => {
              renderValue(renderer.setProfile({ ...DEFAULT_STANDARD_PROFILE, forwardPrepass }));
              await draw();
              const pending = recorder.captureFrame();
              (await recorder.frameBoundary()).unwrap();
              const pixels = await sample(
                forwardPrepass === 'auto'
                  ? 'prepass-auto'
                  : forwardPrepass
                    ? 'prepass-on'
                    : 'prepass-off',
              );
              (await recorder.frameBoundary()).unwrap();
              const bytes = compactTape((await pending).unwrap()).bytes;
              await save(`${effectCase}-prepass-${forwardPrepass}.rhitape`, bytes);
              expectPrepassState(
                decodeTape(bytes).unwrap(),
                renderer.inspect(),
                forwardPrepass !== false,
              );
              if (!forwardPrepass) {
                world.removeComponent(camera, ScreenSpaceReflection).unwrap();
                world.set(camera, AmbientOcclusion, { enabled: false }).unwrap();
                const unrequested = await sample('prepass-off-no-effects');
                expect(unrequested.every((v, i) => Math.abs(v - (pixels[i] ?? 0)) <= 1)).toBe(true);
                world.set(camera, AmbientOcclusion, { enabled: true }).unwrap();
                enableEffects(world, camera, 'ssr');
              }
              expect(pixels.some((v, i) => i % 4 !== 3 && v > 10)).toBe(true);
            };
            await checkPrepass(false);
            await checkPrepass('auto');
            await checkPrepass(true);
          }
        };
        await expectMotionAndPrepass();
        expect(errors).toEqual([]);
      } finally {
        unsubscribe();
        lease.dispose();
      }
    } finally {
      if (host?.ok) await host.value.renderer.dispose();
      await recording.dispose();
      canvas.remove();
    }
  },
  120_000,
);
