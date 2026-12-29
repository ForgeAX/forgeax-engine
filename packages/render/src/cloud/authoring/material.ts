import { AssetGuid } from '@forgeax/engine-pack/guid';
import { err, ok, type Result, type SampledTextureAsset } from '@forgeax/engine-types';
import type {
  CloudMaterialAsset,
  CloudMaterialInstanceAsset,
  CloudMaterialSource,
  CloudParameter,
  CloudParameterValue,
  CloudProgramVariant,
  VolumeMaterialSettings,
} from '../contracts';
export type CloudAuthoringErrorCode =
  | 'cloud-material-invalid'
  | 'cloud-program-invalid'
  | 'cloud-dependency-invalid';
export interface CloudAuthoringLocation {
  readonly guid: string;
  readonly source: string;
}
export interface CloudAuthoringError {
  readonly code: CloudAuthoringErrorCode;
  readonly detail: CloudAuthoringLocation & { readonly field: string; readonly reason: string };
}
export function cloudAuthoringError(
  code: CloudAuthoringErrorCode,
  location: CloudAuthoringLocation,
  field: string,
  reason: string,
): CloudAuthoringError {
  return { code, detail: { ...location, field, reason } };
}
export const CLOUD_PARAMETER_NAME = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const reservedParameters = new Set([
  '__proto__',
  'constructor',
  'volumeSampler',
  'volumeParameters',
]);

const defaults: VolumeMaterialSettings = {
  advanced: false,
  octaves: 0,
  grayscale: false,
  ground: false,
  raymarchShadow: false,
  perSamplePhase: false,
  overrideAO: false,
  conservative: false,
  emptySpaceSkipping: false,
  clampMultiScatteringContribution: true,
};

export function volumeSettings(settings: CloudMaterialSource['settings']): VolumeMaterialSettings {
  return { ...defaults, ...settings };
}

export function cloudRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
export function cloudFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(Math.fround(value));
}
export function cloudGuid(value: unknown): value is string {
  return typeof value === 'string' && AssetGuid.parse(value).ok;
}
function vectorInRange(value: unknown, length: number, lower: number, upper: number): boolean {
  return (
    Array.isArray(value) &&
    value.length === length &&
    value.every((v) => cloudFinite(v) && v >= lower && v <= upper)
  );
}
export function cloudParameterValueMatches(parameter: CloudParameter, value: unknown): boolean {
  switch (parameter.kind) {
    case 'scalar':
      return (
        cloudFinite(value) &&
        (parameter.range === undefined ||
          (value >= parameter.range[0] && value <= parameter.range[1]))
      );
    case 'vector':
      return vectorInRange(value, parameter.default.length, -Infinity, Infinity);
    case 'static':
      return typeof value === 'boolean';
    case 'texture':
      return cloudGuid(value);
  }
}
const CLOUD_SCALAR_UNITS: readonly unknown[] = ['m', 'km', 'm/s', 'm^-1', 'unitless'];
function validScalarDefinition(value: Record<string, unknown>): boolean {
  if (!CLOUD_SCALAR_UNITS.includes(value.unit)) return false;
  for (const pair of [value.range, value.slider]) {
    if (
      pair !== undefined &&
      (!Array.isArray(pair) ||
        pair.length !== 2 ||
        !cloudFinite(pair[0]) ||
        !cloudFinite(pair[1]) ||
        pair[0] > pair[1])
    )
      return false;
  }
  if (
    value.unit === 'm^-1' &&
    (!cloudFinite(value.default) ||
      value.default < 0 ||
      (Array.isArray(value.range) && Number(value.range[0]) < 0))
  )
    return false;
  return true;
}
function validParameterMetadata(value: Record<string, unknown>): boolean {
  if (value.description !== undefined && typeof value.description !== 'string') return false;
  if (value.sort !== undefined && !Number.isSafeInteger(value.sort)) return false;
  for (const key of ['label', 'group', 'enabledBy']) {
    const entry = value[key];
    if (entry !== undefined && (typeof entry !== 'string' || !entry.trim() || entry.length > 128)) {
      return false;
    }
  }
  return true;
}
function validTextureDefinition(value: Record<string, unknown>): boolean {
  return (
    (value.dimension === '2d' || value.dimension === '3d') &&
    (value.fixed === undefined || typeof value.fixed === 'boolean') &&
    (value.colorSpace === undefined ||
      value.colorSpace === 'linear' ||
      value.colorSpace === 'srgb') &&
    (value.mipLevels === undefined ||
      (cloudFinite(value.mipLevels) &&
        Number.isSafeInteger(value.mipLevels) &&
        value.mipLevels >= 1))
  );
}

