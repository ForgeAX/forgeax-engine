// Like the fullscreen declaration, this producer fact survives separate entry bundles.
const unusedSurfaceData = Symbol.for('forgeax.render.unused-surface-data');

/** Capture only factory-owned code that never inspects Standard surface-data schemas. */
export function captureUnusedSurfaceData<
  T extends { readonly extract: unknown; readonly plan: unknown },
>(feature: T): T {
  Object.defineProperty(feature, unusedSurfaceData, {
    value: Object.freeze({ extract: feature.extract, plan: feature.plan }),
  });
  return feature;
}
