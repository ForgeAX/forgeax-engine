import type { BenchCase } from '../harness/types.ts';
import { C1_DOCUMENT_CANVAS } from './c1-document-canvas.ts';
import { C2_SEMANTIC_BLOCK } from './c2-semantic-block.ts';
import { C3_INLINE_TEXT } from './c3-inline-text.ts';
import { C4_LISTS_DISCLOSURE } from './c4-lists-disclosure.ts';
import { C5_TABLE } from './c5-table.ts';
import { C6_FORMS_CONTROLS } from './c6-forms-controls.ts';
import { C7_MEDIA_SHADOW } from './c7-media-shadow.ts';
import { C8_GLOBAL_PROBES } from './c8-global-probes.ts';

export * from './atlas.ts';
export * from './compatibility-matrix.ts';
export { auditProfileCoverage } from './coverage.ts';
export { CATALOG_BASE_CSS, wrapBenchHtml } from './shared-styles.ts';

export const CATALOG_CASES: readonly BenchCase[] = [
  C1_DOCUMENT_CANVAS,
  C2_SEMANTIC_BLOCK,
  C3_INLINE_TEXT,
  C4_LISTS_DISCLOSURE,
  C5_TABLE,
  C6_FORMS_CONTROLS,
  C7_MEDIA_SHADOW,
  C8_GLOBAL_PROBES,
];
