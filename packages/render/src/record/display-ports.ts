import { standardBloomAdmitted } from '../bloom-admission';
import type { CloudShadowFormat } from '../cloud/lighting/shadow-format';
import type { CloudShadowSpatialLayout } from '../cloud/lighting/shadow-spatial-layout';
import type { CloudTransportFormat } from '../cloud/reconstruction/history';
import {
  BLOOM_QUALITY_HIGH,
  isMultisampleAntialias,
  isTemporalAntialias,
} from '../components/camera';
import { isLensFlarePostProcess } from '../features/lens-flare';
import { isSmaaPostProcess } from '../features/smaa/shaders';
import { forwardOpaqueFogSplit } from '../pipeline/analytic-fog-pass';
import type { PremultipliedForwardOutput } from '../pipeline/standard-forward-output';
import type { StandardClusterTextureExtent } from '../pipeline/standard-lighting/texture';
import {
  matchesStandardLightingDeclaration,
  type StandardLightingDeclaration,
  type StandardTopologyInputValue,
} from '../pipeline/standard-lighting/topology';
import {
  nativeGradeOverlaysLinearImage,
  premultipliedOutlineActive,
  StandardOutputStage,
  standardAutoExposureMode,
  standardOutputStages,
  usesNativeGrade,
} from '../pipeline/standard-output/layout';
import { forwardDirectOutputActive, forwardPrepassDisabled } from '../pipeline/standard-profile';
import { standardAoHzbLevels } from '../pipeline/standard-view-hzb';
import type { FrameObservationDomain } from '../render-contract';
import {
  type RenderPipelineFrame,
  type RenderPipelineTopology,
  resolveOutputDither,
} from '../render-pipeline';
import type { ShadowDepthLayers } from '../shadow-depth-layers';
import {
  type AmbientOcclusionSettings,
  DEFAULT_AMBIENT_OCCLUSION_METHOD,
  ssaoUsesLighting,
} from '../ssao-config';
import { renderTargetMipCount } from '../targets/contracts';
import type { RenderTargetPhysical } from '../targets/physical';
import { usesTsrCompute } from '../tsr/capabilities';
import type { InstalledFrameGraph } from './frame-snapshot';
import type { _InternalRenderPipelineContext, RenderSystemInternals } from './render-context';

export type ForwardOutput = 'standard' | PremultipliedForwardOutput;
export type DisplayOutput = ForwardOutput | 'deferred';
type CameraGeometry = 'direct' | 'selection' | 'occlusion';
type VolumeTopology = NonNullable<RenderPipelineTopology['volumetricFog']>;
type VolumeExtent = NonNullable<VolumeTopology['extent']>;
type PlanarDescriptor = RenderTargetPhysical['descriptor'];

const LINEAR_CAPTURE = ['linear-ldr'] as const;
const DISPLAY_CAPTURE = ['final-display'] as const;
const BOTH_CAPTURES = ['linear-ldr', 'final-display'] as const;

export function admitsOrderedDisplayObservation(
  topology: RenderPipelineTopology,
  output: DisplayOutput,
  observations: readonly FrameObservationDomain[] | undefined,
): boolean {
  if (output === 'standard' && forwardDirectOutputActive(topology.standardProfile)) {
    return !observations?.some((domain) => domain !== 'final-display');
  }
  return !observations?.some(
    (domain) =>
      domain !== 'final-display' &&
      !(
        typeof output === 'string' &&
        (domain === 'linear-hdr' || (domain === 'linear-ldr' && usesNativeGrade(topology)))
      ),
  );
}

export function orderedDisplayLightingMode(
  output: DisplayOutput,
  lighting: StandardTopologyInputValue,
  topology: RenderPipelineTopology,
): 'texture' | 'storage' | 'current' {
  if (output === 'deferred') return 'storage';
  if (lighting.kind === 'clustered' && lighting.transport.kind === 'cpu-texture') return 'texture';
  return topology.volumetricFog?.enabled === true ? 'storage' : 'current';
}

export function matchesDisplayLighting(
  installed: InstalledFrameGraph,
  lighting: StandardTopologyInputValue,
  fixed: boolean,
  shadowDepthLayers: ShadowDepthLayers,
): boolean {
  const { standardLighting, displayShadowDepthLayers } = installed;
  if (displayShadowDepthLayers !== undefined && displayShadowDepthLayers !== shadowDepthLayers)
    return false;
  return fixed
    ? standardLighting !== 'current' &&
        matchesStandardLightingDeclaration(standardLighting, lighting)
    : standardLighting === 'current';
}