function parameterDefinition(value: unknown): value is CloudParameter {
  if (!cloudRecord(value)) return false;
  if (!validParameterMetadata(value)) return false;
  switch (value.kind) {
    case 'scalar':
      if (!validScalarDefinition(value)) return false;
      break;
    case 'vector':
      if (
        value.channels !== undefined &&
        (!Array.isArray(value.channels) ||
          !Array.isArray(value.default) ||
          value.channels.length !== value.default.length ||
          value.channels.some((channel) => typeof channel !== 'string' || !channel.trim()))
      )
        return false;
      if (
        !vectorInRange(value.default, 3, -Infinity, Infinity) &&
        !vectorInRange(value.default, 4, -Infinity, Infinity)
      )
        return false;
      break;
    case 'static':
      break;
    case 'texture':
      if (!validTextureDefinition(value)) return false;
      break;
    default:
      return false;
  }
  return cloudParameterValueMatches(value as CloudParameter, value.default);
}
function invalidParameter(name: string, parameter: unknown): readonly [string, string] | undefined {
  if (!CLOUD_PARAMETER_NAME.test(name) || reservedParameters.has(name))
    return [`parameters.${name}`, 'invalid or reserved public parameter name'];
  if (
    cloudRecord(parameter) &&
    parameter.kind === 'scalar' &&
    !CLOUD_SCALAR_UNITS.includes(parameter.unit)
  )
    return [
      `parameters.${name}.unit`,
      `expected one of ${CLOUD_SCALAR_UNITS.map((unit) => `'${unit}'`).join(', ')}`,
    ];
  if (!parameterDefinition(parameter))
    return [
      `parameters.${name}`,
      'invalid parameter default, range, metadata or texture declaration',
    ];
  return undefined;
}
function invalidVolumePolicy(settings: unknown): readonly [string, string] | undefined {
  if (settings === undefined) return undefined;
  if (!cloudRecord(settings)) return ['settings', 'expected a volume policy record'];
  for (const [key, setting] of Object.entries(settings)) {
    if (
      !Object.hasOwn(defaults, key) ||
      (key === 'octaves'
        ? setting !== 0 && setting !== 1 && setting !== 2
        : typeof setting !== 'boolean')
    )
      return [`settings.${key}`, 'unknown or invalid volume policy'];
  }
  if (settings.perSamplePhase === true && settings.advanced !== true)
    return ['settings.perSamplePhase', 'per-sample phase requires an advanced phase function'];
  return undefined;
}

export function validateCloudMaterial(
  value: unknown,
  location: CloudAuthoringLocation,
): Result<CloudMaterialSource, CloudAuthoringError> {
  const fail = (field: string, reason: string) =>
    err(cloudAuthoringError('cloud-material-invalid', location, field, reason));
  if (!cloudRecord(value) || value.version !== 2)
    return fail('version', 'expected volume material source version 2');
  if (typeof value.source !== 'string' || !/^[a-zA-Z0-9_-]+\.wgsl$/.test(value.source))
    return fail('source', 'expected a sibling WGSL filename');
  const invalidPolicy = invalidVolumePolicy(value.settings);
  if (invalidPolicy) return fail(...invalidPolicy);
  if (!cloudRecord(value.parameters)) return fail('parameters', 'expected a parameter record');
  let staticCount = 0;
  for (const [name, parameter] of Object.entries(value.parameters)) {
    const invalid = invalidParameter(name, parameter);
    if (invalid !== undefined) return fail(...invalid);
    const definition = parameter as CloudParameter;
    if (definition.kind === 'static') staticCount++;
    const dependency = definition.enabledBy;
    if (
      dependency !== undefined &&
      (dependency === name || !Object.hasOwn(value.parameters, dependency))
    )
      return fail(`parameters.${name}.enabledBy`, 'expected another declared parameter');
  }
  if (staticCount > 4) return fail('parameters', 'at most four static switches are allowed');
  return ok(structuredClone(value) as unknown as CloudMaterialSource);
}
export function resolveCloudParameters(
  parameters: Readonly<Record<string, CloudParameter>>,
  overrides: unknown,
  location: CloudAuthoringLocation,
): Result<Readonly<Record<string, CloudParameterValue>>, CloudAuthoringError> {
  const fail = (field: string, reason: string) =>
    err(cloudAuthoringError('cloud-material-invalid', location, field, reason));
  if (!cloudRecord(overrides)) return fail('overrides', 'expected a public parameter record');
  for (const [name, value] of Object.entries(overrides)) {
    const parameter = Object.hasOwn(parameters, name) ? parameters[name] : undefined;
    if (
      !parameter ||
      (parameter.kind === 'texture' && parameter.fixed) ||
      !cloudParameterValueMatches(parameter, value) ||
      (parameter.kind === 'scalar' && parameter.unit === 'm^-1' && Number(value) < 0)
    ) {
      return fail(`overrides.${name}`, 'invalid public parameter value or undeclared parameter');
    }
  }
  return ok(
    Object.fromEntries(
      Object.entries(parameters).map(([name, parameter]) => [
        name,
        structuredClone(
          (Object.hasOwn(overrides, name)
            ? overrides[name]
            : parameter.default) as CloudParameterValue,
        ),
      ]),
    ),
  );
}
export interface ResolvedCloudMaterial {
  readonly material: CloudMaterialAsset;
  readonly values: Readonly<Record<string, CloudParameterValue>>;
  readonly variant: CloudProgramVariant;
}
export type VolumeTextureDescriptor = Pick<
  SampledTextureAsset,
  'shape' | 'format' | 'colorSpace' | 'mips'
