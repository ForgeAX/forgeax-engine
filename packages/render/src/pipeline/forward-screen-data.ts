import type { GraphTextureView, RenderGraphBuilder } from '@forgeax/engine-render-graph';
import type {
  BindGroup,
  BindGroupLayout,
  BindGroupLayoutEntry,
  RenderPipeline,
} from '@forgeax/engine-rhi';
import { RhiError } from '@forgeax/engine-rhi';
import { ok, shaderSourceDescriptor } from '@forgeax/engine-types';
import {
  bgBuf,
  bglBuf,
  bglTex,
  bgView,
  createFullscreenRenderPipeline,
  STAGE_F,
} from '../assembly/bgl-helpers';
import {
  buildCapsuleShadowFrame,
  capsuleTileTableWords,
  MAX_FRAME_CAPSULES,
} from '../capsule-shadow/frame';
import type { ProjectedDecalChannels } from '../decals/graph';
import { getOrCreateFromChain } from '../record/mesh-ssbo';
import type { _InternalRenderPipelineContext } from '../record/render-context';
import { VIEW_UNIFORM_BYTES } from '../record/view-ubo';
import {
  createRenderPipelineTarget,
  type RenderPipelineFrame,
  type RenderPipelineTarget,
} from '../render-pipeline';

type ScreenProgram = 'forwardContact' | 'forwardScreenCompose';
interface ScreenRaster {
  readonly program: ScreenProgram;
  readonly name: string;
  readonly inputs: readonly GraphTextureView[];
  readonly output: GraphTextureView;
  readonly format: GPUTextureFormat;
  readonly parameters: (frame: RenderPipelineFrame) => Uint32Array | Float32Array;
}

const screenLayout = (program: ScreenProgram, inputCount: number): BindGroupLayoutEntry[] =>
  program === 'forwardContact'
    ? [
        bglTex(0, STAGE_F, 'depth', '2d'),
        bglBuf(1, STAGE_F),
        bglTex(3, STAGE_F, 'unfilterable-float', '2d'),
        bglTex(4, STAGE_F, 'uint', '2d'),
      ]
    : [
        bglBuf(0, STAGE_F),
        ...Array.from({ length: inputCount }, (_, i) =>
          bglTex(i + 1, STAGE_F, 'unfilterable-float', '2d'),
        ),
      ];

