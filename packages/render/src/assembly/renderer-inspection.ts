import {
  type CompiledRenderGraphInfo,
  compiledRenderGraphAllocation,
} from '@forgeax/engine-render-graph';
import {
  PIPELINE_LIBRARY_LIMITS,
  type RenderPipeline,
  type RhiCanvasSurfacePresentationProof,
  type RhiDevice,
  RhiError,
} from '@forgeax/engine-rhi';
import type { DeviceScope } from '../device/device-scope';
import { inspectPipelineViewTextures } from '../environment/bindings';
import { emptyBloomInspection } from '../inspection-types';
import type { IblBindingInspection } from '../mesh-material-bindings';
import type { OutputColorSpaceReport } from '../output-color-space';
import type { AutoExposureInspection } from '../pipeline/standard-output/auto-exposure/inspection';
import type { StandardLutState } from '../pipeline/standard-output/lut-state';
import type { PipelineState } from '../record/render-context';
import type { CameraSnapshot } from '../render-contract';
import {
  type RasterPassRequestInspection,
  type RenderInspection,
  type RenderInspectionOptions,
  type RenderOutputInspection,
  type RenderStandardOutputColorInspection,
  STANDARD_OUTPUT_TRANSFORM_FEATURE_ID,
} from '../render-contract';
import {
  viewBloom,
  viewDepthOfField,
  viewDiffuseGi,
  viewDirectionalShadow,
  viewFeatureGraph,
  viewGraphAllocation,
  viewGraphInfo,
  viewInstanceCollections,
  viewMeshMaterialBindings,
  viewMotionBlur,
  viewProbePlacement,
  viewRecoveryEvidence,
  viewRenderScene,
  viewSsr,
  viewSsrDependencies,
  viewTemporal,
  viewTemporalTarget,
  viewTransmission,
  viewVolumetricFog,
} from '../view-inspection';
import { inspectWaterRenderGraph } from '../water/capabilities';
import {
  inspectWaterInfoPublications,
  WATER_INFO_FEATURE_IDENTITY,
} from '../water/water-info-feature';
import { sharedFeatureGraphInspection } from '../world/feature-graph-systems';
import type { ViewSettlementOwner } from '../world/view-settlement';

const OUTPUT_TRANSFORM_PASSES = new Set([
  'output-transform',
  'present',
  'standard-encode',
  'standard-final',
]);

function writesSurface(pass: CompiledRenderGraphInfo['passes'][number]): boolean {
  return pass.accesses.some(
    (access) =>
      (access.resource === 'surface' || access.resource.startsWith('surface.')) &&
      access.usage === 'color-attachment',
  );
}

/**
 * Preparation can record a partial IBL resource baseline for any material
 * draw. Publish it only after a Standard draw records its final pipeline fact.
 */
export function projectIblBindingInspection(
  receipt: IblBindingInspection | undefined,
): IblBindingInspection | undefined {
  if (receipt?.pipeline === undefined || receipt.pipeline.drawFrameId !== receipt.frameId)
    return undefined;
  return receipt;
}

