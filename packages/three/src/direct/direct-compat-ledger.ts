// Zero-hot-path compatibility diagnostics ledger for Three.js direct-kernel mode.
// Issues are recorded strictly on cold compile/cache-miss/unsupported branches so
// steady-state frames for normal scenes incur zero additional work or allocations.

import { Material } from 'three/src/Three.Core.js';

export type DirectCompatibilitySeverity = 'dropped' | 'degraded' | 'approximated';

export type DirectCompatibilitySubsystem =
  | 'tsl-material'
  | 'tsl-post'
  | 'glsl'
  | 'material-prop'
  | 'geometry'
  | 'texture'
  | 'light'
  | 'scene';

export interface DirectCompatibilityIssue {
  readonly key: string;
  readonly severity: DirectCompatibilitySeverity;
  readonly subsystem: DirectCompatibilitySubsystem;
  readonly code: string;
  readonly detail: string;
  readonly count: number;
  readonly sampleOwners: readonly string[];
}

export interface DirectCompatibilityReport {
  readonly totalIssueBuckets: number;
  readonly totalOccurrences: number;
  readonly droppedBuckets: number;
  readonly degradedBuckets: number;
  readonly approximatedBuckets: number;
  readonly truncated: boolean;
  readonly issues: readonly DirectCompatibilityIssue[];
}

export interface DirectCompatibilityIssueInput {
  readonly severity: DirectCompatibilitySeverity;
  readonly subsystem: DirectCompatibilitySubsystem;
  readonly code: string;
  readonly detail: string;
  readonly owner?: string | undefined;
}

interface MutableIssueBucket {
  readonly key: string;
  readonly severity: DirectCompatibilitySeverity;
  readonly subsystem: DirectCompatibilitySubsystem;
  readonly code: string;
  readonly detail: string;
  count: number;
  readonly sampleOwners: string[];
}

const MAX_ISSUE_BUCKETS = 256;
const MAX_SAMPLE_OWNERS = 8;

const SEVERITY_RANK: Record<DirectCompatibilitySeverity, number> = {
  dropped: 0,
  degraded: 1,
  approximated: 2,
};

function normalizeOwnerLabel(owner: string | undefined): string | undefined {
  if (owner === undefined) return undefined;
  const trimmed = owner.trim();
  return trimmed.length > 0 ? trimmed.slice(0, 96) : undefined;
}

export function describeThreeOwner(target: unknown): string {
  if (target === null || target === undefined || typeof target !== 'object') return 'unknown';
  const rec = target as {
    readonly name?: unknown;
    readonly type?: unknown;
    readonly constructor?: { readonly name?: unknown };
  };
  const typeName =
    typeof rec.type === 'string' && rec.type.length > 0
      ? rec.type
      : typeof rec.constructor?.name === 'string' && rec.constructor.name.length > 0
        ? rec.constructor.name
        : 'Object';
  const objName = typeof rec.name === 'string' && rec.name.trim().length > 0 ? rec.name.trim() : '';
  return objName.length > 0 ? `${typeName}(${objName})` : typeName;
}

export class DirectCompatibilityLedger {
  private readonly buckets = new Map<string, MutableIssueBucket>();
  private seenByObject = new WeakMap<object, Set<string>>();
  private truncated = false;
  private totalOccurrences = 0;

  record(issue: DirectCompatibilityIssueInput): void {
    const key = `${issue.subsystem}:${issue.code}:${issue.detail}`;
    this.totalOccurrences += 1;
    const existing = this.buckets.get(key);
    const owner = normalizeOwnerLabel(issue.owner);
    if (existing !== undefined) {
      existing.count += 1;
      if (
        owner !== undefined &&
        existing.sampleOwners.length < MAX_SAMPLE_OWNERS &&
        !existing.sampleOwners.includes(owner)
      ) {
        existing.sampleOwners.push(owner);
      }
      return;
    }
    if (this.buckets.size >= MAX_ISSUE_BUCKETS) {
      this.truncated = true;
      return;
    }
    this.buckets.set(key, {
      key,
      severity: issue.severity,
      subsystem: issue.subsystem,
      code: issue.code,
      detail: issue.detail,
      count: 1,
      sampleOwners: owner !== undefined ? [owner] : [],
    });
  }

  /**
   * Deduplicates an issue per `(target, subsystem, code, detail)` so cold unsupported branches
   * that are visited across multiple frames only record once per offending object.
   */
  recordOnce(target: object, issue: DirectCompatibilityIssueInput): void {
    const dedupKey = `${issue.subsystem}:${issue.code}:${issue.detail}`;
    let seen = this.seenByObject.get(target);
    if (seen !== undefined) {
      if (seen.has(dedupKey)) return;
      seen.add(dedupKey);
    } else {
      seen = new Set<string>();
      seen.add(dedupKey);
      this.seenByObject.set(target, seen);
    }
    this.record(issue);
  }

  snapshot(): DirectCompatibilityReport {
    let droppedBuckets = 0;
    let degradedBuckets = 0;
    let approximatedBuckets = 0;
    const issues: DirectCompatibilityIssue[] = [];
    for (const bucket of this.buckets.values()) {
      if (bucket.severity === 'dropped') droppedBuckets += 1;
      else if (bucket.severity === 'degraded') degradedBuckets += 1;
      else approximatedBuckets += 1;
      issues.push({
        key: bucket.key,
        severity: bucket.severity,
        subsystem: bucket.subsystem,
        code: bucket.code,
        detail: bucket.detail,
        count: bucket.count,
        sampleOwners: [...bucket.sampleOwners],
      });
    }
    issues.sort((a, b) => {
      const sev = SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity];
      if (sev !== 0) return sev;
      if (b.count !== a.count) return b.count - a.count;
      return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
    });
    return {
      totalIssueBuckets: this.buckets.size,
      totalOccurrences: this.totalOccurrences,
      droppedBuckets,
      degradedBuckets,
      approximatedBuckets,
      truncated: this.truncated,
      issues,
    };
  }

  clear(): void {
    this.buckets.clear();
    this.seenByObject = new WeakMap<object, Set<string>>();
    this.truncated = false;
    this.totalOccurrences = 0;
  }
}

