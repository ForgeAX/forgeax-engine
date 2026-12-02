// Validate every declared source library, including roots added in future project revisions.
import {lstat, readdir, readFile} from 'node:fs/promises';
import {extname, join, resolve, relative, isAbsolute} from 'node:path';

const project = JSON.parse(await readFile('forge.json','utf8'));
const decoder = new TextDecoder('utf-8', {fatal:true});
const allowed = new Set(['.ts', '.wgsl', '.json']);
if (!project.assetRoots?.length) throw Error('No procedural asset library configured');

async function audit(dir) {
  if (!(await lstat(dir)).isDirectory()) throw Error('Asset root must be a real directory: '+dir);
  let count = 0;
  for (const entry of await readdir(dir,{withFileTypes:true})) {
    const path = join(dir,entry.name);
    if (entry.isDirectory()) {
      count += await audit(path);
      continue;
    }
    if (!entry.isFile() || !allowed.has(extname(path))) throw Error('Unexpected asset source: '+path);
    const text = decoder.decode(await readFile(path));
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(text) ||
        /data:[^\s,]*;base64|[A-Za-z0-9+/]{200,}={0,2}/.test(text)) {
      throw Error('Embedded binary payload: '+path);
    }
    count++;
  }
  return count;
}
let total = 0;
for (const root of project.assetRoots) {
  const path = relative(process.cwd(),resolve(root));
  if (!path || path === '..' || path.startsWith('../') || isAbsolute(path)) throw Error('Asset root must belong to the game: '+root);
  total += await audit(path);
}
console.log('Verified '+total+' UTF-8 source assets in '+project.assetRoots.join(', ')+'.');