function inspectOutputGraphFacts(
  graph: CompiledRenderGraphInfo | undefined,
  surfaceDisplay: string,
) {
  const outputTransformPass = graph?.passes.find(
    (pass) =>
      OUTPUT_TRANSFORM_PASSES.has(pass.name) ||
      (pass.name === 'standard-grade' && writesSurface(pass)),
  );
  const surfaceResource = graph?.resources.find(
    (resource) => resource.kind === 'texture' && resource.label === 'surface',
  );
  const writesFinalSurface = graph?.passes.some(writesSurface) === true;
  const surfaceDomain =
    surfaceResource?.descriptor?.kind === 'texture' ? surfaceResource.descriptor.domain : undefined;
  const directEncodedSurface =
    writesFinalSurface &&
    surfaceDomain === 'display-encoded' &&
    (surfaceDisplay === 'rgba8unorm-srgb' || surfaceDisplay === 'bgra8unorm-srgb');
  const intermediate = graph?.resources.find(
    (resource) =>
      resource.kind === 'texture' &&
      (resource.label === 'standard-output-color' || resource.label === 'standard-grade-output') &&
      resource.descriptor?.kind === 'texture',
  );
  const desc = intermediate?.descriptor?.kind === 'texture' ? intermediate.descriptor : undefined;
  const standardOutputColor: RenderStandardOutputColorInspection | undefined =
    desc === undefined || intermediate === undefined
      ? undefined
      : {
          format: desc.format,
          ...(desc.domain === undefined ? {} : { domain: desc.domain }),
          width: desc.width,
          height: desc.height,
          sampleCount: desc.sampleCount,
          usage: intermediate.derivedUsage,
        };
  return {
    outputTransformPass,
    writesFinalSurface,
    directEncodedSurface,
    intermediateFormat: desc?.format,
    standardOutputColor,
  };
}

/** Assemble and project output inspection facts from the committed graph and live surface owner. */
export function projectRendererOutputInspectionFromSurface(input: {
  readonly graph: CompiledRenderGraphInfo | undefined;
  readonly surfaceReleased: boolean;
  readonly pipelineState: PipelineState | null;
  readonly rgba16floatRenderable: boolean;
  readonly colorSpace: OutputColorSpaceReport;
  readonly presentationProof?: RhiCanvasSurfacePresentationProof | undefined;
  readonly autoExposure?: AutoExposureInspection | undefined;
  readonly standardLut?: StandardLutState | undefined;
}): RenderOutputInspection {
  const { graph, pipelineState } = input;
  const surfaceAvailable = !input.surfaceReleased && pipelineState !== null;
  const surfaceStorage = pipelineState?.format ?? 'rgba8unorm';
  const surfaceDisplay = pipelineState?.colorAttachmentFormat ?? 'rgba8unorm';
  const surfaceProfile = pipelineState?.surfaceProfile;
  const facts = inspectOutputGraphFacts(graph, surfaceDisplay);
  const displayEncoded =
    surfaceAvailable &&
    facts.writesFinalSurface &&
    (facts.outputTransformPass !== undefined || facts.directEncodedSurface);
  const outputReady = surfaceAvailable && displayEncoded;
  return {
    ...(input.autoExposure === undefined ? {} : { autoExposure: input.autoExposure }),
    ...(input.standardLut === undefined ? {} : { standardLut: input.standardLut }),
    ...(facts.outputTransformPass === undefined
      ? {}
      : { outputTransform: STANDARD_OUTPUT_TRANSFORM_FEATURE_ID }),
    displayEncoded,
    ...(facts.intermediateFormat === undefined
      ? {}
      : { intermediateFormat: facts.intermediateFormat }),
    ...(surfaceProfile === undefined ? {} : { surfaceProfile }),
    colorSpace: input.colorSpace,
    graphPassNames: graph?.passes.map((pass) => pass.name) ?? [],
    ...(facts.standardOutputColor === undefined
      ? {}
      : { standardOutputColor: facts.standardOutputColor }),
    surfaceStorage,
    surfaceDisplay,
    endpoint: 'surface.storage.raw',
    capability: outputReady
      ? input.rgba16floatRenderable
        ? 'rgba16float-renderable'
        : 'surface-raw-endpoint'
      : 'unavailable',
    ...(input.presentationProof === undefined
      ? {}
      : { presentationProof: input.presentationProof }),
    error: outputReady
      ? undefined
      : {
          code: 'inspection-facts-unavailable',
          expected: 'a committed graph writes an encoded surface endpoint',
          hint: 'draw a frame before consuming output inspection facts',
        },
  };
}

/** Whether an inspect() call selected a field; omission selects the full snapshot. */
export function inspectionSelects(
  fields: readonly (keyof RenderInspection)[] | undefined,
  ...names: readonly (keyof RenderInspection)[]
): boolean {
  return fields === undefined || names.some((name) => fields.includes(name));
}

