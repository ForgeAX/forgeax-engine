import standardGBufferSource from './standard-gbuffer.wgsl?raw';
import subsurfaceDiffusionSource from './subsurface-diffusion.wgsl?raw';

function stripDirectives(source: string): string {
  return source.replace(/^\s*#(?:define_import_path|import)[^\n]*\n?/gm, '');
}

const gbufferBase = stripDirectives(standardGBufferSource);
const diffusionBody = stripDirectives(subsurfaceDiffusionSource);

function buildSubsurfaceDiffusionWgsl(normalLayout: 1 | 2): string {
  const gbuffer = gbufferBase.replace(
    /@id\(64003\)\s+override\s+standardSceneNormalLayout\s*:\s*u32\s*=\s*0u;/,
    `const standardSceneNormalLayout : u32 = ${normalLayout}u;`,
  );
  return `${gbuffer}\n${diffusionBody}`;
}

/**
 * Authoritative Burley normalized subsurface diffusion shader (`vs_subsurface`, `fs_subsurface`)
 * composed directly from `standard-gbuffer.wgsl` + `subsurface-diffusion.wgsl` (full GBuffer layout).
 */
export const SUBSURFACE_DIFFUSION_WGSL = buildSubsurfaceDiffusionWgsl(1);

/**
 * Authoritative Burley normalized subsurface diffusion shader for compact Default GBuffer
 * (`standardSceneNormalLayout = 2u`, 16-profile `compactProfiles` UBO + `materialModel` @binding(16)).
 */
export const SUBSURFACE_DIFFUSION_COMPACT_WGSL = buildSubsurfaceDiffusionWgsl(2);
