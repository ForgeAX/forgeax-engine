import { execFile } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  publicEngineFacadeSubpaths,
  publicEngineMembers,
} from '../../packages/engine/scripts/public-facades.mjs';
import { checkDocLinks } from '../check-doc-links.mjs';
import { checkConsumerSkillCodeBlocks, typecheckEngineExamples } from './check-engine-examples.mjs';
import { checkApiIndex } from './engine-api-index.mjs';
import { CONSUMER_EXCLUDED_SKILLS } from './engine-package-lib.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const skillsRoot = resolve(root, 'skills');
const failures = [];
const execFileAsync = promisify(execFile);

const publicFacadeSubpaths = publicEngineFacadeSubpaths(await publicEngineMembers(root));

function fail(file, message) {
  failures.push(`${relative(root, file)}: ${message}`);
}

function parseFrontmatter(file, source) {
  const match = source.match(/^---\n([\s\S]*?)\n---(?:\n|$)/);
  if (!match) {
    fail(file, 'missing YAML frontmatter');
    return undefined;
  }
  const lines = match[1].split('\n');
  const nameLine = lines.find((line) => line.startsWith('name:'));
  const descriptionIndex = lines.findIndex((line) => line.startsWith('description:'));
  const name = nameLine?.slice('name:'.length).trim();
  if (descriptionIndex < 0) return { name, description: undefined };

  const first = lines[descriptionIndex].slice('description:'.length).trim();
  if (first !== '>-' && first !== '|-') return { name, description: first };
  const descriptionLines = [];
  for (const line of lines.slice(descriptionIndex + 1)) {
    if (!/^\s+/.test(line)) break;
    descriptionLines.push(line.trim());
  }
  const folded = descriptionLines.join(' ');
  return { name, description: folded };
}

async function markdownFiles(directory, insideReferences = false) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await markdownFiles(path, insideReferences || entry.name === 'references')));
    } else if (
      entry.isFile() &&
      entry.name.endsWith('.md') &&
      (entry.name === 'SKILL.md' || insideReferences)
    ) {
      files.push(path);
    }
  }
  return files;
}

function checkPublicFacadeImports(file, source) {
  for (const match of source.matchAll(/`@forgeax\/engine\/([^`\s]+)`/g)) {
    const subpath = match[1];
    if (subpath.includes('<')) continue;
    if (!publicFacadeSubpaths.has(subpath)) {
      fail(file, `public umbrella import has no generated facade: @forgeax/engine/${subpath}`);
    }
  }
}

function checkGameExamples(file, source) {
  // Games declare only @forgeax/engine; eval resolves facade subpaths, not focused packages.
  for (const match of source.matchAll(/\b_import\(\s*['"](@forgeax\/engine-[^'"]+)['"]/g)) {
    fail(file, `eval _import must use the @forgeax/engine/<dir> facade: ${match[1]}`);
  }
  // moveAndSlide takes a branded Vec3/Vec2 (Float32Array); array literals do not typecheck.
  for (const match of source.matchAll(/\bmoveAndSlide\(\s*[^,()]+,\s*\[/g)) {
    fail(file, `moveAndSlide delta must be a Vec3/Vec2, not an array literal: ${match[0]}`);
  }
}

function checkDocumentationImports(file, source) {
  for (const match of source.matchAll(
    /\b(?:from|import)\s*(?:type\s*)?(?:\(\s*)?['"](@forgeax\/engine-[^'"]+)['"]/g,
  )) {
    fail(file, `documentation example leaks physical package: ${match[1]}`);
  }
  for (const token of [
    'templates/game-empty',
    'templates/game-default',
    'templates/game-brotato-3d',
    'forge.json#entry',
    'package.json#forgeax.assets',
    'executionEntry',
  ]) {
    if (source.includes(token)) fail(file, `documentation retains retired contract: ${token}`);
  }
}

const skillDirectories = (await readdir(skillsRoot, { withFileTypes: true }))
  .filter((entry) => entry.isDirectory())
  .sort((left, right) => left.name.localeCompare(right.name));

for (const entry of skillDirectories) {
  const skillFile = resolve(skillsRoot, entry.name, 'SKILL.md');
  let source;
  try {
    source = await readFile(skillFile, 'utf8');
  } catch {
    fail(skillFile, 'missing SKILL.md');
    continue;
  }

  const frontmatter = parseFrontmatter(skillFile, source);
  if (frontmatter?.name !== entry.name) {
    fail(skillFile, `frontmatter name must equal directory name ${entry.name}`);
  }
  if (!frontmatter?.description) {
    fail(skillFile, 'description is required');
  } else {
    if (frontmatter.description.length > 240) {
      fail(
        skillFile,
        `description is ${frontmatter.description.length} characters; maximum is 240`,
      );
    }
    if (!/(?:^|\. )Use when\b/.test(frontmatter.description)) {
      fail(skillFile, 'description must use "<scope>. Use when <trigger>."');
    }
  }
  if (/(?:Baseline:|\u57fa\u7ebf:|\u540c\u6b65\u81f3:)/u.test(source)) {
    fail(skillFile, 'move historical baselines out of the action entrypoint');
  }
}

for (const file of await markdownFiles(skillsRoot)) {
  const source = await readFile(file, 'utf8');
  checkPublicFacadeImports(file, source);
  checkGameExamples(file, source);
  const skillId = relative(skillsRoot, file).split(/[\\/]/)[0];
  if (!CONSUMER_EXCLUDED_SKILLS.has(skillId)) checkDocumentationImports(file, source);
}

const capabilityCatalog = JSON.parse(
  await readFile(resolve(root, 'schemas/engine-capabilities.json'), 'utf8'),
);
try {
  await execFileAsync(
    'git',
    ['merge-base', '--is-ancestor', capabilityCatalog.generationBaselineCommit, 'HEAD'],
    { cwd: root },
  );
} catch {
  fail(
    resolve(root, 'schemas/engine-capabilities.json'),
    'capability baseline is not an ancestor of HEAD',
  );
}

const projectDocumentation = [
  resolve(root, 'AGENTS.md'),
  resolve(root, 'packages/devkit/src/project/README.md'),
  resolve(root, 'packages/plugin/README.md'),
  resolve(root, 'packages/devkit/README.md'),
  resolve(root, 'packages/pack/README.md'),
  resolve(root, 'packages/scene/README.md'),
  resolve(root, 'packages/engine/README.md'),
];
for (const file of projectDocumentation) {
  const source = await readFile(file, 'utf8');
  checkPublicFacadeImports(file, source);
  checkDocumentationImports(file, source);
}

for (const file of [resolve(root, 'templates/AGENTS.md')]) {
  const source = await readFile(file, 'utf8');
  checkPublicFacadeImports(file, source);
  checkGameExamples(file, source);
}

// Skill, reference and project documents are tracked Markdown: one link check covers them.
for (const { file, target, reason } of checkDocLinks(root))
  failures.push(`${file}: doc-link-${reason}: ${target}`);
failures.push(...checkApiIndex());
failures.push(...typecheckEngineExamples(root));
failures.push(...checkConsumerSkillCodeBlocks(root));

if (failures.length > 0) {
  console.error(failures.join('\n'));
  process.exitCode = 1;
} else {
  console.log(`engine-skills-ok: ${skillDirectories.length} skills`);
}
