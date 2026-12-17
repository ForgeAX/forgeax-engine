// Fail-closed HTTPS origin allowlist policy for external Blitz UI resources (e.g. static <iframe>
// documents and their sub-resources). Modeled on CSP origin matching and WHATWG URL normalization:
// default-deny when unconfigured, HTTPS-only, no global wildcards, no credentials, and safe
// subdomain-boundary matching.

/** Hard upper bound (4 MiB) on any single externally fetched UI document or sub-resource. */
export const MAX_EXTERNAL_UI_RESOURCE_BYTES = 4 * 1024 * 1024;

export interface CompiledUiOriginRule {
  readonly kind: 'exact' | 'subdomain';
  /** Normalized lowercase hostname (exact) or suffix without leading `*.` (subdomain). */
  readonly host: string;
  /** Effective port (`'443'` for default HTTPS). */
  readonly port: string;
}

const IPV4_LITERAL_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;

function effectiveHttpsPort(port: string): string {
  return port === '' ? '443' : port;
}

function isIpOrLocalhost(host: string): boolean {
  const lower = host.toLowerCase();
  return (
    lower === 'localhost' ||
    lower.endsWith('.localhost') ||
    lower.startsWith('[') ||
    lower.includes(':') ||
    IPV4_LITERAL_RE.test(lower)
  );
}

function compileUiWildcard(trimmed: string): CompiledUiOriginRule | undefined {
  const wildcardMatch = /^https:\/\/\*\.([^/?#@:]+)(?::(\d{1,5}))?\/?$/i.exec(trimmed);
  if (wildcardMatch?.[1]) {
    const suffix = wildcardMatch[1].toLowerCase().replace(/\.$/, '');
    const port = effectiveHttpsPort(wildcardMatch[2] ?? '');
    const labels = suffix.split('.');
    if (
      labels.length < 2 ||
      labels.some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
      isIpOrLocalhost(suffix)
    ) {
      throw new RangeError(`allowedUiOrigins invalid subdomain wildcard: "${trimmed}"`);
    }
    const portNum = Number(port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      throw new RangeError(`allowedUiOrigins invalid port: "${trimmed}"`);
    }
    return { kind: 'subdomain', host: suffix, port };
  }

  return undefined;
}

function compileExactUiOrigin(trimmed: string): CompiledUiOriginRule {
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new RangeError(`allowedUiOrigins invalid URL: "${trimmed}"`);
  }
  if (parsed.protocol !== 'https:') {
    throw new RangeError(`allowedUiOrigins requires https: scheme: "${trimmed}"`);
  }
  if (parsed.username || parsed.password || parsed.host.includes('@')) {
    throw new RangeError(`allowedUiOrigins forbids embedded credentials: "${trimmed}"`);
  }
  if ((parsed.pathname !== '' && parsed.pathname !== '/') || parsed.search || parsed.hash) {
    throw new RangeError(
      `allowedUiOrigins entries must be origins without path/query/hash: "${trimmed}"`,
    );
  }
  const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
  if (!host || host.includes('*')) {
    throw new RangeError(`allowedUiOrigins invalid hostname: "${trimmed}"`);
  }
  return {
    kind: 'exact',
    host,
    port: effectiveHttpsPort(parsed.port),
  };
}

/**
 * Compiles a list of external UI origin rules into normalized, fail-closed matchers.
 *
 * Accepted forms:
 * - Exact HTTPS origin: `'https://example.com'` or `'https://example.com:8443'`
 * - Subdomain HTTPS wildcard: `'https://*.example.com'` (matches `a.example.com`, rejects bare
 *   `example.com`, requires at least two domain labels after `*.`, rejects IP/localhost).
 *
 * Throws `RangeError` on malformed or overly broad rules (e.g. `'*'`, `'http://...'`, credentials,
 * or non-empty path/query/fragment) so misconfigurations fail loudly at host startup.
 */
export function compileUiOriginAllowlist(
  origins: readonly string[] | undefined,
): readonly CompiledUiOriginRule[] {
  if (!origins || origins.length === 0) return [];
  const compiled: CompiledUiOriginRule[] = [];
  for (const rawEntry of origins) {
    const trimmed = typeof rawEntry === 'string' ? rawEntry.trim() : '';
    if (!trimmed) {
      throw new RangeError('allowedUiOrigins entry must be a non-empty HTTPS origin');
    }
    if (trimmed === '*' || /^https?:\/\/\*$/i.test(trimmed)) {
      throw new RangeError(`allowedUiOrigins forbids global wildcard: "${trimmed}"`);
    }

    compiled.push(compileUiWildcard(trimmed) ?? compileExactUiOrigin(trimmed));
  }
  return compiled;
}

/**
 * Returns `true` iff `url` is a valid credential-free `https:` URL whose normalized origin matches
 * at least one compiled rule in `rules`. Always returns `false` when `rules` is empty.
 */
export function isAllowedExternalUiUrl(
  url: string,
  rules: readonly CompiledUiOriginRule[],
): boolean {
  if (rules.length === 0) return false;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password || parsed.host.includes('@')) return false;
  const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
  if (!host) return false;
  const port = effectiveHttpsPort(parsed.port);

  for (const rule of rules) {
    if (rule.port !== port) continue;
    if (rule.kind === 'exact') {
      if (host === rule.host) return true;
    } else if (host.length > rule.host.length + 1 && host.endsWith(`.${rule.host}`)) {
      return true;
    }
  }
  return false;
}
