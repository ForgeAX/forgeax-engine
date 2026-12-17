import { UI_AUTHORING_PROFILE } from '@forgeax/engine-ui/authoring';
import type { BenchCase, CoverageAudit, ProfileAnomaly } from '../harness/types.ts';

export function auditProfileCoverage(catalogCases: readonly BenchCase[]): CoverageAudit {
  const coveredTagSet = new Set<string>();
  const coveredInputTypeSet = new Set<string>();

  for (const item of catalogCases) {
    for (const tag of item.tags) coveredTagSet.add(tag.toLowerCase());
    if (item.inputTypes !== undefined) {
      for (const t of item.inputTypes) coveredInputTypeSet.add(t.toLowerCase());
    }
  }

  const expectedNative = [...UI_AUTHORING_PROFILE.html.nativeElements];
  const expectedDocument = [...UI_AUTHORING_PROFILE.html.documentElements];
  const rawInputTypes = [...UI_AUTHORING_PROFILE.html.inputTypes];
  const expectedInputTypes = rawInputTypes.filter((t) => t !== 'inert');

  const coveredNative = expectedNative.filter((tag) => coveredTagSet.has(tag));
  const missingNative = expectedNative.filter((tag) => !coveredTagSet.has(tag));
  const coveredDocument = expectedDocument.filter((tag) => coveredTagSet.has(tag));
  const missingDocument = expectedDocument.filter((tag) => !coveredTagSet.has(tag));
  const coveredInputTypes = expectedInputTypes.filter((t) => coveredInputTypeSet.has(t));
  const missingInputTypes = expectedInputTypes.filter((t) => !coveredInputTypeSet.has(t));

  const profileKnown = new Set<string>([...expectedNative, ...expectedDocument]);
  const probeElements = [...coveredTagSet].filter((tag) => !profileKnown.has(tag));

  const anomalies = detectProfileAnomalies();

  return {
    expectedNative,
    coveredNative,
    missingNative,
    expectedDocument,
    coveredDocument,
    missingDocument,
    expectedInputTypes,
    coveredInputTypes,
    missingInputTypes,
    probeElements,
    totalCoveredElements: coveredNative.length + coveredDocument.length + probeElements.length,
    anomalies,
  };
}

function detectProfileAnomalies(): ProfileAnomaly[] {
  const anomalies: ProfileAnomaly[] = [];
  const nativeSet = new Set<string>(UI_AUTHORING_PROFILE.html.nativeElements);
  const inputTypeSet = new Set<string>(UI_AUTHORING_PROFILE.html.inputTypes);
  const globalAttrSet = new Set<string>(UI_AUTHORING_PROFILE.html.globalAttributes);
  const pseudoSet = new Set<string>(UI_AUTHORING_PROFILE.css.pseudoClasses);

  if (nativeSet.has('fieldset') && !nativeSet.has('legend')) {
    anomalies.push({
      id: 'profile-missing-legend',
      severity: 'high',
      title: '<legend> missing from UI_AUTHORING_PROFILE.html.nativeElements',
      detail:
        '<fieldset> is admitted in nativeElements, but its semantic caption <legend> is omitted, causing strict portableCheck to reject valid fieldsets.',
    });
  }

  if (inputTypeSet.has('inert')) {
    anomalies.push({
      id: 'profile-inert-misplaced',
      severity: 'high',
      title: 'inert misplaced inside UI_AUTHORING_PROFILE.html.inputTypes',
      detail:
        'inert is a global HTML boolean attribute rather than an <input type="..."> value; placing it in inputTypes misclassifies admission validation.',
    });
  }

  if (
    (pseudoSet.has(':dir') || pseudoSet.has(':lang')) &&
    (!globalAttrSet.has('dir') || !globalAttrSet.has('lang'))
  ) {
    anomalies.push({
      id: 'profile-missing-dir-lang',
      severity: 'medium',
      title: 'dir / lang omitted from UI_AUTHORING_PROFILE.html.globalAttributes',
      detail:
        'CSS profile advertises :dir and :lang pseudo-classes, but globalAttributes omits dir and lang.',
    });
  }

  return anomalies;
}
