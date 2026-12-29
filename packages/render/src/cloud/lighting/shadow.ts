import {
  type BindingSetBuilder,
  type BindingSetId,
  type KernelAssetApi,
  type KernelError,
  type KernelGraphFrameResources,
  type KernelGraphTextureHandle,
  type KernelPipelineTargets,
  type KernelRenderFeature,
  type KernelRenderGraphBuilderLike,
  type KernelStandardCloudShadow,
  type KernelStandardCloudShadowSource,
  type KernelStandardPipelineFrame,
  ok,
  type Result,
  TEXTURE_FORMAT_RGBA16_FLOAT,
  type TemporalHistorySlot,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import { preprocessWgslDefines } from '@forgeax/engine-shader';
import { CLOUD_SHADOW_FILTER_WGSL, CLOUD_WGSL } from '@forgeax/engine-shader/embedded/cloud';
import { RENDER_CLOUD_WGSL_ASSETS as RENDER_WGSL_ASSETS } from '@forgeax/engine-shader/internal/render-assets-cloud';
import {
  CLOUD_KERNEL_SHADOW_FEATURE,
  type CloudKernelFeatureOptions,
  type CloudKernelLayer,
  type CloudRenderContext,
} from '../kernel-types';
import { cloudEye } from '../tracing/frame';
import type { CloudMapSettings, CloudRgb } from './environment';

type Frame = KernelStandardPipelineFrame;
type Graph = KernelRenderGraphBuilderLike<Frame>;
type MapIndex = 0 | 1 | 2;
type Projection = Omit<KernelStandardCloudShadow, 'texture' | 'strength'> & {
  readonly samples: number;
  readonly anchor: CloudRgb;
  readonly lightPosition: CloudRgb;
};

const SKY_AO = 2;
const SNAP = 20000;
const MAP_INDICES = [0, 1, 2] as const;
const TRACE_BINDINGS = [{ binding: 10, buffer: { type: 'uniform' } }] as const;
const dot = (a: CloudRgb, b: CloudRgb) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
function normalize(x: number, y: number, z: number): CloudRgb {
  const length = Math.hypot(x, y, z);
  return length > 0 ? [x / length, y / length, z / length] : [0, 1, 0];
}
function cross(a: CloudRgb, b: CloudRgb): CloudRgb {
  return normalize(a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]);
}

function addScaled(a: CloudRgb, b: CloudRgb, scale: number): CloudRgb {
  return [a[0] + b[0] * scale, a[1] + b[1] * scale, a[2] + b[2] * scale];
}

/** VolumetricCloudRendering.cpp 1819–1965. FReversedZOrthoMatrix takes
 * half-widths. UE passes the diameter, so one UV spans four authored radii. */
export function projectCloudMap(
  layer: CloudKernelLayer,
  camera: CloudRgb,
  map: CloudMapSettings,
  index: MapIndex,
): Projection {
  const radius = layer.lighting.planetRadiusMeters ?? layer.planetRadiusMeters;
  const up = normalize(camera[0], camera[1] + radius, camera[2]);
  const snap = (v: number) => Math.floor(v / SNAP + 0.5) * SNAP;
  const anchor: CloudRgb = [snap(radius * up[0]), snap(radius * (up[1] - 1)), snap(radius * up[2])];
  const ao = index === SKY_AO;
  const direction = ao
    ? normalize(anchor[0], anchor[1] + radius, anchor[2])
    : (layer.lighting.sun[index]?.direction ?? up);
  const right = cross(Math.abs(direction[1]) > 0.99 ? [1, 0, 0] : [0, 1, 0], direction);
  const vertical = cross(direction, right);
  const width = 4 * map.extentMeters;
  const distance = ao ? layer.bottomMeters + layer.thicknessMeters + SNAP : width * 0.5;
  const lightPosition = addScaled(anchor, direction, distance);
  let origin = lightPosition;
  if (!ao) {
    const grid = (2 * width) / map.resolution;
    for (const axis of [right, vertical]) {
      const x = dot(lightPosition, axis);
      origin = addScaled(origin, axis, -Math.round(-x / grid) * grid - x);
    }
  }
  const factor = Math.min(1, 0.2 / Math.abs(dot(up, direction)));
  const samples = ao
    ? layer.rendering.skyAOTraceSampleCount
    : Math.max(4, Math.min(128, 16 * map.sampleScale)) * (1 + factor);
  return {
    origin,
    right,
    up: vertical,
    directionToLight: direction,
    extentMeters: width,
    depthMeters: distance * 2,
    samples,
    anchor,
    lightPosition,
  };
}