export function allowsPackedDisplayColor(
  internals: RenderSystemInternals,
  outputColorSpace: RenderSystemInternals['outputColorSpace'],
  observeLinear: boolean,
  observations: readonly FrameObservationDomain[] | undefined,
  requiresWideSceneColor: boolean | undefined,
  installed?: InstalledFrameGraph | undefined,
): boolean {
  return (
    internals.device.caps.rg11b10ufloatRenderable &&
    outputColorSpace?.alphaMode === 'opaque' &&
    outputColorSpace.report.effective === 'srgb' &&
    !observeLinear &&
    !observations?.includes('linear-hdr') &&
    !internals.linearObservationDemanded &&
    !internals.hasFramebufferSnapshotTarget &&
    !requiresWideSceneColor &&
    !installedDisplayUsesWideColor(installed)
  );
}

/** Preserve wide color for feature graphs or transmission views without making TAA/SSR sticky. */
export function installedDisplayUsesWideColor(installed: InstalledFrameGraph | undefined): boolean {
  if (installed === undefined) return false;
  if (installed.displayPorts === undefined) {
    return installed.targets.getColorTargetDescriptor('scene-color')?.format === 'rgba16float';
  }
  return installed.displayPorts.color === 'rgba16float' && installed.displayPorts.hasTransmission;
}

/** An opaque display may discard scene alpha until a pass needs it or an RGBA history. */
export function displaySceneColorFormat(
  topology: RenderPipelineTopology,
  output: DisplayOutput,
  opaqueRgb: boolean,
): PremultipliedForwardOutput['format'] {
  if (typeof output !== 'string') return output.format;
  if (output === 'standard' && forwardDirectOutputActive(topology.standardProfile)) {
    return topology.surface.storageFormat;
  }
  return output === 'standard' &&
    opaqueRgb &&
    !topology.water &&
    !topology.singleLayerMedium &&
    !topology.transmissionDemand?.activeCount &&
    !isTemporalAntialias(topology.camera.antialias) &&
    !topology.temporal?.motionBlur
    ? 'rg11b10ufloat'
    : 'rgba16float';
}

export function currentOutputDither(frame: RenderPipelineFrame): boolean {
  return resolveOutputDither(
    (frame as _InternalRenderPipelineContext).frameState.installedPipelineConfig,
  );
}

export function displayCoverageExtent({ camera, extent }: RenderPipelineTopology) {
  // UE 5.8.1 TSR relies on input-domain depth-edge-gated tsr-dilate as the single authority for
  // velocity/depth dilation; an extra full-res coverage raster + unconditional box dilation
  // smears foreground silhouettes into disoccluded backgrounds and duplicates opaque geometry work.
  return camera.dynamicResolution === undefined || camera.antialias === 'tsr' ? undefined : extent;
}

function tsrMaximumScale({ camera }: RenderPipelineTopology): number | undefined {
  return camera.antialias === 'tsr' ? camera.dynamicResolution?.maxScale : undefined;
}

function temporalCode({ camera, lane }: RenderPipelineTopology): number {
  if (camera.antialias === 'tsr') return usesTsrCompute(lane) ? 3 : 2;
  return isTemporalAntialias(camera.antialias) ? 1 : 0;
}

function exposureCode(topology: RenderPipelineTopology, stages: number): number {
  if ((stages & StandardOutputStage.autoExposure) === 0) return 0;
  return standardAutoExposureMode(topology.lane) === 'compute' ? 2 : 1;
}

function standardStageBits(
  topology: RenderPipelineTopology,
  observeLinear: boolean,
  stages: number,
): number {
  const { camera } = topology;
  const native = usesNativeGrade(topology);
  const hdr =
    camera.tonemap !== 'none' ||
    (stages & (StandardOutputStage.temporal | StandardOutputStage.bloom)) !== 0;
  let phys = stages;
  if (!hdr) phys &= ~(StandardOutputStage.lensFlare | StandardOutputStage.lightShafts);
  if (native)
    phys &= ~(
      StandardOutputStage.whiteBalance |
      StandardOutputStage.chromaticAberration |
      StandardOutputStage.lensEffects
    );
  const dofActive =
    (stages & StandardOutputStage.depthOfField) !== 0 &&
    camera.depthOfField?.blurSide !== undefined;
  const exp = exposureCode(topology, stages);
  const temporal = temporalCode(topology);
  const motionBlur = topology.temporal?.motionBlur === true;
  const lateVel =
    (temporal !== 0 || motionBlur) &&
    topology.opaque.lane === 'forward' &&
    topology.materialSceneDepth === true;
  return (
    phys * 1024 +
    (Number(hdr) |
      (Number(native) << 1) |
      (Number(native && nativeGradeOverlaysLinearImage(camera, observeLinear)) << 2) |
      (Number(dofActive && topology.lane.storageTexture === true) << 3) |
      (Number(exp !== 0 && topology.output?.autoExposureHalfRes === true) << 4) |
      (Number(motionBlur) << 5) |
      (Number(camera.dynamicResolution !== undefined) << 6) |
      (Number(lateVel) << 7) |
      (exp << 8)) +
    temporal * 0x10000000
  );
}

