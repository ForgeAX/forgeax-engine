import {
  type BindingSetBuilder,
  type CloudLightingInspection,
  type KernelAssetApi,
  KernelError,
  type KernelGraphFrameResources,
  type KernelGraphTextureRef,
  type KernelPipelineTargets,
  type KernelStandardPipelineFrame,
  type Result,
} from '@forgeax/engine-render-kernel';
import { RENDER_CLOUD_WGSL_ASSETS as RENDER_WGSL_ASSETS } from '@forgeax/engine-shader/internal/render-assets-cloud';
import { readGraphAtmosphereBundle } from '@forgeax/engine-shader/kernel-frame';
import type {
  CloudKernelFeatureOptions,
  CloudKernelLayer,
  CloudKernelSkyCaptureSource,
  CloudRenderContext,
} from '../kernel-types';
import { cloudEye, translatedProjection } from '../tracing/frame';
import type { CloudRgb } from './environment';
import { CloudShadows } from './shadow';
import { cloudLightingKey, type LightingBindings, lightingBindings } from './wgsl';

export const CLOUD_LIGHT_FLOATS = 188;
export const CLOUD_AERIAL_FLOATS = CLOUD_LIGHT_FLOATS + 20;
export const CLOUD_FOG_FLOATS = 52;

type Frame = KernelStandardPipelineFrame;
type Capture = Parameters<CloudKernelSkyCaptureSource['prepare']>[2];

const EMPTY_INSPECTION: CloudLightingInspection = {
  lights: [],
  skyAOResolution: 0,
  localLightCount: 0,
  captureFaces: [],
  captureSize: 0,
  aerialDepth: 0,
};

function isLocalLight(light: NonNullable<Frame['lights']>[number]): boolean {
  return (
    light.kind !== 'directional' &&
    !!light.position &&
    light.intensity > 0 &&
    (light.volumetricScatteringIntensity ?? 1) > 0
  );
}

// Static probes are content-addressed. The active material already owns its
// immutable packed parameters and texture revisions, so no authoring data
// needs to be read again here. The optional clock override is part of the
// content; the running world clock belongs to real-time capture.
function captureSignature(layer: CloudKernelLayer): string {
  const { material: m, rendering: r, lighting } = layer;
  return JSON.stringify([
    layer.owner,
    m.materialGuid,
    m.materialHandle,
    m.materialRevision,
    m.instanceGuid,
    m.instanceHandle,
    m.instanceRevision,
    m.cookIdentity,
    m.programIdentity,
    m.parameters.join(','),
    m.textures.map((t, i) => [t.name, t.guid, t.handle, t.revision, layer.textures[i]]),
    layer.bottomMeters,
    layer.thicknessMeters,
    layer.entryLimitMeters,
    layer.startDistanceMeters,
    layer.traceLimitMode,
    layer.traceLimitMeters,
    lighting.planetRadiusMeters ?? layer.planetRadiusMeters,
    layer.groundAlbedo,
    layer.perSampleTransmittance,
    layer.skyLightCloudBottomOcclusion,
    layer.reflectionViewSampleCountScale,
    layer.shadowReflectionViewSampleCountScale,
    layer.shadowDistanceMeters,
    layer.stopTransmittance,
    layer.rayleighStartMeters,
    layer.rayleighFadeMeters,
    layer.mieStartMeters,
    layer.mieFadeMeters,
    lighting.sun,
    lighting.ambientOcclusion,
    r.timeSeconds,
    r.distanceToMaxSamplesMeters,
    r.sampleMinCount,
    r.sampleClampCount,
    r.reflectionRaySampleMaxCount,
    r.shadowReflectionRaySampleMaxCount,
    r.stepSizeOnZeroConservativeDensity,
    r.enableAtmosphericLightsSampling,
    r.enableDistantSkyLightSampling,
    r.enableAerialPerspectiveSampling,
    r.applyFogOnAllPixel,
    r.emptySpaceSkippingVolumeDepthMeters,
    r.shadowMap,
    r.shadowSpatialFiltering,
    r.skyAO,
    r.skyAOTraceSampleCount,
    r.skyAOFiltering,
  ]);
}

/** The pipeline owns atmosphere, depth and integrated fog. Only shadows and the
 * per-view projection of those sources belong to the cloud feature. */
export class CloudLighting {
  static needsAerialPass(layer: CloudKernelLayer, targets: KernelPipelineTargets): boolean {
    return (
      layer.rendering.highQualityAerialPerspective &&
      layer.rendering.enableAerialPerspectiveSampling &&
      targets.extraMeta?.cloudReflection !== true &&
      readGraphAtmosphereBundle(targets)?.hasAerialPerspective() === true
    );
  }

