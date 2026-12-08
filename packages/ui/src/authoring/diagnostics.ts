import type { ImportDiagnostic, ImportSourceRange } from '@forgeax/engine-types';
import type { UiAuthoringCategory } from './profile.js';

/** Common parser output; HTML and CSS retain their own grammar and source ranges. */
export interface UiAuthoringParse {
  readonly sourcePath: string;
  readonly source: string;
  readonly category: UiAuthoringCategory;
  readonly diagnostics: readonly ImportDiagnostic[];
  readonly references: readonly {
    readonly value: string;
    readonly range: ImportSourceRange;
  }[];
}

export function sourceRange(source: string, start: number, end = start + 1): ImportSourceRange {
  const boundedStart = Math.max(0, Math.min(start, source.length));
  const boundedEnd = Math.max(
    boundedStart + 1,
    Math.min(Math.max(end, boundedStart + 1), source.length + 1),
  );
  let line = 1;
  let lineStart = 0;
  for (let i = 0; i < boundedStart; i++) {
    if (source.charCodeAt(i) === 10) {
      lineStart = i + 1;
      line++;
    }
  }
  return { start: boundedStart, end: boundedEnd, line, column: boundedStart - lineStart + 1 };
}

export function serializeDiagnostics(diagnostics: readonly ImportDiagnostic[]): string {
  return JSON.stringify(diagnostics, null, 2);
}

export function hasBlockingDiagnostics(diagnostics: readonly ImportDiagnostic[]): boolean {
  return diagnostics.some((entry) => entry.severity === 'error');
}