/** Only these stages change the attachment or shader selected by ordinary Standard output. */
class StandardDisplayStages {
  readonly nativeGrade: boolean;
  readonly motionBlur: boolean;
  private readonly bits: number;
  private readonly contract: NonNullable<RenderPipelineTopology['config']>['outputContract'];
  private readonly dofSide:
    | NonNullable<RenderPipelineTopology['camera']['depthOfField']>['blurSide']
    | undefined;
  private readonly lutSize: number | undefined;
  private readonly tsrMaximumScale: number | undefined;

  constructor(topology: RenderPipelineTopology, observeLinear: boolean, stages: number) {
    this.nativeGrade = usesNativeGrade(topology);
    this.motionBlur = topology.temporal?.motionBlur === true;
    this.bits = standardStageBits(topology, observeLinear, stages);
    this.contract = topology.config?.outputContract;
    this.dofSide =
      (stages & StandardOutputStage.depthOfField) === 0
        ? undefined
        : topology.camera.depthOfField?.blurSide;
    this.lutSize =
      (stages & StandardOutputStage.colorLut) === 0 ? undefined : topology.output?.lutSize;
    this.tsrMaximumScale = tsrMaximumScale(topology);
  }

  accepts(topology: RenderPipelineTopology, observeLinear: boolean, stages: number): boolean {
    return (
      this.bits === standardStageBits(topology, observeLinear, stages) &&
      this.contract === topology.config?.outputContract &&
      this.dofSide ===
        ((stages & StandardOutputStage.depthOfField) === 0
          ? undefined
          : topology.camera.depthOfField?.blurSide) &&
      this.lutSize ===
        ((stages & StandardOutputStage.colorLut) === 0 ? undefined : topology.output?.lutSize) &&
      this.tsrMaximumScale === tsrMaximumScale(topology)
    );
  }
}

function bloomLevels(camera: RenderPipelineTopology['camera']): number {
  return standardBloomAdmitted(camera) ? (camera.bloomQuality ?? BLOOM_QUALITY_HIGH) : 0;
}

/** Zero represents no GTAO; remaining values encode its depth pyramid and pass choices. */
function gtaoAttachments(topology: RenderPipelineTopology): number {
  const ao = topology.config?.ambientOcclusion;
  if (ao?.method !== 'gtao' || !ssaoUsesLighting(ao)) return 0;
  return (
    standardAoHzbLevels(topology) * 16 +
    Number(ao.gtao?.useNormals === true) * 8 +
    Number(ao.gtao?.downsample === true) * 4 +
    Number(ao.gtao?.spatialFilter !== false) * 2 +
    Number(ao.gtao?.temporalFilter !== false)
  );
}

function deferredFlags(topology: RenderPipelineTopology): number {
  const atm = topology.perPixelAtmosphereTransmittance;
  return (
    gtaoAttachments(topology) * 512 +
    (Number(topology.extendedLightingContext === true) |
      (Number(topology.standardProfile?.deferredDirectionalShadowReceiver === 'projected') << 1) |
      (Number(topology.deferredPcfLighting === true) << 2) |
      (Number(topology.deferredLightProbes === true) << 3) |
      (Number(topology.deferredCapsuleShadows === true) << 4) |
      (Number(topology.reflectionFallback?.localProbes === true) << 5) |
      ((atm === undefined ? 0 : atm ? 2 : 1) << 6))
  );
}

function sameVolumeExtent(a: VolumeExtent | undefined, b: VolumeExtent | undefined): boolean {
  return (
    a === b ||
    (a !== undefined &&
      b !== undefined &&
      a.width === b.width &&
      a.height === b.height &&
      a.depth === b.depth)
  );
}

function sameVolumeAttachments(
  bound: VolumeTopology | undefined,
  live: VolumeTopology | undefined,
): boolean {
  if (live?.enabled !== true) return bound === undefined;
  if (
    bound === undefined ||
    bound.format !== live.format ||
    (bound.projector !== undefined) !== (live.projector !== undefined) ||
    !sameVolumeExtent(bound.extent, live.extent) ||
    !sameVolumeExtent(bound.froxelExtent, live.froxelExtent) ||
    !sameVolumeExtent(bound.resolvedExtent, live.resolvedExtent)
  )
    return false;
  const before = bound.additional;
  const after = live.additional;
  if ((before?.length ?? 0) !== (after?.length ?? 0)) return false;
  if (before === undefined) return true;
  for (let i = 0; i < before.length; i++) {
    const a = before[i];
    const b = after?.[i];
    if (a?.format !== b?.format || !sameVolumeExtent(a?.extent, b?.extent)) return false;
  }
  return true;
}