function packProjection(data: Float32Array, at: number, projection: Projection): void {
  data.set(projection.origin, at);
  data[at + 3] = projection.depthMeters;
  data.set(projection.right, at + 4);
  data[at + 7] = projection.extentMeters;
  data.set(projection.up, at + 8);
  data.set(projection.directionToLight, at + 12);
}

interface CloudMap {
  readonly index: MapIndex;
  readonly label: string;
  readonly temporal: boolean;
  readonly filters: number;
  readonly outputSize: number;
  readonly texture: TextureId | undefined;
  readonly data: Float32Array;
  settings: CloudMapSettings;
  slot: TemporalHistorySlot | undefined;
  previous: Projection | undefined;
  pending: Projection | undefined;
  phase: number;
}

function matchesMapLayout(
  map: CloudMap,
  resolution: number,
  temporal: boolean,
  filters: number,
): boolean {
  return (
    map.settings.resolution === resolution && map.temporal === temporal && map.filters === filters
  );
}

function mapKey(index: MapIndex): string {
  return index === SKY_AO ? 'cloud-sky-ao' : `cloud-shadow-${index}`;
}

function mapSettings(layer: CloudKernelLayer | undefined, index: MapIndex) {
  if (!layer) return;
  if (index === SKY_AO) return layer.rendering.skyAO ? layer.lighting.ambientOcclusion : undefined;
  return layer.rendering.shadowMap ? layer.lighting.sun[index]?.shadow : undefined;
}

/** Externally sampled textures live with the layer. Intermediate reductions
 * belong to the render graph. Only the temporal mode acquires a history pair. */
export class CloudShadows {
  private readonly maps: Array<CloudMap | undefined> = [];
  private readonly compute: boolean;
  private atlas: { texture: TextureId; first: 0 | 1; width: number; height: number } | undefined;
  private identity: string | undefined;
  key = '';
  enabled = false;
  constructor(
    private readonly assets: KernelAssetApi,
    private readonly context: CloudRenderContext,
    private readonly options: CloudKernelFeatureOptions,
  ) {
    this.compute = !!options.capabilities.compute && !!options.capabilities.storageTexture;
  }
  resolution(index: number): number {
    return this.maps[index]?.outputSize ?? 0;
  }
  private get usage(): number {
    return 0x01 | 0x04 | 0x10 | (this.compute ? 0x08 : 0);
  }
  private release(index: MapIndex): void {
    const map = this.maps[index];
    if (!map) return;
    if (map.texture !== undefined) this.assets.destroyTexture(map.texture);
    if (map.temporal) this.options.historyPool.release(map.label);
    this.maps[index] = undefined;
  }
  private history(label: string, size: number, touch: boolean) {
    return this.options.historyPool.acquire(
      label,
      { width: size, height: size, format: 'rgba16float', usage: this.usage, labelPrefix: label },
      'main',
      touch,
    );
  }
  setLayer(layer: CloudKernelLayer | undefined): Result<void, KernelError> {
    const identity = layer
      ? `${layer.owner}:${layer.material.cookIdentity}:${layer.material.programIdentity}`
      : undefined;
    let key = '';
    for (const index of MAP_INDICES) {
      const settings = mapSettings(layer, index);
      if (!settings || !layer) {
        this.release(index);
        continue;
      }
      const label = mapKey(index);
      const n = settings.resolution;
      const ao = index === SKY_AO;
      const temporal = !ao && n >= 2 && layer.rendering.shadowTemporalNewFrameWeight < 1;
      const filters = ao
        ? +layer.rendering.skyAOFiltering
        : Math.min(layer.rendering.shadowSpatialFiltering, Math.floor(Math.log2(n)));
      const outputSize = ao ? n : n >> filters;
      key += `${index}:${n}:${filters}:${+temporal}|`;
      let map = this.maps[index];
      if (!map || !matchesMapLayout(map, n, temporal, filters)) {
        this.release(index);
        let texture: TextureId | undefined;
        if (!temporal || filters > 0) {
          const allocation = this.assets.createTexture({
            width: outputSize,
            height: outputSize,
            format: TEXTURE_FORMAT_RGBA16_FLOAT,
            usage: this.usage,
            label,
          });
          if (!allocation.ok) return allocation;
          texture = allocation.value;
        }
        map = {
          index,
          label,
          temporal,
          filters,
          outputSize,
          texture,
          settings,
          data: new Float32Array(52),
          phase: 0,
          slot: undefined,
          pending: undefined,
          previous: undefined,
        };
        this.maps[index] = map;
      }
      map.settings = settings;
      if (identity !== this.identity) {
        map.phase = 0;
        map.previous = undefined;
      }
      if (temporal) {
        const slot = this.history(label, n, false);
        if (!slot.ok) return slot;
        map.slot = slot.value;
      }
    }
    const atlas = this.updateSurfaceAtlas();
    if (!atlas.ok) return atlas;
    if (this.atlas) key += `atlas:${this.atlas.first}`;
    this.identity = identity;
    this.enabled = key.length > 0;
    this.key = key;
    return atlas;
  }

