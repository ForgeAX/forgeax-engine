import { AUDIO_ERROR_HINTS } from '@forgeax/engine-types';
import {
  EXECUTION_CAPABILITY_NAMES,
  EXECUTION_WORKERS,
  type ExecutionAudioReport,
  type ExecutionCapabilities,
  type ExecutionReport,
  type ExecutionSelection,
  type ExecutionWorker,
  type ExecutionWorkerDecision,
} from './types';

export const EXECUTION_REPORT_SCHEMA_VERSION = 4 as const;

type Rec = Record<string, unknown>;
type Rule = (value: unknown) => boolean;

const isRecord = (value: unknown): value is Rec =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const isBool: Rule = (v) => typeof v === 'boolean';
const isStr: Rule = (v) => typeof v === 'string';
const nonEmptyStr: Rule = (v) => typeof v === 'string' && v.length > 0;
const intMin =
  (min: number, safe = false): Rule =>
  (v) =>
    typeof v === 'number' && (safe ? Number.isSafeInteger(v) : Number.isInteger(v)) && v >= min;
const nonNegInt = intMin(0);
const nonNegSafeInt = intMin(0, true);
const nonNegFinite: Rule = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const oneOf =
  (values: readonly string[]): Rule =>
  (v) =>
    typeof v === 'string' && values.includes(v);

function exactRecord(
  value: unknown,
  required: Record<string, Rule>,
  optional: Record<string, Rule> = {},
): value is Rec {
  if (!isRecord(value)) return false;
  let expectedCount = 0;
  for (const [k, rule] of Object.entries(required)) {
    if (!(k in value) || !rule(value[k])) return false;
    expectedCount++;
  }
  for (const [k, rule] of Object.entries(optional)) {
    if (k in value) {
      if (!rule(value[k])) return false;
      expectedCount++;
    }
  }
  return Object.keys(value).length === expectedCount;
}

