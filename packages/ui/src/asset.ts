import type { UiResult } from './errors.js';
import type { UiLocalization } from './localization/resources.js';
import type { UiResource } from './resource-helpers.js';

/** Explicit browser requirements; these never widen the portable native profile. */
export const UI_BROWSER_EXTENSIONS = ['css', 'backdrop-filter'] as const;
export type UiBrowserExtension = (typeof UI_BROWSER_EXTENSIONS)[number];

export function isUiBrowserExtensions(value: unknown): value is readonly UiBrowserExtension[] {
  return (
    Array.isArray(value) &&
    value.every((entry) => UI_BROWSER_EXTENSIONS.includes(entry)) &&
    new Set(value).size === value.length
  );
}

export interface UiAsset {
  readonly guid: string;
  readonly html: string;
  readonly css: string;
  /** Explicit non-portable CSS requirements, checked against the receiving document. */
  readonly browserExtensions?: readonly UiBrowserExtension[];
  /** Author file relative to its companion directory; never a host filesystem path. */
  readonly sourcePath?: string;
  /** Verified bytes or admitted stream URLs from this asset's immutable publication. */
  readonly resources?: Readonly<Record<string, UiResource>>;
  readonly localization?: UiLocalization;
  readonly actions?: Readonly<Record<string, string>>;
}

export interface UiInstance {
  readonly host: HTMLElement;
  readonly signal: AbortSignal;
  resourceUrl(reference: string): UiResult<string>;
  dispose(): void;
}
