import type { CloudParameter, CloudParameterValue } from '../contracts';

export function cloudRendererParameterNames(
  parameters: Readonly<Record<string, CloudParameter>>,
): readonly string[] {
  return Object.keys(parameters)
    .sort()
    .filter((name) => {
      const kind = parameters[name]?.kind;
      return kind !== 'static' && kind !== 'texture';
    });
}

/** Packs the resolved values by `cloudRendererParameterSlots`. */
export function encodeCloudRendererParameters(
  parameters: Readonly<Record<string, CloudParameter>>,
  values: Readonly<Record<string, CloudParameterValue>>,
): Float32Array {
  const slots = cloudRendererParameterSlots(parameters);
  const names = slots.map((slot) => slot.name);
  const offsets = slots.map((slot) => slot.offset);
  const last = slots[slots.length - 1];
  const cursor = last === undefined ? 0 : last.offset + last.width;
  const data = new Float32Array(Math.max(4, Math.ceil(cursor / 4) * 4));
  for (const [index, name] of names.entries()) {
    const parameter = parameters[name];
    const value = values[name];
    if (parameter?.kind === 'scalar' && typeof value === 'number' && Number.isFinite(value))
      data[offsets[index] ?? 0] = value;
    else if (
      parameter?.kind === 'vector' &&
      Array.isArray(value) &&
      value.length === parameter.default.length &&
      value.every(Number.isFinite)
    )
      data.set(value, offsets[index] ?? 0);
    else throw new Error(`Invalid cooked cloud renderer parameter ${name}`);
  }
  return data;
}

/** `vec4f` slots the kernel cloud frame reserves for one material's parameters. */
export const CLOUD_PROGRAM_PARAMETER_VEC4S = 8;

/** Float offset and width of each renderer parameter, in `cloudRendererParameterNames` order. */
export function cloudRendererParameterSlots(
  parameters: Readonly<Record<string, CloudParameter>>,
): readonly { readonly name: string; readonly offset: number; readonly width: number }[] {
  let cursor = 0;
  return cloudRendererParameterNames(parameters).map((name) => {
    const parameter = parameters[name];
    const width = parameter?.kind === 'vector' ? parameter.default.length : 1;
    if (width > 1) cursor = Math.ceil(cursor / 4) * 4;
    const offset = cursor;
    cursor += width;
    return { name, offset, width };
  });
}

function formatCloudModuleWrapper(
  source: string,
  parameters: Readonly<Record<string, CloudParameter>>,
  switches: Readonly<Record<string, boolean>>,
): string {
  const slots = cloudRendererParameterSlots(parameters);
  const last = slots[slots.length - 1];
  if (last !== undefined && last.offset + last.width > CLOUD_PROGRAM_PARAMETER_VEC4S * 4)
    throw new Error(
      `Cloud renderer parameters exceed ${CLOUD_PROGRAM_PARAMETER_VEC4S} vec4f slots`,
    );
  const fields = slots.map(({ name, width }) => `${name}: ${width > 1 ? `vec${width}f` : 'f32'},`);
  const values = slots.map(({ offset, width }) => {
    const slot = `data[${Math.floor(offset / 4)}]`;
    return width === 4 ? slot : `${slot}.${'xyzw'.slice(offset % 4, (offset % 4) + width)}`;
  });
  return `struct CloudMediumContext { positionMeters: vec3f, heightFraction: f32, sampleDxMeters: vec3f, sampleDyMeters: vec3f, cameraRelativeMeters: vec3f, windOffsetMeters: vec3f, }
struct CloudMediumSample { extinctionPerMeter: f32, albedo: vec3f, emissivePerMeter: vec3f, materialAO: f32, }
struct CloudParameters { ${fields.length ? fields.join(' ') : 'unused: f32,'} }
${Object.entries(switches)
  .map(([name, value]) => `const ${name} = ${value};`)
  .join('\n')}
${source}
fn cloud_program_parameters(data: array<vec4f, ${CLOUD_PROGRAM_PARAMETER_VEC4S}>) -> CloudParameters {
  return CloudParameters(${values.length ? values.join(', ') : '0.0'});
}
`;
}