function exactCounters(value: unknown, keys: readonly string[], safe = false): boolean {
  const rule = safe ? nonNegSafeInt : nonNegInt;
  return (
    isRecord(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((k) => k in value && rule(value[k]))
  );
}

const isMeasurement: Rule = (v) =>
  exactRecord(v, {
    samples: intMin(1),
    p50: nonNegFinite,
    p95: nonNegFinite,
    p99: nonNegFinite,
    jitter: nonNegFinite,
  });

const isAudioError = (value: unknown, detailOptional: boolean): boolean =>
  exactRecord(
    value,
    {
      code: (c) => typeof c === 'string' && Object.hasOwn(AUDIO_ERROR_HINTS, c),
      expected: isStr,
      hint: isStr,
      ...(detailOptional ? {} : { detail: () => true }),
    },
    detailOptional ? { detail: () => true } : {},
  );

export function isExecutionReport(value: unknown): value is ExecutionReport {
  if (
    !exactRecord(
      value,
      {
        schemaVersion: (v) => v === EXECUTION_REPORT_SCHEMA_VERSION,
        workers: (w) =>
          isRecord(w) &&
          Object.keys(w).length === EXECUTION_WORKERS.length &&
          EXECUTION_WORKERS.every((k) => k in w),
        capabilities: (c) => areCapabilityFacts(c as ExecutionCapabilities | undefined),
        engine: isRecord,
        world: isWorldSection,
        kernelDispatch: isKernelDispatchSection,
        frame: isFrameSection,
        performance: isPerformanceSection,
        audio: isAudioSection,
        fault: isFaultSection,
      },
      { render: isRecord },
    )
  )
    return false;
  const report = value as unknown as ExecutionReport;
  if (!EXECUTION_WORKERS.every((worker) => isWorkerDecision(report.workers, worker))) return false;
  if (report.render !== undefined && !isRenderSection(report.render, report.workers.render))
    return false;
  return isEngineSection(report.engine, report.workers.engine);
}

function isWorkerDecision(workers: ExecutionSelection, worker: ExecutionWorker): boolean {
  const decision = workers[worker];
  if (
    !exactRecord(decision, {
      requested: (v) => v === 'auto' || typeof v === 'boolean',
      enabled: isBool,
      reason: oneOf(['enabled', 'disabled', 'engine-disabled', 'capability-unavailable']),
      missingCapabilities: (v) =>
        Array.isArray(v) && v.every((name) => EXECUTION_CAPABILITY_NAMES.includes(name)),
    })
  )
    return false;
  const d = decision as unknown as ExecutionWorkerDecision;
  if (d.enabled !== (d.reason === 'enabled')) return false;
  if ((d.requested === false) !== (d.reason === 'disabled')) return false;
  if (d.requested === true && !d.enabled) return false;
  if ((d.reason === 'capability-unavailable') !== d.missingCapabilities.length > 0) return false;
  if (worker !== 'engine' && !workers.engine.enabled && d.enabled) return false;
  return !(d.reason === 'engine-disabled' && (worker === 'engine' || workers.engine.enabled));
}

function areCapabilityFacts(capabilities: ExecutionCapabilities | undefined): boolean {
  return (
    capabilities !== undefined &&
    EXECUTION_CAPABILITY_NAMES.every((name) => {
      const fact = capabilities[name];
      return typeof fact?.available === 'boolean' && typeof fact.reason === 'string';
    })
  );
}

type ExecutionRenderSection = NonNullable<ExecutionReport['render']>;

const isRenderCapabilities: Rule = (v) =>
  exactRecord(v, {
    backendKind: oneOf(['webgpu', 'wgpu-native', 'wgpu-webgl2', 'null']),
    compute: isBool,
    storageBuffer: isBool,
  });

const isRenderQualityLoss: Rule = (v) =>
  Array.isArray(v) &&
  v.length > 0 &&
  v.every(oneOf(['compute', 'storage-buffer', 'rgba16float-renderable']));

const isRenderBackendSelection: Rule = (v) =>
  exactRecord(
    v,
    {
      requested: oneOf(['auto', 'webgpu', 'webgl2']),
      attempted: (a) => Array.isArray(a) && a.length <= 2 && a.every(oneOf(['webgpu', 'webgl2'])),
      selected: oneOf(['webgpu', 'wgpu-native', 'wgpu-webgl2', 'null']),
      reason: nonEmptyStr,
    },
    {
      fallbackReason: nonEmptyStr,
      qualityLoss: isRenderQualityLoss,
    },
  );

const isRenderLoss: Rule = (v) => exactRecord(v, { epoch: intMin(2, true), cause: isStr });

function isRenderSection(
  render: ExecutionRenderSection,
  renderWorker: ExecutionWorkerDecision,
): boolean {
  if (
    !exactRecord(
      render,
      {
        epoch: intMin(1, true),
        state: oneOf(['alive', 'rebuilding', 'failed', 'stopped']),
        submittedFrame: nonNegSafeInt,
        completedFrame: nonNegSafeInt,
      },
      {
        capabilities: isRenderCapabilities,
        limits: (l) =>
          'capabilities' in render &&
          exactRecord(l, { maxStorageBuffersPerShaderStage: nonNegSafeInt }),
        backend: isRenderBackendSelection,
        lastLoss: isRenderLoss,
      },
    )
  )
    return false;
  if (render.backend !== undefined) {
    if (
      render.capabilities !== undefined &&
      render.backend.selected !== render.capabilities.backendKind
    ) {
      return false;
    }
    if (render.backend.requested === 'webgpu' && render.backend.selected === 'wgpu-webgl2') {
      return false;
    }
  }
  return renderWorker.enabled && render.submittedFrame >= render.completedFrame;
}

function isEngineSection(
  engine: ExecutionReport['engine'],
  engineWorker: ExecutionWorkerDecision,
): boolean {
  return exactRecord(engine, {
    realm: (v) => v === (engineWorker.enabled ? 'worker' : 'host'),
    health: oneOf(['idle', 'starting', 'running', 'stopped', 'faulted']),
  });
}

const isWorldSection: Rule = (v) =>
  exactRecord(v, {
    identity: (id) => id === null || typeof id === 'string',
    health: oneOf(['healthy', 'poisoned']),
    partialWrite: isBool,
    retryable: isBool,
  });

const isKernelDispatchSection: Rule = (v) =>
  exactRecord(v, {
    eligible: isBool,
    usedShared: isBool,
    reason: oneOf([
      'no-eligible-kernel',
      'zero-work',
      'small-span',
      'forced-inline',
      'shared',
      'poisoned',
    ]),
    dispatched: (n) => Number.isInteger(n),
    completed: (n) => Number.isInteger(n),
  });

const FRAME_COUNTERS = ['submitted', 'completed', 'inFlight', 'highWater', 'throttledTicks'];
const isFrameSection: Rule = (v) => {
  if (!exactCounters(v, FRAME_COUNTERS)) return false;
  const f = v as ExecutionReport['frame'];
  return (
    f.completed <= f.submitted &&
    f.inFlight === f.submitted - f.completed &&
    f.highWater >= f.inFlight
  );
};

const nullableMeasurement: Rule = (v) => v === null || isMeasurement(v);
const isPerformanceSection: Rule = (v) =>
  exactRecord(v, {
    hostFrameMs: nullableMeasurement,
    engineUpdateMs: nullableMeasurement,
    kernelWaitMs: nullableMeasurement,
    hostAudioMs: nullableMeasurement,
  });

const isAudioPreparation: Rule = (v) =>
  exactRecord(
    v,
    {
      requestId: nonEmptyStr,
      status: oneOf(['pending', 'ready', 'rejected']),
      sourceCount: nonNegSafeInt,
    },
    { failure: (f) => f === undefined || isAudioError(f, true) },
  );

const STREAMING_COUNTERS = [
  'encodedBytes',
  'pcmBytes',
  'pendingBytes',
  'pendingReads',
  'underruns',
];
const CACHE_COUNTERS = [
  'sources',
  'encodedBytes',
  'decodedBytes',
  'bytesHighWater',
  'pendingPlays',
];

const isAudioSection: Rule = (v) => {
  if (
    !exactRecord(
      v,
      {
        owner: (o) => o === 'host',
        contextState: oneOf(['running', 'suspended', 'closed', 'unavailable']),
        activeSourceCount: () => true,
        lastError: (e) => e === null || isAudioError(e, false),
      },
      {
        streaming: (s) => exactCounters(s, STREAMING_COUNTERS),
        preparation: isAudioPreparation,
        cache: (c) => exactCounters(c, CACHE_COUNTERS, true),
      },
    )
  )
    return false;
  const a = v as unknown as ExecutionAudioReport;
  return a.contextState === 'unavailable'
    ? a.activeSourceCount === null
    : nonNegInt(a.activeSourceCount);
};

const isFaultSection: Rule = (v) =>
  v === null ||
  exactRecord(v, {
    source: oneOf(['bootstrap', 'handshake', 'runtime', 'kernel', 'world', 'rebuild']),
    code: isStr,
    expected: isStr,
    hint: isStr,
    detail: () => true,
    partialWrite: isBool,
    retryable: isBool,
  });
