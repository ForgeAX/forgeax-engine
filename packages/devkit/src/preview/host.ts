import type { ToolEvidenceKind } from '@forgeax/engine-tool-runtime';
import type { CatalogEntry } from '@forgeax/engine-types';

export const THUMBNAIL_PREVIEW = {
  size: 128,
  background: 'transparent',
  textureChannels: [true, true, true, true],
  lighting: 'neutral',
  antialias: 0,
  bloom: 0,
  vfxFrames: 30,
} as const;

export function previewThumbnailInput(
  entries: ReadonlyMap<string, CatalogEntry>,
  guid: string,
): string | undefined {
  const visited = new Set<string>();
  const closure: [string, string, string][] = [];
  const visit = (id: string): boolean => {
    if (visited.has(id)) return true;
    visited.add(id);
    const entry = entries.get(id);
    if (!entry || entry.lifecycle !== 'current') return false;
    const output = entry.publication?.outputs.find((item) => item.guid === id);
    const digest = output?.digest ?? entry.revision?.digest;
    if (!digest) return false;
    closure.push([id, entry.kind, digest]);
    return (output?.refs ?? entry.refs ?? []).every(visit);
  };
  return visit(guid) ? JSON.stringify(closure.sort(([a], [b]) => a.localeCompare(b))) : undefined;
}

export const REQUIRED_PREVIEW_EVIDENCE: readonly ToolEvidenceKind[] = [
  'rhi-tape',
  'png',
  'profile-capture',
];

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const isNonemptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0;

export const isSafeInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value);

export const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((entry) => typeof entry === 'string');