  private updateSurfaceAtlas(): Result<void, KernelError> {
    const left = this.maps[0],
      right = this.maps[1];
    if (left && right && left.settings.surfaceStrength > 0 && right.settings.surfaceStrength > 0) {
      const first = left.outputSize >= right.outputSize ? 0 : 1;
      const width = left.outputSize + right.outputSize;
      const height = Math.max(left.outputSize, right.outputSize);
      if (!this.atlas || this.atlas.width !== width || this.atlas.height !== height) {
        const result = this.assets.createTexture({
          width,
          height,
          format: TEXTURE_FORMAT_RGBA16_FLOAT,
          usage: 0x02 | 0x04,
          label: 'cloud-shadow-surface-atlas',
        });
        if (!result.ok) return result;
        this.releaseAtlas();
        this.atlas = { texture: result.value, first, width, height };
      }
      this.atlas.first = first;
    } else this.releaseAtlas();
    return ok(undefined);
  }

  private releaseAtlas(): void {
    if (this.atlas) this.assets.destroyTexture(this.atlas.texture);
    this.atlas = undefined;
  }

  private source(
    camera: CloudRgb,
    index: MapIndex,
    atmosphere: boolean,
  ): KernelStandardCloudShadow | undefined {
    const layer = this.context.layer,
      map = this.maps[index];
    if (!layer || !map) return;
    const texture = map.texture ?? map.slot?.write;
    const strength =
      index === SKY_AO
        ? 1
        : atmosphere
          ? map.settings.atmosphereStrength
          : map.settings.surfaceStrength;
    if (texture === undefined || !(strength > 0)) return;
    return { ...projectCloudMap(layer, camera, map.settings, index), strength, texture };
  }

  readonly surface: KernelStandardCloudShadowSource = (camera) => {
    if (!this.atlas) return this.source(camera, 0, false) ?? this.source(camera, 1, false);
    const first = this.source(camera, this.atlas.first, false);
    const second = this.source(camera, this.atlas.first === 0 ? 1 : 0, false);
    return first && second ? { ...first, texture: this.atlas.texture, second } : (first ?? second);
  };
  readonly atmosphere: KernelStandardCloudShadowSource = (camera, index: MapIndex = 0) =>
    this.source(camera, index, true);

  private installSurfaceAtlas(
    builder: Graph,
    targets: KernelPipelineTargets,
  ): Result<void, KernelError> {
    const atlas = this.atlas;
    if (!atlas) return ok(undefined);
    const { width, height, first } = atlas;
    const target = builder.importTexture(
      'cloud-shadow-surface-atlas',
      { format: 'rgba16float', width, height },
      () => this.atlas?.texture as TextureId,
    );
    if (!target.ok) return target;
    for (const index of [0, 1]) {
      const source = targets.extras?.[mapKey(index as MapIndex)];
      if (!source) continue;
      const size = index === first ? height : width - height;
      const pass = builder.addCopyTexturePass(`cloud-shadow-copy-${index}`, {
        source,
        destination: target.value,
        width: size,
        height: size,
        origin: () => ({ srcX: 0, srcY: 0, dstX: index === first ? 0 : height, dstY: 0 }),
      });
      if (!pass.ok) return pass;
    }
    return ok(undefined);
  }