function displayAtmosphereCode(topology: RenderPipelineTopology): number {
  if (topology.atmosphere !== true) return 0;
  if (topology.atmosphereBackgroundOnly === true) return 1;
  return topology.standardProfile?.atmosphere?.aerialPerspectiveQuality === 'fast' ? 2 : 3;
}

function displayUsesPerPixelSolar(topology: RenderPipelineTopology): boolean {
  return (
    topology.atmosphere === true &&
    topology.atmosphereBackgroundOnly !== true &&
    topology.perPixelAtmosphereTransmittance !== false
  );
}

function observedTarget(output: DisplayOutput, observe: boolean) {
  return observe ? (typeof output === 'string' ? 'final-display' : output.targetName) : undefined;
}

function projectedShadow(topology: RenderPipelineTopology) {
  const receiver = topology.forwardDirectionalShadow;
  return receiver?.mode === 'screen' ? receiver : undefined;
}

/** Only an admitted punctual projector imports the reflected native light-row buffer. */
export function shadowProjectionLightBytes(
  topology: RenderPipelineTopology,
  lights: StandardTopologyInputValue,
): number {
  return projectedShadow(topology)?.punctual !== undefined && lights.kind === 'clustered'
    ? lights.prepared.layout.lightDataSlotCount * lights.transport.lightDataSlotBytes
    : 0;
}

function sameShadowAttachments(
  first: ReturnType<typeof projectedShadow>,
  current: ReturnType<typeof projectedShadow>,
): boolean {
  if (first === undefined || current === undefined) return first === current;
  return (
    first.format === current.format &&
    first.width === current.width &&
    first.height === current.height &&
    first.directional === current.directional &&
    first.punctual?.point === current.punctual?.point &&
    first.punctual?.spot === current.punctual?.spot &&
    first.ambientOcclusion === current.ambientOcclusion
  );
}

/** Physical inputs of the validated built-in cloud producer. */
export interface CloudDisplayPorts {
  readonly format: CloudTransportFormat;
  readonly depthFormat: CloudTransportFormat;
  readonly shadowFormat: CloudShadowFormat;
  readonly shadowLayout: CloudShadowSpatialLayout | undefined;
  readonly planRevision: number;
  readonly preparedResourceKey: string | undefined;
}

/** Frame producers retain their GPU resources while each camera binds their exports. */
export interface WaterDisplayPorts {
  readonly viewIdentity: string;
  readonly immersion: 'underwater' | 'surface' | 'unavailable';
  readonly planRevision: number;
  readonly preparedResourceKey: string | undefined;
  readonly sharedTextures: string | undefined;
  readonly fluid: import('../water/fluid-graph').WaterFluidMaterialTopology | undefined;
}

export function cloudDisplayPorts(
  format: CloudTransportFormat | undefined,
  shadowLayout: CloudShadowSpatialLayout | undefined,
  planRevision: number,
  preparedResourceKey: string | undefined,
  depthFormat: CloudTransportFormat,
  shadowFormat: CloudShadowFormat,
): CloudDisplayPorts | undefined {
  return format === undefined
    ? undefined
    : { format, depthFormat, shadowFormat, shadowLayout, planRevision, preparedResourceKey };
}

export function matchesCloudDisplayPorts(
  ports: DisplayPorts,
  format: CloudTransportFormat | undefined,
  shadowLayout: CloudShadowSpatialLayout | undefined,
  planRevision: number,
  preparedResourceKey: string | undefined,
  depthFormat: CloudTransportFormat,
  shadowFormat: CloudShadowFormat,
): boolean {
  const cloud = ports.cloud;
  if (format === undefined) return cloud === undefined;
  if (
    cloud === undefined ||
    cloud.format !== format ||
    cloud.depthFormat !== depthFormat ||
    cloud.shadowFormat !== shadowFormat ||
    cloud.planRevision !== planRevision ||
    cloud.preparedResourceKey !== preparedResourceKey
  )
    return false;
  const prev = cloud.shadowLayout;
  if (prev === undefined || shadowLayout === undefined) return prev === shadowLayout;
  return (
    prev.rawResolution === shadowLayout.rawResolution &&
    prev.filteredResolution === shadowLayout.filteredResolution &&
    prev.traceTarget === shadowLayout.traceTarget &&
    prev.passes.length === shadowLayout.passes.length &&
    prev.passes.every((pass, i) => pass.resolution === shadowLayout.passes[i]?.resolution)
  );
}