  readonly shadowFeature;
  readonly surfaceShadow;
  readonly atmosphereShadow;
  private readonly shadows: CloudShadows;
  private readonly aerial = new Float32Array(CLOUD_AERIAL_FLOATS);
  private readonly light = this.aerial.subarray(0, CLOUD_LIGHT_FLOATS);
  private readonly fog = new Float32Array(CLOUD_FOG_FLOATS);
  private readonly view = new Float32Array(352);
  private readonly eyeProjection = this.fog.subarray(0, 16);
  private readonly cascades = [104, 120, 136, 152].map((i) => this.light.subarray(i, i + 16));
  private useLocalGrid = false;
  private staticSignature: string | undefined;
  private pendingGrid: 'clustered' | 'flat' | undefined;
  private pendingDroppedLights = 0;
  private pendingDroppedEntries = 0;
  private pendingFaces: number[] = [];
  private pendingSize = 0;
  private pendingLocalCount = 0;
  private pendingDepth = 0;
  private pending = false;
  private inspection = EMPTY_INSPECTION;

  constructor(
    assets: KernelAssetApi,
    private readonly context: CloudRenderContext,
    options: CloudKernelFeatureOptions,
  ) {
    this.shadows = new CloudShadows(assets, context, options);
    this.shadowFeature = this.shadows.feature;
    this.surfaceShadow = this.shadows.surface;
    this.atmosphereShadow = this.shadows.atmosphere;
  }

  setLayer(layer: CloudKernelLayer | undefined): Result<void, KernelError> {
    this.staticSignature = undefined;
    this.useLocalGrid =
      !!layer?.rendering.enableLocalLightsSampling && layer.lighting.lights.some(isLocalLight);
    if (!layer) {
      this.discard();
      this.inspection = EMPTY_INSPECTION;
    }
    return this.shadows.setLayer(layer);
  }

  requiresLightGridTexture(): boolean {
    return this.useLocalGrid;
  }

  requiresShadowPass(): boolean {
    return this.shadows.enabled;
  }

  topologyKey(): string {
    const layer = this.context.layer;
    if (!layer) return '';
    return [
      this.shadows.key,
      this.useLocalGrid,
      layer.lighting.sun[0]?.opaqueShadow,
      layer.rendering.highQualityAerialPerspective &&
        layer.rendering.enableAerialPerspectiveSampling,
      layer.lighting.sun.some((sun) => sun?.atmosphereShadowLightIndex !== undefined),
      this.skyCapture.needsSeparateScattering?.(),
    ].join('.');
  }

  prepareAerial(targets: KernelPipelineTargets): LightingBindings | undefined {
    const layer = this.context.layer;
    const enabled = !!layer && CloudLighting.needsAerialPass(layer, targets);
    targets.setExtraMeta?.('cloudHighQuality', enabled);
    if (!enabled) return;
    targets.setExtraMeta?.(
      'cloudAtmosphereOpaque',
      layer.lighting.sun.some((sun) => sun?.atmosphereShadowLightIndex !== undefined),
    );
    return lightingBindings('aerial', targets);
  }

  reads(targets: KernelPipelineTargets): readonly KernelGraphTextureRef[] {
    targets.setExtraMeta?.('cloudLocalLights', this.useLocalGrid);
    targets.setExtraMeta?.('cloudOpaque', this.context.layer?.lighting.sun[0]?.opaqueShadow);
    const bindings = lightingBindings('main', targets);
    targets.setExtraMeta?.('cloudMainBindings', bindings);
    return [...bindings.textures.values()];
  }
  fogReads(targets: KernelPipelineTargets): readonly KernelGraphTextureRef[] {
    const bindings = lightingBindings('fog', targets);
    targets.setExtraMeta?.('cloudFogBindings', bindings);
    return [...bindings.textures.values()];
  }

  private packHeightFogSun(
    data: Float32Array,
    sun: NonNullable<CloudKernelLayer['lighting']['sun'][number]>,
    second: CloudKernelLayer['lighting']['sun'][number],
    fog: NonNullable<Frame['fog']>,
  ): void {
    data.set(sun.direction, 28);
    data[31] = 1;
    data.set(sun.ground, 32);
    data[39] = Math.min(1000, Math.max(1e-6, fog.directionalInscatteringExponent ?? 4));
    data[43] = Math.max(0, fog.directionalInscatteringStartDistance ?? 100);
    const sunLum = 0.2126 * sun.outer[0] + 0.7152 * sun.outer[1] + 0.0722 * sun.outer[2];
    const dirLum = fog.directionalInscatteringLuminance;
    if (dirLum !== undefined && fog.mode === 'exp') {
      data[44] = Math.max(0, dirLum[0]) * sunLum;
      data[45] = Math.max(0, dirLum[1]) * sunLum;
      data[46] = Math.max(0, dirLum[2]) * sunLum;
    }
    if (second) {
      data.set(second.direction, 36);
      data.set(second.ground, 40);
    }
  }