/**
 * The medium of one cooked program variant as kernel WGSL: the author's
 * `evaluateCloudMedium`, the types it is written against, the variant's switches, and
 * `cloud_program_parameters`, which rebuilds `CloudParameters` from the frame's parameter slots.
 * It declares no binding and no entry point; the kernel cloud trace appends its own.
 */
export function cloudMediumModule(
  source: string,
  parameters: Readonly<Record<string, CloudParameter>>,
  switches: Readonly<Record<string, boolean>>,
): string {
  if (Object.values(parameters).some((parameter) => parameter.kind === 'texture'))
    throw new Error('Textureless cloud renderer received texture parameters');
  return formatCloudModuleWrapper(source, parameters, switches);
}

function isOneArgEvaluateCloudMedium(source: string): boolean {
  const match = /\bfn\s+evaluateCloudMedium\s*\(([^)]*)\)/.exec(source);
  if (match === null) return false;
  const params = match[1]?.trim() ?? '';
  if (params.length === 0) return false;
  let angleDepth = 0;
  let parenDepth = 0;
  for (let i = 0; i < params.length; i++) {
    const ch = params[i];
    if (ch === '<') angleDepth++;
    else if (ch === '>') angleDepth = Math.max(0, angleDepth - 1);
    else if (ch === '(') parenDepth++;
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === ',' && angleDepth === 0 && parenDepth === 0) return false;
  }
  return true;
}

function stripAuthoredProgramBindings(
  source: string,
  textureNames: readonly string[],
): { readonly code: string; readonly samplerName: string | undefined } {
  let samplerName: string | undefined;
  const textureSet = new Set(textureNames);
  const code = source.replace(
    /@group\(\s*\d+\s*\)\s*@binding\(\s*\d+\s*\)\s*var\s+([a-zA-Z_][a-zA-Z0-9_]*)\s*:\s*([^;]+);/g,
    (full, name: string, typeExpr: string) => {
      const normalizedType = typeExpr.replace(/\s+/g, '');
      if (normalizedType === 'sampler') {
        samplerName ??= name;
        return '';
      }
      if (textureSet.has(name) && /^texture_(?:2d|3d)<f32>$/.test(normalizedType)) {
        return '';
      }
      return full;
    },
  );
  return { code, samplerName };
}

/**
 * Adapts either an already-wrapped `cloudMediumModule` or raw authored `evaluateCloudMedium` WGSL
 * (including 1-argument `evaluateCloudMedium(ctx)` and texture/sampler bindings) into the kernel
 * program medium contract.
 */
export function adaptCloudProgramModule(
  source: string,
  parameters: Readonly<Record<string, CloudParameter>>,
  switches: Readonly<Record<string, boolean>>,
  textureNames: readonly string[],
): { readonly wgsl: string; readonly samplerName: string | undefined } {
  const { code: stripped, samplerName } =
    textureNames.length > 0
      ? stripAuthoredProgramBindings(source, textureNames)
      : { code: source, samplerName: undefined };
  if (/\bfn\s+cloud_program_parameters\s*\(/.test(stripped)) {
    return {
      wgsl: stripped,
      samplerName: textureNames.length > 0 ? (samplerName ?? 'cloudSampler') : undefined,
    };
  }
  let body = stripped;
  if (isOneArgEvaluateCloudMedium(body)) {
    body = `${body.replace(/\bfn\s+evaluateCloudMedium\b/, 'fn _authored_evaluateCloudMedium')}
fn evaluateCloudMedium(ctx: CloudMediumContext, _params: CloudParameters) -> CloudMediumSample {
  return _authored_evaluateCloudMedium(ctx);
}`;
  }
  return {
    wgsl: formatCloudModuleWrapper(body, parameters, switches),
    samplerName: textureNames.length > 0 ? (samplerName ?? 'cloudSampler') : undefined,
  };
}
