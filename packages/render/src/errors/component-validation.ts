import { defineRenderError } from './factory';

export class InstanceTransformsStrideMismatchError extends defineRenderError(
  'instance-transforms-stride-mismatch',
  (actualLength: number) => {
    const hint = `Instances.transforms length ${actualLength} violates stride 16 (mat4); ensure transforms.length % 16 === 0 before render frame; verify world.set / world.push call sites`;
    return {
      message:
        `Instances.transforms: stride mismatch.\n` +
        `  code: instance-transforms-stride-mismatch\n` +
        `  actualLength: ${actualLength}\n` +
        `  expectedStride: 16\n` +
        `  hint: ${hint}`,
      expected: 'actualLength % 16 === 0',
      hint,
      detail: { actualLength, expectedStride: 16 as const } as {
        readonly actualLength: number;
        readonly expectedStride: 16;
      },
    };
  },
) {}

const SPAWN_LIGHT_INVALID_BOUNDS_POLICY = {
  intensity: {
    expected: 'intensity is finite and >= 0',
    hint: (componentName: string, got: number | readonly number[]) =>
      `${componentName}.intensity must be a finite non-negative number (got ${got})`,
  },
  color: {
    expected: 'color is a finite non-negative [r, g, b] vector',
    hint: (componentName: string, got: number | readonly number[]) =>
      `${componentName}.color must contain three finite non-negative channels (got ${JSON.stringify(got)})`,
  },
  width: {
    expected: 'width is finite and > 0',
    hint: (componentName: string, got: number | readonly number[]) =>
      `${componentName}.width must be a finite positive meter value (got ${got})`,
  },
  height: {
    expected: 'height is finite and > 0',
    hint: (componentName: string, got: number | readonly number[]) =>
      `${componentName}.height must be a finite positive meter value (got ${got})`,
  },
  irradiance: {
    expected: 'irradiance is a finite 27-value SH vector',
    hint: (componentName: string, got: number | readonly number[]) =>
      `${componentName}.irradiance must contain 27 finite SH values (got ${JSON.stringify(got)})`,
  },
  radius: {
    expected: 'radius is finite and >= R_MIN',
    hint: (componentName: string, got: number | readonly number[]) =>
      `${componentName}.radius must be a finite value >= R_MIN (got ${got})`,
  },
  range: {
    expected: 'range >= 0 or Number.POSITIVE_INFINITY',
    hint: (componentName: string, got: number | readonly number[]) =>
      `${componentName}.range = ${got} is invalid; use Number.POSITIVE_INFINITY for unlimited range, or a non-negative meter value`,
  },
  innerOuter: {
    expected: 'finite 0 <= innerConeDeg <= outerConeDeg',
    hint: (componentName: string, got: number | readonly number[]) =>
      `${componentName}.cone bounds are invalid (got ${got}); inner cone is the saturated bright region, outer cone is the falloff edge; finite 0 <= innerConeDeg <= outerConeDeg required; equality gives a hard cone`,
  },
  outerNinety: {
    expected: 'finite 0 < outerConeDeg <= 90 (cone half-angle)',
    hint: (componentName: string, got: number | readonly number[]) =>
      `${componentName}.outerConeDeg = ${got} is invalid; use a finite half-angle in (0, 90], or PointLight for a full sphere`,
  },
  direction: {
    expected: 'direction is a non-zero [x, y, z] vector',
    hint: (componentName: string, got: number | readonly number[]) =>
      `${componentName}.direction is missing or a zero vector (got ${JSON.stringify(got)}); direction has no default, provide a non-zero direction, e.g. [-0.5, -1, -0.3]`,
  },
} satisfies Record<
  string,
  {
    readonly expected: string;
    readonly hint: (componentName: string, got: number | readonly number[]) => string;
  }
>;

export class SpawnLightInvalidBoundsError extends defineRenderError(
  'spawn-light-invalid-bounds',
  (
    componentName: string,
    field: keyof typeof SPAWN_LIGHT_INVALID_BOUNDS_POLICY,
    got: number | readonly number[],
  ) => {
    const policy = SPAWN_LIGHT_INVALID_BOUNDS_POLICY[field];
    const hint = policy.hint(componentName, got);
    return {
      message:
        `${componentName}: spawn payload bound violation.\n` +
        `  code: spawn-light-invalid-bounds\n` +
        `  component: ${componentName}\n` +
        `  field: ${field}\n` +
        `  got: ${got}\n` +
        `  expected: ${policy.expected}\n` +
        `  hint: ${hint}`,
      expected: policy.expected,
      hint,
      detail: { field, got } as {
        readonly field: keyof typeof SPAWN_LIGHT_INVALID_BOUNDS_POLICY;
        readonly got: number | readonly number[];
      },
    };
  },
) {}