/** Detached facts from the active view owner; no renderer assembly state. */
type ViewInspectionWant = (field: keyof RenderInspection) => boolean;

export function projectRenderViewInspection(
  inspected: ViewSettlementOwner,
  deviceLost: boolean,
  fields?: readonly (keyof RenderInspection)[],
) {
  const want: ViewInspectionWant = (field) => fields === undefined || fields.includes(field);
  return {
    ...projectViewGraphInspection(inspected, deviceLost, want),
    ...projectViewLightingInspection(inspected, deviceLost, want),
    ...projectViewShadowInspection(inspected, deviceLost, want),
    ...projectViewBindingInspection(inspected, want),
  };
}

function projectViewGraphInspection(
  inspected: ViewSettlementOwner,
  deviceLost: boolean,
  want: ViewInspectionWant,
) {
  const viewTargets = want('viewTargetAllocation')
    ? inspected.frameState.viewTargetAllocation?.inspect()
    : undefined;
  const installed = inspected.frameState.compiledFrameGraph?.graph;
  const graphResourceAllocation =
    deviceLost || installed === undefined || !want('renderGraphResourceAllocation')
      ? undefined
      : compiledRenderGraphAllocation(installed);
  const graphGenerationAllocation =
    deviceLost || !want('renderGraphGenerationAllocation')
      ? undefined
      : viewGraphAllocation(inspected);
  const graph = deviceLost || !want('waterGraph') ? undefined : viewGraphInfo(inspected);
  return {
    ...(graph === undefined ? {} : { waterGraph: projectWaterGraph(inspected, graph) }),
    ...(want('featureGraph') ? { featureGraph: viewFeatureGraph(inspected) } : {}),
    ...(want('materialTextureSources')
      ? { materialTextureSources: inspected.recorded.materialTextureSources }
      : {}),
    ...(want('frustumStats')
      ? { frustumStats: Object.freeze({ ...inspected.recorded.frustum }) }
      : {}),
    ...(want('visibilityStats')
      ? { visibilityStats: Object.freeze({ ...inspected.recorded.visibility }) }
      : {}),
    ...(want('instanceCollections')
      ? { instanceCollections: viewInstanceCollections(inspected) }
      : {}),
    ...(want('renderScene') ? { renderScene: viewRenderScene(inspected) } : {}),
    ...(viewTargets === undefined ? {} : { viewTargetAllocation: viewTargets }),
    ...(graphResourceAllocation === undefined
      ? {}
      : { renderGraphResourceAllocation: graphResourceAllocation }),
    ...(graphGenerationAllocation === undefined
      ? {}
      : { renderGraphGenerationAllocation: graphGenerationAllocation }),
  };
}

function projectWaterGraph(
  owner: ViewSettlementOwner,
  graph: NonNullable<ReturnType<typeof viewGraphInfo>>,
) {
  const { internals } = owner;
  return inspectWaterRenderGraph(
    graph,
    internals.renderWorld === undefined
      ? undefined
      : sharedFeatureGraphInspection(internals.renderWorld),
    inspectWaterInfoPublications(
      internals.featureHost?.features.find(
        (feature) => feature.identity === WATER_INFO_FEATURE_IDENTITY,
      ),
      internals.deviceGeneration ?? 0,
    ),
  );
}