  private packHeightFog(
    aerial: Frame['atmosphereAerial'],
    fog: NonNullable<Frame['fog']>,
    layout: LightingBindings,
    eye: CloudRgb,
  ): void {
    const data = this.fog;
    const suns = this.context.layer?.lighting.sun;
    const sun = suns?.[0];
    data.set(fog.color, 16);
    const falloff = fog.heightFalloff ?? 0;
    data[19] =
      (fog.density ?? 0) *
      (fog.mode === 'exp'
        ? Math.exp(Math.max(-125 * Math.LN2, Math.min(126 * Math.LN2, -falloff * eye[1])))
        : 1);
    data[20] = falloff;
    data[21] = fog.maxOpacity ?? 1;
    data[22] = fog.mode === 'exp' ? Math.max(0, fog.startDistance ?? 0) : (fog.near ?? 0);
    data[23] = fog.far ?? 100;
    data[24] = fog.cutoffDistance ?? 0;
    data[35] =
      layout.textures.has(12) && aerial?.skyAtmosphereAffectsHeightFog !== false
        ? Math.max(0, aerial?.heightFogContribution ?? 1)
        : 0;
    data[48] = fog.mode === 'exp' ? 1 : fog.mode === 'exp2' ? 2 : 3;
    if (sun) this.packHeightFogSun(data, sun, suns?.[1], fog);
  }

  private bindFogFrame(
    set: BindingSetBuilder,
    res: KernelGraphFrameResources,
    frame: Frame,
    targets: KernelPipelineTargets,
    layout: LightingBindings,
    position?: CloudRgb,
  ): void {
    const data = this.fog;
    const eye = position ?? cloudEye(frame);
    const fog = frame.fog;
    const p = frame.camera.position;
    data.fill(0);
    translatedProjection(
      frame.camera.unjitteredViewProj ?? frame.camera.viewProj,
      p[0],
      p[1],
      p[2],
      this.eyeProjection,
    );
    if (fog && fog.mode !== 'none') this.packHeightFog(frame.atmosphereAerial, fog, layout, eye);
    if (layout.flags.has('CLOUD_FROXEL')) {
      const getRange = targets.extraMeta?.['volumetric-fog-range'];
      const getExclusion = targets.extraMeta?.['height-fog-volume-depth'];
      data[25] = Math.max(frame.camera.near ?? 0.05, 0.05);
      data[26] = typeof getRange === 'function' ? getRange() : 0;
      data[27] =
        typeof getExclusion === 'function' && fog?.sourceEntity !== undefined
          ? getExclusion(fog.sourceEntity)
          : 0;
      data[49] = +(frame.camera.projection === 'orthographic');
    }
    const slice = res.writeUniform(data);
    set.bindUniformSlice(16, slice.offset, slice.length);
    if (!layout.textures.has(12)) set.bindTexture(12, frame.defaultWhiteTexture);
    for (const [slot, tex] of layout.textures) res.bindTexture(set, slot, tex);
    if (layout.layout.some((e) => e.binding === 13)) set.bindSampler(13, frame.postSampler);
  }

  bindFog(
    set: BindingSetBuilder,
    res: KernelGraphFrameResources,
    frame: Frame,
    targets: KernelPipelineTargets,
  ): void {
    this.bindFogFrame(
      set,
      res,
      frame,
      targets,
      (targets.extraMeta?.cloudFogBindings as LightingBindings | undefined) ??
        lightingBindings('fog', targets),
    );
  }

  private bindAtmosphere(
    data: Float32Array,
    set: BindingSetBuilder,
    frame: Frame,
    targets: KernelPipelineTargets,
    layout: LightingBindings,
    capture: Capture | undefined,
  ): boolean {
    const atmosphere = readGraphAtmosphereBundle(targets);
    const available = layout.textures.has(11);
    if (!available) set.bindTexture(11, frame.defaultWhiteTexture);
    if (atmosphere) {
      atmosphere.packViewUniform(this.view, frame);
      data.set(this.view.subarray(292, 316), 64);
      // Cloud material positions are absolute. The graph's shared View is translated.
      data[64] = data[65] = data[66] = 0;
      if (!capture)
        this.pendingDepth = layout.flags.has('CLOUD_AP')
          ? atmosphere.isFastAerialPerspective()
            ? (this.view[319] ?? 0) >>> 8
            : 32
          : 0;
    }
    return available;
  }

