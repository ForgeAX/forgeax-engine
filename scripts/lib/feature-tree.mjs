import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { posix, resolve } from 'node:path';
import { countPhysicalLines } from '../check-code-file-lines.mjs';

export const ENGINE_FEATURES_FILE = 'schemas/engine-features.json';
export const DEFAULT_FEATURE_DOC_LINE_LIMIT = 300;
const ID_PATTERN = /^[a-z0-9-]+(\.[a-z0-9-]+)*$/;
const PACKAGE_PATTERN = /^[a-z0-9-]+$/;
const DOC_PATH_PATTERN = /^packages\/([a-z0-9-]+)\/features\/([a-z0-9-]+)\.md$/;
const VALID_AUDIENCES = new Set(['consumer', 'internal', 'both']);
const VALID_STATUSES = new Set(['stable', 'experimental']);

function normalizePath(value) {
  return value.split('\\').join('/');
}

/** Extract top-level H1 and all H2 section headings outside fenced code blocks. */
export function extractMarkdownHeadings(source) {
  const lines = source.split(/\r?\n/);
  let inFence = false;
  let fenceChar = '';
  let h1;
  const h2 = [];
  for (const line of lines) {
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1][0];
      if (!inFence) {
        inFence = true;
        fenceChar = marker;
      } else if (marker === fenceChar) {
        inFence = false;
        fenceChar = '';
      }
      continue;
    }
    if (inFence) continue;
    if (h1 === undefined && /^#\s+\S/.test(line)) {
      h1 = line.replace(/^#\s+/, '').trim();
    } else if (/^##\s+\S/.test(line)) {
      h2.push(line.replace(/^##\s+/, '').trim());
    }
  }
  return { h1, h2 };
}

/** Load and parse schemas/engine-features.json from a repository root. */
export function loadFeatureTree(root) {
  const filePath = resolve(root, ENGINE_FEATURES_FILE);
  const raw = readFileSync(filePath, 'utf8');
  return JSON.parse(raw);
}

/** Flatten all nodes in depth-first pre-order with their depth, parent id, and enclosing package node. */
export function flattenFeatureTree(
  features,
  depth = 0,
  parentId = undefined,
  enclosingPackage = undefined,
) {
  const rows = [];
  if (!Array.isArray(features)) return rows;
  for (const node of features) {
    if (!node || typeof node !== 'object') continue;
    const hasChildren = Array.isArray(node.children) && node.children.length > 0;
    rows.push({ node, depth, parentId, isLeaf: !hasChildren, enclosingPackage });
    if (hasChildren) {
      const nextPackage =
        typeof node.package === 'string' && node.package.length > 0
          ? node.package
          : enclosingPackage;
      rows.push(...flattenFeatureTree(node.children, depth + 1, node.id, nextPackage));
    }
  }
  return rows;
}

/** List all workspace package directories under packages/<pkg> containing a package.json. */
export function listWorkspacePackages(root) {
  const packagesDir = resolve(root, 'packages');
  if (!existsSync(packagesDir)) return [];
  const packages = [];
  for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (existsSync(resolve(packagesDir, entry.name, 'package.json'))) {
      packages.push(entry.name);
    }
  }
  return packages.sort();
}

/** List all feature doc files currently on disk under packages/<pkg>/features/*.md. */
export function listDiskFeatureDocs(root) {
  const packagesDir = resolve(root, 'packages');
  if (!existsSync(packagesDir)) return [];
  const files = [];
  for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const featuresDir = resolve(packagesDir, entry.name, 'features');
    if (!existsSync(featuresDir)) continue;
    for (const doc of readdirSync(featuresDir, { withFileTypes: true })) {
      if (doc.isFile() && doc.name.endsWith('.md')) {
        files.push(posix.join('packages', entry.name, 'features', doc.name));
      }
    }
  }
  return files.sort();
}

