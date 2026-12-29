import {
  assembleRuntimePackContent,
  buildScriptablePack,
  createStandardAssetOutputProducerRegistry,
  projectImportProductForBuild,
  type RuntimePackContent,
  stageRuntimePackOutput,
} from '@forgeax/engine-import';
import type { NativeCooker } from '@forgeax/engine-pack/native-cooker';
import {
  AssetGuid,
  type DirectPackJson,
  definePackageId,
  type PackOutputMap,
  projectScriptablePackSceneComponents,
  type ScriptablePackSceneComponentInput,
} from '@forgeax/engine-pack/source';
import { ok, sha256 } from '@forgeax/engine-types';
import type { Plugin } from 'vite';

export interface WorkspacePackCookInput {
  readonly packageId: string;
  readonly sourcePath: string;
  readonly outputs: PackOutputMap;
  readonly dependencies: Readonly<Record<string, string>>;
  readonly sceneComponents?: readonly ScriptablePackSceneComponentInput[];
  readonly signal: AbortSignal;
}

export type WorkspacePackCookPlugin = Plugin & {
  prepareContent(input: WorkspacePackCookInput): Promise<RuntimePackContent>;
};

const GENERIC_COOK_WRAPPER_CODES = new Set(['native-cook-failed', 'produce-failed']);

function asErrorRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function nonEmptyCookString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function parseProducerError(producer: unknown): unknown {
  if (typeof producer !== 'string') return producer;
  const trimmed = producer.trim();
  if (!trimmed.startsWith('{')) return trimmed.length > 0 ? trimmed : undefined;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return trimmed;
  }
}

function mergeCookCauseRecord(
  outer: Record<string, unknown>,
  outerDetail: Record<string, unknown> | undefined,
  rawCause: unknown,
  causeRec: Record<string, unknown>,
  sourcePath: string,
): Record<string, unknown> {
  const innerCode = nonEmptyCookString(causeRec.code) ?? outer.code;
  const innerExpected = nonEmptyCookString(causeRec.expected) ?? outer.expected;
  const innerHint =
    nonEmptyCookString(causeRec.hint) ?? nonEmptyCookString(causeRec.message) ?? outer.hint;
  const innerDetail = asErrorRecord(causeRec.detail);
  return {
    ...outer,
    code: innerCode,
    ...(innerExpected === undefined ? {} : { expected: innerExpected }),
    ...(innerHint === undefined ? {} : { hint: innerHint }),
    detail: { ...(outerDetail ?? {}), ...(innerDetail ?? {}), sourcePath },
    cause: rawCause,
  };
}

function unwrapCookFailure(error: unknown, sourcePath: string): unknown {
  const outer = asErrorRecord(error);
  if (!outer || !GENERIC_COOK_WRAPPER_CODES.has(String(outer.code ?? ''))) return error;
  const outerDetail = asErrorRecord(outer.detail);
  const rawCause = outer.cause ?? outerDetail?.cause ?? parseProducerError(outerDetail?.producer);
  const causeRec = asErrorRecord(rawCause);
  if (causeRec !== undefined) {
    return mergeCookCauseRecord(outer, outerDetail, rawCause, causeRec, sourcePath);
  }
  const causeText = nonEmptyCookString(rawCause);
  if (causeText !== undefined) {
    return {
      ...outer,
      hint: causeText,
      detail: { ...(outerDetail ?? {}), sourcePath, reason: causeText },
    };
  }
  return error;
}

/** The serving project's cooker session also prepares unsaved authoring candidates. */
export function workspacePackCookPlugin(cookers: readonly NativeCooker[]): WorkspacePackCookPlugin {
  return {
    name: 'forgeax:workspace-pack-cook',
    async prepareContent(input) {
      input.signal.throwIfAborted();
      for (const [sourceKey, output] of Object.entries(input.outputs)) {
        if (output.kind === 'plugin')
          throw {
            code: 'pack-source-output-invalid',
            expected: 'a prepared plugin program closure before adopting a mixed cooked draft',
            hint: 'prepare and retain plugin programs before previewing this Pack',
            detail: { sourcePath: input.sourcePath, sourceKey },
          };
      }
      const buildResult = await buildScriptablePack({
        definition: {
          schemaVersion: '2.0.0',
          packageId: definePackageId(input.packageId),
          ...(input.sceneComponents ? { sceneComponents: input.sceneComponents } : {}),
          build: () => ok(input.outputs),
        },
        sourcePath: input.sourcePath,
        outputs: createStandardAssetOutputProducerRegistry(
          projectScriptablePackSceneComponents(input.sceneComponents),
        ),
        cookers,
      });
      if (!buildResult.ok) throw unwrapCookFailure(buildResult.error, input.sourcePath);
      const product = buildResult.value;
      input.signal.throwIfAborted();
      const keys = new Map(
        product.stagedOutputs.map((output) => [AssetGuid.format(output.guid), output.sourceKey]),
      );
      const assets: Record<string, DirectPackJson['assets'][string]> = {};
      const blobs: NonNullable<RuntimePackContent['blobs']> = {};
      for (const asset of projectImportProductForBuild(product.product).assets) {
        const sourceKey = keys.get(asset.guid);
        if (!sourceKey) throw new Error(`Missing prepared output identity: ${asset.guid}`);
        assets[sourceKey] = await stageRuntimePackOutput(
          asset,
          blobs,
          false,
          (bytes) => `sha256:${sha256(bytes)}`,
        );
      }
      input.signal.throwIfAborted();
      return assembleRuntimePackContent(input.packageId, assets, blobs, {
        dependencies: input.dependencies,
      });
    },
  };
}
