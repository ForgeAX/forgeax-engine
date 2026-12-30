import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, posix, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const GENERATOR_REPO_ROOT = resolve(THIS_DIR, '../..');

export const DEFAULT_EXCLUDED_PUBLIC_SKILLS = new Set([
  'forgeax-engine-code-review',
  'forgeax-engine-debug',
  'forgeax-engine-evolve',
  'forgeax-engine-performance',
  'forgeax-engine-shader-optimization',
  'forgeax-engine-vsthree',
  'forgeax-engine-wechat',
  'forgeax-scriptable-pack-review',
  'forgeax-engine-sdk',
]);

function loadTypeScript(sourceRoot) {
  for (const candidate of [sourceRoot, GENERATOR_REPO_ROOT]) {
    try {
      const req = createRequire(resolve(candidate, 'package.json'));
      return req('typescript');
    } catch {
      // Fall back to generator repo root when inspecting a clean tag checkout without node_modules.
    }
  }
  throw new Error('docs-extract: unable to resolve typescript package');
}

function parseFrontmatter(source) {
  const match = source.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) return { meta: {}, body: source };
  const raw = match[1];
  const body = source.slice(match[0].length);
  const lines = raw.split(/\r?\n/);
  const meta = {};
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const m = /^([a-zA-Z0-9_-]+):\s*(.*)$/.exec(line);
    if (!m) continue;
    const key = m[1];
    const val = m[2].trim();
    if (val === '>-' || val === '|-' || val === '>' || val === '|') {
      const folded = [];
      while (i + 1 < lines.length && /^\s+/.test(lines[i + 1])) {
        i++;
        folded.push(lines[i].trim());
      }
      meta[key] = folded.join(' ');
    } else {
      meta[key] = val.replace(/^['"]|['"]$/g, '');
    }
  }
  return { meta, body };
}