  private packSuns(
    data: Float32Array,
    lighting: CloudKernelLayer['lighting'],
    frame: Frame,
    aerial: boolean,
  ): void {
    for (let index = 0; index < 2; index++) {
      const light = lighting.sun[index];
      const base = index * 16;
      if (!light) {
        data[base + 1] = 1;
        continue;
      }
      data.set(light.direction, base);
      data.set(light.outer, base + 4);
      data.set(light.ground, base + 8);
      data.set(light.scattered, base + 12);
      this.shadows.pack(data, 32 + base, index, frame);
      if (aerial) {
        data[43 + base] = light.shadow?.atmosphereStrength ?? 0;
        if (
          light.atmosphereShadowLightIndex !== undefined &&
          light.atmosphereShadowLightIndex === frame.primaryShadowLightIndex
        )
          data[103] = index + 1;
      }
    }
  }

  private packCascades(data: Float32Array, frame: Frame, aerial: boolean): void {
    const matrices = frame.csmShadowVps ?? frame.cascadeVps;
    data[94] = Math.min(
      aerial ? (frame.forwardPrimaryCascades ?? 0) : frame.cascadeCount,
      matrices.length,
      4,
    );
    const origin = frame.camera.preViewTranslation;
    for (let i = 0; i < data[94]; i++) {
      const matrix = matrices[i],
        destination = this.cascades[i];
      if (matrix && destination)
        translatedProjection(
          matrix,
          origin?.[0] ?? 0,
          origin?.[1] ?? 0,
          origin?.[2] ?? 0,
          destination,
        );
    }
  }

  private bindLocalLights(
    data: Float32Array,
    layer: CloudKernelLayer,
    frame: Frame,
    set: BindingSetBuilder,
  ): void {
    const grid = frame.volumeLightGrid;
    const tex = frame.fallbackClusterTexId;
    if (grid?.volumeWordOffset === undefined || tex === undefined) {
      throw new KernelError({
        code: 'kernel-handle-invalid',
        owner: 'cloud.localLights',
        expected: 'the admitted light grid for this view',
        hint: 'Publish the sampled cluster table before preparing the cloud trace.',
      });
    }
    const counts = frame.forwardLightCounts;
    this.pendingLocalCount = counts?.admittedLocalLights ?? 0;
    this.pendingGrid = grid.active ? 'clustered' : 'flat';
    this.pendingDroppedLights = counts?.droppedLocalLights ?? 0;
    this.pendingDroppedEntries = counts?.droppedClusterEntries ?? 0;
    data[168] = this.pendingLocalCount;
    data[169] = layer.rendering.localLightsShadowSampleCount;
    data[171] = grid.volumeWordOffset;
    data[172] = grid.gridX;
    data[173] = grid.gridY;
    data[174] = grid.gridZ;
    data[175] = grid.gridWordOffset;
    data[176] = grid.near;
    data[177] = grid.logFarOverNear;
    data[178] = grid.indexWordOffset;
    data[179] = grid.width;
    const view = frame.camera.view;
    if (view) {
      data[180] = view[2] ?? 0;
      data[181] = view[6] ?? 0;
      data[182] = view[10] ?? 0;
      data[183] = view[14] ?? 0;
    }
    data.set(frame.camera.position, 184);
    set.bindDynamicTexture(23, tex);
  }

