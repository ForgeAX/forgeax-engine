import { tokenizeWgsl } from '@forgeax/engine-shader';
import { RENDER_CLOUD_WGSL_ASSETS as RENDER_WGSL_ASSETS } from '@forgeax/engine-shader/internal/render-assets-cloud';
import type { CloudParameter, CloudParameterValue, VolumeMaterialSettings } from '../contracts';

type Parameters = Readonly<Record<string, CloudParameter>>;

/** Stable across JSON key order, worker structured cloning, and material replacement. */
export function volumeTextureNames(parameters: Parameters): readonly string[] {
  return Object.keys(parameters)
    .filter((name) => parameters[name]?.kind === 'texture')
    .sort();
}

/** WGSL uniform layout for scalar, vec3f and vec4f members. A vec3f may share its tail. */
function uniformLayout(parameters: Parameters) {
  const members: { name: string; width: number; offset: number }[] = [];
  let cursor = 0;
  for (const name of Object.keys(parameters).sort()) {
    const parameter = parameters[name];
    if (parameter?.kind !== 'vector' && parameter?.kind !== 'scalar') continue;
    const width = parameter.kind === 'vector' ? parameter.default.length : 1;
    if (width > 1) cursor = Math.ceil(cursor / 4) * 4;
    members.push({ name, width, offset: cursor });
    cursor += width;
  }
  return { members, length: Math.max(4, Math.ceil(cursor / 4) * 4) };
}

export function encodeCloudRendererParameters(
  parameters: Parameters,
  values: Readonly<Record<string, CloudParameterValue>>,
): Uint8Array {
  const { length, members } = uniformLayout(parameters);
  const words = new Float32Array(length);
  for (const { name, width, offset } of members) {
    const value = values[name];
    if (width === 1 && typeof value === 'number') words[offset] = value;
    else if (Array.isArray(value) && value.length === width) words.set(value, offset);
    else throw new Error(`Invalid resolved volume parameter ${name}`);
  }
  if (!words.every(Number.isFinite)) throw new Error('Volume parameter exceeds f32 range');
  return new Uint8Array(words.buffer);
}

export const volumeInterfaceWgsl = RENDER_WGSL_ASSETS['cloud/authoring/slot'];

export function cloudMediumModule(
  source: string,
  parameters: Parameters,
  settings: VolumeMaterialSettings,
  switches: Readonly<Record<string, boolean>>,
): string {
  const tokens = tokenizeWgsl(source);
  const reserved = new Set(['group', 'binding', 'vertex', 'fragment', 'compute']);
  for (const [index, token] of tokens.entries()) {
    if (token.text === '@' && reserved.has(tokens[index + 1]?.text ?? ''))
      throw new Error('The Volume domain owns entry points and resource bindings');
  }
  const textures = volumeTextureNames(parameters);
  const { members } = uniformLayout(parameters);
  const fields = members.map(
    ({ name, width }) => `    ${name}: ${width === 1 ? 'f32' : `vec${width}f`},`,
  );
  const declarations = textures.map((name, index) => {
    const parameter = parameters[name];
    if (parameter?.kind !== 'texture') throw new Error(`Missing texture ${name}`);
    return `@group(0) @binding(${33 + index}) var ${name}: texture_${parameter.dimension}<f32>;`;
  });
  if (textures.length)
    declarations.push(`@group(0) @binding(${33 + textures.length}) var volumeSampler: sampler;`);
  // Keep the same function signatures in every pass, including non-advanced materials.
  // VolumetricCloud.usf MainCommon evaluates phase and scattering separately from density.
  return [
    volumeInterfaceWgsl,
    'struct VolumeParameters {',
    ...(fields.length ? fields : ['    unused: vec4f,']),
    '}',
    '@group(0) @binding(32) var<uniform> volumeParameters: VolumeParameters;',
    ...declarations,
    ...Object.entries(switches).map(([name, value]) => `const ${name}: bool = ${value};`),
    `const VOLUME_OCTAVES = ${settings.octaves}u;
const VOLUME_GRAYSCALE = ${settings.grayscale};
const VOLUME_GROUND = ${settings.ground};
const VOLUME_RAYMARCH_SHADOW = ${settings.raymarchShadow};
const VOLUME_PER_SAMPLE_PHASE = ${settings.perSamplePhase};
const VOLUME_OVERRIDE_AO = ${settings.overrideAO};
const VOLUME_CONSERVATIVE = ${settings.conservative};`,
    source,
    `fn volumeConservativeDensity(ctx: VolumeContext) -> vec4f {
    return ${settings.conservative ? 'evaluateConservativeDensity(ctx, volumeParameters)' : 'vec4f(1.0)'};
}

fn volumeEmptySpace(ctx: VolumeContext) -> f32 {
    return ${settings.emptySpaceSkipping ? 'evaluateEmptySpace(ctx, volumeParameters)' : '1.0'};
}

fn volumePhase(ctx: VolumeContext) -> vec3f {
    return ${settings.advanced ? 'evaluateVolumePhase(ctx, volumeParameters)' : 'vec3f(0.0)'};
}

fn volumeScattering(ctx: VolumeContext) -> vec3f {
    let factors = ${settings.advanced ? 'evaluateVolumeScattering(ctx, volumeParameters)' : 'vec3f(1.0)'};
    return vec3f(${settings.clampMultiScatteringContribution ? 'saturate(factors.x)' : 'factors.x'}, saturate(factors.yz));
}`,
  ].join('\n');
}
