export const SCENE_DATA_TEMPORAL_V1_DESCRIPTOR = Object.freeze({
  schema: 'forgeax::scene-data::temporal-v1',
  format: 'rgba16float',
  sampleCount: 1,
  extent: 'render-resolution',
});

export function aggregateTemporalDemand(input) {
  const consumerIds = [];
  if (input?.taa) consumerIds.push('taa');
  if (input?.motionBlur) consumerIds.push('motion-blur');
  if (input?.ssr) consumerIds.push('ssr');
  const active = consumerIds.length > 0;
  return {
    consumerIds,
    taa: Boolean(input?.taa),
    motionBlur: Boolean(input?.motionBlur),
    ssr: Boolean(input?.ssr),
    targetCount: active ? 1 : 0,
    producerPassCount: active ? 1 : 0,
    historyCount: input?.taa ? 1 : 0,
  };
}

export function describeTemporalDemand(demand) {
  const active = demand.consumerIds.length > 0;
  return {
    consumerCount: demand.consumerIds.length,
    targetCount: demand.targetCount,
    producerPassCount: demand.producerPassCount,
    historyCount: demand.historyCount,
    byteLength: active ? 8 : 0,
  };
}

export function standardTemporalLaneAdmission({ lane, demand, capabilities }) {
  if (demand.consumerIds.length === 0) {
    return { status: 'inactive', structuralOnly: lane === 'rhi-null', format: 'rgba16float', producerId: 'scene-velocity' };
  }
  if (!capabilities?.rgba16floatRenderable) {
    return { status: 'unavailable', reason: 'capability-missing', structuralOnly: lane === 'rhi-null' };
  }
  return {
    status: 'available',
    structuralOnly: lane === 'rhi-null',
    format: 'rgba16float',
    producerId: 'scene-velocity',
  };
}

export class TemporalFrameCoordinator {
  epoch = 0;
  previous = undefined;
  lastFailure = undefined;

  run(input, phases) {
    for (const stage of ['build', 'encode', 'finish', 'submit']) {
      try {
        phases[stage]?.();
      } catch (error) {
        this.lastFailure = stage;
        return { ok: false, error };
      }
    }
    this.epoch += 1;
    this.previous = input.current;
    this.lastFailure = undefined;
    return { ok: true, value: { epoch: this.epoch } };
  }

  inspect() {
    return {
      epoch: this.epoch,
      previous: this.previous,
      lastFailure: this.lastFailure,
    };
  }
}
