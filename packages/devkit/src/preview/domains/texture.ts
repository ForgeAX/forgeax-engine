import { numMipLevels } from '@forgeax/engine-types';
import { evaluateTextureOracle, type TextureOracleInput } from '../evidence/oracle.js';
import { isRecord } from '../host.js';
import {
  finishPreviewResult,
  invalidSubjectField,
  nonEmptyString,
  obsStrings,
  type ResourcePreviewArgs,
  type ResourcePreviewInput,
  type ResourceSubject,
  readResourceSubject,
  requireReadyRenderer,
  resolveOwnerFacts,
  subjectFailure,
  subjectKindMismatch,
} from './subject.js';

export interface TextureSubjectInspection {
  readonly subjectDigest: string;
  readonly boundDigest: string;
  readonly dimensions: readonly [number, number];
  readonly format: string;
  readonly colorSpace: string;
  readonly mipCount: number;
  readonly uvDigest: string;
  readonly filter: string;
  readonly bindingDigest: string;
  readonly payloadClass: TextureOracleInput['observed']['payloadClass'];
}

type InspectionResult =
  | { readonly ok: true; readonly value: TextureSubjectInspection }
  | ReturnType<typeof subjectFailure>;

const finiteNum = (
  record: Record<string, unknown> | undefined,
  field: string,
): number | undefined => {
  const value = record?.[field];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
};

const isPosInt = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value > 0;

function positiveExtent2d(value: unknown): readonly [number, number] | undefined {
  return Array.isArray(value) && value.length === 2 && isPosInt(value[0]) && isPosInt(value[1])
    ? [value[0], value[1]]
    : undefined;
}

function resolveTextureDimensions(
  asset: Record<string, unknown>,
): readonly [number, number] | undefined {
  const direct = positiveExtent2d(asset.dimensions);
  if (direct !== undefined) return direct;
  const shape = isRecord(asset.shape) ? asset.shape : undefined;
  const extent = shape !== undefined && isRecord(shape.extent) ? shape.extent : undefined;
  return (
    positiveExtent2d([finiteNum(extent, 'width'), finiteNum(extent, 'height')]) ??
    positiveExtent2d([finiteNum(asset, 'width'), finiteNum(asset, 'height')])
  );
}

function resolveTextureMipCount(
  asset: Record<string, unknown>,
  ownerFacts: Readonly<Record<string, unknown>> | undefined,
  dimensions: readonly [number, number] | undefined,
): number | 'invalid-packed' {
  const mips = isRecord(asset.mips) ? asset.mips : undefined;
  if (mips?.kind === 'packed') {
    const levels = finiteNum(mips, 'levelCount');
    return isPosInt(levels) ? levels : 'invalid-packed';
  }
  if (mips?.kind === 'none') return 1;
  if (mips?.kind === 'generate' && dimensions !== undefined) {
    const shape = isRecord(asset.shape) ? asset.shape : undefined;
    const extent = shape !== undefined && isRecord(shape.extent) ? shape.extent : undefined;
    const depth = shape?.viewDimension === '3d' ? (finiteNum(extent, 'depth') ?? 1) : 1;
    return numMipLevels({ width: dimensions[0], height: dimensions[1] }, depth);
  }
  return (
    finiteNum(asset, 'mipCount') ??
    finiteNum(asset, 'mipLevelCount') ??
    finiteNum(ownerFacts as Record<string, unknown> | undefined, 'mipCount') ??
    finiteNum(ownerFacts as Record<string, unknown> | undefined, 'mipLevelCount') ??
    1
  );
}

function isTexturePayloadClass(value: unknown): value is TextureSubjectInspection['payloadClass'] {
  return (
    value === 'black' || value === 'transparent' || value === 'single-channel' || value === 'color'
  );
}

function payloadBytes(data: unknown): readonly number[] | undefined {
  if (data instanceof Uint8Array || data instanceof Uint8ClampedArray)
    return data.length > 0 ? [...data] : undefined;
  return Array.isArray(data) && data.length > 0 && data.every((v) => typeof v === 'number')
    ? data
    : undefined;
}

function classifyPayload(
  data: unknown,
  format: string | undefined,
): TextureSubjectInspection['payloadClass'] | undefined {
  const bytes = payloadBytes(data);
  if (bytes === undefined) return undefined;
  if (bytes.every((value) => value === 0)) return 'black';
  const fmt = format?.toLowerCase() ?? '';
  if (fmt.startsWith('r') && !fmt.startsWith('rg')) return 'single-channel';
  if (fmt.startsWith('rgba') || fmt.startsWith('bgra')) {
    const alpha = bytes.filter((_, index) => (index + 1) % 4 === 0);
    if (alpha.length > 0 && alpha.every((value) => value === 0)) return 'transparent';
  }
  return 'color';
}