function addScreenRaster(graph: RenderGraphBuilder<RenderPipelineFrame>, work: ScreenRaster) {
  const uniform = graph.createBuffer(`${work.name}-params`, {
    size: work.program === 'forwardScreenCompose' ? 32 : 16,
  });
  if (!uniform.ok) return uniform;
  const upload = graph.addCopyPass(`${work.name}-prepare`, {
    accesses: [{ resource: uniform.value, usage: 'copy-dst' }],
    encodeDirect: (_encoder, frame, resources) => {
      frame.runtime.device.queue
        .writeBuffer(resources.buffer(uniform.value).unwrap(), 0, work.parameters(frame))
        .unwrap();
    },
  });
  if (!upload.ok) return upload;
  const view =
    work.program === 'forwardContact'
      ? graph.importBuffer(
          `${work.name}-view`,
          { size: VIEW_UNIFORM_BYTES, usage: 72 },
          (frame) => frame.pipelineState.viewUniformBuffer,
        )
      : undefined;
  if (view !== undefined && !view.ok) return view;
  let prepared:
    | {
        readonly pipeline: RenderPipeline;
        readonly layout: BindGroupLayout;
        readonly viewLayout: BindGroupLayout | undefined;
        readonly groups: WeakMap<object, unknown>;
      }
    | undefined;
  return graph.addRasterPass(work.name, {
    accesses: [
      ...work.inputs.map((resource) => ({ resource, usage: 'sampled-read' as const })),
      { resource: uniform.value, usage: 'uniform-read' },
      ...(view === undefined ? [] : [{ resource: view.value, usage: 'uniform-read' as const }]),
      { resource: work.output, usage: 'color-attachment' },
    ],
    colorAttachments: [
      {
        view: work.output,
        loadOp: 'clear',
        storeOp: 'store',
        clearValue: { r: 0, g: 0, b: 0, a: 0 },
      },
    ],
    encodeDirect: (pass, frame, resources) => {
      const internal = frame as _InternalRenderPipelineContext;
      const device = frame.runtime.device;
      if (prepared === undefined) {
        const source = internal.runtime.standardSceneShaders?.[work.program];
        const factory =
          frame.runtime.immediateShaderModuleFactory ?? frame.runtime.shaderModuleFactory;
        if (source === undefined || factory === undefined)
          throw RhiError.featureNotEnabled(
            `cooked ${work.program} program`,
            'Rebuild the Engine shader manifest with Forward screen-data utilities.',
          );
        const module = factory
          .createShaderModule(shaderSourceDescriptor(source, `forgeax::engine-${work.name}`))
          .unwrap();
        const layout = device
          .createBindGroupLayout({ entries: screenLayout(work.program, work.inputs.length) })
          .unwrap();
        const viewLayout =
          view === undefined
            ? undefined
            : device
                .createBindGroupLayout({
                  entries: [bglBuf(0, STAGE_F, 'uniform', true, VIEW_UNIFORM_BYTES)],
                })
                .unwrap();
        const pipeline = createFullscreenRenderPipeline(device, {
          label: work.name,
          layout: device
            .createPipelineLayout({
              bindGroupLayouts: viewLayout !== undefined ? [viewLayout, layout] : [layout],
            })
            .unwrap(),
          module,
          targets: [{ format: work.format }],
        }).unwrap();
        prepared = { pipeline, layout, viewLayout, groups: new WeakMap() };
      }
      const buffer = resources.buffer(uniform.value).unwrap();
      const textures = work.inputs.map((i) => resources.textureView(i).unwrap());
      const entries =
        work.program === 'forwardContact'
          ? [...textures.map((v, i) => bgView(i === 0 ? 0 : i + 2, v)), bgBuf(1, buffer)]
          : [bgBuf(0, buffer), ...textures.map((v, i) => bgView(i + 1, v))];
      const current = prepared;
      const group = getOrCreateFromChain(
        current.groups,
        [buffer, ...textures],
        work.name,
        () => device.createBindGroup({ layout: current.layout, entries }).unwrap(),
        internal.bindGroupCounts,
      ) as BindGroup;
      pass.setPipeline(current.pipeline);
      if (view !== undefined && current.viewLayout !== undefined) {
        const viewBuffer = resources.buffer(view.value).unwrap();
        const viewLayout = current.viewLayout;
        const viewGroup = getOrCreateFromChain(
          current.groups,
          [viewBuffer],
          `${work.name}-view`,
          () =>
            device
              .createBindGroup({
                layout: viewLayout,
                entries: [bgBuf(0, viewBuffer, 0, VIEW_UNIFORM_BYTES)],
              })
              .unwrap(),
          internal.bindGroupCounts,
        ) as BindGroup;
        pass.setBindGroup(0, viewGroup, [internal.viewBindGroupDynamicOffset ?? 0]);
        pass.setBindGroup(1, group);
      } else pass.setBindGroup(0, group);
      pass.draw(3);
    },
  });
}

function addForwardCapsuleTextures(
  graph: RenderGraphBuilder<RenderPipelineFrame>,
  size: { readonly width: number; readonly height: number },
  enabled: boolean,
) {
  const width = enabled ? 256 : 1;
  const capsuleHeight = enabled ? Math.ceil((MAX_FRAME_CAPSULES * 2) / width) : 1;
  const tileHeight = enabled
    ? Math.ceil(capsuleTileTableWords(size.width, size.height) / (width * 4))
    : 1;
  const capsules = graph.createTexture('forward-capsules', {
    format: 'rgba32float',
    size: { width, height: capsuleHeight },
    usage: 2 | 4,
  });
  if (!capsules.ok) return capsules;
  const tiles = graph.createTexture('forward-capsule-tiles', {
    format: 'rgba32uint',
    size: { width, height: tileHeight },
    usage: 2 | 4,
  });
  if (!tiles.ok) return tiles;
  const capsuleView = graph.view(capsules.value);
  if (!capsuleView.ok) return capsuleView;
  const tileView = graph.view(tiles.value);
  if (!tileView.ok) return tileView;
  const prepared = graph.addCopyPass('forward-capsules-prepare', {
    accesses: [
      { resource: capsuleView.value, usage: 'copy-dst' },
      { resource: tileView.value, usage: 'copy-dst' },
    ],
    encodeDirect: (_encoder, frame, resources) => {
      const internal = frame as _InternalRenderPipelineContext;
      const light = enabled ? internal.capsuleShadowLight : undefined;
      const current =
        light === undefined
          ? undefined
          : buildCapsuleShadowFrame(
              light.renderables,
              internal.materialFrame,
              frame.camera,
              light.direction,
              light.coneHalfAngle,
              size.width,
              size.height,
              internal.runtime.demandCapsuleShadow ?? (() => undefined),
            );
      if (current !== undefined && frame.camera.captureProjection === undefined)
        internal.frameState.capsuleShadowSubmission = current.submission;
      const capsuleRows = Math.max(1, Math.ceil((current?.capsules.length ?? 0) / (width * 4)));
      const tileRows = Math.max(1, Math.ceil((current?.tiles.length ?? 0) / (width * 4)));
      const capsuleData = new Float32Array(width * capsuleRows * 4);
      const tileData = new Uint32Array(width * tileRows * 4);
      if (current !== undefined) {
        capsuleData.set(current.capsules);
        tileData.set(current.tiles);
      }
      const queue = frame.runtime.device.queue;
      for (const [tex, data, rows] of [
        [capsules.value, capsuleData, capsuleRows],
        [tiles.value, tileData, tileRows],
      ] as const) {
        queue
          .writeTexture(
            { texture: resources.texture(tex).unwrap() },
            data,
            { bytesPerRow: width * 16, rowsPerImage: rows },
            { width, height: rows, depthOrArrayLayers: 1 },
          )
          .unwrap();
      }
    },
  });
  return prepared.ok ? ok({ capsules: capsuleView.value, tiles: tileView.value }) : prepared;
}