function validateFeatureDocContent(root, docPath, node, docLineLimit, requiredSections, errors) {
  const match = docPath.match(DOC_PATH_PATTERN);
  if (!match) {
    errors.push(
      `${node.id}: doc path "${docPath}" must match packages/<ownerPackage>/features/<slug>.md`,
    );
    return;
  }
  if (match[1] !== node.ownerPackage) {
    errors.push(
      `${node.id}: doc path "${docPath}" belongs to package "${match[1]}", expected ownerPackage "${node.ownerPackage}"`,
    );
  }
  const absPath = resolve(root, docPath);
  if (!existsSync(absPath)) {
    errors.push(`${node.id}: missing feature doc "${docPath}"`);
    return;
  }
  const content = readFileSync(absPath, 'utf8');
  const lines = countPhysicalLines(content);
  if (lines === 0) {
    errors.push(`${node.id}: feature doc "${docPath}" is empty`);
    return;
  }
  if (lines > docLineLimit) {
    errors.push(`${node.id}: feature doc "${docPath}" has ${lines} lines (limit ${docLineLimit})`);
  }
  const { h1, h2 } = extractMarkdownHeadings(content);
  if (h1 === undefined) {
    errors.push(`${node.id}: feature doc "${docPath}" must begin with an H1 heading`);
  }
  const headingSet = new Set(h2);
  for (const section of requiredSections) {
    if (!headingSet.has(section)) {
      errors.push(`${node.id}: feature doc "${docPath}" missing required section "## ${section}"`);
    }
  }
}

function validateNodeIdentity(node, parentId, ctx) {
  const { seenIds, errors } = ctx;
  const label = typeof node.id === 'string' && node.id.length > 0 ? node.id : '<missing-id>';
  if (typeof node.id !== 'string' || !ID_PATTERN.test(node.id)) {
    errors.push(`${label}: invalid id (expected dot-separated kebab-case)`);
    return label;
  }
  if (seenIds.has(node.id)) errors.push(`${node.id}: duplicate feature id`);
  seenIds.add(node.id);
  if (parentId !== undefined && !node.id.startsWith(`${parentId}.`)) {
    errors.push(`${node.id}: child id must start with "${parentId}."`);
  }
  return label;
}

function validateNodeMetadata(root, node, label, errors) {
  if (typeof node.title !== 'string' || node.title.trim().length < 2) {
    errors.push(`${label}: title must be a non-empty string`);
  }
  if (typeof node.ownerPackage !== 'string' || !PACKAGE_PATTERN.test(node.ownerPackage)) {
    errors.push(`${label}: invalid ownerPackage "${String(node.ownerPackage)}"`);
  } else if (!existsSync(resolve(root, 'packages', node.ownerPackage))) {
    errors.push(`${label}: ownerPackage directory "packages/${node.ownerPackage}" does not exist`);
  }
  if (!VALID_AUDIENCES.has(node.audience)) {
    errors.push(`${label}: invalid audience "${String(node.audience)}"`);
  }
  if (!VALID_STATUSES.has(node.status)) {
    errors.push(`${label}: invalid status "${String(node.status)}"`);
  }
  if (
    typeof node.summary !== 'string' ||
    node.summary.trim().length < 10 ||
    node.summary.length > 180
  ) {
    errors.push(`${label}: summary must be 10..180 characters`);
  }
}