const UNSUPPORTED_MAT_MAPS: readonly string[] = [] as const;

const UNSUPPORTED_MAT_SCALARS = ['dispersion'] as const;

const UNHANDLED_NODE_SLOTS = ['geometryNode'] as const;

export function isWgslShaderMaterial(rec: Readonly<Record<string, unknown>>): boolean {
  if (rec.isShaderMaterial !== true && rec.isRawShaderMaterial !== true) return false;
  const userData = rec.userData as Readonly<Record<string, unknown>> | null | undefined;
  if (userData != null && typeof userData === 'object' && userData.forgeaxWgsl != null) {
    return true;
  }
  const vs = typeof rec.vertexShader === 'string' ? rec.vertexShader : '';
  const fs = typeof rec.fragmentShader === 'string' ? rec.fragmentShader : '';
  return /@fragment\b/.test(fs) || /@vertex\b/.test(vs);
}

function auditMaterialMapsAndScalars(
  rec: Record<string, unknown>,
  owner: string,
  ledger: DirectCompatibilityLedger,
): void {
  for (let i = 0; i < UNSUPPORTED_MAT_MAPS.length; i++) {
    const key = UNSUPPORTED_MAT_MAPS[i] as string;
    if (rec[key] != null) {
      ledger.record({
        severity: 'degraded',
        subsystem: 'material-prop',
        code: 'unsupported-map',
        detail: `material.${key} is ignored by direct-kernel PBR`,
        owner,
      });
    }
  }
  for (let i = 0; i < UNSUPPORTED_MAT_SCALARS.length; i++) {
    const key = UNSUPPORTED_MAT_SCALARS[i] as string;
    const val = rec[key];
    if (typeof val === 'number' && val > 0) {
      ledger.record({
        severity: 'degraded',
        subsystem: 'material-prop',
        code: 'unsupported-physical-channel',
        detail: `material.${key} is ignored by direct-kernel PBR`,
        owner,
      });
    }
  }
}

function hasCustomCompileHook(material: object): boolean {
  const hook = (material as { readonly onBeforeCompile?: unknown }).onBeforeCompile;
  return typeof hook === 'function' && hook !== Material.prototype.onBeforeCompile;
}

/**
 * Cold-path audit called once when a Material is registered into the 4-BGL direct-kernel path.
 * Never runs on steady-state frames.
 */
export function auditDirectMaterialCold(material: object, ledger: DirectCompatibilityLedger): void {
  const rec = material as Record<string, unknown>;
  const owner = describeThreeOwner(material);
  auditMaterialMapsAndScalars(rec, owner, ledger);

  if (Array.isArray(rec.clippingPlanes) && rec.clippingPlanes.length > 0) {
    ledger.record({
      severity: 'degraded',
      subsystem: 'material-prop',
      code: 'material-clipping-planes',
      detail: `material.clippingPlanes (${rec.clippingPlanes.length}) ignored on 4-BGL path`,
      owner,
    });
  }
  if (
    (rec.isShaderMaterial === true || rec.isRawShaderMaterial === true) &&
    !isWgslShaderMaterial(rec)
  ) {
    ledger.record({
      severity: 'dropped',
      subsystem: 'glsl',
      code: 'shader-material-unsupported',
      detail: `${String(rec.type ?? 'ShaderMaterial')} is not supported in WebGPU/TSL direct-kernel mode; use NodeMaterial/TSL`,
      owner,
    });
  } else if (hasCustomCompileHook(material)) {
    ledger.record({
      severity: 'dropped',
      subsystem: 'glsl',
      code: 'onBeforeCompile-unsupported',
      detail:
        'material.onBeforeCompile is not supported in WebGPU/TSL direct-kernel mode; use NodeMaterial/TSL',
      owner,
    });
  }
  if (rec.isNodeMaterial === true) {
    for (let i = 0; i < UNHANDLED_NODE_SLOTS.length; i++) {
      const slot = UNHANDLED_NODE_SLOTS[i] as string;
      if (rec[slot] != null) {
        ledger.record({
          severity: 'degraded',
          subsystem: 'tsl-material',
          code: 'unhandled-node-slot',
          detail: `NodeMaterial.${slot} is not lowered by direct-kernel TSL`,
          owner,
        });
      }
    }
  }
}

/**
 * Cold-path audit called once when a BufferGeometry is first uploaded to the 4-BGL direct-kernel path.
 */
export function auditDirectGeometryCold(geometry: object, ledger: DirectCompatibilityLedger): void {
  const rec = geometry as {
    readonly attributes?: Record<string, { readonly isInstancedBufferAttribute?: boolean }>;
  };
  const attrs = rec.attributes;
  if (attrs === undefined) return;
  const owner = describeThreeOwner(geometry);
  for (const name of Object.keys(attrs)) {
    const attr = attrs[name];
    if (attr?.isInstancedBufferAttribute === true) {
      ledger.record({
        severity: 'dropped',
        subsystem: 'geometry',
        code: 'instanced-buffer-attribute',
        detail: `InstancedBufferAttribute "${name}" is not bound by direct-kernel`,
        owner,
      });
    }
  }
}
