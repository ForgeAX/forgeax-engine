// Self-contained color value domain contract for color-lighting parity cases.
// Keeps parity assertions decoupled from the retired legacy render-graph package.

export const COLOR_VALUE_DOMAINS = ['linear-hdr', 'linear-ldr', 'display-encoded'] as const;

export type ColorValueDomain = (typeof COLOR_VALUE_DOMAINS)[number];

export type ColorDomainConversion =
  | { readonly kind: 'encode-srgb' }
  | { readonly kind: 'decode-srgb' }
  | { readonly kind: 'tone-map' };

export interface ColorDomainValidationError {
  readonly code: 'invalid-color-domain' | 'missing-color-domain' | 'color-domain-mismatch';
  readonly expected: string;
  readonly hint: string;
  readonly detail: Readonly<Record<string, string>>;
}

export type ColorDomainValidation =
  | { readonly ok: true }
  | { readonly ok: false; readonly error: ColorDomainValidationError };

export interface ColorDomainTargetDescriptor {
  readonly name: string;
  readonly format: string;
  readonly domain?: ColorValueDomain | undefined;
}

export interface ColorDomainConnectionDescriptor {
  readonly source: string;
  readonly destination: string;
  readonly conversion?: ColorDomainConversion | undefined;
}

function isColorValueDomain(value: unknown): value is ColorValueDomain {
  return typeof value === 'string' && COLOR_VALUE_DOMAINS.includes(value as ColorValueDomain);
}

function conversionMatches(
  source: ColorValueDomain,
  destination: ColorValueDomain,
  conversion: ColorDomainConversion,
): boolean {
  if (conversion.kind === 'encode-srgb') {
    return (
      (source === 'linear-hdr' || source === 'linear-ldr') && destination === 'display-encoded'
    );
  }
  if (conversion.kind === 'decode-srgb') {
    return (
      source === 'display-encoded' && (destination === 'linear-hdr' || destination === 'linear-ldr')
    );
  }
  return (
    source === 'linear-hdr' && (destination === 'linear-ldr' || destination === 'display-encoded')
  );
}

export function validateColorDomainConnection(
  source: unknown,
  destination: unknown,
  conversion?: ColorDomainConversion,
): ColorDomainValidation {
  if (source === undefined || source === null) {
    return {
      ok: false,
      error: {
        code: 'missing-color-domain',
        expected: 'every connected color resource has an explicit domain',
        hint: "add domain to the color resource descriptor 'source'",
        detail: { resourceKey: 'source' },
      },
    };
  }
  if (destination === undefined || destination === null) {
    return {
      ok: false,
      error: {
        code: 'missing-color-domain',
        expected: 'every connected color resource has an explicit domain',
        hint: "add domain to the color resource descriptor 'destination'",
        detail: { resourceKey: 'destination' },
      },
    };
  }
  if (!isColorValueDomain(source)) {
    return {
      ok: false,
      error: {
        code: 'invalid-color-domain',
        expected: `domain is one of ${COLOR_VALUE_DOMAINS.join(', ')}`,
        hint: 'set an explicit color domain; do not infer it from the attachment format',
        detail: { value: String(source) },
      },
    };
  }
  if (!isColorValueDomain(destination)) {
    return {
      ok: false,
      error: {
        code: 'invalid-color-domain',
        expected: `domain is one of ${COLOR_VALUE_DOMAINS.join(', ')}`,
        hint: 'set an explicit color domain; do not infer it from the attachment format',
        detail: { value: String(destination) },
      },
    };
  }
  if (source === destination) return { ok: true };
  if (conversion !== undefined && conversionMatches(source, destination, conversion)) {
    return { ok: true };
  }
  return {
    ok: false,
    error: {
      code: 'color-domain-mismatch',
      expected: `source and destination share a domain or use an explicit valid conversion (${source} -> ${destination})`,
      hint: 'insert an explicit linear blend or output encoding pass; never mix into an encoded destination',
      detail: { sourceDomain: source, destinationDomain: destination },
    },
  };
}

export function validateColorDomainConnections(
  targets: readonly ColorDomainTargetDescriptor[],
  connections: readonly ColorDomainConnectionDescriptor[],
): ColorDomainValidation {
  const byName = new Map(targets.map((target) => [target.name, target]));
  for (const connection of connections) {
    const src = byName.get(connection.source);
    const dst = byName.get(connection.destination);
    const validation = validateColorDomainConnection(
      src?.domain,
      dst?.domain,
      connection.conversion,
    );
    if (!validation.ok) return validation;
  }
  return { ok: true };
}
