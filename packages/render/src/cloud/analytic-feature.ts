import { err, ok } from '@forgeax/engine-types';
import { CloudLayerCapabilityMissingError, CloudLayerResourceFailureError } from '../errors/cloud';
import type {
  RenderFeaturePlanContext,
  RenderFeatureResourceDeclaration,
  RenderFeatureWork,
} from '../features/plan';
import type { RenderFeature } from '../features/types';
import { SkyPass } from '../record/gpu-pass-timing/sky-pass-names';
import { CLOUD_LAYER_FEATURE_IDENTITY, CLOUD_REFERENCE_TEXTURE_ROLES } from './contracts';
import type {
  ExtractedAnalyticCloudLayer,
  ExtractedCookedCloudLayer,
  ExtractedProgramCloudLayer,
  ExtractedSampledCloudLayer,
} from './extract';
import { CLOUD_ATMOSPHERE_TARGETS } from './lighting/environment';
import { type CloudShadowFormat, isCloudShadowFormat } from './lighting/shadow-format';
import {
  CLOUD_SHADOW_FINAL_TARGET,
  type CloudShadowSpatialPass,
  cloudShadowSpatialLayout,
} from './lighting/shadow-spatial-layout';
import { CLOUD_SAMPLED_MAX_STEPS, cookedCloudViewSampleBudget } from './tracing/policy';

export const ANALYTIC_CLOUD_PASS = SkyPass.cloudAnalyticTrace;
export const SAMPLED_CLOUD_PASS = SkyPass.cloudSampledTrace;
export const ANALYTIC_CLOUD_LT = 'cloud-analytic-radiance-transmittance';
export const ANALYTIC_CLOUD_DEPTH = 'cloud-analytic-depth-meters';
const SHADER_ID = 'forgeax::cloud-analytic-view';

function encode(layer: ExtractedAnalyticCloudLayer): Uint8Array {
  return new Uint8Array(
    new Float32Array([
      layer.bottomMeters,
      layer.thicknessMeters,
      layer.entryLimitMeters,
      layer.traceLimitMeters,
      ...layer.sample.albedo,
      layer.sample.extinctionPerMeter,
      ...layer.sample.emissivePerMeter,
      layer.sample.materialAO,
      0,
      0,
      0,
      0,
    ]).buffer,
  );
}

function encodeSampledShadowMap(map: ExtractedSampledCloudLayer['shadowMap']): number[] {
  return [
    ...(map?.origin ?? [0, 0, 0]),
    map?.extentMeters ?? 1,
    ...(map?.right ?? [1, 0, 0]),
    map?.depthMeters ?? 1,
    ...(map?.up ?? [0, 0, 1]),
    map?.biasMeters ?? 0,
    ...(map?.directionToLight ?? [0, 1, 0]),
    map?.strength ?? 1,
    map?.mode ?? 0,
    Number(map?.cast ?? false),
    map?.traceSamples ?? map?.mapSamples ?? 64,
    map?.surfaceStrength ?? 1,
  ];
}

function encodeCloudLightingTail(
  lighting: ExtractedSampledCloudLayer['lighting'],
  lightEnv: ExtractedSampledCloudLayer['lightEnvironment'],
): number[] {
  return [
    ...(lightEnv?.skyLuminance ?? [0, 0, 0]),
    Number(lightEnv?.atmosphereAvailable ?? false),
    lighting?.atmosphereTransmittanceMode ?? 0,
    Number(lighting?.enableDistantSkyLightSampling ?? true),
    0,
    0,
    ...(lightEnv?.groundSolarTransmittance ?? [1, 1, 1]),
    0,
  ];
}

function encodeCloudLightingCore(lighting: ExtractedSampledCloudLayer['lighting']): number[] {
  return [
    ...(lighting?.phase ?? [0.15, -0.2, 0]),
    0,
    ...(lighting?.multipleScattering ?? [0.5, 0.5, 0.5, 2]),
    ...(lighting?.shadow ?? [1, 10, 15000]),
    0,
  ];
}