function projectViewLightingInspection(
  inspected: ViewSettlementOwner,
  deviceLost: boolean,
  want: ViewInspectionWant,
) {
  const probePlacement = want('probePlacement') ? viewProbePlacement(inspected) : undefined;
  const diffuseGi = want('diffuseGi') ? viewDiffuseGi(inspected) : undefined;
  const iblBinding = want('iblBinding')
    ? projectIblBindingInspection(inspected.frameState.iblBindings?.inspect())
    : undefined;
  const dynamicResolution = want('dynamicResolution')
    ? inspected.frameState.dynamicResolution?.inspect()
    : undefined;
  return {
    ...(iblBinding === undefined ? {} : { iblBinding }),
    ...(want('reflectionProbes') ? { reflectionProbes: inspected.reflectionProbes.inspect() } : {}),
    ...(want('ssrDependencies') ? { ssrDependencies: viewSsrDependencies(inspected) } : {}),
    ...(want('ssr') ? { ssr: viewSsr(inspected) } : {}),
    ...(probePlacement === undefined ? {} : { probePlacement }),
    ...(diffuseGi === undefined ? {} : { diffuseGi }),
    ...(want('volumetricFog') ? { volumetricFog: viewVolumetricFog(inspected) } : {}),
    ...(want('environment')
      ? {
          environment: Object.freeze({
            ...inspected.frameState.environmentLifecycle.inspect(),
            transport: inspected.frameState.compiledFrameGraph?.atmosphereTransport,
          }),
        }
      : {}),
    ...(want('temporal') ? { temporal: viewTemporal(inspected) } : {}),
    ...(dynamicResolution === undefined ? {} : { dynamicResolution }),
    ...(want('bloom') ? { bloom: deviceLost ? emptyBloomInspection() : viewBloom(inspected) } : {}),
  };
}

function projectViewShadowInspection(
  inspected: ViewSettlementOwner,
  deviceLost: boolean,
  want: ViewInspectionWant,
) {
  const submitted = inspected.frameState.submittedInspection;
  const standardLighting =
    !deviceLost && want('standardLighting') ? submitted?.standardLighting : undefined;
  const temporalTarget = want('temporalTarget') ? viewTemporalTarget(inspected) : undefined;
  const motionBlur = want('motionBlur') ? viewMotionBlur(inspected) : undefined;
  const depthOfField = want('depthOfField') ? viewDepthOfField(inspected) : undefined;
  const transmission = want('transmission') ? viewTransmission(inspected) : undefined;
  return {
    ...(want('directionalShadow')
      ? { directionalShadow: projectDirectionalReceiver(inspected) }
      : {}),
    ...(!deviceLost && want('viewConfiguration') ? projectViewConfiguration(inspected) : {}),
    ...(want('shadowRaster') ? { shadowRaster: inspected.frameState.shadowRaster.inspect() } : {}),
    ...(temporalTarget === undefined ? {} : { temporalTarget: Object.freeze(temporalTarget) }),
    ...(motionBlur === undefined ? {} : { motionBlur: Object.freeze(motionBlur) }),
    ...(depthOfField === undefined ? {} : { depthOfField: Object.freeze(depthOfField) }),
    ...(inspected.lod.cell !== undefined && want('lodOcclusion')
      ? { lodOcclusion: Object.freeze(inspected.lod.cell.value()) }
      : {}),
    ...(transmission === undefined ? {} : { transmission }),
    ...(standardLighting === undefined ? {} : { standardLighting }),
    ...(submitted?.capsuleShadow === undefined ? {} : { capsuleShadow: submitted.capsuleShadow }),
    ...(submitted?.transparency === undefined ? {} : { transparency: submitted.transparency }),
  };
}

function projectViewConfiguration(owner: ViewSettlementOwner) {
  const config = owner.frameState.submittedInspection?.viewConfiguration;
  return config === undefined
    ? {}
    : {
        viewConfiguration: {
          requested: { ...config.requested },
          effective: { ...config.effective },
        },
      };
}

function projectDirectionalReceiver(inspected: ViewSettlementOwner) {
  const shadow = viewDirectionalShadow(inspected);
  const receiver = inspected.frameState.submittedInspection?.forwardShadow;
  return receiver === undefined ? shadow : { ...shadow, forwardReceiver: receiver };
}

