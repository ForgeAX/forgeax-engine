// Wind-driven spectral ocean FFT kernel feature aligned with UE 5.8 FFTOceanPatchSubsystem.
import {
  type BindingSetId,
  err,
  type KernelAssetApi,
  type KernelError,
  type KernelGraphTextureHandle,
  type KernelRenderFeature,
  type KernelStandardPipelineFrame,
  ok,
  type Result,
  type ShaderProgramId,
  TEXTURE_FORMAT_RGBA16_FLOAT,
  TEXTURE_FORMAT_RGBA32_FLOAT,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import { RENDER_WGSL_ASSETS } from '@forgeax/engine-shader';

export const WATER_OCEAN_FFT_KERNEL_FEATURE = 'kernel.water-ocean-fft';
export const WATER_OCEAN_FEATURE_IDENTITY = 'water-ocean-patch';
export const MIN_WATER_OCEAN_FFT_RESOLUTION = 16;
export const MAX_WATER_OCEAN_FFT_RESOLUTION = 1024;
export type WaterOceanFftExecutionMode = 'compute' | 'gerstner-fallback';

export interface WaterOceanFftKernelFeatureOptions {
  readonly name?: string | undefined;
  readonly supportsCompute?: boolean | undefined;
}
export interface WaterOceanFftConfig {
  readonly fftResolution: number;
  readonly domainLengthM: number;
  readonly normalDomainSizeM: number;
  readonly gravityMPerSec2: number;
  readonly phillipsAmplitude: number;
  readonly windAngleDegrees: number;
  readonly windSpeedMPerSec: number;
  readonly windAlignment: number;
  readonly timeScale: number;
}
export interface WaterOceanFftInput {
  readonly config: WaterOceanFftConfig;
  readonly displacementScale: number;
  readonly timeSeconds: number;
  readonly revision: number;
  readonly noise?: TextureId | undefined;
  readonly paused: boolean;
}
export type WaterOceanFftRefusal =
  | 'resolution-unsupported'
  | 'texture-failed'
  | 'gerstner-fallback';
export interface WaterOceanFftOutput {
  readonly normalHeight: TextureId;
  readonly displacement: TextureId;
  readonly spectrum: TextureId;
  readonly size: number;
  readonly domainLengthM: number;
  readonly valid: boolean;
}
export interface WaterOceanFftInspection {
  readonly mode: WaterOceanFftExecutionMode;
  readonly size: number;
  readonly bytes: number;
  readonly spectrumBuilds: number;
  readonly transforms: number;
}
export interface WaterOceanFftKernelFeatureHandle {
  readonly mode: WaterOceanFftExecutionMode;
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  set(input: WaterOceanFftInput | undefined): Result<void, WaterOceanFftRefusal>;
  output(): WaterOceanFftOutput | undefined;
  inspect(): WaterOceanFftInspection;
  dispose(): void;
}

interface OceanFieldTextures {
  readonly size: number;
  readonly stageBits: number;
  readonly textures: readonly [TextureId, TextureId, TextureId, TextureId, TextureId];
  valid: boolean;
}

const MAX_BUTTERFLY_STAGES = 2 * Math.log2(MAX_WATER_OCEAN_FFT_RESOLUTION);
const COMPUTE_TEXTURE_USAGE = 0x01 | 0x04 | 0x08;
const SHADER_SPECS = [
  ['spectrum', RENDER_WGSL_ASSETS['water/ocean-fft/ocean-hash']],
  ['stage', RENDER_WGSL_ASSETS['water/ocean-fft/ocean-mul']],
  ['assemble', RENDER_WGSL_ASSETS['water/ocean-fft/ocean-field']],
] as const;
const FIELD_TEXTURE_SPECS = [
  ['spectrum', TEXTURE_FORMAT_RGBA32_FLOAT, 'rgba32float'],
  ['ping0', TEXTURE_FORMAT_RGBA32_FLOAT, 'rgba32float'],
  ['ping1', TEXTURE_FORMAT_RGBA32_FLOAT, 'rgba32float'],
  ['normal-height', TEXTURE_FORMAT_RGBA16_FLOAT, 'rgba16float'],
  ['displacement', TEXTURE_FORMAT_RGBA16_FLOAT, 'rgba16float'],
] as const;

function createFallbackHandle(name: string): WaterOceanFftKernelFeatureHandle {
  const inspection: WaterOceanFftInspection = {
    mode: 'gerstner-fallback',
    size: 0,
    bytes: 0,
    spectrumBuilds: 0,
    transforms: 0,
  };
  return {
    mode: 'gerstner-fallback',
    feature: { name, stage: 'before-shadow', enabled: false, install: () => ok(undefined) },
    set: (input) => (input === undefined ? ok(undefined) : err('gerstner-fallback')),
    output: () => undefined,
    inspect: () => inspection,
    dispose: () => {},
  };
}

function createFieldTextures(
  assets: KernelAssetApi,
  name: string,
  size: number,
): OceanFieldTextures | undefined {
  const allocated: TextureId[] = [];
  for (const [label, format] of FIELD_TEXTURE_SPECS) {
    const created = assets.createTexture({
      width: size,
      height: size,
      format,
      usage: COMPUTE_TEXTURE_USAGE,
      label: `${name}.${label}`,
    });
    if (!created.ok) {
      for (const textureId of allocated) assets.destroyTexture(textureId);
      return undefined;
    }
    allocated.push(created.value);
  }
  return {
    size,
    stageBits: Math.log2(size),
    textures: allocated as unknown as OceanFieldTextures['textures'],
    valid: false,
  };
}

export function createWaterOceanFftKernelFeature(
  assets: KernelAssetApi,
  nameOrOptions: string | WaterOceanFftKernelFeatureOptions = WATER_OCEAN_FFT_KERNEL_FEATURE,
): Result<WaterOceanFftKernelFeatureHandle, KernelError> {
  const isStringName = typeof nameOrOptions === 'string';
  const name = isStringName
    ? nameOrOptions
    : (nameOrOptions.name ?? WATER_OCEAN_FFT_KERNEL_FEATURE);
  if (!isStringName && nameOrOptions.supportsCompute === false) {
    return ok(createFallbackHandle(name));
  }

  const programs: ShaderProgramId[] = [];
  for (const [label, code] of SHADER_SPECS) {
    const registered = assets.registerShaderProgram({
      code,
      computeEntryPoint: 'cs_main',
      layoutFamilyId: 0,
      label: `${name}.${label}`,
    });
    if (!registered.ok) {
      for (const programId of programs) assets.destroyShaderProgram(programId);
      return registered;
    }
    programs.push(registered.value);
  }
  const [spectrumShader, stageShader, assembleShader] = programs as [
    ShaderProgramId,
    ShaderProgramId,
    ShaderProgramId,
  ];

  let field: OceanFieldTextures | undefined;
  let domainLengthM = 1;
  let spectrumKey = '';
  let shouldBuildSpectrum = false;
  let shouldTransform = false;
  let noiseTextureId: TextureId | undefined;
  let spectrumBuilds = 0;
  let transforms = 0;

  const spectrumUniform = new Float32Array(12);
  const assembleUniform = new Float32Array(4);
  const stageUniforms = Array.from({ length: MAX_BUTTERFLY_STAGES }, () => new Float32Array(12));

  const releaseField = (): void => {
    if (field !== undefined) {
      for (const textureId of field.textures) assets.destroyTexture(textureId);
    }
    field = undefined;
    spectrumKey = '';
  };

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name,
    stage: 'before-shadow',
    enabled: false,
    install(builder) {
      const fieldHandles: KernelGraphTextureHandle[] = [];
      for (let idx = 0; idx < FIELD_TEXTURE_SPECS.length; idx++) {
        const [label, , format] = FIELD_TEXTURE_SPECS[idx] as (typeof FIELD_TEXTURE_SPECS)[number];
        const imported = builder.importTexture(
          `${name}.${label}`,
          { format },
          (frame) => field?.textures[idx] ?? frame.defaultWhiteTexture,
        );
        if (!imported.ok) return imported;
        fieldHandles.push(imported.value);
      }
      const noiseRes = builder.importTexture(
        `${name}.noise`,
        { format: 'rgba8unorm' },
        (frame) => noiseTextureId ?? frame.defaultWhiteTexture,
      );
      if (!noiseRes.ok) return noiseRes;

      const [
        spectrumTexture,
        ping0Texture,
        ping1Texture,
        normalHeightTexture,
        displacementTexture,
      ] = fieldHandles as [
        KernelGraphTextureHandle,
        KernelGraphTextureHandle,
        KernelGraphTextureHandle,
        KernelGraphTextureHandle,
        KernelGraphTextureHandle,
      ];
      const noiseTexture = noiseRes.value;

      const addOceanComputePass = (
        passSuffix: string,
        shader: ShaderProgramId,
        uniformValues: Float32Array,
        reads: readonly KernelGraphTextureHandle[],
        writes: readonly KernelGraphTextureHandle[],
        when: () => boolean,
        onDispatched?: () => void,
      ) => {
        const orderedTextures = [...reads, ...writes];
        let bindings: BindingSetId | 0 = 0;
        return builder.addComputePass(`${name}.${passSuffix}`, {
          textureReads: [...reads],
          textureWrites: [...writes],
          when,
          prepare(_frame, resources) {
            const slice = resources.writeUniform(new Uint8Array(uniformValues.buffer));
            const setBuilder = resources.beginBindingSet();
            setBuilder.bindUniformSlice(0, slice.offset, slice.length);
            for (let index = 0; index < orderedTextures.length; index++) {
              resources.bindTexture(
                setBuilder,
                index + 1,
                orderedTextures[index] as KernelGraphTextureHandle,
              );
            }
            bindings = setBuilder.finish();
          },
          encode(pass) {
            if (field === undefined || bindings === 0) return;
            const workgroups = Math.ceil(field.size / 8);
            pass.dispatch(shader, bindings, 0, 0, workgroups, workgroups, 1);
            onDispatched?.();
          },
        });
      };

      const spectrumPass = addOceanComputePass(
        'spectrum',
        spectrumShader,
        spectrumUniform,
        [noiseTexture],
        [spectrumTexture],
        () => field !== undefined && shouldBuildSpectrum,
        () => {
          spectrumBuilds++;
        },
      );
      if (!spectrumPass.ok) return spectrumPass;

      for (let stage = 0; stage < MAX_BUTTERFLY_STAGES; stage++) {
        const evenStage = stage % 2 === 0;
        const sourceTexture = evenStage ? ping0Texture : ping1Texture;
        const targetTexture = evenStage ? ping1Texture : ping0Texture;
        const stagePass = addOceanComputePass(
          `stage${stage}`,
          stageShader,
          stageUniforms[stage] as Float32Array,
          [sourceTexture, spectrumTexture],
          [targetTexture],
          () => field !== undefined && shouldTransform && stage < 2 * field.stageBits,
        );
        if (!stagePass.ok) return stagePass;
      }

      const assemblePass = addOceanComputePass(
        'assemble',
        assembleShader,
        assembleUniform,
        [ping0Texture],
        [normalHeightTexture, displacementTexture],
        () => field !== undefined && shouldTransform,
        () => {
          if (field !== undefined) {
            field.valid = true;
            transforms++;
          }
        },
      );
      return assemblePass.ok ? ok(undefined) : assemblePass;
    },
  };

  const planFftFrame = (target: OceanFieldTextures, input: WaterOceanFftInput): void => {
    const config = input.config;
    const resolution = target.size;
    const nextSpectrumKey = `${resolution}|${config.domainLengthM}|${config.gravityMPerSec2}|${config.phillipsAmplitude}|${config.windAngleDegrees}|${config.windSpeedMPerSec}|${config.windAlignment}|${input.revision}|${input.noise ?? -1}`;
    if (nextSpectrumKey !== spectrumKey) {
      spectrumKey = nextSpectrumKey;
      shouldBuildSpectrum = true;
      target.valid = false;
      const windRadians = (config.windAngleDegrees * Math.PI) / 180;
      spectrumUniform.set([
        resolution,
        config.domainLengthM,
        config.gravityMPerSec2,
        config.phillipsAmplitude,
        Math.cos(windRadians),
        Math.sin(windRadians),
        config.windSpeedMPerSec,
        config.windAlignment,
        input.noise === undefined ? 0 : 1,
        Math.abs(Math.trunc(input.revision)) % 65536,
      ]);
    }
    shouldTransform = shouldBuildSpectrum || !input.paused || !target.valid;
    if (!shouldTransform) return;

    const scaledTime = input.timeSeconds * config.timeScale;
    for (let stage = 0; stage < 2 * target.stageBits; stage++) {
      const isVertical = stage >= target.stageBits;
      (stageUniforms[stage] as Float32Array).set([
        resolution,
        target.stageBits,
        isVertical ? stage - target.stageBits : stage,
        isVertical ? 1 : 0,
        stage === 0 ? 1 : 0,
        config.domainLengthM,
        config.gravityMPerSec2,
        scaledTime,
        input.displacementScale,
      ]);
    }
    assembleUniform[0] = resolution;
    assembleUniform[1] = config.normalDomainSizeM / resolution;
  };

  return ok({
    mode: 'compute',
    feature,
    set(input) {
      shouldBuildSpectrum = false;
      shouldTransform = false;
      if (input === undefined) {
        releaseField();
        return ok(undefined);
      }
      const resolution = input.config.fftResolution;
      if (
        resolution < MIN_WATER_OCEAN_FFT_RESOLUTION ||
        resolution > MAX_WATER_OCEAN_FFT_RESOLUTION ||
        !Number.isInteger(Math.log2(resolution))
      ) {
        releaseField();
        return err('resolution-unsupported');
      }
      if (field !== undefined && field.size !== resolution) releaseField();
      field ??= createFieldTextures(assets, name, resolution);
      if (field === undefined) return err('texture-failed');

      domainLengthM = input.config.domainLengthM;
      noiseTextureId = input.noise;
      planFftFrame(field, input);
      return ok(undefined);
    },
    output: () =>
      field === undefined
        ? undefined
        : {
            normalHeight: field.textures[3],
            displacement: field.textures[4],
            spectrum: field.textures[0],
            size: field.size,
            domainLengthM,
            valid: field.valid,
          },
    inspect: () => ({
      mode: 'compute',
      size: field?.size ?? 0,
      bytes: (field?.size ?? 0) ** 2 * 64,
      spectrumBuilds,
      transforms,
    }),
    dispose() {
      releaseField();
      for (const programId of programs) assets.destroyShaderProgram(programId);
    },
  });
}
