import type { Buffer, RhiError, Sampler } from '@forgeax/engine-rhi';
import { materialShaderVariantsWithAxis } from '@forgeax/engine-shader';
import { ok } from '@forgeax/engine-types';
import type { RendererGenerationFence } from '../assembly/renderer-frame-transaction';
import { ResidencyLifetime } from '../device/residency-lifetime';
import type { StandardExactDiffuseGi, StandardLiteReflections } from '../pipeline/standard-profile';
import type { RenderResourceScope } from '../publication/resource-scope';
import type { RenderSystemInternals } from '../record/render-context';
import type { LightSnapshot } from '../render-system-extract';
import type { PersistentGpuDrivenState } from '../scene/render-scene';
import { recordContext } from '../world/view-record-context';
import { createRayDiffuseComposite } from './diffuse-composite';
import { prepareSurfaceMaterialTextures } from './material-residency';
import { packLights } from './path-input';
import { createSubmittedRayPathTracer, RAY_PATH_STRIDE, type RayPathTracer } from './path-tracer';
import { createOwnedBuffers, inspectRhiError, rayPreparationError } from './prepare-pipeline';
import { requirePublishedKernel } from './published-kernel';
import { createRasterRayGenerator } from './raster-source';
import { createRayReflectionComposite } from './reflections-composite';
import {
  prepareRendererDiffuseReconstruction,
  type RendererDiffuseReconstruction,
} from './renderer-diffuse-reconstruction';
import { rayReferenceFailure } from './scene';
import { type RaySceneEdit, RaySceneProjection } from './scene-retained';
import type { VisibleSurfaceProjection } from './visible-surface';

export interface PreparedRayReflections {
  readonly settings: StandardLiteReflections;
  readonly rays: Buffer;
  readonly sample: Buffer;
  readonly transport: RayPathTracer;
  readonly generate: Extract<ReturnType<typeof createRasterRayGenerator>, { ok: true }>['value'];
  readonly composite: Extract<
    Awaited<ReturnType<typeof createRayReflectionComposite>>,
    { ok: true }
  >['value'];
  readonly reconstruction?: RendererDiffuseReconstruction;
  writeSample(): void;
}

type TexturePreparation = Extract<
  ReturnType<typeof prepareSurfaceMaterialTextures>,
  { ok: true }
>['value'];

interface RayDiffuseFrameInput {
  readonly runtime: RenderSystemInternals;
  readonly scene: PersistentGpuDrivenState;
  readonly sourceScope: RenderResourceScope;
  readonly lights: readonly LightSnapshot[];
  readonly sampler: Sampler;
  readonly profile: StandardExactDiffuseGi;
  /** The frame's visible-surface addresses; raster rays resolve rows through them. */
  readonly visibleSurface: VisibleSurfaceProjection;
  readonly width: number;
  readonly height: number;
}

export interface RayDiffuseInspection {
  readonly state: 'preparing' | 'ready' | 'failed';
  readonly generation: number;
  readonly submittedFrames: number;
  readonly pixelCount: number;
  readonly error?: Pick<RhiError, 'code' | 'expected' | 'hint' | 'detail'>;
  readonly reconstruction?: ReturnType<RendererDiffuseReconstruction['inspect']>;
  /** Lite reflections denoise history, present when they are reconstructed. */
  readonly reflectionReconstruction?: ReturnType<RendererDiffuseReconstruction['inspect']>;
}

/** A frozen content snapshot; the ordinary graph supplies this frame's G-buffer/View. */
export interface PreparedRayDiffuse {
  readonly generation: number;
  readonly fence: RendererGenerationFence;
  readonly pixelCount: number;
  readonly records: Buffer;
  readonly recordBytes: number;
  readonly rays: Buffer;
  readonly sample: Buffer;
  readonly textures: readonly TexturePreparation[];
  readonly transport: RayPathTracer;
  readonly generate: Extract<ReturnType<typeof createRasterRayGenerator>, { ok: true }>['value'];
  readonly composite: Extract<
    Awaited<ReturnType<typeof createRayDiffuseComposite>>,
    { ok: true }
  >['value'];
  readonly reconstruction?: RendererDiffuseReconstruction;
  /** Lite reflections: world specular lane sharing this content snapshot. */
  readonly reflections?: PreparedRayReflections;
  /** Upload the seed/sample index for this attempted frame. Failed submits do not advance it. */
  writeSample(): void;
  track(completed: Promise<unknown>): void;
  commit(): void;
  /** Transfer this live allocation to a new content fence after a stable-shape scene edit. */
  refresh(fence: RendererGenerationFence, edit: RaySceneEdit): PreparedRayDiffuse;
  retire(): void;
}

/** Renderer-owned preparation. A static sequence never invalidates by frame number.
 * UE LumenSceneRendering owns scene work outside view tracing; this exact-query
 * reference uses the same separation without claiming UE cache/gather behavior. */