export function encodeSampled(layer: ExtractedSampledCloudLayer): Uint8Array {
  return new Uint8Array(
    new Float32Array([
      layer.bottomMeters,
      layer.thicknessMeters,
      layer.entryLimitMeters,
      layer.traceLimitMeters,
      layer.layoutScaleMeters,
      layer.coverageBias,
      layer.extinctionPerMeter,
      Number(layer.skipEmpty),
      ...layer.albedo,
      ...layer.weights.slice(0, 4),
      ...layer.windOffsetMeters,
      layer.weights[4],
      ...layer.diagnostic,
      0,
      cookedCloudViewSampleBudget(layer.viewSampleCountScale),
      CLOUD_SAMPLED_MAX_STEPS,
      layer.stopTransmittance,
      0,
      ...encodeCloudLightingCore(layer.lighting),
      0,
      0,
      1,
      1,
      ...encodeSampledShadowMap(layer.shadowMap),
      ...encodeCloudLightingTail(layer.lighting, layer.lightEnvironment),
    ]).buffer,
  );
}

type CookedCloudViews = Readonly<Record<string, ExtractedCookedCloudLayer>>;

export function encodeProgram(layer: ExtractedProgramCloudLayer): Uint8Array {
  const map = layer.shadowMap;
  const material = layer.materialParameters;
  const data = new Float32Array(60 + material.length);
  data.set([
    layer.bottomMeters,
    layer.thicknessMeters,
    layer.entryLimitMeters,
    layer.traceLimitMeters,
    ...layer.windOffsetMeters,
    0,
    cookedCloudViewSampleBudget(layer.viewSampleCountScale),
    768,
    layer.stopTransmittance,
    layer.extinctionOverridePerMeter ?? -1,
    ...encodeCloudLightingCore(layer.lighting),
  ]);
  if (map) {
    data.set(
      [
        ...map.origin,
        map.extentMeters,
        ...map.right.map((value) => value * map.extentMeters * 0.5),
        0,
        ...map.up.map((value) => value * map.extentMeters * 0.5),
        0,
        ...map.directionToLight.map((value) => -value),
        map.depthMeters,
        map.traceSamples ?? map.mapSamples,
        map.strength,
        map.biasMeters,
        map.mode,
      ],
      24,
    );
  }
  data.set([0, 0, 1, 1, ...encodeCloudLightingTail(layer.lighting, layer.lightEnvironment)], 44);
  data.set(material, 60);
  return new Uint8Array(data.buffer);
}

type CloudFullscreenPassConfig = {
  readonly view: string;
  readonly passName: string;
  readonly shaderName: string;
  readonly pipelineName: string;
  readonly viewBindingName?: string;
  readonly inputsBindingName: string;
  readonly source: string;
  readonly usesView: boolean;
  readonly fragmentEntryPoint?: string;
  readonly reads: NonNullable<
    Extract<RenderFeatureResourceDeclaration, { kind: 'fullscreen-program' }>['reads']
  >;
  readonly params?: Uint8Array<ArrayBuffer>;
  readonly colorFormats: readonly ('rgba16float' | 'rgba32float' | CloudShadowFormat)[];
  readonly blend?: {
    readonly color: {
      readonly operation: 'add';
      readonly srcFactor: 'one';
      readonly dstFactor: 'src-alpha';
    };
    readonly alpha: {
      readonly operation: 'add';
      readonly srcFactor: 'zero';
      readonly dstFactor: 'one';
    };
  };
  readonly inputValues: Readonly<Record<string, unknown>>;
  readonly logicalTargets?: Readonly<Record<string, string>>;
  readonly colorAttachments: Extract<
    RenderFeatureWork['passes'][number],
    { kind: 'raster' }
  >['colorAttachments'];
  readonly sampledTargets?: readonly string[];
};

export function cloudFullscreenWork(cfg: CloudFullscreenPassConfig): RenderFeatureWork {
  const resources: RenderFeatureResourceDeclaration[] = [
    {
      kind: 'fullscreen-program',
      name: cfg.shaderName,
      source: cfg.source,
      usesView: cfg.usesView,
      ...(cfg.fragmentEntryPoint === undefined
        ? {}
        : { fragmentEntryPoint: cfg.fragmentEntryPoint }),
      reads: cfg.reads,
      ...(cfg.params === undefined
        ? {}
        : {
            params: { byteSize: cfg.params.byteLength, defaultValue: cfg.params },
            paramsSource: 'current-view' as const,
            frameParams: cfg.params,
          }),
    },
    {
      kind: 'graphics-program',
      name: cfg.pipelineName,
      program: {
        shader: cfg.shaderName,
        vertexLayout: 'none',
        sampleCount: 1,
        colorFormats: cfg.colorFormats,
        renderState: {
          depthWriteEnabled: false,
          depthCompare: 'always',
          ...(cfg.blend === undefined ? {} : { blend: cfg.blend }),
        },
      },
    },
    ...(cfg.viewBindingName === undefined
      ? []
      : [
          {
            kind: 'graphics-bindings' as const,
            name: cfg.viewBindingName,
            program: cfg.pipelineName,
            values: { group: 0, view: true },
          },
        ]),
    {
      kind: 'graphics-bindings',
      name: cfg.inputsBindingName,
      program: cfg.pipelineName,
      values: { group: 1, fullscreen: true, shader: cfg.shaderName, ...cfg.inputValues },
      ...(cfg.logicalTargets === undefined ? {} : { logicalTargets: cfg.logicalTargets }),
    },
  ];
  return {
    scope: { view: cfg.view },
    resources,
    passes: [
      {
        kind: 'raster',
        name: cfg.passName,
        colorAttachments: cfg.colorAttachments,
        ...(cfg.sampledTargets === undefined ? {} : { sampledTargets: cfg.sampledTargets }),
        draws: [
          {
            program: cfg.pipelineName,
            bindings:
              cfg.viewBindingName === undefined
                ? [cfg.inputsBindingName]
                : [cfg.viewBindingName, cfg.inputsBindingName],
            vertexData: [],
            vertexLayout: 'none',
            draw: { kind: 'draw', vertexCount: 3, instanceCount: 1 },
          },
        ],
      },
    ],
  };
}

