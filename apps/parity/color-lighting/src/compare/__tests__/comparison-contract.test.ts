import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  buildLightingReferenceEvidence,
  buildRecoveryLightingReferenceEvidence,
  buildSpotCombinedLightingReferenceEvidence,
} from '../lighting-reference';

const demoSource = readFileSync(new URL('../../extended-lighting-demo.ts', import.meta.url), 'utf8');
const referenceSource = readFileSync(new URL('../lighting-reference.ts', import.meta.url), 'utf8');

describe('lighting demo comparison contract', () => {
  it('exposes compare=three for every extended-lighting mode', () => {
    for (const mode of ['rect', 'ies', 'cookie'] as const) {
      const evidence = buildLightingReferenceEvidence(mode);
      expect(evidence.referenceKind).toContain('three-r184');
      expect(evidence.adapters.length).toBeGreaterThan(0);
      expect(evidence.falsifiers.length).toBeGreaterThan(0);
    }
    expect(demoSource).toContain("const compare = searchParams.get('compare') === 'three';");
    expect(demoSource).toContain('renderThreeIesReference');
    expect(demoSource).toContain('renderThreeCookieReference');
    expect(demoSource).toContain('renderThreeSpotCombinedReference');
    expect(demoSource).toContain('renderThreeRecoveryReference');
  });

  it('keeps native/reference boundaries explicit in source and metadata', () => {
    expect(referenceSource).toContain('three-r184-IESSpotLight-1d');
    expect(referenceSource).toContain('three-r184-WebGL2-SpotLight-map');
    expect(demoSource).toContain('SpotLight.map + alpha-folded product semantics + aspect');
    expect(demoSource).toContain('IES native + product-equivalent cone fold + Type-C analytic');
    expect(referenceSource).not.toContain('probe-blend');
    expect(buildSpotCombinedLightingReferenceEvidence().referenceKind).toBe(
      'three-r184-native-webgpu-spot-ies-cookie-shadow-combined',
    );
    expect(buildRecoveryLightingReferenceEvidence().referenceKind).toBe(
      'three-r184-native-webgpu-recovery-lighting-baseline',
    );
  });
});
