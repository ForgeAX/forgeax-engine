import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, relative, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { EngineAuthoringContext } from '../engine-authoring.js';
import {
  inspectAgentEnvironment,
  installProjectSkills,
  PROJECT_SKILL_MOUNT_ROOTS,
  syncEngineSkills,
  verifyProjectSkills,
} from '../skill-install.js';

const roots: string[] = [];

async function projectFixture(): Promise<string> {
  const root = await mkdtemp(resolve(tmpdir(), 'forgeax-skill-install-'));
  roots.push(root);
  for (const id of ['forgeax-engine-app', 'forgeax-engine-assets']) {
    await mkdir(resolve(root, 'skills', id), { recursive: true });
    await writeFile(resolve(root, 'skills', id, 'SKILL.md'), `# ${id}\n`);
  }
  return root;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('project-local skill installation', () => {
  it('mounts one regular skill source into every supported agent discovery root', async () => {
    const root = await projectFixture();

    const installed = await installProjectSkills(root, {
      engineVersion: '0.0.0-test',
      engineCommit: '0123456789012345678901234567890123456789',
    });

    expect(installed.skills).toEqual(['forgeax-engine-app', 'forgeax-engine-assets']);
    expect(PROJECT_SKILL_MOUNT_ROOTS).not.toContain('.claude-internal/skills');
    for (const mountRoot of PROJECT_SKILL_MOUNT_ROOTS) {
      for (const id of installed.skills) {
        expect((await lstat(resolve(root, mountRoot, id))).isSymbolicLink()).toBe(true);
      }
      const ignore = await readFile(resolve(root, mountRoot, '.gitignore'), 'utf8');
      expect(ignore).toContain('/forgeax-engine-app');
      expect(ignore).toContain('/forgeax-engine-assets');
    }
    await expect(verifyProjectSkills(root)).resolves.toEqual(installed);
  });

  it('repairs a missing managed link and rejects foreign content at a mount path', async () => {
    const root = await projectFixture();
    await installProjectSkills(root);
    const missing = resolve(root, '.agents/skills/forgeax-engine-app');
    await rm(missing);

    await expect(verifyProjectSkills(root)).rejects.toThrow('skill-mount-drift');
    await installProjectSkills(root);
    await expect(verifyProjectSkills(root)).resolves.toMatchObject({ root });

    const conflict = resolve(root, '.cursor/skills/forgeax-engine-assets');
    await rm(conflict);
    await mkdir(conflict);
    await expect(installProjectSkills(root)).rejects.toThrow('skill-mount-conflict');
  });

  it('rolls back earlier mounts when a later ignore file is inaccessible', async () => {
    const root = await projectFixture();
    const firstMount = resolve(root, '.codebuddy/skills');
    const laterIgnore = resolve(root, '.cursor/skills/.gitignore');
    await mkdir(firstMount, { recursive: true });
    const originalIgnore = resolve(firstMount, '.gitignore');
    await writeFile(originalIgnore, '# user settings\n/other\n');
    await mkdir(laterIgnore, { recursive: true });

    await expect(installProjectSkills(root)).rejects.toThrow();
    await expect(readFile(originalIgnore, 'utf8')).resolves.toBe('# user settings\n/other\n');
    await expect(lstat(resolve(firstMount, 'forgeax-engine-app'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect((await lstat(laterIgnore)).isDirectory()).toBe(true);
    await expect(
      lstat(resolve(root, '.forgeax/skill-install-manifest.json')),
    ).rejects.toMatchObject({
      code: 'ENOENT',
    });

    await rm(laterIgnore, { recursive: true });
    await installProjectSkills(root);
    await expect(verifyProjectSkills(root)).resolves.toMatchObject({ root });
  });

  it('removes only stale links declared by the prior install manifest', async () => {
    const root = await projectFixture();
    await installProjectSkills(root);
    await rm(resolve(root, 'skills/forgeax-engine-assets'), { recursive: true });
    const foreign = resolve(root, '.agents/skills/user-skill');
    await symlink(
      relative(resolve(root, '.agents/skills'), resolve(root, 'skills/forgeax-engine-app')),
      foreign,
      'dir',
    );

    await installProjectSkills(root);

    await expect(
      lstat(resolve(root, '.agents/skills/forgeax-engine-assets')),
    ).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect((await lstat(foreign)).isSymbolicLink()).toBe(true);
    await expect(verifyProjectSkills(root)).resolves.toMatchObject({
      skills: ['forgeax-engine-app'],
    });
  });

  it.each([
    false,
    true,
  ])('retires the legacy Claude-internal mount while preserving foreign content: %s', async (withForeignContent) => {
    const root = await projectFixture();
    const installed = await installProjectSkills(root);
    const legacyMount = '.claude-internal/skills';
    const legacyRoot = resolve(root, legacyMount);
    await mkdir(legacyRoot, { recursive: true });
    for (const id of installed.skills) {
      await symlink(
        relative(legacyRoot, resolve(root, 'skills', id)),
        resolve(legacyRoot, id),
        'dir',
      );
    }
    await writeFile(
      resolve(legacyRoot, '.gitignore'),
      '# BEGIN FORGEAX MANAGED SKILLS\n/forgeax-engine-app\n/forgeax-engine-assets\n# END FORGEAX MANAGED SKILLS\n',
    );
    if (withForeignContent) {
      await writeFile(resolve(root, '.claude-internal/settings.json'), '{}\n');
    }
    const manifestPath = resolve(root, '.forgeax/skill-install-manifest.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    manifest.mounts.push({ root: legacyMount, skills: installed.skills });
    await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

    await expect(verifyProjectSkills(root)).rejects.toThrow('skill-install-manifest-drift');
    await installProjectSkills(root);

    await expect(lstat(legacyRoot)).rejects.toMatchObject({ code: 'ENOENT' });
    if (withForeignContent) {
      await expect(readFile(resolve(root, '.claude-internal/settings.json'), 'utf8')).resolves.toBe(
        '{}\n',
      );
    } else {
      await expect(lstat(resolve(root, '.claude-internal'))).rejects.toMatchObject({
        code: 'ENOENT',
      });
    }
    await expect(verifyProjectSkills(root)).resolves.toMatchObject({ root });
  });

  it('syncs updated and retired Engine skills on upgrade while preserving custom user skills', async () => {
    const root = await projectFixture();
    const engineRoot = await mkdtemp(resolve(tmpdir(), 'forgeax-engine-authoring-'));
    roots.push(engineRoot);

    const writeSkill = async (base: string, id: string, body: string) => {
      await mkdir(resolve(base, 'skills', id), { recursive: true });
      await writeFile(resolve(base, 'skills', id, 'SKILL.md'), body);
      return { id, root: `skills/${id}`, fileCount: 1, byteCount: Buffer.byteLength(body) };
    };

    const v1Skills = [
      await writeSkill(engineRoot, 'forgeax-engine-app', '# App v1\n'),
      await writeSkill(engineRoot, 'forgeax-engine-legacy', '# Legacy v1\n'),
    ];
    const engineV1: EngineAuthoringContext = {
      root: engineRoot,
      templates: new Map(),
      manifest: {
        engineVersion: '1.0.0',
        engineCommit: '111111111111',
        requirements: { node: '>=22.13.0', pnpm: '12.15.0', pnpmStoreFormat: 'registry' },
        packages: [],
        templates: [],
        skills: v1Skills,
        artifacts: [],
      },
    };
    await syncEngineSkills(engineV1, root);
    await writeSkill(root, 'custom-team-skill', '# Custom Team Skill\n');
    await installProjectSkills(root, engineV1.manifest);

    // Upgrade engine to v2: update forgeax-engine-app, add skye, retire forgeax-engine-legacy.
    await rm(resolve(engineRoot, 'skills'), { recursive: true, force: true });
    const v2Skills = [
      await writeSkill(engineRoot, 'forgeax-engine-app', '# App v2\n'),
      await writeSkill(engineRoot, 'skye', '# Skye v2\n'),
    ];
    const engineV2: EngineAuthoringContext = {
      ...engineV1,
      manifest: { ...engineV1.manifest, engineVersion: '2.0.0', skills: v2Skills },
    };

    await syncEngineSkills(engineV2, root);
    await installProjectSkills(root, engineV2.manifest);

    expect(await readFile(resolve(root, 'skills/forgeax-engine-app/SKILL.md'), 'utf8')).toBe(
      '# App v2\n',
    );
    expect(await readFile(resolve(root, 'skills/skye/SKILL.md'), 'utf8')).toBe('# Skye v2\n');
    expect(await readFile(resolve(root, 'skills/custom-team-skill/SKILL.md'), 'utf8')).toBe(
      '# Custom Team Skill\n',
    );
    await expect(lstat(resolve(root, 'skills/forgeax-engine-legacy'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(verifyProjectSkills(root)).resolves.toMatchObject({
      skills: ['custom-team-skill', 'forgeax-engine-app', 'forgeax-engine-assets', 'skye'],
    });
  });

  it('reports read-only agent environment status across unmounted, ready, and drifted states', async () => {
    const root = await projectFixture();
    await writeFile(resolve(root, 'AGENTS.md'), '# Guide\n');

    const beforeMount = await inspectAgentEnvironment(root, dirname(root));
    expect(beforeMount).toMatchObject({
      cwdMatchesRoot: false,
      rules: { agentsMd: true, claudeMd: false },
      skills: {
        status: 'unmounted',
        count: 2,
        repairCommand: 'pnpm exec forgeax project skill install',
      },
    });

    await writeFile(resolve(root, 'CLAUDE.md'), '@AGENTS.md\n');
    await installProjectSkills(root);
    expect(await inspectAgentEnvironment(root, root)).toEqual({
      cwdMatchesRoot: true,
      rules: { agentsMd: true, claudeMd: true },
      skills: { status: 'ready', count: 2 },
    });

    await rm(resolve(root, '.claude/skills/forgeax-engine-app'));
    expect(await inspectAgentEnvironment(root, root)).toMatchObject({
      cwdMatchesRoot: true,
      skills: {
        status: 'drift',
        count: 2,
        repairCommand: 'pnpm exec forgeax project skill install',
      },
    });
  });
});