function projectViewBindingInspection(inspected: ViewSettlementOwner, want: ViewInspectionWant) {
  return {
    ...(want('meshMaterialBindings')
      ? {
          meshMaterialBindings: Object.freeze(
            viewMeshMaterialBindings(inspected).map((observation) =>
              Object.freeze({
                ...observation,
                bindings: Object.freeze(
                  observation.bindings.map((binding) => Object.freeze({ ...binding })),
                ),
                diagnostics: Object.freeze(
                  observation.diagnostics.map((diagnostic) => Object.freeze({ ...diagnostic })),
                ),
              }),
            ),
          ),
        }
      : {}),
    ...(want('bindGroupCounts')
      ? {
          bindGroupCounts: Object.freeze({
            createBindGroup: inspected.recorded.bindGroups.createBindGroup,
            keys: Object.freeze([...inspected.recorded.bindGroups.keys]),
          }),
        }
      : {}),
  };
}

/** Share the same detached output facts between inspection and observation. */
export function projectRendererOutputObservationInspection(input: {
  readonly observationId: string;
  readonly frameId: number;
  readonly antialias: CameraSnapshot['antialias'] | undefined;
  readonly outputInspection: RenderOutputInspection;
  readonly rgba16floatRenderable: boolean;
  readonly resourceStats: NonNullable<RenderInspection['observation']['resourceStats']>;
}) {
  const { observationId, frameId, outputInspection } = input;
  const frozenColor =
    outputInspection.standardOutputColor === undefined
      ? {}
      : { standardOutputColor: Object.freeze({ ...outputInspection.standardOutputColor }) };
  const passNames = Object.freeze([...outputInspection.graphPassNames]);
  return {
    output: Object.freeze({
      ...outputInspection,
      graphPassNames: passNames,
      ...frozenColor,
    }),
    observation: Object.freeze({
      observationId,
      frameId,
      ...(input.antialias === undefined ? {} : { antialias: input.antialias }),
      ...(outputInspection.surfaceProfile === undefined
        ? {}
        : { surfaceProfile: outputInspection.surfaceProfile }),
      rgba16floatRenderable: input.rgba16floatRenderable,
      passNames,
      ...frozenColor,
      resourceStats: Object.freeze({ ...input.resourceStats }),
    }),
  };
}

export function projectRendererInspectionState(
  disposed: boolean,
  deviceLost: boolean,
  faulted: boolean,
): RenderInspection['state'] {
  if (disposed) return 'disposed';
  if (deviceLost) return 'device-lost';
  return faulted ? 'faulted' : 'alive';
}

/** Output and observation fields for one frame, projected from the surface and graph state. */
export function projectRendererOutputFields(
  input: Omit<Parameters<typeof projectRendererOutputObservationInspection>[0], 'observationId'>,
) {
  return projectRendererOutputObservationInspection({
    observationId: `${STANDARD_OUTPUT_TRANSFORM_FEATURE_ID}:frame-${input.frameId}`,
    ...input,
  });
}

/** Detached recovery evidence; a lost device reports an unready graph. */
export function projectRecoveryEvidenceInspection(
  inspected: ViewSettlementOwner,
  deviceLost: boolean,
  frameId: number,
  lastGeneration: number | undefined,
): RenderInspection['recoveryEvidence'] {
  const recoveryEvidence = viewRecoveryEvidence(inspected);
  return Object.freeze({
    ...recoveryEvidence,
    graph: deviceLost
      ? { ready: false, generation: 0, passCount: 0, resourceCount: 0 }
      : recoveryEvidence.graph,
    producerRoots: Object.freeze([...recoveryEvidence.producerRoots]),
    receipts: Object.freeze({ count: frameId, lastGeneration }),
  });
}