export class RendererRayDiffuse {
  readonly #scene = new RaySceneProjection();
  #input: RayDiffuseFrameInput | undefined;
  #key = '';
  #configuration = '';
  #generation = 0;
  #pending = false;
  #ready: PreparedRayDiffuse | undefined;
  #error: RhiError | undefined;
  #disposed = false;
  #submitted = 0;

  get ready(): PreparedRayDiffuse | undefined {
    const ready = this.#ready;
    return ready?.fence.currentGeneration() === ready?.generation ? ready : undefined;
  }

  inspect(): RayDiffuseInspection {
    return {
      state: this.#error ? 'failed' : this.ready ? 'ready' : 'preparing',
      generation: this.#generation,
      submittedFrames: this.#submitted,
      pixelCount: this.#input ? this.#input.width * this.#input.height : 0,
      ...(this.ready?.reconstruction === undefined
        ? {}
        : { reconstruction: this.ready.reconstruction.inspect() }),
      ...(this.ready?.reflections?.reconstruction === undefined
        ? {}
        : { reflectionReconstruction: this.ready.reflections.reconstruction.inspect() }),
      ...(this.#error === undefined ? {} : { error: inspectRhiError(this.#error) }),
    };
  }

  #signature(input = this.#input, content = true): string {
    if (input === undefined) return '';
    const lights = packLights(input.lights);
    return JSON.stringify([
      recordContext(input.runtime).deviceScope.generation,
      content ? input.scene.retained?.revision : undefined,
      input.sourceScope.identity,
      input.width,
      input.height,
      input.runtime.standardProfile?.diffuseGi,
      // Shadow/camera-derived fields do not change transport light inputs.
      lights.ok ? [...lights.value] : lights.error,
    ]);
  }

