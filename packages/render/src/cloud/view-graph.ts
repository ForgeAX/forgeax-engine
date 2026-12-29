import {
  type BindingSetBuilder,
  type BindingSetId,
  type KernelBindGroupLayoutEntry,
  type KernelColorTargetDesc,
  type KernelError,
  type KernelGraphColorAttachment,
  type KernelGraphFrameResources,
  type KernelGraphTextureHandle,
  type KernelGraphTextureRef,
  type KernelPipelineTargets,
  type KernelRenderGraphBuilderLike,
  type KernelStandardPipelineFrame,
  kernelErr,
  ok,
  type Result,
  type SamplerId,
  SkyPass,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import { CLOUD_KERNEL_FEATURE, type CloudKernelLayer } from './kernel-types';
import {
  type CloudTraceVariant,
  cloudAerialWgsl,
  cloudComposeWgsl,
  cloudDepthWgsl,
  cloudReconstructWgsl,
  cloudTraceWgsl,
  cloudVolumeWgsl,
} from './kernel-wgsl';
import type { CloudLighting } from './lighting';
import {
  cloudFogLayout,
  cloudLightingKey,
  cloudLightingLayout,
  type LightingBindings,
} from './lighting/wgsl';
import type { CloudResources } from './programs';
import type { CloudPlan, CloudViewHistory } from './tracing/history';
import type { CloudExtent } from './tracing/view';

type Frame = KernelStandardPipelineFrame;
type Builder = KernelRenderGraphBuilderLike<Frame>;
type Texture = KernelGraphTextureHandle;

const LANE = 'rgba16float';
const COLOR_DEPTH = [LANE, LANE] as const;
const COLOR_DEPTH_CLOSEST = [LANE, LANE, LANE] as const;
const CHANNELS = ['color', 'depth', 'closest'] as const;

function transient(builder: Builder, name: string, format: GPUTextureFormat, size: CloudExtent) {
  return builder.createTexture(name, { format, width: size[0], height: size[1] });
}

function colorWrite(target: Texture): KernelGraphColorAttachment<Frame> {
  return { target, loadOp: 'clear', storeOp: 'store' };
}

function storage(binding: number, format: GPUTextureFormat = LANE): KernelBindGroupLayoutEntry {
  return { binding, storageTexture: { access: 'write-only', format } };
}

function writesScene(targets: KernelPipelineTargets): KernelGraphColorAttachment<Frame> {
  const scene = targets.currentColor ?? targets.sceneColor;
  return targets.msaaColor
    ? { target: targets.msaaColor, resolveTarget: scene, loadOp: 'load', storeOp: 'auto' }
    : { target: scene, loadOp: 'load', storeOp: 'store' };
}

export function cloudSceneTarget(
  format: GPUTextureFormat,
  holdout: boolean,
): KernelColorTargetDesc {
  return {
    format,
    blendState: {
      color: { operation: 'add', srcFactor: 'one', dstFactor: 'src-alpha' },
      alpha: { operation: 'add', srcFactor: 'zero', dstFactor: holdout ? 'src-alpha' : 'one' },
    },
  };
}

/** A graph instance describes one topology, potentially reused by multiple cameras.
 * All per-view references below are rebound by the graph at the start of execution. */
export class CloudViewGraph {
  private readonly formats: readonly GPUTextureFormat[];
  private readonly sceneTarget: KernelColorTargetDesc;
  private readonly sampleCount: 1 | 4;
  private view: ReturnType<CloudViewHistory['prepare']>;
  private frameSlice: { readonly offset: number; readonly length: number } | undefined;

  constructor(
    private readonly builder: Builder,
    private readonly targets: KernelPipelineTargets,
    private readonly gpu: CloudResources,
    private readonly lighting: CloudLighting,
    private readonly history: CloudViewHistory,
    private readonly plan: CloudPlan,
    hdrFormat: GPUTextureFormat,
  ) {
    this.formats = plan.minMax ? COLOR_DEPTH_CLOSEST : COLOR_DEPTH;
    this.sampleCount = targets.msaaColor ? 4 : 1;
    this.sceneTarget = cloudSceneTarget(targets.hdrFormat ?? hdrFormat, this.layer.holdout);
  }

  private get layer(): CloudKernelLayer {
    return this.gpu.layer as CloudKernelLayer;
  }

  private begin = (frame: Frame): boolean => {
    this.frameSlice = undefined;
    this.view = this.gpu.layer ? this.history.prepare(frame, this.gpu.layer, this.plan) : undefined;
    return this.view !== undefined;
  };

  private active = (): boolean => this.view !== undefined;

  private set(resources: KernelGraphFrameResources): BindingSetBuilder {
    this.frameSlice ??= resources.writeUniform(
      (this.view as NonNullable<typeof this.view>).uniforms.bytes,
    );
    const slice = this.frameSlice;
    const set = resources.beginBindingSet();
    set.bindUniformSlice(0, slice.offset, slice.length);
    return set;
  }

  private complete(): void {
    if (this.view?.pending) this.view.pending.drawn = true;
  }

  private reduceDepth(
    kind: 'checker' | 'half' | 'quarter',
    input: KernelGraphTextureRef,
    size: CloudExtent,
  ): Result<Texture, KernelError> {
    const { builder, gpu } = this;
    const checker = kind === 'checker';
    const name = checker
      ? SkyPass.cloudDepthChecker
      : kind === 'half'
        ? SkyPass.cloudDepthHalf
        : SkyPass.cloudDepthQuarter;
    const output = transient(builder, name, checker ? 'depth32float' : 'rg16float', size);
    if (!output.ok) return output;
    const program = gpu.register(name, () => ({
      code: cloudDepthWgsl(kind),
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      layoutFamilyId: 0,
      colorFormats: checker ? [] : ['rg16float'],
      ...(checker
        ? {
            depthStencil: {
              format: 'depth32float',
              depthWriteEnabled: true,
              depthCompare: 'always',
            } as const,
          }
        : {}),
    }));
    if (!program.ok) return program;
    let bindings: BindingSetId;
    const pass = builder.addRasterPass(name, {
      reads: [input],
      colorAttachments: checker ? [] : [colorWrite(output.value)],
      ...(checker
        ? { depthAttachment: { target: output.value, loadOp: 'clear', storeOp: 'store' } as const }
        : {}),
      prepare: (_frame, resources) => {
        const set = resources.beginBindingSet();
        resources.bindTexture(set, 1, input);
        bindings = set.finish() as BindingSetId;
      },
      encode: (encoder) => encoder.drawFullscreen(program.value, bindings),
    });
    return pass.ok ? output : pass;
  }

  private prepareDepth(source: KernelGraphTextureRef): Result<KernelGraphTextureRef, KernelError> {
    const { scene, mode, trace } = this.plan.layout;
    if (mode !== 0 && mode !== 1) return ok(source);
    const half: CloudExtent = [Math.ceil(scene[0] / 2), Math.ceil(scene[1] / 2)];
    if (!this.plan.minMax) return this.reduceDepth('checker', source, half);
    const first = this.reduceDepth('half', source, half);
    return first.ok ? this.reduceDepth('quarter', first.value, trace) : first;
  }

  private emptySpace(): Result<Texture, KernelError> {
    const { builder, gpu } = this;
    const target = transient(builder, SkyPass.cloudEmptySpace, 'r16float', [32, 32]);
    if (!target.ok) return target;
    const program = gpu.compute(
      'empty-space',
      () => cloudVolumeWgsl(this.layer.material, 'empty'),
      [storage(5, 'r16float')],
    );
    if (!program.ok) return program;
    let bindings: BindingSetId;
    const pass = builder.addComputePass(SkyPass.cloudEmptySpace, {
      textureWrites: [target.value],
      when: this.plan.layout.reconstruct ? this.active : this.begin,
      prepare: (_frame, resources) => {
        const set = this.set(resources);
        resources.bindTexture(set, 5, target.value);
        gpu.bindMaterial(set, resources, this.layer);
        bindings = set.finish() as BindingSetId;
      },
      encode: (encoder) => encoder.dispatch(program.value, bindings, 0, 0, 32, 32, 1),
    });
    return pass.ok ? target : pass;
  }

  private trace(
    source: KernelGraphTextureRef,
    outputs: readonly Texture[],
  ): Result<void, KernelError> {
    const { gpu, builder, targets, plan } = this;
    const lighting = this.lighting;
    const empty = plan.emptySpace ? this.emptySpace() : undefined;
    if (empty && !empty.ok) return empty;
    const variant: CloudTraceVariant = {
      compute: plan.rasterReason === undefined,
      minMax: plan.minMax,
      emptySpace: plan.emptySpace,
      direct: plan.layout.mode === 'direct' && outputs.length === 0,
    };
    const reads = [source, ...lighting.reads(targets)];
    const layout: KernelBindGroupLayoutEntry[] = [
      { binding: 1, texture: { sampleType: variant.minMax ? 'float' : 'depth' } },
      { binding: 2, texture: { sampleType: 'float' } },
      ...cloudLightingLayout('main', targets),
    ];
    if (empty) {
      reads.push(empty.value);
      layout.push({ binding: 3, texture: { sampleType: 'float' } });
    }
    if (variant.compute) {
      for (let i = 0; i < outputs.length; i++) layout.push(storage(5 + i));
    }
    const stage = variant.compute ? 'compute' : variant.direct ? 'direct' : 'raster';
    const key = `trace.${stage}.${+variant.minMax}.${+variant.emptySpace}.${cloudLightingKey(targets)}`;
    const code = () => cloudTraceWgsl(this.layer.material, variant, targets);
    const program = variant.compute
      ? gpu.compute(key, code, layout)
      : variant.direct
        ? gpu.raster(
            `${key}.${this.sampleCount}.${this.sceneTarget.format}.${+this.layer.holdout}`,
            code,
            [],
            [this.sceneTarget],
            'vs_main',
            this.sampleCount,
            layout,
          )
        : gpu.raster(key, code, this.formats, undefined, 'vs_main', 1, layout);
    if (!program.ok) return program;

    let bindings: BindingSetId;
    const when = plan.layout.reconstruct || empty ? this.active : this.begin;
    const prepare = (frame: Frame, resources: KernelGraphFrameResources) => {
      const set = this.set(resources);
      resources.bindTexture(set, 1, source);
      set.bindTexture(2, this.layer.blueNoise ?? frame.defaultWhiteTexture);
      if (empty) resources.bindTexture(set, 3, empty.value);
      if (variant.compute) {
        for (let i = 0; i < outputs.length; i++)
          resources.bindTexture(set, 5 + i, outputs[i] as Texture);
      }
      lighting.bind(set, resources, frame, targets);
      gpu.bindMaterial(set, resources, this.layer);
      bindings = set.finish() as BindingSetId;
    };

    if (variant.compute) {
      const [width, height] = plan.layout.trace;
      return builder.addComputePass(SkyPass.cloudTrace, {
        textureReads: reads,
        textureWrites: outputs,
        when,
        prepare,
        encode: (encoder) =>
          encoder.dispatch(
            program.value,
            bindings,
            0,
            0,
            Math.ceil(width / 8),
            Math.ceil(height / 8),
            1,
          ),
      });
    }
    return builder.addRasterPass(SkyPass.cloudTrace, {
      reads,
      colorAttachments: variant.direct ? [writesScene(targets)] : outputs.map(colorWrite),
      when,
      prepare,
      encode: (encoder) => {
        encoder.drawFullscreen(program.value, bindings);
        if (variant.direct) this.complete();
      },
    });
  }

  /** SkyAtmosphere.usf uses the original depth witness for both cloud colors.
   * The direct path blends only after AP. VRT reconstruction receives new
   * colors and retains the original depth texture without an extra copy. */
  private aerialPerspective(
    lanes: readonly Texture[],
    layout: LightingBindings,
  ): Result<readonly Texture[], KernelError> {
    const { targets, gpu, builder, plan, lighting } = this;
    const direct = plan.layout.mode === 'direct';
    const samples = direct ? this.sampleCount : 1;
    const key = `aerial.${cloudLightingKey(targets, 'aerial')}.${+plan.minMax}.${direct ? this.sceneTarget.format : LANE}.${samples}.${+direct}.${+this.layer.holdout}`;
    const program = gpu.register(key, () => {
      const bindings: KernelBindGroupLayoutEntry[] = [
        { binding: 0, buffer: { type: 'uniform' } },
        ...lanes.map((_, index) => ({
          binding: 1 + index,
          texture: { sampleType: 'float' as const },
        })),
        { binding: 4, texture: { sampleType: 'float' } },
        ...layout.layout,
      ];
      return {
        code: cloudAerialWgsl(targets, plan.minMax),
        layoutFamilyId: 0,
        vertexEntryPoint: 'vs_main',
        fragmentEntryPoint: 'fs_main',
        ...(direct
          ? { colorTargets: [this.sceneTarget] }
          : { colorFormats: plan.minMax ? [LANE, LANE] : [LANE] }),
        sampleCount: samples,
        bindGroupLayouts: [bindings.map((entry) => ({ ...entry, visibility: 2 }))],
      };
    });
    if (!program.ok) return program;
    const result = [...lanes];
    const attachments: KernelGraphColorAttachment<Frame>[] = [];
    if (direct) attachments.push(writesScene(targets));
    else {
      for (const i of plan.minMax ? [0, 2] : [0]) {
        const output = transient(builder, `cloud.aerial.${CHANNELS[i]}`, LANE, plan.layout.trace);
        if (!output.ok) return output;
        attachments.push(colorWrite(output.value));
        result[i] = output.value;
      }
    }
    let bindings: BindingSetId;
    const pass = builder.addRasterPass(SkyPass.cloudAerialPerspective, {
      reads: [...lanes, ...layout.textures.values()],
      colorAttachments: attachments,
      when: this.active,
      prepare: (frame, resources) => {
        const set = this.set(resources);
        for (const [index, lane] of lanes.entries()) resources.bindTexture(set, index + 1, lane);
        set.bindTexture(4, this.layer.blueNoise ?? frame.defaultWhiteTexture);
        lighting.bind(set, resources, frame, targets, undefined, layout);
        bindings = set.finish() as BindingSetId;
      },
      encode: (encoder) => {
        encoder.drawFullscreen(program.value, bindings);
        if (direct) this.complete();
      },
    });
    return pass.ok ? ok(result) : pass;
  }

  private traceLanes(
    source: KernelGraphTextureRef,
    aerial: LightingBindings | undefined,
  ): Result<readonly Texture[], KernelError> {
    const lanes: Texture[] = [];
    for (let i = 0; i < this.formats.length; i++) {
      const lane = transient(
        this.builder,
        `cloud.trace.${CHANNELS[i]}`,
        LANE,
        this.plan.layout.trace,
      );
      if (!lane.ok) return lane;
      lanes.push(lane.value);
    }
    const trace = this.trace(source, lanes);
    if (!trace.ok) return trace;
    return aerial ? this.aerialPerspective(lanes, aerial) : ok(lanes);
  }

  private reconstruct(
    source: KernelGraphTextureRef,
    trace: readonly Texture[],
    sampler: SamplerId,
  ): Result<readonly Texture[], KernelError> {
    const { builder, gpu, plan } = this;
    const shader = gpu.raster(
      `reconstruct.${+plan.minMax}`,
      () => cloudReconstructWgsl(plan.minMax),
      this.formats,
    );
    if (!shader.ok) return shader;
    const reads: Texture[] = [];
    const writes: Texture[] = [];
    for (let i = 0; i < trace.length; i++) {
      for (const side of ['read', 'write'] as const) {
        const imported = builder.importTexture(
          `cloud.history.${CHANNELS[i]}.${side}`,
          { format: LANE },
          (frame) => {
            // Imported resources are resolved in order before graph predicates. A failed
            // allocation disables the entire view, and no attachment is bound or written.
            if (i === 0 && side === 'read') this.begin(frame);
            return this.view?.slots[i]?.[side] ?? (0 as TextureId);
          },
        );
        if (!imported.ok) return imported;
        (side === 'read' ? reads : writes).push(imported.value);
      }
    }
    let bindings: BindingSetId;
    const pass = builder.addRasterPass(SkyPass.cloudReconstruction, {
      reads: plan.minMax ? [...trace, ...reads] : [source, ...trace, ...reads],
      colorAttachments: writes.map(colorWrite),
      when: this.active,
      prepare: (_frame, resources) => {
        const set = this.set(resources);
        if (!plan.minMax) resources.bindTexture(set, 1, source);
        resources.bindTexture(set, 2, trace[0] as Texture);
        resources.bindTexture(set, 3, trace[1] as Texture);
        resources.bindTexture(set, 4, reads[0] as Texture);
        resources.bindTexture(set, 5, reads[1] as Texture);
        set.bindSampler(6, sampler);
        if (plan.minMax) {
          resources.bindTexture(set, 7, trace[2] as Texture);
          resources.bindTexture(set, 8, reads[2] as Texture);
        }
        bindings = set.finish() as BindingSetId;
      },
      encode: (encoder) => encoder.drawFullscreen(shader.value, bindings),
    });
    return pass.ok ? ok(writes) : pass;
  }

  private compose(
    depth: KernelGraphTextureRef,
    waterDepth: KernelGraphTextureRef | undefined,
    lanes: readonly Texture[],
    sampler: SamplerId,
    backdrop?: Texture,
  ): Result<void, KernelError> {
    const { targets, gpu, builder, plan, lighting } = this;
    const refraction = backdrop !== undefined;
    const sampleCount = refraction ? 1 : this.sampleCount;
    const target = backdrop ? cloudSceneTarget(backdrop.format, false) : this.sceneTarget;
    const msaaDepth =
      sampleCount === 4 &&
      depth.kind === 'graph-texture-view' &&
      depth.texture === targets.sceneDepth;
    const water = !!waterDepth;
    const variant = { msaaDepth, water, minMax: plan.minMax, refraction };
    const reads = [depth, ...lanes, ...lighting.fogReads(targets)];
    if (waterDepth) reads.push(waterDepth);
    const shader = gpu.register(
      `compose.${target.format}.${sampleCount}.${+msaaDepth}.${+water}.${+refraction}.${+plan.minMax}.${+this.layer.holdout}.${cloudLightingKey(targets)}`,
      () => {
        const bindings: KernelBindGroupLayoutEntry[] = [
          { binding: 0, buffer: { type: 'uniform' } },
          { binding: 1, texture: { sampleType: 'depth', multisampled: msaaDepth } },
          { binding: 2, texture: { sampleType: 'float' } },
          { binding: 3, texture: { sampleType: 'float' } },
          { binding: 4, sampler: { type: 'filtering' } },
          ...cloudFogLayout(targets),
        ];
        if (plan.minMax) bindings.push({ binding: 5, texture: { sampleType: 'float' } });
        if (water) bindings.push({ binding: 6, texture: { sampleType: 'depth' } });
        return {
          code: cloudComposeWgsl(variant, targets),
          vertexEntryPoint: 'vs_main',
          fragmentEntryPoint: 'fs_main',
          layoutFamilyId: 0,
          colorTargets: [target],
          sampleCount,
          bindGroupLayouts: [bindings.map((entry) => ({ ...entry, visibility: 2 }))],
        };
      },
    );
    if (!shader.ok) return shader;
    let bindings: BindingSetId;
    return builder.addRasterPass(refraction ? SkyPass.cloudRefraction : SkyPass.cloudResolve, {
      reads,
      colorAttachments: [
        backdrop ? { target: backdrop, loadOp: 'load', storeOp: 'store' } : writesScene(targets),
      ],
      when: this.active,
      prepare: (frame, resources) => {
        const set = this.set(resources);
        resources.bindTexture(set, 1, depth);
        resources.bindTexture(set, 2, lanes[0] as Texture);
        resources.bindTexture(set, 3, lanes[1] as Texture);
        set.bindSampler(4, sampler);
        if (plan.minMax) resources.bindTexture(set, 5, lanes[2] as Texture);
        if (waterDepth) resources.bindTexture(set, 6, waterDepth);
        lighting.bindFog(set, resources, frame, targets);
        bindings = set.finish() as BindingSetId;
      },
      encode: (encoder) => {
        encoder.drawFullscreen(shader.value, bindings);
        if (!refraction) this.complete();
      },
    });
  }

  private compositionDepth(mainDepth: KernelGraphTextureRef): KernelGraphTextureRef {
    const targets = this.targets;
    return this.sampleCount === 4 &&
      targets.sceneDepth &&
      !('usesMsaaCenterDepthOnly' in targets && targets.usesMsaaCenterDepthOnly)
      ? this.builder.view(targets.sceneDepth, { aspect: 'depth-only' })
      : mainDepth;
  }

  prepare(backdrop?: Texture): Result<() => Result<void, KernelError>, KernelError> {
    const builder = this.builder;
    const targets = this.targets;
    const plan = this.plan;
    const resolved = targets.resolvedDepth ?? targets.extras?.resolvedDepth;
    const scene = resolved ?? targets.sceneDepth;
    if (!scene || (this.sampleCount === 4 && !resolved)) {
      return kernelErr(
        'kernel-capability-unsupported',
        CLOUD_KERNEL_FEATURE,
        'single-sample opaque depth for cloud tracing',
        'provide the shared resolved depth',
      );
    }
    const mainDepth = builder.view(scene, { aspect: 'depth-only' });
    // VolumetricCloudRendering.cpp:2738,2952. The per-pixel path runs
    // alongside scene composition, using the current scene depth including SLW.
    const aerial = this.lighting.prepareAerial(targets);
    if (plan.layout.mode === 'direct')
      return ok(() => {
        if (!aerial) return this.trace(mainDepth, []);
        const result = this.traceLanes(mainDepth, aerial);
        return result.ok ? ok(undefined) : result;
      });
    const water = targets.extras?.['cloud-water-depth'];
    const waterDepth = water ? builder.view(water, { aspect: 'depth-only' }) : undefined;
    const source = this.prepareDepth(waterDepth ?? mainDepth);
    if (!source.ok) return source;

    const sampler = this.gpu.linearSampler();
    if (!sampler.ok) return sampler;
    const traced = this.traceLanes(source.value, aerial);
    if (!traced.ok) return traced;
    const result = plan.layout.reconstruct
      ? this.reconstruct(source.value, traced.value, sampler.value)
      : traced;
    if (!result.ok) return result;
    if (backdrop) {
      const refraction = this.compose(
        waterDepth ?? mainDepth,
        undefined,
        result.value,
        sampler.value,
        backdrop,
      );
      if (!refraction.ok) return refraction;
    }
    const depth = this.compositionDepth(mainDepth);
    return ok(() => this.compose(depth, waterDepth, result.value, sampler.value));
  }
}