function readTextureBindings(asset: Record<string, unknown>, input: ResourceSubject) {
  const ownerFacts = resolveOwnerFacts(asset, input.ownerFacts);
  const str = (field: string) =>
    nonEmptyString(asset[field]) ?? nonEmptyString(ownerFacts?.[field]);
  const subjectDigest = str('digest') ?? input.digest ?? str('subjectDigest');
  const [boundDigest, uvDigest, bindingDigest, format, colorSpace, filter] = [
    'boundDigest',
    'uvDigest',
    'bindingDigest',
    'format',
    'colorSpace',
    'filter',
  ].map(str);
  const payloadClass = str('payloadClass') ?? classifyPayload(asset.data, format);
  if (
    !subjectDigest ||
    !boundDigest ||
    !uvDigest ||
    !bindingDigest ||
    !format ||
    !colorSpace ||
    !filter ||
    !isTexturePayloadClass(payloadClass)
  )
    return undefined;
  return {
    subjectDigest,
    boundDigest,
    uvDigest,
    bindingDigest,
    format,
    colorSpace,
    filter,
    payloadClass,
  };
}

export function inspectTextureSubject(input: ResourceSubject): InspectionResult {
  if (!isRecord(input.asset) || input.asset.kind !== 'texture')
    return subjectKindMismatch(input, 'a TextureAsset with kind texture');
  const asset = input.asset;
  const ownerFacts = resolveOwnerFacts(asset, input.ownerFacts);
  const dimensions = resolveTextureDimensions(asset);
  const mipCount = resolveTextureMipCount(asset, ownerFacts, dimensions);
  if (mipCount === 'invalid-packed')
    return invalidSubjectField(input.guid, 'mips.levelCount', 'TextureAsset packed mip metadata');
  const bindings = readTextureBindings(asset, input);
  if (bindings === undefined || dimensions === undefined || !isPosInt(mipCount))
    return invalidSubjectField(
      input.guid,
      'digest/dimensions/format/colorSpace/mipCount/uv/filter/binding',
      'TextureAsset dimensions and owner binding facts',
    );
  return {
    ok: true,
    value: {
      ...bindings,
      dimensions,
      mipCount,
    },
  };
}

export async function executeTexturePreview(
  args: ResourcePreviewArgs,
  input: ResourcePreviewInput,
) {
  const loaded = readResourceSubject(args.guid, input, 'texture');
  if (!loaded.ok) return loaded;
  const inspected = inspectTextureSubject(loaded.value);
  if (!inspected.ok) return inspected;
  const ready = requireReadyRenderer(
    input,
    'shared World and Renderer texture stage to produce an observed output',
    false,
  );
  const drawCalls = input.renderer?.texture?.drawCalls ?? input.renderer?.drawCalls ?? 0;
  if (!ready.ok || drawCalls <= 0)
    return ready.ok
      ? subjectFailure(
          'resource-preview-oracle-failed',
          'shared World and Renderer texture stage to produce an observed output',
          { phase: 'renderer', runId: input.runId },
        )
      : ready;
  const { renderer, observation } = ready;
  if (!isTexturePayloadClass(observation.payloadClass))
    return subjectFailure(
      'resource-preview-oracle-failed',
      'the rendered texture observation to classify the actual payload',
      { phase: 'renderer-observation', runId: input.runId },
    );
  if (observation.rendererTextureResident !== true)
    return subjectFailure(
      'resource-preview-oracle-failed',
      'the Renderer to report a resident texture binding for the preview draw',
      { phase: 'renderer-texture-binding', runId: input.runId },
    );
  const observed: TextureOracleInput['observed'] = {
    ...obsStrings(observation, [
      'subjectDigest',
      'boundDigest',
      'format',
      'colorSpace',
      'uvDigest',
      'filter',
      'bindingDigest',
    ]),
    dimensions: positiveExtent2d(observation.dimensions) ?? [0, 0],
    mipCount: typeof observation.mipCount === 'number' ? observation.mipCount : 0,
    rendererHealthy: renderer.rendererReady && renderer.worldReady,
    drawCalls,
    nonBlackPixels: renderer.nonBlackPixels,
    payloadClass: observation.payloadClass,
  };
  return finishPreviewResult(
    'texture',
    args.guid,
    inspected.value.subjectDigest,
    input,
    evaluateTextureOracle({ requested: inspected.value, observed }),
    'the rendered texture binding observation to match the loaded owner facts',
    {
      quad: { projection: 'orthographic', aspect: 'preserving', stage: 'unlit-checker' },
      binding: { filter: inspected.value.filter, digest: inspected.value.bindingDigest },
    },
  );
}