function cloudShadowFilterWork(
  view: string,
  source: string,
  format: CloudShadowFormat,
  { name, input, output }: CloudShadowSpatialPass,
): RenderFeatureWork {
  return cloudFullscreenWork({
    view,
    passName: name,
    shaderName: name,
    pipelineName: `${name}.pipeline`,
    inputsBindingName: `${name}.inputs`,
    source,
    usesView: false,
    reads: [{ key: input, sampleType: 'unfilterable-float' }],
    colorFormats: [format],
    inputValues: { input },
    colorAttachments: [{ target: output, loadOp: 'clear', storeOp: 'store' }],
    sampledTargets: [input],
  });
}

function sampledTextureReads(sampled: ExtractedSampledCloudLayer | undefined) {
  return (sampled?.textures ?? []).map(({ role, dimension }) =>
    dimension === '3d' ? { key: role, sampleType: 'float-3d-repeat' as const } : role,
  );
}

function sampledAssetTextures(sampled: ExtractedSampledCloudLayer) {
  return sampled.textures.map(({ handle, guid, revision, dimension }) => ({
    handle,
    guid,
    revision,
    dimension,
  }));
}

function cloudShadowWork(
  viewId: string,
  target: string,
  programName: string,
  shader: string,
  params: Uint8Array<ArrayBuffer>,
  sampled: ExtractedSampledCloudLayer | undefined,
  format: CloudShadowFormat,
): RenderFeatureWork {
  return cloudFullscreenWork({
    view: viewId,
    passName: SkyPass.cloudShadow,
    shaderName: `${programName}-shadow`,
    pipelineName: 'cloud-bsm-pipeline',
    viewBindingName: 'cloud-bsm-view',
    inputsBindingName: 'cloud-bsm-inputs',
    source: shader,
    usesView: true,
    fragmentEntryPoint: 'fs_shadow',
    reads: [
      'unused-color',
      { key: 'unused-depth', sampleType: 'depth' },
      ...sampledTextureReads(sampled),
    ],
    params,
    colorFormats: [format],
    inputValues: {
      input: false,
      depthFallback: true,
      assetTextures: sampled === undefined ? [] : sampledAssetTextures(sampled),
    },
    colorAttachments: [{ target, loadOp: 'clear', storeOp: 'store' }],
  });
}

const cloudViewFailure = (generation: number, cause: string) =>
  new CloudLayerResourceFailureError({ stage: 'view', generation, cause });

function invalidCloudTraceLayer(
  layer: ExtractedCookedCloudLayer,
  sampled: ExtractedSampledCloudLayer | undefined,
  generation: number,
): CloudLayerResourceFailureError | undefined {
  if (
    layer.lightEnvironment?.skySource === 'unavailable-image' &&
    layer.lighting?.enableDistantSkyLightSampling !== false
  )
    return cloudViewFailure(
      generation,
      'Image Skylight spherical-average source is unavailable to the cloud consumer; publish the actual SH projection or disable distant sky sampling.',
    );
  if (
    sampled !== undefined &&
    (sampled.textures.length !== CLOUD_REFERENCE_TEXTURE_ROLES.length ||
      sampled.textures.some(
        ({ role, dimension }, index) =>
          CLOUD_REFERENCE_TEXTURE_ROLES[index]?.[0] !== role ||
          CLOUD_REFERENCE_TEXTURE_ROLES[index]?.[1] !== dimension,
      ))
  )
    return cloudViewFailure(
      generation,
      'The sampled frame must publish its exact four cooked texture roles.',
    );
  return undefined;
}

