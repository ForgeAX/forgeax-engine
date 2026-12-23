import { readFile, realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import {
  defineTool,
  type JsonValue,
  type ToolContribution,
  type ToolJsonSchema,
  toolJsonSchema,
} from '@forgeax/engine-tool-runtime';
import { unpackGen, unpackSlot } from '@forgeax/engine-types';
import { processAlive } from './file-lock.js';
import { liveSessionRecordPath } from './live-dev-owner.js';
import type {
  OperationHistoryEntry,
  OperationHistoryStore,
  OperationHistoryStoreOptions,
} from './operation-history.js';
import { runStateDirectory } from './run-snapshot.js';

export const EVIDENCE_REFERENCE_SCHEMA_VERSION = 'forgeax.evidence-ref/1' as const;
const EVIDENCE_TOKEN_PREFIX = 'forgeax-evidence:v1:';
const MAX_TOKEN_LENGTH = 65_536;
const DEFAULT_CAMERA_EPSILON = 1e-4;
const DEFAULT_TIME_EPSILON = 1e-4;

export type EvidenceReferenceKind = 'entity-pick' | 'frame' | 'region';
export type EvidenceSourceSurface =
  | 'viewport-pick'
  | 'run-observe'
  | 'capture'
  | 'operation-history';
export type EvidenceTargetKind =
  | 'workspace-preview'
  | 'workspace-play'
  | 'live-dev'
  | 'live-run'
  | 'unknown';

export interface EvidenceRegion {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface EvidenceCoordinateMapping {
  readonly viewport: { readonly width: number; readonly height: number };
  readonly canvas?: { readonly width: number; readonly height: number };
  readonly display?: { readonly x: number; readonly y: number };
  readonly scene?: { readonly x: number; readonly y: number };
  readonly normalized?: { readonly u: number; readonly v: number };
  readonly region?: EvidenceRegion;
  readonly customDisplayMapping?: boolean;
}

export interface EvidenceEntityReference {
  readonly entityId: string;
  readonly worldId: string;
  readonly handle: number;
  readonly index: number;
  readonly generation: number;
  readonly name?: string | null;
}

export interface EvidenceProducerSource {
  readonly kind: 'asset' | 'procedural' | 'scene-entity';
  readonly guid?: string;
  readonly sourcePath?: string;
  readonly sourceKey?: string;
  readonly revision?: string;
  readonly digest?: string;
  readonly outputSetDigest?: string;
  readonly generation?: number;
  readonly component?: string;
  readonly field?: string;
  readonly slotName?: string;
  readonly address?: JsonValue;
}

export interface EvidenceCameraSnapshot {
  readonly projection?: string;
  readonly far?: number;
  readonly near?: number;
  readonly fov?: number;
  readonly position?: readonly number[];
  readonly target?: readonly number[];
  readonly pivot?: readonly number[];
  readonly viewMatrix?: readonly number[];
  readonly projectionMatrix?: readonly number[];
}

export interface EvidenceTimeSnapshot {
  readonly frameId?: number;
  readonly elapsedSeconds?: number;
  readonly capturedAt?: string;
  readonly revision?: string;
}

export interface EvidenceQualitySnapshot {
  readonly viewport?: { readonly width: number; readonly height: number };
  readonly backend?: string;
  readonly viewportOutputMode?: string;
  readonly configurationRevision?: number;
  readonly dpr?: number;
  readonly renderScale?: number;
}

export interface EvidenceComparisonInputs {
  readonly camera?: EvidenceCameraSnapshot;
  readonly time?: EvidenceTimeSnapshot;
  readonly quality?: EvidenceQualitySnapshot;
}

export interface EvidenceReference {
  readonly schemaVersion: typeof EVIDENCE_REFERENCE_SCHEMA_VERSION;
  readonly kind: EvidenceReferenceKind;
  readonly createdAt: string;
  readonly project: {
    readonly root: string;
    readonly id?: string;
    readonly name?: string;
  };
  readonly sourceSurface: EvidenceSourceSurface;
  readonly target: {
    readonly kind: EvidenceTargetKind;
    readonly targetId?: string;
    readonly targetGeneration?: number;
    readonly sessionId?: string;
    readonly runId?: string;
    readonly worldId?: string;
    readonly revision?: string;
  };
  readonly frame: {
    readonly frameId?: number;
    readonly deviceGeneration?: number;
    readonly viewIdentity?: string;
    readonly publicationRevision?: number;
    readonly configurationRevision?: number;
    readonly capturedAt?: string;
  };
  readonly coordinates?: EvidenceCoordinateMapping;
  readonly objectIdentityAvailable: boolean;
  readonly objectIdentityUnavailableReason?: string;
  readonly entity?: EvidenceEntityReference;
  readonly sources?: readonly EvidenceProducerSource[];
  readonly history?: {
    readonly operationId: string;
    readonly operation: string;
    readonly artifactIndex?: number;
    readonly artifactDigest?: string;
  };
  readonly inputs?: EvidenceComparisonInputs;
  readonly note?: string;
}

export type EvidenceLimitationCode =
  | 'history-entry-missing'
  | 'history-root-mismatch'
  | 'artifact-expired'
  | 'artifact-digest-mismatch'
  | 'object-identity-unavailable'
  | 'another-active-run'
  | 'run-not-active'
  | 'world-mismatch'
  | 'entity-reused-slot'
  | 'entity-destroyed'
  | 'viewport-resized'
  | 'producer-source-absent';

export interface EvidenceLimitation {
  readonly code: EvidenceLimitationCode;
  readonly message: string;
  readonly detail?: Readonly<Record<string, unknown>>;
}

export interface EvidenceLiveEntitySnapshot {
  readonly worldId: string;
  readonly entities: readonly {
    readonly handle: number;
    readonly index?: number;
    readonly generation?: number;
    readonly name?: string | null;
  }[];
  readonly viewport?: { readonly width: number; readonly height: number };
}

export interface EvidenceActiveRunSnapshot {
  readonly active: boolean;
  readonly kind?: 'live-dev' | 'live-run';
  readonly pid?: number;
  readonly runId?: string;
  readonly worldId?: string;
  readonly revision?: string;
  readonly loadId?: string;
  readonly phase?: string;
}

export type EvidenceEntityResolution =
  | {
      readonly available: true;
      readonly status: 'live-exact' | 'retained-only';
      readonly entity: EvidenceEntityReference;
    }
  | {
      readonly available: false;
      readonly status:
        | 'unavailable'
        | 'world-mismatch'
        | 'reused-slot-generation-mismatch'
        | 'destroyed';
      readonly reason: string;
      readonly entity?: EvidenceEntityReference;
      readonly expectedWorldId?: string;
      readonly actualWorldId?: string;
      readonly entityIndex?: number;
      readonly expectedGeneration?: number;
      readonly actualGeneration?: number;
    };

export interface EvidenceResolution {
  readonly schemaVersion: typeof EVIDENCE_REFERENCE_SCHEMA_VERSION;
  readonly status: 'resolved' | 'partial' | 'unavailable';
  readonly reference: EvidenceReference;
  readonly history?: {
    readonly available: boolean;
    readonly operationId: string;
    readonly operation?: string;
    readonly state?: OperationHistoryEntry['state'];
    readonly startedAt?: string;
    readonly completedAt?: string;
    readonly artifact?: {
      readonly index: number;
      readonly available: boolean;
      readonly digest?: string;
      readonly unavailableReason?: string;
    };
  };
  readonly runState: {
    readonly status: 'matching-active-run' | 'another-active-run' | 'no-active-run' | 'unverified';
    readonly activeRun?: EvidenceActiveRunSnapshot;
  };
  readonly entityResolution: EvidenceEntityResolution;
  readonly sources: readonly EvidenceProducerSource[];
  readonly limitations: readonly EvidenceLimitation[];
}

export interface EvidenceInputMismatch {
  readonly category: 'camera' | 'time' | 'quality';
  readonly field: string;
  readonly reason: 'different' | 'missing';
  readonly before?: unknown;
  readonly after?: unknown;
  readonly maxDelta?: number;
}

export interface EvidencePixelDiff {
  readonly width: number;
  readonly height: number;
  readonly totalPixels: number;
  readonly changedPixels: number;
  readonly changedRatio: number;
  readonly meanAbsChannelDelta: number;
  readonly maxChannelDelta: number;
  readonly identical: boolean;
  readonly region?: EvidenceRegion & {
    readonly totalPixels: number;
    readonly changedPixels: number;
    readonly changedRatio: number;
    readonly meanAbsChannelDelta: number;
    readonly maxChannelDelta: number;
  };
}

export interface EvidenceComparisonResult {
  readonly schemaVersion: 'forgeax.evidence-compare/1';
  readonly matchedInputs: boolean;
  readonly mismatches: readonly EvidenceInputMismatch[];
  readonly before: EvidenceResolution;
  readonly after: EvidenceResolution;
  readonly pixelComparison:
    | ({ readonly available: true } & EvidencePixelDiff)
    | {
        readonly available: false;
        readonly reason:
          | 'artifact-expired'
          | 'artifact-missing'
          | 'dimension-mismatch'
          | 'decode-failed';
        readonly detail?: Readonly<Record<string, unknown>>;
      };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function safeNonNegInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function finiteNumberArray(value: unknown): readonly number[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const out: number[] = [];
  for (const item of value) {
    if (typeof item !== 'number' || !Number.isFinite(item)) return undefined;
    out.push(item);
  }
  return out;
}

function parseViewport(
  value: unknown,
): { readonly width: number; readonly height: number } | undefined {
  if (!isRecord(value)) return undefined;
  const width = finiteNumber(value.width);
  const height = finiteNumber(value.height);
  if (width === undefined || height === undefined || !(width > 0) || !(height > 0))
    return undefined;
  return { width, height };
}

function parseRegion(value: unknown): EvidenceRegion | undefined {
  if (!isRecord(value)) return undefined;
  const x = finiteNumber(value.x);
  const y = finiteNumber(value.y);
  const width = finiteNumber(value.width);
  const height = finiteNumber(value.height);
  if (
    x === undefined ||
    y === undefined ||
    width === undefined ||
    height === undefined ||
    x < 0 ||
    y < 0 ||
    !(width > 0) ||
    !(height > 0)
  )
    return undefined;
  return { x, y, width, height };
}

/** Decode `${targetId}:${worldId}:${u32Handle}` into full generation-bearing identity. */
export function parseEvidenceEntityId(
  entityId: string,
  expectedWorldId?: string,
): EvidenceEntityReference | undefined {
  const lastColon = entityId.lastIndexOf(':');
  if (lastColon <= 0 || lastColon === entityId.length - 1) return undefined;
  const rawHandle = entityId.slice(lastColon + 1);
  const handle = Number(rawHandle);
  if (
    !Number.isSafeInteger(handle) ||
    handle < 0 ||
    handle > 0xffffffff ||
    String(handle) !== rawHandle
  )
    return undefined;
  const prefix = entityId.slice(0, lastColon);
  let worldId: string;
  if (expectedWorldId !== undefined) {
    if (!prefix.endsWith(`:${expectedWorldId}`)) return undefined;
    worldId = expectedWorldId;
  } else {
    const worldColon = prefix.lastIndexOf(':');
    if (worldColon <= 0 || worldColon === prefix.length - 1) return undefined;
    worldId = prefix.slice(worldColon + 1);
  }
  return {
    entityId,
    worldId,
    handle,
    index: unpackSlot(handle),
    generation: unpackGen(handle),
  };
}

function parseCameraSnapshot(value: unknown): EvidenceCameraSnapshot | undefined {
  if (!isRecord(value)) return undefined;
  const inner = isRecord(value.camera) ? value.camera : value;
  const lens = isRecord(inner.lens) ? inner.lens : undefined;
  const transform = isRecord(inner.transform) ? inner.transform : undefined;
  const projection = nonEmptyString(inner.projection) ?? nonEmptyString(lens?.projection);
  const far = finiteNumber(inner.far) ?? finiteNumber(lens?.far);
  const near = finiteNumber(inner.near) ?? finiteNumber(lens?.near);
  const fov = finiteNumber(inner.fov) ?? finiteNumber(lens?.fov);
  const position = finiteNumberArray(inner.position) ?? finiteNumberArray(transform?.pos);
  const target = finiteNumberArray(inner.target);
  const pivot = finiteNumberArray(inner.pivot);
  const viewMatrix = finiteNumberArray(inner.viewMatrix);
  const projectionMatrix = finiteNumberArray(inner.projectionMatrix);
  if (
    projection === undefined &&
    far === undefined &&
    near === undefined &&
    fov === undefined &&
    position === undefined &&
    target === undefined &&
    pivot === undefined &&
    viewMatrix === undefined &&
    projectionMatrix === undefined
  )
    return undefined;
  return {
    ...(projection === undefined ? {} : { projection }),
    ...(far === undefined ? {} : { far }),
    ...(near === undefined ? {} : { near }),
    ...(fov === undefined ? {} : { fov }),
    ...(position === undefined ? {} : { position }),
    ...(target === undefined ? {} : { target }),
    ...(pivot === undefined ? {} : { pivot }),
    ...(viewMatrix === undefined ? {} : { viewMatrix }),
    ...(projectionMatrix === undefined ? {} : { projectionMatrix }),
  };
}

function extractProducerSources(value: unknown): EvidenceProducerSource[] {
  if (!isRecord(value)) return [];
  const sources: EvidenceProducerSource[] = [];
  if (Array.isArray(value.sources)) {
    for (const item of value.sources) {
      if (!isRecord(item)) continue;
      const kind =
        item.kind === 'asset' || item.kind === 'procedural' || item.kind === 'scene-entity'
          ? item.kind
          : undefined;
      if (kind === undefined) continue;
      const guid = nonEmptyString(item.guid);
      const sourcePath = nonEmptyString(item.sourcePath);
      const sourceKey = nonEmptyString(item.sourceKey);
      const revision = nonEmptyString(item.revision);
      const digest = nonEmptyString(item.digest);
      const outputSetDigest = nonEmptyString(item.outputSetDigest);
      const generation = safeNonNegInt(item.generation);
      const component = nonEmptyString(item.component);
      const field = nonEmptyString(item.field);
      const slotName = nonEmptyString(item.slotName);
      sources.push({
        kind,
        ...(guid === undefined ? {} : { guid }),
        ...(sourcePath === undefined ? {} : { sourcePath }),
        ...(sourceKey === undefined ? {} : { sourceKey }),
        ...(revision === undefined ? {} : { revision }),
        ...(digest === undefined ? {} : { digest }),
        ...(outputSetDigest === undefined ? {} : { outputSetDigest }),
        ...(generation === undefined ? {} : { generation }),
        ...(component === undefined ? {} : { component }),
        ...(field === undefined ? {} : { field }),
        ...(slotName === undefined ? {} : { slotName }),
        ...(item.address === undefined ? {} : { address: item.address as JsonValue }),
      });
    }
  }
  if (Array.isArray(value.assetProvenance)) {
    for (const item of value.assetProvenance) {
      if (!isRecord(item)) continue;
      const guid = nonEmptyString(item.guid);
      const sourcePath = nonEmptyString(item.sourcePath);
      const sourceRevision = nonEmptyString(item.sourceRevision);
      const digest = nonEmptyString(item.digest);
      const outputSetDigest = nonEmptyString(item.outputSetDigest);
      const generation = safeNonNegInt(item.generation);
      const component = nonEmptyString(item.component);
      const field = nonEmptyString(item.field);
      const slotName = nonEmptyString(item.slotName);
      if (guid === undefined && sourcePath === undefined) continue;
      const isProcedural = sourcePath?.endsWith('.pack.ts') === true;
      sources.push({
        kind: isProcedural ? 'procedural' : 'asset',
        ...(guid === undefined ? {} : { guid }),
        ...(sourcePath === undefined ? {} : { sourcePath }),
        ...(sourceRevision === undefined ? {} : { revision: sourceRevision }),
        ...(digest === undefined ? {} : { digest }),
        ...(outputSetDigest === undefined ? {} : { outputSetDigest }),
        ...(generation === undefined ? {} : { generation }),
        ...(component === undefined ? {} : { component }),
        ...(field === undefined ? {} : { field }),
        ...(slotName === undefined ? {} : { slotName }),
      });
    }
  }
  if (isRecord(value.source)) {
    const guid = nonEmptyString(value.source.guid);
    const sourcePath = nonEmptyString(value.source.sourcePath);
    const sourceKey = nonEmptyString(value.source.sourceKey);
    const revision = nonEmptyString(value.source.revision);
    if (guid !== undefined || sourcePath !== undefined) {
      sources.push({
        kind: sourcePath?.endsWith('.pack.ts') ? 'procedural' : 'scene-entity',
        ...(guid === undefined ? {} : { guid }),
        ...(sourcePath === undefined ? {} : { sourcePath }),
        ...(sourceKey === undefined ? {} : { sourceKey }),
        ...(revision === undefined ? {} : { revision }),
        ...(value.source.address === undefined
          ? {}
          : { address: value.source.address as JsonValue }),
      });
    }
  }
  return sources;
}

/** Encode an evidence reference into a single-line copyable token. */
export function formatEvidenceReference(reference: EvidenceReference): string {
  const json = JSON.stringify(reference);
  return `${EVIDENCE_TOKEN_PREFIX}${Buffer.from(json, 'utf8').toString('base64url')}`;
}

/** Parse either a `forgeax-evidence:v1:...` token, JSON string, or plain object. */
export function parseEvidenceReference(input: unknown): EvidenceReference {
  let raw: unknown = input;
  if (typeof input === 'string') {
    if (input.length === 0 || input.length > MAX_TOKEN_LENGTH)
      throw new TypeError('Evidence reference string is empty or exceeds size limit');
    if (input.startsWith(EVIDENCE_TOKEN_PREFIX)) {
      const encoded = input.slice(EVIDENCE_TOKEN_PREFIX.length);
      const decoded = Buffer.from(encoded, 'base64url').toString('utf8');
      raw = JSON.parse(decoded) as unknown;
    } else {
      raw = JSON.parse(input) as unknown;
    }
  }
  if (!isRecord(raw) || raw.schemaVersion !== EVIDENCE_REFERENCE_SCHEMA_VERSION)
    throw new TypeError(`Unsupported evidence reference schemaVersion`);
  const kind = raw.kind;
  if (kind !== 'entity-pick' && kind !== 'frame' && kind !== 'region')
    throw new TypeError('Invalid evidence reference kind');
  if (
    !isRecord(raw.project) ||
    typeof raw.project.root !== 'string' ||
    raw.project.root.length === 0
  )
    throw new TypeError('Evidence reference requires project.root');
  if (typeof raw.objectIdentityAvailable !== 'boolean')
    throw new TypeError('Evidence reference requires objectIdentityAvailable');
  if (raw.objectIdentityAvailable === false && raw.entity !== undefined)
    throw new TypeError(
      'Evidence reference cannot carry entity identity when objectIdentityAvailable is false',
    );
  if (raw.entity !== undefined) {
    if (
      !isRecord(raw.entity) ||
      typeof raw.entity.entityId !== 'string' ||
      typeof raw.entity.worldId !== 'string' ||
      safeNonNegInt(raw.entity.handle) === undefined ||
      safeNonNegInt(raw.entity.index) === undefined ||
      safeNonNegInt(raw.entity.generation) === undefined
    )
      throw new TypeError(
        'Evidence reference entity must carry entityId, worldId, handle, index, and generation',
      );
    if (
      unpackSlot(raw.entity.handle as number) !== raw.entity.index ||
      unpackGen(raw.entity.handle as number) !== raw.entity.generation
    )
      throw new TypeError(
        'Evidence reference entity handle does not match its index and generation',
      );
  }
  return raw as unknown as EvidenceReference;
}

export interface CreateEvidenceFromEntryOptions {
  readonly artifactIndex?: number;
  readonly region?: EvidenceRegion;
  readonly note?: string;
  readonly projectId?: string;
  readonly projectName?: string;
  readonly sources?: readonly EvidenceProducerSource[];
  readonly inputs?: EvidenceComparisonInputs;
}

/** Build a portable, generation-safe evidence reference from an existing operation-history entry. */
export function createEvidenceReferenceFromHistoryEntry(
  entry: OperationHistoryEntry,
  options: CreateEvidenceFromEntryOptions = {},
): EvidenceReference {
  const result = isRecord(entry.result) ? entry.result : {};
  const args = isRecord(entry.args) ? entry.args : {};
  const operation = entry.operation;
  const region = options.region ? parseRegion(options.region) : undefined;
  const selectedArtifactIndex =
    options.artifactIndex ??
    (entry.artifacts.findIndex((artifact) => artifact.available) >= 0
      ? entry.artifacts.findIndex((artifact) => artifact.available)
      : entry.artifacts.length > 0
        ? 0
        : undefined);
  const selectedArtifact =
    selectedArtifactIndex === undefined ? undefined : entry.artifacts[selectedArtifactIndex];

  const isPick = operation === 'engine.target.pick' || operation === 'target.pick';
  const isEntityInspect = operation === 'engine.entity.inspect' || operation === 'entity.inspect';
  const isObserve = operation === 'engine.run.observe' || operation === 'dev.observe';
  const isCapture =
    operation === 'dev.capture' ||
    operation === 'dev.verify' ||
    operation === 'engine.run.capture' ||
    operation === 'engine.run.verify' ||
    operation === 'engine.target.capture' ||
    operation === 'capture';

  const statusRecord = isRecord(result.status) ? result.status : undefined;
  const imageRecord = isRecord(result.image) ? result.image : undefined;
  const pixelsRecord = isRecord(result.pixels) ? result.pixels : undefined;

  const worldId =
    nonEmptyString(result.worldId) ??
    nonEmptyString(result.worldIdentity) ??
    nonEmptyString(imageRecord?.worldIdentity) ??
    nonEmptyString(statusRecord?.worldIdentity);
  const targetId = nonEmptyString(result.targetId) ?? nonEmptyString(args.targetId);
  const targetGeneration = safeNonNegInt(args.targetGeneration);
  const sessionId = nonEmptyString(result.sessionId) ?? nonEmptyString(args.sessionId);
  const runId =
    nonEmptyString(result.runId) ??
    nonEmptyString(imageRecord?.runId) ??
    nonEmptyString(statusRecord?.runId);
  const revision =
    nonEmptyString(result.revision) ??
    nonEmptyString(imageRecord?.revision) ??
    nonEmptyString(statusRecord?.revision);
  const frameId =
    safeNonNegInt(result.frameId) ??
    safeNonNegInt(imageRecord?.frameId) ??
    safeNonNegInt(statusRecord?.frameId);
  const deviceGeneration = safeNonNegInt(result.deviceGeneration);
  const viewIdentity = nonEmptyString(result.viewIdentity) ?? nonEmptyString(args.viewIdentity);
  const publicationRevision = safeNonNegInt(result.publicationRevision);
  const configurationRevision = safeNonNegInt(result.configurationRevision);
  const capturedAt =
    nonEmptyString(imageRecord?.capturedAt) ??
    nonEmptyString(result.capturedAt) ??
    entry.completedAt ??
    entry.startedAt;

  // Entity identity is ONLY carried when authoritative hit/inspection data produced it.
  let objectIdentityAvailable = false;
  let objectIdentityUnavailableReason: string | undefined;
  let entity: EvidenceEntityReference | undefined;

  if (isPick || isEntityInspect) {
    objectIdentityAvailable = result.objectIdentityAvailable !== false;
    const rawEntityId = nonEmptyString(result.entityId);
    const entityObj = isRecord(result.entity) ? result.entity : undefined;
    if (objectIdentityAvailable && rawEntityId !== undefined) {
      const parsed = parseEvidenceEntityId(rawEntityId, worldId);
      if (parsed !== undefined) {
        const name =
          entityObj && (typeof entityObj.name === 'string' || entityObj.name === null)
            ? entityObj.name
            : typeof result.name === 'string' || result.name === null
              ? (result.name as string | null)
              : undefined;
        entity = {
          ...parsed,
          ...(name === undefined ? {} : { name }),
        };
      } else {
        objectIdentityAvailable = false;
        objectIdentityUnavailableReason = 'entity-reference-missing-generation';
      }
    } else if (!objectIdentityAvailable) {
      objectIdentityUnavailableReason =
        nonEmptyString(result.objectIdentityUnavailableReason) ?? 'no-hit-data';
    }
  } else {
    objectIdentityAvailable = false;
    objectIdentityUnavailableReason =
      nonEmptyString(imageRecord?.objectIdentityUnavailableReason) ??
      nonEmptyString(result.objectIdentityUnavailableReason) ??
      (isObserve
        ? 'observer-stream-has-no-hit-data'
        : isCapture
          ? 'capture-image-has-no-hit-data'
          : 'operation-has-no-hit-data');
  }

  // Coordinates & viewport mapping
  const rawViewport =
    parseViewport(result.viewport) ??
    parseViewport(imageRecord?.viewport) ??
    parseViewport(pixelsRecord) ??
    (finiteNumber(result.width) !== undefined && finiteNumber(result.height) !== undefined
      ? { width: result.width as number, height: result.height as number }
      : undefined);

  let coordinates: EvidenceCoordinateMapping | undefined;
  if (isRecord(result.coordinates) && rawViewport !== undefined) {
    const rawDisplay = isRecord(result.coordinates.display)
      ? result.coordinates.display
      : undefined;
    const rawScene = isRecord(result.coordinates.scene) ? result.coordinates.scene : undefined;
    const rawNorm = isRecord(result.coordinates.normalized)
      ? result.coordinates.normalized
      : undefined;
    const rawCanvas =
      isRecord(result.viewport) &&
      finiteNumber(result.viewport.canvasWidth) !== undefined &&
      finiteNumber(result.viewport.canvasHeight) !== undefined
        ? {
            width: result.viewport.canvasWidth as number,
            height: result.viewport.canvasHeight as number,
          }
        : undefined;
    coordinates = {
      viewport: rawViewport,
      ...(rawCanvas === undefined ? {} : { canvas: rawCanvas }),
      ...(rawDisplay &&
      finiteNumber(rawDisplay.x) !== undefined &&
      finiteNumber(rawDisplay.y) !== undefined
        ? { display: { x: rawDisplay.x as number, y: rawDisplay.y as number } }
        : {}),
      ...(rawScene &&
      finiteNumber(rawScene.x) !== undefined &&
      finiteNumber(rawScene.y) !== undefined
        ? { scene: { x: rawScene.x as number, y: rawScene.y as number } }
        : {}),
      ...(rawNorm && finiteNumber(rawNorm.u) !== undefined && finiteNumber(rawNorm.v) !== undefined
        ? { normalized: { u: rawNorm.u as number, v: rawNorm.v as number } }
        : {}),
      ...(region === undefined ? {} : { region }),
      ...(typeof result.coordinates.customDisplayMapping === 'boolean'
        ? { customDisplayMapping: result.coordinates.customDisplayMapping }
        : {}),
    };
  } else if (rawViewport !== undefined) {
    const displayX = finiteNumber(args.x);
    const displayY = finiteNumber(args.y);
    coordinates = {
      viewport: rawViewport,
      ...(displayX !== undefined && displayY !== undefined
        ? {
            display: { x: displayX, y: displayY },
            normalized: { u: displayX / rawViewport.width, v: displayY / rawViewport.height },
          }
        : {}),
      ...(region === undefined ? {} : { region }),
    };
  }

  // Camera, time, and quality inputs for matched comparison
  const camera = options.inputs?.camera ?? parseCameraSnapshot(result.camera);
  const backend =
    options.inputs?.quality?.backend ??
    nonEmptyString(result.backend) ??
    nonEmptyString(imageRecord?.backend) ??
    nonEmptyString(statusRecord?.backend);
  const viewportOutputMode =
    options.inputs?.quality?.viewportOutputMode ?? nonEmptyString(result.viewportOutputMode);
  const elapsedSeconds =
    options.inputs?.time?.elapsedSeconds ??
    finiteNumber(result.elapsedSeconds) ??
    finiteNumber(result.time);
  const dpr = options.inputs?.quality?.dpr ?? finiteNumber(result.dpr);
  const renderScale = options.inputs?.quality?.renderScale ?? finiteNumber(result.renderScale);

  const timeSnapshot: EvidenceTimeSnapshot = {
    ...(frameId === undefined ? {} : { frameId }),
    ...(elapsedSeconds === undefined ? {} : { elapsedSeconds }),
    ...(capturedAt === undefined ? {} : { capturedAt }),
    ...(revision === undefined ? {} : { revision }),
    ...options.inputs?.time,
  };
  const qualitySnapshot: EvidenceQualitySnapshot = {
    ...(rawViewport === undefined ? {} : { viewport: rawViewport }),
    ...(backend === undefined ? {} : { backend }),
    ...(viewportOutputMode === undefined ? {} : { viewportOutputMode }),
    ...(configurationRevision === undefined ? {} : { configurationRevision }),
    ...(dpr === undefined ? {} : { dpr }),
    ...(renderScale === undefined ? {} : { renderScale }),
    ...options.inputs?.quality,
  };
  const inputs: EvidenceComparisonInputs | undefined =
    camera !== undefined ||
    Object.keys(timeSnapshot).length > 0 ||
    Object.keys(qualitySnapshot).length > 0
      ? {
          ...(camera === undefined ? {} : { camera }),
          ...(Object.keys(timeSnapshot).length === 0 ? {} : { time: timeSnapshot }),
          ...(Object.keys(qualitySnapshot).length === 0 ? {} : { quality: qualitySnapshot }),
        }
      : undefined;

  const extractedSources = [...extractProducerSources(result), ...(options.sources ?? [])];

  const sourceSurface: EvidenceSourceSurface = isPick
    ? 'viewport-pick'
    : isObserve
      ? 'run-observe'
      : isCapture
        ? 'capture'
        : 'operation-history';
  const targetKind: EvidenceTargetKind =
    isObserve || operation.startsWith('engine.run.')
      ? 'live-run'
      : operation.startsWith('dev.')
        ? 'live-dev'
        : targetId !== undefined
          ? 'workspace-preview'
          : 'unknown';
  const kind: EvidenceReferenceKind =
    entity !== undefined ? 'entity-pick' : region !== undefined ? 'region' : 'frame';

  return {
    schemaVersion: EVIDENCE_REFERENCE_SCHEMA_VERSION,
    kind,
    createdAt: new Date().toISOString(),
    project: {
      root: entry.root,
      ...(options.projectId === undefined ? {} : { id: options.projectId }),
      ...(options.projectName === undefined ? {} : { name: options.projectName }),
    },
    sourceSurface,
    target: {
      kind: targetKind,
      ...(targetId === undefined ? {} : { targetId }),
      ...(targetGeneration === undefined ? {} : { targetGeneration }),
      ...(sessionId === undefined ? {} : { sessionId }),
      ...(runId === undefined ? {} : { runId }),
      ...(worldId === undefined ? {} : { worldId }),
      ...(revision === undefined ? {} : { revision }),
    },
    frame: {
      ...(frameId === undefined ? {} : { frameId }),
      ...(deviceGeneration === undefined ? {} : { deviceGeneration }),
      ...(viewIdentity === undefined ? {} : { viewIdentity }),
      ...(publicationRevision === undefined ? {} : { publicationRevision }),
      ...(configurationRevision === undefined ? {} : { configurationRevision }),
      ...(capturedAt === undefined ? {} : { capturedAt }),
    },
    ...(coordinates === undefined ? {} : { coordinates }),
    objectIdentityAvailable,
    ...(objectIdentityUnavailableReason === undefined ? {} : { objectIdentityUnavailableReason }),
    ...(entity === undefined ? {} : { entity }),
    ...(extractedSources.length > 0 ? { sources: extractedSources } : {}),
    history: {
      operationId: entry.id,
      operation: entry.operation,
      ...(selectedArtifactIndex === undefined ? {} : { artifactIndex: selectedArtifactIndex }),
      ...(selectedArtifact?.digest === undefined
        ? {}
        : { artifactDigest: selectedArtifact.digest }),
    },
    ...(inputs === undefined ? {} : { inputs }),
    ...(options.note === undefined ? {} : { note: options.note }),
  };
}

/** Read-only on-disk inspection of whether a dev or snapshot run daemon is currently alive for this project. */
export async function probeActiveProjectRun(root: string): Promise<EvidenceActiveRunSnapshot> {
  const candidates: readonly { readonly kind: 'live-run' | 'live-dev'; readonly path: string }[] = [
    { kind: 'live-run', path: resolve(runStateDirectory(root), 'session.json') },
    { kind: 'live-dev', path: liveSessionRecordPath(root) },
  ];
  for (const candidate of candidates) {
    let raw: string;
    try {
      raw = await readFile(candidate.path, 'utf8');
    } catch {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      continue;
    }
    if (!isRecord(parsed) || !processAlive(parsed.pid)) continue;
    return {
      active: true,
      kind: candidate.kind,
      pid: parsed.pid as number,
      ...(nonEmptyString(parsed.runId) === undefined ? {} : { runId: parsed.runId as string }),
      ...(nonEmptyString(parsed.worldIdentity) === undefined
        ? {}
        : { worldId: parsed.worldIdentity as string }),
      ...(nonEmptyString(parsed.revision) === undefined
        ? {}
        : { revision: parsed.revision as string }),
      ...(nonEmptyString(parsed.loadId) === undefined ? {} : { loadId: parsed.loadId as string }),
    };
  }
  return { active: false };
}

/** Verify a referenced entity generation against a live World snapshot without aliasing reused slots. */
export function verifyEntityIdentity(
  entity: EvidenceEntityReference,
  live: EvidenceLiveEntitySnapshot,
): EvidenceEntityResolution {
  if (live.worldId !== entity.worldId) {
    return {
      available: false,
      status: 'world-mismatch',
      reason: 'The live World identity differs from the referenced World.',
      entity,
      expectedWorldId: entity.worldId,
      actualWorldId: live.worldId,
    };
  }
  let reusedGeneration: number | undefined;
  for (const candidate of live.entities) {
    const slot = candidate.index ?? unpackSlot(candidate.handle);
    const generation = candidate.generation ?? unpackGen(candidate.handle);
    if (
      candidate.handle === entity.handle &&
      slot === entity.index &&
      generation === entity.generation
    ) {
      return {
        available: true,
        status: 'live-exact',
        entity: {
          ...entity,
          ...(candidate.name === undefined ? {} : { name: candidate.name }),
        },
      };
    }
    if (slot === entity.index) {
      reusedGeneration = generation;
    }
  }
  if (reusedGeneration !== undefined) {
    return {
      available: false,
      status: 'reused-slot-generation-mismatch',
      reason:
        'The referenced entity was destroyed and its slot index was reused by a newer generation; refusing to match the replacement entity.',
      entity,
      entityIndex: entity.index,
      expectedGeneration: entity.generation,
      actualGeneration: reusedGeneration,
    };
  }
  return {
    available: false,
    status: 'destroyed',
    reason: 'The referenced entity is no longer live in the World.',
    entity,
    entityIndex: entity.index,
    expectedGeneration: entity.generation,
  };
}

export interface ResolveEvidenceOptions {
  /** Optional live World snapshot when an inspection caller has a live target. */
  readonly liveWorld?: EvidenceLiveEntitySnapshot;
  /** Optional active-run probe override (defaults to read-only on-disk session file check). */
  readonly activeRunProbe?: (root: string) => Promise<EvidenceActiveRunSnapshot>;
  /** Optional history store override. */
  readonly store?: OperationHistoryStore;
  readonly historyOptions?: OperationHistoryStoreOptions;
}

async function canonicalizeRoot(rootInput: string): Promise<string> {
  const resolved = resolve(rootInput);
  try {
    return await realpath(resolved);
  } catch {
    return resolved;
  }
}

export async function resolveEvidenceReference(
  storeFactory: (
    rootInput: string,
    directoryInput?: string,
    options?: OperationHistoryStoreOptions,
  ) => Promise<OperationHistoryStore>,
  rootInput: string,
  input:
    | EvidenceReference
    | string
    | { readonly operationId: string; readonly artifactIndex?: number },
  options: ResolveEvidenceOptions = {},
): Promise<EvidenceResolution> {
  const store = options.store ?? (await storeFactory(rootInput, undefined, options.historyOptions));
  const limitations: EvidenceLimitation[] = [];

  let reference: EvidenceReference;
  let preloadedEntry: OperationHistoryEntry | undefined;

  if (isRecord(input) && typeof input.operationId === 'string' && !('schemaVersion' in input)) {
    const entry = await store.get(input.operationId).catch(() => undefined);
    if (entry === undefined) {
      const missingRef: EvidenceReference = {
        schemaVersion: EVIDENCE_REFERENCE_SCHEMA_VERSION,
        kind: 'frame',
        createdAt: new Date().toISOString(),
        project: { root: store.root },
        sourceSurface: 'operation-history',
        target: { kind: 'unknown' },
        frame: {},
        objectIdentityAvailable: false,
        objectIdentityUnavailableReason: 'history-entry-missing',
        history: { operationId: input.operationId, operation: 'unknown' },
      };
      return {
        schemaVersion: EVIDENCE_REFERENCE_SCHEMA_VERSION,
        status: 'unavailable',
        reference: missingRef,
        history: { available: false, operationId: input.operationId },
        runState: { status: 'unverified' },
        entityResolution: {
          available: false,
          status: 'unavailable',
          reason: 'Operation history entry is missing or expired.',
        },
        sources: [],
        limitations: [
          {
            code: 'history-entry-missing',
            message: 'The referenced operation history entry is missing or has expired.',
            detail: { operationId: input.operationId },
          },
        ],
      };
    }
    preloadedEntry = entry;
    reference = createEvidenceReferenceFromHistoryEntry(entry, {
      ...(input.artifactIndex === undefined ? {} : { artifactIndex: input.artifactIndex }),
    });
  } else {
    reference = parseEvidenceReference(input);
  }

  // Enforce project root boundary (no cross-project access).
  const refRoot = await canonicalizeRoot(reference.project.root);
  if (refRoot !== store.root) {
    limitations.push({
      code: 'history-root-mismatch',
      message: 'The evidence reference belongs to a different project root.',
      detail: { expectedRoot: store.root, referenceRoot: refRoot },
    });
    return {
      schemaVersion: EVIDENCE_REFERENCE_SCHEMA_VERSION,
      status: 'unavailable',
      reference,
      runState: { status: 'unverified' },
      entityResolution: {
        available: false,
        status: 'unavailable',
        reason: 'Refusing to resolve an evidence reference for a different project root.',
      },
      sources: [],
      limitations,
    };
  }

  // Check operation history receipt & retained artifact.
  let historyInfo: EvidenceResolution['history'];
  let resolvedEntry = preloadedEntry;
  if (reference.history !== undefined) {
    if (resolvedEntry === undefined) {
      resolvedEntry = await store.get(reference.history.operationId).catch(() => undefined);
    }
    if (resolvedEntry === undefined) {
      limitations.push({
        code: 'history-entry-missing',
        message: 'The referenced operation history entry is missing or has expired.',
        detail: { operationId: reference.history.operationId },
      });
      historyInfo = {
        available: false,
        operationId: reference.history.operationId,
        operation: reference.history.operation,
      };
    } else {
      let artifactInfo: NonNullable<EvidenceResolution['history']>['artifact'];
      const artifactIdx = reference.history.artifactIndex;
      if (artifactIdx !== undefined) {
        const artifactRecord = resolvedEntry.artifacts[artifactIdx];
        if (!artifactRecord?.available) {
          const reason =
            artifactRecord?.unavailableReason ?? 'Retained artifact is unavailable or expired.';
          limitations.push({
            code: 'artifact-expired',
            message: reason,
            detail: { operationId: resolvedEntry.id, artifactIndex: artifactIdx },
          });
          artifactInfo = {
            index: artifactIdx,
            available: false,
            ...(artifactRecord?.digest === undefined ? {} : { digest: artifactRecord.digest }),
            unavailableReason: reason,
          };
        } else {
          try {
            const bytes = await store.readArtifactBytes(resolvedEntry.id, artifactIdx);
            if (
              reference.history.artifactDigest !== undefined &&
              bytes.digest !== reference.history.artifactDigest
            ) {
              limitations.push({
                code: 'artifact-digest-mismatch',
                message:
                  'The retained artifact digest does not match the copied evidence reference.',
                detail: {
                  expectedDigest: reference.history.artifactDigest,
                  actualDigest: bytes.digest,
                },
              });
              artifactInfo = {
                index: artifactIdx,
                available: false,
                digest: bytes.digest,
                unavailableReason: 'Artifact digest mismatch',
              };
            } else {
              artifactInfo = {
                index: artifactIdx,
                available: true,
                digest: bytes.digest,
              };
            }
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            const isDigest = msg.toLowerCase().includes('digest');
            limitations.push({
              code: isDigest ? 'artifact-digest-mismatch' : 'artifact-expired',
              message: msg,
              detail: { operationId: resolvedEntry.id, artifactIndex: artifactIdx },
            });
            artifactInfo = {
              index: artifactIdx,
              available: false,
              ...(artifactRecord.digest === undefined ? {} : { digest: artifactRecord.digest }),
              unavailableReason: msg,
            };
          }
        }
      }
      historyInfo = {
        available: true,
        operationId: resolvedEntry.id,
        operation: resolvedEntry.operation,
        state: resolvedEntry.state,
        startedAt: resolvedEntry.startedAt,
        ...(resolvedEntry.completedAt === undefined
          ? {}
          : { completedAt: resolvedEntry.completedAt }),
        ...(artifactInfo === undefined ? {} : { artifact: artifactInfo }),
      };
    }
  }

  // Check active project run state (read-only, never starts or mutates any run).
  const probe = options.activeRunProbe ?? probeActiveProjectRun;
  const activeRun = await probe(store.root);
  let runState: EvidenceResolution['runState'];
  if (!activeRun.active) {
    runState = { status: 'no-active-run', activeRun };
    if (
      reference.target.runId !== undefined ||
      reference.target.kind === 'live-run' ||
      reference.target.kind === 'live-dev'
    ) {
      limitations.push({
        code: 'run-not-active',
        message: 'The referenced run is no longer active; resolved from retained history only.',
        detail: {
          ...(reference.target.runId === undefined
            ? {}
            : { referencedRunId: reference.target.runId }),
          ...(reference.target.worldId === undefined
            ? {}
            : { referencedWorldId: reference.target.worldId }),
        },
      });
    }
  } else {
    const runIdMismatch =
      reference.target.runId !== undefined &&
      activeRun.runId !== undefined &&
      reference.target.runId !== activeRun.runId;
    const worldIdMismatch =
      reference.target.worldId !== undefined &&
      activeRun.worldId !== undefined &&
      reference.target.worldId !== activeRun.worldId;
    const revisionMismatch =
      reference.target.runId === undefined &&
      reference.target.worldId === undefined &&
      reference.target.revision !== undefined &&
      activeRun.revision !== undefined &&
      reference.target.revision !== activeRun.revision;
    if (runIdMismatch || worldIdMismatch || revisionMismatch) {
      runState = { status: 'another-active-run', activeRun };
      limitations.push({
        code: 'another-active-run',
        message:
          'Another run is currently active for this project; do not resolve this historical evidence against the newer live run.',
        detail: {
          referenced: {
            runId: reference.target.runId ?? null,
            worldId: reference.target.worldId ?? null,
            revision: reference.target.revision ?? null,
          },
          active: {
            runId: activeRun.runId ?? null,
            worldId: activeRun.worldId ?? null,
            revision: activeRun.revision ?? null,
            pid: activeRun.pid ?? null,
          },
        },
      });
    } else if (
      (reference.target.runId !== undefined && activeRun.runId === reference.target.runId) ||
      (reference.target.worldId !== undefined && activeRun.worldId === reference.target.worldId) ||
      (reference.target.revision !== undefined && activeRun.revision === reference.target.revision)
    ) {
      runState = { status: 'matching-active-run', activeRun };
    } else {
      runState = { status: 'unverified', activeRun };
    }
  }

  // Viewport resize check when live viewport is supplied.
  if (
    options.liveWorld?.viewport !== undefined &&
    reference.coordinates?.viewport !== undefined &&
    (options.liveWorld.viewport.width !== reference.coordinates.viewport.width ||
      options.liveWorld.viewport.height !== reference.coordinates.viewport.height)
  ) {
    limitations.push({
      code: 'viewport-resized',
      message:
        'The live viewport dimensions differ from the viewport in which this evidence was recorded.',
      detail: {
        referencedViewport: reference.coordinates.viewport,
        liveViewport: options.liveWorld.viewport,
      },
    });
  }

  // Entity identity verification (strictly generation-safe; never guesses when hit data is absent).
  let entityResolution: EvidenceEntityResolution;
  if (!reference.objectIdentityAvailable) {
    const reason =
      reference.objectIdentityUnavailableReason ??
      'This stream or capture has no hit data; object identity is unavailable.';
    entityResolution = {
      available: false,
      status: 'unavailable',
      reason,
    };
    limitations.push({
      code: 'object-identity-unavailable',
      message: reason,
      detail: { sourceSurface: reference.sourceSurface, kind: reference.kind },
    });
  } else if (reference.entity === undefined) {
    entityResolution = {
      available: false,
      status: 'unavailable',
      reason: 'The display pick hit no entity at the selected coordinates.',
    };
  } else if (options.liveWorld !== undefined) {
    entityResolution = verifyEntityIdentity(reference.entity, options.liveWorld);
    if (!entityResolution.available) {
      if (entityResolution.status === 'world-mismatch') {
        limitations.push({
          code: 'world-mismatch',
          message: entityResolution.reason,
          detail: {
            expectedWorldId: entityResolution.expectedWorldId,
            actualWorldId: entityResolution.actualWorldId,
          },
        });
      } else if (entityResolution.status === 'reused-slot-generation-mismatch') {
        limitations.push({
          code: 'entity-reused-slot',
          message: entityResolution.reason,
          detail: {
            entityIndex: entityResolution.entityIndex,
            expectedGeneration: entityResolution.expectedGeneration,
            actualGeneration: entityResolution.actualGeneration,
          },
        });
      } else if (entityResolution.status === 'destroyed') {
        limitations.push({
          code: 'entity-destroyed',
          message: entityResolution.reason,
          detail: {
            entityIndex: entityResolution.entityIndex,
            expectedGeneration: entityResolution.expectedGeneration,
          },
        });
      }
    }
  } else {
    entityResolution = {
      available: true,
      status: 'retained-only',
      entity: reference.entity,
    };
  }

  const sources = reference.sources ?? [];
  if (sources.length === 0) {
    limitations.push({
      code: 'producer-source-absent',
      message:
        'No asset revision or procedural source metadata was supplied by the owning producer.',
    });
  }

  const hardFailure = limitations.some(
    (item) =>
      item.code === 'history-entry-missing' ||
      item.code === 'history-root-mismatch' ||
      item.code === 'artifact-expired' ||
      item.code === 'artifact-digest-mismatch' ||
      item.code === 'entity-reused-slot' ||
      item.code === 'entity-destroyed' ||
      item.code === 'world-mismatch',
  );
  const softLimitation = limitations.some(
    (item) =>
      item.code === 'another-active-run' ||
      item.code === 'object-identity-unavailable' ||
      item.code === 'viewport-resized',
  );
  const status: EvidenceResolution['status'] = hardFailure
    ? historyInfo?.available === false
      ? 'unavailable'
      : 'partial'
    : softLimitation
      ? 'partial'
      : 'resolved';

  return {
    schemaVersion: EVIDENCE_REFERENCE_SCHEMA_VERSION,
    status,
    reference,
    ...(historyInfo === undefined ? {} : { history: historyInfo }),
    runState,
    entityResolution,
    sources,
    limitations,
  };
}

function compareNumberArrays(
  a: readonly number[] | undefined,
  b: readonly number[] | undefined,
  epsilon: number,
): { readonly equal: boolean; readonly maxDelta?: number } {
  if (a === undefined && b === undefined) return { equal: true };
  if (a === undefined || b === undefined || a.length !== b.length) return { equal: false };
  let maxDelta = 0;
  for (let i = 0; i < a.length; i++) {
    const delta = Math.abs((a[i] as number) - (b[i] as number));
    if (delta > maxDelta) maxDelta = delta;
  }
  return { equal: maxDelta <= epsilon, maxDelta };
}

function compareCameraInputs(
  before: EvidenceCameraSnapshot | undefined,
  after: EvidenceCameraSnapshot | undefined,
  epsilon: number,
  mismatches: EvidenceInputMismatch[],
): void {
  if (before === undefined && after === undefined) {
    mismatches.push({
      category: 'camera',
      field: 'camera',
      reason: 'missing',
      before: null,
      after: null,
    });
    return;
  }
  if (before === undefined || after === undefined) {
    mismatches.push({
      category: 'camera',
      field: 'camera',
      reason: 'missing',
      before: before ?? null,
      after: after ?? null,
    });
    return;
  }
  if (before.projection !== after.projection) {
    mismatches.push({
      category: 'camera',
      field: 'camera.projection',
      reason: 'different',
      before: before.projection ?? null,
      after: after.projection ?? null,
    });
  }
  for (const scalarField of ['fov', 'near', 'far'] as const) {
    const bv = before[scalarField];
    const av = after[scalarField];
    if (bv === undefined && av === undefined) continue;
    if (bv === undefined || av === undefined) {
      mismatches.push({
        category: 'camera',
        field: `camera.${scalarField}`,
        reason: 'missing',
        before: bv ?? null,
        after: av ?? null,
      });
    } else if (Math.abs(bv - av) > epsilon) {
      mismatches.push({
        category: 'camera',
        field: `camera.${scalarField}`,
        reason: 'different',
        before: bv,
        after: av,
        maxDelta: Math.abs(bv - av),
      });
    }
  }
  for (const vecField of [
    'position',
    'target',
    'pivot',
    'viewMatrix',
    'projectionMatrix',
  ] as const) {
    const bv = before[vecField];
    const av = after[vecField];
    if (bv === undefined && av === undefined) continue;
    const cmp = compareNumberArrays(bv, av, epsilon);
    if (!cmp.equal) {
      mismatches.push({
        category: 'camera',
        field: `camera.${vecField}`,
        reason: bv === undefined || av === undefined ? 'missing' : 'different',
        before: bv ?? null,
        after: av ?? null,
        ...(cmp.maxDelta === undefined ? {} : { maxDelta: cmp.maxDelta }),
      });
    }
  }
}

function compareTimeInputs(
  before: EvidenceTimeSnapshot | undefined,
  after: EvidenceTimeSnapshot | undefined,
  epsilon: number,
  mismatches: EvidenceInputMismatch[],
): void {
  const hasBefore = before?.frameId !== undefined || before?.elapsedSeconds !== undefined;
  const hasAfter = after?.frameId !== undefined || after?.elapsedSeconds !== undefined;
  if (!hasBefore || !hasAfter) {
    mismatches.push({
      category: 'time',
      field: 'time',
      reason: 'missing',
      before: before ?? null,
      after: after ?? null,
    });
    return;
  }
  if (before?.elapsedSeconds !== undefined || after?.elapsedSeconds !== undefined) {
    if (before?.elapsedSeconds === undefined || after?.elapsedSeconds === undefined) {
      mismatches.push({
        category: 'time',
        field: 'time.elapsedSeconds',
        reason: 'missing',
        before: before?.elapsedSeconds ?? null,
        after: after?.elapsedSeconds ?? null,
      });
    } else if (Math.abs(before.elapsedSeconds - after.elapsedSeconds) > epsilon) {
      mismatches.push({
        category: 'time',
        field: 'time.elapsedSeconds',
        reason: 'different',
        before: before.elapsedSeconds,
        after: after.elapsedSeconds,
        maxDelta: Math.abs(before.elapsedSeconds - after.elapsedSeconds),
      });
    }
  }
  if (before?.frameId !== undefined || after?.frameId !== undefined) {
    if (before?.frameId === undefined || after?.frameId === undefined) {
      mismatches.push({
        category: 'time',
        field: 'time.frameId',
        reason: 'missing',
        before: before?.frameId ?? null,
        after: after?.frameId ?? null,
      });
    } else if (before.frameId !== after.frameId) {
      mismatches.push({
        category: 'time',
        field: 'time.frameId',
        reason: 'different',
        before: before.frameId,
        after: after.frameId,
        maxDelta: Math.abs(before.frameId - after.frameId),
      });
    }
  }
}

function compareQualityInputs(
  before: EvidenceQualitySnapshot | undefined,
  after: EvidenceQualitySnapshot | undefined,
  epsilon: number,
  mismatches: EvidenceInputMismatch[],
): void {
  if (before?.viewport === undefined || after?.viewport === undefined) {
    mismatches.push({
      category: 'quality',
      field: 'quality.viewport',
      reason: 'missing',
      before: before?.viewport ?? null,
      after: after?.viewport ?? null,
    });
  } else if (
    before.viewport.width !== after.viewport.width ||
    before.viewport.height !== after.viewport.height
  ) {
    mismatches.push({
      category: 'quality',
      field: 'quality.viewport',
      reason: 'different',
      before: before.viewport,
      after: after.viewport,
    });
  }
  for (const field of ['backend', 'viewportOutputMode'] as const) {
    const bv = before?.[field];
    const av = after?.[field];
    if (bv === undefined && av === undefined) continue;
    if (bv !== av) {
      mismatches.push({
        category: 'quality',
        field: `quality.${field}`,
        reason: bv === undefined || av === undefined ? 'missing' : 'different',
        before: bv ?? null,
        after: av ?? null,
      });
    }
  }
  for (const field of ['dpr', 'renderScale'] as const) {
    const bv = before?.[field];
    const av = after?.[field];
    if (bv === undefined && av === undefined) continue;
    if (bv === undefined || av === undefined) {
      mismatches.push({
        category: 'quality',
        field: `quality.${field}`,
        reason: 'missing',
        before: bv ?? null,
        after: av ?? null,
      });
    } else if (Math.abs(bv - av) > epsilon) {
      mismatches.push({
        category: 'quality',
        field: `quality.${field}`,
        reason: 'different',
        before: bv,
        after: av,
        maxDelta: Math.abs(bv - av),
      });
    }
  }
}

function computeRgbaDiff(
  beforeBytes: Uint8Array,
  afterBytes: Uint8Array,
  width: number,
  height: number,
  region?: EvidenceRegion,
): EvidencePixelDiff {
  const totalPixels = width * height;
  let changedPixels = 0;
  let sumDelta = 0;
  let maxDelta = 0;
  for (let i = 0; i < totalPixels; i++) {
    const off = i * 4;
    let pixelChanged = false;
    for (let c = 0; c < 4; c++) {
      const delta = Math.abs((beforeBytes[off + c] ?? 0) - (afterBytes[off + c] ?? 0));
      if (delta > 0) pixelChanged = true;
      if (delta > maxDelta) maxDelta = delta;
      sumDelta += delta;
    }
    if (pixelChanged) changedPixels++;
  }

  let regionResult: EvidencePixelDiff['region'];
  if (region !== undefined) {
    const x0 = Math.max(0, Math.min(width, Math.floor(region.x)));
    const y0 = Math.max(0, Math.min(height, Math.floor(region.y)));
    const x1 = Math.max(x0, Math.min(width, Math.ceil(region.x + region.width)));
    const y1 = Math.max(y0, Math.min(height, Math.ceil(region.y + region.height)));
    const rWidth = x1 - x0;
    const rHeight = y1 - y0;
    const rTotal = rWidth * rHeight;
    let rChanged = 0;
    let rSum = 0;
    let rMax = 0;
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const off = (y * width + x) * 4;
        let pixelChanged = false;
        for (let c = 0; c < 4; c++) {
          const delta = Math.abs((beforeBytes[off + c] ?? 0) - (afterBytes[off + c] ?? 0));
          if (delta > 0) pixelChanged = true;
          if (delta > rMax) rMax = delta;
          rSum += delta;
        }
        if (pixelChanged) rChanged++;
      }
    }
    regionResult = {
      x: x0,
      y: y0,
      width: rWidth,
      height: rHeight,
      totalPixels: rTotal,
      changedPixels: rChanged,
      changedRatio: rTotal > 0 ? rChanged / rTotal : 0,
      meanAbsChannelDelta: rTotal > 0 ? rSum / (rTotal * 4) : 0,
      maxChannelDelta: rMax,
    };
  }

  return {
    width,
    height,
    totalPixels,
    changedPixels,
    changedRatio: totalPixels > 0 ? changedPixels / totalPixels : 0,
    meanAbsChannelDelta: totalPixels > 0 ? sumDelta / (totalPixels * 4) : 0,
    maxChannelDelta: maxDelta,
    identical: changedPixels === 0,
    ...(regionResult === undefined ? {} : { region: regionResult }),
  };
}

export type EvidenceSelector =
  | EvidenceReference
  | string
  | { readonly operationId: string; readonly artifactIndex?: number };

export interface CompareEvidenceOptions extends ResolveEvidenceOptions {
  readonly region?: EvidenceRegion;
  readonly cameraEpsilon?: number;
  readonly timeEpsilon?: number;
}

/** Compare two retained outputs at matched camera, time, and quality, reporting every input mismatch. */
export async function compareRetainedEvidence(
  storeFactory: (
    rootInput: string,
    directoryInput?: string,
    options?: OperationHistoryStoreOptions,
  ) => Promise<OperationHistoryStore>,
  rootInput: string,
  beforeSelector: EvidenceSelector,
  afterSelector: EvidenceSelector,
  options: CompareEvidenceOptions = {},
): Promise<EvidenceComparisonResult> {
  const store = options.store ?? (await storeFactory(rootInput, undefined, options.historyOptions));
  const resolveOpts: ResolveEvidenceOptions = { ...options, store };
  const normalizeSelector = (selector: EvidenceSelector) => {
    if (
      typeof selector === 'string' &&
      !selector.startsWith(EVIDENCE_TOKEN_PREFIX) &&
      !selector.trimStart().startsWith('{')
    ) {
      return { operationId: selector };
    }
    return selector;
  };
  const [before, after] = await Promise.all([
    resolveEvidenceReference(
      storeFactory,
      rootInput,
      normalizeSelector(beforeSelector),
      resolveOpts,
    ),
    resolveEvidenceReference(
      storeFactory,
      rootInput,
      normalizeSelector(afterSelector),
      resolveOpts,
    ),
  ]);

  const mismatches: EvidenceInputMismatch[] = [];
  const cameraEpsilon = options.cameraEpsilon ?? DEFAULT_CAMERA_EPSILON;
  const timeEpsilon = options.timeEpsilon ?? DEFAULT_TIME_EPSILON;
  compareCameraInputs(
    before.reference.inputs?.camera,
    after.reference.inputs?.camera,
    cameraEpsilon,
    mismatches,
  );
  compareTimeInputs(
    before.reference.inputs?.time,
    after.reference.inputs?.time,
    timeEpsilon,
    mismatches,
  );
  compareQualityInputs(
    before.reference.inputs?.quality,
    after.reference.inputs?.quality,
    cameraEpsilon,
    mismatches,
  );

  const loadArtifact = async (resolution: EvidenceResolution) => {
    const opId = resolution.reference.history?.operationId;
    const idx = resolution.reference.history?.artifactIndex;
    if (opId === undefined || idx === undefined)
      return { status: 'missing' as const, operationId: opId };
    if (resolution.history?.available !== true || resolution.history.artifact?.available !== true) {
      return {
        status: 'expired' as const,
        operationId: opId,
        artifactIndex: idx,
        reason:
          resolution.history?.artifact?.unavailableReason ?? 'Retained artifact is unavailable.',
      };
    }
    try {
      const artifact = await store.readArtifactBytes(opId, idx);
      return { status: 'ok' as const, bytes: artifact.bytes };
    } catch (error) {
      return {
        status: 'expired' as const,
        operationId: opId,
        artifactIndex: idx,
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  };

  const [beforeArt, afterArt] = await Promise.all([loadArtifact(before), loadArtifact(after)]);
  let pixelComparison: EvidenceComparisonResult['pixelComparison'];
  if (beforeArt.status !== 'ok' || afterArt.status !== 'ok') {
    const expired = beforeArt.status === 'expired' || afterArt.status === 'expired';
    pixelComparison = {
      available: false,
      reason: expired ? 'artifact-expired' : 'artifact-missing',
      detail: {
        before: beforeArt.status === 'ok' ? { status: 'ok' } : beforeArt,
        after: afterArt.status === 'ok' ? { status: 'ok' } : afterArt,
      },
    };
  } else {
    const { parseImage } = await import('@forgeax/engine-image/parse-image');
    const beforeImg = parseImage(beforeArt.bytes, 'image/png');
    const afterImg = parseImage(afterArt.bytes, 'image/png');
    if (!beforeImg.ok || !afterImg.ok) {
      pixelComparison = {
        available: false,
        reason: 'decode-failed',
        detail: {
          beforeError: beforeImg.ok ? null : beforeImg.error.message,
          afterError: afterImg.ok ? null : afterImg.error.message,
        },
      };
    } else if (
      beforeImg.value.width !== afterImg.value.width ||
      beforeImg.value.height !== afterImg.value.height
    ) {
      pixelComparison = {
        available: false,
        reason: 'dimension-mismatch',
        detail: {
          beforeExtent: { width: beforeImg.value.width, height: beforeImg.value.height },
          afterExtent: { width: afterImg.value.width, height: afterImg.value.height },
        },
      };
    } else {
      const effectiveRegion =
        options.region ??
        before.reference.coordinates?.region ??
        after.reference.coordinates?.region;
      pixelComparison = {
        available: true,
        ...computeRgbaDiff(
          beforeImg.value.bytes,
          afterImg.value.bytes,
          beforeImg.value.width,
          beforeImg.value.height,
          effectiveRegion,
        ),
      };
    }
  }

  return {
    schemaVersion: 'forgeax.evidence-compare/1',
    matchedInputs: mismatches.length === 0,
    mismatches,
    before,
    after,
    pixelComparison,
  };
}

/** Tool contributions registered alongside `engine.history.*` for CLI, SDK, and Workspace callers. */
export function createEvidenceHistoryTools(
  storeFactory: (
    rootInput: string,
    directoryInput?: string,
    options?: OperationHistoryStoreOptions,
  ) => Promise<OperationHistoryStore>,
  defaultRoot?: string,
): readonly ToolContribution[] {
  const rootProp = { type: 'string' as const };
  const regionProp: ToolJsonSchema = {
    type: 'object',
    properties: {
      x: { type: 'number', minimum: 0 },
      y: { type: 'number', minimum: 0 },
      width: { type: 'number', minimum: 1 },
      height: { type: 'number', minimum: 1 },
    },
    required: ['x', 'y', 'width', 'height'],
    additionalProperties: false,
  };

  const make = (
    operation: string,
    summary: string,
    properties: Record<string, ToolJsonSchema>,
    required: string[],
    execute: (root: string, args: Record<string, unknown>) => Promise<unknown>,
  ) => {
    const schema: ToolJsonSchema = {
      type: 'object',
      properties: { root: rootProp, ...properties },
      required: defaultRoot ? required : ['root', ...required],
      additionalProperties: false,
    };
    return defineTool(
      {
        id: `engine.history.${operation}`,
        title: `Engine operation history ${operation}`,
        summary,
        realm: 'host',
        argsSchema: toolJsonSchema(schema),
        resultSchema: toolJsonSchema({ type: 'object' }),
        evidence: [],
        inputSchema: schema as JsonValue,
      },
      async (value) => {
        const args = value as Record<string, unknown>;
        return execute(String(args.root ?? defaultRoot), args);
      },
    );
  };

  return [
    make(
      'evidence.create',
      'Create a copyable, generation-safe evidence reference from a retained operation history entry.',
      {
        operationId: { type: 'string', minLength: 1 },
        artifactIndex: { type: 'integer', minimum: 0, maximum: 63 },
        region: regionProp,
        note: { type: 'string' },
      },
      ['operationId'],
      async (root, args) => {
        const store = await storeFactory(root);
        const entry = await store.get(String(args.operationId));
        const reference = createEvidenceReferenceFromHistoryEntry(entry, {
          ...(args.artifactIndex === undefined
            ? {}
            : { artifactIndex: Number(args.artifactIndex) }),
          ...(args.region === undefined ? {} : { region: args.region as EvidenceRegion }),
          ...(typeof args.note === 'string' ? { note: args.note.slice(0, 1024) } : {}),
        });
        return {
          reference,
          token: formatEvidenceReference(reference),
        };
      },
    ),
    make(
      'evidence.resolve',
      'Resolve and inspect a copied evidence reference or operation ID with View closed.',
      {
        reference: { type: ['string', 'object'] },
        operationId: { type: 'string', minLength: 1 },
        artifactIndex: { type: 'integer', minimum: 0, maximum: 63 },
      },
      [],
      async (root, args) => {
        if (args.reference !== undefined) {
          return resolveEvidenceReference(
            storeFactory,
            root,
            args.reference as EvidenceReference | string,
          );
        }
        if (typeof args.operationId === 'string') {
          return resolveEvidenceReference(storeFactory, root, {
            operationId: args.operationId,
            ...(args.artifactIndex === undefined
              ? {}
              : { artifactIndex: Number(args.artifactIndex) }),
          });
        }
        throw new TypeError('Provide either reference or operationId to resolve evidence.');
      },
    ),
    make(
      'compare',
      'Compare two retained outputs at matched camera, time, and quality, reporting input mismatches.',
      {
        before: { type: ['string', 'object'] },
        after: { type: ['string', 'object'] },
        region: regionProp,
      },
      ['before', 'after'],
      async (root, args) =>
        compareRetainedEvidence(
          storeFactory,
          root,
          args.before as EvidenceSelector,
          args.after as EvidenceSelector,
          {
            ...(args.region === undefined ? {} : { region: args.region as EvidenceRegion }),
          },
        ),
    ),
  ];
}
