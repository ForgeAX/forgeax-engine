import {
  type GraphBuffer,
  type RenderGraphBuilder,
  RenderGraphError,
} from '@forgeax/engine-render-graph';
import type {
  BindGroup,
  BindGroupLayout,
  Buffer,
  RenderPipeline,
  RhiDevice,
  Sampler,
  TextureView,
} from '@forgeax/engine-rhi';
import { RhiError } from '@forgeax/engine-rhi';
import { err, ok, type Result, shaderSourceDescriptor } from '@forgeax/engine-types';
import {
  bgBuf,
  bglBuf,
  bglSamp,
  bglTex,
  bgSamp,
  bgView,
  createFullscreenRenderPipeline,
  STAGE_F,
} from '../assembly/bgl-helpers';
import { tryResult } from '../gpu-resource';
import type { AtmosphereTextureContent } from '../hdrp-buffers';
import type { StandardClusterGraphBuffers } from '../pipeline/standard-lighting/graph';
import {
  ATMOSPHERE_SKY_FACES,
  atmosphereSkyCubePass,
  SkyPass,
} from '../record/gpu-pass-timing/sky-pass-names';
import type { _InternalRenderPipelineContext } from '../record/render-context';
import { VIEW_UNIFORM_BYTES } from '../record/view-ubo';
import type {
  RenderPipelineFrame,
  RenderPipelineTarget,
  RenderPipelineTopology,
} from '../render-pipeline';
import { addAtmosphereIbl, type GraphEnvironment } from './ibl';
import {
  addAtmosphereLuts,
  addAtmosphereRasterPass,
  addAtmosphereSkyLuts,
  atmosphereRasterWriter,
  type GraphAtmosphere,
  importAtmosphere2dTable,
  importAtmosphereViewUniform,
  requireAtmosphereShader,
} from './luts';
import { atmosphereStorage, atmosphereViewKey, stageAtmospherePublish } from './storage';
import { writeAtmosphereUniform } from './uniform';
import {
  type AtmosphereVisibility,
  atmosphereVisibilityAccesses,
  atmosphereVisibilityDirty,
  atmosphereVisibilityLayout,
  bindAtmosphereVisibility,
} from './visibility';

const CUBE_SIZE = 128;

/** Group 0 of the `atmosphere_background` program, shared by scene and capture backgrounds. */
export function createAtmosphereBackgroundLayout(device: RhiDevice): BindGroupLayout {
  return device
    .createBindGroupLayout({
      entries: [
        bglTex(0, STAGE_F),
        bglSamp(1, STAGE_F),
        bglBuf(2, STAGE_F, 'uniform', undefined, VIEW_UNIFORM_BYTES),
        bglTex(3, STAGE_F),
        bglTex(4, STAGE_F),
      ],
    })
    .unwrap();
}

export function createAtmosphereBackgroundGroup(
  device: RhiDevice,
  layout: BindGroupLayout,
  input: {
    readonly sky: TextureView;
    readonly sampler: Sampler;
    readonly viewBuffer: Buffer;
    readonly viewOffset: number;
    readonly transmittance: TextureView;
    readonly multiple: TextureView;
  },
): BindGroup {
  return device
    .createBindGroup({
      layout,
      entries: [
        bgView(0, input.sky),
        bgSamp(1, input.sampler),
        bgBuf(2, input.viewBuffer, input.viewOffset, VIEW_UNIFORM_BYTES),
        bgView(3, input.transmittance),
        bgView(4, input.multiple),
      ],
    })
    .unwrap();
}

type AtmosphereBackgroundOptions =
  | {
      readonly mode: 'full';
      readonly computeSkySh?: boolean;
      readonly fastAerialPerspective?: boolean | undefined;
      readonly clusters?: StandardClusterGraphBuffers | null | undefined;
      readonly ue5?: boolean;
      readonly realtimeSkyCapture?: boolean;
    }
  | { readonly mode: 'sky'; readonly computeSkySh?: boolean };

function addFullAtmosphereTables(
  graph: RenderGraphBuilder<RenderPipelineFrame>,
  options: AtmosphereBackgroundOptions,
  parameters: GraphBuffer,
  dirty: (frame: RenderPipelineFrame) => boolean,
  visibility: AtmosphereVisibility,
) {
  if (options.mode !== 'full') return undefined;
  if (options.clusters?.kind === 'texture' && options.ue5 !== true)
    return addAtmospherePackedLuts(
      graph,
      options.clusters,
      parameters,
      dirty,
      visibility,
      options.fastAerialPerspective,
    );
  return addAtmosphereLuts(
    graph,
    parameters,
    dirty,
    visibility,
    options.fastAerialPerspective,
    options.ue5,
    options.realtimeSkyCapture,
  );
}