function orderedReflectionMode(topology: RenderPipelineTopology) {
  if (topology.inlineSsr === true) return 'forward-inline';
  if (topology.ssr?.status === 'admitted')
    return topology.opaque.lane === 'deferred' ? 'deferred-spatial' : 'forward-spatial';
  return topology.reflectionFallback?.enabled === true ? 'fallback' : 'off';
}

function spatialSsrBudget(topology: RenderPipelineTopology) {
  return topology.ssr?.status === 'admitted' && topology.inlineSsr !== true
    ? topology.standardProfile?.quality?.ssr
    : undefined;
}

function matchingSsrBudget(
  a: import('../quality').RenderQualityBudgets['ssr'] | undefined,
  b: import('../quality').RenderQualityBudgets['ssr'] | undefined,
): boolean {
  return (
    a?.resolutionScale === b?.resolutionScale &&
    a?.hizIterations === b?.hizIterations &&
    a?.linearIterations === b?.linearIterations &&
    a?.refineSteps === b?.refineSteps
  );
}

/** Only the light features that change the Forward screen-data format or passes. */
function forwardScreenLighting(topology: RenderPipelineTopology): number {
  if (topology.opaque.lane !== 'forward') return 0;
  return (
    Number(topology.forwardContactShadows === true) +
    2 * Number(topology.forwardCapsuleShadows === true) +
    4 * Number((topology.projectedDecals?.length ?? 0) !== 0)
  );
}

function sameDecalLayout(
  bound: RenderPipelineTopology['projectedDecals'],
  current: RenderPipelineTopology['projectedDecals'],
): boolean {
  if (bound === current) return true;
  if (bound === undefined || current === undefined || bound.length !== current.length) return false;
  for (let i = 0; i < bound.length; i++) {
    const a = bound[i];
    const b = current[i];
    if (a === undefined || b === undefined || a.length !== b.length) return false;
    for (let s = 0; s < a.length; s++) {
      const bt = a[s];
      const ct = b[s];
      if (bt === ct) continue;
      if (
        bt === undefined ||
        ct === undefined ||
        bt.format !== ct.format ||
        bt.mipLevelCount !== ct.mipLevelCount ||
        bt.usage !== ct.usage ||
        bt.size.width !== ct.size.width ||
        bt.size.height !== ct.size.height
      )
        return false;
    }
  }
  return true;
}

function mediumLayout(topology: RenderPipelineTopology): number {
  if (topology.singleLayerMedium !== true) return 0;
  const demand = topology.transmissionDemand;
  return (
    1 +
    2 * Number((demand?.activeCount ?? 0) !== 0) +
    4 * Number(demand?.needsRoughMips === true) +
    8 * Number(topology.transparency?.residual === true)
  );
}

function matchesPlanarDescriptor(
  a: PlanarDescriptor | undefined,
  b: PlanarDescriptor | undefined,
): boolean {
  return (
    a === b ||
    (a !== undefined &&
      b !== undefined &&
      a.width === b.width &&
      a.height === b.height &&
      a.format === b.format &&
      renderTargetMipCount(a) === renderTargetMipCount(b))
  );
}

function displaySampleCount(topology: RenderPipelineTopology): 1 | 4 {
  return isMultisampleAntialias(topology.camera.antialias) && topology.lane.multisample ? 4 : 1;
}

function displayCoreBits(topology: RenderPipelineTopology, lane: 'forward' | 'deferred'): number {
  const samples = displaySampleCount(topology);
  const residual = samples === 4 ? topology.transparency?.residual : undefined;
  const levels = bloomLevels(topology.camera);
  return (
    Number(!forwardPrepassDisabled(topology.standardProfile)) |
    (forwardScreenLighting(topology) << 1) |
    (mediumLayout(topology) << 4) |
    (displayAtmosphereCode(topology) << 8) |
    (Number(displayUsesPerPixelSolar(topology)) << 10) |
    (Number(forwardOpaqueFogSplit(topology)) << 11) |
    (Number(lane === 'deferred' && topology.analyticFog === true) << 12) |
    (Number(
      topology.volumetricFog?.enabled === true &&
        topology.standardProfile?.volumetricFog?.quality === 'low',
    ) <<
      13) |
    (Number(topology.lane.compute) << 14) |
    (Number(topology.shadow.directional !== 'disabled') << 15) |
    (Number(samples === 4) << 16) |
    ((residual === undefined ? 0 : residual ? 2 : 1) << 17) |
    (Number(levels !== 0 && topology.camera.bloomPrefilter === true) << 19)
  );
}

function isStandardDirectOutput(topology: RenderPipelineTopology, output: DisplayOutput): boolean {
  return output === 'standard' && forwardDirectOutputActive(topology.standardProfile);
}

function hasActiveTransmission(topology: RenderPipelineTopology): boolean {
  return (topology.transmissionDemand?.activeCount ?? 0) > 0;
}

