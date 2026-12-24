import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, '../..');
const TEXT_EXTENSIONS = new Set(['.html', '.md', '.txt', '.json', '.js', '.css', '.svg']);

const GENERIC_PUBLIC_RULES = [
  {
    name: 'credential',
    pattern:
      /(?:github_pat_[A-Za-z0-9_]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|npm_[A-Za-z0-9]{30,}|sk-ant-[A-Za-z0-9_-]{20,}|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----)/,
  },
  {
    name: 'machine-path',
    pattern: /(?:\/Users\/(?!you(?:\/|\b)|Shared\b)[\w.-]+|\/home\/(?!you(?:\/|\b))[\w.-]+)/,
  },
];

let policyScreenerPromise;
async function loadRepositoryPolicyScreener() {
  if (!policyScreenerPromise) {
    policyScreenerPromise = (async () => {
      const policyPath = resolve(REPO_ROOT, 'scripts/forgeax/repository-public-policy.mjs');
      if (!existsSync(policyPath)) return null;
      try {
        const mod = await import(pathToFileURL(policyPath).href);
        return typeof mod.publicContentProblems === 'function' ? mod.publicContentProblems : null;
      } catch {
        return null;
      }
    })();
  }
  return policyScreenerPromise;
}

export async function scanPublicGate(rootDir) {
  const repoScreener = await loadRepositoryPolicyScreener();
  const violations = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.isFile() || !TEXT_EXTENSIONS.has(extname(entry.name).toLowerCase())) continue;
      const rel = relative(rootDir, full);
      const bytes = readFileSync(full);

      if (repoScreener) {
        const problems = repoScreener(rel, bytes);
        for (const problem of problems) {
          violations.push({
            file: rel,
            line: 0,
            rule: problem.rule,
            token: '[policy]',
          });
          if (violations.length >= 25) return;
        }
      }

      const content = bytes.toString('utf8');
      const lines = content.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        for (const rule of GENERIC_PUBLIC_RULES) {
          if (rule.pattern.test(lines[i])) {
            violations.push({
              file: rel,
              line: i + 1,
              rule: rule.name,
              token: '[redacted]',
            });
            if (violations.length >= 25) return;
          }
        }
      }
    }
  };
  walk(rootDir);
  return violations;
}

export async function assertPublicGate(rootDir) {
  const violations = await scanPublicGate(rootDir);
  if (violations.length > 0) {
    const details = violations
      .map((v) => `${v.file}${v.line > 0 ? `:${v.line}` : ''} [${v.rule}]`)
      .join('\n');
    throw new Error(`public-docs-gate-failed:\n${details}`);
  }
}