function validateNodeFields(root, row, ctx) {
  const { node, parentId, isLeaf, enclosingPackage } = row;
  const { seenDocs, seenPackages, docLineLimit, requiredSections, errors } = ctx;
  const label = validateNodeIdentity(node, parentId, ctx);
  validateNodeMetadata(root, node, label, errors);
  if (node.package !== undefined) {
    if (typeof node.package !== 'string' || !PACKAGE_PATTERN.test(node.package)) {
      errors.push(`${label}: invalid package "${String(node.package)}"`);
    } else {
      if (!existsSync(resolve(root, 'packages', node.package))) {
        errors.push(`${label}: package directory "packages/${node.package}" does not exist`);
      }
      if (node.package !== node.ownerPackage) {
        errors.push(
          `${label}: package "${node.package}" must match ownerPackage "${String(node.ownerPackage)}"`,
        );
      }
      if (isLeaf) {
        errors.push(
          `${label}: package node for "${node.package}" must be a non-leaf node with children`,
        );
      }
      if (enclosingPackage !== undefined) {
        errors.push(
          `${label}: package node "${node.package}" cannot be nested inside package node "${enclosingPackage}"`,
        );
      }
      if (seenPackages.has(node.package)) {
        errors.push(`${label}: duplicate package node for "${node.package}"`);
      }
      seenPackages.add(node.package);
    }
  }
  if (enclosingPackage !== undefined && node.ownerPackage !== enclosingPackage) {
    errors.push(
      `${label}: ownerPackage "${String(node.ownerPackage)}" must match enclosing package node "${enclosingPackage}"`,
    );
  }
  if (node.skill !== undefined) {
    const skillPath = resolve(root, 'skills', String(node.skill), 'SKILL.md');
    if (typeof node.skill !== 'string' || !existsSync(skillPath)) {
      errors.push(
        `${label}: skill "${String(node.skill)}" missing skills/${String(node.skill)}/SKILL.md`,
      );
    }
  }
  if (isLeaf) {
    if (enclosingPackage === undefined) {
      errors.push(
        `${label}: leaf feature must be nested under a non-leaf package node for "${String(node.ownerPackage)}"`,
      );
    }
    if (typeof node.doc !== 'string' || node.doc.length === 0) {
      errors.push(`${label}: leaf feature must declare a "doc" path`);
      return;
    }
  }
  if (node.doc !== undefined) {
    const docPath = normalizePath(String(node.doc));
    if (seenDocs.has(docPath)) {
      errors.push(`${label}: duplicate feature doc "${docPath}"`);
    }
    seenDocs.add(docPath);
    validateFeatureDocContent(root, docPath, node, docLineLimit, requiredSections, errors);
  }
}

