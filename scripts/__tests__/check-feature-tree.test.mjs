import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { renderFeatureTreeMarkdown, validateFeatureTree } from '../lib/feature-tree.mjs';

const VALID_DOC = `# Demo Feature

## Overview

Short intuition summary for the demo feature.

## Minimal Usage

Use it directly.

## Parameters & Defaults

Default values are safe.

## Limits & Diagnostics

Diagnose with CLI tools.
`;

function makeTempRepo(packages = ['render']) {
  const root = mkdtempSync(join(tmpdir(), 'forgeax-feature-tree-'));
  for (const pkg of packages) {
    mkdirSync(join(root, 'packages', pkg, 'features'), { recursive: true });
    writeFileSync(
      join(root, 'packages', pkg, 'package.json'),
      `${JSON.stringify({ name: `@forgeax/engine-${pkg}`, version: '0.0.0' })}\n`,
    );
  }
  mkdirSync(join(root, 'skills/demo-skill'), { recursive: true });
  writeFileSync(join(root, 'skills/demo-skill/SKILL.md'), '# Demo skill\n');
  return root;
}

test('validates a well-formed feature tree with per-package non-leaf nodes and renders Markdown', () => {
  const root = makeTempRepo(['render']);
  try {
    writeFileSync(join(root, 'packages/render/features/planar.md'), VALID_DOC);
    const tree = {
      schemaVersion: '1.0.0',
      docLineLimit: 300,
      requiredSections: [
        'Overview',
        'Minimal Usage',
        'Parameters & Defaults',
        'Limits & Diagnostics',
      ],
      features: [
        {
          id: 'rendering',
          title: 'Rendering',
          ownerPackage: 'render',
          audience: 'consumer',
          status: 'stable',
          summary: 'Core 3D rendering subsystem.',
          children: [
            {
              id: 'rendering.render',
              title: 'Standard Render Package',
              ownerPackage: 'render',
              package: 'render',
              audience: 'consumer',
              status: 'stable',
              summary: 'Canonical render components and pipeline features.',
              children: [
                {
                  id: 'rendering.render.planar',
                  title: 'Planar Reflections',
                  ownerPackage: 'render',
                  audience: 'consumer',
                  status: 'stable',
                  summary: 'Mirrored-camera planar reflections for flat glossy surfaces.',
                  doc: 'packages/render/features/planar.md',
                  exports: ['@forgeax/engine/render#PlanarReflection'],
                  skill: 'demo-skill',
                },
              ],
            },
          ],
        },
      ],
    };
    const res = validateFeatureTree(root, tree);
    assert.equal(res.ok, true, res.errors.join('\n'));
    assert.equal(res.stats.nodes, 3);
    assert.equal(res.stats.leaves, 1);
    assert.equal(res.stats.packages, 1);
    assert.equal(res.stats.workspacePackages, 1);

    const md = renderFeatureTreeMarkdown(tree, { consumerOnly: true });
    assert.ok(md.includes('**Rendering** (`rendering`)'));
    assert.ok(md.includes('  - **Standard Render Package** (`rendering.render`)'));
    assert.ok(md.includes('    - **Planar Reflections** (`rendering.render.planar`)'));
    assert.ok(md.includes('exports: `@forgeax/engine/render` (`PlanarReflection`)'));
    assert.ok(md.includes('([doc](packages/render/features/planar.md))'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('enforces that every workspace package maps 1-to-1 to a non-leaf node', () => {
  const root = makeTempRepo(['render', 'water', 'ecs']);
  try {
    writeFileSync(join(root, 'packages/render/features/planar.md'), VALID_DOC);
    writeFileSync(join(root, 'packages/water/features/slw.md'), VALID_DOC);
    const tree = {
      schemaVersion: '1.0.0',
      docLineLimit: 300,
      requiredSections: [
        'Overview',
        'Minimal Usage',
        'Parameters & Defaults',
        'Limits & Diagnostics',
      ],
      features: [
        {
          id: 'rendering',
          title: 'Rendering',
          ownerPackage: 'render',
          audience: 'consumer',
          status: 'stable',
          summary: 'Core 3D rendering subsystem.',
          children: [
            {
              id: 'rendering.render',
              title: 'Render Package',
              ownerPackage: 'render',
              package: 'render',
              audience: 'consumer',
              status: 'stable',
              summary: 'Render package node.',
              children: [
                {
                  id: 'rendering.render.planar',
                  title: 'Planar Reflections',
                  ownerPackage: 'render',
                  audience: 'consumer',
                  status: 'stable',
                  summary: 'Mirrored-camera planar reflections for flat glossy surfaces.',
                  doc: 'packages/render/features/planar.md',
                },
              ],
            },
            {
              id: 'rendering.water',
              title: 'Water Leaf Violation',
              ownerPackage: 'water',
              package: 'water',
              audience: 'consumer',
              status: 'stable',
              summary: 'Incorrectly declares a package as a leaf node.',
              doc: 'packages/water/features/slw.md',
            },
          ],
        },
      ],
    };

    const res = validateFeatureTree(root, tree);
    assert.equal(res.ok, false);
    assert.ok(
      res.errors.some((e) => e.includes('package node for "water" must be a non-leaf node')),
    );
    assert.ok(
      res.errors.some((e) =>
        e.includes('package "ecs" (packages/ecs) must map to a non-leaf node'),
      ),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('catches missing docs, bad hierarchy ids, missing sections, oversized docs, and orphan files', () => {
  const root = makeTempRepo(['render']);
  try {
    writeFileSync(
      join(root, 'packages/render/features/incomplete.md'),
      '# Incomplete\n\n## Overview\n\nOnly overview.\n',
    );
    writeFileSync(join(root, 'packages/render/features/orphan.md'), VALID_DOC);

    const tree = {
      schemaVersion: '1.0.0',
      docLineLimit: 10,
      requiredSections: [
        'Overview',
        'Minimal Usage',
        'Parameters & Defaults',
        'Limits & Diagnostics',
      ],
      features: [
        {
          id: 'rendering',
          title: 'Rendering',
          ownerPackage: 'render',
          package: 'render',
          audience: 'consumer',
          status: 'stable',
          summary: 'Core 3D rendering subsystem.',
          children: [
            {
              id: 'wrong.prefix',
              title: 'Wrong Prefix',
              ownerPackage: 'render',
              audience: 'consumer',
              status: 'stable',
              summary: 'Tests child id prefix enforcement.',
              doc: 'packages/render/features/incomplete.md',
            },
            {
              id: 'rendering.missing',
              title: 'Missing Doc',
              ownerPackage: 'render',
              audience: 'consumer',
              status: 'stable',
              summary: 'Tests missing feature doc file detection.',
              doc: 'packages/render/features/does-not-exist.md',
            },
          ],
        },
      ],
    };

    const res = validateFeatureTree(root, tree);
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => e.includes('child id must start with "rendering."')));
    assert.ok(res.errors.some((e) => e.includes('missing required section "## Minimal Usage"')));
    assert.ok(
      res.errors.some((e) =>
        e.includes('missing feature doc "packages/render/features/does-not-exist.md"'),
      ),
    );
    assert.ok(
      res.errors.some((e) => e.includes('orphan feature doc "packages/render/features/orphan.md"')),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
