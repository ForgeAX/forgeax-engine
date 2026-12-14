import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { filename, verifyArtifact } from './windows-artifact.mjs';

const directory = resolve(process.argv[2]);
const manifest = JSON.parse(readFileSync(join(directory, 'manifest.json'), 'utf8'));
verifyArtifact(directory, manifest.sourceInputs);
if (process.env.GITHUB_SHA && manifest.engineCommit !== process.env.GITHUB_SHA) {
  throw new Error('native-artifact-ci-source-mismatch');
}
const script = `
  import { createRequire } from 'node:module';
  const require = createRequire(import.meta.url);
  const binding = require(process.argv[1]);
  if (!binding.nativeKernelVersion().includes('30.0.1')) {
    throw new Error('native-version-mismatch:' + binding.nativeKernelVersion());
  }
  let adapter = null;
  let compute = { status: 'adapter-unavailable' };
  let handle = null;
  try {
    handle = new binding.NativeRenderKernelHandle(2, null);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (!message.includes('adapter')) throw err;
  }
  if (handle) {
    try {
      const stats = handle.stats();
      adapter = { name: stats.adapterName, backend: stats.backendName };
      if (stats.backendName !== 'Dx12') {
        throw new Error('native-backend-mismatch:' + stats.backendName);
      }
      const cs = handle.registerShaderProgram(JSON.stringify({
        code: '@group(0) @binding(0) var<storage, read_write> d: array<u32>; @compute @workgroup_size(1) fn cs_main() { d[0] = 42u; }',
        computeEntryPoint: 'cs_main',
        layoutFamilyId: 0,
      }));
      const buf = handle.createBuffer(
        JSON.stringify({ size: 16, usage: 0x80 | 0x04 | 0x08 }),
        new Uint8Array(16),
      );
      const hdr = (op, len) => (((len & 0xffff) << 16) | (op & 0xffff)) >>> 0;
      const cmds = new Uint32Array([
        hdr(0x02, 6), 1, 1, 0 | (3 << 16), buf, 0,
        hdr(0x20, 2), 1,
        hdr(0x21, 8), cs, 1, 0, 0, 1, 1, 1,
        hdr(0x23, 1),
      ]);
      handle.beginFrame(1, 16, 16);
      handle.submitFrameSync(cmds, new Uint8Array(0));
      const rb = handle.readbackBuffer(buf, 0, 4);
      const value = new DataView(rb.buffer, rb.byteOffset, rb.byteLength).getUint32(0, true);
      if (value !== 42) throw new Error('native-compute-readback-mismatch:' + value);
      compute = { status: 'pass', value, bytes: rb.byteLength };
    } finally {
      handle.dispose();
    }
  }
  console.log(JSON.stringify({
    node: process.versions.node,
    nodeApi: process.versions.napi,
    loadSucceeded: true,
    adapter,
    compute,
    hardwareQualified: false,
  }));
`;
// Child loading has no compiler/source/developer PATH or Node module search path.
const env = {
  PATH: dirname(process.execPath),
  SystemRoot: process.env.SystemRoot,
  WINDIR: process.env.WINDIR,
  TEMP: process.env.TEMP,
  TMP: process.env.TMP,
};
const result = spawnSync(
  process.execPath,
  ['--input-type=module', '-e', script, join(directory, filename)],
  { cwd: directory, env, encoding: 'utf8', windowsHide: true, timeout: 60000 },
);
process.stdout.write(result.stdout ?? '');
process.stderr.write(result.stderr ?? '');
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
