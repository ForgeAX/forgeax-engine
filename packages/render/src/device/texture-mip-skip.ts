/** Upper bound that covers every chain a 32-bit extent can describe. */
const MAX_TEXTURE_MIP_SKIP = 32;

/** Validate `RendererOptions.textureMipSkip`; zero keeps every authored level. */
export function assertTextureMipSkip(value: number): void {
  if (!Number.isInteger(value) || value < 0 || value > MAX_TEXTURE_MIP_SKIP)
    throw new RangeError(
      `textureMipSkip must be an integer from 0 to ${MAX_TEXTURE_MIP_SKIP}; received ${value}`,
    );
}
