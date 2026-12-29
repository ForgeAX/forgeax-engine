import { evaluateMaterialOracle, type MaterialOracleInput } from '../evidence/oracle.js';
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

interface MaterialSubjectInspection {
  readonly subjectDigest: string;
  readonly program: string;
  readonly pass: string;
  readonly bindingsDigest: string;
  readonly closureDigest: string;
}

/** Portable sampled-texture budget the material owner reported for the Standard program. */
interface MaterialSampledTextureBudgetFacts {
  readonly limit: number;
  readonly required: number;
  readonly transmission: 'none' | 'dedicated' | 'shared' | 'exceeded';
  readonly conflicts: readonly string[];
  readonly parallax: 'none' | 'parallax' | 'normal-mapping';
  /** Readiness warnings derived from the facts above. */
  readonly warnings: readonly string[];
}

const TRANSMISSION_BUDGET_KINDS = new Set(['none', 'dedicated', 'shared', 'exceeded']);
const PARALLAX_BUDGET_KINDS = new Set(['none', 'parallax', 'normal-mapping']);

export function materialSampledTextureBudgetFacts(
  ownerFacts: Readonly<Record<string, unknown>> | undefined,
): MaterialSampledTextureBudgetFacts | undefined {
  const limit = ownerFacts?.sampledTextureLimit;
  const required = ownerFacts?.sampledTextureRequired;
  const transmission = ownerFacts?.sampledTextureTransmission;
  const conflicts = ownerFacts?.sampledTextureConflicts;
  const parallax = ownerFacts?.sampledTextureParallax ?? 'none';
  if (
    typeof limit !== 'number' ||
    typeof required !== 'number' ||
    typeof transmission !== 'string' ||
    !TRANSMISSION_BUDGET_KINDS.has(transmission) ||
    typeof conflicts !== 'string' ||
    typeof parallax !== 'string' ||
    !PARALLAX_BUDGET_KINDS.has(parallax)
  )
    return undefined;
  return {
    limit,
    required,
    transmission: transmission as MaterialSampledTextureBudgetFacts['transmission'],
    conflicts: conflicts.length === 0 ? [] : conflicts.split(','),
    parallax: parallax as MaterialSampledTextureBudgetFacts['parallax'],
    warnings:
      parallax === 'normal-mapping'
        ? [
            `parallax displacement falls back to plain normal mapping: ${transmission} transmission hosts its height pair at the ${limit}-texture sampled-texture budget tier`,
          ]
        : [],
  };
}

type InspectionResult =
  | { readonly ok: true; readonly value: MaterialSubjectInspection }
  | ReturnType<typeof subjectFailure>;

function inspectMaterialSubject(input: ResourceSubject): InspectionResult {
  if (!isRecord(input.asset) || input.asset.kind !== 'material') {
    return subjectKindMismatch(input, 'a MaterialAsset with kind material');
  }
  const passes = input.asset.passes;
  if (!Array.isArray(passes) || passes.length === 0) {
    return invalidSubjectField(input.guid, 'passes', 'a MaterialAsset with at least one pass');
  }
  const first =
    passes.find((pass) => {
      if (!isRecord(pass)) return false;
      const tags =
        isRecord(pass.renderState) && isRecord(pass.renderState.tags)
          ? pass.renderState.tags
          : undefined;
      const mode = tags?.LightMode ?? pass.name;
      return !/shadow|depth/i.test(String(mode));
    }) ?? passes[0];
  if (!isRecord(first) || typeof first.name !== 'string' || !isRecord(first.program)) {
    return invalidSubjectField(input.guid, 'passes[0]', 'every material pass to declare a program');
  }
  if (typeof first.program.module !== 'string' || first.program.module.length === 0) {
    return invalidSubjectField(
      input.guid,
      'passes[0].program.module',
      'the material program module identity to be present',
    );
  }
  const ownerFacts = resolveOwnerFacts(input.asset, input.ownerFacts);
  const subjectDigest = nonEmptyString(
    input.asset.digest ?? input.digest ?? ownerFacts?.subjectDigest,
  );
  const bindingsDigest = nonEmptyString(input.asset.bindingsDigest ?? ownerFacts?.bindingsDigest);
  const closureDigest = nonEmptyString(input.asset.closureDigest ?? ownerFacts?.closureDigest);
  if (subjectDigest === undefined || bindingsDigest === undefined || closureDigest === undefined) {
    return invalidSubjectField(
      input.guid,
      'ownerFacts',
      'the MaterialAsset owner to publish subject, bindings, and closure digests',
    );
  }
  return {
    ok: true,
    value: {
      subjectDigest,
      program: first.program.module,
      pass: first.name,
      bindingsDigest,
      closureDigest,
    },
  };
}

export async function executeMaterialPreview(
  args: ResourcePreviewArgs,
  input: ResourcePreviewInput,
) {
  const loaded = readResourceSubject(args.guid, input, 'material');
  if (!loaded.ok) return loaded;
  const inspected = inspectMaterialSubject(loaded.value);
  if (!inspected.ok) return inspected;
  const sampledTextureBudget = materialSampledTextureBudgetFacts(
    resolveOwnerFacts(loaded.value.asset, loaded.value.ownerFacts),
  );
  const ready = requireReadyRenderer(input);
  if (!ready.ok) return ready;
  const { renderer, observation: obs } = ready;
  const rendererErrors = renderer.rendererErrors ?? [];
  const observed: MaterialOracleInput['observed'] = {
    ...obsStrings(obs, ['subjectDigest', 'program', 'pass', 'bindingsDigest', 'closureDigest']),
    rendererHealthy: renderer.rendererReady && renderer.worldReady && rendererErrors.length === 0,
    drawCalls: renderer.drawCalls,
    nonBlackPixels: renderer.nonBlackPixels,
  };
  const oracle = evaluateMaterialOracle({ requested: inspected.value, observed });
  if (rendererErrors.length > 0) {
    return subjectFailure(
      'resource-preview-oracle-failed',
      'the material shader to compile and render without renderer errors',
      {
        phase: 'oracle',
        runId: input.runId,
        ...oracle.detail,
        oracle: {
          status: oracle.status,
          rendererHealthy: oracle.rendererHealthy,
          drawCalls: oracle.drawCalls,
        },
        compileErrors: rendererErrors.map((entry) => ({
          code: entry.code,
          message: entry.message,
          ...(entry.frame === undefined ? {} : { frame: entry.frame }),
        })),
      },
    );
  }
  return finishPreviewResult(
    'material',
    args.guid,
    inspected.value.subjectDigest,
    input,
    oracle,
    'the rendered material observation to match the loaded owner facts',
    sampledTextureBudget === undefined ? undefined : { sampledTextureBudget },
  );
}
