import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const PLAYER_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TOWER_ROOT = resolve(PLAYER_ROOT, '../..');

const FORBIDDEN_HOST_PATTERNS: readonly { readonly label: string; readonly regex: RegExp }[] = [
  { label: 'Astral_Clocktower hardcode', regex: /Astral_Clocktower|astral-clocktower/i },
  { label: 'hall-layout import', regex: /hall-layout/i },
  { label: 'boss-hooks import', regex: /boss-hooks/i },
  { label: 'viewer.pack import', regex: /viewer\.pack/i },
  { label: 'Placidusax_Arena hardcode', regex: /Placidusax_Arena|valsarax/i },
  { label: 'non-deterministic Math.random()', regex: /\bMath\.random\s*\(/ },
  { label: 'non-deterministic Date.now()', regex: /\bDate\.now\s*\(/ },
];

function collectSourceFiles(dir: string, out: string[] = []): string[] {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of entries) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      if (name === '__tests__' || name === 'node_modules' || name === 'dist') continue;
      collectSourceFiles(full, out);
    } else if (/\.(ts|wgsl)$/.test(name)) {
      out.push(full);
    }
  }
  return out;
}

describe('Tower player source boundaries', () => {
  it('discovers the player packs through the Tower asset root', () => {
    const forge = JSON.parse(readFileSync(resolve(TOWER_ROOT, 'forge.json'), 'utf8')) as {
      assetRoots: string[];
    };
    expect(forge.assetRoots.map((root) => resolve(TOWER_ROOT, root))).toContain(dirname(PLAYER_ROOT));
    expect(statSync(resolve(PLAYER_ROOT, 'runtime/player-controller.pack.ts')).isFile()).toBe(true);
    expect(statSync(resolve(PLAYER_ROOT, 'hud/souls-hud.pack.ts')).isFile()).toBe(true);
    expect(statSync(resolve(PLAYER_ROOT, 'vfx/player-vfx.pack.ts')).isFile()).toBe(true);
  });

  it('contains zero host-game hardcodes or non-deterministic calls across the player subtree', () => {
    const files = collectSourceFiles(PLAYER_ROOT);
    expect(files.length).toBeGreaterThan(0);

    const violations: string[] = [];
    for (const file of files) {
      const content = readFileSync(file, 'utf8');
      const rel = relative(PLAYER_ROOT, file);
      for (const rule of FORBIDDEN_HOST_PATTERNS) {
        if (rule.regex.test(content)) {
          violations.push(`${rel}: violated [${rule.label}]`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('keeps browser device discovery and UI surface access inside the frontend plugin', () => {
    const browserApi = /\b(?:navigator|getGamepads|HTMLElement|Document)\b|\.(?:shadowRoot|querySelector|createElementNS|requestAnimationFrame|cancelAnimationFrame)\b|\bwindow\.addEventListener\b/;
    const violations = collectSourceFiles(PLAYER_ROOT)
      .filter((file) => relative(PLAYER_ROOT, file) !== 'hud/souls-hud-plugin.ts' && browserApi.test(readFileSync(file, 'utf8')))
      .map((file) => relative(PLAYER_ROOT, file));
    expect(violations).toEqual([]);
  });
});