function atmosphereBackgroundCapture(options: AtmosphereBackgroundOptions) {
  const ue5 = options.mode === 'full' && options.ue5 === true;
  const directCapture = options.mode === 'full' && ue5 && options.realtimeSkyCapture !== true;
  return { ue5, directCapture };
}

/** One device-owned sky cube feeds the graph background; the sun disc is added only there. */
export function addStandardAtmosphere(
  graph: RenderGraphBuilder<RenderPipelineFrame>,
  topology: RenderPipelineTopology,
  color: RenderPipelineTarget,
  visibility: AtmosphereVisibility,
  clusters?: StandardClusterGraphBuffers | null,
): Result<GraphEnvironment | undefined, RenderGraphError> {
  if (topology.atmosphere !== true) return ok(undefined);
  const computeSkySh = topology.lane.compute && topology.lane.storageBuffer;
  if (topology.atmosphereBackgroundOnly === true)
    return addAtmosphereBackground(graph, color, {}, { mode: 'sky', computeSkySh });
  return addAtmosphereBackground(graph, color, visibility, {
    mode: 'full',
    clusters,
    computeSkySh,
    fastAerialPerspective:
      topology.standardProfile?.atmosphere?.aerialPerspectiveQuality === 'fast',
    ue5: topology.standardProfile?.atmosphereLutModel === 'ue5-desktop',
    realtimeSkyCapture: topology.standardProfile?.realtimeSkyCapture === true,
  });
}

