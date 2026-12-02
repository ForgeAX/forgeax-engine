import type { RhiDevice, ShaderModule } from '@forgeax/engine-rhi';
import {
  isShaderTemplateManifestRow,
  type MaterialShaderManifestEntry,
  type MaterialShaderManifestVariant,
  materialShaderSource,
  type ShaderRegistry,
} from '@forgeax/engine-shader';
import type { ManifestEntry } from '@forgeax/engine-types';
import { atmosphereAvailable } from '../environment/capability';
import {
  type GpuDrivenPbrProgram,
  type GpuDrivenPbrPrograms,
  standardPbrProgramKey,
} from '../gpu-driven/pbr-program';
import { GPU_DRIVEN_VIEW_WGSL } from '../gpu-driven/view-gpu';
import {
  buildGpuDrivenPbrInstancesBindGroupLayout,
  buildGpuDrivenPrimitiveBindGroupLayout,
  buildPbrSkinLayouts,
  buildSceneDirectInstancesBindGroupLayout,
  buildSceneTablePipelineLayout,
  buildSurfaceDirectInstancesBindGroupLayout,
  type PbrPipelineLayoutBundle,
  SKIN_MATERIAL_SHADER_ID,
} from '../pbr-pipeline';
import type { RhiBackendPack } from './backend-contract';
import { assembleStandardPbrArtifact } from './material/assembly';
import {
  prepareLowLimitMaterialShaderEntry,
  type SeedShaderModule,
} from './material-shader-policy';
import {
  prewarmMaterialShaderVariants,
  STANDARD_PBR_REQUIRED_SAMPLED_TEXTURES,
  selectGpuDrivenSceneIndexVariant,
  selectSkinPrewarmVariants,
  type VariantPrewarmAdmission,
} from './shader-prewarm-policy';
import {
  type AsyncCreateShaderModule,
  compileShaderModule,
  createShaderModuleResult,
} from './webgpu-ready-shaders';

export type { AsyncCreateShaderModule };

interface GpuDrivenPbrModuleInput {
  readonly registry: Pick<ShaderRegistry, 'materialProgram'>;
  readonly device: RhiDevice;
  readonly storageBufferCapable: boolean;
  readonly asyncCreateShaderModule: AsyncCreateShaderModule | undefined;
  readonly immediateCreateShaderModule?: RhiBackendPack['createShaderModuleImmediate'];
  readonly pbrSkinEntry: ManifestEntry | undefined;
  readonly pbrManifestEntry: MaterialShaderManifestEntry | undefined;
  readonly pbrSkinManifestEntry: MaterialShaderManifestEntry | undefined;
  readonly extendedLightingShaderAvailable: boolean;
  readonly directionalPcssAvailable: boolean;
  readonly projectorAvailable: boolean;
  readonly seedShaderModule: SeedShaderModule;
  readonly admitsVariant: VariantPrewarmAdmission;
}

const assembleSceneIndexProgram = (
  registry: GpuDrivenPbrModuleInput['registry'],
  materialId: string,
  color: boolean,
  variant: MaterialShaderManifestVariant,
) =>
  assembleStandardPbrArtifact(
    materialId,
    registry.materialProgram(
      materialShaderSource(variant),
      variant.entryPoints ?? variant.receipt?.entryPoints,
    ),
    color,
  );

async function registerSceneIndexProgram(
  input: GpuDrivenPbrModuleInput,
  compile: (
    code: string | import('@forgeax/engine-types').ShaderSource,
    label: string,
    expected: string,
    hint: string,
  ) => Promise<ShaderModule>,
  nativeMaterialFactory: boolean,
  atmo: boolean,
  programs: Map<string, GpuDrivenPbrProgram | (() => GpuDrivenPbrProgram | undefined)>,
  materialId: 'forgeax::default-standard-pbr' | 'forgeax::pbr-skin',
  entry: MaterialShaderManifestEntry | undefined,
  color: boolean,
): Promise<void> {
  const variant = selectGpuDrivenSceneIndexVariant(
    entry,
    input.extendedLightingShaderAvailable,
    input.directionalPcssAvailable,
    input.projectorAvailable,
    color,
    atmo,
  );
  if (variant === undefined || entry === undefined) return;
  const key = standardPbrProgramKey(materialId, color);
  if (key === undefined) return;
  if (nativeMaterialFactory) {
    programs.set(key, () => {
      const artifact = assembleSceneIndexProgram(input.registry, materialId, color, variant);
      return artifact === undefined ? undefined : { artifact };
    });
    return;
  }
  const artifact = assembleSceneIndexProgram(input.registry, materialId, color, variant);
  if (artifact === undefined) return;
  const mod = await compile(
    artifact.program.sourceReference,
    `gpu-driven-${key}`,
    'GPU-driven Standard PBR program compiled',
    'inspect the selected scene-index and vertex-color variant with its slot-3 ABI',
  );
  programs.set(key, { module: mod, artifact });
  input.seedShaderModule(`gpu-driven-${key}`, mod, artifact.program.sourceReference);
  const source = artifact.program.source;
  if (
    prepareLowLimitMaterialShaderEntry(
      { source },
      input.device.limits.maxSampledTexturesPerShaderStage,
    ).source === source
  )
    input.seedShaderModule(
      `module-${materialId}#${variant.definesKey}`,
      mod,
      artifact.program.sourceReference,
    );
}

