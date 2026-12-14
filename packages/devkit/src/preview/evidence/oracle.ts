export type PreviewOracleStatus = PreviewOracle['status'];

export type PreviewOracle =
  | {
      readonly status: 'passed';
      readonly subjectBound: true;
      readonly drawCalls: number;
      readonly dispatches: number;
      readonly rendererHealthy: true;
      readonly detail: Record<string, string | number | boolean>;
    }
  | {
      readonly status: 'failed';
      readonly subjectBound: false;
      readonly drawCalls: number;
      readonly dispatches: number;
      readonly rendererHealthy: boolean;
      readonly detail: Record<string, string | number | boolean>;
    };

export function passedPreviewOracle(input: {
  readonly drawCalls: number;
  readonly dispatches?: number;
  readonly detail: Record<string, string | number | boolean>;
}): PreviewOracle {
  return {
    status: 'passed',
    subjectBound: true,
    drawCalls: input.drawCalls,
    dispatches: input.dispatches ?? 0,
    rendererHealthy: true,
    detail: { ...input.detail },
  };
}

export function failedPreviewOracle(input: {
  readonly drawCalls?: number;
  readonly dispatches?: number;
  readonly rendererHealthy?: boolean;
  readonly detail: Record<string, string | number | boolean>;
}): PreviewOracle {
  return {
    status: 'failed',
    subjectBound: false,
    drawCalls: input.drawCalls ?? 0,
    dispatches: input.dispatches ?? 0,
    rendererHealthy: input.rendererHealthy ?? false,
    detail: { ...input.detail },
  };
}

type RasterObserved = {
  readonly rendererHealthy: boolean;
  readonly drawCalls: number;
  readonly nonBlackPixels: number;
};

export interface MaterialOracleInput {
  readonly requested: {
    readonly subjectDigest: string;
    readonly program: string;
    readonly pass: string;
    readonly bindingsDigest: string;
    readonly closureDigest: string;
  };
  readonly observed: MaterialOracleInput['requested'] & RasterObserved;
}

export interface MeshOracleInput {
  readonly requested: {
    readonly subjectDigest: string;
    readonly vertexDigest: string;
    readonly indexDigest: string;
    readonly submeshDigest: string;
    readonly aabbDigest: string;
    readonly aabb?: readonly [number, number, number, number, number, number];
    readonly submeshCount?: number;
    readonly materialSlotCount?: number;
  };
  readonly observed: MeshOracleInput['requested'] & RasterObserved;
}

export interface VfxOracleInput {
  readonly requested: {
    readonly subjectDigest: string;
    readonly programFingerprint: string;
    readonly emitterDigest: string;
    readonly sampleDigest: string;
    readonly boundsDigest: string;
    readonly computeDigest: string;
    readonly indirectDigest: string;
    readonly contactSheetDigest?: string;
    readonly authoredBounds?: readonly [number, number, number, number, number, number];
    readonly seed?: number;
    readonly delta?: number;
    readonly timelineFrames?: number;
  };
  readonly observed: VfxOracleInput['requested'] & {
    readonly rendererHealthy: boolean;
    readonly dispatches: number;
    readonly indirectDraws: number;
    readonly subjectOutputs: number;
    readonly nonBlackPixels: number;
  };
}

export interface TextureOracleInput {
  readonly requested: {
    readonly subjectDigest: string;
    readonly boundDigest: string;
    readonly dimensions: readonly [number, number];
    readonly format: string;
    readonly colorSpace: string;
    readonly mipCount: number;
    readonly uvDigest: string;
    readonly filter: string;
    readonly bindingDigest: string;
  };
  readonly observed: TextureOracleInput['requested'] &
    RasterObserved & {
      readonly payloadClass: 'black' | 'transparent' | 'single-channel' | 'color';
    };
}

function firstMismatch(
  requested: Record<string, unknown>,
  observed: Record<string, unknown>,
): string | undefined {
  return Object.keys(requested).find((key) => {
    const req = requested[key];
    const obs = observed[key];
    return typeof req === 'object' || typeof obs === 'object'
      ? JSON.stringify(req) !== JSON.stringify(obs)
      : req !== obs;
  });
}

function evaluateOracle(
  kind: 'material' | 'mesh' | 'vfx' | 'texture',
  requested: Record<string, unknown>,
  observed: Record<string, unknown>,
  healthy: boolean,
  facts: {
    readonly drawCalls: number;
    readonly dispatches?: number;
    readonly rendererHealthy: boolean;
    readonly detail: Record<string, string | number | boolean>;
  },
): PreviewOracle {
  const mismatch = firstMismatch(requested, observed);
  const str = (v: unknown) => (typeof v === 'string' ? v : 'unknown');
  const result = {
    ...facts,
    detail: {
      kind,
      mismatch: mismatch ?? 'none',
      requestedSubjectDigest: str(requested.subjectDigest),
      observedSubjectDigest: str(observed.subjectDigest),
      requestedOwnerDigest: JSON.stringify(requested),
      observedOwnerDigest: JSON.stringify(observed),
      ...facts.detail,
    },
  };
  return mismatch === undefined && healthy
    ? passedPreviewOracle(result)
    : failedPreviewOracle(result);
}

export function evaluateMaterialOracle(input: MaterialOracleInput): PreviewOracle {
  const { drawCalls, rendererHealthy } = input.observed;
  return evaluateOracle(
    'material',
    input.requested,
    input.observed,
    rendererHealthy && drawCalls > 0,
    {
      drawCalls,
      rendererHealthy,
      detail: { rendererHealthy },
    },
  );
}

export function evaluateMeshOracle(input: MeshOracleInput): PreviewOracle {
  const { drawCalls, rendererHealthy } = input.observed;
  return evaluateOracle('mesh', input.requested, input.observed, rendererHealthy && drawCalls > 0, {
    drawCalls,
    rendererHealthy,
    detail: { rendererHealthy },
  });
}

const identityRecord = (input: Record<string, unknown>): Record<string, string> =>
  Object.fromEntries(
    Object.entries(input).map(([k, v]) => [k, Array.isArray(v) ? JSON.stringify(v) : String(v)]),
  );

export function evaluateVfxOracle(input: VfxOracleInput): PreviewOracle {
  const obs = input.observed;
  const healthy =
    obs.rendererHealthy && obs.dispatches > 0 && obs.indirectDraws > 0 && obs.subjectOutputs > 0;
  return evaluateOracle('vfx', identityRecord(input.requested), identityRecord(obs), healthy, {
    drawCalls: obs.indirectDraws,
    dispatches: obs.dispatches,
    rendererHealthy: healthy,
    detail: {
      rendererHealthy: obs.rendererHealthy,
      indirectDraws: obs.indirectDraws,
      subjectOutputs: obs.subjectOutputs,
      nonBlackPixels: obs.nonBlackPixels,
    },
  });
}

export function evaluateTextureOracle(input: TextureOracleInput): PreviewOracle {
  const obs = input.observed;
  const healthy = obs.rendererHealthy && obs.drawCalls > 0;
  return evaluateOracle('texture', identityRecord(input.requested), identityRecord(obs), healthy, {
    drawCalls: obs.drawCalls,
    dispatches: 0,
    rendererHealthy: healthy,
    detail: {
      rendererHealthy: obs.rendererHealthy,
      payloadClass: obs.payloadClass,
      nonBlackPixels: obs.nonBlackPixels,
    },
  });
}