  pack(out: Float32Array, at: number, index: number, frame: Frame): void {
    const map = this.maps[index];
    const layer = this.context.layer;
    if (!map || !layer) return;
    const projection =
      map.pending ?? projectCloudMap(layer, cloudEye(frame), map.settings, map.index);
    packProjection(out, at, projection);
  }

  private prepare(map: CloudMap, frame: Frame): void {
    const layer = this.context.layer as CloudKernelLayer;
    const current = projectCloudMap(layer, cloudEye(frame), map.settings, map.index);
    const { settings, data, phase, previous } = map;
    map.pending = current;
    packProjection(data, 0, current);
    data[32] = settings.resolution;
    data[33] = current.samples;
    data[34] = settings.strength;
    data[35] = settings.biasMeters * 0.001;
    data[36] = map.temporal ? 2 : 1;
    data[37] = +(phase === 1 || phase === 2);
    data[38] = +(phase === 1 || phase === 3);
    data[39] = 0;
    data[40] = layer.rendering.shadowTemporalNewFrameWeight;
    data[42] = settings.aperture;
    data[43] = layer.bottomMeters / settings.extentMeters;
    if (!map.temporal) return;
    const slot = this.history(map.label, settings.resolution, true);
    if (!slot.ok) return;
    map.slot = slot.value;
    if (!previous || !slot.value.historyValid) return;
    packProjection(data, 16, previous);
    const cut = (layer.rendering.shadowTemporalLightRotationCutDegrees * Math.PI) / 180;
    data[39] = +(dot(current.directionToLight, previous.directionToLight) >= Math.cos(cut));
    data[41] = +previous.anchor.some((v, i) => v !== current.anchor[i]);
    data.set(current.lightPosition, 44);
    data.set(previous.lightPosition, 48);
  }

