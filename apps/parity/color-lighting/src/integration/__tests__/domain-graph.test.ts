import { describe, expect, it } from 'vitest';
import { validateColorDomainConnections } from '../../contracts/color-value-domain';

describe('domain graph integration', () => {
  it('keeps a legal linear HDR path RHI-pure', () => {
    const result = validateColorDomainConnections(
      [
        { name: 'hdr-source', format: 'rgba16float', domain: 'linear-hdr' },
        { name: 'hdr-destination', format: 'rgba16float', domain: 'linear-hdr' },
      ],
      [{ source: 'hdr-source', destination: 'hdr-destination' }],
    );
    expect(result.ok).toBe(true);
  });

  it('does not allow a format-only graph to stand in for a domain', () => {
    const result = validateColorDomainConnections(
      [
        { name: 'source', format: 'rgba8unorm' },
        { name: 'destination', format: 'rgba8unorm' },
      ],
      [{ source: 'source', destination: 'destination' }],
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected missing color domain');
    expect(result.error.code).toBe('missing-color-domain');
  });
});