function cloudTraceProgram(
  sampled: ExtractedSampledCloudLayer | undefined,
  custom: ExtractedProgramCloudLayer | undefined,
) {
  const identifier =
    custom !== undefined
      ? `cloud-program-${custom.programIdentity}`
      : sampled === undefined
        ? SHADER_ID
        : `forgeax::cloud-sampled-view-${sampled.kernelIdentity}-${sampled.useDetail ? 1 : 0}`;
  const passName =
    sampled === undefined && custom === undefined ? ANALYTIC_CLOUD_PASS : SAMPLED_CLOUD_PASS;
  const programName =
    custom !== undefined
      ? // Keep the entire digest, but omit the prefix's colon in plan-local names.
        `cloud-program-trace-${custom.programIdentity.replace(/^sha256:/, '')}`
      : sampled === undefined
        ? ANALYTIC_CLOUD_PASS
        : `${SAMPLED_CLOUD_PASS}-${sampled.kernelIdentity.slice(0, 12)}-${sampled.useDetail ? 1 : 0}-${sampled.programIdentity.slice(7, 19)}`;
  return { identifier, passName, programName };
}

function cloudTraceWork(
  viewId: string,
  outputFormat: 'rgba16float' | 'rgba32float',
  passName: string,
  programName: string,
  shader: string,
  params: Uint8Array<ArrayBuffer>,
  sampled: ExtractedSampledCloudLayer | undefined,
  materialLayer: ExtractedSampledCloudLayer | ExtractedProgramCloudLayer | undefined,
  cloudShadowTarget: 'cloud-shadow' | false,
  activeAtmosphere: boolean,
): RenderFeatureWork {
  const atmosphereNames = Object.values(CLOUD_ATMOSPHERE_TARGETS);
  const atmosphereReads = activeAtmosphere
    ? [...atmosphereNames]
    : ['unused-atmosphere-transmittance', 'unused-atmosphere-distant-sky'];
  const atmosphereBindings = activeAtmosphere ? [...atmosphereNames] : [false, false];
  return cloudFullscreenWork({
    view: viewId,
    passName,
    shaderName: programName,
    pipelineName: 'analytic-cloud-pipeline',
    viewBindingName: 'analytic-cloud-view',
    inputsBindingName: 'analytic-cloud-inputs',
    source: shader,
    usesView: true,
    reads: [
      'motion-input',
      { key: 'depth', sampleType: 'depth' },
      ...sampledTextureReads(sampled),
      ...(materialLayer === undefined
        ? []
        : [
            {
              key: cloudShadowTarget === false ? 'unused-cloud-shadow' : cloudShadowTarget,
              sampleType: 'unfilterable-float' as const,
            },
            ...atmosphereReads,
          ]),
    ],
    params,
    colorFormats: [outputFormat, 'rgba16float', 'rgba32float'],
    inputValues: {
      input: 'motion-input',
      depth: 'depth',
      ...(materialLayer === undefined
        ? {}
        : { additionalTextures: [cloudShadowTarget, ...atmosphereBindings] }),
      ...(sampled === undefined ? {} : { assetTextures: sampledAssetTextures(sampled) }),
    },
    logicalTargets: { input: 'motion-input' },
    colorAttachments: ['motion-output', ANALYTIC_CLOUD_LT, ANALYTIC_CLOUD_DEPTH].map((target) => ({
      target,
      loadOp: 'clear' as const,
      storeOp: 'store' as const,
    })),
    sampledTargets: [
      'motion-input',
      'depth',
      ...(cloudShadowTarget === false ? [] : [cloudShadowTarget]),
      ...(materialLayer !== undefined && activeAtmosphere ? atmosphereNames : []),
    ],
  });
}

