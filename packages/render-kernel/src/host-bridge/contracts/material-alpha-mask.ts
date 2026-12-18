export function materialAlphaMask(
  paramSnapshot: Readonly<Record<string, unknown>> | undefined,
): boolean {
  return Number(paramSnapshot?.alphaCutoff ?? 0) > 0 || Number(paramSnapshot?.alphaHash ?? 0) > 0.5;
}