/** Validate the entire engine feature tree, its docs, package coverage, and orphan feature files. */
export function validateFeatureTree(root, tree) {
  const errors = [];
  if (!tree || typeof tree !== 'object') {
    return { ok: false, errors: ['feature tree root must be a JSON object'], stats: null };
  }
  if (tree.schemaVersion !== '1.0.0') {
    errors.push(`unsupported schemaVersion "${String(tree.schemaVersion)}" (expected "1.0.0")`);
  }
  const docLineLimit =
    typeof tree.docLineLimit === 'number' && tree.docLineLimit >= 60
      ? tree.docLineLimit
      : DEFAULT_FEATURE_DOC_LINE_LIMIT;
  const requiredSections = Array.isArray(tree.requiredSections) ? tree.requiredSections : [];
  if (requiredSections.length === 0) {
    errors.push('requiredSections must be a non-empty array');
  }
  if (!Array.isArray(tree.features) || tree.features.length === 0) {
    errors.push('features must be a non-empty array');
    return { ok: false, errors, stats: null };
  }

  const seenIds = new Set();
  const seenDocs = new Set();
  const seenPackages = new Set();
  const ctx = { seenIds, seenDocs, seenPackages, docLineLimit, requiredSections, errors };
  const flat = flattenFeatureTree(tree.features);
  let leafCount = 0;
  for (const row of flat) {
    if (row.isLeaf) leafCount += 1;
    validateNodeFields(root, row, ctx);
  }

  const workspacePackages = listWorkspacePackages(root);
  for (const pkg of workspacePackages) {
    if (!seenPackages.has(pkg)) {
      errors.push(
        `package "${pkg}" (packages/${pkg}) must map to a non-leaf node with "package": "${pkg}" in ${ENGINE_FEATURES_FILE}`,
      );
    }
  }

  const diskDocs = listDiskFeatureDocs(root);
  for (const docPath of diskDocs) {
    if (!seenDocs.has(docPath)) {
      errors.push(`orphan feature doc "${docPath}" is not registered in ${ENGINE_FEATURES_FILE}`);
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    stats: {
      nodes: flat.length,
      leaves: leafCount,
      packages: seenPackages.size,
      workspacePackages: workspacePackages.length,
      docs: seenDocs.size,
      diskDocs: diskDocs.length,
      docLineLimit,
    },
  };
}

/** Filter feature tree nodes for a target audience (e.g. consumer game authoring). */
export function filterFeatureTreeByAudience(features, includeConsumerOnly = true) {
  const result = [];
  for (const node of features ?? []) {
    const allowed =
      !includeConsumerOnly || node.audience === 'consumer' || node.audience === 'both';
    const children = Array.isArray(node.children)
      ? filterFeatureTreeByAudience(node.children, includeConsumerOnly)
      : undefined;
    if (!allowed && (!children || children.length === 0)) continue;
    result.push({
      ...node,
      ...(children && children.length > 0 ? { children } : { children: undefined }),
    });
  }
  return result;
}

/** Staged consumer filename for a feature node's doc inside references/features/. */
export function consumerFeatureDocFilename(featureId) {
  return `${featureId.replaceAll('.', '-')}.md`;
}

function formatFeatureExports(exportsList) {
  if (!Array.isArray(exportsList) || exportsList.length === 0) return '';
  const byFacade = new Map();
  for (const item of exportsList) {
    if (typeof item !== 'string' || item.length === 0) continue;
    const hash = item.indexOf('#');
    const facade = hash >= 0 ? item.slice(0, hash) : item;
    const sym = hash >= 0 ? item.slice(hash + 1) : undefined;
    let list = byFacade.get(facade);
    if (!list) {
      list = [];
      byFacade.set(facade, list);
    }
    if (sym && !list.includes(sym)) list.push(sym);
  }
  const parts = [];
  for (const [facade, syms] of byFacade.entries()) {
    parts.push(
      syms.length > 0
        ? `\`${facade}\` (${syms.map((s) => `\`${s}\``).join(', ')})`
        : `\`${facade}\``,
    );
  }
  return parts.length > 0 ? ` · exports: ${parts.join('; ')}` : '';
}

/** Render a compact hierarchical Markdown feature tree for fast AI intuition. */
export function renderFeatureTreeMarkdown(tree, options = {}) {
  const consumerOnly = options.consumerOnly === true;
  const docHref = options.docHref ?? ((node) => node.doc);
  const filtered = filterFeatureTreeByAudience(tree.features, consumerOnly);
  const intro = consumerOnly
    ? 'Query signatures/defaults with `pnpm exec forgeax api "Sym1,Sym2"`; open only the 1–3 feature docs needed.'
    : 'Start here to build a mental map of Engine capabilities and exact public exports. Query signatures and defaults directly with `pnpm exec forgeax api "Sym1,Sym2,..."`; open only the 1–3 feature docs whose runtime contracts you need.';
  const lines = ['# ForgeAX Engine Feature Tree', '', intro, ''];
  const walk = (nodes, depth) => {
    for (const node of nodes) {
      const indent = '  '.repeat(depth);
      const statusBadge = node.status === 'experimental' ? ' *(experimental)*' : '';
      const summary = consumerOnly ? '' : ` — ${node.summary}`;
      const link = node.doc ? ` ([doc](${docHref(node)}))` : '';
      const exportsSuffix = formatFeatureExports(node.exports);
      const skill = node.skill ? ` · skill: \`${node.skill}\`` : '';
      lines.push(
        `${indent}- **${node.title}** (\`${node.id}\`)${statusBadge}${summary}${exportsSuffix}${link}${skill}`,
      );
      if (Array.isArray(node.children) && node.children.length > 0) {
        walk(node.children, depth + 1);
      }
    }
  };
  walk(filtered, 0);
  lines.push('');
  return lines.join('\n');
}