export class ResourceInvalidValueError extends defineRenderError(
  'resource-invalid-value',
  (
    expected: string,
    hint: string,
    detail: { readonly receivedMode: number; readonly receivedKey?: string },
  ) => ({
    message:
      `resource: invalid value.\n` +
      `  code: resource-invalid-value\n` +
      `${detail.receivedKey === undefined ? '' : `  key: ${detail.receivedKey}\n`}` +
      `  receivedMode: ${detail.receivedMode}\n` +
      `  expected: ${expected}\n` +
      `  hint: ${hint}`,
    expected,
    hint,
    detail,
  }),
) {}

const SPRITE_COUNT_HINT =
  'SpriteInstances.transforms (stride 16) and SpriteInstances.regions (stride 4) ' +
  'must describe the same instance count: ensure transforms.length / 16 === regions.length / 4 ' +
  'at the spawn / set site (resize both arrays together).';
const SPRITE_COUNT_EXPECTED = 'transforms.length / 16 === regions.length / 4';

export class SpriteInstancesCountMismatchError extends defineRenderError(
  'sprite-instances-count-mismatch',
  SPRITE_COUNT_EXPECTED,
  SPRITE_COUNT_HINT,
  (transformsLength: number, regionsLength: number) =>
    [
      `SpriteInstances: per-instance count mismatch between transforms and regions.\n` +
        `  code: sprite-instances-count-mismatch\n` +
        `  transformsLength: ${transformsLength} (count = ${transformsLength / 16})\n` +
        `  regionsLength: ${regionsLength} (count = ${regionsLength / 4})\n` +
        `  expected: ${SPRITE_COUNT_EXPECTED}\n` +
        `  hint: ${SPRITE_COUNT_HINT}`,
      {
        code: 'sprite-instances-count-mismatch' as const,
        transformsLength,
        regionsLength,
        expectedStride: { transforms: 16 as const, regions: 4 as const },
      } as {
        readonly code: 'sprite-instances-count-mismatch';
        readonly transformsLength: number;
        readonly regionsLength: number;
        readonly expectedStride: { readonly transforms: 16; readonly regions: 4 };
      },
    ] as const,
) {}

const SPRITE_SHADER_HINT =
  "bind a MaterialAsset whose first pass `shader` is 'forgeax::sprite' " +
  "or 'forgeax::sprite-lit' to this entity's MeshRenderer (SpriteInstances " +
  'requires a sprite-family shader so the per-instance UV region is consumed ' +
  'by the sprite vertex shader path).';
const SPRITE_SHADER_EXPECTED =
  "MaterialAsset.passes[0].shader === 'forgeax::sprite' || 'forgeax::sprite-lit'";

export class SpriteInstancesRequiresSpriteShaderError extends defineRenderError(
  'sprite-instances-requires-sprite-shader',
  SPRITE_SHADER_EXPECTED,
  SPRITE_SHADER_HINT,
  (entityId: number, observedMaterialShaderId: string) =>
    [
      `SpriteInstances: entity ${entityId} requires a sprite-shaded MaterialAsset.\n` +
        `  code: sprite-instances-requires-sprite-shader\n` +
        `  entityId: ${entityId}\n` +
        `  observedMaterialShaderId: ${observedMaterialShaderId}\n` +
        `  expected: ${SPRITE_SHADER_EXPECTED}\n` +
        `  hint: ${SPRITE_SHADER_HINT}`,
      {
        code: 'sprite-instances-requires-sprite-shader' as const,
        entityId,
        observedMaterialShaderId,
      } as {
        readonly code: 'sprite-instances-requires-sprite-shader';
        readonly entityId: number;
        readonly observedMaterialShaderId: string;
      },
    ] as const,
) {}

const SPRITE_MUTEX_HINT =
  'remove Instances or replace with SpriteInstances; SpriteInstances supersedes ' +
  'Instances when per-instance region is needed.';
const SPRITE_MUTEX_EXPECTED = 'entity carries Instances XOR SpriteInstances (not both)';

export class SpriteInstancesMutuallyExclusiveWithInstancesError extends defineRenderError(
  'sprite-instances-mutually-exclusive-with-instances',
  SPRITE_MUTEX_EXPECTED,
  SPRITE_MUTEX_HINT,
  (entityId: number) =>
    [
      `SpriteInstances: entity ${entityId} carries both Instances and SpriteInstances.\n` +
        `  code: sprite-instances-mutually-exclusive-with-instances\n` +
        `  entityId: ${entityId}\n` +
        `  expected: ${SPRITE_MUTEX_EXPECTED}\n` +
        `  hint: ${SPRITE_MUTEX_HINT}`,
      {
        code: 'sprite-instances-mutually-exclusive-with-instances' as const,
        entityId,
      } as {
        readonly code: 'sprite-instances-mutually-exclusive-with-instances';
        readonly entityId: number;
      },
    ] as const,
) {}