/** Attachments and resource reads owned by the installed display passes. */
export class DisplayPorts {
  readonly directOutput: boolean;
  readonly hasTransmission: boolean;
  readonly medium: number;
  readonly lane: 'forward' | 'deferred';
  readonly reflection: ReturnType<typeof orderedReflectionMode>;
  readonly volume: VolumeTopology | undefined;
  readonly perPixelSolar: boolean;
  readonly width: number;
  readonly samples: 1 | 4;
  readonly bloomLevels: number;
  readonly directional: boolean;
  readonly spotMapSize: number;
  readonly standardPost: StandardDisplayStages | undefined;

  private readonly coreBits: number;
  private readonly forwardShadow: ReturnType<typeof projectedShadow>;
  private readonly decals: RenderPipelineTopology['projectedDecals'];
  private readonly aoMethod: AmbientOcclusionSettings['method'];
  private readonly aoQuality: AmbientOcclusionSettings['quality'];
  private readonly aoMaxQuality: number | undefined;
  private readonly aoLevels: AmbientOcclusionSettings['levels'];
  private readonly ssrBudget: ReturnType<typeof spatialSsrBudget>;
  private readonly deferredBits: number;
  private readonly deferredGbuffer: RenderPipelineTopology['compactGbuffer'];
  private readonly deferredReceiver: RenderPipelineTopology['compactReceiver'];
  private readonly deferredSubsurface:
    | NonNullable<RenderPipelineTopology['subsurface']>['quality']
    | undefined;
  private readonly height: number;
  private readonly internalWidth: number;
  private readonly internalHeight: number;
  private readonly storage: string;
  private readonly view: string;
  private readonly surfaceKind: string | undefined;
  private readonly pointFaceSize: number;
  private readonly premultipliedOutline: boolean;
  private readonly observedTarget: string | undefined;

  constructor(
    topology: RenderPipelineTopology,
    output: DisplayOutput,
    readonly color: PremultipliedForwardOutput['format'],
    readonly weighted: boolean,
    readonly geometry: CameraGeometry,
    readonly cullShadowReceivers: boolean,
    observeDisplay: boolean,
    readonly observeLinear: boolean,
    readonly textureLighting: boolean,
    readonly clusterTextureExtent: StandardClusterTextureExtent | undefined,
    readonly shadowLightBytes: number,
    readonly lighting: StandardLightingDeclaration | undefined,
    postStages: number,
    readonly cloud?: CloudDisplayPorts,
    readonly planar?: PlanarDescriptor,
    readonly water?: WaterDisplayPorts,
  ) {
    this.lane = output === 'deferred' ? 'deferred' : 'forward';
    this.coreBits = displayCoreBits(topology, this.lane);
    this.directOutput = isStandardDirectOutput(topology, output);
    this.hasTransmission = hasActiveTransmission(topology);
    this.medium = mediumLayout(topology);
    this.forwardShadow = projectedShadow(topology);
    this.decals = topology.projectedDecals;
    const { surface, extent, shadow } = topology;
    const ao = topology.config?.ambientOcclusion ?? topology.standardProfile?.ambientOcclusion;
    const active = ssaoUsesLighting(ao) ? ao : undefined;
    this.aoMethod =
      active === undefined ? undefined : (active.method ?? DEFAULT_AMBIENT_OCCLUSION_METHOD);
    const ssao = output === 'deferred' && this.aoMethod === 'gtao' ? undefined : active;
    this.aoQuality = ssao?.quality;
    this.aoMaxQuality = ssao?.maxQuality;
    this.aoLevels = ssao?.levels;
    this.reflection = orderedReflectionMode(topology);
    this.ssrBudget = spatialSsrBudget(topology);
    this.perPixelSolar = displayUsesPerPixelSolar(topology);
    this.volume = topology.volumetricFog?.enabled === true ? topology.volumetricFog : undefined;
    this.deferredBits = output === 'deferred' ? deferredFlags(topology) : -1;
    this.deferredGbuffer = output === 'deferred' ? topology.compactGbuffer : undefined;
    this.deferredReceiver = output === 'deferred' ? topology.compactReceiver : undefined;
    this.deferredSubsurface = output === 'deferred' ? topology.subsurface?.quality : undefined;
    this.directional = shadow.directional !== 'disabled';
    this.spotMapSize = shadow.spotCount > 0 ? shadow.spotMapSize : 0;
    this.pointFaceSize = shadow.pointCount > 0 ? shadow.pointFaceSize : 0;
    this.samples = displaySampleCount(topology);
    this.bloomLevels = bloomLevels(topology.camera);
    this.standardPost =
      typeof output === 'string' && !this.directOutput
        ? new StandardDisplayStages(topology, observeLinear, postStages)
        : undefined;
    this.premultipliedOutline =
      typeof output !== 'string' && (postStages & StandardOutputStage.outline) !== 0;
    this.observedTarget = observedTarget(output, observeDisplay);
    this.width = surface.width;
    this.height = surface.height;
    this.internalWidth = extent?.internalWidth ?? surface.width;
    this.internalHeight = extent?.internalHeight ?? surface.height;
    this.storage = surface.storageFormat;
    this.view = surface.viewFormat;
    this.surfaceKind = surface.profile?.kind;
  }