export function addForwardScreenData(
  graph: RenderGraphBuilder<RenderPipelineFrame>,
  input: {
    readonly size: { readonly width: number; readonly height: number };
    readonly depth: RenderPipelineTarget;
    readonly contact: boolean;
    readonly capsules?: boolean;
    readonly decals: ProjectedDecalChannels | undefined;
    readonly ao: RenderPipelineTarget | undefined;
  },
) {
  const { size } = input;
  const neutral = createRenderPipelineTarget(graph, 'forward-screen-neutral', {
    size: { width: 1, height: 1 },
    format: 'rgba8unorm',
  });
  if (!neutral.ok) return neutral;
  const cleared = graph.addRasterPass('forward-screen-neutral', {
    accesses: [{ resource: neutral.value.view, usage: 'color-attachment' }],
    colorAttachments: [
      {
        view: neutral.value.view,
        loadOp: 'clear',
        storeOp: 'store',
        clearValue: { r: 0, g: 0, b: 0, a: 0 },
      },
    ],
    encodeDirect: () => {},
  });
  if (!cleared.ok) return cleared;
  let contact: RenderPipelineTarget | undefined;
  if (input.contact || input.capsules) {
    const capsuleTextures = addForwardCapsuleTextures(graph, size, input.capsules === true);
    if (!capsuleTextures.ok) return capsuleTextures;
    const made = createRenderPipelineTarget(graph, 'forward-contact-shadow', {
      size,
      format: 'r8unorm',
      usage: 1,
    });
    if (!made.ok) return made;
    contact = made.value;
    const depth = graph.view(input.depth.texture, { dimension: '2d', aspect: 'depth-only' });
    if (!depth.ok) return depth;
    const rendered = addScreenRaster(graph, {
      program: 'forwardContact',
      name: 'forward-contact-shadow',
      inputs: [depth.value, capsuleTextures.value.capsules, capsuleTextures.value.tiles],
      output: contact.view,
      format: contact.format,
      parameters: (frame) =>
        new Float32Array([
          (frame.camera.temporal?.temporalFrameIndex ?? 0) % 64,
          Number(input.contact),
          input.capsules
            ? ((frame as _InternalRenderPipelineContext).capsuleShadowLight?.coneHalfAngle ?? 0)
            : 0,
          Math.ceil(size.width / 16),
        ]),
    });
    if (!rendered.ok) return rendered;
  }
  const atlas = createRenderPipelineTarget(graph, 'forward-screen-data', {
    size: { width: size.width * 2, height: size.height * 2 },
    format: 'rgba16float',
    usage: 1,
  });
  if (!atlas.ok) return atlas;
  const composed = addScreenRaster(graph, {
    program: 'forwardScreenCompose',
    name: 'forward-screen-compose',
    inputs: [
      input.ao?.view ?? neutral.value.view,
      contact?.view ?? neutral.value.view,
      input.decals?.color.view ?? neutral.value.view,
      input.decals?.normal.view ?? neutral.value.view,
      input.decals?.roughness.view ?? neutral.value.view,
    ],
    output: atlas.value.view,
    format: atlas.value.format,
    parameters: () =>
      new Uint32Array([
        size.width,
        size.height,
        0,
        0,
        Number(input.ao !== undefined),
        Number(input.contact || input.capsules),
        Number(input.decals !== undefined),
        0,
      ]),
  });
  return composed.ok ? ok(atlas.value) : composed;
}