/** Retain bounded pass requests only for the device with an active route collection. */
export function createPipelineLibraryCollection(buildDevice: () => RhiDevice) {
  let collection:
    | {
        readonly device: RhiDevice;
        readonly dispose: () => void;
        readonly requests: RasterPassRequestInspection[];
        overwritten: number;
      }
    | undefined;
  const active = (device: RhiDevice) => collection?.device === device;
  const record = (request: RasterPassRequestInspection, pipeline: RenderPipeline | null) => {
    if (collection?.device !== buildDevice()) return;
    if (collection.requests.length === 128) {
      collection.requests.shift();
      collection.overwritten++;
    }
    const nativeRecipe =
      pipeline === null
        ? undefined
        : collection.device.pipelineLibrary?.inspectRenderPipelineIdentity?.(pipeline);
    const viewTextures = pipeline === null ? undefined : inspectPipelineViewTextures(pipeline);
    collection.requests.push({
      ...request,
      ...(nativeRecipe === undefined ? {} : { nativeRecipe }),
      ...(viewTextures === undefined ? {} : { viewTextures }),
    });
  };
  return {
    active,
    update(requested: boolean | undefined, device: RhiDevice, deviceScope: DeviceScope) {
      if (requested === false) {
        collection?.dispose();
        collection = undefined;
      } else if (requested === true && !active(device)) {
        if (device.pipelineLibrary?.collect === undefined)
          throw RhiError.featureNotEnabled(
            'pipeline library route collection',
            'Use a backend supporting explicit route retention.',
          );
        collection?.dispose();
        const retention = device.pipelineLibrary.collect();
        const child = deviceScope.createChild('pipeline-library-route');
        const scope = {
          device,
          dispose: () => child.dispose(),
          requests: [] as RasterPassRequestInspection[],
          overwritten: 0,
        };
        collection = scope;
        child._adopt('pipeline', retention, (value) => {
          value.dispose();
          if (collection === scope) collection = undefined;
        });
      }
    },
    recordForCurrentDevice() {
      return collection === undefined ? undefined : record;
    },
    inspect(
      fields: RenderInspectionOptions['fields'],
      device: RhiDevice,
      generation: number,
    ): Pick<RenderInspection, 'rasterPassRequests'> {
      if (collection?.device !== device || !fields?.includes('rasterPassRequests')) return {};
      return {
        rasterPassRequests: {
          deviceGeneration: generation,
          overwritten: collection.overwritten,
          requests: collection.requests.slice(),
        },
      };
    },
  };
}

/** Exports the requested pipeline library, or throws when the backend has none. */
export function exportPipelineLibraryForInspection(
  library: RhiDevice['pipelineLibrary'],
  options: RenderInspectionOptions | undefined,
) {
  if (options?.pipelineLibrary !== true) return undefined;
  const exported = library?.export(
    options.pipelineLibraryLimits,
    options.pipelineLibraryRequestedOnly === true ? { requestedOnly: true } : undefined,
  );
  if (exported === undefined)
    throw RhiError.featureNotEnabled(
      'backend pipeline library support',
      'select WebGPU for pipeline recipe collection',
    );
  if (exported.ok === false) throw exported.error;
  return exported;
}

export function projectRendererPipelineLibraryInspection(
  library: RhiDevice['pipelineLibrary'],
  options: RenderInspectionOptions | undefined,
  collecting: () => boolean,
  backgroundPipelineLibraryState: RenderInspection['backgroundPipelineLibraryState'],
  exported: ReturnType<typeof exportPipelineLibraryForInspection>,
) {
  return {
    ...(library === undefined ||
    !inspectionSelects(options?.fields, 'pipelineLibrary', 'pipelineLibraryCollecting')
      ? {}
      : {
          pipelineLibrary: library.inspect(options),
          pipelineLibraryCollecting: collecting(),
        }),
    ...(backgroundPipelineLibraryState === undefined ? {} : { backgroundPipelineLibraryState }),
    ...(exported?.ok === true
      ? {
          pipelineLibraryManifest: exported.value,
          pipelineLibraryPolicy: {
            ...PIPELINE_LIBRARY_LIMITS,
            ...options?.pipelineLibraryLimits,
          },
        }
      : {}),
  };
}