>;
const filterable = new Set<GPUTextureFormat>([
  'r8unorm',
  'rg8unorm',
  'rgba8unorm',
  'rgba8unorm-srgb',
  'bgra8unorm',
  'bgra8unorm-srgb',
  'r16float',
  'rg16float',
  'rgba16float',
  'bc3-rgba-unorm',
  'bc3-rgba-unorm-srgb',
  'bc7-rgba-unorm',
  'bc7-rgba-unorm-srgb',
  'astc-4x4-unorm',
  'astc-4x4-unorm-srgb',
]);

export function verifyCloudTexture(
  parameter: Extract<CloudParameter, { readonly kind: 'texture' }>,
  texture: VolumeTextureDescriptor,
): boolean {
  const { extent } = texture.shape;
  const maxDimension = Math.max(extent.width, extent.height, 'depth' in extent ? extent.depth : 1);
  const levels =
    texture.mips.kind === 'none'
      ? 1
      : texture.mips.kind === 'generate'
        ? Math.floor(Math.log2(maxDimension)) + 1
        : texture.mips.levelCount;
  return (
    texture.shape.viewDimension === parameter.dimension &&
    filterable.has(texture.format) &&
    (parameter.colorSpace === undefined || texture.colorSpace === parameter.colorSpace) &&
    texture.format.endsWith('-srgb') === (texture.colorSpace === 'srgb') &&
    (parameter.mipLevels === undefined || levels === parameter.mipLevels)
  );
}
export function resolveCloudMaterial(
  material: CloudMaterialAsset,
  instance: CloudMaterialInstanceAsset | undefined,
  location: CloudAuthoringLocation,
  textures: ReadonlyMap<string, VolumeTextureDescriptor>,
): Result<ResolvedCloudMaterial, CloudAuthoringError> {
  const fail = (code: CloudAuthoringErrorCode, field: string, reason: string) =>
    err(cloudAuthoringError(code, location, field, reason));
  if (
    instance !== undefined &&
    (instance.material !== location.guid ||
      instance.parameterIdentity !== material.parameterIdentity)
  )
    return fail(
      'cloud-dependency-invalid',
      'material',
      'the instance references a different material interface',
    );
  const values = resolveCloudParameters(material.parameters, instance?.overrides ?? {}, location);
  if (!values.ok) return values;
  const staticValues: Record<string, boolean> = {};
  for (const [name, parameter] of Object.entries(material.parameters)) {
    const value = values.value[name];
    if (parameter.kind === 'static') staticValues[name] = value === true;
    else if (parameter.kind === 'texture') {
      const texture = textures.get(String(value));
      if (texture === undefined || !verifyCloudTexture(parameter, texture))
        return fail(
          'cloud-dependency-invalid',
          `parameters.${name}`,
          `missing or incompatible cooked texture GUID ${String(value)}`,
        );
    }
  }
  const variant = material.variants.find((candidate) =>
    Object.keys(staticValues).every((name) => candidate.staticValues[name] === staticValues[name]),
  );
  if (variant === undefined)
    return fail('cloud-program-invalid', 'variants', 'the selected static variant was not cooked');
  return ok({ material, values: values.value, variant });
}
