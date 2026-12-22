import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// Preserve newlines and offsets, including nested WGSL block comments.
function withoutComments(source) {
  let depth = 0;
  let line = false;
  return source.replace(/\/\/|\/\*|\*\/|\n|[^/*\n]+|./g, (token) => {
    if (token === '\n') line = false;
    if (!line && token === '/*') depth++;
    else if (depth && token === '*/') {
      depth--;
      return '  ';
    } else if (!depth && token === '//') line = true;
    return line || (depth && token !== '\n') ? ' '.repeat(token.length) : token;
  });
}

const rules = {
  // A direct field read is worth tracing. Arithmetic after the read may
  // require a bound even when every producer is already correct.
  uniformBound:
    /\b(?:min|max|clamp|saturate)\s*\(\s*(?:u_\w+|__FX_TPL_\d+__)(?:\s*\.\s*\w+|\s*\[\s*\d+u?\s*\])+\s*(?=,|\))/g,
  flagTest: /\b(?:raw_)?mat_flags\s*(?:&|>>)\s*(?:0x[\da-fA-F]+|\d+)u?\b/g,
  eagerSelect:
    /\bselect\s*\([^;{}]*?\b(?:textureSample\w*|textureLoad|normalize|pow|exp|dpdx|dpdy)\s*\(/g,
};

export function audit(source) {
  const code = withoutComments(source);
  const hits = [];
  // Directives can precede one another, but never a module declaration.
  const firstDeclaration = code.search(/\b(?:alias|const|const_assert|fn|override|struct|var)\b/);
  if (firstDeclaration >= 0) {
    const late = /\benable\s+[^;]+;/.exec(code.slice(firstDeclaration));
    if (late) {
      hits.push({
        kind: 'lateEnable',
        line: code.slice(0, firstDeclaration + late.index).split('\n').length,
        expression: late[0].replace(/\s+/g, ' ').slice(0, 160),
      });
    }
  }
  for (const [kind, pattern] of Object.entries(rules)) {
    let offset = 0;
    let line = 1;
    for (const match of code.matchAll(pattern)) {
      for (; offset < match.index; offset++) if (code[offset] === '\n') line++;
      hits.push({ kind, line, expression: match[0].trim().replace(/\s+/g, ' ').slice(0, 160) });
    }
  }
  return hits.sort((a, b) => a.line - b.line);
}

function collect(path, files) {
  if (!statSync(path).isDirectory()) {
    if (!path.endsWith('.wgsl')) throw new Error('Expected a .wgsl file or source directory');
    files.add(path);
    return;
  }
  for (const item of readdirSync(path, { withFileTypes: true })) {
    if (
      item.isSymbolicLink() ||
      item.name.startsWith('.') ||
      ['dist', 'node_modules', 'build', 'coverage'].includes(item.name)
    )
      continue;
    if (item.isDirectory() || (item.isFile() && item.name.endsWith('.wgsl')))
      collect(join(path, item.name), files);
  }
}

function main(inputs) {
  const paths = new Set();
  for (const input of inputs) collect(input, paths);
  if (!paths.size)
    throw new Error('Pass a captured .wgsl file or a directory containing WGSL sources');
  const counts = { uniformBound: 0, flagTest: 0, eagerSelect: 0, lateEnable: 0 };
  const files = [...paths].sort().map((path) => {
    const source = readFileSync(path, 'utf8');
    const hits = audit(source);
    for (const { kind } of hits) counts[kind]++;
    return { path, sha256: createHash('sha256').update(source).digest('hex'), hits };
  });
  console.log(JSON.stringify({ fileCount: files.length, counts, files }, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main(process.argv.slice(2));
