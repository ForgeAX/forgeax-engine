import { access, lstat, readdir, readlink, symlink } from 'node:fs/promises';
import { dirname, relative, resolve } from 'node:path';

const repositoryRoot = resolve(dirname(new URL(import.meta.url).pathname), '../..');

async function exists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

export async function linkTemplateAgents(root = repositoryRoot) {
  const templatesRoot = resolve(root, 'templates');
  const sharedFiles = ['AGENTS.md', 'CLAUDE.md'];
  for (const name of sharedFiles) await access(resolve(templatesRoot, name));
  const linked = [];
  const unchanged = [];
  for (const entry of await readdir(templatesRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const templateRoot = resolve(templatesRoot, entry.name);
    if (!(await exists(resolve(templateRoot, 'forge.json')))) continue;
    let templateLinked = false;
    for (const name of sharedFiles) {
      const shared = resolve(templatesRoot, name);
      const target = resolve(templateRoot, name);
      const expected = relative(templateRoot, shared);
      try {
        const info = await lstat(target);
        if (!info.isSymbolicLink() || (await readlink(target)) !== expected) {
          throw new Error(`template-agents-conflict: ${target}`);
        }
      } catch (cause) {
        if (
          cause !== null &&
          typeof cause === 'object' &&
          'code' in cause &&
          cause.code === 'ENOENT'
        ) {
          await symlink(expected, target, 'file');
          templateLinked = true;
          continue;
        }
        throw cause;
      }
    }
    if (templateLinked) linked.push(entry.name);
    else unchanged.push(entry.name);
  }
  return { linked, unchanged };
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  const result = await linkTemplateAgents();
  process.stdout.write(`${JSON.stringify({ ok: true, ...result })}\n`);
}