export function addAtmosphereBackground(
  graph: RenderGraphBuilder<RenderPipelineFrame>,
  color: RenderPipelineTarget,
  visibility: AtmosphereVisibility = {},
  options: AtmosphereBackgroundOptions = { mode: 'full' },
): Result<GraphEnvironment, RenderGraphError> {
  return tryResult<GraphEnvironment, RenderGraphError>((u) => {
    const mode = options.mode;
    const { ue5, directCapture } = atmosphereBackgroundCapture(options);
    const cube = u(
      graph.importTexture(
        'atmosphere-sky',
        {
          format: 'rgba16float',
          size: { width: CUBE_SIZE, height: CUBE_SIZE, depthOrArrayLayers: 6 },
          usage: 0x14,
        },
        (frame) => atmosphereStorage(frame).sky,
      ),
    );
    const cubeView = u(graph.view(cube, { dimension: 'cube', arrayLayerCount: 6 }));
    const params = u(
      graph.importBuffer(
        'atmosphere-params',
        { size: VIEW_UNIFORM_BYTES, usage: 0x48 },
        (frame) => atmosphereStorage(frame).params,
      ),
    );
    const vertices = u(
      graph.importBuffer(
        'atmosphere-face-vertices',
        { size: 6 * 3 * 3 * 4, usage: 0x28 },
        (frame) => atmosphereStorage(frame).vertices,
      ),
    );
    const view = u(importAtmosphereViewUniform(graph, 'atmosphere-view'));
    let state:
      | {
          cubePipeline: RenderPipeline;
          cubeLayout: BindGroupLayout;
          backgroundPipeline: RenderPipeline;
          backgroundLayout: BindGroupLayout;
          sampler: Sampler;
          cubeBinding?: {
            readonly params: Buffer;
            readonly sky: TextureView;
            readonly group: BindGroup;
          };
        }
      | undefined;
    const frameOf = (frame: RenderPipelineFrame) => frame as _InternalRenderPipelineContext;
    const dirty = (frame: RenderPipelineFrame) =>
      (mode === 'full' || frameOf(frame).skylight !== undefined) &&
      frameOf(frame).frameState.environmentFrame?.environmentSignature !==
        atmosphereStorage(frame).submittedSignature &&
      atmosphereStorage(frame).recordedEncoder !== frame.encoder;
    const values = new Float32Array(VIEW_UNIFORM_BYTES / Float32Array.BYTES_PER_ELEMENT);
    u(
      graph.addCopyPass('atmosphere-prepare', {
        accesses: [{ resource: params, usage: 'copy-dst' }],
        executeIf: dirty,
        encodeDirect: (_graphencoder, frame, resources) => {
          const environment = frameOf(frame).frameState.environmentFrame;
          const sun = environment?.sun;
          if (environment?.source.kind !== 'atmosphere' || sun === undefined) {
            throw RhiError.runtimeFailure(
              'selected Atmosphere frame carries its directional sun',
              'publish the validated resource-owner environment frame before graph recording',
            );
          }
          const settings = environment.source.atmosphere;
          for (let axis = 0; axis < 3; axis++) {
            values[16 + axis] = -(sun.direction[axis] ?? 0);
            values[20 + axis] = (sun.color[axis] ?? 0) * sun.intensity;
          }
          values.set(settings.capturePosition, 24);
          writeAtmosphereUniform(values, 292, settings, 0, ue5 ? 0 : undefined);
          frame.runtime.device.queue
            .writeBuffer(resources.buffer(params).unwrap(), 0, values)
            .unwrap();
        },
      }),
    );
    const full = addFullAtmosphereTables(graph, options, params, dirty, visibility);
    const fullValue = full === undefined ? undefined : u(full);
    const tables = fullValue ?? u(addAtmosphereSkyLuts(graph, { parameters: params, dirty }));
    const ensureState = (frame: RenderPipelineFrame) => {
      if (state !== undefined) return state;
      const { source: sources, factory } = requireAtmosphereShader(
        frame.runtime,
        frame.atmosphereShaders,
        'shader manifest includes the Atmosphere cube and background programs',
        'rebuild the Engine shader manifest with the package-owned Atmosphere entries',
      );
      const device = frame.runtime.device;
      const cubeModule = factory
        .createShaderModule(shaderSourceDescriptor(sources.cube, 'atmosphere_cube'))
        .unwrap();
      const backgroundModule = factory
        .createShaderModule(shaderSourceDescriptor(sources.background, 'atmosphere_background'))
        .unwrap();
      const cubeLayout = device
        .createBindGroupLayout({
          entries: [
            bglBuf(0, STAGE_F, 'uniform', undefined, VIEW_UNIFORM_BYTES),
            ...(directCapture ? [bglTex(4, STAGE_F), bglTex(5, STAGE_F)] : [bglTex(1, STAGE_F)]),
            bglSamp(3, STAGE_F),
          ],
        })
        .unwrap();
      const backgroundLayout = createAtmosphereBackgroundLayout(device);
      const cubePipeline = device
        .createRenderPipeline({
          label: 'atmosphere_cube',
          layout: device.createPipelineLayout({ bindGroupLayouts: [cubeLayout] }).unwrap(),
          vertex: {
            module: cubeModule,
            entryPoint: 'atmosphere_cubemap_vs',
            buffers: [
              {
                arrayStride: 12,
                attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }],
              },
            ],
          },
          fragment: {
            module: cubeModule,
            entryPoint: directCapture ? 'atmosphere_cubemap_ue5_fs' : 'atmosphere_cubemap_fs',
            targets: [{ format: 'rgba16float' }],
          },
          primitive: { topology: 'triangle-list', cullMode: 'none' },
        })
        .unwrap();
      const backgroundPipeline = createFullscreenRenderPipeline(device, {
        label: 'atmosphere_background',
        layout: device
          .createPipelineLayout({
            bindGroupLayouts: [backgroundLayout, atmosphereVisibilityLayout(device)],
          })
          .unwrap(),
        module: backgroundModule,
        vertexEntry: 'atmosphere_background_vs',
        fragmentEntry: 'atmosphere_background_fs',
        targets: [{ format: color.format }],
        sampleCount: color.sampleCount,
      }).unwrap();
      const sampler = device
        .createSampler({ minFilter: 'linear', magFilter: 'linear', mipmapFilter: 'linear' })
        .unwrap();
      state = { cubePipeline, cubeLayout, backgroundPipeline, backgroundLayout, sampler };
      return state;
    };
    for (let face = 0; face < ATMOSPHERE_SKY_FACES; face += 1) {
      const faceView = u(
        graph.view(cube, { dimension: '2d', baseArrayLayer: face, arrayLayerCount: 1 }),
      );
      u(
        graph.addRasterPass(atmosphereSkyCubePass(face), {
          accesses: [
            { resource: faceView, usage: 'color-attachment' },
            { resource: params, usage: 'uniform-read' },
            { resource: vertices, usage: 'vertex-read' },
            ...(directCapture
              ? [tables.transmittance, tables.multipleScattering]
              : [tables.captureSky]
            ).map((resource) => ({ resource, usage: 'sampled-read' as const })),
          ],
          colorAttachments: [{ view: faceView, loadOp: 'clear', storeOp: 'store' }],
          executeIf: dirty,
          encodeDirect: (pass, frame, resources) => {
            const current = ensureState(frame);
            const uniform = resources.buffer(params).unwrap();
            const sky = resources.textureView(tables.captureSky).unwrap();
            if (current.cubeBinding?.params !== uniform || current.cubeBinding.sky !== sky) {
              const captureBindings = directCapture
                ? [
                    bgView(4, resources.textureView(tables.transmittance).unwrap()),
                    bgView(5, resources.textureView(tables.multipleScattering).unwrap()),
                  ]
                : [bgView(1, sky)];
              const group = frame.runtime.device
                .createBindGroup({
                  layout: current.cubeLayout,
                  entries: [
                    bgBuf(0, uniform, undefined, VIEW_UNIFORM_BYTES),
                    ...captureBindings,
                    bgSamp(3, current.sampler),
                  ],
                })
                .unwrap();
              current.cubeBinding = { params: uniform, sky, group };
            }
            pass.setPipeline(current.cubePipeline);
            pass.setBindGroup(0, current.cubeBinding.group);
            pass.setVertexBuffer(0, resources.buffer(vertices).unwrap());
            pass.draw(3, 1, face * 3, 0);
            if (face === 5) {
              const signature = frameOf(frame).frameState.environmentFrame?.environmentSignature;
              const storage = atmosphereStorage(frame);
              stageAtmospherePublish(frameOf(frame).frameState, () => {
                storage.submittedSignature = signature;
              });
            }
          },
        }),
      );
    }
    const ibl = u(addAtmosphereIbl(graph, cubeView, options.computeSkySh === true, dirty));
    u(
      graph.addRasterPass(SkyPass.atmosphereBackground, {
        accesses: [
          ...atmosphereVisibilityAccesses(visibility),
          { resource: tables.skyView, usage: 'sampled-read' },
          { resource: tables.transmittance, usage: 'sampled-read' },
          { resource: tables.multipleScattering, usage: 'sampled-read' },
          { resource: view, usage: 'uniform-read' },
          { resource: color.view, usage: 'color-attachment' },
        ],
        // Initialize scene radiance before opaque and transparent draws. Geometry
        // uses the normal scene depth authority, so alpha blending sees the sky
        // and no later background pass can overwrite a transparent foreground.
        colorAttachments: [{ view: color.view, loadOp: 'clear', storeOp: 'store' }],
        encodeDirect: (pass, frame, resources) => {
          const current = ensureState(frame);
          const backgroundGroup = createAtmosphereBackgroundGroup(
            frame.runtime.device,
            current.backgroundLayout,
            {
              sky: resources.textureView(tables.skyView).unwrap(),
              sampler: current.sampler,
              viewBuffer: resources.buffer(view).unwrap(),
              viewOffset: 0,
              transmittance: resources.textureView(tables.transmittance).unwrap(),
              multiple: resources.textureView(tables.multipleScattering).unwrap(),
            },
          );
          pass.setPipeline(current.backgroundPipeline);
          pass.setBindGroup(0, backgroundGroup);
          bindAtmosphereVisibility(pass, frame, resources, view, visibility);
          pass.draw(3);
        },
      }),
    );
    return { ...ibl, ...(fullValue === undefined ? {} : { atmosphere: fullValue }) };
  });
}