function firstHeading(markdown) {
  const match = markdown.match(/^#\s+(.+)$/m);
  return match ? match[1].trim() : undefined;
}

function firstParagraph(markdown) {
  const stripped = markdown
    .replace(/^#\s+.+$/gm, '')
    .replace(/```[\s\S]*?```/g, '')
    .trim();
  for (const block of stripped.split(/\n\s*\n/)) {
    const clean = block
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#') && !l.startsWith('|') && !l.startsWith('>'))
      .join(' ');
    if (clean.length > 0) {
      return clean.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').slice(0, 220);
    }
  }
  return '';
}

function rewriteSkillLinks(markdown, knownSkillIds, targetExt = '.html') {
  return markdown.replace(/(!?)\[([^\]]+)\]\(([^)\s]+)\)/g, (full, bang, label, href) => {
    if (bang === '!') return '';
    if (/^(?:https?:|mailto:|#)/i.test(href)) return full;
    const [rawPath, hash] = href.split('#');
    const frag = hash ? `#${hash}` : '';
    const skillMatch = /(?:\.\.\/)*(?:skills\/)?(forgeax-[a-z0-9-]+)\/SKILL(?:\.zh-CN)?\.md$/i.exec(
      rawPath,
    );
    if (skillMatch && knownSkillIds.has(skillMatch[1])) {
      return `[${label}](./${skillMatch[1]}${targetExt}${frag})`;
    }
    if (rawPath.endsWith('.md') && !rawPath.includes('..')) {
      return `\`${label}\``;
    }
    // External repo source paths become readable inline code instead of broken relative links.
    if (
      rawPath.startsWith('../') ||
      rawPath.startsWith('packages/') ||
      rawPath.startsWith('schemas/')
    ) {
      return `\`${label}\``;
    }
    return full;
  });
}

function collectGuideReferences(refsDir, preferZh = false) {
  if (!existsSync(refsDir)) return [];
  const files = readdirSync(refsDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));
  const fileSet = new Set(files);
  const refs = [];
  for (const name of files) {
    if (name.endsWith('.zh-CN.md')) continue;
    const zhName = name.replace(/\.md$/, '.zh-CN.md');
    const chosen = preferZh && fileSet.has(zhName) ? zhName : name;
    const content = readFileSync(resolve(refsDir, chosen), 'utf8').trim();
    if (!content) continue;
    refs.push({
      file: chosen,
      title: firstHeading(content) ?? name.replace(/\.md$/, ''),
      markdown: content,
    });
  }
  return refs;
}

function combineGuideMarkdown(body, references) {
  return [
    body.trim(),
    ...references.map(
      (ref) => `\n\n---\n\n## Reference: ${ref.title}\n\n${ref.markdown.replace(/^#\s+.+\n?/, '')}`,
    ),
  ].join('');
}

function extractLocalizedGuide(skillDir, entryName, knownSkillIds) {
  const zhFile = resolve(skillDir, 'SKILL.zh-CN.md');
  if (!existsSync(zhFile)) return null;
  const raw = readFileSync(zhFile, 'utf8');
  const { meta, body } = parseFrontmatter(raw);
  const title = firstHeading(body) ?? entryName;
  const description = meta.description || firstParagraph(body);
  const refs = collectGuideReferences(resolve(skillDir, 'references'), true);
  const combined = combineGuideMarkdown(body, refs);
  return {
    title,
    description,
    translated: true,
    markdownHtml: rewriteSkillLinks(combined, knownSkillIds, '.html'),
    markdown: rewriteSkillLinks(combined, knownSkillIds, '.md'),
  };
}

function extractGuides(sourceRoot, audience) {
  const skillsDir = resolve(sourceRoot, 'skills');
  if (!existsSync(skillsDir)) return [];

  const entries = readdirSync(skillsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith('forgeax-'))
    .sort((a, b) => a.name.localeCompare(b.name));

  const visibleEntries = entries.filter(
    (entry) => audience !== 'public' || !DEFAULT_EXCLUDED_PUBLIC_SKILLS.has(entry.name),
  );
  const knownSkillIds = new Set(visibleEntries.map((e) => e.name));

  const guides = [];
  for (const entry of visibleEntries) {
    const skillDir = resolve(skillsDir, entry.name);
    const skillFile = resolve(skillDir, 'SKILL.md');
    if (!existsSync(skillFile)) continue;
    const raw = readFileSync(skillFile, 'utf8');
    const { meta, body } = parseFrontmatter(raw);
    const title = firstHeading(body) ?? entry.name;
    const description = meta.description || firstParagraph(body);
    const isInternal = DEFAULT_EXCLUDED_PUBLIC_SKILLS.has(entry.name);
    const references = collectGuideReferences(resolve(skillDir, 'references'), false);
    const combinedBody = combineGuideMarkdown(body, references);
    const zh = extractLocalizedGuide(skillDir, entry.name, knownSkillIds);

    guides.push({
      id: entry.name,
      slug: entry.name.replace(/^forgeax-engine-/, '').replace(/^forgeax-/, ''),
      title,
      description,
      internal: isInternal,
      markdownHtml: rewriteSkillLinks(combinedBody, knownSkillIds, '.html'),
      markdown: rewriteSkillLinks(combinedBody, knownSkillIds, '.md'),
      zh,
    });
  }

  return guides;
}

async function extractCuratedDomains(sourceRoot) {
  const apiIndexScript = resolve(sourceRoot, 'scripts/forgeax/engine-api-index.mjs');
  if (!existsSync(apiIndexScript)) return [];
  try {
    const mod = await import(pathToFileURL(apiIndexScript).href);
    if (typeof mod.renderApiReference !== 'function') return [];
    const files = mod.renderApiReference();
    const domains = [];
    for (const [relPath, content] of Object.entries(files)) {
      if (!relPath.startsWith('api/') || !relPath.endsWith('.md')) continue;
      const id = basename(relPath, '.md');
      const title = firstHeading(content) ?? id;
      const summary = firstParagraph(content);
      domains.push({
        id,
        title,
        summary,
        markdown: content.trim(),
      });
    }
    return domains;
  } catch {
    return [];
  }
}

function exportTarget(value) {
  if (typeof value === 'string') return value;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  for (const key of ['types', 'import', 'node', 'browser', 'default']) {
    const target = exportTarget(value[key]);
    if (target !== undefined) return target;
  }
  return undefined;
}

function resolveSourceFile(packageRoot, target) {
  if (typeof target !== 'string') return undefined;
  const rel = target
    .replace(/^\.\/(?:dist|src)\//, '')
    .replace(/\.(?:d\.ts|d\.mts|mjs|js|cjs|ts|tsx)$/, '');
  for (const stem of [rel, rel.replace(/-compiled$/, '')]) {
    for (const candidate of [`src/${stem}.ts`, `src/${stem}.tsx`, `src/${stem}/index.ts`]) {
      const full = resolve(packageRoot, candidate);
      if (existsSync(full)) return full;
    }
  }
  return undefined;
}

function readPublicMembers(packagesDir) {
  const members = [];
  for (const entry of readdirSync(packagesDir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    if (!entry.isDirectory() || entry.name === 'engine') continue;
    const pkgFile = resolve(packagesDir, entry.name, 'package.json');
    if (!existsSync(pkgFile)) continue;
    try {
      const manifest = JSON.parse(readFileSync(pkgFile, 'utf8'));
      const isPublicEngine =
        manifest.private !== true &&
        typeof manifest.name === 'string' &&
        manifest.name.startsWith('@forgeax/engine-');
      if (!isPublicEngine) continue;
      members.push({
        directory: entry.name,
        name: manifest.name,
        description: typeof manifest.description === 'string' ? manifest.description : '',
        tier: manifest.forgeax?.apiTier ?? (entry.name === 'three' ? 'compat' : 'game'),
        exports: manifest.exports ?? { '.': './src/index.ts' },
        packageRoot: resolve(packagesDir, entry.name),
      });
    } catch {
      // Skip malformed package manifests.
    }
  }
  return members;
}

function readPackageZhDescription(packageRoot) {
  const zhReadme = resolve(packageRoot, 'README.zh-CN.md');
  if (!existsSync(zhReadme)) return '';
  try {
    return firstParagraph(readFileSync(zhReadme, 'utf8'));
  } catch {
    return '';
  }
}

function facadesForMember(member) {
  const exportEntries =
    typeof member.exports === 'string'
      ? [['.', member.exports]]
      : Object.entries(member.exports ?? {});
  const readmePath = resolve(member.packageRoot, 'README.md');
  const hasReadme = existsSync(readmePath);
  const descriptionZh = readPackageZhDescription(member.packageRoot);
  const out = [];
  for (const [key, value] of exportEntries) {
    if (key === './package.json' || key.includes('*')) continue;
    if (key !== '.' && !key.startsWith('./')) continue;
    const sourceFile = resolveSourceFile(member.packageRoot, exportTarget(value));
    if (!sourceFile) continue;
    const sub = key === '.' ? member.directory : `${member.directory}/${key.slice(2)}`;
    out.push({
      subpath: sub,
      slug: sub.replaceAll('/', '--'),
      packageName: member.name,
      directory: member.directory,
      tier: member.tier,
      description: member.description,
      descriptionZh,
      sourceFile,
      hasReadme,
    });
  }
  return out;
}

function discoverPublicFacades(sourceRoot) {
  const packagesDir = resolve(sourceRoot, 'packages');
  if (!existsSync(packagesDir)) return [];
  const facades = [];
  for (const member of readPublicMembers(packagesDir)) {
    facades.push(...facadesForMember(member));
  }
  return facades.sort((a, b) => a.subpath.localeCompare(b.subpath));
}

function classifyVariableDecl(ts, decl) {
  const init = decl.initializer;
  if (!init || !ts.isCallExpression(init)) return 'const';
  const callee = init.expression.getText();
  if (callee.includes('defineComponent')) return 'component';
  if (callee.includes('defineResource')) return 'resource';
  if (callee.includes('defineSystem')) return 'system';
  if (callee.includes('defineSchedule')) return 'schedule';
  return 'const';
}

function classifySymbolFlags(ts, flags) {
  if (flags & ts.SymbolFlags.Interface) return 'interface';
  if (flags & ts.SymbolFlags.TypeAlias) return 'type';
  if (flags & ts.SymbolFlags.Class) return 'class';
  if (flags & ts.SymbolFlags.Function) return 'function';
  if (flags & ts.SymbolFlags.Enum) return 'enum';
  return 'const';
}

function classifySymbol(ts, sym, decl) {
  if (!decl) return 'value';
  if (ts.isFunctionDeclaration(decl) || ts.isFunctionExpression(decl) || ts.isArrowFunction(decl)) {
    return 'function';
  }
  if (ts.isClassDeclaration(decl) || ts.isClassExpression(decl)) return 'class';
  if (ts.isInterfaceDeclaration(decl)) return 'interface';
  if (ts.isTypeAliasDeclaration(decl)) return 'type';
  if (ts.isEnumDeclaration(decl)) return 'enum';
  if (ts.isModuleDeclaration(decl)) return 'namespace';
  if (ts.isVariableDeclaration(decl)) return classifyVariableDecl(ts, decl);
  return classifySymbolFlags(ts, sym.flags);
}

function compactText(text, maxLen = 220) {
  const clean = String(text)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '')
    .replace(/\s+/g, ' ')
    .replace(/import\("[^"]+"\)\./g, '')
    .replace(/import\('[^']+'\)\./g, '')
    .trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1)}…`;
}

function formatSignature(ts, checker, sym, decl, kind) {
  try {
    if (kind === 'interface' && decl && ts.isInterfaceDeclaration(decl)) {
      const members = decl.members
        .slice(0, 8)
        .map((m) => {
          const name = m.name ? m.name.getText() : '';
          return name ? `${name}${m.questionToken ? '?' : ''}` : '';
        })
        .filter(Boolean);
      const more = decl.members.length > 8 ? `, … (+${decl.members.length - 8})` : '';
      return `interface ${sym.name} { ${members.join('; ')}${more} }`;
    }
    if (kind === 'type' && decl && ts.isTypeAliasDeclaration(decl)) {
      return compactText(`type ${sym.name} = ${decl.type.getText()}`, 200);
    }
    if (kind === 'enum' && decl && ts.isEnumDeclaration(decl)) {
      const names = decl.members.slice(0, 10).map((m) => m.name.getText());
      const more = decl.members.length > 10 ? `, … (+${decl.members.length - 10})` : '';
      return `enum ${sym.name} { ${names.join(', ')}${more} }`;
    }
    if (kind === 'class' && decl && ts.isClassDeclaration(decl)) {
      const methods = decl.members
        .filter((m) => ts.isMethodDeclaration(m) && m.name && !m.name.getText().startsWith('_'))
        .slice(0, 8)
        .map((m) => m.name.getText());
      return methods.length > 0
        ? `class ${sym.name} { ${methods.join('(), ')}() }`
        : `class ${sym.name}`;
    }
    const type = checker.getTypeOfSymbolAtLocation(sym, decl ?? sym.valueDeclaration);
    const typeStr = checker.typeToString(
      type,
      decl,
      ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.UseAliasDefinedOutsideCurrentScope,
    );
    return compactText(typeStr, 200);
  } catch {
    return kind;
  }
}

function extractMembers(ts, decl, kind) {
  if (!decl) return [];
  if (kind === 'interface' && ts.isInterfaceDeclaration(decl) && decl.members.length <= 32) {
    return decl.members
      .map((m) => {
        if (!m.name) return null;
        const name = m.name.getText();
        const optional = m.questionToken !== undefined;
        let typeText = 'unknown';
        if (ts.isPropertySignature(m) && m.type) typeText = compactText(m.type.getText(), 100);
        else if (ts.isMethodSignature(m)) {
          const params = m.parameters.map((p) => p.getText()).join(', ');
          const ret = m.type ? compactText(m.type.getText(), 60) : 'void';
          typeText = `(${compactText(params, 80)}) => ${ret}`;
        }
        return { name, optional, type: typeText };
      })
      .filter(Boolean);
  }
  return [];
}

function extractStringLiteralUnion(_ts, type) {
  if (!type) return [];
  if (type.isStringLiteral?.()) return [type.value];
  if (type.isUnion?.()) {
    const out = [];
    for (const part of type.types) {
      if (part.isStringLiteral?.()) out.push(part.value);
    }
    return out;
  }
  return [];
}

function recordFacadeErrorCodes(ts, checker, sym, rawName, summary, facade, errorCodeMap) {
  if (!rawName.endsWith('ErrorCode') && !rawName.endsWith('ErrorCodes')) return;
  try {
    const declared = checker.getDeclaredTypeOfSymbol(sym);
    for (const code of extractStringLiteralUnion(ts, declared)) {
      if (!code || code.length > 80) continue;
      const key = `${facade.subpath}::${code}`;
      if (!errorCodeMap.has(key)) {
        errorCodeMap.set(key, {
          code,
          facade: facade.subpath,
          facadeSlug: facade.slug,
          typeName: rawName,
          summary,
        });
      }
    }
  } catch {
    // Non-literal error type; ignore cleanly.
  }
}

function extractSymbolsForFacade(ts, checker, program, facade, errorCodeMap) {
  const sf = program.getSourceFile(facade.sourceFile);
  if (!sf) return null;
  const modSym = checker.getSymbolAtLocation(sf);
  if (!modSym) return null;
  const symbols = [];
  for (const rawSym of checker.getExportsOfModule(modSym)) {
    if (rawSym.name === 'default' || rawSym.name.startsWith('__')) continue;
    let sym = rawSym;
    if (sym.flags & ts.SymbolFlags.Alias) {
      try {
        sym = checker.getAliasedSymbol(sym);
      } catch {
        // Keep original symbol if alias target cannot be resolved.
      }
    }
    const decl = sym.valueDeclaration ?? sym.declarations?.[0];
    const kind = classifySymbol(ts, sym, decl);
    const docText = ts
      .displayPartsToString(sym.getDocumentationComment(checker))
      .replace(/\s+/g, ' ')
      .trim();
    const summary = docText.split(/(?<=\.)\s+/)[0]?.slice(0, 200) ?? '';
    symbols.push({
      name: rawSym.name,
      kind,
      signature: formatSignature(ts, checker, sym, decl, kind),
      summary,
      members: facade.tier === 'compat' ? [] : extractMembers(ts, decl, kind),
    });
    recordFacadeErrorCodes(ts, checker, sym, rawSym.name, summary, facade, errorCodeMap);
  }
  symbols.sort((a, b) => a.name.localeCompare(b.name));
  return {
    subpath: facade.subpath,
    slug: facade.slug,
    packageName: facade.packageName,
    directory: facade.directory,
    tier: facade.tier,
    description: facade.description,
    descriptionZh: facade.descriptionZh ?? '',
    symbols,
  };
}

function extractFacadesAndCodes(ts, sourceRoot) {
  const discovered = discoverPublicFacades(sourceRoot);
  if (discovered.length === 0) return { facades: [], errorCodes: [] };

  const packagesDir = resolve(sourceRoot, 'packages');
  const options = {
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    allowImportingTsExtensions: true,
    noEmit: true,
    skipLibCheck: true,
    types: [],
  };
  const host = ts.createCompilerHost(options);
  host.resolveModuleNameLiterals = (literals, containing) =>
    literals.map(({ text }) => {
      const m = /^@forgeax\/engine[-/]([a-z0-9-]+)(?:\/(.+))?$/.exec(text);
      if (m) {
        const pkgRoot = resolve(packagesDir, m[1]);
        const pkgJson = resolve(pkgRoot, 'package.json');
        if (existsSync(pkgJson)) {
          try {
            const manifest = JSON.parse(readFileSync(pkgJson, 'utf8'));
            const key = m[2] ? `./${m[2]}` : '.';
            const resolved = resolveSourceFile(pkgRoot, exportTarget(manifest.exports?.[key]));
            if (resolved) {
              return { resolvedModule: { resolvedFileName: resolved, extension: ts.Extension.Ts } };
            }
          } catch {
            // Fall through to default resolution.
          }
        }
      }
      return ts.resolveModuleName(text, containing, options, host);
    });

  const rootNames = [...new Set(discovered.map((f) => f.sourceFile))];
  const program = ts.createProgram({ rootNames, options, host });
  const checker = program.getTypeChecker();

  const facades = [];
  const errorCodeMap = new Map();
  for (const facade of discovered) {
    const extracted = extractSymbolsForFacade(ts, checker, program, facade, errorCodeMap);
    if (extracted) facades.push(extracted);
  }

  const errorCodes = [...errorCodeMap.values()].sort(
    (a, b) => a.facade.localeCompare(b.facade) || a.code.localeCompare(b.code),
  );
  return { facades, errorCodes };
}

function stringValue(ts, node) {
  if (!node) return undefined;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = stringValue(ts, node.left);
    const right = stringValue(ts, node.right);
    if (left !== undefined && right !== undefined) return left + right;
  }
  return undefined;
}

function extractCliCommands(ts, sourceRoot) {
  const devkitSrc = resolve(sourceRoot, 'packages/devkit/src');
  if (!existsSync(devkitSrc)) return [];

  const commands = new Map();
  const addCommand = (id, title, summary, sourceFile, flags = []) => {
    if (!id || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/.test(id)) return;
    if (commands.has(id)) return;
    const cliPath = id.replaceAll('.', ' ');
    const group = id.split('.')[0];
    commands.set(id, {
      id,
      cliPath,
      group,
      title: title || cliPath,
      summary: summary || '',
      flags,
      source: posix.relative(sourceRoot.replaceAll('\\', '/'), sourceFile.replaceAll('\\', '/')),
    });
  };

  const scanFiles = [
    resolve(devkitSrc, 'tools/unified-contributions.ts'),
    resolve(devkitSrc, 'tools/pack-contributions.ts'),
    resolve(devkitSrc, 'workspace-live-tools.ts'),
    resolve(devkitSrc, 'workspace-modeling-tools.ts'),
    resolve(devkitSrc, 'operation-history.ts'),
    resolve(devkitSrc, 'rhi-debug/operations.ts'),
  ].filter(existsSync);

  // First harvest commandSchemas property names from unified-contributions.ts
  const schemaFlagsById = new Map();
  const unifiedPath = resolve(devkitSrc, 'tools/unified-contributions.ts');
  if (existsSync(unifiedPath)) {
    const sf = ts.createSourceFile(
      unifiedPath,
      readFileSync(unifiedPath, 'utf8'),
      ts.ScriptTarget.Latest,
      true,
    );
    const visitSchemas = (node) => {
      if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.name.text === 'commandSchemas' &&
        node.initializer &&
        ts.isObjectLiteralExpression(node.initializer)
      ) {
        for (const prop of node.initializer.properties) {
          if (!ts.isPropertyAssignment(prop)) continue;
          const cmdId = stringValue(ts, prop.name);
          if (!cmdId) continue;
          const flags = [];
          const text = prop.initializer.getText(sf);
          for (const m of text.matchAll(/\b([a-z][a-zA-Z0-9]*)\s*:/g)) {
            const key = m[1];
            if (
              ![
                'type',
                'properties',
                'required',
                'additionalProperties',
                'enum',
                'minimum',
                'maximum',
                'items',
                'minItems',
                'description',
              ].includes(key)
            ) {
              flags.push(`--${key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`);
            }
          }
          for (const m of text.matchAll(/props\([^,]+,\s*'([^']+)'\)/g)) {
            for (const name of m[1].split(/\s+/)) {
              if (name) flags.push(`--${name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`);
            }
          }
          schemaFlagsById.set(cmdId, [...new Set(flags)]);
        }
      }
      ts.forEachChild(node, visitSchemas);
    };
    visitSchemas(sf);
  }

  const extractPropsMap = (obj) => {
    const map = {};
    for (const prop of obj.properties) {
      if (ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name)) {
        map[prop.name.text] = stringValue(ts, prop.initializer);
      }
    }
    return map;
  };

  const handleCallNode = (node, file) => {
    if (!ts.isCallExpression(node) || !ts.isIdentifier(node.expression)) return;
    const callee = node.expression.text;
    if (callee === 'command' && node.arguments.length >= 3) {
      const id = stringValue(ts, node.arguments[0]);
      const title = stringValue(ts, node.arguments[1]);
      const summary = stringValue(ts, node.arguments[2]);
      if (id) addCommand(id, title, summary, file, schemaFlagsById.get(id) ?? []);
      return;
    }
    if (
      callee === 'defineCommand' &&
      node.arguments.length >= 1 &&
      ts.isObjectLiteralExpression(node.arguments[0])
    ) {
      const propsMap = extractPropsMap(node.arguments[0]);
      if (propsMap.id) {
        addCommand(
          propsMap.id,
          propsMap.title,
          propsMap.summary,
          file,
          schemaFlagsById.get(propsMap.id) ?? [],
        );
      }
    }
  };

  const handleTableElement = (el, tableName, file) => {
    if (ts.isArrayLiteralExpression(el) && el.elements.length >= 2) {
      const first = stringValue(ts, el.elements[0]);
      const second = stringValue(ts, el.elements[1]);
      const third = el.elements[2] ? stringValue(ts, el.elements[2]) : undefined;
      if (first?.includes('.')) {
        addCommand(first, second, third ?? second, file, schemaFlagsById.get(first) ?? []);
      } else if (first && tableName === 'PROFILE_COMMANDS') {
        const id = `profile.${first}`;
        addCommand(id, `Profile ${first}`, second, file, schemaFlagsById.get(id) ?? []);
      } else if (first && tableName === 'LIVE_COMMANDS') {
        const id = `dev.${first}`;
        addCommand(id, `Dev ${first}`, second, file, schemaFlagsById.get(id) ?? []);
      }
      return;
    }
    if (ts.isObjectLiteralExpression(el)) {
      const propsMap = extractPropsMap(el);
      const id = propsMap.name ?? propsMap.id;
      if (id?.includes('.')) {
        addCommand(
          id,
          propsMap.title ?? id,
          propsMap.summary ?? propsMap.description ?? '',
          file,
          schemaFlagsById.get(id) ?? [],
        );
      }
    }
  };

  const handleTableVar = (node, file) => {
    if (
      !ts.isVariableDeclaration(node) ||
      !ts.isIdentifier(node.name) ||
      !/COMMANDS$|OPERATIONS$/.test(node.name.text) ||
      !node.initializer
    ) {
      return;
    }
    const arr = ts.isAsExpression(node.initializer)
      ? node.initializer.expression
      : node.initializer;
    if (!ts.isArrayLiteralExpression(arr)) return;
    for (const el of arr.elements) handleTableElement(el, node.name.text, file);
  };

  for (const file of scanFiles) {
    const sf = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
    const visit = (node) => {
      handleCallNode(node, file);
      handleTableVar(node, file);
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }

  // Ensure standard backend/project commands generated via short inline loops are present
  for (const op of ['start', 'status', 'stop']) {
    const id = `backend.${op}`;
    if (schemaFlagsById.has(id) && !commands.has(id)) {
      addCommand(
        id,
        `Engine backend ${op}`,
        `${op} the Engine workspace backend independently of browsers and runs.`,
        unifiedPath,
        schemaFlagsById.get(id) ?? [],
      );
    }
  }
  for (const op of ['list', 'import', 'browse']) {
    const id = `project.${op}`;
    if (schemaFlagsById.has(id) && !commands.has(id)) {
      addCommand(
        id,
        `Project ${op}`,
        'Read or register Node-visible project metadata without preparing a runtime.',
        unifiedPath,
        schemaFlagsById.get(id) ?? [],
      );
    }
  }

  return [...commands.values()].sort((a, b) => a.id.localeCompare(b.id));
}

function extractCapabilities(sourceRoot, audience) {
  const capFile = resolve(sourceRoot, 'schemas/engine-capabilities.json');
  if (!existsSync(capFile)) return [];
  try {
    const parsed = JSON.parse(readFileSync(capFile, 'utf8'));
    const list = Array.isArray(parsed.capabilities) ? parsed.capabilities : [];
    return list
      .filter((entry) => {
        if (!entry || typeof entry.name !== 'string') return false;
        if (audience === 'public') {
          return entry.form === 'built-in' || entry.form === 'opt-in';
        }
        return true;
      })
      .map((entry) => ({
        name: entry.name.replace(/`/g, ''),
        form: entry.form ?? 'built-in',
      }));
  } catch {
    return [];
  }
}