export async function buildGpuDrivenPbrReadyModules(
  input: GpuDrivenPbrModuleInput,
): Promise<{ readonly gpuDrivenPbrPrograms: GpuDrivenPbrPrograms }> {
  const compile = (
    code: string | import('@forgeax/engine-types').ShaderSource,
    label: string,
    expected: string,
    hint: string,
  ) =>
    compileShaderModule(input.device, input.asyncCreateShaderModule, code, label, expected, hint);
  const nativeMaterialFactory =
    input.device.caps.backendKind === 'webgpu' && input.immediateCreateShaderModule !== undefined;
  const skinWgsl = input.pbrSkinEntry?.wgsl;
  let pbrSkinModule: ShaderModule | null = null;
  if (!nativeMaterialFactory && skinWgsl !== undefined && skinWgsl.length > 0) {
    pbrSkinModule = await compile(
      skinWgsl,
      'pbr-skin',
      'skinned PBR shader module compiled',
      'inspect manifest pbr-skin entry composed wgsl; check device.features',
    );
    input.seedShaderModule(`module-${SKIN_MATERIAL_SHADER_ID}`, pbrSkinModule, skinWgsl);
  }
  const programs = new Map<string, GpuDrivenPbrProgram | (() => GpuDrivenPbrProgram | undefined)>();
  if (
    input.storageBufferCapable &&
    input.device.caps.compute &&
    input.device.caps.indirectDrawing
  ) {
    const viewMod = await compile(
      GPU_DRIVEN_VIEW_WGSL,
      'gpu-driven-view',
      'GPU-driven view shader module compiled',
      'inspect the GPU-driven view compute WGSL and check device.features',
    );
    input.seedShaderModule('gpu-driven-view', viewMod, GPU_DRIVEN_VIEW_WGSL);
  }
  const atmo = atmosphereAvailable(
    input.storageBufferCapable,
    input.device.limits.maxSampledTexturesPerShaderStage,
  );
  if (input.storageBufferCapable) {
    for (const [materialId, entry] of [
      ['forgeax::default-standard-pbr', input.pbrManifestEntry],
      ['forgeax::pbr-skin', input.pbrSkinManifestEntry],
    ] as const) {
      for (const color of [false, true]) {
        await registerSceneIndexProgram(
          input,
          compile,
          nativeMaterialFactory,
          atmo,
          programs,
          materialId,
          entry,
          color,
        );
      }
    }
  }
  if (
    input.immediateCreateShaderModule === undefined &&
    input.pbrSkinManifestEntry !== undefined &&
    !isShaderTemplateManifestRow(input.pbrSkinManifestEntry)
  ) {
    await prewarmMaterialShaderVariants(
      SKIN_MATERIAL_SHADER_ID,
      selectSkinPrewarmVariants(
        input.pbrSkinManifestEntry,
        input.storageBufferCapable,
        input.extendedLightingShaderAvailable,
        input.directionalPcssAvailable,
        input.projectorAvailable,
        (input.device.limits.maxSampledTexturesPerShaderStage ?? 0) >=
          STANDARD_PBR_REQUIRED_SAMPLED_TEXTURES,
        atmo,
      ),
      new Map(
        input.pbrSkinEntry === undefined || pbrSkinModule === null
          ? []
          : [[input.pbrSkinEntry.wgsl, pbrSkinModule]],
      ),
      (variant, label) =>
        createShaderModuleResult(
          input.device,
          input.asyncCreateShaderModule,
          materialShaderSource(variant),
          label,
          `pbr-skin variant ${variant.definesKey || '<default>'} compiled`,
          'inspect the selected pbr-skin storage/cluster/color variant and device.features',
        ),
      (label, module, source) => {
        input.seedShaderModule(label, module, source);
        if (label === `module-${SKIN_MATERIAL_SHADER_ID}#`)
          input.seedShaderModule(`module-${SKIN_MATERIAL_SHADER_ID}`, module, source);
      },
      input.admitsVariant,
    );
  }
  return {
    gpuDrivenPbrPrograms: {
      get(key) {
        const entry = programs.get(key);
        if (typeof entry !== 'function') return entry;
        const program = entry();
        if (program === undefined) programs.delete(key);
        else programs.set(key, program);
        return program;
      },
    },
  };
}