  get captureDomains(): readonly FrameObservationDomain[] | undefined {
    if (this.observeLinear)
      return this.observedTarget === undefined ? LINEAR_CAPTURE : BOTH_CAPTURES;
    return this.observedTarget === undefined ? undefined : DISPLAY_CAPTURE;
  }

  accepts(
    topology: RenderPipelineTopology,
    output: DisplayOutput,
    color: PremultipliedForwardOutput['format'],
    weighted: boolean,
    geometry: CameraGeometry,
    cullShadowReceivers: boolean,
    observeDisplay: boolean,
    observeLinear: boolean,
    textureLighting: boolean,
    shadowLightBytes: number,
    postStages: number,
    planar?: PlanarDescriptor,
  ): boolean {
    const lane = output === 'deferred' ? 'deferred' : 'forward';
    return (
      this.lane === lane &&
      this.coreBits === displayCoreBits(topology, lane) &&
      this.color === color &&
      this.weighted === weighted &&
      this.geometry === geometry &&
      this.cullShadowReceivers === cullShadowReceivers &&
      this.observeLinear === observeLinear &&
      this.textureLighting === textureLighting &&
      this.observedTarget === observedTarget(output, observeDisplay) &&
      this.reflection === orderedReflectionMode(topology) &&
      matchingSsrBudget(this.ssrBudget, spatialSsrBudget(topology)) &&
      matchesPlanarDescriptor(this.planar, planar) &&
      sameDecalLayout(this.decals, topology.projectedDecals) &&
      sameVolumeAttachments(this.volume, topology.volumetricFog) &&
      this.acceptsSurfaceAndShadows(topology, shadowLightBytes) &&
      this.acceptsAoAndOutput(topology, output, observeLinear, postStages)
    );
  }

  private acceptsSurfaceAndShadows(topology: RenderPipelineTopology, lightBytes: number): boolean {
    const { surface, extent, shadow } = topology;
    return (
      this.width === surface.width &&
      this.height === surface.height &&
      this.internalWidth === (extent?.internalWidth ?? surface.width) &&
      this.internalHeight === (extent?.internalHeight ?? surface.height) &&
      this.storage === surface.storageFormat &&
      this.view === surface.viewFormat &&
      this.surfaceKind === surface.profile?.kind &&
      this.shadowLightBytes === lightBytes &&
      sameShadowAttachments(this.forwardShadow, projectedShadow(topology)) &&
      this.spotMapSize === (shadow.spotCount > 0 ? shadow.spotMapSize : 0) &&
      this.pointFaceSize === (shadow.pointCount > 0 ? shadow.pointFaceSize : 0)
    );
  }

  private acceptsAoAndOutput(
    topology: RenderPipelineTopology,
    output: DisplayOutput,
    observeLinear: boolean,
    postStages: number,
  ): boolean {
    const ao = topology.config?.ambientOcclusion ?? topology.standardProfile?.ambientOcclusion;
    const active = ssaoUsesLighting(ao) ? ao : undefined;
    const ssao = this.lane === 'deferred' && active?.method === 'gtao' ? undefined : active;
    if (
      this.aoMethod !==
        (active === undefined ? undefined : (active.method ?? DEFAULT_AMBIENT_OCCLUSION_METHOD)) ||
      this.aoQuality !== ssao?.quality ||
      this.aoMaxQuality !== ssao?.maxQuality ||
      this.aoLevels !== ssao?.levels ||
      this.bloomLevels !== bloomLevels(topology.camera)
    )
      return false;
    if (
      output === 'deferred' &&
      (this.deferredBits !== deferredFlags(topology) ||
        this.deferredGbuffer !== topology.compactGbuffer ||
        this.deferredReceiver !== topology.compactReceiver ||
        this.deferredSubsurface !== topology.subsurface?.quality)
    )
      return false;
    return this.acceptsOutputStage(topology, output, observeLinear, postStages);
  }

  private acceptsOutputStage(
    topology: RenderPipelineTopology,
    output: DisplayOutput,
    observeLinear: boolean,
    postStages: number,
  ): boolean {
    const directOutput = isStandardDirectOutput(topology, output);
    if (this.directOutput !== directOutput) return false;
    if (directOutput) return this.standardPost === undefined;
    return typeof output === 'string'
      ? this.standardPost?.accepts(topology, observeLinear, postStages) === true
      : this.standardPost === undefined &&
          this.premultipliedOutline === ((postStages & StandardOutputStage.outline) !== 0);
  }
}

