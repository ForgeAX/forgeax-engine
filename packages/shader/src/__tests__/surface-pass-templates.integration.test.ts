import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

function source(name: string): string {
  return readFileSync(fileURLToPath(new URL(`../${name}`, import.meta.url)), 'utf8');
}

describe('Standard Surface pass templates', () => {
  it('imports the same Surface ABI in rigid and skinned templates', () => {
    for (const name of ['default-standard-pbr.wgsl', 'default-standard-pbr-skin.wgsl']) {
      const shader = source(name);
      expect(shader).toContain('#pragma material_slot surface');
      expect(shader).toContain('#import forgeax_material::surface_v1');
      expect(shader).toContain('evaluate_surface');
      expect(shader).toContain('fs_gbuffer');
    }
  });

  it('keeps alpha clip in the shared shadow template and moves vertices only by morph and deform_vertex', () => {
    const shader = source('shadow_caster.wgsl');
    expect(shader).toContain('#pragma material_slot surface');
    expect(shader).toContain('#import forgeax_material::surface_v1');
    expect(shader).toContain('alphaClipThreshold');
    expect(shader).toContain('fn fs_shadow');
    // Position is written by the engine-owned scene-index morph and by the
    // Surface's own deform_vertex, which casts the shadow of what it draws.
    const morph = /\bin\.position\s*=\s*sceneIndexMorphPosition\(/g;
    const hook = /\bin\.position\s*=\s*moved\.positionOS;/g;
    expect(shader.match(morph)).toHaveLength(1);
    expect(shader.match(hook)).toHaveLength(1);
    expect(shader).toMatch(
      /#ifdef SURFACE_VERTEX_AVAILABLE[\s\S]*?in\.position = moved\.positionOS;[\s\S]*?#else\n {2}return authored;/,
    );
    expect(shader.replace(morph, '').replace(hook, '')).not.toMatch(
      /\bin\.position\s*=|\bin\.positionWS\s*=/,
    );
  });

  it('addresses Skin tasks by the actual candidate, separately from the material row', () => {
    const shader = source('default-standard-pbr-skin.wgsl');
    expect(shader).toContain('paletteBase : u32');
    expect(shader).toContain('skinTaskDescriptor(paletteBase)');
    expect(shader).toContain('let paletteBase = visible.z;');
    expect(shader).toContain('let materialIndex = visible.y;');
    expect(shader).not.toContain('meshes[visible.x]');
    expect(shader).toContain('let paletteBase = skinTaskDirectCandidate();');
  });
});
