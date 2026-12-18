import { getAdmittedParamSchemaInterface, type ParamSchemaEntry } from '@forgeax/engine-types';
import type { KernelVertexStreamRange as MeshVertexStreamRange } from './color-space.js';

export function bindMeshVertexStreams(
  commands: Pick<GPURenderCommandsMixin, 'setVertexBuffer'>,
  buffer: GPUBuffer,
  streams: readonly MeshVertexStreamRange[] | undefined,
): number {
  if (streams === undefined) {
    commands.setVertexBuffer(0, buffer);
    return 1;
  }
  for (let slot = 0; slot < streams.length; slot++) {
    const range = streams[slot];
    if (range === undefined) throw new Error('Missing resident mesh vertex stream range');
    commands.setVertexBuffer(slot, buffer, range.offset, range.size);
  }
  return streams.length;
}
export function materialUsesDirectDfgLut(
  schema: readonly { readonly name: string; readonly type: string }[] | undefined,
): boolean {
  if (schema === undefined) return false;
  const admitted = getAdmittedParamSchemaInterface(schema as readonly ParamSchemaEntry[]);
  if (admitted !== undefined)
    return admitted.parameterTypes.get('directMultiscatteringLut') === 'u32';
  return schema.some((entry) => entry.name === 'directMultiscatteringLut' && entry.type === 'u32');
}
const MAX_TEXTURE_MIP_SKIP = 32;
export function assertTextureMipSkip(value: number): void {
  if (!Number.isInteger(value) || value < 0 || value > MAX_TEXTURE_MIP_SKIP)
    throw new RangeError(
      `textureMipSkip must be an integer from 0 to ${MAX_TEXTURE_MIP_SKIP}; received ${value}`,
    );
}
export const DEVICE_RESOURCE_KINDS = [
  'device',
  'listener',
  'surface',
  'shader',
  'pipeline',
  'buffer',
  'texture',
  'binding',
  'scene-table',
  'feature',
  'post-effect',
] as const;
export type DeviceResourceKind = (typeof DEVICE_RESOURCE_KINDS)[number];
export type DeviceScopeReceipt = Readonly<Record<'generation' | 'resourceCount', number>> & {
  readonly owner: string;
};