  private installMap(
    builder: Graph,
    targets: KernelPipelineTargets,
    index: MapIndex,
  ): Result<void, KernelError> {
    const map = this.maps[index];
    if (!map) return ok(undefined);
    // Read the current slot on every replay. The graph may survive a layer replacement.
    const get = () => this.maps[index] as CloudMap;
    const { label, temporal, filters, outputSize } = map;
    const n = map.settings.resolution;
    const desc = (size: number) => ({ format: 'rgba16float' as const, width: size, height: size });
    const output = builder.importTexture(
      label,
      desc(outputSize),
      () => (get().texture ?? get().slot?.write) as TextureId,
    );
    if (!output.ok) return output;
    targets.setExtra?.(label, output.value);
    const raw =
      temporal || filters
        ? builder.createTexture(`${label}-raw`, desc(temporal ? n >> 1 : n))
        : output;
    if (!raw.ok) return raw;
    const shader = this.context.programs.raster(
      'shadow.trace',
      () =>
        [
          this.context.volumeWgsl('shadow'),
          preprocessWgslDefines(CLOUD_SHADOW_FILTER_WGSL, new Set(['CLOUD_TRACE_SHADOW'])),
          RENDER_WGSL_ASSETS['cloud/kernel/cloud-shadow-trace'],
        ].join('\n'),
      ['rgba16float'],
      undefined,
      'vs_main',
      1,
      TRACE_BINDINGS,
    );
    if (!shader.ok) return shader;
    let bindings: BindingSetId;
    const trace = builder.addRasterPass(`${label}-trace`, {
      colorAttachments: [
        { target: raw.value, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
      ],
      prepare: (frame, res) => {
        const current = get();
        this.prepare(current, frame);
        const set = res.beginBindingSet();
        this.context.bindVolume(set, res, frame, 'shadow', current.pending?.lightPosition);
        const slice = res.writeUniform(current.data);
        bindings = set.bindUniformSlice(10, slice.offset, slice.length).finish();
      },
      encode: (pass) => pass.drawFullscreen(shader.value, bindings),
    });
    if (!trace.ok) return trace;
    let source = raw.value;
    if (temporal) {
      const previous = builder.importTexture(
        `${label}-previous`,
        desc(n),
        () => get().slot?.read as TextureId,
      );
      if (!previous.ok) return previous;
      const next = filters
        ? builder.importTexture(`${label}-current`, desc(n), () => get().slot?.write as TextureId)
        : output;
      if (!next.ok) return next;
      const pass = this.filter(builder, get, source, next.value, n, 0, previous.value);
      if (!pass.ok) return pass;
      source = next.value;
    }
    for (let step = 1; step <= filters; step++) {
      const size = index === SKY_AO ? n : n >> step;
      const next =
        step === filters ? output : builder.createTexture(`${label}-reduced-${step}`, desc(size));
      if (!next.ok) return next;
      const pass = this.filter(builder, get, source, next.value, size, step);
      if (!pass.ok) return pass;
      source = next.value;
    }
    return ok(undefined);
  }

  private filter(
    builder: Graph,
    get: () => CloudMap,
    source: KernelGraphTextureHandle,
    target: KernelGraphTextureHandle,
    size: number,
    step: number,
    previous?: KernelGraphTextureHandle,
  ): Result<void, KernelError> {
    const map = get();
    const ao = map.index === SKY_AO;
    const kind = previous ? 'temporal' : ao ? 'hemisphere' : 'spatial';
    const key = `shadow.${kind}`;
    const code = () => {
      const flags = new Set<string>();
      if (previous) flags.add('CLOUD_SHADOW_TEMPORAL');
      if (ao) flags.add('CLOUD_SKY_AO');
      if (this.compute) flags.add('CLOUD_FILTER_COMPUTE');
      return (
        (this.compute ? '' : `${CLOUD_WGSL.frame}\n`) +
        preprocessWgslDefines(CLOUD_SHADOW_FILTER_WGSL, flags)
      );
    };
    const shader = this.compute
      ? this.context.programs.compute(key, code)
      : this.context.programs.raster(key, code, ['rgba16float']);
    if (!shader.ok) return shader;
    const reads = previous ? [source, previous] : [source];
    let bindings: BindingSetId;
    const prepare = (frame: Frame, res: KernelGraphFrameResources) => {
      const set: BindingSetBuilder = res.beginBindingSet();
      res.bindTexture(set, 11, source);
      if (previous || ao) {
        const slice = res.writeUniform(get().data);
        set.bindUniformSlice(10, slice.offset, slice.length);
        set.bindSampler(13, frame.postSampler);
        if (previous) res.bindTexture(set, 12, previous);
      }
      if (this.compute) res.bindTexture(set, 14, target);
      bindings = set.finish();
    };
    const name = `${map.label}-${kind}-${step}`;
    const groups = Math.ceil(size / 8);
    return this.compute
      ? builder.addComputePass(name, {
          textureReads: reads,
          textureWrites: [target],
          prepare,
          encode: (pass) => pass.dispatch(shader.value, bindings, 0, 0, groups, groups, 1),
        })
      : builder.addRasterPass(name, {
          reads,
          colorAttachments: [
            { target, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
          ],
          prepare,
          encode: (pass) => pass.drawFullscreen(shader.value, bindings),
        });
  }

  readonly feature: KernelRenderFeature<Frame> = {
    name: CLOUD_KERNEL_SHADOW_FEATURE,
    stage: 'before-shadow',
    enabled: false,
    topologyKey: () => this.key,
    install: (builder, targets) => {
      for (const index of MAP_INDICES) {
        const result = this.installMap(builder, targets, index);
        if (!result.ok) return result;
      }
      const primary = targets.extras?.['cloud-shadow-0'];
      if (primary !== undefined) targets.setExtra?.('kernel.cloud.shadow-map', primary);
      return this.installSurfaceAtlas(builder, targets);
    },
    onFrameSubmitted: () => {
      for (const map of this.maps)
        if (map?.pending) {
          map.previous = map.pending;
          map.pending = undefined;
          if (map.temporal) map.phase = (map.phase + 1) % 4;
        }
    },
    onFrameDiscarded: () => {
      for (const map of this.maps) if (map) map.pending = undefined;
    },
  };
  dispose(): void {
    this.releaseAtlas();
    for (const index of MAP_INDICES) this.release(index);
  }
}
