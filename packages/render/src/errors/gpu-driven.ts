import { definePolicyError } from './factory';

export type GpuDrivenPreparationErrorCode = keyof typeof ERROR_POLICY;

export type GpuDrivenPreparationReason =
  | 'material-receipt-missing'
  | 'material-abi-not-executable'
  | 'uv-set-missing'
  | 'reflection-receipt-mismatch'
  | 'vertex-semantic-mismatch'
  | 'alpha-mask-receipt-missing'
  | 'material-resource-missing'
  | 'material-resolution-failed'
  | 'water-mesh-publication-missing'
  | 'generation-stale'
  | 'skin-address-missing'
  | 'skin-inputs-missing'
  | 'shadow-ownership-missing';

/** Closed next action; AI callers never need to parse an error message. */
export type GpuDrivenRecoveryAction =
  | 'rebuild-producer'
  | 'route-cpu-lane'
  | 'retry-same-draw'
  | 'rebuild-generation'
  | 'stop-promotion';

export interface GpuDrivenPreparationErrorDetail {
  readonly reason: GpuDrivenPreparationReason;
  readonly owner: 'material' | 'geometry' | 'skin' | 'generation' | 'shadow';
  readonly expected?: string;
  readonly actual?: string;
  readonly expectedGeneration?: number;
  readonly actualGeneration?: number;
  readonly cause?: unknown;
  readonly recovery?: GpuDrivenRecoveryAction;
}

const ERROR_POLICY = {
  'missing-material-receipt': {
    expected: 'a producer-owned material program receipt is present',
    hint: 'cook and load the selected material program artifact, then retry preparation',
    recovery: 'rebuild-producer',
  },
  'material-abi-not-executable': {
    expected: 'the published material ABI fits the GPU Scene submission layout',
    hint: 'recook the material with a scene-index ABI supported by the GPU-driven owner or keep it on its authored lane',
    recovery: 'route-cpu-lane',
  },
  'material-resolution-failed': {
    expected: 'a valid WaterMesh material snapshot can be resolved',
    hint: 'repair the material content or its cooked program before publishing the WaterMesh owner',
    recovery: 'rebuild-producer',
  },
  'missing-uv': {
    expected: 'the geometry exposes every UV set named by the material receipt',
    hint: 'repair the geometry UV semantic or route the draw to the CPU semantic lane',
    recovery: 'route-cpu-lane',
  },
  'reflection-mismatch': {
    expected: 'the loaded reflection receipt matches the artifact layout identity',
    hint: 'rebuild the material artifact and reflection from one source, then retry',
    recovery: 'rebuild-producer',
  },
  'vertex-input-mismatch': {
    expected: 'geometry vertex semantics match the material reflection receipt',
    hint: 'repair the geometry vertex semantic layout or route the draw to the CPU lane',
    recovery: 'route-cpu-lane',
  },
  'alpha-mask-mismatch': {
    expected: 'the Alpha Mask cutoff is present in the material receipt',
    hint: 'declare the pass coverage cutoff in the material schema and recook it',
    recovery: 'rebuild-producer',
  },
  'resource-not-ready': {
    expected: 'all material resource slots have resolved handles',
    hint: 'resolve the declared texture and sampler resources before recording',
    recovery: 'retry-same-draw',
  },
  'stale-generation': {
    expected: 'receipt and prepared inputs belong to the requested generation',
    hint: 'discard stale GPU facts, rebuild the producer receipt, and retry the same draw',
    recovery: 'rebuild-generation',
  },
  'skin-receipt-mismatch': {
    expected: 'skinned geometry has a current palette address receipt',
    hint: 'rebuild the Skin palette receipt for this generation before recording',
    recovery: 'rebuild-producer',
  },
  'shadow-ownership': {
    expected: 'every declared ShadowCaster pass has one GPU-compatible draw-item owner',
    hint: 'repair the ShadowCaster producer membership or keep the residual on its explicit CPU lane',
    recovery: 'route-cpu-lane',
  },
} satisfies Record<string, { expected: string; hint: string; recovery: GpuDrivenRecoveryAction }>;

export class GpuDrivenPreparationError extends definePolicyError(ERROR_POLICY, {
  message: (code, policy) => `[GpuDrivenPreparationError ${code}] ${policy.expected}`,
  transform: (_code, policy, detail: GpuDrivenPreparationErrorDetail) =>
    Object.freeze({ ...detail, recovery: detail.recovery ?? policy.recovery }),
}) {}