function admitsOrderedPost(
  topology: RenderPipelineTopology,
  output: DisplayOutput,
  rgba16floatRenderable: boolean,
  stages: number,
): boolean {
  const { camera } = topology;
  const effects = topology.config?.postEffects;
  if (typeof output !== 'string')
    return !effects?.length && !topology.output?.autoExposure && !topology.output?.colorLut;
  return (
    !camera.editorOutline &&
    ((stages & StandardOutputStage.depthOfField) === 0 ||
      !topology.transmissionDemand?.activeCount) &&
    ((!camera.chromaticAberration && !camera.lensEffects) ||
      (rgba16floatRenderable && usesNativeGrade(topology))) &&
    typeof camera.outline !== 'object' &&
    !topology.preTemporalEffects?.length &&
    !topology.hdrOutputEffects?.length &&
    !effects?.some((effect) => !isSmaaPostProcess(effect) && !isLensFlarePostProcess(effect))
  );
}

function admitsOrderedScene(topology: RenderPipelineTopology, output: DisplayOutput): boolean {
  const mode = orderedReflectionMode(topology);
  const reflectionsOk =
    mode === 'off' ||
    (output === 'deferred'
      ? mode === 'deferred-spatial' || mode === 'fallback'
      : output === 'standard' &&
        (mode === 'forward-inline' || mode === 'forward-spatial' || mode === 'fallback'));
  return (
    (typeof output === 'string' || forwardScreenLighting(topology) === 0) &&
    !topology.sceneDataBindings?.length &&
    reflectionsOk &&
    (output === 'deferred' ||
      (!topology.deferredLightProbes && !topology.subsurface && !topology.compactGbuffer)) &&
    (typeof output === 'string' || (!topology.water && !topology.singleLayerMedium))
  );
}

function admitsDisplaySamplingAndTemporal(
  topology: RenderPipelineTopology,
  output: DisplayOutput,
): boolean {
  const noMediumConflict =
    !topology.transmissionDemand?.activeCount || topology.singleLayerMedium === true;
  const samplesOk =
    displaySampleCount(topology) === 1 ||
    (output !== 'deferred' && !topology.materialSceneDepth && noMediumConflict);
  const temporalOk =
    (!isTemporalAntialias(topology.camera.antialias) &&
      !topology.temporal?.motionBlur &&
      topology.camera.dynamicResolution === undefined) ||
    (typeof output === 'string' && noMediumConflict);
  return samplesOk && temporalOk;
}

function admitsOrderedLaneAndShadows(
  topology: RenderPipelineTopology,
  output: DisplayOutput,
): boolean {
  const { camera, shadow } = topology;
  const laneOk =
    output === 'deferred'
      ? topology.opaque.lane === 'deferred' &&
        !isMultisampleAntialias(camera.antialias) &&
        !topology.standardProfile?.visibleSurface &&
        topology.standardProfile?.diffuseGi === undefined
      : output !== 'standard' ||
        (topology.opaque.lane === 'forward' && topology.standardProfile?.renderPath !== 'deferred');
  return (
    laneOk &&
    (shadow.directional === 'disabled' ||
      (shadow.directional.staticLayer === false && !shadow.directional.terrainReceivers?.length)) &&
    !shadow.pointStaticMask &&
    !shadow.spotStaticMask
  );
}

/** The output owns tone mapping and display encoding. Other physical products
 * keep their declared inputs and outputs with the Standard stage that issues them. */
export function admitOrderedDisplay(
  topology: RenderPipelineTopology,
  output: DisplayOutput | undefined,
  rgba16floatRenderable: boolean,
): number | undefined {
  if (output === undefined) return undefined;
  const { camera, surface } = topology;
  const directOutput = output === 'standard' && forwardDirectOutputActive(topology.standardProfile);
  const postStages = directOutput
    ? 0
    : typeof output === 'string'
      ? standardOutputStages(topology)
      : premultipliedOutlineActive(camera)
        ? StandardOutputStage.outline
        : 0;
  const admitted =
    (surface.storageFormat === 'rgba8unorm' || surface.storageFormat === 'bgra8unorm') &&
    admitsOrderedLaneAndShadows(topology, output) &&
    !topology.clearOnly &&
    admitsDisplaySamplingAndTemporal(topology, output) &&
    admitsOrderedPost(topology, output, rgba16floatRenderable, postStages) &&
    admitsOrderedScene(topology, output) &&
    !camera.editorAssistance;
  return admitted ? postStages : undefined;
}