type PackedCluster = Extract<StandardClusterGraphBuffers, { kind: 'texture' }>;

function packedContentDirty(
  content: AtmosphereTextureContent,
  key: string,
  frame: RenderPipelineFrame,
): boolean {
  return content.recordedEncoder === frame.encoder
    ? content.recordedKey !== key
    : content.submittedKey !== key;
}

/** Full no-storage atmosphere uses the existing integer Cluster transport, without another material texture slot. */
export function addAtmospherePackedLuts(
  graph: RenderGraphBuilder<RenderPipelineFrame>,
  clusters: PackedCluster,
  captureParameters: GraphBuffer,
  captureDirty: (frame: RenderPipelineFrame) => boolean,
  visibility: AtmosphereVisibility,
  fastAerialPerspective = false,
): Result<GraphAtmosphere, RenderGraphError> {
  const region = clusters.textureLayout.atmosphere;
  if (region === undefined)
    return err(
      new RenderGraphError({
        code: 'resource-descriptor-invalid',
        expected: 'a disjoint 50-row atmosphere Cluster footer',
        hint: 'reserve the full atmosphere region in the selected Cluster texture',
        detail: {
          resourceLabel: 'standard-cluster-tables',
          field: 'atmosphere-region',
          expected: '50 rows',
          actual: 'missing',
        },
      }),
    );
  return tryResult<GraphAtmosphere, RenderGraphError>((u) => {
    const tables = u(
      addAtmosphereSkyLuts(
        graph,
        { parameters: captureParameters, dirty: captureDirty },
        visibility,
      ),
    );
    const distantView = u(
      importAtmosphere2dTable(
        graph,
        'atmosphere-distant-sky-light-fragment',
        1,
        1,
        (frame) => atmosphereStorage(frame).distantSkyLight,
      ),
    );
    const view = u(importAtmosphereViewUniform(graph, 'atmosphere-packed-view'));
    const mediumKey = (frame: RenderPipelineFrame) =>
      atmosphereStorage(frame).environment.environmentSignature;
    const { transmittance, multipleScattering } = tables;
    for (const stage of [
      {
        name: 'distant_sky_light',
        target: distantView,
        inputs: [transmittance, multipleScattering],
        parameters: captureParameters,
        packed: false,
        aerial: false,
      },
      {
        name: 'packed_medium',
        target: clusters.texture,
        inputs: [transmittance, multipleScattering, distantView],
        parameters: captureParameters,
        packed: true,
        aerial: false,
      },
      {
        name: 'packed_aerial',
        target: clusters.texture,
        inputs: [transmittance, multipleScattering],
        parameters: view,
        packed: true,
        aerial: true,
      },
    ] as const) {
      const localVisibility = stage.aerial ? visibility : {};
      const content = (frame: RenderPipelineFrame) =>
        clusters.resolve(frame).atmosphereContent[stage.aerial ? 'aerial' : 'medium'];
      const key = stage.aerial
        ? (frame: RenderPipelineFrame) =>
            `${Number(fastAerialPerspective)}:${atmosphereViewKey(frame, 'aerial')}`
        : mediumKey;
      const writer = atmosphereRasterWriter(stage.parameters, stage.inputs, {
        entry: `atmosphere_${stage.name}_fragment`,
        format: stage.packed ? 'rgba32uint' : 'rgba16float',
        sampler: stage.name !== 'packed_medium',
        visibility: stage.name === 'packed_medium' ? undefined : localVisibility,
        expected: 'published full atmosphere fragment kernels',
      });
      u(
        addAtmosphereRasterPass(
          graph,
          `atmosphere-${stage.name.replaceAll('_', '-')}-fragment`,
          stage.target,
          writer,
          localVisibility,
          {
            loadOp: stage.packed ? 'load' : 'clear',
            executeIf:
              stage.name === 'distant_sky_light'
                ? captureDirty
                : (frame) =>
                    (!stage.aerial ||
                      (frame as _InternalRenderPipelineContext).capturedAtmosphere === undefined) &&
                    (atmosphereVisibilityDirty(frame, localVisibility) ||
                      packedContentDirty(content(frame), key(frame), frame)),
            afterBind: stage.packed
              ? (pass) => {
                  const sliceCount = fastAerialPerspective ? 16 : 32;
                  const y = region.originY + (stage.aerial ? region.writeHeight - sliceCount : 0);
                  const height = stage.aerial ? sliceCount : 18;
                  pass.setViewport(0, y, 1024, height, 0, 1);
                  pass.setScissorRect(0, y, 1024, height);
                }
              : undefined,
            afterDraw: stage.packed
              ? (frame) => {
                  const target = content(frame);
                  const next = key(frame);
                  target.recordedEncoder = frame.encoder;
                  target.recordedKey = next;
                  stageAtmospherePublish(
                    (frame as _InternalRenderPipelineContext).frameState,
                    () => {
                      target.submittedKey = next;
                    },
                  );
                }
              : undefined,
          },
        ),
      );
    }
    return {
      ...tables,
      execution: 'fragment-cluster',
      fastAerialPerspective,
      visibility,
      distantSkyLight: distantView,
      packed: clusters.texture,
    };
  });
}
