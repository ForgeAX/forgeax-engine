import { describe, expect, it } from 'vitest';
import { inspectMaterialRuntime } from '../material/inspection.js';
import { createMaterialLoader, type MaterialLoadError } from '../material/loader.js';
import {
  materialPublicationFixture,
  materialRecordFixture,
} from './fixtures/material-publication.js';

const DERIVED_MATERIAL_GUID = '01935b00-7d8c-7c4e-9f12-345678abcd03';
const SPECIALIZATION_KEY = 'my-game::pulse-material';

function createCookedMaterialLoader() {
  const record = materialRecordFixture({
    guid: DERIVED_MATERIAL_GUID,
    specializationKey: SPECIALIZATION_KEY,
  });
  return createMaterialLoader({
    loadPublication: async () => materialPublicationFixture(record),
    loadReference: async () => true,
  });
}

describe('material runtime inspection states', () => {
  it('projects ready, pending, failed, and last-known-good producer states', async () => {
    const loader = createCookedMaterialLoader();
    const loaded = await loader.load({
      guid: DERIVED_MATERIAL_GUID,
      specializationKey: SPECIALIZATION_KEY,
    });
    expect(loaded.status).toBe('Ready');
    if (loaded.status !== 'Ready') return;

    expect(inspectMaterialRuntime(loaded)).toMatchObject({
      materialGuid: DERIVED_MATERIAL_GUID,
      readiness: 'ready',
      status: 'Ready',
    });

    const failed: MaterialLoadError = {
      status: 'Error',
      error: {
        code: 'material-specialization-not-cooked',
        expected: 'a cooked material specialization record and artifact',
        hint: 'run the material cooker',
        retryable: true,
        recoveryActions: ['retry-material-load'],
        detail: { guid: DERIVED_MATERIAL_GUID, specializationKey: SPECIALIZATION_KEY },
      },
    };
    expect(inspectMaterialRuntime(failed)).toMatchObject({
      materialGuid: DERIVED_MATERIAL_GUID,
      readiness: 'failed',
      status: 'Error',
      preparationFailure: failed.error,
    });

    const pending = inspectMaterialRuntime({
      status: 'Pending',
      guid: DERIVED_MATERIAL_GUID,
      specializationKey: SPECIALIZATION_KEY,
      reason: 'dependency-load',
    });
    expect(pending).toMatchObject({
      materialGuid: DERIVED_MATERIAL_GUID,
      readiness: 'pending',
      status: 'Pending',
      reason: 'dependency-load',
    });

    expect(
      inspectMaterialRuntime({ status: 'LastKnownGood', ready: loaded, failure: failed }),
    ).toMatchObject({
      materialGuid: DERIVED_MATERIAL_GUID,
      readiness: 'last-known-good',
      status: 'LastKnownGood',
      preparationFailure: failed.error,
      lastKnownGood: { status: 'Ready', readiness: 'ready' },
    });
  });
});