function cloudTraceOutputFormat(
  view: RenderFeaturePlanContext['views'][number],
  context: RenderFeaturePlanContext,
) {
  if (context.caps.backendKind === 'wgpu-webgl2')
    return err(new CloudLayerCapabilityMissingError('WebGPU backend'));
  const output = view.targets.find((target) => target.name === 'motion-output');
  if (
    (output?.format !== 'rgba16float' && output?.format !== 'rgba32float') ||
    context.caps.rgba16floatRenderable !== true
  )
    return err(new CloudLayerCapabilityMissingError('renderable Standard HDR target'));
  const depth = view.targets.find((target) => target.name === 'depth');
  if (depth?.sampleCount !== 1)
    return err(
      new CloudLayerCapabilityMissingError('single-sample depth (select FXAA or disable MSAA)'),
    );
  const requiredBytes = output.format === 'rgba32float' ? 48 : 32;
  if (
    (context.limits?.maxColorAttachments ?? 3) < 3 ||
    (context.limits?.maxColorAttachmentBytesPerSample ?? 32) < requiredBytes
  )
    return err(
      new CloudLayerCapabilityMissingError(
        `three color attachments totaling ${requiredBytes} bytes per sample`,
      ),
    );
  return ok(output.format);
}

/** Standard's cooked, post-opaque, full-resolution cloud producer. */
export function createAnalyticCloudFeature() {
  return {
    identity: CLOUD_LAYER_FEATURE_IDENTITY,
    placement: 'scene',
    extract(context) {
      const views: Record<string, ExtractedCookedCloudLayer> = Object.create(null);
      for (const view of context.views) {
        const layer = view.frame?.cloudLayer;
        if (view.render && layer !== undefined) views[view.identity] = layer;
      }
      return ok(views);
    },
    requiresPreparation: (views) => Object.keys(views).length > 0,
    plan(views, context) {
      const works: RenderFeatureWork[] = [];
      const unavailable = new Map<string, string>();
      for (const view of context.views) {
        const layer = views[view.identity];
        if (layer === undefined) continue;
        const output = cloudTraceOutputFormat(view, context);
        if (!output.ok) {
          unavailable.set(view.identity, output.error.detail.capability);
          continue;
        }
        const sampled = layer.status === 'sampled' ? layer : undefined;
        const custom = layer.status === 'program' ? layer : undefined;
        const materialLayer = sampled ?? custom;
        const cloudShadowTarget = materialLayer?.shadowMap === undefined ? false : 'cloud-shadow';
        const activeAtmosphere = layer.lightEnvironment?.atmosphereAvailable === true;
        const invalid = invalidCloudTraceLayer(layer, sampled, context.generation);
        if (invalid !== undefined) return err(invalid);
        const { identifier, passName, programName } = cloudTraceProgram(sampled, custom);
        const shader = custom?.rendererSource ?? context.getFeatureShaderSource?.(identifier);
        if (shader === undefined)
          return err(
            cloudViewFailure(
              context.generation,
              `Missing cooked shader '${identifier}'; rebuild the shader manifest`,
            ),
          );
        const params = (
          layer.status === 'analytic'
            ? encode(layer)
            : layer.status === 'program'
              ? encodeProgram(layer)
              : encodeSampled(layer)
        ) as Uint8Array<ArrayBuffer>;
        if (materialLayer?.shadowMap !== undefined) {
          const map = materialLayer.shadowMap;
          const layout = cloudShadowSpatialLayout(
            map.resolution,
            map.spatialPasses,
            map.ue5Reference,
          );
          const format = view.targets.find(
            (target) => target.name === CLOUD_SHADOW_FINAL_TARGET,
          )?.format;
          const attachmentNames = [layout.traceTarget, ...layout.passes.map((pass) => pass.output)];
          if (
            !isCloudShadowFormat(format) ||
            attachmentNames.some(
              (name) => view.targets.find((target) => target.name === name)?.format !== format,
            )
          )
            return err(
              cloudViewFailure(
                context.generation,
                'Cloud shadow trace and spatial filters require matching color attachment formats',
              ),
            );
          works.push(
            cloudShadowWork(
              view.identity,
              layout.traceTarget,
              programName,
              shader,
              params,
              sampled,
              format,
            ),
          );
          if (layout.passes.length > 0) {
            const filterSource = context.getFeatureShaderSource?.('forgeax::cloud-shadow-filter');
            if (filterSource === undefined)
              return err(
                cloudViewFailure(
                  context.generation,
                  'Missing cloud shadow filter shader; rebuild the shader manifest',
                ),
              );
            for (const pass of layout.passes) {
              works.push(cloudShadowFilterWork(view.identity, filterSource, format, pass));
            }
          }
        }
        works.push(
          cloudTraceWork(
            view.identity,
            output.value,
            passName,
            programName,
            shader,
            params,
            sampled,
            materialLayer,
            cloudShadowTarget,
            activeAtmosphere,
          ),
        );
      }
      return ok({ work: works, unavailable });
    },
  } satisfies RenderFeature<CookedCloudViews>;
}