function extractSchemas(sourceRoot) {
  const schemasDir = resolve(sourceRoot, 'schemas');
  if (!existsSync(schemasDir)) return [];
  const out = [];
  for (const entry of readdirSync(schemasDir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    if (!entry.isFile() || !entry.name.endsWith('.schema.json')) continue;
    try {
      const json = JSON.parse(readFileSync(resolve(schemasDir, entry.name), 'utf8'));
      const properties = Object.entries(json.properties ?? {}).map(([name, spec]) => ({
        name,
        type: Array.isArray(spec?.type)
          ? spec.type.join(' | ')
          : (spec?.type ?? (spec?.$ref ? spec.$ref : 'object')),
        required: Array.isArray(json.required) && json.required.includes(name),
        description: typeof spec?.description === 'string' ? spec.description : '',
      }));
      const defs = Object.keys(json.$defs ?? json.definitions ?? {});
      out.push({
        id: entry.name.replace(/\.schema\.json$/, ''),
        file: entry.name,
        title: json.title ?? entry.name,
        description: json.description ?? '',
        properties,
        defs,
      });
    } catch {
      // Skip invalid JSON schema files.
    }
  }
  return out;
}

/**
 * Extracts the complete documentation model directly from an Engine source tree.
 */
export async function extractEngineDocsModel({
  sourceRoot,
  version,
  series,
  channel = 'dev',
  audience = 'internal',
  commit = '',
  date = new Date().toISOString().slice(0, 10),
}) {
  const root = resolve(sourceRoot);
  const ts = loadTypeScript(root);

  const guides = extractGuides(root, audience);
  const domains = await extractCuratedDomains(root);
  const { facades, errorCodes } = extractFacadesAndCodes(ts, root);
  const cli = extractCliCommands(ts, root);
  const capabilities = extractCapabilities(root, audience);
  const schemas = extractSchemas(root);

  return {
    product: 'ForgeAX Engine',
    version,
    series: series || version,
    channel,
    audience,
    commit,
    date,
    guides,
    domains,
    facades,
    cli,
    capabilities,
    schemas,
    errorCodes,
  };
}