  bind(
    set: BindingSetBuilder,
    res: KernelGraphFrameResources,
    frame: Frame,
    targets: KernelPipelineTargets,
    capture?: Capture,
    aerial?: LightingBindings,
  ): void {
    const layer = this.context.layer;
    if (!layer) return;
    const lighting = layer.lighting;
    const data = aerial ? this.aerial : this.light;
    const layout =
      aerial ??
      (capture
        ? this.captureBindings(targets)
        : ((targets.extraMeta?.cloudMainBindings as LightingBindings | undefined) ??
          lightingBindings('main', targets)));
    this.bindFogFrame(set, res, frame, targets, layout, capture?.position);
    data.fill(0);
    const available = this.bindAtmosphere(data, set, frame, targets, layout, capture);
    this.packSuns(data, lighting, frame, !!aerial);
    data.set(lighting.skyRadiance, 88);
    data[91] = +available;
    data[92] = lighting.sun[1] ? 2 : lighting.sun[0] ? 1 : 0;
    data[93] = +(available && layer.perSampleTransmittance);
    if (layout.flags.has('CLOUD_OPAQUE') && frame.hasShadowLight) {
      this.packCascades(data, frame, !!aerial);
    }
    data[96] = layer.rayleighStartMeters * 0.001;
    data[97] = 1 / Math.max(0.00001, layer.rayleighFadeMeters * 0.001);
    data[98] = layer.mieStartMeters * 0.001;
    data[99] = 1 / Math.max(0.00001, layer.mieFadeMeters * 0.001);
    if (aerial) {
      data.set(lighting.atmosphereSamples, 100);
      this.shadows.pack(data, CLOUD_LIGHT_FLOATS, 2, frame);
      data[CLOUD_LIGHT_FLOATS + 11] = +layout.textures.has(17);
      data.set(lighting.skyLuminanceFactor, CLOUD_LIGHT_FLOATS + 16);
      if (!layout.textures.has(15)) set.bindTexture(15, frame.defaultWhiteTexture);
      if (!layout.textures.has(17)) set.bindTexture(17, frame.defaultWhiteTexture);
    } else {
      data.set(lighting.skyViewSamples, 100);
      data[102] = 150;
    }
    if (layout.flags.has('CLOUD_LOCALS')) this.bindLocalLights(data, layer, frame, set);
    const slice = res.writeUniform(data);
    set.bindUniformSlice(10, slice.offset, slice.length);
    this.pending = true;
  }

  private captureBindings(targets: KernelPipelineTargets): LightingBindings {
    const previous = targets.extraMeta?.cloudCaptureBindings as LightingBindings | undefined;
    if (previous) return previous;
    const next = lightingBindings('capture', targets);
    targets.setExtraMeta?.('cloudCaptureBindings', next);
    return next;
  }

  readonly skyCapture: CloudKernelSkyCaptureSource = {
    settleCapture: (submitted: boolean) => {
      if (this.context.layer?.renderInMainPass) return;
      if (submitted) this.commit();
      else this.discard();
    },
    needsSeparateScattering: () => {
      const layer = this.context.layer;
      return (
        !!layer &&
        layer.rendering.enableAerialPerspectiveSampling &&
        layer.rayleighStartMeters + layer.mieStartMeters > 0
      );
    },
    getSignature: (_camera, visibilityOnly = false) => {
      const layer = this.context.layer;
      if (!layer?.visibleInRealTimeSkyCaptures) return;
      if (visibilityOnly) return layer.material.programIdentity;
      this.staticSignature ??= captureSignature(layer);
      return this.staticSignature;
    },
    compile: (targets) =>
      this.context.programs.raster(
        `sky-capture.${cloudLightingKey(targets, 'capture')}`,
        () =>
          [
            this.context.volumeWgsl('capture', targets),
            RENDER_WGSL_ASSETS['cloud/kernel/ibl-cube'],
          ].join('\n'),
        ['rgba16float'],
        undefined,
        'vs_ibl_cube',
        1,
        this.captureBindings(targets).layout,
      ),
    prepare: (frame, resources, input) => {
      if (!this.context.layer?.visibleInRealTimeSkyCaptures || input.shader === undefined) return;
      const targets = input.targets;
      const set = resources.beginBindingSet();
      this.context.bindVolume(set, resources, frame, 'capture', input.position);
      this.bind(set, resources, frame, targets, input);
      this.pendingFaces.push(input.face);
      this.pendingSize = input.size;
      return { shader: input.shader, bindings: set.finish() };
    },
  };

  commit(): void {
    const layer = this.context.layer;
    if (!layer || !this.pending) return;
    this.inspection = {
      lights: layer.lighting.sun.flatMap((light) =>
        light
          ? [
              {
                index: light.index,
                direction: light.direction,
                ground: light.ground,
                outer: light.outer,
                shadowResolution: this.shadows.resolution(light.index),
              },
            ]
          : [],
      ),
      skyAOResolution: this.shadows.resolution(2),
      localLightCount: this.pendingLocalCount,
      localLightGrid: this.pendingGrid,
      droppedLocalLights: this.pendingDroppedLights,
      droppedClusterEntries: this.pendingDroppedEntries,
      captureFaces: this.pendingFaces,
      captureSize: this.pendingSize,
      aerialDepth: this.pendingDepth,
    };
    this.pendingFaces = [];
    this.discard();
  }
  discard(): void {
    this.pendingFaces.length = 0;
    this.pendingGrid = undefined;
    this.pendingDroppedLights = this.pendingDroppedEntries = 0;
    this.pendingLocalCount = this.pendingDepth = this.pendingSize = 0;
    this.pending = false;
  }
  inspect(): CloudLightingInspection {
    return this.inspection;
  }
  dispose(): void {
    this.shadows.dispose();
    this.discard();
  }
}