function optionalGeometryLayout<T>(create: () => T): T | null {
  try {
    return create();
  } catch {
    return null;
  }
}

export function buildGpuDrivenPbrReadyLayouts(
  device: RhiDevice,
  storageBufferCapable: boolean,
  pbrLayouts: PbrPipelineLayoutBundle,
  hasEnginePublication: boolean,
) {
  const caps = { storageBuffer: storageBufferCapable };
  const skin = optionalGeometryLayout(() => buildPbrSkinLayouts(device, caps, pbrLayouts));
  const gpu =
    hasEnginePublication && storageBufferCapable
      ? optionalGeometryLayout(() => {
          const storageCaps = { storageBuffer: true };
          const instances = buildGpuDrivenPbrInstancesBindGroupLayout(device, storageCaps);
          const surfaceDirect = buildSurfaceDirectInstancesBindGroupLayout(device, storageCaps);
          const primitive = buildGpuDrivenPrimitiveBindGroupLayout(device, false);
          const skinPrimitive = buildGpuDrivenPrimitiveBindGroupLayout(device, true);
          return {
            instances,
            surfaceDirect,
            primitive,
            skinPrimitive,
            rigid: buildSceneTablePipelineLayout(
              device,
              'pbr-gpu-driven-pl',
              pbrLayouts,
              primitive,
              instances,
            ),
            skin:
              skin !== null
                ? buildSceneTablePipelineLayout(
                    device,
                    'pbr-skin-gpu-driven-pl',
                    pbrLayouts,
                    skinPrimitive,
                    instances,
                  )
                : null,
          };
        })
      : null;
  const direct = hasEnginePublication
    ? optionalGeometryLayout(() => {
        const instances = buildSceneDirectInstancesBindGroupLayout(device, caps);
        return {
          instances,
          layout: buildSceneTablePipelineLayout(
            device,
            'pbr-scene-direct-pl',
            pbrLayouts,
            pbrLayouts.meshArrayBgl,
            instances,
          ),
        };
      })
    : null;
  const pbrLayout = hasEnginePublication ? pbrLayouts.pipelineLayout : null;
  const publishedSkin = hasEnginePublication ? skin : null;
  const skinLayout = publishedSkin?.pipelineLayout ?? null;
  const skinMesh = publishedSkin?.meshArrayBgl ?? null;
  const directLayout = direct?.layout ?? null;
  return {
    pbrPipelineLayout: pbrLayout,
    gpuDrivenInstancesBindGroupLayout: gpu?.instances ?? null,
    gpuDrivenPrimitiveBindGroupLayout: gpu?.primitive ?? null,
    gpuDrivenSkinPrimitiveBindGroupLayout: gpu?.skinPrimitive ?? null,
    gpuDrivenPbrPipelineLayout: gpu?.rigid ?? null,
    gpuDrivenPbrSkinPipelineLayout: gpu?.skin ?? null,
    surfaceDirectInstancesBindGroupLayout: gpu?.surfaceDirect ?? null,
    sceneDirectInstancesBindGroupLayout: direct?.instances ?? null,
    sceneDirectPipelineLayout: directLayout,
    sceneDirectClusterPipelineLayout: storageBufferCapable ? null : directLayout,
    hdrpPbrPipelineLayout: pbrLayout,
    hdrpProbePbrPipelineLayout: hasEnginePublication ? pbrLayouts.probePipelineLayout : null,
    pbrSkinPipelineLayout: skinLayout,
    pbrSkinProbePipelineLayout: publishedSkin?.probePipelineLayout ?? null,
    pbrSkinMeshBindGroupLayout: skinMesh,
    hdrpSkinPipelineLayout: skinLayout,
    hdrpSkinMeshBindGroupLayout: skinMesh,
    hdrpMeshBindGroupLayout: pbrLayouts.meshArrayBgl,
    hdrpSkinProbePipelineLayout: skin?.probePipelineLayout ?? null,
  };
}