  prepare(input: RayDiffuseFrameInput): void {
    if (this.#disposed) return;
    const previous = this.#input;
    const sceneChanged =
      previous?.scene.scene !== input.scene.scene ||
      previous?.scene.retained?.identity !== input.scene.retained?.identity ||
      previous?.runtime.device !== input.runtime.device;
    this.#input = input;
    let key: string;
    let configuration: string;
    try {
      key = this.#signature();
      configuration = this.#signature(input, false);
    } catch (cause) {
      this.#fail(input.runtime, cause);
      return;
    }
    if (sceneChanged || key !== this.#key) {
      this.#generation++;
      const compatible = this.#configuration === configuration;
      this.#key = key;
      this.#configuration = configuration;
      this.#error = undefined;
      this.#submitted = 0;
      try {
        if (!sceneChanged && this.#ready !== undefined && compatible && this.#refresh(input))
          return;
      } catch (cause) {
        this.#fail(input.runtime, cause);
        return;
      }
      this.#ready?.retire();
      this.#ready = undefined;
      this.#error = undefined;
      this.#submitted = 0;
    }
    if (this.#pending || this.#ready || this.#error) return;
    this.#pending = true;
    const generation = this.#generation;
    const fence = this.#fence();
    void this.#build(input, fence)
      .then(
        (candidate) => {
          if (fence.currentGeneration() === generation) this.#ready = candidate;
          else candidate.retire();
        },
        (cause) => {
          if (fence.currentGeneration() === generation) this.#fail(input.runtime, cause);
        },
      )
      .finally(() => {
        this.#pending = false;
      });
  }

  #fence(): RendererGenerationFence {
    const generation = this.#generation;
    return {
      capturedGeneration: generation,
      currentGeneration: () => {
        if (this.#disposed || this.#generation !== generation) return -1;
        try {
          return this.#signature() === this.#key ? generation : -1;
        } catch {
          return -1;
        }
      },
    };
  }

  #refresh(input: RayDiffuseFrameInput): boolean {
    const retained = input.scene.retained;
    if (
      retained === undefined ||
      this.#ready === undefined ||
      this.#ready.textures.some((texture) => !texture.current())
    )
      return false;
    this.#scene.sync(retained, input.sourceScope, input.visibleSurface);
    const edit = this.#scene.edit;
    if (edit === undefined) return false;
    this.#ready = this.#ready.refresh(this.#fence(), edit);
    return true;
  }

  #fail(runtime: RenderSystemInternals, cause: unknown): void {
    this.#ready?.retire();
    this.#ready = undefined;
    this.#scene.reset();
    this.#error = rayPreparationError(
      'a complete, current rigid scene and published materials for reference diffuse GI',
      'inspect the GI preparation cause and repair its producer before retrying the changed scene',
      'ray-diffuse-preparation',
      cause,
    );
    runtime.errorRegistry.fire(this.#error);
  }

  async #build(
    input: RayDiffuseFrameInput,
    fence: RendererGenerationFence,
  ): Promise<PreparedRayDiffuse> {
    const { runtime, width, height, profile } = input;
    const device = runtime.device;
    const shaders = runtime.shaderRegistry;
    const compile = runtime.createShaderModule;
    if (shaders === undefined || compile === undefined)
      throw new Error(
        'reference diffuse GI requires the ordinary shader registry and compiler adapter',
      );
    const pixelCount = width * height;
    if (!Number.isInteger(pixelCount) || pixelCount < 1 || pixelCount > 262144)
      throw new Error('reference diffuse GI requires 1..262144 internal texels');
    const retained = input.scene.retained;
    if (retained === undefined)
      throw new Error('reference diffuse GI requires the complete retained scene');
    // The surface layout is the frame's own: rows written by the raster pass
    // resolve through exactly these addresses. Copied before the first await.
    const projected = this.#scene.sync(retained, input.sourceScope, input.visibleSurface);
    if (projected.surfaces.records.byteLength === 0)
      throw new Error('no admitted receiver records');
    const entries = [...shaders.entries()];

    const transportPublication = [...shaders.materialShaderManifestEntries()].find(
      (entry) => entry.identifier === 'forgeax::engine-ray-path-tracer',
    );
    const transportVariant = (lut: boolean) =>
      transportPublication === undefined
        ? undefined
        : materialShaderVariantsWithAxis(
            transportPublication,
            'DIRECT_DFG_LUT_AVAILABLE',
            lut,
          ).next().value;
    const transportSource = transportVariant(false)?.composedWgsl;
    if (transportSource === undefined)
      throw new Error('reference diffuse GI requires the published fit path-tracer variant');
    const transportLutSource = transportVariant(true)?.composedWgsl;
    const rasterSource = requirePublishedKernel(
      entries,
      'generateRasterRays',
      'standard-gbuffer/2',
    );
    const compositeSource = requirePublishedKernel(entries, 'fs_ray_diffuse', 'standard-gbuffer/2');
    const buffers = createOwnedBuffers(device, '');
    const textures: TexturePreparation[] = [];
    let transport: RayPathTracer | undefined;
    let reflectionTransport: RayPathTracer | undefined;
    const destroy = () => {
      transport?.dispose();
      reflectionTransport?.dispose();
      buffers.destroy();
      for (const texture of textures) void texture.release();
    };
    const buffer = (label: string, size: number, usage: number): Buffer =>
      buffers.make(label, size, usage);
    const compileKernel = async (label: string, entryPoint: string) =>
      (
        await compile(device, {
          label,
          code: requirePublishedKernel(entries, entryPoint, 'standard-gbuffer/2'),
        })
      ).unwrap();
    try {
      const recordBytes = projected.surfaces.records.byteLength;
      const records = buffer('ray-diffuse.records', recordBytes, 128 | 8);
      const rays = buffer('ray-diffuse.initial-rays', pixelCount * RAY_PATH_STRIDE, 128 | 8);
      const sample = buffer('ray-diffuse.sample', 16, 64 | 8);
      device.queue.writeBuffer(records, 0, projected.surfaces.records).unwrap();
      for (const material of projected.materials) {
        const world = input.sourceScope;
        if (world === undefined) throw new Error('missing transport material World');
        const selected = material.snapshot.materialSurfacePrograms?.['ray-hit'];
        if (selected === undefined)
          return rayReferenceFailure('material has no accepted ray program').unwrap();
        const shader = shaders.findMaterialArtifact(selected.programKey).unwrap();
        textures.push(
          prepareSurfaceMaterialTextures(
            runtime.gpuStore,
            input.sampler,
            shader.paramSchema,
            world,
            material.snapshot,
          ).unwrap(),
        );
      }
      // Offscreen texture uploads can advance residency during synchronous
      // preparation. Capture that settled epoch before the first asynchronous compile.
      this.#key = this.#signature();
      const rasterModule = (
        await compile(device, { label: 'ray-diffuse.generate', code: rasterSource })
      ).unwrap();
      const compositeModule = (
        await compile(device, { label: 'ray-diffuse.composite', code: compositeSource })
      ).unwrap();
      const generate = createRasterRayGenerator(device, rasterModule).unwrap();
      const composite = (
        await createRayDiffuseComposite(
          device,
          compositeModule,
          profile.reconstruction === undefined ? 'raw' : 'reconstructed',
        )
      ).unwrap();
      const transportFor = async (rayBuffer: Buffer, seed: number) =>
        (
          await createSubmittedRayPathTracer(device, compile, {
            kernel: transportSource,
            ...(transportLutSource === undefined ? {} : { kernelLut: transportLutSource }),
            deviceScope: recordContext(runtime).deviceScope,
            scene: projected.scene,
            shaders,
            lights: input.lights,
            settings: { ...profile, seed, width, height, rayBuffer },
            generationFence: fence,
            materials: projected.materials.map((material, id) => ({
              id,
              snapshot: material.snapshot,
            })),
            resolveTexture: (id, parameter) => {
              const value = textures[id]?.textures.get(parameter);
              if (value === undefined)
                throw new Error(`missing accepted texture ${id}:${parameter}`);
              return ok(value);
            },
          })
        ).unwrap();
      transport = await transportFor(rays, profile.seed);
      const lifetime = new ResidencyLifetime(destroy);
      let samples = 0;
      const reconstruction =
        profile.reconstruction === undefined
          ? undefined
          : prepareRendererDiffuseReconstruction(
              device,
              await compileKernel('ray-diffuse.reconstruct', 'reconstructDiffuse'),
              pixelCount,
              profile.reconstruction,
              buffer,
              () => samples,
            );
      const reflectionProfile = profile.reflections;
      let reflections: PreparedRayReflections | undefined;
      if (reflectionProfile !== undefined) {
        const reflRays = buffer(
          'ray-reflection.initial-rays',
          pixelCount * RAY_PATH_STRIDE,
          128 | 8,
        );
        const reflSample = buffer('ray-reflection.sample', 16, 64 | 8);
        const reflSeed = (profile.seed ^ 0x9e3779b9) >>> 0;
        const reflReconstruction =
          profile.reconstruction === undefined
            ? undefined
            : prepareRendererDiffuseReconstruction(
                device,
                await compileKernel('ray-reflection.reconstruct', 'reconstructDiffuse'),
                pixelCount,
                profile.reconstruction,
                buffer,
                () => samples,
                'ray-reflection',
              );
        reflectionTransport = await transportFor(reflRays, reflSeed);
        const words = new Uint32Array(4);
        new Float32Array(words.buffer, 8, 2).set([
          reflectionProfile.maxRoughnessToTrace,
          reflectionProfile.roughnessFadeLength,
        ]);
        reflections = {
          settings: reflectionProfile,
          rays: reflRays,
          sample: reflSample,
          transport: reflectionTransport,
          generate: createRasterRayGenerator(
            device,
            await compileKernel('ray-reflection.generate', 'generateReflectionRays'),
            'generateReflectionRays',
          ).unwrap(),
          composite: (
            await createRayReflectionComposite(
              device,
              await compileKernel('ray-reflection.composite', 'fs_ray_reflection'),
              profile.reconstruction === undefined ? 'raw' : 'reconstructed',
            )
          ).unwrap(),
          ...(reflReconstruction === undefined ? {} : { reconstruction: reflReconstruction }),
          writeSample: () => {
            words[0] = reflSeed;
            words[1] = samples;
            device.queue.writeBuffer(reflSample, 0, words).unwrap();
          },
        };
      }
      const preparedTransport = transport;
      const prepared = (contentFence: RendererGenerationFence): PreparedRayDiffuse => ({
        generation: contentFence.capturedGeneration,
        fence: contentFence,
        pixelCount,
        records,
        recordBytes,
        rays,
        sample,
        textures,
        transport: preparedTransport,
        generate,
        composite,
        ...(reconstruction === undefined ? {} : { reconstruction }),
        ...(reflections === undefined ? {} : { reflections }),
        writeSample: () =>
          device.queue
            .writeBuffer(sample, 0, new Uint32Array([profile.seed, samples, 0, 0]))
            .unwrap(),
        track: (completed) => {
          lifetime.track(completed);
          for (const texture of textures) texture.track(completed);
        },
        commit: () => {
          if (contentFence.currentGeneration() !== contentFence.capturedGeneration) return;
          reconstruction?.commit();
          reflections?.reconstruction?.commit();
          samples++;
          if (this.#ready?.generation === contentFence.capturedGeneration) this.#submitted++;
        },
        refresh: (nextFence, edit) => {
          preparedTransport.updateScene(projected.scene, edit).unwrap();
          reflectionTransport?.updateScene(projected.scene, edit).unwrap();
          for (const { first, count } of edit.records)
            device.queue
              .writeBuffer(
                records,
                first * 4,
                projected.surfaces.records.subarray(first, first + count),
              )
              .unwrap();
          samples = 0;
          reconstruction?.reset();
          reflections?.reconstruction?.reset();
          return prepared(nextFence);
        },
        retire: () => lifetime.retire(),
      });
      return prepared(fence);
    } catch (cause) {
      destroy();
      throw cause;
    }
  }

  disable(): void {
    if (this.#input === undefined) return;
    this.#generation++;
    this.#ready?.retire();
    this.#ready = undefined;
    this.#input = undefined;
    this.#scene.reset();
    this.#key = '';
    this.#configuration = '';
    this.#error = undefined;
    this.#submitted = 0;
  }

  dispose(): void {
    this.#disposed = true;
    this.disable();
  }
}
