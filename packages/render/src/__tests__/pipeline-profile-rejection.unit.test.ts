import { DEFAULT_STANDARD_PROFILE, validateRenderProfile } from '@forgeax/engine-render-kernel';
import { describe, expect, it } from 'vitest';
import { renderPipelineContribution } from '../assets/asset-decoders';
import type { RenderProfile } from '../render-contract';

describe('Legacy pipeline profile rejection (D02)', () => {
  it.each([
    'forgeax::legacy-forward',
    'forgeax::legacy-deferred',
  ] as const)('explicitly rejects external pipeline profile id %s while keeping forgeax::standard valid', (pipelineId) => {
    const rejectedProfile = {
      ...DEFAULT_STANDARD_PROFILE,
      pipelineId,
    } as unknown as RenderProfile;

    const validationError = validateRenderProfile(rejectedProfile);
    expect(validationError).toBe("RenderProfile.pipelineId must be 'forgeax::standard'");

    const prepared = renderPipelineContribution.decoder.prepare?.({
      kind: 'render-pipeline',
      pipelineId,
      renderPath: 'forward',
    });
    expect(prepared?.ok).toBe(false);
    if (prepared !== undefined && !prepared.ok) {
      expect(prepared.error.code).toBe('asset-invalid-value');
    }

    // The Standard profile remains intact and accepted.
    expect(DEFAULT_STANDARD_PROFILE.pipelineId).toBe('forgeax::standard');
    expect(validateRenderProfile(DEFAULT_STANDARD_PROFILE)).toBeUndefined();
  });
});
