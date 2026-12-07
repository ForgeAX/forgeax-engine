import type { CloudParameter, CloudParameterValue } from '../contracts';

export function cloudRendererParameterNames(
  parameters: Readonly<Record<string, CloudParameter>>,
): readonly string[] {
  return Object.keys(parameters)
    .sort()
    .filter((name) => parameters[name]?.kind !== 'static');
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
