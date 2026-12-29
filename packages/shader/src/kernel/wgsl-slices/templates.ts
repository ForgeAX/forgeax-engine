// Pure-ESM template helpers shared by WGSL slice modules.
// The raw WGSL loader removes comments before template instantiation. Supply
// the valid standalone default only at composition time. A specialized pass
// replaces this exact token, never a user-authored expression.
export function forwardViewTemplate(source: string): string {
  return source.replaceAll('__FX_SIMPLE_VIEW__', '/*__FX_SIMPLE_VIEW__*/false');
}

export function forwardBrdfTemplate(source: string): string {
  return source.replaceAll('__FX_MOBILE_BRDF__', '/*__FX_MOBILE_BRDF__*/false');
}
