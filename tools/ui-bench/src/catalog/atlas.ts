import type { AtlasPage } from './atlas-types.ts';
import { SPEC_CSS_LAYOUT } from './spec-css-layout.ts';
import { SPEC_CSS_VISUAL } from './spec-css-visual.ts';
import { SPEC_HTML_BLOCKS_LANDMARKS } from './spec-html-blocks-landmarks.ts';
import { SPEC_HTML_DOCUMENT_AND_DRAG } from './spec-html-document.ts';
import { SPEC_HTML_FORMS } from './spec-html-forms.ts';
import { SPEC_HTML_INLINE } from './spec-html-inline.ts';
import { SPEC_HTML_INPUTS_CHOICE } from './spec-html-inputs-choice.ts';
import { SPEC_HTML_INPUTS_TEXT } from './spec-html-inputs-text.ts';
import { SPEC_HTML_LISTS } from './spec-html-lists.ts';
import { SPEC_HTML_MEDIA } from './spec-html-media.ts';
import { SPEC_HTML_TABLE } from './spec-html-table.ts';
import { SPEC_WPT_BOUNDARY } from './spec-wpt-boundary.ts';

export * from './atlas-types.ts';

const dragPage = SPEC_HTML_DOCUMENT_AND_DRAG.filter((p) => p.dimension === 'css');
const docPages = SPEC_HTML_DOCUMENT_AND_DRAG.filter((p) => p.dimension === 'html');

export const ATLAS_PAGES: readonly AtlasPage[] = [
  ...SPEC_CSS_VISUAL,
  ...SPEC_CSS_LAYOUT,
  ...dragPage,
  ...SPEC_WPT_BOUNDARY,
  ...SPEC_HTML_INPUTS_TEXT,
  ...SPEC_HTML_INPUTS_CHOICE,
  ...SPEC_HTML_FORMS,
  ...SPEC_HTML_MEDIA,
  ...SPEC_HTML_TABLE,
  ...SPEC_HTML_LISTS,
  ...SPEC_HTML_BLOCKS_LANDMARKS,
  ...SPEC_HTML_INLINE,
  ...docPages,
];

export const TOTAL_ATLAS_SPECIMENS: number = ATLAS_PAGES.reduce(
  (sum, page) => sum + page.specimens.length,
  0,
);

export interface DirectJumpChip {
  readonly label: string;
  readonly pageId: string;
  readonly kind: 'tag' | 'input' | 'css';
}

export function buildDirectJumpChips(): readonly DirectJumpChip[] {
  const chips: DirectJumpChip[] = [];
  for (const page of ATLAS_PAGES) {
    if (page.dimension === 'html') {
      chips.push({
        label: page.badge,
        pageId: page.id,
        kind: page.inputTypes !== undefined && page.inputTypes.length > 0 ? 'input' : 'tag',
      });
    } else if (page.id === 'css-html-drag-drop') {
      chips.push({
        label: 'draggable / drag',
        pageId: page.id,
        kind: 'css',
      });
    }
  }
  return chips;
}
