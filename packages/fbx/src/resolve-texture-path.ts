export type FbxTextureResolutionStrategy = 'exact' | 'case-folded' | 'suffix' | 'basename';

export interface FbxTexturePathRequest {
  readonly declaredRelativePath?: string;
  readonly declaredFilename?: string;
  readonly declaredAbsolutePath?: string;
}

export interface FbxTextureCandidate {
  /** Candidate path relative to the FBX source file's directory. */
  readonly relativePath: string;
}

export type FbxTextureResolution =
  | {
      readonly ok: true;
      readonly relativePath: string;
      /** URI passed to ImportContext.readSibling from the FBX source. */
      readonly readUri: string;
      readonly strategy: FbxTextureResolutionStrategy;
    }
  | {
      readonly ok: false;
      readonly code: 'fbx-external-texture-missing' | 'fbx-external-texture-ambiguous';
      readonly requestedPath: string;
      readonly candidates: readonly string[];
    };

function normalizeSourceRelativePath(raw: string): string | undefined {
  const value = raw.replaceAll('\\', '/');
  if (value.startsWith('/') || /^[A-Za-z]:\//.test(value) || value.startsWith('//'))
    return undefined;
  const parts: string[] = [];
  for (const part of value.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..' && parts.at(-1) !== undefined && parts.at(-1) !== '..') parts.pop();
    else parts.push(part);
  }
  return parts.join('/');
}

function longestSuffixLength(request: readonly string[], candidate: readonly string[]): number {
  let count = 0;
  while (
    count < request.length &&
    count < candidate.length &&
    request[request.length - 1 - count]?.toLowerCase() ===
      candidate[candidate.length - 1 - count]?.toLowerCase()
  ) {
    count++;
  }
  return count;
}

/** Resolve an FBX-declared texture against a caller-authorized candidate tree. */
export function resolveFbxTexturePath(
  request: FbxTexturePathRequest,
  candidates: readonly FbxTextureCandidate[],
): FbxTextureResolution {
  const candidatePaths = candidates.flatMap((c) => {
    const normalized = normalizeSourceRelativePath(c.relativePath);
    return normalized ? [normalized] : [];
  });
  const requestedPath =
    request.declaredRelativePath ?? request.declaredFilename ?? request.declaredAbsolutePath ?? '';

  const choose = (
    matches: readonly string[],
    strategy: FbxTextureResolutionStrategy,
  ): FbxTextureResolution | undefined => {
    const unique = [...new Set(matches)];
    if (unique.length === 1 && unique[0] !== undefined) {
      return { ok: true, relativePath: unique[0], readUri: unique[0], strategy };
    }
    return unique.length > 1
      ? { ok: false, code: 'fbx-external-texture-ambiguous', requestedPath, candidates: unique }
      : undefined;
  };

  const relativeRequest = request.declaredRelativePath ?? request.declaredFilename;
  if (relativeRequest !== undefined && !/^(?:[A-Za-z]:[\\/]|[\\/])/.test(relativeRequest)) {
    const norm = normalizeSourceRelativePath(relativeRequest);
    if (norm !== undefined) {
      const lower = norm.toLowerCase();
      const matched =
        choose(
          candidatePaths.filter((p) => p === norm),
          'exact',
        ) ??
        choose(
          candidatePaths.filter((p) => p.toLowerCase() === lower),
          'case-folded',
        );
      if (matched !== undefined) return matched;
    }
  }

  const segments = requestedPath
    .replaceAll('\\', '/')
    .replace(/^[A-Za-z]:\//, '')
    .replace(/^\/+/, '')
    .split('/')
    .filter((p) => p !== '' && p !== '.');
  if (segments.length > 0) {
    let bestScore = 0;
    let best: string[] = [];
    for (const path of candidatePaths) {
      const score = longestSuffixLength(segments, path.split('/'));
      if (score > bestScore) {
        bestScore = score;
        best = [path];
      } else if (score === bestScore && score > 0) {
        best.push(path);
      }
    }
    if (bestScore > 0) {
      const suffix = choose(best, bestScore === 1 ? 'basename' : 'suffix');
      if (suffix !== undefined) return suffix;
    }
  }

  return {
    ok: false,
    code: 'fbx-external-texture-missing',
    requestedPath,
    candidates: candidatePaths,
  };
}
