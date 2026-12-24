import { defineRenderError } from './error-factory.js';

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
    message: `resource-invalid-value: ${detail.receivedKey ?? ''} ${detail.receivedMode}`,
    expected,
    hint,
    detail,
  }),
) {}
